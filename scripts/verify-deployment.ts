// Checks a running SplitMind Worker over HTTP: health, OAuth discovery, the decision-7 policy baseline (no raw
// provider proxy; only the allowlisted providers' actions, minus the blocked ones) and the decision-8 guardrail (no
// default connection for any provider, so a write that names no account is refused; no account connected twice).
// Prints one PASS/FAIL line per check; exits non-zero on any FAIL.
//
// Usage: node scripts/verify-deployment.ts [--origin <url>] [--trust-origin]
//   --origin        Worker origin, canonical (default: the one saved in splitmind.local.json by scripts/deploy.ts).
//                   https, or plain http only for 127.0.0.1 or [::1] (loopback IPs only).
//   --trust-origin  Send the admin token to an --origin that differs from the saved one, without asking.
//
// It needs the admin token to create one temporary runtime token, which it deletes before exiting. The admin token
// comes from SPLITMIND_ADMIN_TOKEN, or a hidden prompt; it is never printed. The temporary token is granted every
// proxy and every action, so any refusal below comes from the deployment's own policy, not from the token.
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { allowlistedProviders, blockedActions, isInteractive, originProblem, shownOrigin, tokenCharsProblem } from "./deploy.ts";

const root = resolve(import.meta.dirname, "..");

interface Envelope {
  success?: boolean;
  errorCode?: string;
  data?: unknown;
}

interface Connection {
  service: string;
  connectionName: string;
  default?: boolean;
  profile?: { accountId?: string; workspaceId?: string };
}

/** One write per provider that would change something if it ever reached a workspace. Used only with no alias. */
const guardedWrites: Record<string, { actionId: string; input: unknown }> = {
  notion: {
    actionId: "notion.create_page",
    input: { parent: { page_id: "00000000000000000000000000000000" }, properties: {} },
  },
  slack: { actionId: "slack.post_message", input: { channelId: "C0000000000", text: "SplitMind guardrail check" } },
  gmail: {
    actionId: "gmail.create_draft",
    input: { to: "nobody@example.invalid", subject: "SplitMind guardrail check", body: "SplitMind guardrail check" },
  },
  netlify: { actionId: "netlify.lock_deploy", input: { deployId: "000000000000000000000000" } },
  cloudflare_dns: {
    actionId: "cloudflare_dns.create_dns_record",
    input: { zoneId: "00000000000000000000000000000000", type: "TXT", name: "splitmind-guardrail-check", content: "check" },
  },
  cloudflare_worker: {
    actionId: "cloudflare_worker.create_manual_build",
    input: { triggerUuid: "00000000-0000-0000-0000-000000000000", branch: "splitmind-guardrail-check" },
  },
};

/** "a", "a and b", "a, b and c". */
export function listOf(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  /** Set on a failed check only when a just-set secret was refused (see authRefusal); deploy retries only on these. */
  authFailure?: true;
}

type AddCheck = (name: string, ok: boolean, detail: string, authStatus?: AuthStatus) => void;

/** The HTTP status of a request, and which token it carried: that decides whether the status is an auth refusal. */
type AuthStatus = { status: number; carried: "admin" | "runtime" };

/** The admin token is refused with 401 or 403; the runtime token only with 401 (a 403 there is a policy answer). */
function authRefusal({ status, carried }: AuthStatus): boolean {
  return status === 401 || (carried === "admin" && status === 403);
}

/** Build `path` against `origin`, refusing any result on another origin (`//host`, `/\\host`, absolute URLs) before fetch. */
export function sameOriginUrl(path: string, origin: string): URL {
  const expected = new URL(origin).origin;
  if (expected === "null") throw new Error("refusing to send: the origin is not an http(s) origin");
  const url = new URL(path, origin);
  if (url.origin !== expected) throw new Error(`refusing to send to ${url.origin}: not ${expected}`);
  return url;
}

export async function request(
  origin: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; text: string; json: Envelope | undefined; headers: Headers }> {
  const response = await fetch(sameOriginUrl(path, origin), {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    // A token-bearing request never follows a redirect (#1513): a 3xx is returned as-is and its Location is not requested.
    redirect: "manual",
  });
  // A 3xx supplies no body: a crafted redirect body must not satisfy a check (#1513).
  if (isRedirect(response.status)) {
    await cancelBody(response);
    return { status: response.status, text: "", json: undefined, headers: response.headers };
  }
  const text = await response.text();
  let json: Envelope | undefined;
  try {
    json = JSON.parse(text) as Envelope;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json, headers: response.headers };
}

/** Calls an MCP tool with a runtime token and returns its structured result (the endpoint answers in SSE framing). */
export async function callTool(origin: string, token: string, name: string, args: unknown): Promise<{ status: number; result: Record<string, unknown> | undefined }> {
  const response = await fetch(sameOriginUrl("/mcp", origin), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    redirect: "manual",
  });
  if (isRedirect(response.status)) {
    await cancelBody(response);
    return { status: response.status, result: undefined };
  }
  const text = await response.text();
  const payload = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5))
        .join("");
  try {
    const message = JSON.parse(payload) as { result?: { structuredContent?: Record<string, unknown> } };
    return { status: response.status, result: message.result?.structuredContent };
  } catch {
    return { status: response.status, result: undefined };
  }
}

function toolError(result: Record<string, unknown> | undefined): string {
  const error = result?.error as { code?: string } | undefined;
  return result ? `ok=${String(result.ok)}${error?.code ? ` ${error.code}` : ""}` : "no result";
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** Releases an unread 3xx body so a body that never ends cannot hold the connection open. */
async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to release; the 3xx is already the answer.
  }
}

/** A check detail: a 3xx names the redirect, any other answer prints `normal`. */
function detailOr(status: number, normal: string): string {
  return isRedirect(status) ? `${status} redirect, not followed` : normal;
}

function describe(result: { status: number; json: Envelope | undefined; text: string }): string {
  if (isRedirect(result.status)) return `${result.status} redirect, not followed`;
  return `${result.status}${result.json?.errorCode ? ` ${result.json.errorCode}` : ""}`;
}

/** POSTs a form with no credential and reads the JSON answer. */
export async function formPost(
  origin: string,
  path: string,
  fields: Record<string, string>,
): Promise<{ status: number; json: Record<string, unknown> | undefined }> {
  const response = await fetch(sameOriginUrl(path, origin), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    // No credential is sent, but a redirect is still never followed (#1527).
    redirect: "manual",
  });
  if (isRedirect(response.status)) {
    await cancelBody(response);
    return { status: response.status, json: undefined };
  }
  const text = await response.text();
  try {
    return { status: response.status, json: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: response.status, json: undefined };
  }
}

/** True when the admin token may be sent to this origin (see originProblem in deploy.ts). */
export function tokenSafeOrigin(origin: string): boolean {
  return originProblem(origin, { loopbackHttp: true }) === undefined;
}

export async function verify(origin: string, adminToken: string): Promise<Check[]> {
  const tokenProblem = tokenCharsProblem(adminToken);
  if (tokenProblem) throw new Error(`the admin token is not usable: ${tokenProblem}`);
  const originError = originProblem(origin, { loopbackHttp: true });
  if (originError) throw new Error(`refusing to send the admin token to ${shownOrigin(origin)}: ${originError}`);
  // The providers the deployment should offer are the ones its template allowlists.
  const template = readFileSync(join(root, "wrangler.template.jsonc"), "utf8");
  const expected = allowlistedProviders(template);
  const blocked = blockedActions(template);
  const checks: Check[] = [];
  const check: AddCheck = (name, ok, detail, authStatus) => {
    checks.push({ name, ok, detail, ...(!ok && authStatus && authRefusal(authStatus) ? { authFailure: true as const } : {}) });
  };

  const health = await request(origin, "GET", "/health");
  check("GET /health returns {\"ok\":true}", health.status === 200 && health.text.trim() === '{"ok":true}', describe(health));

  const setup = await request(origin, "GET", "/setup/");
  check("the account setup page is served at /setup/", setup.status === 200 && setup.text.includes("Connect your accounts"), detailOr(setup.status, `${setup.status}`));
  // Security headers from web/_headers (#79): the page that takes the admin token must not be frameable or load
  // anything but its own script.
  const csp = setup.headers.get("content-security-policy") ?? "";
  check(
    "the setup page has a strict Content-Security-Policy",
    setup.status === 200 && csp.includes("frame-ancestors 'none'") && csp.includes("script-src 'self'"),
    csp ? csp : "no Content-Security-Policy header",
  );
  const privacy = await request(origin, "GET", "/privacy/");
  check("the privacy policy is served at /privacy/", privacy.status === 200 && privacy.text.includes("SplitMind privacy policy"), detailOr(privacy.status, `${privacy.status}`));

  const discovery = await request(origin, "GET", "/.well-known/oauth-authorization-server");
  const issuer = (discovery.json as { issuer?: string } | undefined)?.issuer;
  check("OAuth discovery names this origin as issuer", discovery.status === 200 && issuer === origin, detailOr(discovery.status, `${discovery.status} issuer=${issuer}`));

  // The redirect allowlist (#77): a client that would send the code anywhere but Claude is refused at registration.
  const stranger = await request(origin, "POST", "/oauth/mcp/register", undefined, {
    client_name: "splitmind-verify (should be refused)",
    redirect_uris: ["https://splitmind-verify.invalid/callback"],
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  const refusal = (stranger.json as { error?: string } | undefined)?.error;
  check("a client with a non-Claude redirect URI can't register", stranger.status === 400, detailOr(stranger.status, `${stranger.status} ${refusal ?? ""}`.trim()));

  // The anonymous OAuth probes (#78). None of them can write to the gateway's KV: a client assertion is refused before the
  // library runs, an unknown client_id is refused before a grant is read, and an authorize GET for an unknown client is
  // an error page. They carry no credential, and the authorize probe never follows a redirect.
  const assertion = await formPost(origin, "/oauth/mcp/token", {
    grant_type: "refresh_token",
    refresh_token: "splitmind-verify",
    client_id: "https://splitmind-verify.invalid/client.json",
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: "splitmind-verify.invalid.assertion",
  });
  check(
    "the token endpoint refuses a client assertion",
    assertion.status === 401 &&
      assertion.json?.error === "invalid_client" &&
      String(assertion.json?.error_description).includes("not supported by this gateway"),
    detailOr(assertion.status, `${assertion.status} ${String(assertion.json?.error ?? "")}`.trim()),
  );
  const unknownClient = await formPost(origin, "/oauth/mcp/token", {
    grant_type: "refresh_token",
    refresh_token: "splitmind-verify",
    client_id: "splitmind-verify-unknown-client",
  });
  check(
    "the token endpoint reaches the OAuth library for an unknown client",
    unknownClient.status === 401 &&
      unknownClient.json?.error === "invalid_client" &&
      String(unknownClient.json?.error_description).includes("Client not found"),
    detailOr(unknownClient.status, `${unknownClient.status} ${String(unknownClient.json?.error ?? "")}`.trim()),
  );
  const authorize = await fetch(
    `${origin}/oauth/mcp/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: "splitmind-verify-unknown-client",
      redirect_uri: "https://splitmind-verify.invalid/callback",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      state: "splitmind-verify",
    })}`,
    { redirect: "manual" },
  );
  await authorize.text();
  check(
    "an authorize request for an unknown client is a local error page, not a redirect or a consent page",
    authorize.status === 400 && (authorize.headers.get("content-type") ?? "").toLowerCase().startsWith("text/plain"),
    `${authorize.status} ${authorize.headers.get("content-type") ?? "no content type"}`,
  );

  const anonymous = await request(origin, "POST", "/mcp", undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  check("POST /mcp without a token is refused", anonymous.status === 401, describe(anonymous));

  const created = await request(origin, "POST", "/api/runtime-tokens", adminToken, {
    name: "splitmind-verify (temporary)",
    allowedActions: [],
    blockedActions: [],
    allowedProxies: ["*"],
  });
  const record = created.json as { token?: string; record?: { id?: string } } | undefined;
  if (created.status !== 200 && created.status !== 201) {
    const hint = created.status === 401 ? "; is this the admin token, not the encryption key?" : "";
    check("create a temporary runtime token (admin token accepted)", false, describe(created) + hint, {
      status: created.status,
      carried: "admin",
    });
    return checks;
  }
  const token = record?.token;
  const tokenId = record?.record?.id;
  if (!token || !tokenId) {
    check("create a temporary runtime token (admin token accepted)", false, `${created.status} unexpected body`);
    return checks;
  }

  try {
    for (const service of expected) {
      const proxy = await request(origin, "POST", `/v1/proxy/${service}`, token, { method: "GET", path: "/" });
      check(`raw ${service} proxy is blocked by deployment policy`, proxy.status === 403 && proxy.json?.errorCode === "proxy_blocked", describe(proxy), { status: proxy.status, carried: "runtime" });
    }

    const providers = await request(origin, "GET", "/v1/providers", token);
    const services = Array.isArray(providers.json?.data)
      ? (providers.json.data as { service: string }[]).map((provider) => provider.service).sort()
      : [];
    const providersDetail = providers.status === 200 ? `200 [${services.join(", ")}]` : describe(providers);
    check(
      `only ${listOf(expected)} are offered`,
      providers.status === 200 && services.join(",") === expected.join(","),
      providersDetail,
      { status: providers.status, carried: "runtime" },
    );

    const outside = await request(origin, "POST", "/v1/actions/github.get_current_user", token, {});
    check(
      "an action outside the allowlist is refused",
      outside.status >= 400 && ["unknown_action", "action_not_allowed", "action_blocked"].includes(outside.json?.errorCode ?? ""),
      describe(outside),
      { status: outside.status, carried: "runtime" },
    );

    // Contrast: an allowlisted action gets past policy and fails later, on its input.
    const inside = await request(origin, "POST", "/v1/actions/notion.search", token, {});
    check(
      "an allowlisted action is not refused by policy",
      !["unknown_action", "action_not_allowed", "action_blocked"].includes(inside.json?.errorCode ?? "") && inside.status !== 401 && !isRedirect(inside.status),
      describe(inside),
      { status: inside.status, carried: "runtime" },
    );

    // Blocked ids sit inside an allowed provider (e.g. gmail.* minus mailbox settings), so the block must win.
    if (blocked.length > 0) {
      const isBlocked = (result: { json?: { errorCode?: string } }) => result.json?.errorCode === "action_blocked";
      const codes: string[] = [];
      const notBlocked: number[] = [];
      for (const actionId of blocked) {
        const refused = await request(origin, "POST", `/v1/actions/${encodeURIComponent(actionId)}`, token, {});
        codes.push(`${actionId}=${describe(refused)}`);
        if (!isBlocked(refused)) notBlocked.push(refused.status);
      }
      check(
        `the ${blocked.length} blocked action(s) are refused by policy`,
        notBlocked.length === 0,
        codes.join(", "),
        // An auth failure only when every answer that was not action_blocked was a 401; a mixed run is a plain failure.
        notBlocked.length > 0 && notBlocked.every((status) => status === 401) ? { status: 401, carried: "runtime" } : undefined,
      );
    }

    await checkGuardrail(origin, adminToken, token, check);
  } finally {
    const deleted = await request(origin, "DELETE", `/api/runtime-tokens/${encodeURIComponent(tokenId)}`, adminToken);
    check("temporary runtime token deleted", deleted.status >= 200 && deleted.status < 300, describe(deleted));
  }
  return checks;
}

async function checkGuardrail(
  origin: string,
  adminToken: string,
  token: string,
  check: AddCheck,
): Promise<void> {
  const listed = await request(origin, "GET", "/api/connections", adminToken);
  const rows = Array.isArray(listed.json) ? (listed.json as unknown as Connection[]) : [];
  for (const service of Object.keys(guardedWrites)) {
    const mine = rows.filter((row) => row.service === service);
    const defaults = mine.filter((row) => row.default || row.connectionName === "default");
    check(
      `no default ${service} connection`,
      listed.status === 200 && defaults.length === 0,
      detailOr(listed.status, `${listed.status} ${mine.length} connection(s): [${mine.map((row) => row.connectionName).join(", ")}]`),
      { status: listed.status, carried: "admin" },
    );
    if (defaults.length > 0) {
      // Never send the unnamed write when a default exists: it would land in that workspace.
      check(`unnamed ${service} write is refused`, false, "skipped: a default connection exists; rename it first");
      continue;
    }
    if (mine.length === 0) continue;

    // Signing in to the provider as the wrong account (e.g. the browser's current Google session) stores the same
    // account under a second alias, so a call naming either alias would act there.
    if (mine.length > 1) {
      // Notion's identity is its workspace when it has one, else the account (#177). The two kinds never equal each
      // other, so a workspace id that happens to match another connection's account id is not a repeat.
      const identityOf = (row: (typeof mine)[number]) =>
        service === "notion" && row.profile?.workspaceId
          ? `workspace:${row.profile.workspaceId}`
          : row.profile?.accountId && `account:${row.profile.accountId}`;
      const count = (id: string | undefined) => mine.filter((row) => id && identityOf(row) === id).length;
      const repeatedRows = mine.filter((row) => count(identityOf(row)) > 1);
      const repeated = repeatedRows.map((row) => row.connectionName);
      const sameWhat = repeatedRows.every((row) => identityOf(row)?.startsWith("workspace:")) ? "workspace" : "account";
      check(
        `each ${service} connection is a different ${service === "notion" ? "workspace" : "account"}`,
        repeated.length === 0,
        repeated.length === 0 ? `${mine.length} connection(s)` : `same ${sameWhat} under [${repeated.join(", ")}]`,
      );
    }

    const { actionId, input } = guardedWrites[service]!;
    const unnamed = await callTool(origin, token, "execute_action", { actionId, input });
    check(`unnamed ${service} write is refused (MCP execute_action, no connectionName)`, unnamed.result?.ok === false, detailOr(unnamed.status, toolError(unnamed.result)), { status: unnamed.status, carried: "runtime" });
    const named = await callTool(origin, token, "execute_action", { actionId, input, connectionName: "default" });
    const code = (named.result?.error as { code?: string } | undefined)?.code;
    check(`${service} write to connectionName "default" is refused`, named.result?.ok === false && code === "connection_not_found", detailOr(named.status, toolError(named.result)), { status: named.status, carried: "runtime" });
  }
}

// Terminals with bracketed paste wrap pasted text in ESC[200~ … ESC[201~; password managers can add whitespace.
export function cleanPastedSecret(raw: string): string {
  return raw.replace(/\u001b\[20[01]~/g, "").trim();
}

async function promptHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return await new Promise((done, fail) => {
    let value = "";
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          stdout.write("\n");
          done(value);
          return;
        }
        if (char === "\u0003") {
          stdin.setRawMode(false);
          fail(new Error("cancelled"));
          return;
        }
        value = char === "\u007f" ? value.slice(0, -1) : value + char;
      }
    };
    stdin.on("data", onData);
  });
}

/** True when an origin was given and deploy saved a different one. Compared exactly: a trailing "/" is a difference. */
export function originMismatch(given: string | undefined, saved: string | undefined): boolean {
  if (!given || !saved) return false;
  return given !== saved;
}

/** Asks a yes/no question on the terminal. Only "y" or "yes", in any case, is a yes; ^D, ^C and a closed stdin are no. */
async function confirm(question: string): Promise<boolean> {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((done) => {
    lines.question(question, done);
    lines.on("close", () => done(""));
    lines.on("SIGINT", () => done(""));
  });
  lines.close();
  return ["y", "yes"].includes(answer.trim().toLowerCase());
}

type SavedState = { origin?: string; lastTargets?: unknown };

/** Reads deploy's state file. A file that cannot be trusted comes back as a short reason, never its contents. */
function readState(path: string): SavedState | { unreadable: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { unreadable: code ? `cannot be read (${code})` : "cannot be read" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { unreadable: "not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { unreadable: "not a JSON object" };
  const state = parsed as SavedState;
  // Present but not a non-empty string is unreadable: an empty "" must not pass for "no saved origin".
  // The tests pin one reason for both, so the empty string shares "origin is not a string".
  if ("origin" in state && (typeof state.origin !== "string" || state.origin === "")) return { unreadable: "origin is not a string" };
  return state;
}

/** No state file is undefined; lstat (not existsSync) so a dangling symlink is unreadable rather than missing. */
export function loadState(path: string): SavedState | { unreadable: string } | undefined {
  try {
    lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    return { unreadable: code ? `cannot be read (${code})` : "cannot be read" };
  }
  return readState(path);
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { origin: { type: "string" }, "trust-origin": { type: "boolean" } } });
  const statePath = join(root, "splitmind.local.json");
  const state = loadState(statePath);
  const unreadable = state && "unreadable" in state ? state.unreadable : undefined;
  const savedState = state && !("unreadable" in state) ? state : undefined;
  const saved = savedState?.origin;
  const origin = values.origin ?? saved;
  if (!origin) {
    if (unreadable) {
      console.error(`verify: splitmind.local.json is unreadable (${unreadable}); pass --origin <origin> or re-run npm run deploy`);
      return 2;
    }
    console.error("verify: pass --origin https://<host> (no path), or deploy first so splitmind.local.json has one");
    return 2;
  }
  const originError = originProblem(origin, { loopbackHttp: true });
  if (originError) {
    console.error(values.origin ? `verify: --origin ${shownOrigin(origin)}: ${originError}` : `verify: the saved origin ${shownOrigin(origin)}: ${originError}`);
    return 2;
  }

  // The admin token goes to whatever origin this run names, so an origin that is not this deploy's needs a yes first.
  if (!values["trust-origin"]) {
    // Present but not a list of strings counts as an empty list; only an absent field means state from an older deploy.
    const reported = savedState?.lastTargets;
    const lastTargets =
      reported === undefined ? undefined : Array.isArray(reported) && reported.every((item) => typeof item === "string") ? (reported as string[]) : [];
    const isTarget = lastTargets?.includes(origin) ?? false;
    let refusal: string | undefined;
    let question: string | undefined;
    if (isTarget) {
      // The last deploy reported it as one of its targets: nothing to ask, even if it is not the saved origin.
    } else if (unreadable) {
      refusal = `verify: splitmind.local.json is unreadable (${unreadable}), so ${shownOrigin(origin)} cannot be checked against deploy's origin; pass --trust-origin to send the admin token there anyway`;
      question = `Send the admin token to ${shownOrigin(origin)}? splitmind.local.json is unreadable, so it cannot be checked against deploy's origin. [y/N] `;
    } else if (savedState && savedState.origin === undefined && savedState.lastTargets === undefined) {
      refusal = `verify: splitmind.local.json has no saved origin or targets, so ${shownOrigin(origin)} cannot be checked against deploy's origin; pass --trust-origin to send the admin token there anyway`;
      question = `Send the admin token to ${shownOrigin(origin)}? splitmind.local.json has no saved origin or targets, so it cannot be checked against deploy's origin. [y/N] `;
    } else if (originMismatch(values.origin, saved)) {
      refusal = `verify: --origin ${shownOrigin(origin)} is not the origin saved by deploy (${shownOrigin(saved ?? "")}); pass --trust-origin to send the admin token there anyway`;
      question = `Send the admin token to ${shownOrigin(origin)}? It is not the origin saved by deploy (${shownOrigin(saved ?? "")}). [y/N] `;
    } else if (lastTargets) {
      const listed = lastTargets.map(shownOrigin).join(", ") || "none";
      refusal = `verify: ${shownOrigin(origin)} was not among the last deploy's targets (${listed}); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin`;
      question = `Send the admin token to ${shownOrigin(origin)}? The last deploy did not report it as one of its targets (${listed}). [y/N] `;
    }
    if (refusal && question) {
      if (!isInteractive()) {
        console.error(refusal);
        return 2;
      }
      if (!(await confirm(question))) {
        console.error("verify: not sending the admin token; nothing was checked");
        return 2;
      }
    }
  }

  let adminToken = process.env.SPLITMIND_ADMIN_TOKEN?.trim();
  if (!adminToken) {
    if (!process.stdin.isTTY) {
      console.error("verify: set SPLITMIND_ADMIN_TOKEN, or run in a terminal to be prompted");
      return 2;
    }
    adminToken = cleanPastedSecret(await promptHidden("Admin token (input hidden): "));
  }

  const problem = tokenCharsProblem(adminToken);
  if (problem) {
    console.error(`verify: the admin token is not usable (${problem}); not sending it anywhere`);
    return 2;
  }

  console.log(`Verifying ${shownOrigin(origin)}`);
  const checks = await verify(origin, adminToken);
  for (const { name, ok, detail } of checks) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${detail})`);
  }
  const failed = checks.filter((item) => !item.ok).length;
  console.log(failed === 0 ? `All ${checks.length} checks passed.` : `${failed} of ${checks.length} checks failed.`);
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    const token = process.env.SPLITMIND_ADMIN_TOKEN?.trim();
    const message = (error as Error).message;
    console.error(`verify: ${token ? message.split(token).join("[redacted]") : message}`);
    process.exitCode = 1;
  }
}
