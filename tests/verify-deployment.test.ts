import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanPastedSecret, verify as verifyDeployment } from "../scripts/verify-deployment.ts";

// Runs the real scripts/verify-deployment.ts against a stand-in Worker: a local HTTP server that answers like
// OpenConnector does. One variant follows the SplitMind policy; the other leaves the raw proxy open.

const script = resolve(import.meta.dirname, "../scripts/verify-deployment.ts");
const ADMIN = "test-admin-token";
const RUNTIME = "test-runtime-token";
const OFFERED = ["slack", "gmail", "notion", "netlify", "cloudflare_dns", "cloudflare_worker", "mail_watch"];

interface Behaviour {
  proxyOpen: boolean;
  connections?: { service: string; connectionName: string; default: boolean; profile?: { accountId: string; workspaceId?: string } }[];
  blockOpen?: boolean;
  noCsp?: boolean;
  registrationOpen?: boolean;
  /** How the stand-in answers the OAuth probes (#78). Unset means the refusals the real gateway gives. */
  assertion?: "open" | "wrong-text" | "wrong-status" | "wrong-error";
  unknownClient?: "not-the-librarys-answer";
  authorize?: "redirects" | "shows-consent" | "not-found" | "html-400" | "json-400";
}

interface OAuthRequest {
  method: string;
  path: string;
  params: URLSearchParams;
  authorization: string | undefined;
}

let server: Server | undefined;
let deletedTokens: string[] = [];
let toolCalls: unknown[] = [];
let oauthRequests: OAuthRequest[] = [];

afterEach(async () => {
  if (server) await new Promise((done) => server!.close(done));
  server = undefined;
  deletedTokens = [];
  toolCalls = [];
  oauthRequests = [];
});

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function startWorker(behaviour: Behaviour): Promise<string> {
  let origin = "";
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const auth = request.headers.authorization;
    const url = request.url ?? "";
    const key = `${request.method} ${url}`;
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => route(request, response, key, url, auth, body));
  });
  const route = (request: IncomingMessage, response: ServerResponse, key: string, url: string, auth: string | undefined, body: string) => {
    const parsed = new URL(url, "http://stub.invalid");
    if (parsed.pathname === "/redirect-sink") {
      // Where the stand-in's redirect points. A probe that follows redirects ends up here.
      oauthRequests.push({ method: request.method ?? "", path: parsed.pathname, params: parsed.searchParams, authorization: auth });
      return send(response, 200, { followed: true });
    }
    if (parsed.pathname === "/oauth/mcp/token" || parsed.pathname === "/oauth/mcp/authorize") {
      const params = request.method === "GET" ? parsed.searchParams : new URLSearchParams(body);
      oauthRequests.push({ method: request.method ?? "", path: parsed.pathname, params, authorization: auth });
      if (request.method === "GET" && parsed.pathname === "/oauth/mcp/authorize") {
        if (behaviour.authorize === "redirects") {
          response.writeHead(302, { location: "/redirect-sink?error=invalid_request" });
          return response.end();
        }
        if (behaviour.authorize === "not-found") {
          // OAuth is not switched on: the route does not exist.
          response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          return response.end("Not found");
        }
        if (behaviour.authorize === "html-400") {
          response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          return response.end("<h1>Bad request</h1>");
        }
        if (behaviour.authorize === "json-400") return send(response, 400, { error: "invalid_request" });
        if (behaviour.authorize === "shows-consent") {
          response.writeHead(200, { "content-type": "text/html" });
          return response.end("<h1>Allow access?</h1>");
        }
        response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        return response.end("Invalid client_id");
      }
      if (request.method === "POST" && parsed.pathname === "/oauth/mcp/token") {
        if (params.has("client_assertion") || params.has("client_assertion_type")) {
          if (behaviour.assertion === "open") return send(response, 400, { error: "invalid_grant", error_description: "Grant not found" });
          if (behaviour.assertion === "wrong-text") return send(response, 401, { error: "invalid_client", error_description: "Client authentication failed." });
          if (behaviour.assertion === "wrong-status") return send(response, 400, { error: "invalid_client", error_description: "Client assertions are not supported by this gateway." });
          if (behaviour.assertion === "wrong-error") return send(response, 401, { error: "invalid_request", error_description: "Client assertions are not supported by this gateway." });
          return send(response, 401, { error: "invalid_client", error_description: "Client assertions are not supported by this gateway." });
        }
        if (behaviour.unknownClient) return send(response, 400, { error: "invalid_grant", error_description: "Grant not found" });
        return send(response, 401, { error: "invalid_client", error_description: "Client not found" });
      }
      return send(response, 405, { error: "method_not_allowed" });
    }
    if (key === "GET /health") return send(response, 200, '{"ok":true}\n');
    if (key === "GET /setup/") {
      const csp = "default-src 'none'; script-src 'self'; frame-ancestors 'none'";
      response.writeHead(200, { "content-type": "text/html", ...(behaviour.noCsp ? {} : { "content-security-policy": csp }) });
      return response.end("<h1>Connect your accounts</h1>");
    }
    if (key === "GET /privacy/") {
      response.writeHead(200, { "content-type": "text/html" });
      return response.end("<h1>SplitMind privacy policy</h1>");
    }
    if (key === "POST /oauth/mcp/register") {
      oauthRequests.push({ method: "POST", path: "/oauth/mcp/register", params: new URLSearchParams(), authorization: auth });
      return behaviour.registrationOpen
        ? send(response, 201, { client_id: "stranger" })
        : send(response, 400, { error: "invalid_client_metadata" });
    }
    if (key === "GET /.well-known/oauth-authorization-server") return send(response, 200, { issuer: origin });
    if (key === "POST /mcp" && auth !== `Bearer ${RUNTIME}`) return send(response, 401, { error: "invalid_token" });
    if (key === "POST /mcp") {
      const call = JSON.parse(body) as { params: { arguments: { connectionName?: string } } };
      toolCalls.push(call.params.arguments);
      const code = call.params.arguments.connectionName ? "connection_not_found" : "connection_required";
      const result = { structuredContent: { ok: false, error: { code } } };
      response.writeHead(200, { "content-type": "text/event-stream" });
      return response.end(`event: message\ndata: ${JSON.stringify({ result, jsonrpc: "2.0", id: 1 })}\n\n`);
    }
    if (key === "GET /api/connections") {
      if (auth !== `Bearer ${ADMIN}`) return send(response, 401, { errorCode: "unauthorized" });
      return send(response, 200, behaviour.connections ?? []);
    }
    if (key === "POST /api/runtime-tokens") {
      if (auth !== `Bearer ${ADMIN}`) return send(response, 401, { errorCode: "unauthorized" });
      return send(response, 201, { token: RUNTIME, record: { id: "token-1" } });
    }
    if (request.method === "DELETE" && url.startsWith("/api/runtime-tokens/")) {
      deletedTokens.push(url.slice("/api/runtime-tokens/".length));
      return send(response, 200, { ok: true });
    }
    if (auth !== `Bearer ${RUNTIME}`) return send(response, 401, { errorCode: "unauthorized" });
    if (url.startsWith("/v1/proxy/")) {
      return behaviour.proxyOpen
        ? send(response, 200, { success: true, data: { status: 200 } })
        : send(response, 403, { success: false, errorCode: "proxy_blocked" });
    }
    if (key === "GET /v1/providers") return send(response, 200, { success: true, data: OFFERED.map((service) => ({ service })) });
    if (key === "POST /v1/actions/github.get_current_user") return send(response, 404, { success: false, errorCode: "unknown_action" });
    if (url.startsWith("/v1/actions/gmail.update_") || url === "/v1/actions/gmail.stop_watch") {
      return behaviour.blockOpen
        ? send(response, 400, { success: false, errorCode: "invalid_input" })
        : send(response, 400, { success: false, errorCode: "action_blocked" });
    }
    if (key === "POST /v1/actions/notion.search") return send(response, 400, { success: false, errorCode: "invalid_input" });
    return send(response, 500, { unexpected: key });
  };
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return origin;
}

async function verify(origin: string, adminToken: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [script, "--origin", origin], {
    env: { ...process.env, SPLITMIND_ADMIN_TOKEN: adminToken },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const status = await new Promise<number | null>((done) => child.on("close", done));
  return { status, stdout, stderr };
}

describe("scripts/verify-deployment.ts", () => {
  it("passes every check on a Worker that follows the policy, and cleans up its token", async () => {
    const origin = await startWorker({ proxyOpen: false });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("PASS  raw notion proxy is blocked by deployment policy  (403 proxy_blocked)");
    expect(result.stdout).toContain("PASS  raw gmail proxy is blocked by deployment policy  (403 proxy_blocked)");
    expect(result.stdout).toContain("PASS  only cloudflare_dns, cloudflare_worker, gmail, mail_watch, netlify, notion and slack are offered  (200 [cloudflare_dns, cloudflare_worker, gmail, mail_watch, netlify, notion, slack])",);
    expect(result.stdout).toContain("PASS  the 5 blocked action(s) are refused by policy  (gmail.stop_watch=400 action_blocked, ");
    expect(result.stdout).toContain("PASS  no default gmail connection  (200 0 connection(s): [])");
    expect(result.stdout).toContain("PASS  an action outside the allowlist is refused  (404 unknown_action)");
    expect(result.stdout).toContain("PASS  no default notion connection  (200 0 connection(s): [])");
    expect(result.stdout).toContain("PASS  a client with a non-Claude redirect URI can't register  (400 invalid_client_metadata)");
    expect(result.stdout).toContain("All 28 checks passed.");
    expect(result.status).toBe(0);
    expect(deletedTokens).toEqual(["token-1"]);
  });

  it("fails when the setup page has no Content-Security-Policy", async () => {
    const origin = await startWorker({ proxyOpen: false, noCsp: true });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("FAIL  the setup page has a strict Content-Security-Policy  (no Content-Security-Policy header)");
    expect(result.status).toBe(1);
  });

  it("fails when any client may register, whatever its redirect URI", async () => {
    const origin = await startWorker({ proxyOpen: false, registrationOpen: true });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("FAIL  a client with a non-Claude redirect URI can't register  (201)");
    expect(result.status).toBe(1);
  });

  it("fails when the raw proxy is open, and still deletes its token", async () => {
    const origin = await startWorker({ proxyOpen: true });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("FAIL  raw slack proxy is blocked by deployment policy  (200)");
    expect(result.stdout).toContain("7 of 28 checks failed.");
    expect(result.status).toBe(1);
    expect(deletedTokens).toEqual(["token-1"]);
  });

  it("checks that writes naming no account are refused when only named connections exist", async () => {
    const origin = await startWorker({
      proxyOpen: false,
      connections: [
        { service: "notion", connectionName: "notion_a", default: false, profile: { accountId: "bot-A" } },
        { service: "notion", connectionName: "notion_b", default: false, profile: { accountId: "bot-B" } },
      ],
    });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("PASS  no default notion connection  (200 2 connection(s): [notion_a, notion_b])");
    expect(result.stdout).toContain("PASS  each notion connection is a different workspace  (2 connection(s))");
    expect(result.stdout).toContain(
      "PASS  unnamed notion write is refused (MCP execute_action, no connectionName)  (ok=false connection_required)",
    );
    expect(result.stdout).toContain('PASS  notion write to connectionName "default" is refused  (ok=false connection_not_found)');
    expect(result.status).toBe(0);
    expect(toolCalls).toEqual([
      { actionId: "notion.create_page", input: { parent: { page_id: "00000000000000000000000000000000" }, properties: {} } },
      {
        actionId: "notion.create_page",
        input: { parent: { page_id: "00000000000000000000000000000000" }, properties: {} },
        connectionName: "default",
      },
    ]);
  });

  it("fails when a blocked action gets past policy", async () => {
    const origin = await startWorker({ proxyOpen: false, blockOpen: true });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("FAIL  the 5 blocked action(s) are refused by policy  (gmail.stop_watch=400 invalid_input, ");
    expect(result.status).toBe(1);
  });

  it("fails when one Google account is connected under two aliases", async () => {
    const origin = await startWorker({
      proxyOpen: false,
      connections: [
        { service: "gmail", connectionName: "personal", default: false, profile: { accountId: "a@example.com" } },
        { service: "gmail", connectionName: "work", default: false, profile: { accountId: "a@example.com" } },
        { service: "gmail", connectionName: "side", default: false, profile: { accountId: "b@example.com" } },
      ],
    });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("FAIL  each gmail connection is a different account  (same account under [personal, work])");
    expect(result.stdout).toContain(
      "PASS  unnamed gmail write is refused (MCP execute_action, no connectionName)  (ok=false connection_required)",
    );
    expect(result.status).toBe(1);
  });

  describe("a Notion connection's identity is its workspace (#177)", () => {
    type Row = { service: string; connectionName: string; default: boolean; profile?: { accountId: string; workspaceId?: string } };
    const notion = (connectionName: string, accountId: string, workspaceId?: string): Row => ({
      service: "notion",
      connectionName,
      default: false,
      profile: workspaceId === undefined ? { accountId } : { accountId, workspaceId },
    });

    it("passes two workspaces reached by the same user", async () => {
      const origin = await startWorker({
        proxyOpen: false,
        connections: [notion("notion_a", "user-1", "ws-A"), notion("notion_b", "user-1", "ws-B")],
      });

      const result = await verify(origin, ADMIN);

      expect(result.stdout).toContain("PASS  each notion connection is a different workspace  (2 connection(s))");
      expect(result.stdout).not.toContain("each notion connection is a different account");
      expect(result.status).toBe(0);
    });

    it("fails two users on the same workspace, naming both aliases", async () => {
      const origin = await startWorker({
        proxyOpen: false,
        connections: [notion("notion_a", "user-1", "ws-A"), notion("notion_b", "user-2", "ws-A"), notion("notion_c", "user-3", "ws-C")],
      });

      const result = await verify(origin, ADMIN);

      expect(result.stdout).toContain("FAIL  each notion connection is a different workspace  (same workspace under [notion_a, notion_b])");
      expect(result.stdout).not.toMatch(/same account under \[[^\]]*notion_c/);
      expect(result.status).toBe(1);
    });

    it("falls back to accountId when neither connection has a workspaceId", async () => {
      const same = await startWorker({
        proxyOpen: false,
        connections: [notion("notion_a", "user-1"), notion("notion_b", "user-1")],
      });
      const sameResult = await verify(same, ADMIN);
      expect(sameResult.stdout).toContain(
        "FAIL  each notion connection is a different workspace  (same account under [notion_a, notion_b])",
      );
      expect(sameResult.status).toBe(1);

      const different = await startWorker({
        proxyOpen: false,
        connections: [notion("notion_a", "user-1"), notion("notion_b", "user-2")],
      });
      const differentResult = await verify(different, ADMIN);
      expect(differentResult.stdout).toContain("PASS  each notion connection is a different workspace  (2 connection(s))");
      expect(differentResult.status).toBe(0);
    });

    it("never matches a connection that has a workspaceId with one that has only an accountId", async () => {
      const origin = await startWorker({
        proxyOpen: false,
        connections: [notion("notion_a", "user-1", "ws-A"), notion("notion_b", "user-1")],
      });

      const result = await verify(origin, ADMIN);

      expect(result.stdout).toContain("PASS  each notion connection is a different workspace  (2 connection(s))");
      expect(result.status).toBe(0);
    });

    it("does not match a workspaceId that equals another connection's accountId", async () => {
      const origin = await startWorker({
        proxyOpen: false,
        connections: [notion("notion_a", "user-1", "shared"), notion("notion_b", "shared")],
      });

      const result = await verify(origin, ADMIN);

      expect(result.stdout).toContain("PASS  each notion connection is a different workspace  (2 connection(s))");
    });

    it("treats an empty workspaceId as absent, so the accountId rule applies", async () => {
      const origin = await startWorker({
        proxyOpen: false,
        connections: [notion("notion_a", "user-1", ""), notion("notion_b", "user-1", "")],
      });

      const result = await verify(origin, ADMIN);

      expect(result.stdout).toContain(
        "FAIL  each notion connection is a different workspace  (same account under [notion_a, notion_b])",
      );
    });

    it("leaves Gmail on accountId with the account label, ignoring any workspaceId", async () => {
      const origin = await startWorker({
        proxyOpen: false,
        connections: [
          { service: "gmail", connectionName: "personal", default: false, profile: { accountId: "a@example.com", workspaceId: "ws-1" } },
          { service: "gmail", connectionName: "work", default: false, profile: { accountId: "a@example.com", workspaceId: "ws-2" } },
        ],
      });

      const result = await verify(origin, ADMIN);

      expect(result.stdout).toContain("FAIL  each gmail connection is a different account  (same account under [personal, work])");
      expect(result.stdout).not.toContain("each gmail connection is a different workspace");
    });
  });

  it("never sends the unnamed write when a default connection exists", async () => {
    const origin = await startWorker({
      proxyOpen: false,
      connections: [{ service: "slack", connectionName: "default", default: true }],
    });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("FAIL  no default slack connection  (200 1 connection(s): [default])");
    expect(result.stdout).toContain("FAIL  unnamed slack write is refused  (skipped: a default connection exists; rename it first)");
    expect(result.status).toBe(1);
    expect(toolCalls).toEqual([]);
  });

  it("never prints the admin token", async () => {
    const origin = await startWorker({ proxyOpen: false });

    const wrong = await verify(origin, "not-the-admin-token");

    expect(wrong.stdout).toContain(
      "FAIL  create a temporary runtime token (admin token accepted)  (401 unauthorized; is this the admin token, not the encryption key?)",
    );
    expect(wrong.status).toBe(1);
    expect(wrong.stdout + wrong.stderr).not.toContain("not-the-admin-token");
  });
});

describe("scripts/verify-deployment.ts OAuth probes (#78)", () => {
  const probesFor = (path: string) => oauthRequests.filter((entry) => entry.path === path);

  it("sends a client_assertion token request, an unknown-client token request and an authorize GET for an unknown client", async () => {
    const origin = await startWorker({ proxyOpen: false });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("All 28 checks passed.");
    expect(result.status).toBe(0);
    const tokenPosts = probesFor("/oauth/mcp/token").filter((entry) => entry.method === "POST");
    const withAssertion = tokenPosts.filter((entry) => entry.params.has("client_assertion") || entry.params.has("client_assertion_type"));
    const without = tokenPosts.filter((entry) => !entry.params.has("client_assertion") && !entry.params.has("client_assertion_type"));
    expect(withAssertion).toHaveLength(1);
    expect(without).toHaveLength(1);
    expect(without[0]!.params.get("client_id")).toBeTruthy();
    const authorizeGets = probesFor("/oauth/mcp/authorize");
    expect(authorizeGets).toHaveLength(1);
    expect(authorizeGets[0]!.method).toBe("GET");
    expect(authorizeGets[0]!.params.get("client_id")).toBeTruthy();
  });

  it("makes no request that could write to the gateway's KV, and sends no credential with the probes", async () => {
    const origin = await startWorker({ proxyOpen: false });

    await verify(origin, ADMIN);

    // The refused registration the allowlist check already made, two token requests and one authorize GET. Nothing is
    // approved, denied or registered for real.
    expect(oauthRequests).toHaveLength(4);
    expect(probesFor("/oauth/mcp/register")).toHaveLength(1);
    expect(oauthRequests.filter((entry) => entry.path === "/oauth/mcp/authorize" && entry.method !== "GET")).toEqual([]);
    for (const entry of oauthRequests.filter((item) => item.path !== "/oauth/mcp/register")) {
      expect(entry.authorization).toBeUndefined();
    }
  });

  it.each([
    ["the gateway does not refuse a client assertion", { assertion: "open" }],
    ["the refusal has another description", { assertion: "wrong-text" }],
    ["the refusal is not a 401", { assertion: "wrong-status" }],
    ["the refusal is not invalid_client", { assertion: "wrong-error" }],
    ["an unknown client_id is not answered with the library's Client not found", { unknownClient: "not-the-librarys-answer" }],
    ["an authorize GET for an unknown client redirects", { authorize: "redirects" }],
    ["an authorize GET for an unknown client shows the consent page", { authorize: "shows-consent" }],
    ["an authorize GET for an unknown client answers 404 because OAuth is off", { authorize: "not-found" }],
    ["an authorize GET for an unknown client answers 400 as HTML", { authorize: "html-400" }],
    ["an authorize GET for an unknown client answers 400 as JSON", { authorize: "json-400" }],
  ] as [string, Partial<Behaviour>][])("fails exactly one check when %s", async (_name, behaviour) => {
    const origin = await startWorker({ proxyOpen: false, ...behaviour });

    const result = await verify(origin, ADMIN);

    expect(result.stdout).toContain("1 of 28 checks failed.");
    expect(result.stdout.split("\n").filter((line) => line.startsWith("FAIL  "))).toHaveLength(1);
    expect(result.status).toBe(1);
    expect(deletedTokens).toEqual(["token-1"]);
    // The authorize probe reads the first answer and never follows a redirect to a client's callback.
    expect(probesFor("/redirect-sink")).toEqual([]);
  });
});

describe("cleanPastedSecret", () => {
  it("strips bracketed-paste markers and surrounding whitespace", () => {
    expect(cleanPastedSecret("\u001b[200~abc+/=\u001b[201~")).toBe("abc+/=");
    expect(cleanPastedSecret("  abc+/= \t")).toBe("abc+/=");
    expect(cleanPastedSecret("abc+/=")).toBe("abc+/=");
  });
});

describe("an admin token that cannot be sent as a header (R6)", () => {
  // A line break inside the token (a trailing one would be trimmed): fetch would throw with the whole header in its message.
  const left = "L".repeat(24);
  const right = "R".repeat(24);

  function expectRefused(result: { status: number | null; stdout: string; stderr: string }): void {
    expect(result.status).not.toBe(0);
    const output = result.stdout + result.stderr;
    expect(output).not.toContain(left);
    expect(output).not.toContain(right);
    expect(result.stderr).toMatch(/not usable/i);
    expect(result.stderr).toContain("printable ASCII");
    expect(result.stderr).toContain("control characters");
    expect(result.stdout).not.toMatch(/^(PASS|FAIL) {2}/m);
  }

  it("refuses a token with an embedded newline before any request, without printing any of it", async () => {
    const origin = await startWorker({ proxyOpen: false });

    const result = await verify(origin, `${left}\n${right}`);

    expectRefused(result);
    expect(deletedTokens).toEqual([]);
    expect(toolCalls).toEqual([]);
  });

  it("refuses an embedded carriage return, tab and space the same way", async () => {
    const origin = await startWorker({ proxyOpen: false });
    // (NUL cannot be put in an environment variable at all.)
    for (const separator of ["\r", "\t", " "]) {
      expectRefused(await verify(origin, `${left}${separator}${right}`));
    }
  });

  it("still accepts an ordinary printable token (control)", async () => {
    const origin = await startWorker({ proxyOpen: false });

    const result = await verify(origin, ADMIN);

    expect(result.status).toBe(0);
  });
});

describe("verify() guards the admin token itself (#208)", () => {
  // Calls the exported verify() directly, so a future caller that skips the callers' own checks is still safe.
  const left = "L".repeat(24);
  const right = "R".repeat(24);
  const TOKEN_MESSAGE = "the admin token is not usable: must be printable ASCII with no spaces or control characters";

  /** Every fetch verify() makes, passed through to the real fetch (so a stand-in server still answers). */
  function watchFetch() {
    const real = globalThis.fetch;
    const urls: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return real(input, init);
    });
    return { urls, spy };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("the token's characters", () => {
    const badTokens: [string, string][] = [
      ["an embedded newline", `${left}\n${right}`],
      ["an embedded carriage return", `${left}\r${right}`],
      ["an embedded tab", `${left}\t${right}`],
      ["an embedded space", `${left} ${right}`],
      ["a DEL character", `${left}\u007f${right}`],
      ["a non-ASCII character", `${left}\u00e9${right}`],
      ["a trailing newline", `${left}\n`],
      ["nothing at all", ""],
    ];

    for (const [label, token] of badTokens) {
      it(`rejects ${label} before any request, with the stated message and without the token in it`, async () => {
        const origin = await startWorker({ proxyOpen: false });
        const { urls } = watchFetch();

        const failure = await verifyDeployment(origin, token).then(
          () => undefined,
          (error: unknown) => error as Error,
        );

        expect(failure, "verify() should have rejected").toBeInstanceOf(Error);
        expect(failure!.message).toBe(TOKEN_MESSAGE);
        expect(failure!.message).not.toContain(left);
        expect(failure!.message).not.toContain(right);
        expect(urls).toEqual([]);
        expect(deletedTokens).toEqual([]);
        expect(toolCalls).toEqual([]);
      });
    }

    it("still runs every check for an ordinary printable token on a loopback http origin (control)", async () => {
      const origin = await startWorker({ proxyOpen: false });

      const checks = await verifyDeployment(origin, ADMIN);

      expect(checks).toHaveLength(28);
      expect(checks.filter((check) => !check.ok)).toEqual([]);
      expect(deletedTokens).toEqual(["token-1"]);
    });
  });

  describe("the origin", () => {
    const refused = (origin: string) => `refusing to send the admin token to ${origin}: use https`;

    const unsafeOrigins = [
      "http://example.invalid",
      "http://example.invalid:8080",
      "http://example.com",
      "http://127.0.0.1.example.invalid",
      "http://localhost.example.invalid",
      "http://localhost@example.invalid",
      "http://127.0.0.1@example.invalid",
      "http://[::1]@example.invalid",
      "http://localhostx",
      "http://10.0.0.5",
    ];

    for (const origin of unsafeOrigins) {
      it(`rejects ${origin} before any request, naming it and saying to use https`, async () => {
        const { urls } = watchFetch();

        const failure = await verifyDeployment(origin, ADMIN).then(
          () => undefined,
          (error: unknown) => error as Error,
        );

        expect(failure, "verify() should have rejected").toBeInstanceOf(Error);
        expect(failure!.message).toBe(refused(origin));
        expect(failure!.message).not.toContain(ADMIN);
        expect(urls).toEqual([]);
      });
    }

    it("sends the bearer header to an https origin (control: https is allowed; the stubbed fetch answers 500)", async () => {
      const seen: { url: string; authorization: string | null }[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        seen.push({
          url: String(input instanceof Request ? input.url : input),
          authorization: new Headers(init?.headers).get("authorization"),
        });
        return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
      });

      const outcome = await verifyDeployment("https://worker.example.invalid", ADMIN).then(
        () => undefined,
        (error: unknown) => error as Error,
      );

      // Whatever verify() makes of the 500s, it must not have refused the origin or the token.
      expect(outcome?.message ?? "").not.toMatch(/refusing|not usable/);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((request) => request.url.startsWith("https://worker.example.invalid/"))).toBe(true);
      expect(seen.some((request) => request.authorization === `Bearer ${ADMIN}`)).toBe(true);
    });

    it("accepts http://localhost:<port> (loopback never leaves the machine)", async () => {
      const origin = await startWorker({ proxyOpen: false });
      const localhost = origin.replace("127.0.0.1", "localhost");

      const checks = await verifyDeployment(localhost, ADMIN);

      // The stand-in names 127.0.0.1 as its issuer, so only that one check differs; every request was still sent.
      expect(checks).toHaveLength(28);
      expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(["OAuth discovery names this origin as issuer"]);
      expect(deletedTokens).toEqual(["token-1"]);
    });

    it("accepts http://[::1]:<port> (loopback)", async () => {
      const requests: string[] = [];
      const v6 = createServer((request, response) => {
        requests.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
        send(response, 500, { unexpected: request.url });
      });
      const listening = await new Promise<boolean>((done) => {
        v6.once("error", () => done(false));
        v6.listen(0, "::1", () => done(true));
      });
      if (!listening) return; // no IPv6 loopback on this machine
      try {
        const port = (v6.address() as AddressInfo).port;

        const outcome = await verifyDeployment(`http://[::1]:${port}`, ADMIN).then(
          () => undefined,
          (error: unknown) => error as Error,
        );

        expect(outcome?.message ?? "").not.toMatch(/refusing|not usable/);
        expect(requests.length).toBeGreaterThan(0);
        expect(requests.some((line) => line.endsWith(`Bearer ${ADMIN}`))).toBe(true);
      } finally {
        await new Promise((done) => v6.close(done));
      }
    });
  });
});

describe("npm run verify (main) applies the same origin and token rules (#208)", () => {
  const MAIN_TOKEN_MESSAGE =
    "verify: the admin token is not usable (must be printable ASCII with no spaces or control characters); not sending it anywhere";

  async function runWith(args: string[], token: string) {
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, SPLITMIND_ADMIN_TOKEN: token } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const status = await new Promise<number | null>((done) => child.on("close", done));
    return { status, stdout, stderr };
  }

  for (const origin of ["http://example.com", "http://example.invalid", "http://localhost.example.invalid", "http://localhost@example.invalid"]) {
    it(`--origin ${origin} exits 2 with the https hint, before printing or sending anything`, async () => {
      const result = await runWith(["--origin", origin], ADMIN);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("verify: pass --origin https://<host> (no path)");
      expect(result.stdout).not.toContain("Verifying");
      expect(result.stdout).not.toMatch(/^(PASS|FAIL) {2}/m);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    });
  }

  it("--origin http://localhost:<port> is still accepted (loopback) and the run goes ahead", async () => {
    const origin = await startWorker({ proxyOpen: false });

    const result = await runWith(["--origin", origin.replace("127.0.0.1", "localhost")], ADMIN);

    // Exit 1, not 2: it ran (the stand-in's issuer says 127.0.0.1, so one check fails) instead of refusing the origin.
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("Verifying http://localhost:");
    expect(result.stdout).toContain("1 of 28 checks failed.");
    expect(deletedTokens).toEqual(["token-1"]);
  });

  it("a bad admin token is refused with the full message, including 'must be printable ASCII', and nothing is sent", async () => {
    const origin = await startWorker({ proxyOpen: false });
    const left = "L".repeat(24);
    const right = "R".repeat(24);

    const result = await runWith(["--origin", origin], `${left}\n${right}`);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(MAIN_TOKEN_MESSAGE);
    expect(result.stdout + result.stderr).not.toContain(left);
    expect(result.stdout + result.stderr).not.toContain(right);
    expect(deletedTokens).toEqual([]);
    expect(toolCalls).toEqual([]);
  });
});
