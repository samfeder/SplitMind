// SplitMind setup page: one place to connect every Gmail, Notion and Slack account by OAuth, and every Netlify and
// Cloudflare account by API token.
//
// Served as a static asset at <origin>/setup/ (scripts/deploy.ts copies web/setup/ into the Web Console build). It
// only calls the Worker's own console API with the admin session cookie, plus Slack's apps.manifest.create straight
// from the browser, so a Slack configuration token never reaches the Worker.
//
// The pure helpers are exported for tests/setup-page.test.ts; main() runs only in a browser.

export const PROVIDERS = ["gmail", "notion", "slack", "netlify", "cloudflare_dns", "cloudflare_worker"];

/**
 * Providers connected by pasting a token instead of OAuth. Field keys and auth types match upstream's provider
 * definitions (src/providers/<id>/definition.ts in the pinned release): Netlify and Cloudflare DNS take an api_key,
 * Cloudflare Workers a custom_credential with an account ID beside the token.
 */
export const TOKEN_PROVIDERS = {
  netlify: {
    authType: "api_key",
    fields: [{ key: "apiKey", placeholder: "Personal access token (nfp_…)", secret: true }],
  },
  cloudflare_dns: {
    authType: "api_key",
    fields: [{ key: "apiKey", placeholder: "Cloudflare API token", secret: true }],
  },
  cloudflare_worker: {
    authType: "custom_credential",
    fields: [
      { key: "apiKey", placeholder: "Cloudflare API token", secret: true },
      { key: "accountId", placeholder: "Account ID (32 hex characters)", secret: false },
    ],
  },
};

/** The console API body that stores a token connection, or a readable error when a field is missing. */
export function tokenConnectionBody(service, nickname, rawValues) {
  const spec = TOKEN_PROVIDERS[service];
  if (!spec) throw new Error(`${service} doesn't connect with a token.`);
  const values = {};
  for (const field of spec.fields) {
    const value = (rawValues[field.key] ?? "").trim();
    if (!value) throw new Error(`Paste the ${field.placeholder.replace(/ \(.*\)$/, "")} first.`);
    values[field.key] = value;
  }
  if (values.accountId !== undefined && !/^[0-9a-f]{32}$/i.test(values.accountId)) {
    throw new Error("A Cloudflare account ID is 32 hex characters (Workers & Pages → Account details).");
  }
  return { authType: spec.authType, connectionName: nickname, values };
}

const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Why a nickname can't be used, or undefined when it can. Mirrors upstream's connection-name rule. */
export function nicknameProblem(name, taken = []) {
  if (!name) return "Type a nickname, like home or work.";
  if (!NAME_PATTERN.test(name)) return "Use letters, digits, _ and - only (up to 64), starting with a letter or digit.";
  if (name.toLowerCase() === "default") return "Pick a real nickname: SplitMind never keeps a default account.";
  if (taken.includes(name)) return `${name} is already connected. Pick another nickname, or use Reconnect.`;
  return undefined;
}

/**
 * Google signs in with whichever account the browser already uses unless asked otherwise, which would store the
 * same mailbox twice. Ask for the account chooser on every Gmail connect, so no private window is needed.
 */
export function withGoogleAccountChooser(authorizationUrl) {
  const url = new URL(authorizationUrl);
  if (url.hostname !== "accounts.google.com") return authorizationUrl;
  const prompts = new Set((url.searchParams.get("prompt") ?? "").split(" ").filter(Boolean));
  prompts.add("select_account");
  prompts.add("consent");
  url.searchParams.set("prompt", [...prompts].join(" "));
  return url.toString();
}

/** slack/app-manifest.json with this deployment's origin and a per-workspace app name filled in. */
export function renderSlackManifest(manifestText, origin, nickname) {
  if (!/^https:\/\/[^/\s]+$/.test(origin)) throw new Error("origin must be https://host with no path");
  const manifest = JSON.parse(manifestText.replaceAll("<origin>", origin));
  if (nickname) manifest.display_information.name = `SplitMind (${nickname})`.slice(0, 35);
  return manifest;
}

/** The Slack app's client credentials from an apps.manifest.create response, or a readable error. */
export function slackCredentials(response) {
  if (!response?.ok) {
    const reason = response?.error ?? "unknown_error";
    const hints = {
      invalid_auth: "Slack didn't accept the configuration token. Generate a fresh one (they last 12 hours).",
      token_expired: "That configuration token has expired. Generate a fresh one.",
      not_authed: "Paste the configuration token first.",
    };
    const detail = (response?.errors ?? []).map((error) => `${error.pointer ?? ""} ${error.message ?? ""}`.trim());
    throw new Error([hints[reason] ?? `Slack refused to create the app (${reason}).`, ...detail].join(" "));
  }
  const { client_id: clientId, client_secret: clientSecret } = response.credentials ?? {};
  if (!clientId || !clientSecret) throw new Error("Slack created the app but sent no client credentials.");
  return { appId: response.app_id, clientId, clientSecret };
}

/** Stored connections of one provider, without upstream's virtual and Marketplace entries. */
export function accountsOf(connections, service) {
  return connections.filter((c) => c.service === service && c.configured && !c.virtual && !c.marketplace);
}

/**
 * Same rule as scripts/verify-deployment.ts: a connection's identity is profile.workspaceId when it has one (Notion),
 * else profile.accountId. One account iff both identities are non-empty and ===.
 */
export function sameAccountAs(connections, service, nickname) {
  const accounts = accountsOf(connections, service);
  // A workspace id and an account id never equal each other, even when the strings do.
  const identityOf = (c) =>
    c?.profile?.workspaceId ? `workspace:${c.profile.workspaceId}` : c?.profile?.accountId && `account:${c.profile.accountId}`;
  const mine = identityOf(accounts.find((c) => c.connectionName === nickname));
  if (!mine) return undefined;
  return accounts.find((c) => c.connectionName !== nickname && identityOf(c) === mine)?.connectionName;
}

/** Heuristic: another connection whose account the new nickname names (email local part or display name). Warns only. */
export function nicknameMismatch(connections, service, nickname) {
  const wanted = nickname.trim().toLowerCase();
  if (!wanted) return undefined;
  const lower = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");
  const localPart = (value) => lower(typeof value === "string" ? value.split("@")[0] : "");
  return accountsOf(connections, service).find((c) => {
    if (c.connectionName === nickname) return false;
    const { accountId, displayName } = c.profile ?? {};
    return wanted === localPart(accountId) || wanted === localPart(displayName) || wanted === lower(displayName);
  })?.connectionName;
}

const GMAIL_WORKSPACE_DOC = "https://github.com/samfeder/SplitMind/blob/main/docs/providers/gmail.md#a-google-workspace-account";

/** The Error the console API's failure payload describes; carries the API's code and the HTTP status. */
export function apiError(payload, status) {
  const message = payload?.error?.message ?? payload?.message ?? `Request failed (${status})`;
  return Object.assign(new Error(message), { code: payload?.error?.code, status });
}

/** { code, message } from the JSON error body of /oauth/callback, or undefined for anything else. Never throws. */
export function callbackError(bodyText) {
  try {
    const error = JSON.parse(bodyText)?.error;
    if (error && typeof error === "object" && typeof error.message === "string") return { code: error.code, message: error.message };
  } catch {
    // Not JSON: the success page, or a page still loading.
  }
  return undefined;
}

/**
 * Plain English for the failures people actually hit, matched on service and error code (never the message alone).
 * Returns { text, next?, docHref? }, or undefined for an unknown error so the raw message shows. Never throws.
 */
export function explainError({ service, code, message } = {}) {
  const text = typeof message === "string" ? message.toLowerCase() : "";
  if (service === "gmail" && code === "credential_verification_failed" && text.includes("precondition check failed")) {
    return {
      text: "This Google account has no Gmail inbox.",
      next: "Connect the mailbox its mail is forwarded to instead.",
    };
  }
  if (service === "gmail" && code === "oauth_provider_error" && (text.includes("admin_policy_enforced") || text.includes("access blocked"))) {
    return {
      text: "Your Google Workspace admin blocks this app.",
      next: "Ask them to trust the SplitMind OAuth client, or connect a personal Gmail account.",
      docHref: GMAIL_WORKSPACE_DOC,
    };
  }
  if (service === "slack" && (code === "app_approval_pending" || (code === "oauth_provider_error" && text.includes("approval")))) {
    return {
      text: "Your Slack workspace admin has to approve SplitMind first.",
      next: "Ask them to approve it, then press Connect again.",
    };
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Browser-only code below.

async function api(method, path, body, headers = {}) {
  const init = { method, credentials: "same-origin", headers };
  if (body !== undefined) {
    init.headers = { ...headers, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  const text = await response.text();
  const payload = text ? JSON.parse(text) : undefined;
  if (!response.ok) {
    throw apiError(payload, response.status);
  }
  return payload;
}

const $ = (selector, root = document) => root.querySelector(selector);

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "className") node.className = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((child) => child !== undefined && child !== null && child !== false));
  return node;
}

let state = { configs: new Map(), connections: [], manifest: undefined };

async function refresh() {
  const [configs, connections] = await Promise.all([api("GET", "/api/oauth/configs"), api("GET", "/api/connections")]);
  state.configs = new Map(configs.map((config) => [config.service, config]));
  state.connections = connections;
  render();
}

/** `message` is a string or a DOM node. */
function setStatus(card, message, kind = "info") {
  const status = $(".status", card);
  status.replaceChildren(message ?? "");
  status.dataset.kind = kind;
}

/** What to show for a failure: the plain-English sentence with the raw text behind Details, or the raw text if unknown. */
function errorContent(service, error) {
  const raw = error?.message ?? String(error);
  const found = explainError({ service, code: error?.code, message: raw });
  if (!found) return raw;
  return el(
    "span",
    {},
    found.text,
    found.next ? ` ${found.next}` : null,
    found.docHref ? " " : null,
    found.docHref ? el("a", { href: found.docHref, target: "_blank", rel: "noopener" }, "How to fix this") : null,
    el("details", {}, el("summary", {}, "Details"), el("div", {}, raw)),
  );
}

/** If the sign-in tab has landed on our /oauth/callback with a JSON error, its { code, message }. */
function popupError(popup) {
  try {
    if (!popup || popup.closed || popup.location.pathname !== "/oauth/callback") return undefined;
    return callbackError(popup.document.body.textContent);
  } catch {
    // Still on the provider's origin: reading it throws.
    return undefined;
  }
}

// One poll runs at a time, for every card. Starting another cancels the previous one first.
let poller; // created on first use

function pollUntilConnected(card, service, nickname, popup) {
  // Reconnect polls a nickname that already exists: never offer Undo on an established connection.
  const existedBefore = accountsOf(state.connections ?? [], service).some((c) => c.connectionName === nickname);
  poller ??= createPollController();
  poller.start({
    service,
    nickname,
    popup,
    fetchConnections: () => api("GET", "/api/connections"),
    popupFailure: () => popupError(popup),
    onFailure: (failure) => {
      popup.close();
      setStatus(card, errorContent(service, failure), "error");
    },
    onStatus: (message, kind) => setStatus(card, message, kind),
    onFound: (found, connections) => {
      state.connections = connections;
      render();
      const target = $(`[data-service="${service}"]`);
      const model = describeConnected({ service, nickname, connections, existedBefore });
      if (!model.undo) return setStatus(target, model.text, model.kind);
      const { revoke } = model.undo;
      const keepButton = el("button", { type: "button", className: "secondary small", onclick: () => setStatus(target, `Kept ${nickname}.`, "ok") }, "Keep");
      const undoButton = el(
        "button",
        {
          type: "button",
          className: "secondary small",
          onclick: () =>
            undoConnection({
              button: undoButton,
              service,
              nickname,
              revoke,
              // rethrow: a failure must not replace the card's status, or the Undo button disappears.
              disconnect: (s, n, options) => disconnect(target, s, n, { ...options, rethrow: true }),
              showStatus: (s, message, kind) => setStatus($(`[data-service="${s}"]`), message, kind),
              showError: (s, error) => setStatus(target, el("span", {}, errorContent(s, error), " ", undoButton, " ", keepButton), "error"),
            }),
        },
        "Undo",
      );
      setStatus(target, el("span", {}, model.text, " ", undoButton, " ", keepButton), model.kind);
    },
  });
}

/**
 * The one poll for the page. start(poll) cancels the running poll, then checks every 2s until poll.service's
 * poll.nickname appears (onFound), the sign-in tab closes (one last check, then an error), the callback page reports an
 * error (onFailure), or 10 minutes pass. A cancelled poll never calls back, even if a fetch of its was in flight.
 */
export function createPollController() {
  let active; // the running poll's { timer, cancelled }
  const TIMEOUT_MS = 10 * 60_000;

  function cancel() {
    if (!active) return;
    active.cancelled = true;
    clearInterval(active.timer);
    active = undefined;
  }

  function start(poll) {
    cancel();
    const run = { cancelled: false, timer: undefined };
    const started = Date.now();
    const stop = () => {
      run.cancelled = true;
      clearInterval(run.timer);
      if (active === run) active = undefined;
    };
    run.timer = setInterval(async () => {
      if (run.cancelled) return;
      const failure = poll.popupFailure?.();
      if (failure) {
        stop();
        poll.onFailure?.(failure);
        return;
      }
      try {
        let connections = await poll.fetchConnections();
        if (run.cancelled) return;
        const findIn = (list) => accountsOf(list, poll.service).find((c) => c.connectionName === poll.nickname);
        let found = findIn(connections);
        if (!found && poll.popup?.closed) {
          // The tab may have closed just after the connection was made: look once more before giving up.
          try {
            const again = await poll.fetchConnections();
            if (run.cancelled) return;
            found = findIn(again);
            if (found) connections = again;
          } catch {
            if (run.cancelled) return;
          }
        }
        if (found) {
          stop();
          poll.onFound(found, connections);
        } else if (poll.popup?.closed) {
          stop();
          poll.onStatus("The sign-in tab was closed before finishing. Press Connect to try again.", "error");
        } else if (Date.now() - started > TIMEOUT_MS) {
          stop();
          poll.onStatus("Still not connected after 10 minutes. Try Connect again.", "error");
        }
      } catch {
        // A transient failure; the next tick retries.
      }
    }, 2000);
    active = run;
  }

  return { start, cancel };
}

/** What to show once a new connection appeared: { kind, text, undo: { revoke } | undefined (no Undo offered) }. */
export function describeConnected({ service, nickname, connections, existedBefore }) {
  const found = accountsOf(connections, service).find((c) => c.connectionName === nickname);
  const shown = found?.profile?.displayName ?? "";
  const label = shown ? ` (${shown})` : "";
  const duplicateOf = existedBefore ? undefined : sameAccountAs(connections, service, nickname);
  const lookalike = existedBefore || duplicateOf ? undefined : nicknameMismatch(connections, service, nickname);
  // A duplicate skips the provider revoke: for the same account the new token can share the older connection's
  // grant. A different (lookalike) account is revoked as usual.
  if (duplicateOf) {
    const name = TITLES[service] ?? service;
    const bothHaveWorkspace =
      service === "notion" &&
      Boolean(found?.profile?.workspaceId) &&
      Boolean(accountsOf(connections, service).find((c) => c.connectionName === duplicateOf)?.profile?.workspaceId);
    // Two sign-ins to one Notion workspace can share different pages, so a workspace repeat may still be wanted.
    let text;
    if (bothHaveWorkspace) {
      text = `${nickname} reaches the same Notion workspace as ${duplicateOf}. If each sign-in shared different pages, that's fine: press Keep. If not, Undo removes ${nickname}.`;
    } else if (service === "notion") {
      text = `${nickname} signed in as the same Notion user as ${duplicateOf}. If you meant to connect a different workspace, that's fine: press Keep. If not, Undo removes ${nickname}.`;
    } else {
      text = `${nickname} is the same ${name} account as ${duplicateOf}${label}. Undo removes ${nickname} so you can connect a different account.`;
    }
    return { kind: "warn", text, undo: { revoke: false } };
  }
  if (lookalike) {
    const text = `Connected ${nickname} as ${shown || "an unnamed account"}. That name matches the account on ${lookalike}. Right?`;
    return { kind: "warn", text, undo: { revoke: true } };
  }
  return { kind: "ok", text: `Connected ${nickname}${label}.`, undo: undefined };
}

/** Undo a just-made connection. Never rejects: a failed disconnect re-enables the button. */
export async function undoConnection({ button, service, nickname, revoke, disconnect, showStatus, showError }) {
  button.disabled = true;
  let removed = false;
  let failure; // the rejection reason, or undefined when disconnect resolved without removing
  try {
    removed = (await disconnect(service, nickname, { confirm: false, revoke })) === true;
  } catch (error) {
    failure = error;
  }
  if (removed) return showStatus(service, `Removed ${nickname}.`, "ok");
  button.disabled = false;
  showError?.(service, failure);
}

function openPopup() {
  // Called inside the click, before any await, so the browser doesn't block it as a pop-up. No window features, so it
  // opens as a normal tab: a pop-up window hides behind the main one, and browser agents can't drive it.
  return window.open("about:blank", "splitmind_oauth");
}

async function startOAuth(card, service, nickname, clientConfig, popup = openPopup()) {
  try {
    const { authorizationUrl } = await api("POST", "/api/oauth/authorizations", {
      service,
      connectionName: nickname,
      ...clientConfig,
    });
    const url = withGoogleAccountChooser(authorizationUrl);
    if (popup) popup.location.href = url;
    else window.location.href = url;
    setStatus(card, `Finish signing in to ${nickname} in the tab that opened. This page updates by itself.`);
    pollUntilConnected(card, service, nickname, popup);
  } catch (error) {
    popup?.close();
    setStatus(card, errorContent(service, error), "error");
  }
}

async function disconnect(card, service, nickname, { confirm = true, revoke = true, rethrow = false } = {}) {
  if (confirm && !window.confirm(`Disconnect ${nickname}? Claude loses access to it until you connect it again.`)) return false;
  try {
    await api("DELETE", `/api/connections/${service}`, { connectionName: nickname, revoke });
    await refresh();
    return true;
  } catch (error) {
    if (rethrow) throw error;
    setStatus(card, errorContent(service, error), "error");
    return false;
  }
}

function copyButton(text) {
  return el(
    "button",
    {
      type: "button",
      className: "secondary small",
      onclick: async (event) => {
        await navigator.clipboard.writeText(text);
        event.target.textContent = "Copied";
        setTimeout(() => (event.target.textContent = "Copy"), 1500);
      },
    },
    "Copy",
  );
}

function redirectUri() {
  return `${window.location.origin}/oauth/callback`;
}

function privacyUri() {
  return `${window.location.origin}/privacy/`;
}

// One-time OAuth app instructions for the providers that use a deployment-wide app.
const APP_STEPS = {
  gmail: {
    title: "One-time: create the Google OAuth client (about 10 minutes)",
    steps: [
      ["In the ", ["Google Cloud console", "https://console.cloud.google.com/projectcreate"], ", create a project named splitmind."],
      ["Enable the ", ["Gmail API", "https://console.cloud.google.com/apis/library/gmail.googleapis.com"], " for it."],
      ["Google Auth Platform → ", ["Branding", "https://console.cloud.google.com/auth/branding"], ": app name SplitMind and your email. Under App domain, set the home page to this site and the privacy policy link to the privacy address below (Google won't publish the app without it)."],
      ["", ["Audience", "https://console.cloud.google.com/auth/audience"], ": External, then Publish app so it says In production. (Testing mode logs you out every 7 days.)"],
      ["", ["Clients", "https://console.cloud.google.com/auth/clients/create"], " → Create client → Web application. Under Authorized redirect URIs add the address below. Create, then paste the Client ID and Client secret here."],
    ],
    idLabel: "Client ID",
    secretLabel: "Client secret",
  },
  notion: {
    title: "One-time: create the Notion public connection (about 3 minutes)",
    steps: [
      ["Open the ", ["Notion developer portal", "https://www.notion.so/profile/integrations"], " → Public connections → Create new connection."],
      ["Name it SplitMind. Installation scope: Selected workspaces only, and tick every workspace you want to connect."],
      ["Capabilities: Read, Update and Insert content, plus Read and Insert comments."],
      ["Add the redirect URI below. Create it, then on the Configuration tab copy the OAuth client ID and client secret here."],
    ],
    idLabel: "OAuth client ID",
    secretLabel: "OAuth client secret",
  },
};

function stepList(steps) {
  return el(
    "ol",
    {},
    steps.map((parts) =>
      el(
        "li",
        {},
        parts.map((part) =>
          Array.isArray(part) ? el("a", { href: part[1], target: "_blank", rel: "noopener" }, part[0]) : part,
        ),
      ),
    ),
  );
}

function appSetup(card, service) {
  const info = APP_STEPS[service];
  const config = state.configs.get(service);
  if (config?.configured) {
    return el(
      "details",
      { className: "app" },
      el("summary", {}, config.clientId ? `OAuth app saved (client ${config.clientId}). Replace it` : "OAuth app saved. Replace it"),
      appForm(card, service, info),
    );
  }
  return el(
    "div",
    { className: "app todo" },
    el("h3", {}, info.title),
    stepList(info.steps),
    el("p", { className: "uri" }, "Redirect URI: ", el("code", {}, redirectUri()), copyButton(redirectUri())),
    service === "gmail"
      ? el("p", { className: "uri" }, "Privacy policy: ", el("code", {}, privacyUri()), copyButton(privacyUri()))
      : null,
    appForm(card, service, info),
  );
}

function appForm(card, service, info) {
  return el(
    "form",
    {
      className: "row",
      onsubmit: async (event) => {
        event.preventDefault();
        const form = event.target;
        try {
          await api("PUT", `/api/oauth/configs/${service}`, {
            clientId: form.clientId.value.trim(),
            clientSecret: form.clientSecret.value.trim(),
          });
          await refresh();
          setStatus($(`[data-service="${service}"]`), "Saved. Now connect your first account below.", "ok");
        } catch (error) {
          setStatus(card, errorContent(service, error), "error");
        }
      },
    },
    el("input", { name: "clientId", placeholder: info.idLabel, required: true, autocomplete: "off" }),
    el("input", { name: "clientSecret", type: "password", placeholder: info.secretLabel, required: true, autocomplete: "off" }),
    el("button", { type: "submit" }, "Save"),
  );
}

function accountList(card, service) {
  const accounts = accountsOf(state.connections, service);
  if (accounts.length === 0) return el("p", { className: "muted" }, "No accounts connected yet.");
  return el(
    "ul",
    { className: "accounts" },
    accounts.map((account) =>
      el(
        "li",
        {},
        el("strong", {}, account.connectionName),
        el("span", { className: "muted" }, account.profile?.displayName ?? ""),
        account.default ? el("span", { className: "badge warn" }, "default: disconnect and reconnect with a nickname") : null,
        account.status === "reauth_required" ? el("span", { className: "badge warn" }, "needs reconnect") : null,
        service !== "slack" && account.authType === "oauth2"
          ? el("button", { type: "button", className: "secondary small", onclick: () => startOAuth(card, service, account.connectionName) }, "Reconnect")
          : null,
        el("button", { type: "button", className: "secondary small", onclick: () => disconnect(card, service, account.connectionName) }, "Disconnect"),
      ),
    ),
  );
}

function connectForm(card, service) {
  const taken = accountsOf(state.connections, service).map((c) => c.connectionName);
  const label = { gmail: "Connect a mailbox", notion: "Connect a workspace", slack: "Connect a workspace" }[service] ?? "Connect an account";
  const token = TOKEN_PROVIDERS[service];
  return el(
    "form",
    {
      className: "row",
      onsubmit: (event) => {
        event.preventDefault();
        const nickname = event.target.nickname.value.trim();
        const problem = nicknameProblem(nickname, taken);
        if (problem) return setStatus(card, problem, "error");
        if (service === "slack") return connectSlack(card, nickname, event.target);
        if (token) return connectToken(card, service, nickname, event.target);
        startOAuth(card, service, nickname);
      },
    },
    el("input", { name: "nickname", placeholder: "Nickname, e.g. home or work", required: true, autocomplete: "off" }),
    service === "slack"
      ? el("input", { name: "configToken", type: "password", placeholder: "Slack configuration token (xoxe.xoxp-…)", autocomplete: "off" })
      : null,
    ...(token?.fields ?? []).map((field) =>
      el("input", {
        name: field.key,
        type: field.secret ? "password" : undefined,
        placeholder: field.placeholder,
        required: true,
        autocomplete: "off",
      }),
    ),
    el("button", { type: "submit" }, label),
    service === "slack" ? slackManual() : null,
  );
}

function slackManual() {
  return el(
    "details",
    { className: "manual" },
    el("summary", {}, "Already made the Slack app yourself? Paste its credentials instead"),
    el("input", { name: "clientId", placeholder: "Client ID", autocomplete: "off" }),
    el("input", { name: "clientSecret", type: "password", placeholder: "Client Secret", autocomplete: "off" }),
  );
}

async function connectToken(card, service, nickname, form) {
  try {
    const raw = Object.fromEntries(TOKEN_PROVIDERS[service].fields.map((field) => [field.key, form[field.key].value]));
    const body = tokenConnectionBody(service, nickname, raw);
    setStatus(card, "Checking the token…");
    await api("PUT", `/api/connections/${service}`, body);
    for (const field of TOKEN_PROVIDERS[service].fields) form[field.key].value = "";
    await refresh();
    setStatus($(`[data-service="${service}"]`), `Connected ${nickname}.`, "ok");
  } catch (error) {
    setStatus(card, errorContent(service, error), "error");
  }
}

async function connectSlack(card, nickname, form) {
  const manualId = form.clientId.value.trim();
  const manualSecret = form.clientSecret.value.trim();
  if (manualId && manualSecret) return startOAuth(card, "slack", nickname, { clientId: manualId, clientSecret: manualSecret });
  const token = form.configToken.value.trim();
  if (!token) return setStatus(card, "Paste a configuration token (see step 1), or open the credentials box below.", "error");
  const popup = openPopup();
  try {
    setStatus(card, "Creating the SplitMind app in that workspace…");
    state.manifest ??= await (await fetch("./slack-manifest.json")).text();
    const manifest = renderSlackManifest(state.manifest, window.location.origin, nickname);
    // A form-encoded POST is a CORS "simple request": no preflight, and the token stays in the browser.
    const response = await fetch("https://slack.com/api/apps.manifest.create", {
      method: "POST",
      body: new URLSearchParams({ token, manifest: JSON.stringify(manifest) }),
    });
    const credentials = slackCredentials(await response.json());
    form.configToken.value = "";
    await startOAuth(card, "slack", nickname, { clientId: credentials.clientId, clientSecret: credentials.clientSecret }, popup);
  } catch (error) {
    popup?.close();
    const reason =
      error instanceof TypeError
        ? new Error("Your browser couldn't reach Slack's API from this page. Use the credentials box below instead (steps in docs/providers/slack.md).")
        : error;
    setStatus(card, errorContent("slack", reason), "error");
  }
}

const TITLES = {
  gmail: "Gmail",
  notion: "Notion",
  slack: "Slack",
  netlify: "Netlify",
  cloudflare_dns: "Cloudflare DNS",
  cloudflare_worker: "Cloudflare Workers",
};
const HINTS = {
  gmail: "Google shows an account chooser each time, so pick the mailbox you mean. On the unverified-app screen click Advanced → Go to SplitMind: it's your own app.",
  notion: "Notion asks which workspace and which pages to share. Pick only the pages Claude should see; you can add more later from a page's ••• → Connections. In Notion's consent screen, tick the pages SplitMind may see; with none ticked it sees nothing. Notion only lets workspace members connect apps. If you're a guest, ask an owner to make you a member or connect SplitMind for you.",
  netlify:
    "Netlify → User settings → Applications → Personal access tokens → New access token. It reaches every team that Netlify login can see, so use one nickname per login.",
  cloudflare_dns:
    "Cloudflare → My Profile → API Tokens → Create Token → Edit zone DNS template, scoped to the zones Claude may change (Zone Read + DNS Edit). For read-only, use DNS Read instead.",
  cloudflare_worker:
    "Cloudflare → My Profile → API Tokens → Create Token → Edit Cloudflare Workers template (add Workers Builds Configuration for builds). Paste it with the account ID from Workers & Pages → Account details.",
  slack: "Once per workspace. On api.slack.com/apps, under Your App Configuration Tokens, click Generate Token, pick the workspace and copy the Access Token. Paste it here with a nickname, then click Allow on Slack's screen. The token is used once, in your browser, and never stored.",
};

function render() {
  const main = $("#providers");
  main.replaceChildren(
    ...PROVIDERS.map((service) => {
      const card = el("section", { className: "card", "data-service": service });
      const oauthApp = service !== "slack" && !TOKEN_PROVIDERS[service];
      const needsApp = oauthApp && !state.configs.get(service)?.configured;
      // Element.append turns null into the text "null", so drop the parts this card doesn't show.
      const parts = [
        el("h2", {}, TITLES[service]),
        oauthApp ? appSetup(card, service) : null,
        accountList(card, service),
        needsApp ? null : el("p", { className: "hint" }, HINTS[service]),
        needsApp ? null : connectForm(card, service),
        el("div", { className: "status", role: "status" }),
      ];
      card.append(...parts.filter((part) => part !== null));
      return card;
    }),
  );
}

async function signIn(event) {
  event.preventDefault();
  const token = event.target.token.value.trim();
  const session = await api("GET", "/api/auth/session", undefined, { authorization: `Bearer ${token}` });
  if (!session.authenticated) {
    $("#signin-status").textContent = "That admin token didn't work.";
    return;
  }
  event.target.token.value = "";
  await start();
}

async function start() {
  const session = await api("GET", "/api/auth/session");
  $("#signin").hidden = session.authenticated;
  $("#providers").hidden = !session.authenticated;
  if (session.authenticated) await refresh();
}

const COMMIT_URL = "https://github.com/samfeder/SplitMind/commit/";

/**
 * Fills `target` with "SplitMind <short7>[ (dirty)] · OpenConnector <version> · <N> patches" from a /version.json
 * body. The short commit links to GitHub unless it is "unknown". DOM APIs and textContent only. Does nothing if the
 * body is not the expected shape.
 */
export function renderVersion(target, info) {
  const commit = info?.splitmind?.commit;
  const version = info?.openconnector?.version;
  if (typeof commit !== "string" || typeof version !== "string" || !Array.isArray(info.patches)) return;
  const short = commit.slice(0, 7);
  const rest = `${info.splitmind.dirty ? " (dirty)" : ""} · OpenConnector ${version} · ${info.patches.length} patches`;
  target.textContent = "SplitMind ";
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    target.append(short);
  } else {
    const link = document.createElement("a");
    link.href = `${COMMIT_URL}${commit}`;
    link.textContent = short;
    target.append(link);
  }
  target.append(rest);
}

async function showVersion() {
  try {
    const response = await fetch("/version.json", { cache: "no-store" });
    if (response.ok) renderVersion($("#version"), await response.json());
  } catch {
    // The line is a nicety; stay quiet.
  }
}

export function main() {
  showVersion();
  $("#signin form").addEventListener("submit", (event) =>
    signIn(event).catch((error) => ($("#signin-status").textContent = error.message)),
  );
  start().catch((error) => ($("#signin-status").textContent = error.message));
}

if (typeof window !== "undefined" && typeof document !== "undefined" && document.querySelector("#providers")) main();
