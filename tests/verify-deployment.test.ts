import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { httpRegexLiterals } from "./regex-literals.ts";
import * as verifyModule from "../scripts/verify-deployment.ts";
import { cleanPastedSecret, originMismatch, tokenSafeOrigin, verify as verifyDeployment } from "../scripts/verify-deployment.ts";

// Runs the real scripts/verify-deployment.ts against a stand-in Worker: a local HTTP server that answers like
// OpenConnector does. One variant follows the SplitMind policy; the other leaves the raw proxy open.

const script = resolve(import.meta.dirname, "../scripts/verify-deployment.ts");
const ADMIN = "test-admin-token";
const RUNTIME = "test-runtime-token";
const OFFERED = ["slack", "gmail", "notion", "netlify", "cloudflare_dns", "cloudflare_worker", "mail_watch"];

// #223: how an origin-like value is named in a message. Written out by hand, value by value (userinfo up to its last "@"
// becomes "***@"; a value with a control character, a space or a non-ASCII character is shown as a JSON string). Any value
// not listed is shown as it is.
const SHOWN: Record<string, string> = {
  "http://localhost@example.invalid": "http://***@example.invalid",
  "http://127.0.0.1@example.invalid": "http://***@example.invalid",
  "http://[::1]@example.invalid": "http://***@example.invalid",
  "https://a@b.example": "https://***@b.example",
  "https://user:secret@b.example": "https://***@b.example",
  "https://b.example\n": '"https://b.example\\n"',
  "https://b.example\u0001": '"https://b.example\\u0001"',
  "https://b.example\r\n": '"https://b.example\\r\\n"',
  "https://b.\texample": '"https://b.\\texample"',
  " https://b.example": '" https://b.example"',
  "not a url": '"not a url"',
};
const shown = (origin: string): string => SHOWN[origin] ?? origin;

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
    const refused = (origin: string, problem: string) => `refusing to send the admin token to ${origin}: ${problem}`;
    // #213: the problem text now comes from the one shared predicate. Plain http is for 127.0.0.1 and [::1] only, and an
    // origin that `new URL` would rewrite (userinfo here) is named in its canonical form instead.
    const HTTP_ONLY_LOOPBACK = "use https (plain http only for 127.0.0.1 or [::1])";

    const unsafeOrigins: [string, string][] = [
      ["http://example.invalid", HTTP_ONLY_LOOPBACK],
      ["http://example.invalid:8080", HTTP_ONLY_LOOPBACK],
      ["http://example.com", HTTP_ONLY_LOOPBACK],
      ["http://127.0.0.1.example.invalid", HTTP_ONLY_LOOPBACK],
      ["http://localhost.example.invalid", HTTP_ONLY_LOOPBACK],
      // R1 (round 2): the canonical form http://example.invalid would itself be refused, so no hint toward it.
      ["http://localhost@example.invalid", HTTP_ONLY_LOOPBACK],
      ["http://127.0.0.1@example.invalid", HTTP_ONLY_LOOPBACK],
      ["http://[::1]@example.invalid", HTTP_ONLY_LOOPBACK],
      ["http://Example.com", HTTP_ONLY_LOOPBACK],
      ["http://[::ffff:127.0.0.1]", HTTP_ONLY_LOOPBACK],
      ["http://[::ffff:127.0.0.1]:8787", HTTP_ONLY_LOOPBACK],
      ["http://localhostx", HTTP_ONLY_LOOPBACK],
      ["http://10.0.0.5", HTTP_ONLY_LOOPBACK],
    ];

    for (const [origin, problem] of unsafeOrigins) {
      it(`rejects ${origin} before any request, naming it and giving the shared predicate's problem`, async () => {
        const { urls } = watchFetch();

        const failure = await verifyDeployment(origin, ADMIN).then(
          () => undefined,
          (error: unknown) => error as Error,
        );

        expect(failure, "verify() should have rejected").toBeInstanceOf(Error);
        expect(failure!.message).toBe(refused(shown(origin), problem));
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

    it("accepts http://127.0.0.1:<port> (loopback never leaves the machine)", async () => {
      const origin = await startWorker({ proxyOpen: false });
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const checks = await verifyDeployment(origin, ADMIN);

      expect(checks).toHaveLength(28);
      expect(checks.filter((check) => !check.ok)).toEqual([]);
      expect(deletedTokens).toEqual(["token-1"]);
    });

    // Whether this machine has an IPv6 loopback address, decided when the file is collected so a machine without one
    // reports the test as skipped instead of passing it without running anything (#213).
    const hasIpv6Loopback = Object.values(networkInterfaces())
      .flat()
      .some((address) => address?.address === "::1");

    it.skipIf(!hasIpv6Loopback)("accepts http://[::1]:<port> (loopback)", async () => {
      const requests: string[] = [];
      const v6 = createServer((request, response) => {
        requests.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
        send(response, 500, { unexpected: request.url });
      });
      await new Promise<void>((done, fail) => {
        v6.once("error", fail);
        v6.listen(0, "::1", done);
      });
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

  const MAIN_PROBLEMS: [string, string][] = [
    ["http://example.com", "use https (plain http only for 127.0.0.1 or [::1])"],
    ["http://example.invalid", "use https (plain http only for 127.0.0.1 or [::1])"],
    ["http://localhost.example.invalid", "use https (plain http only for 127.0.0.1 or [::1])"],
    ["http://localhost@example.invalid", "use https (plain http only for 127.0.0.1 or [::1])"],
    ["http://[::ffff:127.0.0.1]", "use https (plain http only for 127.0.0.1 or [::1])"],
  ];
  for (const [origin, problem] of MAIN_PROBLEMS) {
    it(`--origin ${origin} exits 2 naming the problem (#213), before printing or sending anything`, async () => {
      const result = await runWith(["--origin", origin], ADMIN);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`verify: --origin ${shown(origin)}: ${problem}`);
      expect(result.stdout).not.toContain("Verifying");
      expect(result.stdout).not.toMatch(/^(PASS|FAIL) {2}/m);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    });
  }

  it("--origin http://127.0.0.1:<port> is still accepted (loopback) and the run goes ahead", async () => {
    const origin = await startWorker({ proxyOpen: false });

    const result = await runWith(["--origin", origin], ADMIN);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Verifying http://127.0.0.1:");
    expect(result.stdout).toContain("All 28 checks passed.");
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

// #204: `npm run verify --origin X` sends the admin token to X. When deploy saved a different origin, that is either a
// typo or a deliberate choice, so it asks (interactive) or refuses (not interactive) unless --trust-origin is given. The
// script runs from a throwaway checkout so each test controls splitmind.local.json.
describe("npm run verify asks before sending the admin token to an origin deploy did not save (#204)", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const SAVED = "https://saved.example";
  const OTHER = "https://other.example";
  const REFUSAL = (given: string, saved: string) =>
    `verify: --origin ${given} is not the origin saved by deploy (${saved}); pass --trust-origin to send the admin token there anyway`;
  const DECLINED = "verify: not sending the admin token; nothing was checked";
  const WORKERS_DEV = "https://splitmind.fake-subdomain.workers.dev";
  // #219: the refusal names the three ways out.
  const NOT_TARGET = (origin: string, targets: string) =>
    `verify: ${origin} was not among the last deploy's targets (${targets}); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin`;
  const TARGET_QUESTION = (origin: string, targets: string) =>
    `Send the admin token to ${origin}? The last deploy did not report it as one of its targets (${targets}). [y/N] `;
  const QUESTION = (given: string, saved: string) =>
    `Send the admin token to ${given}? It is not the origin saved by deploy (${saved}). [y/N] `;

  let dir: string;
  let checkoutScript: string;
  let requestLog: string;
  let recorder: string;
  let counting: Server | undefined;
  let countedRequests: { path: string; authorization: string | undefined }[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "splitmind-verify-"));
    mkdirSync(join(dir, "scripts"));
    for (const file of ["scripts/verify-deployment.ts", "scripts/deploy.ts", "wrangler.template.jsonc"]) copyFileSync(join(repoRoot, file), join(dir, file));
    checkoutScript = join(dir, "scripts/verify-deployment.ts");
    requestLog = join(dir, "requests.ndjson");
    // Replaces fetch with a recorder that answers 500 to everything, so no run can reach a real host.
    recorder = join(dir, "recorder.mjs");
    writeFileSync(
      recorder,
      [
        'import { appendFileSync } from "node:fs";',
        "globalThis.fetch = async (input, init = {}) => {",
        "  const url = new URL(String(input));",
        '  const authorization = new Headers(init.headers || {}).get("authorization") || "";',
        "  appendFileSync(process.env.REQUEST_LOG, JSON.stringify({ host: url.host, path: url.pathname, authorization }) + String.fromCharCode(10));",
        '  return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });',
        "};",
        "",
      ].join("\n"),
    );
    countedRequests = [];
  });

  afterEach(async () => {
    if (counting) await new Promise((done) => counting!.close(done));
    counting = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function save(origin: string | undefined, lastTargets?: unknown): void {
    writeFileSync(
      join(dir, "splitmind.local.json"),
      JSON.stringify({ workerName: "splitmind", ...(origin === undefined ? {} : { origin }), ...(lastTargets === undefined ? {} : { lastTargets }) }),
    );
  }

  function recorded(): { host: string; path: string; authorization: string }[] {
    return existsSync(requestLog)
      ? readFileSync(requestLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { host: string; path: string; authorization: string })
      : [];
  }

  /** A server that records every request and answers 500: a refused run must never reach it. */
  async function startCounting(): Promise<string> {
    counting = createServer((request, response) => {
      countedRequests.push({ path: request.url ?? "", authorization: request.headers.authorization });
      send(response, 500, {});
    });
    await new Promise<void>((done) => counting!.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(counting.address() as AddressInfo).port}`;
  }

  function childEnv(token: string | null, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const { SPLITMIND_ADMIN_TOKEN: _outer, SPLITMIND_TEST_INTERACTIVE: _interactive, NODE_OPTIONS: _options, ...rest } = process.env;
    return { ...rest, ...(token === null ? {} : { SPLITMIND_ADMIN_TOKEN: token }), REQUEST_LOG: requestLog, ...extra };
  }

  /** Not interactive: stdin and stdout are pipes. */
  async function run(args: string[], token: string | null = ADMIN, extra: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [checkoutScript, ...args], { env: childEnv(token, extra), cwd: dir });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const status = await new Promise<number | null>((done) => child.on("close", done));
    return { status, stdout, stderr };
  }

  const withRecorder = () => ({ NODE_OPTIONS: `--import=${recorder}` });

  describe("A4: a different --origin, not interactive", () => {
    it("exits 2 with the pinned message and makes no request at all", async () => {
      save(SAVED);

      const result = await run(["--origin", OTHER], ADMIN, withRecorder());

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(REFUSAL(OTHER, SAVED));
      expect(result.stdout).not.toContain("Verifying");
      expect(result.stdout).not.toMatch(/^(PASS|FAIL) {2}/m);
      expect(recorded()).toEqual([]);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    });

    it("refuses before asking for a token: with no token set, the message is the origin one, not the token one", async () => {
      save(SAVED);

      const result = await run(["--origin", OTHER], null, withRecorder());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(REFUSAL(OTHER, SAVED));
      expect(result.stderr).not.toContain("set SPLITMIND_ADMIN_TOKEN");
      expect(result.stdout + result.stderr).not.toContain("Admin token (input hidden)");
      expect(recorded()).toEqual([]);
    });

    it("a loopback origin that is not the saved one is refused too, and the server sees nothing", async () => {
      save(SAVED);
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(REFUSAL(origin, SAVED));
      expect(countedRequests).toEqual([]);
    });

    // #219: origins are compared exactly, so a saved origin that differs by a trailing slash is a different origin.
    it("a saved origin that differs only by its trailing slash is a mismatch: exit 2, nothing sent (#219)", async () => {
      const origin = await startCounting();
      save(`${origin}/`);

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(REFUSAL(origin, `${origin}/`));
      expect(countedRequests).toEqual([]);
    });

    it("the refusal names the saved origin exactly as it is in the file, trailing slash kept (#219)", async () => {
      save(`${SAVED}/`);

      const result = await run(["--origin", OTHER], ADMIN, withRecorder());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`verify: --origin ${OTHER} is not the origin saved by deploy (${SAVED}/); pass --trust-origin`);
      expect(recorded()).toEqual([]);
    });
  });

  describe("A5: --trust-origin skips the question", () => {
    it("with a mismatch it proceeds: the token goes to the given origin and the run ends 0 on a healthy Worker", async () => {
      save(SAVED);
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin, "--trust-origin"]);

      expect(result.stderr).not.toContain("is not the origin saved by deploy");
      expect(result.stdout).toContain(`Verifying ${origin}`);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.status, result.stderr).toBe(0);
      expect(deletedTokens).toEqual(["token-1"]);
    });

    it("with a mismatch and a Worker that fails verify's own checks, it gets as far as the existing failure path: exit 1, not 2", async () => {
      save(SAVED);

      const result = await run(["--origin", OTHER, "--trust-origin"], ADMIN, withRecorder());

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).not.toContain("is not the origin saved by deploy");
      expect(recorded().length).toBeGreaterThan(0);
      expect(recorded().every((request) => request.host === "other.example")).toBe(true);
      expect(recorded().some((request) => request.authorization === `Bearer ${ADMIN}`)).toBe(true);
    });

    it("is accepted when the origins are equal (it changes nothing there)", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin);

      const result = await run(["--origin", origin, "--trust-origin"]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
    });

    it("is accepted when nothing is saved", async () => {
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin, "--trust-origin"]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
    });

    it("still refuses a non-https origin: the flag trusts a different origin, not an unsafe one", async () => {
      save(SAVED);

      const result = await run(["--origin", "http://other.example", "--trust-origin"], ADMIN, withRecorder());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("verify: --origin http://other.example: use https (plain http only for 127.0.0.1 or [::1])");
      expect(recorded()).toEqual([]);
    });
  });

  describe("A6 (control): nothing to ask about", () => {
    // #229: a state file with neither origin nor lastTargets no longer counts as "nothing to ask about"; it is refused.
    it("a file with no origin and no lastTargets: --origin is refused, not used (#229), and nothing is sent", async () => {
      save(undefined);
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(
        `verify: splitmind.local.json has no saved origin or targets, so ${origin} cannot be checked against deploy's origin; pass --trust-origin to send the admin token there anyway`,
      );
      expect(result.stdout).not.toContain("Verifying");
      expect(result.stderr).not.toContain("saved by deploy");
      expect(countedRequests).toEqual([]);
    });

    it("no splitmind.local.json at all: --origin is used as before", async () => {
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stderr).not.toContain("saved by deploy");
    });

    it("equal origins: runs without a question", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin);

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.stdout + result.stderr).not.toContain("[y/N]");
    });

    it("origins that differ only by a trailing slash on the saved one are not equal: refused, not run (#219)", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(`${origin}/`);

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(REFUSAL(origin, `${origin}/`));
      expect(result.stdout).not.toContain("Verifying");
      expect(deletedTokens).toEqual([]);
    });

    it("no --origin: the saved origin is used, with no question", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin);

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`Verifying ${origin}`);
      expect(result.stdout + result.stderr).not.toContain("[y/N]");
    });
  });

  // #219: decided when the file is collected, so a machine without python3 or its pty module reports these as skipped.
  const hasPty = spawnSync("python3", ["-I", "-c", "import os, pty, select, signal"], { stdio: "ignore" }).status === 0;

  describe.skipIf(!hasPty)("interactive: stdin and stdout are a terminal", () => {
    // Python's pty gives the script a real terminal; node's spawn cannot. It types ANSWER when the question appears and
    // prints everything the terminal showed. Skipped when no python3 or pty is available (see hasPty above).
    const driver = () => {
      const file = join(dir, "pty-driver.py");
      writeFileSync(
        file,
        [
          "import os, pty, select, signal, sys, time",
          "answer = sys.argv[1].encode().decode('unicode_escape').encode()",
          "pid, fd = pty.fork()",
          "if pid == 0:",
          "    os.execv(sys.argv[2], sys.argv[2:])",
          "buf = b''",
          "sent = False",
          "deadline = time.time() + 40",
          "while time.time() < deadline:",
          "    ready, _, _ = select.select([fd], [], [], 0.2)",
          "    if not ready:",
          "        continue",
          "    try:",
          "        data = os.read(fd, 4096)",
          "    except OSError:",
          "        break",
          "    if not data:",
          "        break",
          "    buf += data",
          "    if not sent and b'[y/N]' in buf:",
          "        sent = True",
          "        os.write(fd, answer)",
          "    if b'Admin token (input hidden)' in buf:",
          "        os.kill(pid, signal.SIGKILL)",
          "        break",
          "else:",
          "    os.kill(pid, signal.SIGKILL)",
          "_, status = os.waitpid(pid, 0)",
          "sys.stdout.buffer.write(buf)",
          "sys.exit(os.waitstatus_to_exitcode(status))",
          "",
        ].join("\n"),
      );
      return file;
    };

    async function runTty(answer: string, args: string[], token: string | null = ADMIN) {
      const child = spawn("python3", ["-I", driver(), answer, process.execPath, checkoutScript, ...args], { env: childEnv(token), cwd: dir });
      let transcript = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (transcript += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const status = await new Promise<number | null>((done) => child.on("close", done));
      return { status, transcript: transcript.replace(/\r/g, ""), stderr };
    }

    it("asks the pinned question, naming the given and the saved origin", async () => {
      save(SAVED);
      const origin = await startCounting();

      const result = await runTty("n\r", ["--origin", origin]);

      expect(result.transcript).toContain(QUESTION(origin, SAVED));
      expect(countedRequests).toEqual([]);
    });

    for (const answer of ["y", "Y", "yes", "YES", "Yes"]) {
      it(`${answer} continues: the run goes ahead against the given origin`, async () => {
        save(SAVED);
        const origin = await startWorker({ proxyOpen: false });

        const result = await runTty(`${answer}\r`, ["--origin", origin]);

        expect(result.transcript).toContain(QUESTION(origin, SAVED));
        expect(result.transcript).toContain(`Verifying ${origin}`);
        expect(result.transcript).toContain("All 28 checks passed.");
        expect(result.status).toBe(0);
        expect(deletedTokens).toEqual(["token-1"]);
      });
    }

    for (const answer of ["n", "N", "no", "NO", "", "maybe", "yep", "ye", "y es", "yess", "sure"]) {
      it(`${JSON.stringify(answer)} does not continue: nothing is sent and the run does not verify`, async () => {
        save(SAVED);
        const origin = await startCounting();

        const result = await runTty(`${answer}\r`, ["--origin", origin]);

        expect(result.transcript).toContain(QUESTION(origin, SAVED));
        expect(countedRequests).toEqual([]);
        expect(result.transcript).not.toContain("Verifying");
        expect(result.transcript).not.toMatch(/^(PASS|FAIL) {2}/m);
        expect(result.transcript).not.toContain(ADMIN);
        // Round 2 (R2): declining is exit 2 with a message that says nothing was checked.
        expect(result.status).toBe(2);
        expect(result.transcript).toContain(DECLINED);
      });
    }

    it("the question comes before the token prompt: declining never asks for a token", async () => {
      save(SAVED);
      const origin = await startCounting();

      const result = await runTty("n\r", ["--origin", origin], null);

      expect(result.transcript).toContain(QUESTION(origin, SAVED));
      expect(result.transcript).not.toContain("Admin token (input hidden)");
      expect(countedRequests).toEqual([]);
    });

    for (const [name, keys] of [
      ["Ctrl-D (end of input)", "\u0004"],
      ["Ctrl-C", "\u0003"],
    ] as const) {
      it(`${name} at the question counts as no: exit 2 with the decline message, nothing sent, no unsettled top-level await`, async () => {
        save(SAVED);
        const origin = await startCounting();

        const result = await runTty(keys, ["--origin", origin]);

        expect(result.transcript).toContain(QUESTION(origin, SAVED));
        expect(result.transcript).toContain(DECLINED);
        expect(result.transcript).not.toMatch(/unsettled|Warning: Detected unsettled/i);
        expect(result.transcript).not.toContain("Verifying");
        expect(result.status).toBe(2);
        expect(countedRequests).toEqual([]);
      });
    }

    it("a yes with no SPLITMIND_ADMIN_TOKEN goes on to the hidden token prompt (and sends nothing before it)", async () => {
      save(SAVED);
      const origin = await startCounting();

      const result = await runTty("y\r", ["--origin", origin], null);

      expect(result.transcript).toContain(QUESTION(origin, SAVED));
      expect(result.transcript).toContain("Admin token (input hidden): ");
      expect(result.transcript.indexOf("[y/N]")).toBeLessThan(result.transcript.indexOf("Admin token (input hidden)"));
      expect(countedRequests).toEqual([]);
    });

    describe("round 2: a saved origin the last deploy did not report (no --origin)", () => {
      it("asks the pinned question, naming the origin and the targets", async () => {
        const origin = await startCounting();
        save(origin, [WORKERS_DEV, "https://second.example"]);

        const result = await runTty("n\r", []);

        expect(result.transcript).toContain(TARGET_QUESTION(origin, `${WORKERS_DEV}, https://second.example`));
        expect(result.transcript).toContain(DECLINED);
        expect(result.status).toBe(2);
        expect(countedRequests).toEqual([]);
      });

      it("an empty lastTargets is asked about too, with none", async () => {
        const origin = await startCounting();
        save(origin, []);

        const result = await runTty("n\r", []);

        expect(result.transcript).toContain(TARGET_QUESTION(origin, "none"));
        expect(countedRequests).toEqual([]);
      });

      for (const answer of ["y", "YES"]) {
        it(`${answer} continues: the run goes ahead against the saved origin`, async () => {
          const origin = await startWorker({ proxyOpen: false });
          save(origin, [WORKERS_DEV]);

          const result = await runTty(`${answer}\r`, []);

          expect(result.transcript).toContain(TARGET_QUESTION(origin, WORKERS_DEV));
          expect(result.transcript).toContain(`Verifying ${origin}`);
          expect(result.transcript).toContain("All 28 checks passed.");
          expect(result.status).toBe(0);
        });
      }

      for (const answer of ["", "maybe", "yep"]) {
        it(`${JSON.stringify(answer)} does not continue: exit 2, nothing sent`, async () => {
          const origin = await startCounting();
          save(origin, [WORKERS_DEV]);

          const result = await runTty(`${answer}\r`, []);

          expect(result.transcript).toContain(TARGET_QUESTION(origin, WORKERS_DEV));
          expect(result.transcript).toContain(DECLINED);
          expect(result.status).toBe(2);
          expect(countedRequests).toEqual([]);
        });
      }

      it("Ctrl-D counts as no: exit 2 with the decline message", async () => {
        const origin = await startCounting();
        save(origin, [WORKERS_DEV]);

        const result = await runTty("\u0004", []);

        expect(result.transcript).toContain(DECLINED);
        expect(result.transcript).not.toMatch(/unsettled/i);
        expect(result.status).toBe(2);
        expect(countedRequests).toEqual([]);
      });

      it("a yes with no SPLITMIND_ADMIN_TOKEN goes on to the hidden token prompt", async () => {
        const origin = await startCounting();
        save(origin, [WORKERS_DEV]);

        const result = await runTty("y\r", [], null);

        expect(result.transcript).toContain(TARGET_QUESTION(origin, WORKERS_DEV));
        expect(result.transcript).toContain("Admin token (input hidden): ");
        expect(countedRequests).toEqual([]);
      });

      it("R6: an explicit --origin equal to the saved one is asked about too, with the lastTargets question", async () => {
        const origin = await startCounting();
        save(origin, [WORKERS_DEV]);

        const result = await runTty("n\r", ["--origin", origin]);

        expect(result.transcript).toContain(TARGET_QUESTION(origin, WORKERS_DEV));
        expect(result.transcript).toContain(DECLINED);
        expect(result.status).toBe(2);
        expect(countedRequests).toEqual([]);
      });

      it("R6: a yes to that question goes ahead", async () => {
        const origin = await startWorker({ proxyOpen: false });
        save(origin, [WORKERS_DEV]);

        const result = await runTty("y\r", ["--origin", origin]);

        expect(result.transcript).toContain(TARGET_QUESTION(origin, WORKERS_DEV));
        expect(result.transcript).toContain("All 28 checks passed.");
        expect(result.status).toBe(0);
      });

      it("R7/E4: an explicit --origin among lastTargets with a different saved origin: no question at all", async () => {
        const origin = await startWorker({ proxyOpen: false });
        save("https://typo.example", [origin]);

        const result = await runTty("n\r", ["--origin", origin]);

        expect(result.transcript).not.toContain("[y/N]");
        expect(result.transcript).toContain("All 28 checks passed.");
        expect(result.status).toBe(0);
      });

      for (const [name, value] of [["null", null], ['"x"', "x"], ["[1]", [1]]] as [string, unknown][]) {
        it(`R5: a lastTargets of ${name} is asked about as an empty list`, async () => {
          const origin = await startCounting();
          save(origin, value);

          const result = await runTty("n\r", []);

          expect(result.transcript).toContain(TARGET_QUESTION(origin, "none"));
          expect(result.transcript).not.toMatch(/TypeError/);
          expect(result.status).toBe(2);
          expect(countedRequests).toEqual([]);
        });
      }

      it("--trust-origin: no question, the run goes ahead", async () => {
        const origin = await startWorker({ proxyOpen: false });
        save(origin, [WORKERS_DEV]);

        const result = await runTty("n\r", ["--trust-origin"]);

        expect(result.transcript).not.toContain("[y/N]");
        expect(result.transcript).toContain("All 28 checks passed.");
        expect(result.status).toBe(0);
      });

      it("the saved origin is among lastTargets: no question", async () => {
        const origin = await startWorker({ proxyOpen: false });
        save(origin, [WORKERS_DEV, origin]);

        const result = await runTty("n\r", []);

        expect(result.transcript).not.toContain("[y/N]");
        expect(result.transcript).toContain("All 28 checks passed.");
      });

      it("no lastTargets field (state from an older deploy): no question", async () => {
        const origin = await startWorker({ proxyOpen: false });
        save(origin);

        const result = await runTty("n\r", []);

        expect(result.transcript).not.toContain("[y/N]");
        expect(result.transcript).toContain("All 28 checks passed.");
      });
    });

    it("--trust-origin: no question, the run goes ahead", async () => {
      save(SAVED);
      const origin = await startWorker({ proxyOpen: false });

      const result = await runTty("n\r", ["--origin", origin, "--trust-origin"]);

      expect(result.transcript).not.toContain("[y/N]");
      expect(result.transcript).toContain("All 28 checks passed.");
      expect(result.status).toBe(0);
    });

    it("equal origins: no question", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin);

      const result = await runTty("n\r", ["--origin", origin]);

      expect(result.transcript).not.toContain("[y/N]");
      expect(result.transcript).toContain("All 28 checks passed.");
    });

    // #229: no origin and no lastTargets in the file now asks (the unvouched question), and "n" is a refusal.
    it("a file with no origin and no lastTargets: asks the unvouched question; n sends nothing (#229)", async () => {
      save(undefined);
      const origin = await startCounting();

      const result = await runTty("n\r", ["--origin", origin]);

      expect(result.transcript).toContain(
        `Send the admin token to ${origin}? splitmind.local.json has no saved origin or targets, so it cannot be checked against deploy's origin. [y/N] `,
      );
      expect(result.transcript).not.toContain("All 28 checks passed.");
      expect(result.status).toBe(2);
      expect(countedRequests).toEqual([]);
    });
  });

  describe("round 2: a saved origin the last deploy did not report, not interactive (R1)", () => {
    it("without --origin: exit 2 with the pinned message, no request, and no token prompt message", async () => {
      save(SAVED, [WORKERS_DEV]);

      const result = await run([], ADMIN, withRecorder());

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(NOT_TARGET(SAVED, WORKERS_DEV));
      expect(result.stdout).not.toContain("Verifying");
      expect(recorded()).toEqual([]);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    });

    it("the origin decision comes before the token one: with no token set the message is the same", async () => {
      save(SAVED, [WORKERS_DEV]);

      const result = await run([], null, withRecorder());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(NOT_TARGET(SAVED, WORKERS_DEV));
      expect(result.stderr).not.toContain("set SPLITMIND_ADMIN_TOKEN");
      expect(recorded()).toEqual([]);
    });

    it("lists several targets joined by a comma and a space", async () => {
      save(SAVED, [WORKERS_DEV, "https://second.example"]);

      const result = await run([], ADMIN, withRecorder());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(NOT_TARGET(SAVED, `${WORKERS_DEV}, https://second.example`));
    });

    it("an empty lastTargets says none", async () => {
      save(SAVED, []);

      const result = await run([], ADMIN, withRecorder());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(NOT_TARGET(SAVED, "none"));
      expect(recorded()).toEqual([]);
    });

    it("a loopback saved origin is refused the same way and its server sees nothing", async () => {
      const origin = await startCounting();
      save(origin, [WORKERS_DEV]);

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(NOT_TARGET(origin, WORKERS_DEV));
      expect(countedRequests).toEqual([]);
    });

    it("--trust-origin: proceeds, the token goes to the saved origin", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin, [WORKERS_DEV]);

      const result = await run(["--trust-origin"]);

      expect(result.stderr).not.toContain("was not among the last deploy's targets");
      expect(result.stdout).toContain(`Verifying ${origin}`);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.status, result.stderr).toBe(0);
    });

    it("the saved origin is among lastTargets: unchanged, runs", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin, [WORKERS_DEV, origin]);

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
    });

    it("a lastTargets entry with a trailing slash is not the origin: compared exactly, so it is refused (#219)", async () => {
      const origin = await startCounting();
      save(origin, [`${origin}/`]);

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(NOT_TARGET(origin, `${origin}/`));
      expect(countedRequests).toEqual([]);
    });

    it("a saved origin with a trailing slash is not in canonical form: refused before anything is sent (#219)", async () => {
      const origin = await startCounting();
      save(`${origin}/`, [origin]);

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(`verify: the saved origin ${origin}/: not in canonical form; use ${origin}`);
      expect(countedRequests).toEqual([]);
    });

    it("no lastTargets field (older state): unchanged, runs", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin);

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.stderr).not.toContain("was not among");
    });

    it("R6: an explicit --origin equal to the saved one is held to lastTargets too: not among them, it is refused (exit 2, nothing sent)", async () => {
      const origin = await startCounting();
      save(origin, [WORKERS_DEV]);

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(NOT_TARGET(origin, WORKERS_DEV));
      expect(result.stdout).not.toContain("Verifying");
      expect(countedRequests).toEqual([]);
    });

    it("E2: --origin <the saved typo> with the typo not in lastTargets: exit 2, the lastTargets message, zero requests", async () => {
      save(SAVED, [WORKERS_DEV]);

      const result = await run(["--origin", SAVED], ADMIN, withRecorder());

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(NOT_TARGET(SAVED, WORKERS_DEV));
      expect(result.stderr).not.toContain("is not the origin saved by deploy");
      expect(recorded()).toEqual([]);
    });

    it("E2 with a trailing slash on the saved origin: a different origin (compared exactly), refused as a mismatch (#219)", async () => {
      save(`${SAVED}/`, [WORKERS_DEV]);

      const result = await run(["--origin", SAVED], ADMIN, withRecorder());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(REFUSAL(SAVED, `${SAVED}/`));
      expect(recorded()).toEqual([]);
    });

    it("an explicit --origin equal to the saved one that IS among lastTargets runs", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin, [WORKERS_DEV, origin]);

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
    });

    it("--trust-origin skips the lastTargets refusal for an explicit --origin equal to the saved one", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(origin, [WORKERS_DEV]);

      const result = await run(["--origin", origin, "--trust-origin"]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
    });

    it("R7/E4: an explicit --origin that IS among lastTargets skips both questions, even though deploy saved a different origin", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save("https://typo.example", [origin]);

      const result = await run(["--origin", origin]);

      expect(result.stderr).not.toContain("is not the origin saved by deploy");
      expect(result.stderr).not.toContain("was not among the last deploy's targets");
      expect(result.stdout).toContain(`Verifying ${origin}`);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.status, result.stderr).toBe(0);
    });

    it("R7: a lastTargets entry that carries a trailing slash is not the origin, so the saved-origin mismatch stands (#219)", async () => {
      const origin = await startCounting();
      save("https://typo.example", [`${origin}/`]);

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(REFUSAL(origin, "https://typo.example"));
      expect(countedRequests).toEqual([]);
    });

    it("R7: an explicit --origin that is neither the saved origin nor among lastTargets is still refused with the saved-origin message", async () => {
      save(SAVED, [WORKERS_DEV]);

      const result = await run(["--origin", OTHER], ADMIN, withRecorder());

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(REFUSAL(OTHER, SAVED));
      expect(recorded()).toEqual([]);
    });

    describe("R5: a lastTargets that is present but not an array of strings counts as empty, never as missing", () => {
      const malformed: [string, unknown][] = [
        ["null", null],
        ['the string "x"', "x"],
        ["[1]", [1]],
        ["an object", { 0: WORKERS_DEV }],
        ["a number", 5],
      ];
      for (const [name, value] of malformed) {
        for (const args of [[], ["--origin", SAVED]]) {
          it(`${name}${args.length ? " with an explicit --origin equal to the saved one" : ""}: exit 2 with the lastTargets message (none), zero requests, no crash`, async () => {
            save(SAVED, value);

            const result = await run(args, ADMIN, withRecorder());

            expect(result.stderr).not.toMatch(/TypeError|is not a function|\n\s+at /);
            expect(result.status, result.stdout + result.stderr).toBe(2);
            expect(result.stderr).toContain(NOT_TARGET(SAVED, "none"));
            expect(recorded()).toEqual([]);
          });
        }
      }

      it("--trust-origin still skips it", async () => {
        const origin = await startWorker({ proxyOpen: false });
        save(origin, null);

        const result = await run(["--trust-origin"]);

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain("All 28 checks passed.");
      });
    });
  });

  describe("round 2: stream close at the question (R2)", () => {
    // SPLITMIND_TEST_INTERACTIVE with a non-empty SPLITMIND_WRANGLER is the same seam deploy uses: it makes verify ask
    // although stdin is a pipe. The pipe is closed at once, so the question gets end of input.
    async function runClosed(args: string[]) {
      const child = spawn(process.execPath, [checkoutScript, ...args], {
        env: childEnv(ADMIN, { SPLITMIND_TEST_INTERACTIVE: "1", SPLITMIND_WRANGLER: "/usr/bin/true" }),
        cwd: dir,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.stdin.end();
      const status = await new Promise<number | null>((done) => child.on("close", done));
      return { status, stdout, stderr };
    }

    it("a closed stdin at the --origin question is a no: exit 2, the decline message, nothing sent", async () => {
      save(SAVED);
      const origin = await startCounting();

      const result = await runClosed(["--origin", origin]);

      expect(result.stdout).toContain(QUESTION(origin, SAVED));
      expect(result.stderr).toContain(DECLINED);
      expect(result.stderr).not.toMatch(/unsettled/i);
      expect(result.status).toBe(2);
      expect(countedRequests).toEqual([]);
    });

    it("a closed stdin at the lastTargets question is a no too", async () => {
      const origin = await startCounting();
      save(origin, [WORKERS_DEV]);

      const result = await runClosed([]);

      expect(result.stdout).toContain(TARGET_QUESTION(origin, WORKERS_DEV));
      expect(result.stderr).toContain(DECLINED);
      expect(result.stderr).not.toMatch(/unsettled/i);
      expect(result.status).toBe(2);
      expect(countedRequests).toEqual([]);
    });
  });

  describe("A7: docs", () => {
    it("the usage comment at the top of verify-deployment.ts lists --trust-origin, within 120 columns", () => {
      const header = readFileSync(join(repoRoot, "scripts/verify-deployment.ts"), "utf8").split("\nimport ")[0]!;

      expect(header).toContain("--trust-origin");
      for (const line of header.split("\n")) expect(line.length, line).toBeLessThanOrEqual(120);
    });

    it("docs/guardrails.md, where the verify flags are listed, mentions --trust-origin", () => {
      expect(readFileSync(join(repoRoot, "docs/guardrails.md"), "utf8")).toContain("--trust-origin");
    });
  });
});

// #213: deploy and verify share ONE origin predicate (originProblem in scripts/deploy.ts). verify() sends the admin token
// to exactly the string it is given, so that string must be the canonical origin `new URL` would give back, and plain http
// is for the loopback IPs only (`localhost` goes through the OS resolver, so it is not guaranteed to be loopback).
describe("verify and npm run verify check the origin with the shared predicate (#213)", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const HTTP_ONLY_LOOPBACK = "use https (plain http only for 127.0.0.1 or [::1])";
  const CANONICAL = "not in canonical form; use https://b.example";
  const refusedMessage = (origin: string, problem: string) => `refusing to send the admin token to ${origin}: ${problem}`;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Every fetch verify() makes, passed through to the real fetch (so a stand-in server still answers). */
  function watchFetch() {
    const real = globalThis.fetch;
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return real(input, init);
    });
    return urls;
  }

  async function failureOf(origin: string): Promise<Error | undefined> {
    return verifyDeployment(origin, ADMIN).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
  }

  describe("A4: verify() refuses an origin that is not exactly what fetch would request", () => {
    // An https origin that is otherwise fine, carrying one thing `new URL` would drop, rewrite or move.
    const rewritten: [string, string][] = [
      ["a path", "https://b.example/mcp"],
      ["a trailing slash", "https://b.example/"],
      ["userinfo", "https://a@b.example"],
      ["userinfo with a password", "https://user:secret@b.example"],
      ["a query", "https://b.example?x"],
      ["a hash", "https://b.example#x"],
      ["a backslash path", "https://b.example\\x"],
      ["an upper-case host", "https://B.example"],
      ["the default port", "https://b.example:443"],
      ["a trailing newline", "https://b.example\n"],
      ["a trailing control character", "https://b.example\u0001"],
      ["a trailing carriage return and newline", "https://b.example\r\n"],
      ["a tab inside the host", "https://b.\texample"],
      ["a leading space", " https://b.example"],
      ["an upper-case scheme", "HTTPS://b.example"],
    ];

    for (const [label, origin] of rewritten) {
      it(`${label}: throws the canonical-form problem and makes no request`, async () => {
        const urls = watchFetch();

        const failure = await failureOf(origin);

        expect(failure, "verify() should have rejected").toBeInstanceOf(Error);
        expect(failure!.message).toBe(refusedMessage(shown(origin), CANONICAL));
        expect(failure!.message).not.toContain(ADMIN);
        expect(urls).toEqual([]);
      });
    }

    it("the problem names the canonical origin and nothing else from the input (a password is never repeated as a hint)", async () => {
      watchFetch();

      const failure = await failureOf("https://user:secret@b.example/path?token=abc#frag");

      // The message names the origin it was given (that is pinned), and the hint after the colon is only the canonical form.
      const hint = failure!.message.slice(failure!.message.lastIndexOf(": ") + 2);
      expect(hint).toBe("not in canonical form; use https://b.example");
      expect(hint).not.toMatch(/secret|token|abc|frag|user/);
    });

    it("an origin that is not a URL origin at all is refused with that problem, and no request is made", async () => {
      const urls = watchFetch();
      for (const origin of ["", "b.example", "https://", "not a url", "file:///etc/passwd", "data:text/plain,x"]) {
        const failure = await failureOf(origin);

        expect(failure, JSON.stringify(origin)).toBeInstanceOf(Error);
        expect(failure!.message, JSON.stringify(origin)).toBe(refusedMessage(shown(origin), "not a URL origin"));
      }
      expect(urls).toEqual([]);
    });

    it("another scheme is refused with 'use https'", async () => {
      const urls = watchFetch();
      for (const origin of ["ftp://b.example", "ws://b.example", "wss://b.example"]) {
        const failure = await failureOf(origin);

        expect(failure, origin).toBeInstanceOf(Error);
        expect(failure!.message, origin).toBe(refusedMessage(origin, "use https"));
      }
      expect(urls).toEqual([]);
    });

    it("a loopback IP that is not 127.0.0.1 or [::1] still needs https", async () => {
      const urls = watchFetch();
      for (const origin of ["http://127.0.0.2", "http://0.0.0.0", "http://[::ffff:127.0.0.1]"]) {
        const failure = await failureOf(origin);

        expect(failure, origin).toBeInstanceOf(Error);
        expect(failure!.message, origin).toBe(refusedMessage(origin, HTTP_ONLY_LOOPBACK));
      }
      // The same loopback host written in a non-canonical way is told its canonical form, which verify does accept.
      for (const origin of ["http://127.0.0.1:80", "http://2130706433", "http://127.1"]) {
        const failure = await failureOf(origin);

        expect(failure, origin).toBeInstanceOf(Error);
        expect(failure!.message, origin).toBe(refusedMessage(origin, "not in canonical form; use http://127.0.0.1"));
      }
      expect(urls).toEqual([]);
    });

    it("an https origin in canonical form still goes through (control: the request is made, with the bearer header)", async () => {
      const seen: { url: string; authorization: string | null }[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        seen.push({ url: String(input instanceof Request ? input.url : input), authorization: new Headers(init?.headers).get("authorization") });
        return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
      });

      const outcome = await failureOf("https://b.example:8443");

      expect(outcome?.message ?? "").not.toMatch(/refusing|not usable/);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((request) => request.url.startsWith("https://b.example:8443/"))).toBe(true);
      expect(seen.some((request) => request.authorization === `Bearer ${ADMIN}`)).toBe(true);
    });
  });

  describe("A3: plain http is for 127.0.0.1 and [::1] only", () => {
    it("http://localhost:<port> is refused, naming the loopback IPs, with no request made", async () => {
      const origin = await startWorker({ proxyOpen: false });
      const localhost = origin.replace("127.0.0.1", "localhost");
      expect(localhost).toMatch(/^http:\/\/localhost:\d+$/);
      const urls = watchFetch();

      const failure = await failureOf(localhost);

      expect(failure, "verify() should have rejected").toBeInstanceOf(Error);
      expect(failure!.message).toBe(refusedMessage(localhost, HTTP_ONLY_LOOPBACK));
      expect(urls).toEqual([]);
      expect(deletedTokens).toEqual([]);
      expect(toolCalls).toEqual([]);
      expect(oauthRequests).toEqual([]);
    });

    it("http://localhost with no port is refused the same way", async () => {
      const urls = watchFetch();

      const failure = await failureOf("http://localhost");

      expect(failure, "verify() should have rejected").toBeInstanceOf(Error);
      expect(failure!.message).toBe(refusedMessage("http://localhost", HTTP_ONLY_LOOPBACK));
      expect(urls).toEqual([]);
    });

    it("http://127.0.0.1:<port> still works: every check runs and passes (control)", async () => {
      const origin = await startWorker({ proxyOpen: false });
      const urls = watchFetch();

      const checks = await verifyDeployment(origin, ADMIN);

      expect(checks).toHaveLength(28);
      expect(checks.filter((check) => !check.ok)).toEqual([]);
      expect(urls.length).toBeGreaterThan(0);
      expect(urls.every((url) => url.startsWith(`${origin}/`))).toBe(true);
    });

    it("https://localhost is not an http origin: the scheme is the safe one, so it is accepted (control)", async () => {
      const seen: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        seen.push(String(input instanceof Request ? input.url : input));
        return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
      });

      const outcome = await failureOf("https://localhost:8443");

      expect(outcome?.message ?? "").not.toMatch(/refusing/);
      expect(seen.length).toBeGreaterThan(0);
    });
  });

  describe("tokenSafeOrigin keeps its name and answers exactly when the predicate has no problem (verify side: loopback http allowed)", () => {
    const accepted = [
      "https://b.example",
      "https://b.example:8443",
      "https://localhost:8443",
      "https://[::1]:8443",
      "https://xn--bcher-kva.example",
      "http://127.0.0.1",
      "http://127.0.0.1:8787",
      "http://[::1]",
      "http://[::1]:8787",
    ];
    const refused = [
      "http://localhost",
      "http://localhost:8787",
      "http://example.com",
      "http://127.0.0.2",
      "https://a@b.example",
      "https://b.example/",
      "https://b.example/mcp",
      "https://b.example?x",
      "https://b.example#x",
      "https://B.example",
      "https://b.example:443",
      "https://b.example\n",
      "https://bücher.example",
      "http://127.0.0.1:80",
      "http://[0:0:0:0:0:0:0:1]",
      "ftp://b.example",
      "file:///etc/passwd",
      "",
      "b.example",
    ];

    for (const origin of accepted) {
      it(`accepts ${JSON.stringify(origin)}`, () => {
        expect(tokenSafeOrigin(origin)).toBe(true);
      });
    }
    for (const origin of refused) {
      it(`refuses ${JSON.stringify(origin)}`, () => {
        expect(tokenSafeOrigin(origin)).toBe(false);
      });
    }
  });

  describe("A6: npm run verify refuses a bad origin, saved or given, before sending anything", () => {
    let dir: string;
    let checkoutScript: string;
    let requestLog: string;
    let recorder: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "splitmind-verify-213-"));
      mkdirSync(join(dir, "scripts"));
      for (const file of ["scripts/verify-deployment.ts", "scripts/deploy.ts", "wrangler.template.jsonc"]) copyFileSync(join(repoRoot, file), join(dir, file));
      checkoutScript = join(dir, "scripts/verify-deployment.ts");
      requestLog = join(dir, "requests.ndjson");
      recorder = join(dir, "recorder.mjs");
      // Replaces fetch with a recorder that answers 500 to everything, so no run can reach a real host.
      writeFileSync(
        recorder,
        [
          'import { appendFileSync } from "node:fs";',
          "globalThis.fetch = async (input, init = {}) => {",
          '  const authorization = new Headers(init.headers || {}).get("authorization") || "";',
          "  appendFileSync(process.env.REQUEST_LOG, JSON.stringify({ url: String(input), authorization }) + String.fromCharCode(10));",
          '  return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });',
          "};",
          "",
        ].join("\n"),
      );
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const save = (origin: string | undefined) =>
      writeFileSync(join(dir, "splitmind.local.json"), JSON.stringify({ workerName: "splitmind", ...(origin === undefined ? {} : { origin }) }));

    const recorded = () =>
      existsSync(requestLog)
        ? readFileSync(requestLog, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { url: string; authorization: string })
        : [];

    async function run(args: string[], token: string | null = ADMIN) {
      const { SPLITMIND_ADMIN_TOKEN: _outer, SPLITMIND_TEST_INTERACTIVE: _interactive, NODE_OPTIONS: _options, ...rest } = process.env;
      const env = { ...rest, ...(token === null ? {} : { SPLITMIND_ADMIN_TOKEN: token }), REQUEST_LOG: requestLog, NODE_OPTIONS: `--import=${recorder}` };
      const child = spawn(process.execPath, [checkoutScript, ...args], { env, cwd: dir });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const status = await new Promise<number | null>((done) => child.on("close", done));
      return { status, stdout, stderr };
    }

    it("a saved http://example.com: exit 2 with the saved-origin message, and no request", async () => {
      save("http://example.com");

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(`verify: the saved origin http://example.com: ${HTTP_ONLY_LOOPBACK}`);
      expect(result.stdout).not.toContain("Verifying");
      expect(recorded()).toEqual([]);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    });

    it("a saved http://localhost:8787 (not a loopback IP): the same refusal", async () => {
      save("http://localhost:8787");

      const result = await run([]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`verify: the saved origin http://localhost:8787: ${HTTP_ONLY_LOOPBACK}`);
      expect(recorded()).toEqual([]);
    });

    it("a saved origin with userinfo: exit 2, named by its canonical form, and no request", async () => {
      save("https://a@b.example");

      const result = await run([]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`verify: the saved origin https://***@b.example: ${CANONICAL}`);
      expect(result.stderr).not.toContain("a@b");
      expect(recorded()).toEqual([]);
    });

    it("a saved origin that differs from canonical only by case or the default port is refused too", async () => {
      for (const origin of ["https://B.example", "https://b.example:443"]) {
        save(origin);

        const result = await run([]);

        expect(result.status, origin).toBe(2);
        expect(result.stderr, origin).toContain(`verify: the saved origin ${origin}: ${CANONICAL}`);
      }
      expect(recorded()).toEqual([]);
    });

    it("the refusal comes before asking for a token: with no token set it is still the origin message", async () => {
      save("http://example.com");

      const result = await run([], null);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("verify: the saved origin http://example.com");
      expect(result.stderr).not.toContain("set SPLITMIND_ADMIN_TOKEN");
      expect(recorded()).toEqual([]);
    });

    it("no origin at all keeps the existing 'deploy first' message", async () => {
      save(undefined);

      const result = await run([]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("verify: pass --origin https://<host> (no path), or deploy first so splitmind.local.json has one");
      expect(recorded()).toEqual([]);
    });

    it("--origin with a problem is named as the flag, not as the saved origin, even when the saved one is fine", async () => {
      save("https://saved.example");

      const result = await run(["--origin", "https://B.example"]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`verify: --origin https://B.example: ${CANONICAL}`);
      expect(result.stderr).not.toContain("the saved origin");
      expect(recorded()).toEqual([]);
    });

    it("a good --origin is not blocked by a bad saved one (the saved one is not what is being used)", async () => {
      save("http://example.com");
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin, "--trust-origin"]);

      // The recorder answers 500 to everything, so the run fails its checks (exit 1) instead of refusing the origin (exit 2).
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).not.toContain("the saved origin");
      expect(result.stdout).toContain(`Verifying ${origin}`);
      expect(recorded().length).toBeGreaterThan(0);
    });

    it("a saved origin with one trailing slash is not canonical: exit 2, the canonical-form problem, no request (#219)", async () => {
      save("https://saved.example/");

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("verify: the saved origin https://saved.example/: not in canonical form; use https://saved.example");
      expect(result.stdout).not.toContain("Verifying");
      expect(recorded()).toEqual([]);
    });
  });

  describe("the usage comment and the single predicate", () => {
    const text = readFileSync(join(repoRoot, "scripts/verify-deployment.ts"), "utf8");
    const header = text.split("\nimport ")[0]!;

    it("the usage comment says plain http is for the loopback IPs only, and does not offer localhost", () => {
      const flat = header.replace(/\s*\n\/\/\s*/g, " ");

      expect(flat).toMatch(/http/i);
      expect(flat).toContain("127.0.0.1");
      expect(flat).toContain("[::1]");
      expect(flat).not.toContain("localhost");
      for (const line of header.split("\n")) expect(line.length, line).toBeLessThanOrEqual(120);
    });

    it("verify-deployment.ts still imports only ./deploy.ts and node builtins", () => {
      const specifiers = [...text.matchAll(/^import[^;]*?from "([^"]+)";/gm)].map((match) => match[1]!);

      expect(specifiers.length).toBeGreaterThan(0);
      for (const specifier of specifiers) expect(specifier === "./deploy.ts" || specifier.startsWith("node:"), specifier).toBe(true);
      expect(specifiers).toContain("./deploy.ts");
    });

    it("it takes the origin predicate from deploy.ts and carries no origin regex of its own", () => {
      expect(text).toMatch(/import\s*\{[^}]*\boriginProblem\b[^}]*\}\s*from "\.\/deploy\.ts"/);
      expect(text).not.toMatch(/\^https\??:/);
    });

    // #219: not only ^https?: but any regex literal that mentions http (^http(s)?:, https?:, ...). A legitimate one would be
    // allowed here by its exact source.
    const ALLOWED_HTTP_REGEXES: string[] = [];
    it("no regex literal in it mentions http (#219)", () => {
      expect(httpRegexLiterals(text).filter((source) => !ALLOWED_HTTP_REGEXES.includes(source))).toEqual([]);
    });
  });
});

// #219: follow-ups from the #204 and #213 reviews. A splitmind.local.json that cannot be read is not a crash and not a
// pass: the saved origin cannot be checked, so --origin is treated like a mismatch. Origins are compared exactly (no
// trailing-slash rule anywhere). A lastTargets list is held against --origin even when deploy saved no origin.
describe("npm run verify: unreadable state, exact origins, lastTargets without a saved origin (#219)", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const WORKERS_DEV = "https://splitmind.fake-subdomain.workers.dev";
  const DECLINED = "verify: not sending the admin token; nothing was checked";
  const LEAK = "SECRETMARKER";

  const NO_ORIGIN = (reason: string) =>
    `verify: splitmind.local.json is unreadable (${reason}); pass --origin <origin> or re-run npm run deploy`;
  const UNREADABLE_REFUSAL = (reason: string, origin: string) =>
    `verify: splitmind.local.json is unreadable (${reason}), so ${origin} cannot be checked against deploy's origin; pass --trust-origin to send the admin token there anyway`;
  const UNREADABLE_QUESTION = (origin: string) =>
    `Send the admin token to ${origin}? splitmind.local.json is unreadable, so it cannot be checked against deploy's origin. [y/N] `;
  const TARGET_QUESTION = (origin: string, targets: string) =>
    `Send the admin token to ${origin}? The last deploy did not report it as one of its targets (${targets}). [y/N] `;
  // Written as literals, not built from a helper: this is the text the spec pins.
  const LAST_TARGETS_REFUSAL =
    "verify: https://saved.example was not among the last deploy's targets (https://splitmind.fake-subdomain.workers.dev); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin";

  // What the file holds, and the reason verify gives for it. The marker must never be echoed back.
  const UNREADABLE: [string, string, string][] = [
    ["a truncated object", `{not json ${LEAK}`, "not valid JSON"],
    ["an empty file", "", "not valid JSON"],
    ["plain text", `${LEAK} is not json`, "not valid JSON"],
    ["an empty array", "[]", "not a JSON object"],
    ["an array of objects", `[{"origin":"${LEAK}"}]`, "not a JSON object"],
    ["null", "null", "not a JSON object"],
    ["a string", `"${LEAK}"`, "not a JSON object"],
    ["a number", "5", "not a JSON object"],
    ["a number origin", '{"origin":5}', "origin is not a string"],
    ["a boolean origin", `{"origin":true,"note":"${LEAK}"}`, "origin is not a string"],
    ["an array origin", `{"origin":["${LEAK}"]}`, "origin is not a string"],
    ["an object origin", `{"origin":{"host":"${LEAK}"}}`, "origin is not a string"],
    // Round 2: present but not a non-empty string. A saved origin of "" would otherwise be taken for "no saved origin" and
    // let --origin through unchecked.
    ["a null origin", '{"origin": null}', "origin is not a string"],
    ["a false origin", '{"origin": false}', "origin is not a string"],
    ["a zero origin", '{"origin": 0}', "origin is not a string"],
    ["an empty-string origin", '{"origin": ""}', "origin is not a string"],
  ];

  let dir: string;
  let checkoutScript: string;
  let requestLog: string;
  let recorder: string;
  let counting: Server | undefined;
  let countedRequests: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "splitmind-verify-219-"));
    mkdirSync(join(dir, "scripts"));
    for (const file of ["scripts/verify-deployment.ts", "scripts/deploy.ts", "wrangler.template.jsonc"]) copyFileSync(join(repoRoot, file), join(dir, file));
    checkoutScript = join(dir, "scripts/verify-deployment.ts");
    requestLog = join(dir, "requests.ndjson");
    recorder = join(dir, "recorder.mjs");
    // Replaces fetch with a recorder that answers 500 to everything, so no run can reach a real host.
    writeFileSync(
      recorder,
      [
        'import { appendFileSync } from "node:fs";',
        "globalThis.fetch = async (input, init = {}) => {",
        "  const url = new URL(String(input));",
        "  appendFileSync(process.env.REQUEST_LOG, JSON.stringify({ host: url.host, path: url.pathname }) + String.fromCharCode(10));",
        '  return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });',
        "};",
        "",
      ].join("\n"),
    );
    countedRequests = [];
  });

  afterEach(async () => {
    if (counting) await new Promise((done) => counting!.close(done));
    counting = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const writeRaw = (text: string) => writeFileSync(join(dir, "splitmind.local.json"), text);
  const save = (origin: string | undefined, lastTargets?: unknown) =>
    writeRaw(JSON.stringify({ workerName: "splitmind", ...(origin === undefined ? {} : { origin }), ...(lastTargets === undefined ? {} : { lastTargets }) }));

  const recorded = () =>
    existsSync(requestLog)
      ? readFileSync(requestLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { host: string; path: string })
      : [];

  /** A server that records every request and answers 500: a refused run must never reach it. */
  async function startCounting(): Promise<string> {
    counting = createServer((request, response) => {
      countedRequests.push(request.url ?? "");
      send(response, 500, {});
    });
    await new Promise<void>((done) => counting!.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(counting.address() as AddressInfo).port}`;
  }

  /** `input` undefined: not interactive (stdin and stdout are pipes). Otherwise the test seam makes verify ask, and the answer is `input`. */
  async function run(args: string[], options: { token?: string | null; recorder?: boolean; input?: string } = {}) {
    const { SPLITMIND_ADMIN_TOKEN: _outer, SPLITMIND_TEST_INTERACTIVE: _interactive, NODE_OPTIONS: _options, ...rest } = process.env;
    const token = options.token === undefined ? ADMIN : options.token;
    const env: NodeJS.ProcessEnv = {
      ...rest,
      ...(token === null ? {} : { SPLITMIND_ADMIN_TOKEN: token }),
      REQUEST_LOG: requestLog,
      ...(options.recorder ? { NODE_OPTIONS: `--import=${recorder}` } : {}),
      ...(options.input === undefined ? {} : { SPLITMIND_TEST_INTERACTIVE: "1", SPLITMIND_WRANGLER: "/usr/bin/true" }),
    };
    const child = spawn(process.execPath, [checkoutScript, ...args], { env, cwd: dir });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    if (options.input !== undefined) child.stdin.end(options.input);
    const status = await new Promise<number | null>((done) => child.on("close", done));
    return { status, stdout, stderr };
  }

  const noCrash = (stderr: string) => {
    expect(stderr).not.toMatch(/SyntaxError|TypeError|Unexpected token|JSON\.parse|\n\s+at /);
    expect(stderr).not.toContain(LEAK);
  };

  describe("A1: an unreadable splitmind.local.json and no --origin", () => {
    for (const [label, content, reason] of UNREADABLE) {
      it(`${label}: exit 2, "${reason}", no request, no SyntaxError, the contents not echoed`, async () => {
        writeRaw(content);

        const result = await run([], { recorder: true });

        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.stderr).toContain(NO_ORIGIN(reason));
        noCrash(result.stderr);
        expect(result.stdout).not.toContain(LEAK);
        expect(result.stdout).not.toContain("Verifying");
        expect(recorded()).toEqual([]);
        expect(result.stdout + result.stderr).not.toContain(ADMIN);
      });
    }

    it("the message comes before the token step: with no admin token set it is still this message", async () => {
      writeRaw("{not json");

      const result = await run([], { token: null, recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(NO_ORIGIN("not valid JSON"));
      expect(result.stderr).not.toContain("set SPLITMIND_ADMIN_TOKEN");
      expect(recorded()).toEqual([]);
    });

    it("--trust-origin does not help when there is no origin to trust: the same exit 2", async () => {
      writeRaw("{not json");

      const result = await run(["--trust-origin"], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(NO_ORIGIN("not valid JSON"));
      expect(recorded()).toEqual([]);
    });
  });

  describe("A2: an unreadable splitmind.local.json with --origin", () => {
    for (const [label, content, reason] of UNREADABLE) {
      it(`${label}, not interactive, no --trust-origin: exit 2 with the pinned refusal, and the server sees nothing`, async () => {
        writeRaw(content);
        const origin = await startCounting();

        const result = await run(["--origin", origin]);

        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.stderr).toContain(UNREADABLE_REFUSAL(reason, origin));
        noCrash(result.stderr);
        expect(result.stdout).not.toContain("Verifying");
        expect(countedRequests).toEqual([]);
        expect(result.stdout + result.stderr).not.toContain(ADMIN);
      });

      it(`${label}, with --trust-origin: no question, the run goes ahead against the given origin`, async () => {
        writeRaw(content);
        const origin = await startWorker({ proxyOpen: false });

        const result = await run(["--origin", origin, "--trust-origin"]);

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(`Verifying ${origin}`);
        expect(result.stdout).toContain("All 28 checks passed.");
        expect(result.stderr).not.toContain("unreadable");
        expect(result.stdout + result.stderr).not.toContain("[y/N]");
        expect(deletedTokens).toEqual(["token-1"]);
      });
    }

    it("the refusal comes before the token step: with no admin token set it is still the origin refusal", async () => {
      writeRaw("{not json");
      const origin = await startCounting();

      const result = await run(["--origin", origin], { token: null });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(UNREADABLE_REFUSAL("not valid JSON", origin));
      expect(result.stderr).not.toContain("set SPLITMIND_ADMIN_TOKEN");
      expect(countedRequests).toEqual([]);
    });

    it("an origin that is not canonical is still refused as such, before and without any request", async () => {
      writeRaw("{not json");

      const result = await run(["--origin", "http://example.com"], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("verify: --origin http://example.com: use https (plain http only for 127.0.0.1 or [::1])");
      expect(result.stderr).not.toContain("unreadable");
      noCrash(result.stderr);
      expect(recorded()).toEqual([]);
    });

    describe("interactive (the stdin seam: verify asks although stdin is a pipe)", () => {
      it("asks the pinned question, naming the origin", async () => {
        writeRaw("{not json");
        const origin = await startCounting();

        const result = await run(["--origin", origin], { input: "n\n" });

        expect(result.stdout).toContain(UNREADABLE_QUESTION(origin));
        expect(result.stdout).not.toContain(LEAK);
        expect(result.stderr).not.toContain(LEAK);
      });

      for (const [label, content] of [
        ["not valid JSON", "{not json"],
        ["a non-object", "[]"],
        ["a non-string origin", '{"origin":5}'],
      ] as const) {
        it(`${label}: no, nothing is sent and the run does not verify (exit 2, the existing decline line)`, async () => {
          writeRaw(content);
          const origin = await startCounting();

          const result = await run(["--origin", origin], { input: "n\n" });

          expect(result.stdout).toContain(UNREADABLE_QUESTION(origin));
          expect(result.stderr).toContain(DECLINED);
          expect(result.status).toBe(2);
          expect(result.stdout).not.toContain("Verifying");
          expect(countedRequests).toEqual([]);
        });
      }

      it("a closed stdin (^D) counts as no", async () => {
        writeRaw("{not json");
        const origin = await startCounting();

        const result = await run(["--origin", origin], { input: "" });

        expect(result.stdout).toContain(UNREADABLE_QUESTION(origin));
        expect(result.stderr).toContain(DECLINED);
        expect(result.status).toBe(2);
        expect(countedRequests).toEqual([]);
      });

      for (const answer of ["y", "YES"]) {
        it(`${answer} continues: the run goes ahead against the given origin`, async () => {
          writeRaw("{not json");
          const origin = await startWorker({ proxyOpen: false });

          const result = await run(["--origin", origin], { input: `${answer}\n` });

          expect(result.stdout).toContain(UNREADABLE_QUESTION(origin));
          expect(result.stdout).toContain("All 28 checks passed.");
          expect(result.status, result.stderr).toBe(0);
          expect(deletedTokens).toEqual(["token-1"]);
        });
      }

      it("--trust-origin: no question at all", async () => {
        writeRaw("{not json");
        const origin = await startWorker({ proxyOpen: false });

        const result = await run(["--origin", origin, "--trust-origin"], { input: "n\n" });

        expect(result.stdout).not.toContain("[y/N]");
        expect(result.stdout).toContain("All 28 checks passed.");
        expect(result.status).toBe(0);
      });
    });

    describe("controls: a file that is readable is not unreadable", () => {
      // #229: an object with neither origin nor lastTargets is readable (not "unreadable") but unvouched: refused.
      it("an object with no origin and no lastTargets and --origin: not 'unreadable', but refused as unvouched (#229)", async () => {
        writeRaw('{"workerName":"splitmind"}');
        const origin = await startCounting();

        const result = await run(["--origin", origin]);

        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.stderr).not.toContain("unreadable");
        expect(result.stderr).toContain(
          `verify: splitmind.local.json has no saved origin or targets, so ${origin} cannot be checked against deploy's origin; pass --trust-origin to send the admin token there anyway`,
        );
        expect(result.stdout + result.stderr).not.toContain("[y/N]");
        expect(countedRequests).toEqual([]);
      });

      it("an empty object and no --origin: the usual 'deploy first' message, not 'unreadable'", async () => {
        writeRaw("{}");

        const result = await run([], { recorder: true });

        expect(result.status).toBe(2);
        expect(result.stderr).toContain("verify: pass --origin https://<host> (no path), or deploy first so splitmind.local.json has one");
        expect(result.stderr).not.toContain("unreadable");
      });

      it("no file at all: today's behaviour exactly (runs with --origin, 'deploy first' without)", async () => {
        const origin = await startWorker({ proxyOpen: false });

        const given = await run(["--origin", origin]);
        expect(given.status, given.stdout + given.stderr).toBe(0);
        expect(given.stderr).not.toContain("unreadable");

        const bare = await run([], { recorder: true });
        expect(bare.status).toBe(2);
        expect(bare.stderr).toContain("verify: pass --origin https://<host> (no path), or deploy first so splitmind.local.json has one");
        expect(bare.stderr).not.toContain("unreadable");
      });
    });
  });

  // #1493 (B1): a state file that exists but cannot be READ (a directory, no read permission) is unreadable with the Node
  // error code in its reason, not "not valid JSON": the file was never parsed. A file that reads but does not parse keeps
  // "not valid JSON".
  describe("#1493 A1: a state file that exists but cannot be read", () => {
    const STATE = () => join(dir, "splitmind.local.json");
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

    it("a directory, no --origin: exit 2 with 'cannot be read (EISDIR)', zero requests, no 'not valid JSON'", async () => {
      mkdirSync(STATE());

      const result = await run([], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("verify: splitmind.local.json is unreadable (cannot be read (EISDIR)); pass --origin <origin> or re-run npm run deploy");
      expect(result.stderr).toContain("is unreadable (cannot be read (EISDIR))");
      expect(result.stderr).not.toContain("not valid JSON");
      noCrash(result.stderr);
      expect(result.stdout).not.toContain("Verifying");
      expect(recorded()).toEqual([]);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    });

    it("a directory, --origin, not interactive: the unreadable refusal naming 'cannot be read (EISDIR)', and the server sees nothing", async () => {
      mkdirSync(STATE());
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(UNREADABLE_REFUSAL("cannot be read (EISDIR)", origin));
      expect(result.stderr).toContain("cannot be read");
      expect(result.stderr).not.toContain("not valid JSON");
      expect(result.stderr).not.toContain(DECLINED);
      noCrash(result.stderr);
      expect(countedRequests).toEqual([]);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    });

    it("a directory, --origin, interactive: the unreadable question is asked (control: the question text names no reason), and 'n' sends nothing", async () => {
      mkdirSync(STATE());
      const origin = await startCounting();

      const result = await run(["--origin", origin], { input: "n\n" });

      expect(result.stdout).toContain(UNREADABLE_QUESTION(origin));
      expect(result.stderr).toContain(DECLINED);
      expect(result.status).toBe(2);
      expect(countedRequests).toEqual([]);
    });

    it.skipIf(asRoot)("a file with no read permission, no --origin: exit 2 with 'cannot be read (EACCES)', its contents never printed", async () => {
      writeRaw(`{"origin":"https://${LEAK}.example"}`);
      chmodSync(STATE(), 0o000);

      const result = await run([], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("verify: splitmind.local.json is unreadable (cannot be read (EACCES)); pass --origin <origin> or re-run npm run deploy");
      expect(result.stderr).not.toContain("not valid JSON");
      noCrash(result.stderr);
      expect(result.stdout).not.toContain(LEAK);
      expect(recorded()).toEqual([]);
    });

    it.skipIf(asRoot)("a file with no read permission, --origin, not interactive: the refusal naming 'cannot be read (EACCES)', zero requests", async () => {
      writeRaw(`{"origin":"https://${LEAK}.example"}`);
      chmodSync(STATE(), 0o000);
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(UNREADABLE_REFUSAL("cannot be read (EACCES)", origin));
      noCrash(result.stderr);
      expect(countedRequests).toEqual([]);
    });

    it("a file that reads but does not parse still says 'not valid JSON', never 'cannot be read' (control)", async () => {
      writeRaw("{not json");

      const result = await run([], { recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(NO_ORIGIN("not valid JSON"));
      expect(result.stderr).not.toContain("cannot be read");
      expect(recorded()).toEqual([]);
    });
  });

  // #1501 (S1): a state file that is a dangling symlink exists as a link but cannot be read. existsSync follows the link and
  // says "no file", which let --origin through with no check; it is unreadable (ENOENT) like any other file that cannot be
  // read. A genuinely missing file is unchanged, and a symlink to a readable state file behaves as the file itself.
  describe("#1501 A1: the state file is a dangling symlink", () => {
    const STATE = () => join(dir, "splitmind.local.json");
    const TARGET_NAME = "DANGLINGTARGETMARKER.json";
    const dangle = () => symlinkSync(join(dir, TARGET_NAME), STATE());
    const CANNOT = "cannot be read (ENOENT)";
    /** The link's target is never printed. */
    const noTarget = (result: { stdout: string; stderr: string }) => {
      expect(result.stdout + result.stderr).not.toContain(TARGET_NAME);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    };

    it("no --origin: exit 2 'is unreadable (cannot be read (ENOENT)); pass --origin ...', zero requests (#1501)", async () => {
      dangle();

      const result = await run([], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(NO_ORIGIN(CANNOT));
      expect(result.stderr).toContain(`is unreadable (${CANNOT}); pass --origin`);
      expect(result.stderr).not.toContain("deploy first so splitmind.local.json has one");
      expect(result.stdout).not.toContain("Verifying");
      noCrash(result.stderr);
      noTarget(result);
      expect(recorded()).toEqual([]);
    });

    it("--origin, not interactive, no --trust-origin: exit 2 with the unreadable refusal naming ENOENT, and the server sees nothing (#1501)", async () => {
      dangle();
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(UNREADABLE_REFUSAL(CANNOT, origin));
      expect(result.stderr).not.toContain(DECLINED);
      expect(result.stdout).not.toContain("Verifying");
      noCrash(result.stderr);
      noTarget(result);
      expect(countedRequests).toEqual([]);
    });

    it("--origin, not interactive, with no admin token set: still the origin refusal, not the token message (#1501)", async () => {
      dangle();
      const origin = await startCounting();

      const result = await run(["--origin", origin], { token: null });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(UNREADABLE_REFUSAL(CANNOT, origin));
      expect(result.stderr).not.toContain("set SPLITMIND_ADMIN_TOKEN");
      expect(countedRequests).toEqual([]);
    });

    it("--origin, interactive: the unreadable question is asked, and 'n' ends exit 2 with the decline line and zero requests (#1501)", async () => {
      dangle();
      const origin = await startCounting();

      const result = await run(["--origin", origin], { input: "n\n" });

      expect(result.stdout).toContain(UNREADABLE_QUESTION(origin));
      expect(result.stderr).toContain(DECLINED);
      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stdout).not.toContain("Verifying");
      noTarget(result);
      expect(countedRequests).toEqual([]);
    });

    it("--origin, interactive: 'y' continues and the run goes ahead against the given origin (#1501)", async () => {
      dangle();
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin], { input: "y\n" });

      expect(result.stdout).toContain(UNREADABLE_QUESTION(origin));
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.status, result.stderr).toBe(0);
      expect(deletedTokens).toEqual(["token-1"]);
    });

    it("--trust-origin: no question and the run goes ahead against the given origin (#1501)", async () => {
      dangle();
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin, "--trust-origin"]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`Verifying ${origin}`);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.stderr).not.toContain("unreadable");
      expect(result.stdout + result.stderr).not.toContain("[y/N]");
      expect(deletedTokens).toEqual(["token-1"]);
    });

    it("control: a symlink to a valid state file whose saved origin equals --origin runs like the file itself (#1501)", async () => {
      const origin = await startWorker({ proxyOpen: false });
      writeFileSync(join(dir, "real-state.json"), JSON.stringify({ workerName: "splitmind", origin }));
      symlinkSync(join(dir, "real-state.json"), STATE());

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.stderr).not.toContain("unreadable");
      expect(result.stdout + result.stderr).not.toContain("[y/N]");
      expect(deletedTokens).toEqual(["token-1"]);
    });

    it("control: a symlink to a valid state file with a different saved origin is a mismatch, like the file itself (#1501)", async () => {
      writeFileSync(join(dir, "real-state.json"), JSON.stringify({ workerName: "splitmind", origin: "https://saved.example" }));
      symlinkSync(join(dir, "real-state.json"), STATE());
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(
        `verify: --origin ${origin} is not the origin saved by deploy (https://saved.example); pass --trust-origin to send the admin token there anyway`,
      );
      expect(result.stderr).not.toContain("unreadable");
      expect(countedRequests).toEqual([]);
    });

    it("control: a symlink to a valid state file and no --origin uses the saved origin (#1501)", async () => {
      const origin = await startWorker({ proxyOpen: false });
      writeFileSync(join(dir, "real-state.json"), JSON.stringify({ workerName: "splitmind", origin }));
      symlinkSync(join(dir, "real-state.json"), STATE());

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`Verifying ${origin}`);
      expect(result.stderr).not.toContain("unreadable");
    });

    it("control: a symlink to an unparseable file is 'not valid JSON', not 'cannot be read' (#1501)", async () => {
      writeFileSync(join(dir, "real-state.json"), "{not json");
      symlinkSync(join(dir, "real-state.json"), STATE());

      const result = await run([], { recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(NO_ORIGIN("not valid JSON"));
      expect(result.stderr).not.toContain("cannot be read");
      expect(recorded()).toEqual([]);
    });

    it("control: no state file at all and no --origin is the unchanged 'deploy first' message (#1501)", async () => {
      const result = await run([], { recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("verify: pass --origin https://<host> (no path), or deploy first so splitmind.local.json has one");
      expect(result.stderr).not.toContain("unreadable");
      expect(recorded()).toEqual([]);
    });

    it("control: no state file at all with --origin runs unchanged, no question (#1501)", async () => {
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.stderr).not.toContain("unreadable");
      expect(result.stdout + result.stderr).not.toContain("[y/N]");
    });

    it("control: no state file at all, interactive, asks nothing (#1501)", async () => {
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin], { input: "n\n" });

      expect(result.stdout).not.toContain("[y/N]");
      expect(result.status, result.stdout + result.stderr).toBe(0);
    });
  });

  // #1506 T1: a state file that is a symlink to itself exists as a link, and reading it fails with ELOOP. Same refusal as any
  // other unreadable file; no request is made. (Passes on main since #1501; pinned here so the loadState export cannot regress it.)
  describe("#1506 T1: the state file is a symlink loop", () => {
    const STATE = () => join(dir, "splitmind.local.json");
    const CANNOT = "cannot be read (ELOOP)";
    const loop = () => symlinkSync("splitmind.local.json", STATE());

    it("--origin, not interactive, no --trust-origin: exit 2 with the unreadable refusal naming ELOOP, zero requests (#1506)", async () => {
      loop();
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(UNREADABLE_REFUSAL(CANNOT, origin));
      expect(result.stdout).not.toContain("Verifying");
      noCrash(result.stderr);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
      expect(countedRequests).toEqual([]);
    });

    it("no --origin: exit 2 'is unreadable (cannot be read (ELOOP)); pass --origin ...', zero requests (#1506)", async () => {
      loop();

      const result = await run([], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(NO_ORIGIN(CANNOT));
      noCrash(result.stderr);
      expect(recorded()).toEqual([]);
    });
  });

  describe("A3: origins are compared exactly; there is no trailing-slash rule", () => {
    it("a saved origin https://x.example/ (no --origin): exit 2 with the canonical-form problem, zero requests", async () => {
      save("https://x.example/");

      const result = await run([], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("verify: the saved origin https://x.example/: not in canonical form; use https://x.example");
      expect(result.stdout).not.toContain("Verifying");
      expect(recorded()).toEqual([]);
    });

    it("the same when lastTargets lists the slash form itself: the saved origin is still not canonical", async () => {
      save("https://x.example/", ["https://x.example/"]);

      const result = await run([], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("verify: the saved origin https://x.example/: not in canonical form; use https://x.example");
      expect(recorded()).toEqual([]);
    });

    it("--origin https://x.example against a saved https://x.example/: a mismatch, saved shown as in the file", async () => {
      save("https://x.example/");

      const result = await run(["--origin", "https://x.example"], { recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        "verify: --origin https://x.example is not the origin saved by deploy (https://x.example/); pass --trust-origin to send the admin token there anyway",
      );
      expect(recorded()).toEqual([]);
    });

    it("a lastTargets entry that differs from the origin only by a trailing slash is not the origin", async () => {
      save("https://x.example", ["https://x.example/"]);

      const result = await run([], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(
        "verify: https://x.example was not among the last deploy's targets (https://x.example/); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin",
      );
      expect(recorded()).toEqual([]);
    });

    describe("originMismatch (exported)", () => {
      it("is true when the origins differ only by a trailing slash, either way round", () => {
        expect(originMismatch("https://a", "https://a/")).toBe(true);
        expect(originMismatch("https://a/", "https://a")).toBe(true);
        expect(originMismatch("https://a//", "https://a/")).toBe(true);
      });

      it("is false for equal origins", () => {
        expect(originMismatch("https://a", "https://a")).toBe(false);
        expect(originMismatch("https://a:8443", "https://a:8443")).toBe(false);
        expect(originMismatch("https://a/", "https://a/")).toBe(false);
      });

      it("is true for different origins", () => {
        expect(originMismatch("https://a", "https://b")).toBe(true);
        expect(originMismatch("https://a", "http://a")).toBe(true);
        expect(originMismatch("https://a", "https://a:8443")).toBe(true);
      });

      it("is false when either side is missing (nothing to compare)", () => {
        expect(originMismatch(undefined, "https://a")).toBe(false);
        expect(originMismatch("https://a", undefined)).toBe(false);
        expect(originMismatch(undefined, undefined)).toBe(false);
        expect(originMismatch("", "https://a")).toBe(false);
      });
    });
  });

  describe("A4: the lastTargets refusal names the three ways out", () => {
    it("a saved origin that is not among the targets: the pinned text, word for word", async () => {
      save("https://saved.example", [WORKERS_DEV]);

      const result = await run([], { recorder: true });

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(LAST_TARGETS_REFUSAL);
      expect(result.stderr).not.toContain("pass --origin <host> or --trust-origin");
      expect(recorded()).toEqual([]);
    });

    it("with several targets and with none, the list is joined by a comma and a space, or says none", async () => {
      save("https://saved.example", [WORKERS_DEV, "https://second.example"]);
      const several = await run([], { recorder: true });
      expect(several.stderr).toContain(
        `verify: https://saved.example was not among the last deploy's targets (${WORKERS_DEV}, https://second.example); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin`,
      );

      save("https://saved.example", []);
      const none = await run([], { recorder: true });
      expect(none.stderr).toContain(
        "verify: https://saved.example was not among the last deploy's targets (none); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin",
      );
      expect(recorded()).toEqual([]);
    });
  });

  describe("A5: a lastTargets list is held against the origin even when deploy saved no origin", () => {
    it("no saved origin, --origin not among the targets, not interactive: exit 2 with the lastTargets refusal, zero requests", async () => {
      save(undefined, [WORKERS_DEV]);
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(
        `verify: ${origin} was not among the last deploy's targets (${WORKERS_DEV}); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin`,
      );
      expect(result.stdout).not.toContain("Verifying");
      expect(countedRequests).toEqual([]);
      expect(result.stdout + result.stderr).not.toContain(ADMIN);
    });

    it("the same with a hosted origin and the recorder (nothing leaves the machine)", async () => {
      save(undefined, ["https://a.b.workers.dev"]);

      const result = await run(["--origin", "https://other.example"], { recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        "verify: https://other.example was not among the last deploy's targets (https://a.b.workers.dev); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin",
      );
      expect(result.stderr).not.toContain("is not the origin saved by deploy");
      expect(recorded()).toEqual([]);
    });

    it("an empty lastTargets says none", async () => {
      save(undefined, []);

      const result = await run(["--origin", "https://other.example"], { recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("verify: https://other.example was not among the last deploy's targets (none);");
      expect(recorded()).toEqual([]);
    });

    for (const [label, value] of [
      ['the string "x"', "x"],
      ["[1]", [1]],
      ["an object", {}],
    ] as [string, unknown][]) {
      it(`a lastTargets of ${label} counts as an empty list here too: exit 2, the refusal says none, zero requests`, async () => {
        save(undefined, value);

        const result = await run(["--origin", "https://other.example"], { recorder: true });

        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.stderr).toContain(
          "verify: https://other.example was not among the last deploy's targets (none); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin",
        );
        expect(result.stderr).not.toMatch(/TypeError|\n\s+at /);
        expect(recorded()).toEqual([]);
      });
    }

    it("the refusal comes before the token step", async () => {
      save(undefined, [WORKERS_DEV]);

      const result = await run(["--origin", "https://other.example"], { token: null, recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("was not among the last deploy's targets");
      expect(result.stderr).not.toContain("set SPLITMIND_ADMIN_TOKEN");
    });

    it("--trust-origin skips it: the run goes ahead", async () => {
      save(undefined, [WORKERS_DEV]);
      const origin = await startWorker({ proxyOpen: false });

      const result = await run(["--origin", origin, "--trust-origin"]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.stderr).not.toContain("was not among");
    });

    it("an --origin that IS among the targets needs no question (control)", async () => {
      const origin = await startWorker({ proxyOpen: false });
      save(undefined, [WORKERS_DEV, origin]);

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("All 28 checks passed.");
      expect(result.stderr).not.toContain("was not among");
    });

    // #229: it is the lastTargets refusal that does not apply here (no list to hold --origin against); the file is unvouched instead.
    it("no lastTargets field and no saved origin: not the lastTargets refusal; refused as unvouched instead (#229)", async () => {
      save(undefined);
      const origin = await startCounting();

      const result = await run(["--origin", origin]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).not.toContain("was not among");
      expect(result.stderr).toContain(`verify: splitmind.local.json has no saved origin or targets, so ${origin} cannot be checked`);
      expect(countedRequests).toEqual([]);
    });

    it("a lastTargets list but no origin anywhere keeps the 'deploy first' message (control)", async () => {
      save(undefined, [WORKERS_DEV]);

      const result = await run([], { recorder: true });

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("verify: pass --origin https://<host> (no path), or deploy first so splitmind.local.json has one");
    });

    describe("interactive (the stdin seam)", () => {
      it("asks the lastTargets question, naming the origin and the targets", async () => {
        save(undefined, [WORKERS_DEV]);
        const origin = await startCounting();

        const result = await run(["--origin", origin], { input: "n\n" });

        expect(result.stdout).toContain(TARGET_QUESTION(origin, WORKERS_DEV));
        expect(result.stderr).toContain(DECLINED);
        expect(result.status).toBe(2);
        expect(countedRequests).toEqual([]);
      });

      it("yes goes ahead", async () => {
        save(undefined, [WORKERS_DEV]);
        const origin = await startWorker({ proxyOpen: false });

        const result = await run(["--origin", origin], { input: "y\n" });

        expect(result.stdout).toContain(TARGET_QUESTION(origin, WORKERS_DEV));
        expect(result.stdout).toContain("All 28 checks passed.");
        expect(result.status, result.stderr).toBe(0);
      });

      it("a closed stdin counts as no", async () => {
        save(undefined, []);
        const origin = await startCounting();

        const result = await run(["--origin", origin], { input: "" });

        expect(result.stdout).toContain(TARGET_QUESTION(origin, "none"));
        expect(result.stderr).toContain(DECLINED);
        expect(result.status).toBe(2);
        expect(countedRequests).toEqual([]);
      });
    });
  });

  // #229: a file that is readable but holds neither `origin` nor `lastTargets` cannot vouch for --origin (deploy has
  // written lastTargets since #204/#213, so such a file is stale or hand-edited). It is asked about, like an unreadable one.
  describe("npm run verify: a state file with neither origin nor lastTargets asks (#229)", () => {
    const UNVOUCHED_REFUSAL = (origin: string) =>
      `verify: splitmind.local.json has no saved origin or targets, so ${origin} cannot be checked against deploy's origin; pass --trust-origin to send the admin token there anyway`;
    const UNVOUCHED_QUESTION = (origin: string) =>
      `Send the admin token to ${origin}? splitmind.local.json has no saved origin or targets, so it cannot be checked against deploy's origin. [y/N] `;
    const DEPLOY_FIRST = "verify: pass --origin https://<host> (no path), or deploy first so splitmind.local.json has one";

    // Readable objects with neither key.
    const UNVOUCHED: [string, string][] = [
      ["an empty object", "{}"],
      ["a failed-early deploy (workerName and d1 only)", '{"workerName":"x","d1":{"name":"x-db","id":"1"}}'],
      ["a workerName only", '{"workerName":"splitmind"}'],
    ];

    // #1493 N1: the unvouched check reads the two fields themselves. JSON.parse makes "__proto__" and "constructor" ordinary
    // own keys, so neither can stand in for `origin` or `lastTargets`: the file still vouches for nothing. Passes before and after.
    describe("#1493 N1: keys that look inherited do not vouch for --origin", () => {
      const keys: [string, (origin: string) => string][] = [
        ["__proto__ holding origin and lastTargets", (origin) => `{"__proto__":{"origin":"${origin}","lastTargets":["${origin}"]}}`],
        ["constructor holding origin", (origin) => `{"constructor":{"origin":"${origin}"}}`],
      ];
      for (const [label, content] of keys) {
        it(`${label}, --origin X, not interactive: refused as unvouched, zero requests`, async () => {
          const origin = await startCounting();
          writeRaw(content(origin));

          const result = await run(["--origin", origin]);

          expect(result.status, result.stdout + result.stderr).toBe(2);
          expect(result.stderr).toContain(UNVOUCHED_REFUSAL(origin));
          expect(result.stdout).not.toContain("Verifying");
          expect(countedRequests).toEqual([]);
          expect(result.stdout + result.stderr).not.toContain(ADMIN);
        });
      }
    });

    describe("A1: not interactive, no --trust-origin: exit 2 with the pinned text, and the server sees nothing", () => {
      for (const [label, content] of UNVOUCHED) {
        it(`${label}`, async () => {
          writeRaw(content);
          const origin = await startCounting();

          const result = await run(["--origin", origin]);

          expect(result.status, result.stdout + result.stderr).toBe(2);
          expect(result.stderr).toContain(UNVOUCHED_REFUSAL(origin));
          expect(result.stdout).not.toContain("Verifying");
          expect(result.stdout + result.stderr).not.toContain("[y/N]");
          expect(countedRequests).toEqual([]);
          expect(result.stdout + result.stderr).not.toContain(ADMIN);
          noCrash(result.stderr);
        });
      }

      it("the same on a hosted origin with the recorder: nothing leaves the machine", async () => {
        writeRaw("{}");

        const result = await run(["--origin", "https://other.example"], { recorder: true });

        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.stderr).toContain(UNVOUCHED_REFUSAL("https://other.example"));
        expect(recorded()).toEqual([]);
      });

      it("it is not the unreadable text and not the lastTargets text", async () => {
        writeRaw("{}");

        const result = await run(["--origin", "https://other.example"], { recorder: true });

        expect(result.stderr).not.toContain("unreadable");
        expect(result.stderr).not.toContain("was not among the last deploy's targets");
        expect(result.stderr).not.toContain("is not the origin saved by deploy");
      });

      it("an --origin that is not canonical is still refused as such first", async () => {
        writeRaw("{}");

        const result = await run(["--origin", "http://example.com"], { recorder: true });

        expect(result.status).toBe(2);
        expect(result.stderr).toContain("verify: --origin http://example.com: use https (plain http only for 127.0.0.1 or [::1])");
        expect(result.stderr).not.toContain("no saved origin or targets");
        expect(recorded()).toEqual([]);
      });
    });

    describe("A2: interactive (the stdin seam)", () => {
      for (const [label, content] of UNVOUCHED) {
        it(`${label}: the pinned question is shown, naming the origin`, async () => {
          writeRaw(content);
          const origin = await startCounting();

          const result = await run(["--origin", origin], { input: "n\n" });

          expect(result.stdout).toContain(UNVOUCHED_QUESTION(origin));
          expect(result.stdout + result.stderr).not.toContain(ADMIN);
        });
      }

      for (const [label, input] of [
        ["n", "n\n"],
        ["an empty line", "\n"],
        ["a closed stdin (^D)", ""],
        ["no", "no\n"],
        ["something else", "maybe\n"],
      ] as const) {
        it(`${label}: declined, exit 2, nothing sent`, async () => {
          writeRaw("{}");
          const origin = await startCounting();

          const result = await run(["--origin", origin], { input });

          expect(result.stdout).toContain(UNVOUCHED_QUESTION(origin));
          expect(result.stderr).toContain(DECLINED);
          expect(result.status).toBe(2);
          expect(result.stdout).not.toContain("Verifying");
          expect(countedRequests).toEqual([]);
        });
      }

      for (const answer of ["y", "yes", "YES"]) {
        it(`${answer}: the run goes ahead against the given origin`, async () => {
          writeRaw('{"workerName":"x","d1":{"name":"x-db","id":"1"}}');
          const origin = await startWorker({ proxyOpen: false });

          const result = await run(["--origin", origin], { input: `${answer}\n` });

          expect(result.stdout).toContain(UNVOUCHED_QUESTION(origin));
          expect(result.stdout).toContain("All 28 checks passed.");
          expect(result.status, result.stderr).toBe(0);
          expect(deletedTokens).toEqual(["token-1"]);
        });
      }
    });

    describe("A3: controls", () => {
      for (const [label, content] of UNVOUCHED) {
        it(`${label} with --trust-origin: runs, no question`, async () => {
          writeRaw(content);
          const origin = await startWorker({ proxyOpen: false });

          const result = await run(["--origin", origin, "--trust-origin"]);

          expect(result.status, result.stdout + result.stderr).toBe(0);
          expect(result.stdout).toContain(`Verifying ${origin}`);
          expect(result.stdout).toContain("All 28 checks passed.");
          expect(result.stdout + result.stderr).not.toContain("[y/N]");
          expect(result.stderr).not.toContain("no saved origin or targets");
        });
      }

      it("--trust-origin interactive: no question at all, even with 'n' on stdin", async () => {
        writeRaw("{}");
        const origin = await startWorker({ proxyOpen: false });

        const result = await run(["--origin", origin, "--trust-origin"], { input: "n\n" });

        expect(result.stdout).not.toContain("[y/N]");
        expect(result.stdout).toContain("All 28 checks passed.");
        expect(result.status).toBe(0);
      });

      it("no --origin: unchanged, the 'deploy first' message", async () => {
        writeRaw("{}");

        const result = await run([], { recorder: true });

        expect(result.status).toBe(2);
        expect(result.stderr).toContain(DEPLOY_FIRST);
        expect(result.stderr).not.toContain("no saved origin or targets");
        expect(recorded()).toEqual([]);
      });

      it("a missing file with --origin: runs with no question", async () => {
        const origin = await startWorker({ proxyOpen: false });

        const result = await run(["--origin", origin]);

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout + result.stderr).not.toContain("[y/N]");
        expect(result.stderr).not.toContain("no saved origin or targets");
      });

      it("a missing file with --origin, interactive: still no question", async () => {
        const origin = await startWorker({ proxyOpen: false });

        const result = await run(["--origin", origin], { input: "n\n" });

        expect(result.stdout).not.toContain("[y/N]");
        expect(result.stdout).toContain("All 28 checks passed.");
        expect(result.status).toBe(0);
      });

      it("lastTargets [] with no origin: the existing lastTargets refusal, not the new text", async () => {
        writeRaw('{"lastTargets":[]}');
        const origin = await startCounting();

        const result = await run(["--origin", origin]);

        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.stderr).toContain(
          `verify: ${origin} was not among the last deploy's targets (none); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin`,
        );
        expect(result.stderr).not.toContain("no saved origin or targets");
        expect(countedRequests).toEqual([]);
      });

      it("lastTargets [] with no origin, interactive: the existing target question, not the new one", async () => {
        writeRaw('{"lastTargets":[]}');
        const origin = await startCounting();

        const result = await run(["--origin", origin], { input: "n\n" });

        expect(result.stdout).toContain(TARGET_QUESTION(origin, "none"));
        expect(result.stdout).not.toContain("no saved origin or targets");
        expect(countedRequests).toEqual([]);
      });

      it("a saved origin equal to --origin: runs, no question", async () => {
        const origin = await startWorker({ proxyOpen: false });
        writeRaw(JSON.stringify({ origin }));

        const result = await run(["--origin", origin]);

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout + result.stderr).not.toContain("[y/N]");
        expect(result.stderr).not.toContain("no saved origin or targets");
      });

      it("a saved origin that differs from --origin: the existing mismatch refusal, not the new text", async () => {
        save("https://saved.example");
        const origin = await startCounting();

        const result = await run(["--origin", origin]);

        expect(result.status).toBe(2);
        expect(result.stderr).toContain(`verify: --origin ${origin} is not the origin saved by deploy (https://saved.example);`);
        expect(result.stderr).not.toContain("no saved origin or targets");
        expect(countedRequests).toEqual([]);
      });

      it("an unreadable file keeps its own text, not the new one", async () => {
        writeRaw("{not json");
        const origin = await startCounting();

        const result = await run(["--origin", origin]);

        expect(result.status).toBe(2);
        expect(result.stderr).toContain(UNREADABLE_REFUSAL("not valid JSON", origin));
        expect(result.stderr).not.toContain("no saved origin or targets");
        expect(countedRequests).toEqual([]);
      });
    });
  });
});

// #221 item 5: verify() marks a FAILED check `authFailure: true` only when it failed because a just-set secret was refused:
// the admin create answered 401 or 403; a request that carried the temporary runtime token answered 401 (a 403 there is a
// policy answer); a guardrail request with the admin token answered 401 or 403, or with the runtime token 401. deploy
// retries only when every failed check is marked. Passed checks, anonymous or static checks and the delete are never marked.
describe("verify() marks authentication refusals of a just-set secret as authFailure (#221 item 5)", () => {
  type Who = "none" | "admin" | "runtime";
  type Req = { method: string; path: string; who: Who };
  type Answer = { status: number; errorCode?: string };

  const CREATE = "create a temporary runtime token (admin token accepted)";
  const DELETED = "temporary runtime token deleted";
  const CSP = "the setup page has a strict Content-Security-Policy";
  const ANON_MCP = "POST /mcp without a token is refused";
  const NOTION = { service: "notion", connectionName: "notion_a", default: false, profile: { accountId: "bot-A" } };
  const UNNAMED = "unnamed notion write is refused (MCP execute_action, no connectionName)";
  const NAMED = 'notion write to connectionName "default" is refused';

  // Read through a cast so these tests compile and fail on the missing field, not on the type, before it exists.
  const flag = (check: object) => (check as { authFailure?: true }).authFailure;

  /** verify() against the stand-in Worker, with `answer` overriding the answer to any request it names (undefined = pass through). */
  async function checksWith(answer: (request: Req) => Answer | undefined, behaviour: Partial<Behaviour> = {}) {
    // A test may call this twice; a second spyOn would return the first spy and `real` would be the mock itself.
    vi.restoreAllMocks();
    const origin = await startWorker({ proxyOpen: false, ...behaviour });
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const header = new Headers(init?.headers).get("authorization");
      const who: Who = header === `Bearer ${ADMIN}` ? "admin" : header === `Bearer ${RUNTIME}` ? "runtime" : "none";
      const url = new URL(String(input instanceof Request ? input.url : input));
      const forced = answer({ method: init?.method ?? "GET", path: url.pathname, who });
      if (!forced) return real(input, init);
      return new Response(JSON.stringify({ errorCode: forced.errorCode ?? "unauthorized" }), {
        status: forced.status,
        headers: { "content-type": "application/json" },
      });
    });
    return verifyDeployment(origin, ADMIN);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Asserts which checks failed and, of those, which carry authFailure: true. A passed check never carries it. */
  function expectFlags(checks: Awaited<ReturnType<typeof checksWith>>, flagged: (string | RegExp)[], unflagged: (string | RegExp)[]): void {
    const matchesName = (name: string, wanted: string | RegExp) => (typeof wanted === "string" ? name === wanted : wanted.test(name));
    for (const check of checks.filter((each) => each.ok)) expect(flag(check), `passed check "${check.name}"`).toBeUndefined();
    const failed = checks.filter((each) => !each.ok);
    const markedNames = failed.filter((each) => flag(each) === true).map((each) => each.name);
    const unmarkedNames = failed.filter((each) => flag(each) === undefined).map((each) => each.name);
    expect(failed.length, `failed: ${failed.map((each) => each.name).join(" | ")}`).toBe(markedNames.length + unmarkedNames.length);
    for (const wanted of flagged) expect(markedNames.some((name) => matchesName(name, wanted)), `${String(wanted)} should be marked authFailure; marked: ${markedNames.join(" | ")}`).toBe(true);
    for (const wanted of unflagged) expect(unmarkedNames.some((name) => matchesName(name, wanted)), `${String(wanted)} should fail unmarked; unmarked: ${unmarkedNames.join(" | ")}`).toBe(true);
    expect(markedNames.length, `marked: ${markedNames.join(" | ")}`).toBe(flagged.length);
    expect(unmarkedNames.length, `unmarked: ${unmarkedNames.join(" | ")}`).toBe(unflagged.length);
  }

  it("a clean run has no authFailure on any check (control)", async () => {
    const checks = await checksWith(() => undefined);

    expect(checks).toHaveLength(28);
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    for (const check of checks) expect(flag(check), check.name).toBeUndefined();
  });

  describe("the admin create (the temporary-token request)", () => {
    for (const status of [401, 403]) {
      it(`${status} marks it authFailure: true, and only it`, async () => {
        const checks = await checksWith((request) => (request.method === "POST" && request.path === "/api/runtime-tokens" ? { status } : undefined));

        expectFlags(checks, [CREATE], []);
        expect(checks.find((check) => check.name === CREATE)?.ok).toBe(false);
      });
    }

    it("a 500 is not an authentication refusal: not marked", async () => {
      const checks = await checksWith((request) => (request.method === "POST" && request.path === "/api/runtime-tokens" ? { status: 500, errorCode: "internal" } : undefined));

      expectFlags(checks, [], [CREATE]);
    });
  });

  describe("requests that carry the temporary runtime token", () => {
    const providers = (request: Req) => request.who === "runtime" && request.path === "/v1/providers";

    it("401 on the providers list marks that check", async () => {
      const checks = await checksWith((request) => (providers(request) ? { status: 401 } : undefined));

      expectFlags(checks, [/^only .* are offered$/], []);
    });

    it("403 on the providers list is a policy answer: failed, not marked", async () => {
      const checks = await checksWith((request) => (providers(request) ? { status: 403, errorCode: "forbidden" } : undefined));

      expectFlags(checks, [], [/^only .* are offered$/]);
    });

    it("401 on a raw proxy marks that service's check; 403 with another code does not", async () => {
      const proxy = (request: Req) => request.who === "runtime" && request.path === "/v1/proxy/slack";

      expectFlags(await checksWith((request) => (proxy(request) ? { status: 401 } : undefined)), ["raw slack proxy is blocked by deployment policy"], []);
      expectFlags(await checksWith((request) => (proxy(request) ? { status: 403, errorCode: "forbidden" } : undefined)), [], ["raw slack proxy is blocked by deployment policy"]);
    });

    it("401 on the out-of-allowlist action and on the allowlisted one marks both; 403 on the first does not", async () => {
      const outside = (request: Req) => request.who === "runtime" && request.path === "/v1/actions/github.get_current_user";
      const inside = (request: Req) => request.who === "runtime" && request.path === "/v1/actions/notion.search";

      expectFlags(
        await checksWith((request) => (outside(request) || inside(request) ? { status: 401 } : undefined)),
        ["an action outside the allowlist is refused", "an allowlisted action is not refused by policy"],
        [],
      );
      expectFlags(await checksWith((request) => (outside(request) ? { status: 403, errorCode: "forbidden" } : undefined)), [], ["an action outside the allowlist is refused"]);
    });

    it("401 on the blocked actions marks that check; 403 does not", async () => {
      const blocked = (request: Req) => request.who === "runtime" && request.path.startsWith("/v1/actions/gmail.");

      expectFlags(await checksWith((request) => (blocked(request) ? { status: 401 } : undefined)), [/^the \d+ blocked action\(s\) are refused by policy$/], []);
      expectFlags(await checksWith((request) => (blocked(request) ? { status: 403, errorCode: "forbidden" } : undefined)), [], [/^the \d+ blocked action\(s\) are refused by policy$/]);
    });

    // #1493 B2: the blocked-actions check is an authFailure only when EVERY answer that was not action_blocked was a 401.
    // A mixed run has a real failure in it that a second run would not clear, so deploy must not retry on it.
    describe("#1493 the blocked-actions check marks authFailure only when every non-blocked answer was 401", () => {
      const BLOCKED_CHECK = /^the \d+ blocked action\(s\) are refused by policy$/;
      const FIRST = "/v1/actions/gmail.update_vacation_settings";
      const SECOND = "/v1/actions/gmail.update_imap_settings";
      const answerBlocked = (byPath: Record<string, Answer>) => (request: Req) => (request.who === "runtime" ? byPath[request.path] : undefined);
      const OK_200: Answer = { status: 200, errorCode: "ok" };

      it("a 401 and a 200: failed, not marked", async () => {
        expectFlags(await checksWith(answerBlocked({ [FIRST]: { status: 401 }, [SECOND]: OK_200 })), [], [BLOCKED_CHECK]);
      });

      it("a 200 and a 401 (other order): failed, not marked", async () => {
        expectFlags(await checksWith(answerBlocked({ [FIRST]: OK_200, [SECOND]: { status: 401 } })), [], [BLOCKED_CHECK]);
      });

      it("a 401 and a 500: failed, not marked", async () => {
        expectFlags(await checksWith(answerBlocked({ [FIRST]: { status: 401 }, [SECOND]: { status: 500, errorCode: "internal" } })), [], [BLOCKED_CHECK]);
      });

      it("a 401 and a 403: failed, not marked", async () => {
        expectFlags(await checksWith(answerBlocked({ [FIRST]: { status: 401 }, [SECOND]: { status: 403, errorCode: "forbidden" } })), [], [BLOCKED_CHECK]);
      });

      it("two 401s, the other three action_blocked: marked", async () => {
        expectFlags(await checksWith(answerBlocked({ [FIRST]: { status: 401 }, [SECOND]: { status: 401 } })), [BLOCKED_CHECK], []);
      });

      it("one 401, the other four action_blocked: marked (every non-blocked answer was 401)", async () => {
        expectFlags(await checksWith(answerBlocked({ [SECOND]: { status: 401 } })), [BLOCKED_CHECK], []);
      });

      it("every blocked action answers 401: marked", async () => {
        expectFlags(await checksWith((request) => (request.who === "runtime" && request.path.startsWith("/v1/actions/gmail.") ? { status: 401 } : undefined)), [BLOCKED_CHECK], []);
      });

      it("every blocked action answers action_blocked: the check passes and carries no flag", async () => {
        const checks = await checksWith(() => undefined);

        const check = checks.find((each) => BLOCKED_CHECK.test(each.name));
        expect(check?.ok).toBe(true);
        expect(flag(check!)).toBeUndefined();
        expect(checks.filter((each) => !each.ok)).toEqual([]);
      });

      it("a single non-401 failure with no 401 anywhere (a 500): failed, not marked", async () => {
        expectFlags(await checksWith(answerBlocked({ [FIRST]: { status: 500, errorCode: "internal" } })), [], [BLOCKED_CHECK]);
      });
    });

    it("marks per check, not per run: a refused providers list and a missing CSP in one run mark only the first", async () => {
      const checks = await checksWith((request) => (providers(request) ? { status: 401 } : undefined), { noCsp: true });

      expectFlags(checks, [/^only .* are offered$/], [CSP]);
    });
  });

  describe("the guardrail checks", () => {
    const connections = (request: Req) => request.who === "admin" && request.method === "GET" && request.path === "/api/connections";
    const NO_DEFAULT = /^no default \w+ connection$/;

    for (const status of [401, 403]) {
      it(`${status} on the admin's connection list marks every service's check`, async () => {
        const checks = await checksWith((request) => (connections(request) ? { status } : undefined));

        const failed = checks.filter((check) => !check.ok);
        expect(failed.length).toBeGreaterThanOrEqual(2);
        for (const check of failed) expect(check.name).toMatch(NO_DEFAULT);
        for (const check of failed) expect(flag(check), check.name).toBe(true);
        expectFlags(checks, failed.map((check) => check.name), []);
      });
    }

    it("a 500 on the connection list fails the same checks without marking them", async () => {
      const checks = await checksWith((request) => (connections(request) ? { status: 500, errorCode: "internal" } : undefined));

      const failed = checks.filter((check) => !check.ok);
      expect(failed.length).toBeGreaterThanOrEqual(2);
      for (const check of failed) expect(check.name).toMatch(NO_DEFAULT);
      expectFlags(checks, [], failed.map((check) => check.name));
    });

    it("401 on the MCP writes made with the runtime token marks both write checks; 403 marks neither", async () => {
      const write = (request: Req) => request.who === "runtime" && request.method === "POST" && request.path === "/mcp";

      expectFlags(await checksWith((request) => (write(request) ? { status: 401 } : undefined), { connections: [NOTION] }), [UNNAMED, NAMED], []);
      expectFlags(await checksWith((request) => (write(request) ? { status: 403, errorCode: "forbidden" } : undefined), { connections: [NOTION] }), [], [UNNAMED, NAMED]);
    });
  });

  describe("never marked", () => {
    for (const status of [401, 403, 500]) {
      it(`the delete of the temporary runtime token answering ${status}`, async () => {
        const checks = await checksWith((request) => (request.method === "DELETE" ? { status, errorCode: "x" } : undefined));

        expect(checks.find((check) => check.name === DELETED)?.ok).toBe(false);
        expectFlags(checks, [], [DELETED]);
      });
    }

    for (const status of [401, 403]) {
      it(`anonymous checks failing with ${status}: health, the pages, discovery, registration, the OAuth probes`, async () => {
        const checks = await checksWith((request) => (request.who === "none" ? { status } : undefined));

        const failed = checks.filter((check) => !check.ok).map((check) => check.name);
        expect(failed).toEqual(
          expect.arrayContaining([
            'GET /health returns {"ok":true}',
            "the account setup page is served at /setup/",
            "the privacy policy is served at /privacy/",
            "OAuth discovery names this origin as issuer",
            "a client with a non-Claude redirect URI can't register",
          ]),
        );
        expect(failed.length).toBeGreaterThanOrEqual(7);
        expectFlags(checks, [], failed);
      });
    }

    it("anonymous /mcp accepted", async () => {
      const checks = await checksWith((request) => (request.who === "none" && request.path === "/mcp" ? { status: 200 } : undefined));

      expectFlags(checks, [], [ANON_MCP]);
    });

    it("a static page without its CSP", async () => {
      const checks = await checksWith(() => undefined, { noCsp: true });

      expectFlags(checks, [], [CSP]);
    });

    it("a refused registration check (an open registration)", async () => {
      const checks = await checksWith(() => undefined, { registrationOpen: true });

      expectFlags(checks, [], ["a client with a non-Claude redirect URI can't register"]);
    });
  });
});

// #1506 G1: every URL verify builds from a path is checked against the origin it was given BEFORE fetch, so a path that
// resolves elsewhere (protocol-relative, backslash, absolute, another port) makes no request and no token leaves.
// Reached through the module namespace so a missing export fails only these tests, not the whole file.
function exported<T>(name: string): T {
  const value = (verifyModule as Record<string, unknown>)[name];
  if (typeof value !== "function") throw new Error(`#1506: scripts/verify-deployment.ts does not export a function named ${name}`);
  return value as T;
}

describe("sameOriginUrl and request refuse a URL that leaves the origin (#1506 G1)", () => {
  type SameOriginUrl = (path: string, origin: string) => URL;
  type Request = (origin: string, method: string, path: string, token?: string, body?: unknown) => Promise<{ status: number; text: string }>;
  const HTTPS = "https://splitmind.example";
  const LOOPBACK = "http://127.0.0.1:8787";
  const TOKEN = "SECRET-TOKEN-1506-abcdef";
  const servers: Server[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  });

  async function listen(seen: { url: string; authorization: string | undefined }[]): Promise<string> {
    const server = createServer((req, res) => {
      seen.push({ url: req.url ?? "", authorization: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  // [path, origin, the origin that path resolves to], written out as literals.
  const ESCAPES: [string, string, string][] = [
    ["//evil.example/x", HTTPS, "https://evil.example"],
    ["/\\evil.example/x", HTTPS, "https://evil.example"],
    ["https://evil.example/x", HTTPS, "https://evil.example"],
    ["http://127.0.0.1:1/x", LOOPBACK, "http://127.0.0.1:1"],
    ["//evil.example/x", LOOPBACK, "http://evil.example"],
    ["http://splitmind.example/x", HTTPS, "http://splitmind.example"],
    // Lookalikes that a prefix check on the href would let through: userinfo, and a longer host that starts with the origin.
    ["https://splitmind.example@evil.example/x", HTTPS, "https://evil.example"],
    ["https://splitmind.example.evil/x", HTTPS, "https://splitmind.example.evil"],
  ];

  for (const [path, origin, resolved] of ESCAPES) {
    it(`sameOriginUrl(${JSON.stringify(path)}, ${origin}) throws 'refusing to send to ${resolved}: not ${origin}' (#1506)`, () => {
      const sameOriginUrl = exported<SameOriginUrl>("sameOriginUrl");

      expect(() => sameOriginUrl(path, origin)).toThrow(new Error(`refusing to send to ${resolved}: not ${origin}`));
    });
  }

  const STAYS: [string, string, string][] = [
    ["/health", HTTPS, "https://splitmind.example/health"],
    ["/v1/actions/a%2Fb", HTTPS, "https://splitmind.example/v1/actions/a%2Fb"],
    ["/v1/actions/..", HTTPS, "https://splitmind.example/v1/"],
    ["/v1/actions/..", LOOPBACK, "http://127.0.0.1:8787/v1/"],
    ["/mcp", `${HTTPS}/`, "https://splitmind.example/mcp"],
  ];

  for (const [path, origin, href] of STAYS) {
    it(`sameOriginUrl(${JSON.stringify(path)}, ${origin}) returns the URL ${href} (#1506)`, () => {
      const sameOriginUrl = exported<SameOriginUrl>("sameOriginUrl");

      const url = sameOriginUrl(path, origin);

      expect(url).toBeInstanceOf(URL);
      expect(url.href).toBe(href);
    });
  }

  // #1506 G2: an opaque expected origin ("null") would equal an opaque resolved one, so the guard refuses it itself and does
  // not rely on originProblem having run first. The message never echoes the origin.
  const OPAQUE = "refusing to send: the origin is not an http(s) origin";
  const OPAQUE_CASES: [string, string][] = [
    ["/x", "file:///tmp/x"],
    ["//evil.example/x", "foo:bar"],
    ["/x", "data:text/plain,hello"],
  ];

  for (const [path, origin] of OPAQUE_CASES) {
    it(`sameOriginUrl(${JSON.stringify(path)}, ${origin}) throws '${OPAQUE}' (#1506 G2)`, () => {
      const sameOriginUrl = exported<SameOriginUrl>("sameOriginUrl");

      expect(() => sameOriginUrl(path, origin)).toThrow(new Error(OPAQUE));
    });
  }

  for (const [path, origin] of OPAQUE_CASES) {
    it(`request(${origin}, GET, ${JSON.stringify(path)}, token) rejects with the opaque-origin message, fetch 0 times, no token in it (#1506 G2)`, async () => {
      const request = exported<Request>("request");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));

      const error = await request(origin, "GET", path, TOKEN).then(
        () => undefined,
        (caught: unknown) => caught as Error,
      );

      expect(error, "request should have rejected").toBeInstanceOf(Error);
      expect(error!.message).toBe(OPAQUE);
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      expect(String(error) + (error!.stack ?? "")).not.toContain(TOKEN);
    });
  }

  it("request(origin, GET, //evil.example/x, token) rejects with the refusal and calls fetch 0 times (#1506)", async () => {
    const request = exported<Request>("request");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));

    const error = await request(HTTPS, "GET", "//evil.example/x", TOKEN).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );

    expect(error, "request should have rejected").toBeInstanceOf(Error);
    expect(error!.message).toBe("refusing to send to https://evil.example: not https://splitmind.example");
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(String(error) + (error!.stack ?? "")).not.toContain(TOKEN);
  });

  it("request with a body and token to a different port: rejects, fetch 0 times, the token in no message (#1506)", async () => {
    const request = exported<Request>("request");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));

    const error = await request(LOOPBACK, "POST", "http://127.0.0.1:1/api/runtime-tokens", TOKEN, { name: "x" }).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );

    expect(error, "request should have rejected").toBeInstanceOf(Error);
    expect(error!.message).toBe("refusing to send to http://127.0.0.1:1: not http://127.0.0.1:8787");
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(error!.message).not.toContain(TOKEN);
  });

  it("two real servers: a path naming the second sends nothing to either, and the token never leaves (#1506)", async () => {
    const request = exported<Request>("request");
    const first: { url: string; authorization: string | undefined }[] = [];
    const second: { url: string; authorization: string | undefined }[] = [];
    const origin = await listen(first);
    const elsewhere = await listen(second);

    const attempts = await Promise.all(
      [`${elsewhere}/steal`, `//${new URL(elsewhere).host}/steal`, `/\\${new URL(elsewhere).host}/steal`].map((path) =>
        request(origin, "GET", path, TOKEN).then(
          () => "sent",
          (caught: unknown) => (caught as Error).message,
        ),
      ),
    );

    for (const attempt of attempts) {
      expect(attempt).toBe(`refusing to send to ${elsewhere}: not ${origin}`);
    }
    expect(first).toEqual([]);
    expect(second).toEqual([]);
  });

  it("control: request to a same-origin path still goes out with its token and returns the answer (#1506)", async () => {
    const request = exported<Request>("request");
    const seen: { url: string; authorization: string | undefined }[] = [];
    const origin = await listen(seen);

    const result = await request(origin, "GET", "/health", TOKEN);

    expect(result.status).toBe(200);
    expect(seen).toEqual([{ url: "/health", authorization: `Bearer ${TOKEN}` }]);
  });

  it("no raw fetch(new URL(path, origin)) is left in verify-deployment.ts: every path-built URL goes through the guard (#1506)", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "scripts", "verify-deployment.ts"), "utf8");

    expect(source).toContain("export function sameOriginUrl");
    expect(source).not.toContain("fetch(new URL(");
  });
});

describe("loadState reads deploy's state file and says why it cannot (#1506 T1)", () => {
  type LoadState = (path: string) => unknown;
  const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "splitmind-loadstate-1506-"));
  });

  afterEach(() => {
    if (existsSync(join(dir, "locked"))) chmodSync(join(dir, "locked"), 0o700); // so rmSync can enter it
    rmSync(dir, { recursive: true, force: true });
  });

  it("a path under a regular file is { unreadable: 'cannot be read (ENOTDIR)' } (#1506)", () => {
    const loadState = exported<LoadState>("loadState");
    writeFileSync(join(dir, "file"), "x");

    expect(loadState(join(dir, "file", "splitmind.local.json"))).toEqual({ unreadable: "cannot be read (ENOTDIR)" });
  });

  it("a missing path is undefined (#1506)", () => {
    const loadState = exported<LoadState>("loadState");

    expect(loadState(join(dir, "splitmind.local.json"))).toBeUndefined();
  });

  it("a symlink that points at itself is { unreadable: 'cannot be read (ELOOP)' } (#1506)", () => {
    const loadState = exported<LoadState>("loadState");
    symlinkSync("splitmind.local.json", join(dir, "splitmind.local.json"));

    expect(loadState(join(dir, "splitmind.local.json"))).toEqual({ unreadable: "cannot be read (ELOOP)" });
  });

  it("a dangling symlink is { unreadable: 'cannot be read (ENOENT)' }, not undefined (#1506)", () => {
    const loadState = exported<LoadState>("loadState");
    symlinkSync(join(dir, "nowhere.json"), join(dir, "splitmind.local.json"));

    expect(loadState(join(dir, "splitmind.local.json"))).toEqual({ unreadable: "cannot be read (ENOENT)" });
  });

  it.skipIf(asRoot)("a path inside a chmod 000 directory is { unreadable: 'cannot be read (EACCES)' } (#1506)", () => {
    const loadState = exported<LoadState>("loadState");
    mkdirSync(join(dir, "locked"));
    writeFileSync(join(dir, "locked", "splitmind.local.json"), "{}");
    chmodSync(join(dir, "locked"), 0o000);

    expect(loadState(join(dir, "locked", "splitmind.local.json"))).toEqual({ unreadable: "cannot be read (EACCES)" });
  });

  it("controls: a valid file is its parsed object; bad JSON and a non-object keep their own reasons (#1506)", () => {
    const loadState = exported<LoadState>("loadState");
    const path = join(dir, "splitmind.local.json");

    writeFileSync(path, '{"origin":"https://a.example","lastTargets":["https://a.example"]}');
    expect(loadState(path)).toEqual({ origin: "https://a.example", lastTargets: ["https://a.example"] });
    writeFileSync(path, "{not json");
    expect(loadState(path)).toEqual({ unreadable: "not valid JSON" });
    writeFileSync(path, "[]");
    expect(loadState(path)).toEqual({ unreadable: "not a JSON object" });
  });
});

// #1513: a request that carries a token never follows a redirect. request() and callTool() pass redirect: "manual", so a 3xx
// comes back as it is (its status, no json) and its Location is never requested; describe() names the 3xx; every check that
// consumed a 3xx fails (including "an allowlisted action is not refused by policy", which used to pass on any non-401).
describe("a token-bearing fetch never follows a redirect (#1513)", () => {
  type Seen = { method: string; url: string; authorization: string | undefined; body: string };
  type Result = { status: number; json?: unknown; result?: unknown; text?: string };
  type RequestFn = (origin: string, method: string, path: string, token?: string, body?: unknown) => Promise<Result>;
  type CallToolFn = (origin: string, token: string, name: string, args: unknown) => Promise<Result>;
  const TOKEN = "SECRET-TOKEN-1513-abcdef";
  const REDIRECTED = "redirect, not followed";
  const servers: Server[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(servers.splice(0).map((each) => new Promise((done) => each.close(done))));
  });

  /** A counting server: records every request it gets and answers with `answer`. */
  async function listen(seen: Seen[], answer: (response: ServerResponse) => void): Promise<string> {
    const each = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body });
        answer(res);
      });
    });
    servers.push(each);
    await new Promise<void>((done) => each.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(each.address() as AddressInfo).port}`;
  }

  /** Server B answers 200 to anything; server A answers `status` with Location: <B>/x. Returns both origins and what each saw. */
  async function pair(status: number) {
    const atA: Seen[] = [];
    const atB: Seen[] = [];
    const b = await listen(atB, (res) => res.writeHead(200, { "content-type": "application/json" }).end('{"followed":true}'));
    const a = await listen(atA, (res) => res.writeHead(status, { location: `${b}/x` }).end());
    return { a, b, atA, atB };
  }

  const STATUSES = [301, 302, 303, 307, 308];

  describe("request() (A1)", () => {
    for (const status of STATUSES) {
      it(`POST with a JSON body and a bearer token answered ${status}: returns ${status} with no json, A sees 1 request, B sees 0 (#1513)`, async () => {
        const request = exported<RequestFn>("request");
        const { a, atA, atB } = await pair(status);

        const result = await request(a, "POST", "/api/runtime-tokens", TOKEN, { name: "n" });

        expect(result.status).toBe(status);
        expect(result.json).toBeUndefined();
        expect(atA).toEqual([{ method: "POST", url: "/api/runtime-tokens", authorization: `Bearer ${TOKEN}`, body: '{"name":"n"}' }]);
        expect(atB).toEqual([]);
      });
    }

    it("GET with a bearer token answered 307: returns 307, A sees 1 request, B sees 0 (#1513)", async () => {
      const request = exported<RequestFn>("request");
      const { a, atA, atB } = await pair(307);

      const result = await request(a, "GET", "/api/connections", TOKEN);

      expect(result.status).toBe(307);
      expect(atA).toHaveLength(1);
      expect(atB).toEqual([]);
    });

    it("DELETE with a bearer token answered 308: returns 308, B sees 0 (#1513)", async () => {
      const request = exported<RequestFn>("request");
      const { a, atA, atB } = await pair(308);

      const result = await request(a, "DELETE", "/api/runtime-tokens/token-1", TOKEN);

      expect(result.status).toBe(308);
      expect(atA).toEqual([{ method: "DELETE", url: "/api/runtime-tokens/token-1", authorization: `Bearer ${TOKEN}`, body: "" }]);
      expect(atB).toEqual([]);
    });

    it("an unauthenticated request is not followed either (#1513)", async () => {
      const request = exported<RequestFn>("request");
      const { a, atB } = await pair(302);

      const result = await request(a, "GET", "/health");

      expect(result.status).toBe(302);
      expect(atB).toEqual([]);
    });

    it("control: a same-origin 200 still returns its status, text and json (#1513)", async () => {
      const request = exported<RequestFn>("request");
      const seen: Seen[] = [];
      const origin = await listen(seen, (res) => res.writeHead(200, { "content-type": "application/json" }).end('{"success":true}'));

      const result = await request(origin, "GET", "/health", TOKEN);

      expect(result.status).toBe(200);
      expect(result.json).toEqual({ success: true });
      expect(seen).toHaveLength(1);
    });
  });

  describe("callTool() (A1)", () => {
    for (const status of STATUSES) {
      it(`an MCP write answered ${status}: returns ${status} with no result, A sees 1 request with the token, B sees 0 (#1513)`, async () => {
        const callTool = exported<CallToolFn>("callTool");
        const { a, atA, atB } = await pair(status);

        const result = await callTool(a, TOKEN, "execute_action", { actionId: "notion.create_page", input: {} });

        expect(result.status).toBe(status);
        expect(result.result).toBeUndefined();
        expect(atA).toHaveLength(1);
        expect(atA[0]).toMatchObject({ method: "POST", url: "/mcp", authorization: `Bearer ${TOKEN}` });
        expect(JSON.parse(atA[0]!.body)).toMatchObject({ method: "tools/call", params: { name: "execute_action" } });
        expect(atB).toEqual([]);
      });
    }

    it("control: a same-origin SSE answer still returns its structured result (#1513)", async () => {
      const callTool = exported<CallToolFn>("callTool");
      const seen: Seen[] = [];
      const message = { result: { structuredContent: { ok: false, error: { code: "connection_required" } } }, jsonrpc: "2.0", id: 1 };
      const origin = await listen(seen, (res) =>
        res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify(message)}\n\n`),
      );

      const result = await callTool(origin, TOKEN, "execute_action", {});

      expect(result.status).toBe(200);
      expect(result.result).toEqual({ ok: false, error: { code: "connection_required" } });
    });
  });

  // R2/R3/R4 on their own: the 3xx is handed to verify() as it is (a Response nobody followed), so only the checks decide.
  describe("each check that consumes a 3xx fails and names it (R2, R3, R4)", () => {
    type Who = "none" | "admin" | "runtime";
    type Req = { method: string; path: string; who: Who };
    const CREATE = "create a temporary runtime token (admin token accepted)";
    const DELETED = "temporary runtime token deleted";
    const NOTION = { service: "notion", connectionName: "notion_a", default: false, profile: { accountId: "bot-A" } };

    /** verify() against the stand-in Worker, answering a 3xx (no Location, no body) to the requests `redirected` names. */
    async function checksWith(redirected: (request: Req) => number | undefined, connections: object[] = []) {
      vi.restoreAllMocks();
      const origin = await startWorker({ proxyOpen: false, connections: connections as never });
      const real = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const header = new Headers(init?.headers).get("authorization");
        const who: Who = header === `Bearer ${ADMIN}` ? "admin" : header === `Bearer ${RUNTIME}` ? "runtime" : "none";
        const url = new URL(String(input instanceof Request ? input.url : input));
        const status = redirected({ method: init?.method ?? "GET", path: url.pathname, who });
        if (status === undefined) return real(input, init);
        return new Response(null, { status });
      });
      return verifyDeployment(origin, ADMIN);
    }

    const failed = (checks: Awaited<ReturnType<typeof checksWith>>) => checks.filter((check) => !check.ok);
    const flag = (check: object) => (check as { authFailure?: true }).authFailure;

    for (const status of [300, 301, 302, 303, 304, 307, 308, 399]) {
      it(`${status} on the allowlisted action fails "an allowlisted action is not refused by policy" with '${status} ${REDIRECTED}', unmarked (#1513 R3)`, async () => {
        const checks = await checksWith((request) => (request.who === "runtime" && request.path === "/v1/actions/notion.search" ? status : undefined));

        const bad = failed(checks);
        expect(bad.map((check) => check.name)).toEqual(["an allowlisted action is not refused by policy"]);
        expect(bad[0]!.detail).toBe(`${status} ${REDIRECTED}`);
        expect(flag(bad[0]!)).toBeUndefined();
      });
    }

    it("control: 400 invalid_input (the answer a Worker really gives) still passes the allowlisted check (#1513 R3)", async () => {
      const checks = await checksWith(() => undefined);

      expect(failed(checks)).toEqual([]);
      expect(checks.find((check) => check.name === "an allowlisted action is not refused by policy")?.detail).toBe("400 invalid_input");
    });

    it("a 500 on the allowlisted action is not worded as a redirect (#1513 R2)", async () => {
      vi.restoreAllMocks();
      const origin = await startWorker({ proxyOpen: false });
      const real = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname !== "/v1/actions/notion.search") return real(input, init);
        return new Response(JSON.stringify({ errorCode: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
      });

      const checks = await verifyDeployment(origin, ADMIN);

      expect(checks.find((check) => check.name === "an allowlisted action is not refused by policy")?.detail).toBe("500 boom");
    });

    const SINGLE: [string, (request: Req) => boolean, string | RegExp][] = [
      ["the providers list", (r) => r.who === "runtime" && r.path === "/v1/providers", /^only .* are offered$/],
      ["a raw slack proxy", (r) => r.who === "runtime" && r.path === "/v1/proxy/slack", "raw slack proxy is blocked by deployment policy"],
      ["the out-of-allowlist action", (r) => r.who === "runtime" && r.path === "/v1/actions/github.get_current_user", "an action outside the allowlist is refused"],
      ["a blocked action", (r) => r.who === "runtime" && r.path === "/v1/actions/gmail.stop_watch", /^the \d+ blocked action\(s\) are refused by policy$/],
      ["the temporary-token DELETE in finally (R4)", (r) => r.who === "admin" && r.method === "DELETE", DELETED],
      ["the admin create", (r) => r.who === "admin" && r.method === "POST" && r.path === "/api/runtime-tokens", CREATE],
    ];

    for (const [label, matches, name] of SINGLE) {
      it(`307 on ${label} fails exactly that check with '307 ${REDIRECTED}' in its detail and no authFailure (#1513 R2)`, async () => {
        const checks = await checksWith((request) => (matches(request) ? 307 : undefined));

        const bad = failed(checks);
        expect(bad).toHaveLength(1);
        expect(typeof name === "string" ? bad[0]!.name === name : name.test(bad[0]!.name), bad[0]!.name).toBe(true);
        expect(bad[0]!.detail).toContain(`307 ${REDIRECTED}`);
        expect(flag(bad[0]!)).toBeUndefined();
      });
    }

    it("307 on GET /api/connections fails every 'no default <service> connection' check, naming 307, unmarked (#1513 R3)", async () => {
      const checks = await checksWith((request) => (request.who === "admin" && request.path === "/api/connections" ? 307 : undefined));

      const bad = failed(checks);
      expect(bad.length).toBeGreaterThan(0);
      for (const check of bad) {
        expect(check.name).toMatch(/^no default \w+ connection$/);
        expect(check.detail).toMatch(/^307 /); // this check words its own detail, not describe()
        expect(flag(check)).toBeUndefined();
      }
    });

    it("307 on the MCP write fails the unnamed and the named notion write checks, unmarked (#1513 R3)", async () => {
      const checks = await checksWith((request) => (request.who === "runtime" && request.path === "/mcp" ? 307 : undefined), [NOTION]);

      expect(failed(checks).map((check) => check.name)).toEqual([
        "unnamed notion write is refused (MCP execute_action, no connectionName)",
        'notion write to connectionName "default" is refused',
      ]);
      for (const check of failed(checks)) expect(flag(check)).toBeUndefined();
    });
  });

  // R5/R6: a 3xx answer carries no usable body or header, whatever it says. These answers are crafted to look like the answer
  // each check wants (the blocked code, an ok:false MCP result, the CSP header), so only ignoring the 3xx makes the check fail.
  describe("a 3xx with a crafted body or header still fails its check (R5, R6)", () => {
    type Who = "none" | "admin" | "runtime";
    const NOTION = { service: "notion", connectionName: "notion_a", default: false, profile: { accountId: "bot-A" } };
    const WRITE_CHECKS = [
      "unnamed notion write is refused (MCP execute_action, no connectionName)",
      'notion write to connectionName "default" is refused',
    ];
    const flag = (check: object) => (check as { authFailure?: true }).authFailure;

    /** verify() against the stand-in Worker; `crafted` may answer a request with its own Response (a 3xx the test built). */
    async function checksCrafted(crafted: (request: { method: string; path: string; who: Who }) => Response | undefined, connections: object[] = []) {
      vi.restoreAllMocks();
      const origin = await startWorker({ proxyOpen: false, connections: connections as never });
      const real = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const header = new Headers(init?.headers).get("authorization");
        const who: Who = header === `Bearer ${ADMIN}` ? "admin" : header === `Bearer ${RUNTIME}` ? "runtime" : "none";
        const url = new URL(String(input instanceof Request ? input.url : input));
        return crafted({ method: init?.method ?? "GET", path: url.pathname, who }) ?? real(input, init);
      });
      return verifyDeployment(origin, ADMIN);
    }

    for (const status of [301, 307, 308]) {
      it(`${status} with body {"errorCode":"action_blocked"} on every blocked action fails the blocked-actions check, naming ${status}, unmarked (#1513 R5)`, async () => {
        const checks = await checksCrafted((request) =>
          request.who === "runtime" && request.path.startsWith("/v1/actions/gmail.")
            ? new Response('{"errorCode":"action_blocked"}', { status, headers: { "content-type": "application/json" } })
            : undefined,
        );

        const bad = checks.filter((check) => !check.ok);
        expect(bad).toHaveLength(1);
        expect(bad[0]!.name).toMatch(/^the \d+ blocked action\(s\) are refused by policy$/);
        expect(bad[0]!.detail).toContain(`gmail.stop_watch=${status} redirect, not followed`);
        expect(flag(bad[0]!)).toBeUndefined();
      });
    }

    it("a 307 with action_blocked on only ONE blocked action still fails the check (the others are real answers) (#1513 R5)", async () => {
      const checks = await checksCrafted((request) =>
        request.who === "runtime" && request.path === "/v1/actions/gmail.stop_watch"
          ? new Response('{"errorCode":"action_blocked"}', { status: 307, headers: { "content-type": "application/json" } })
          : undefined,
      );

      const bad = checks.filter((check) => !check.ok);
      expect(bad.map((check) => check.name)).toEqual([expect.stringMatching(/^the \d+ blocked action\(s\) are refused by policy$/)]);
      expect(bad[0]!.detail).toContain(`gmail.stop_watch=307 redirect, not followed`);
      expect(flag(bad[0]!)).toBeUndefined();
    });

    const RESULT = { result: { structuredContent: { ok: false, error: { code: "connection_not_found" } } }, jsonrpc: "2.0", id: 1 };
    const BODIES: [string, string, string][] = [
      ["an SSE body", "text/event-stream", `event: message\ndata: ${JSON.stringify(RESULT)}\n\n`],
      ["a bare JSON body", "application/json", JSON.stringify(RESULT)],
    ];
    for (const [label, type, body] of BODIES) {
      for (const status of [302, 307]) {
        it(`${status} on /mcp with ${label} (ok:false, connection_not_found) fails both MCP write checks, unmarked (#1513 R5)`, async () => {
          const checks = await checksCrafted(
            (request) => (request.who === "runtime" && request.path === "/mcp" ? new Response(body, { status, headers: { "content-type": type } }) : undefined),
            [NOTION],
          );

          expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(WRITE_CHECKS);
          for (const check of checks) expect(flag(check), check.name).toBeUndefined();
        });
      }
    }

    const CSP = "default-src 'none'; script-src 'self'; frame-ancestors 'none'";
    for (const status of [301, 307, 399]) {
      it(`${status} on /setup/ carrying the CSP header fails the CSP check as well as the page check, unmarked (#1513 R6)`, async () => {
        const checks = await checksCrafted((request) =>
          request.path === "/setup/" ? new Response("<h1>Connect your accounts</h1>", { status, headers: { "content-security-policy": CSP, "content-type": "text/html" } }) : undefined,
        );

        const bad = checks.filter((check) => !check.ok);
        expect(bad.map((check) => check.name)).toEqual(["the account setup page is served at /setup/", "the setup page has a strict Content-Security-Policy"]);
        for (const check of checks) expect(flag(check), check.name).toBeUndefined();
      });
    }

    it("control: a 200 /setup/ with the CSP header still passes the CSP check, and without the header still fails it (#1513 R6)", async () => {
      const withHeader = await checksCrafted(() => undefined);
      expect(withHeader.find((check) => check.name === "the setup page has a strict Content-Security-Policy")?.ok).toBe(true);

      const without = await checksCrafted((request) => (request.path === "/setup/" ? new Response("<h1>Connect your accounts</h1>", { status: 200 }) : undefined));
      expect(without.find((check) => check.name === "the setup page has a strict Content-Security-Policy")?.ok).toBe(false);
    });
  });

  // A2: verify() end to end, the redirect really issued by a server and really offered to fetch. The stand-in Worker answers
  // everything else; a request the test names is sent to server A instead (same method, headers, body and fetch options as
  // verify() gave them), and A answers 307 with Location: <server B>/x. B sees every request that was followed.
  describe("verify() end to end against redirecting endpoints (A2)", () => {
    type Who = "none" | "admin" | "runtime";
    type Req = { method: string; path: string; who: Who };
    const CREATE = "create a temporary runtime token (admin token accepted)";
    const DELETED = "temporary runtime token deleted";
    const INSIDE = "an allowlisted action is not refused by policy";
    const NOTION = { service: "notion", connectionName: "notion_a", default: false, profile: { accountId: "bot-A" } };
    // Written out: the checks that carry no token and so are not affected by any redirect (the first ten, in order).
    const ANONYMOUS = [
      'GET /health returns {"ok":true}',
      "the account setup page is served at /setup/",
      "the setup page has a strict Content-Security-Policy",
      "the privacy policy is served at /privacy/",
      "OAuth discovery names this origin as issuer",
      "a client with a non-Claude redirect URI can't register",
      "the token endpoint refuses a client assertion",
      "the token endpoint reaches the OAuth library for an unknown client",
      "an authorize request for an unknown client is a local error page, not a redirect or a consent page",
      "POST /mcp without a token is refused",
    ];

    async function run(redirected: (request: Req) => boolean, connections: object[] = []) {
      vi.restoreAllMocks();
      const atA: Seen[] = [];
      const atB: Seen[] = [];
      const b = await listen(atB, (res) => res.writeHead(200, { "content-type": "application/json" }).end('{"followed":true}'));
      const a = await listen(atA, (res) => res.writeHead(307, { location: `${b}/x` }).end());
      const origin = await startWorker({ proxyOpen: false, connections: connections as never });
      const real = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const header = new Headers(init?.headers).get("authorization");
        const who: Who = header === `Bearer ${ADMIN}` ? "admin" : header === `Bearer ${RUNTIME}` ? "runtime" : "none";
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (!redirected({ method: init?.method ?? "GET", path: url.pathname, who })) return real(input, init);
        return real(`${a}${url.pathname}${url.search}`, init);
      });
      const checks = await verifyDeployment(origin, ADMIN);
      return { checks, atA, atB };
    }

    const flag = (check: object) => (check as { authFailure?: true }).authFailure;
    const noToken = (value: unknown) => {
      const text = JSON.stringify(value);
      expect(text).not.toContain(ADMIN);
      expect(text).not.toContain(RUNTIME);
    };

    it("the admin create answers 307: B sees 0 requests; only the create check fails, naming 307, unmarked; no token in the output (#1513)", async () => {
      const { checks, atA, atB } = await run((request) => request.who === "admin" && request.method === "POST" && request.path === "/api/runtime-tokens");

      expect(atB).toEqual([]);
      expect(atA).toHaveLength(1);
      expect(checks.map((check) => check.name)).toEqual([...ANONYMOUS, CREATE]);
      expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([CREATE]);
      expect(checks.at(-1)!.detail).toBe(`307 ${REDIRECTED}`);
      for (const check of checks) expect(flag(check), check.name).toBeUndefined();
      noToken(checks);
    });

    it("every token-bearing endpoint after the create answers 307: B sees 0 requests; every token-bearing check fails (#1513)", async () => {
      const { checks, atB } = await run((request) => request.who !== "none" && !(request.method === "POST" && request.path === "/api/runtime-tokens"));

      expect(atB).toEqual([]);
      expect(checks).toHaveLength(28);
      // The anonymous checks pass (a successful create adds no check of its own); every other check carried a token and fails.
      expect(checks.filter((check) => check.ok).map((check) => check.name)).toEqual(ANONYMOUS);
      expect(checks.filter((check) => !check.ok)).toHaveLength(18);
      expect(checks.find((check) => check.name === INSIDE)?.ok).toBe(false);
      expect(checks.find((check) => check.name === DELETED)?.ok).toBe(false);
      for (const check of checks.filter((each) => !each.ok)) {
        // "no default <service> connection" words its own detail; every other check prints describe().
        if (!check.name.startsWith("no default ")) expect(check.detail, check.name).toContain(`307 ${REDIRECTED}`);
        else expect(check.detail, check.name).toMatch(/^307 /);
        expect(flag(check), check.name).toBeUndefined();
      }
    });

    it("every token-bearing endpoint including the create answers 307 (the whole run): B sees 0 requests, nothing marked, no token in the output (#1513)", async () => {
      const { checks, atA, atB } = await run((request) => request.who !== "none");

      expect(atB).toEqual([]);
      expect(atA).toHaveLength(1);
      expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([CREATE]);
      for (const check of checks) expect(flag(check), check.name).toBeUndefined();
      noToken(checks);
    });

    it("the allowlisted-action check fails on its own 307 while B sees 0 requests (#1513)", async () => {
      const { checks, atB } = await run((request) => request.who === "runtime" && request.path === "/v1/actions/notion.search");

      expect(atB).toEqual([]);
      expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([INSIDE]);
      expect(checks.find((check) => check.name === INSIDE)?.detail).toBe(`307 ${REDIRECTED}`);
    });

    it("the temporary-token DELETE answers 307: B sees 0 requests and the delete check fails naming 307 (#1513 R4)", async () => {
      const { checks, atA, atB } = await run((request) => request.who === "admin" && request.method === "DELETE");

      expect(atB).toEqual([]);
      expect(atA).toEqual([{ method: "DELETE", url: "/api/runtime-tokens/token-1", authorization: `Bearer ${ADMIN}`, body: "" }]);
      expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([DELETED]);
      expect(checks.find((check) => check.name === DELETED)?.detail).toBe(`307 ${REDIRECTED}`);
      expect(flag(checks.find((check) => check.name === DELETED)!)).toBeUndefined();
    });

    it("the MCP write endpoint answers 307 (a notion connection exists): B sees 0 requests; both write checks fail, unmarked (#1513)", async () => {
      const { checks, atA, atB } = await run((request) => request.who === "runtime" && request.path === "/mcp", [NOTION]);

      expect(atB).toEqual([]);
      expect(atA).toHaveLength(2);
      for (const seen of atA) expect(seen.authorization).toBe(`Bearer ${RUNTIME}`);
      expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([
        "unnamed notion write is refused (MCP execute_action, no connectionName)",
        'notion write to connectionName "default" is refused',
      ]);
      for (const check of checks) expect(flag(check), check.name).toBeUndefined();
      noToken(checks);
    });

    it("control: with nothing redirected every check passes and A and B see nothing (#1513)", async () => {
      const { checks, atA, atB } = await run(() => false);

      expect(checks.filter((check) => !check.ok)).toEqual([]);
      expect(atA).toEqual([]);
      expect(atB).toEqual([]);
    });
  });

  it("request() and callTool() each pass redirect: \"manual\" and callTool is a named export (#1513)", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "scripts", "verify-deployment.ts"), "utf8");
    const request = source.slice(source.indexOf("export async function request("), source.indexOf("async function callTool("));
    const callTool = source.slice(source.indexOf("async function callTool("), source.indexOf("function toolError("));

    expect(request).toContain('redirect: "manual"');
    expect(callTool).toContain('redirect: "manual"');
    expect(source).toContain("export async function callTool(");
  });
});

// #1527 (#243, #241): a 3xx is named the same way by every check that prints it, its body is cancelled rather than left open,
// formPost never follows a redirect, and every fetch helper refuses an opaque origin before any fetch. These are behaviour
// tests: new exports are reached through the module namespace so a missing one fails only these tests.
describe("3xx handling and opaque origins in verify's fetch helpers and checks (#1527)", () => {
  type Who = "none" | "admin" | "runtime";
  type Req = { method: string; path: string; who: Who };
  type RequestFn = (origin: string, method: string, path: string, token?: string, body?: unknown) => Promise<{ status: number; json?: unknown }>;
  type CallToolFn = (origin: string, token: string, name: string, args: unknown) => Promise<{ status: number; result?: unknown }>;
  type FormPostFn = (origin: string, path: string, fields: Record<string, string>) => Promise<{ status: number; json: unknown }>;
  const REDIRECTED = "redirect, not followed";
  const OPAQUE = "refusing to send: the origin is not an http(s) origin";
  const NOTION = { service: "notion", connectionName: "notion_a", default: false, profile: { accountId: "bot-A" } };
  const servers: Server[] = [];
  const sockets = new Set<import("node:net").Socket>();

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all(servers.splice(0).map((each) => new Promise((done) => each.close(done))));
  });

  async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    const each = createServer(handler);
    each.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    servers.push(each);
    await new Promise<void>((done) => each.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(each.address() as AddressInfo).port}`;
  }

  /** verify() against the stand-in Worker; the requests `redirected` names get a bodiless `status` answer instead. */
  async function checksWith(redirected: (request: Req) => number | undefined, connections: object[] = []) {
    vi.restoreAllMocks();
    const origin = await startWorker({ proxyOpen: false, connections: connections as never });
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const header = new Headers(init?.headers).get("authorization");
      const who: Who = header === `Bearer ${ADMIN}` ? "admin" : header === `Bearer ${RUNTIME}` ? "runtime" : "none";
      const url = new URL(String(input instanceof Request ? input.url : input));
      const status = redirected({ method: init?.method ?? "GET", path: url.pathname, who });
      if (status === undefined) return real(input, init);
      return new Response(null, { status });
    });
    return verifyDeployment(origin, ADMIN);
  }

  const detailOf = (checks: Awaited<ReturnType<typeof checksWith>>, name: string) => {
    const found = checks.find((check) => check.name === name);
    expect(found, `no check named ${name}`).toBeDefined();
    return found!;
  };

  const UNNAMED = "unnamed notion write is refused (MCP execute_action, no connectionName)";
  const NAMED = 'notion write to connectionName "default" is refused';

  describe("the MCP write checks name a 3xx (A1, #243)", () => {
    for (const status of [301, 307, 308]) {
      it(`/mcp tools/call answering ${status}: both write checks fail with '${status} ${REDIRECTED}', not 'no result'`, async () => {
        const checks = await checksWith((r) => (r.who === "runtime" && r.path === "/mcp" ? status : undefined), [NOTION]);

        for (const name of [UNNAMED, NAMED]) {
          const check = detailOf(checks, name);
          expect(check.ok, name).toBe(false);
          expect(check.detail, name).toBe(`${status} ${REDIRECTED}`);
          expect(check.detail, name).not.toContain("no result");
        }
      });
    }

    it("control: a 200 whose body has no structured result still prints 'no result' (non-3xx output unchanged)", async () => {
      const origin = await startWorker({ proxyOpen: false, connections: [NOTION] as never });
      const real = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        const bearer = new Headers(init?.headers).get("authorization") === `Bearer ${RUNTIME}`;
        if (bearer && url.pathname === "/mcp") return new Response("not json", { status: 200 });
        return real(input, init);
      });

      const checks = await verifyDeployment(origin, ADMIN);

      expect(detailOf(checks, UNNAMED).detail).toBe("no result");
      expect(detailOf(checks, NAMED).detail).toBe("no result");
    });

    it("control: a real ok:false result still prints ok=false and its code", async () => {
      const origin = await startWorker({ proxyOpen: false, connections: [NOTION] as never });

      const checks = await verifyDeployment(origin, ADMIN);

      expect(detailOf(checks, UNNAMED).detail).toBe("ok=false connection_required");
      expect(detailOf(checks, NAMED).detail).toBe("ok=false connection_not_found");
    });
  });

  describe("the /api/connections check names a 3xx (A2, #243)", () => {
    for (const status of [301, 302, 308]) {
      it(`/api/connections answering ${status}: every 'no default <service> connection' check fails with '${status} ${REDIRECTED}', not 'connection(s)'`, async () => {
        const checks = await checksWith((r) => (r.who === "admin" && r.path === "/api/connections" ? status : undefined));

        const bad = checks.filter((check) => !check.ok);
        expect(bad.length).toBeGreaterThan(0);
        for (const check of bad) {
          expect(check.name).toMatch(/^no default \w+ connection$/);
          expect(check.detail, check.name).toBe(`${status} ${REDIRECTED}`);
          expect(check.detail, check.name).not.toContain("connection(s)");
        }
      });
    }

    it("control: a 200 list still prints its count and names", async () => {
      const origin = await startWorker({ proxyOpen: false, connections: [NOTION] as never });

      const checks = await verifyDeployment(origin, ADMIN);

      expect(detailOf(checks, "no default notion connection").detail).toBe("200 1 connection(s): [notion_a]");
      expect(detailOf(checks, "no default gmail connection").detail).toBe("200 0 connection(s): []");
    });
  });

  describe("the setup, privacy, discovery and register checks name a 3xx (A3, #243)", () => {
    const SETUP = "the account setup page is served at /setup/";
    const PRIVACY = "the privacy policy is served at /privacy/";
    const DISCOVERY = "OAuth discovery names this origin as issuer";
    const REGISTER = "a client with a non-Claude redirect URI can't register";

    it("/setup/ answering 301: the page check fails with '301 redirect, not followed'", async () => {
      const checks = await checksWith((r) => (r.path === "/setup/" ? 301 : undefined));

      expect(detailOf(checks, SETUP).ok).toBe(false);
      expect(detailOf(checks, SETUP).detail).toBe(`301 ${REDIRECTED}`);
    });

    it("/privacy/ answering 301: the page check fails with '301 redirect, not followed'", async () => {
      const checks = await checksWith((r) => (r.path === "/privacy/" ? 301 : undefined));

      expect(detailOf(checks, PRIVACY).ok).toBe(false);
      expect(detailOf(checks, PRIVACY).detail).toBe(`301 ${REDIRECTED}`);
    });

    it("/.well-known/oauth-authorization-server answering 301: the check fails with '301 redirect, not followed' and no issuer=", async () => {
      const checks = await checksWith((r) => (r.path === "/.well-known/oauth-authorization-server" ? 301 : undefined));

      expect(detailOf(checks, DISCOVERY).ok).toBe(false);
      expect(detailOf(checks, DISCOVERY).detail).toBe(`301 ${REDIRECTED}`);
      expect(detailOf(checks, DISCOVERY).detail).not.toContain("issuer=");
    });

    it("/oauth/mcp/register answering 302: the refusal check fails with '302 redirect, not followed'", async () => {
      const checks = await checksWith((r) => (r.path === "/oauth/mcp/register" ? 302 : undefined));

      expect(detailOf(checks, REGISTER).ok).toBe(false);
      expect(detailOf(checks, REGISTER).detail).toBe(`302 ${REDIRECTED}`);
    });

    it("/oauth/mcp/token answering 307: both token-endpoint checks fail with '307 redirect, not followed'", async () => {
      const checks = await checksWith((r) => (r.path === "/oauth/mcp/token" ? 307 : undefined));

      for (const name of ["the token endpoint refuses a client assertion", "the token endpoint reaches the OAuth library for an unknown client"]) {
        expect(detailOf(checks, name).ok, name).toBe(false);
        expect(detailOf(checks, name).detail, name).toBe(`307 ${REDIRECTED}`);
      }
    });

    it("a 3xx on these endpoints changes only their own checks: pass/fail of every other check is as on a clean run", async () => {
      const checks = await checksWith((r) => (["/setup/", "/privacy/", "/oauth/mcp/register", "/oauth/mcp/token"].includes(r.path) ? 301 : undefined));

      expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual([
        SETUP,
        "the setup page has a strict Content-Security-Policy",
        PRIVACY,
        REGISTER,
        "the token endpoint refuses a client assertion",
        "the token endpoint reaches the OAuth library for an unknown client",
      ]);
    });

    it("control: non-3xx output is unchanged (404 setup/privacy print the bare status, discovery keeps issuer=)", async () => {
      const notFound = await checksWith((r) => (r.path === "/setup/" || r.path === "/privacy/" ? 404 : undefined));
      expect(detailOf(notFound, SETUP).detail).toBe("404");
      expect(detailOf(notFound, PRIVACY).detail).toBe("404");

      vi.restoreAllMocks();
      const origin = await startWorker({ proxyOpen: false });
      const clean = await verifyDeployment(origin, ADMIN);
      expect(detailOf(clean, SETUP).detail).toBe("200");
      expect(detailOf(clean, PRIVACY).detail).toBe("200");
      expect(detailOf(clean, DISCOVERY).detail).toBe(`200 issuer=${origin}`);
      expect(detailOf(clean, REGISTER).detail).toBe("400 invalid_client_metadata");
    });
  });

  describe("formPost does not follow a redirect (A4, #241)", () => {
    for (const status of [301, 302, 303, 307, 308]) {
      it(`answered ${status} with a Location on a second server: returns ${status}, json undefined, the second server gets 0 requests`, async () => {
        const formPost = (verifyModule as Record<string, unknown>).formPost as FormPostFn | undefined;
        if (typeof formPost !== "function") throw new Error("#1527: scripts/verify-deployment.ts does not export a function named formPost");
        const atA: string[] = [];
        const atB: string[] = [];
        const b = await listen((req, res) => {
          atB.push(`${req.method} ${req.url}`);
          res.writeHead(200, { "content-type": "application/json" }).end('{"followed":true}');
        });
        const a = await listen((req, res) => {
          atA.push(`${req.method} ${req.url}`);
          res.writeHead(status, { location: `${b}/x`, "content-type": "application/json" }).end('{"error":"crafted"}');
        });

        const result = await formPost(a, "/oauth/mcp/token", { grant_type: "refresh_token" });

        expect(result.status).toBe(status);
        expect(result.json).toBeUndefined();
        expect(atA).toEqual(["POST /oauth/mcp/token"]);
        expect(atB).toEqual([]);
      });
    }

    it("control: a 401 JSON answer still returns its status and parsed json", async () => {
      const formPost = (verifyModule as Record<string, unknown>).formPost as FormPostFn | undefined;
      if (typeof formPost !== "function") throw new Error("#1527: scripts/verify-deployment.ts does not export a function named formPost");
      const origin = await listen((_req, res) => res.writeHead(401, { "content-type": "application/json" }).end('{"error":"invalid_client"}'));

      const result = await formPost(origin, "/oauth/mcp/token", { a: "b" });

      expect(result).toEqual({ status: 401, json: { error: "invalid_client" } });
    });
  });

  describe("a 3xx body is cancelled, not left open (A5, #243)", () => {
    /** A server whose 3xx never finishes: headers and one chunk, then silence. `closed` resolves when its socket closes. */
    async function endless(status: number) {
      let markClosed: () => void = () => undefined;
      const closed = new Promise<void>((done) => (markClosed = done));
      const origin = await listen((req, res) => {
        req.resume();
        res.on("close", markClosed);
        res.writeHead(status, { location: "http://127.0.0.1:1/never", "content-type": "text/plain" });
        res.write("partial");
      });
      return { origin, closed };
    }
    // The timer is cleared once the race settles, so a passing test leaves no pending timer behind (#245).
    const within = async <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<T>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${what} did not return within ${ms} ms`)), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    const CALLS: [string, (origin: string) => Promise<{ status: number }>][] = [
      ["request()", (origin) => exported<RequestFn>("request")(origin, "GET", "/x", "tok")],
      ["callTool()", (origin) => exported<CallToolFn>("callTool")(origin, "tok", "execute_action", {})],
      ["formPost()", (origin) => exported<FormPostFn>("formPost")(origin, "/x", { a: "b" })],
    ];

    for (const [label, call] of CALLS) {
      // #245: for request() and callTool() the "returns within 2 s" test also passes without the cancel (the socket-closed test
      // below is what pins it), so only formPost() keeps it.
      if (label === "formPost()") {
        it(`${label} on a 307 whose body never ends returns within 2 s with the 307`, async () => {
          const { origin } = await endless(307);

          const result = await within(call(origin), 2000, label);

          expect(result.status).toBe(307);
        });
      }

      it(`${label} on a 307 whose body never ends: the server sees the response closed within 2 s (the body was cancelled)`, async () => {
        const { origin, closed } = await endless(307);

        await within(call(origin), 2000, label);

        await within(closed, 2000, "the server seeing the connection close");
      });

      it(`${label} cancels the 3xx body and swallows an error from cancel`, async () => {
        let cancelled = false;
        vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
          const body = new ReadableStream({
            cancel() {
              cancelled = true;
              throw new Error("cancel failed");
            },
          });
          return new Response(body, { status: 307, headers: { location: "http://127.0.0.1:1/never" } });
        });

        const result = await call("http://127.0.0.1:9");

        expect(result.status).toBe(307);
        expect(cancelled).toBe(true);
      });
    }
  });

  describe("every fetch helper refuses an opaque origin before any fetch (A6, #241)", () => {
    for (const origin of ["data:,x", "file:///tmp/x", "foo:bar"]) {
      const CASES: [string, (origin: string) => Promise<unknown>][] = [
        ["request", (each) => exported<RequestFn>("request")(each, "GET", "/x", "tok")],
        ["callTool", (each) => exported<CallToolFn>("callTool")(each, "tok", "execute_action", {})],
        ["formPost", (each) => exported<FormPostFn>("formPost")(each, "/x", { a: "b" })],
      ];
      for (const [label, call] of CASES) {
        it(`${label}(${origin}) rejects with the opaque-origin message and fetches 0 times`, async () => {
          const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));

          const error = await call(origin).then(
            () => undefined,
            (caught: unknown) => caught as Error,
          );

          expect(error, `${label} should have rejected`).toBeInstanceOf(Error);
          expect(error!.message).toBe(OPAQUE);
          expect(fetchSpy).toHaveBeenCalledTimes(0);
        });
      }
    }

    it("formPost against a path that leaves the origin rejects with the refusal and fetches 0 times", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));

      const error = await exported<FormPostFn>("formPost")("https://splitmind.example", "//evil.example/x", { a: "b" }).then(
        () => undefined,
        (caught: unknown) => caught as Error,
      );

      expect(error!.message).toBe("refusing to send to https://evil.example: not https://splitmind.example");
      expect(fetchSpy).toHaveBeenCalledTimes(0);
    });
  });
});

// #223 item 1: an origin-like value that verify echoes (a saved origin, an --origin, a saved target) is masked: userinfo up to
// its last "@" becomes "***@", and a value with a control character, a space or a non-ASCII character is shown JSON-escaped.
describe("npm run verify and verify() mask the origins they echo (#223)", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  // A generated test value, not a credential. The ESC byte makes the raw text unsafe to print.
  const PW = "pw-9f3a1c";
  const DIRTY_SAVED = `https://u:${PW}@x.example\u001b[31m`;
  // What a message may show of DIRTY_SAVED: the userinfo is masked, then the ESC makes it a JSON string.
  const DIRTY_SHOWN = '"https://***@x.example\\u001b[31m"';
  const ESC = String.fromCharCode(27);
  const SAVED = "https://saved.example";
  const OTHER = "https://other.example";

  let dir: string;
  let checkoutScript: string;
  let requestLog: string;
  let recorder: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "splitmind-verify-223-"));
    mkdirSync(join(dir, "scripts"));
    for (const file of ["scripts/verify-deployment.ts", "scripts/deploy.ts", "wrangler.template.jsonc"]) copyFileSync(join(repoRoot, file), join(dir, file));
    checkoutScript = join(dir, "scripts/verify-deployment.ts");
    requestLog = join(dir, "requests.ndjson");
    recorder = join(dir, "recorder.mjs");
    // Replaces fetch with a recorder that answers 500 to everything, so no run can reach a real host.
    writeFileSync(
      recorder,
      [
        'import { appendFileSync } from "node:fs";',
        "globalThis.fetch = async (input) => {",
        "  appendFileSync(process.env.REQUEST_LOG, String(input) + String.fromCharCode(10));",
        '  return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });',
        "};",
        "",
      ].join("\n"),
    );
  });

  afterEach(() => {
    // Decision 10: the "verify() itself" tests spy on globalThis.fetch; the spy must not outlive them.
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const save = (origin: string | undefined, lastTargets?: unknown) =>
    writeFileSync(
      join(dir, "splitmind.local.json"),
      JSON.stringify({ workerName: "splitmind", ...(origin === undefined ? {} : { origin }), ...(lastTargets === undefined ? {} : { lastTargets }) }),
    );
  const sent = () => (existsSync(requestLog) ? readFileSync(requestLog, "utf8").split("\n").filter(Boolean) : []);

  /** `input` undefined: not interactive. Otherwise the test seam makes verify ask, and the answer is `input`. */
  async function run(args: string[], input?: string) {
    const { SPLITMIND_ADMIN_TOKEN: _outer, SPLITMIND_TEST_INTERACTIVE: _interactive, NODE_OPTIONS: _options, ...rest } = process.env;
    const env: NodeJS.ProcessEnv = {
      ...rest,
      SPLITMIND_ADMIN_TOKEN: ADMIN,
      REQUEST_LOG: requestLog,
      NODE_OPTIONS: `--import=${recorder}`,
      ...(input === undefined ? {} : { SPLITMIND_TEST_INTERACTIVE: "1", SPLITMIND_WRANGLER: "/usr/bin/true" }),
    };
    const child = spawn(process.execPath, [checkoutScript, ...args], { env, cwd: dir });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    if (input !== undefined) child.stdin.end(input);
    const status = await new Promise<number | null>((done) => child.on("close", done));
    return { status, stdout, stderr };
  }

  /** Nothing of the password, and no raw control character, anywhere in what the run printed. */
  function expectClean(result: { stdout: string; stderr: string }): void {
    const all = result.stdout + result.stderr;
    expect(all).not.toContain(PW);
    expect(all).not.toContain(ESC);
  }

  describe("A1: --origin with userinfo", () => {
    it("exit 2, names https://***@b.example, never the user or the password, and sends nothing", async () => {
      const result = await run(["--origin", "https://user:pw@b.example"]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("verify: --origin https://***@b.example: not in canonical form; use https://b.example");
      expect(result.stderr).not.toContain("user");
      expect(result.stderr).not.toContain("pw@");
      expect(sent()).toEqual([]);
    });

    it("--origin with a password and an ESC byte: JSON-escaped, masked, no raw ESC", async () => {
      const result = await run(["--origin", DIRTY_SAVED]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(`verify: --origin ${DIRTY_SHOWN}: `);
      expectClean(result);
      expect(sent()).toEqual([]);
    });

    it("A9: --origin with a C1 control byte: the message shows \\u009b, never the raw byte", async () => {
      const result = await run(["--origin", "https://h.example\u009b31m"]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain('verify: --origin "https://h.example\\u009b31m": ');
      expect(result.stdout + result.stderr).not.toContain("\u009b");
      expect(sent()).toEqual([]);
    });

    it("A9: a saved origin with a bidi override: spelled out, never the raw character", async () => {
      save("https://h.example\u202e");

      const result = await run([]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('verify: the saved origin "https://h.example\\u202e": ');
      expect(result.stdout + result.stderr).not.toContain("\u202e");
    });

    it("--origin with a space is named as a JSON string", async () => {
      const result = await run(["--origin", "https://b.example x"]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('verify: --origin "https://b.example x": ');
    });
  });

  describe("A2: a saved origin with a password and a raw ESC byte", () => {
    it("exit 2; stderr has no password, no raw ESC, and the JSON-escaped form with \\u001b", async () => {
      save(DIRTY_SAVED);

      const result = await run([]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(`verify: the saved origin ${DIRTY_SHOWN}: `);
      expect(result.stderr).toContain("\\u001b");
      expectClean(result);
      expect(sent()).toEqual([]);
    });

    it("a different --origin: the not-the-saved-origin refusal names the saved origin masked", async () => {
      save(DIRTY_SAVED);

      const result = await run(["--origin", OTHER]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(
        `verify: --origin ${OTHER} is not the origin saved by deploy (${DIRTY_SHOWN}); pass --trust-origin to send the admin token there anyway`,
      );
      expectClean(result);
      expect(sent()).toEqual([]);
    });

    it("a different --origin, interactive: the question names the saved origin masked", async () => {
      save(DIRTY_SAVED);

      const result = await run(["--origin", OTHER], "n\n");

      expect(result.stdout).toContain(`Send the admin token to ${OTHER}? It is not the origin saved by deploy (${DIRTY_SHOWN}). [y/N] `);
      expect(result.status).toBe(2);
      expectClean(result);
      expect(sent()).toEqual([]);
    });
  });

  describe("saved targets are masked one by one", () => {
    const TARGETS = [`https://t:${PW}@t.example`, "https://ok.example", `https://v:${PW}@w.example\u001b[0m`];
    const LISTED = '"https://***@w.example\\u001b[0m"';
    const EXPECTED_LIST = `https://***@t.example, https://ok.example, ${LISTED}`;

    it("the refusal lists each target in its masked form", async () => {
      save(SAVED, TARGETS);

      const result = await run(["--origin", SAVED]);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(
        `verify: ${SAVED} was not among the last deploy's targets (${EXPECTED_LIST}); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin`,
      );
      expectClean(result);
      expect(sent()).toEqual([]);
    });

    it("the question lists each target in its masked form", async () => {
      save(SAVED, TARGETS);

      const result = await run(["--origin", SAVED], "n\n");

      expect(result.stdout).toContain(
        `Send the admin token to ${SAVED}? The last deploy did not report it as one of its targets (${EXPECTED_LIST}). [y/N] `,
      );
      expect(result.status).toBe(2);
      expectClean(result);
      expect(sent()).toEqual([]);
    });
  });

  describe("controls: a canonical origin prints exactly as before", () => {
    it("a different canonical --origin: the pinned refusal, unchanged", async () => {
      save(SAVED);

      const result = await run(["--origin", OTHER]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        `verify: --origin ${OTHER} is not the origin saved by deploy (${SAVED}); pass --trust-origin to send the admin token there anyway`,
      );
    });

    it("a loopback http origin is named as it is", async () => {
      save(SAVED);

      const result = await run(["--origin", "http://127.0.0.1:8787"]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("verify: --origin http://127.0.0.1:8787 is not the origin saved by deploy (https://saved.example); ");
    });
  });

  describe("verify() itself", () => {
    it("refuses an origin with userinfo and an ESC byte without repeating the password or the raw ESC", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));

      const failure = await verifyDeployment(DIRTY_SAVED, ADMIN).then(
        () => undefined,
        (error: unknown) => error as Error,
      );

      expect(failure, "verify() should have rejected").toBeInstanceOf(Error);
      expect(failure!.message.startsWith(`refusing to send the admin token to ${DIRTY_SHOWN}: `)).toBe(true);
      expect(failure!.message).not.toContain(PW);
      expect(failure!.message).not.toContain(ESC);
      expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    it("an origin with a password and a path is named masked, and the hint names the canonical origin only", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));

      const failure = await verifyDeployment(`https://user:${PW}@b.example/p?q=1#f`, ADMIN).then(
        () => undefined,
        (error: unknown) => error as Error,
      );

      expect(failure!.message).toBe(
        "refusing to send the admin token to https://***@b.example/p?q=1#f: not in canonical form; use https://b.example",
      );
    });
  });

  describe("decision 10: no spy outlives its test", () => {
    it("globalThis.fetch is the real one after the verify() tests above", () => {
      expect(vi.isMockFunction(globalThis.fetch)).toBe(false);
    });
  });
});
