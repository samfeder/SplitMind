import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapCommand,
  dirtyTreeMessage,
  isInteractive,
  originProblem,
  redact,
  secretProblem,
  staleDependencies,
  staleDependenciesMessage,
  verifyRetryMs,
  workersDevOrigin,
} from "../scripts/deploy.ts";
import * as deployModule from "../scripts/deploy.ts";
import { commitSuperproject, git, initFixtureRepo } from "./git-fixture.ts";
import { httpRegexLiterals, regexLiterals } from "./regex-literals.ts";

// Runs the real scripts/deploy.ts in a throwaway checkout. Cloudflare is replaced by a stand-in `wrangler` that
// keeps a fake account in a JSON file, and the engine by a stand-in whose build steps write a tiny catalog.

const repo = resolve(import.meta.dirname, "..");

const FAKE_WRANGLER = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const file = process.env.FAKE_CF_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
state.calls.push(args.join(" "));
// What the probe file held when this call was made: shows whether the engine was patched before the account was touched.
if (process.env.FAKE_PROBE_FILE) {
  (state.probes = state.probes || []).push(fs.existsSync(process.env.FAKE_PROBE_FILE) ? fs.readFileSync(process.env.FAKE_PROBE_FILE, "utf8").trim() : "missing");
}
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const key = args.slice(0, 3).join(" ");
// FAKE_SIGNAL_ON_CALL=<SIGNAL>:<call prefix>[:<n>] (#215): the nth (default first) call whose arguments start with the
// prefix kills itself with the signal, as a wrangler killed by the OOM killer or Ctrl-C would. A put reads its stdin first,
// so the parent's write completes. A shaped put (FAKE_SHAPED_STDERR_ON_PUT) writes its stderr first, then dies.
const sigParts = (process.env.FAKE_SIGNAL_ON_CALL || "").split(":");
const sigHit =
  sigParts.length >= 2 &&
  state.calls.filter((call) => call.startsWith(sigParts[1])).length === Number(sigParts[2] || 1) &&
  args.join(" ").startsWith(sigParts[1]);
const isPut = args[0] === "secret" && args[1] === "put";
const dieBySignal = () => {
  save();
  process.kill(process.pid, sigParts[0]);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  process.exit(77);
};
if (sigHit && !(isPut && process.env.FAKE_SHAPED_STDERR_ON_PUT === args[2])) {
  if (isPut) fs.readFileSync(0);
  dieBySignal();
}
if (args[0] === "whoami") {
  // FAKE_LOGGED_OUT=1: not authenticated until a login call has succeeded (FAKE_LOGIN_FAILS=1 makes login do nothing).
  const loggedOut = process.env.FAKE_LOGGED_OUT === "1" && !state.loggedIn;
  // FAKE_FLOOD_ON_WHOAMI=1: wrangler started but its output overflows spawnSync's buffer (ENOBUFS), then exits 0.
  if (process.env.FAKE_FLOOD_ON_WHOAMI === "1") {
    save();
    fs.writeSync(1, "x".repeat(2 * 1024 * 1024));
    process.exit(0);
  }
  // FAKE_FLOOD_WHOAMI_AFTER_LOGIN=1: the same flood, but only once a login call has succeeded (the first whoami exits 1).
  if (process.env.FAKE_FLOOD_WHOAMI_AFTER_LOGIN === "1" && state.loggedIn) {
    save();
    fs.writeSync(1, "x".repeat(2 * 1024 * 1024));
    process.exit(0);
  }
  // FAKE_FLOOD_STDERR_ON_WHOAMI=1: wrangler started and wrote 2 MiB to stderr, in numbered 16-byte lines
  // ("L000000" ... "L131071"), so spawnSync reports ENOBUFS and keeps the first 1 MiB of them.
  if (process.env.FAKE_FLOOD_STDERR_ON_WHOAMI === "1") {
    save();
    let lines = "";
    for (let i = 0; i < 131072; i++) lines += "L" + String(i).padStart(6, "0") + ".".repeat(8) + "\\n";
    fs.writeSync(2, lines);
    process.exit(0);
  }
  if (args[1] === "--json") {
    // wrangler 4.150: the JSON form exits non-zero when not authenticated.
    if (loggedOut) {
      save();
      console.error("not authenticated");
      process.exit(1);
    }
    console.log(JSON.stringify({ loggedIn: true, authType: "OAuth Token", email: "fake@example.invalid", accounts: [] }));
  } else {
    // The plain form exits 0 either way and only prints a message, so it cannot tell a script anything.
    console.log(loggedOut ? "You are not authenticated. Please run wrangler login." : "You are logged in.");
  }
} else if (args[0] === "login") {
  if (process.env.FAKE_LOGIN_FAILS !== "1") state.loggedIn = true;
  console.log("Successfully logged in.");
} else if (key === "d1 list --json") {
  console.log(JSON.stringify(state.d1));
} else if (args[0] === "d1" && args[1] === "create") {
  state.d1.push({ name: args[2], uuid: "d1-id-" + state.d1.length });
} else if (key === "kv namespace list") {
  console.log("warning: some banner first");
  console.log(JSON.stringify(state.kv));
} else if (key === "kv namespace create") {
  state.kv.push({ title: args[3], id: "kv-id-" + state.kv.length });
} else if (args[0] === "d1" && args[1] === "migrations") {
} else if (args[0] === "deploy") {
  const config = fs.readFileSync(path.join(process.cwd(), "wrangler.local.jsonc"), "utf8");
  state.deployedOrigins.push(JSON.parse(config.match(/"OOMOL_CONNECT_ORIGIN": ("[^"]*")/)[1]));
  // FAKE_FAIL_DEPLOY=1 (#204): the upload fails (the run is interrupted) and no output file is written.
  if (process.env.FAKE_FAIL_DEPLOY === "1") {
    save();
    console.error("fake wrangler: deploy failed");
    process.exit(1);
  }
  // The "deploy" entry's targets (#204). Default: the workers.dev URL. FAKE_DEPLOY_TARGETS=<json array> sets them for every
  // deploy of the run, or the JSON null leaves the "targets" key out; FAKE_DEPLOY_TARGETS_PER_DEPLOY=<json array of arrays>
  // sets them per deploy (the nth deploy of the run uses entry n, the last entry repeating); FAKE_NO_DEPLOY_OUTPUT=1 writes
  // no output file at all.
  let targets = ["https://splitmind.fake-subdomain.workers.dev"];
  if (process.env.FAKE_DEPLOY_TARGETS) targets = JSON.parse(process.env.FAKE_DEPLOY_TARGETS);
  if (process.env.FAKE_DEPLOY_TARGETS_PER_DEPLOY) {
    const perDeploy = JSON.parse(process.env.FAKE_DEPLOY_TARGETS_PER_DEPLOY);
    targets = perDeploy[Math.min(state.deployedOrigins.length, perDeploy.length) - 1];
  }
  if (process.env.FAKE_NO_DEPLOY_OUTPUT !== "1") {
    fs.mkdirSync(path.dirname(process.env.WRANGLER_OUTPUT_FILE_PATH), { recursive: true });
    const entry = { type: "deploy", bundle_size: { raw_bytes: 2097152, gzip_bytes: 1048576 } };
    if (targets !== null) entry.targets = targets;
    fs.writeFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: "wrangler-session" }) + "\\n" + JSON.stringify(entry) + "\\n");
  }
} else if (key === "secret list --config") {
  console.log(JSON.stringify(state.secrets.map((name) => ({ name, type: "secret_text" }))));
  // FAKE_BREAK_AFTER_SECRET_LIST=1 makes every later spawn of this stand-in fail with ENOENT (its interpreter is gone),
  // as when wrangler cannot be started at all.
  if (process.env.FAKE_BREAK_AFTER_SECRET_LIST === "1") fs.writeFileSync(process.argv[1], "#!/nonexistent/interpreter\\n");
  // FAKE_NOEXEC_AFTER_SECRET_LIST=1 makes every later spawn fail with EACCES (the file is no longer executable).
  if (process.env.FAKE_NOEXEC_AFTER_SECRET_LIST === "1") fs.chmodSync(process.argv[1], 0o644);
} else if (args[0] === "secret" && args[1] === "put") {
  // What each put saw in its environment: WRANGLER_LOG_SANITIZE decides whether real wrangler logs the request body.
  (state.putEnv = state.putEnv || []).push({
    call: args.join(" "),
    sanitize: process.env.WRANGLER_LOG_SANITIZE === undefined ? null : process.env.WRANGLER_LOG_SANITIZE,
  });
  // FAKE_FAIL_SECRET_PUT=<name> makes the put for that secret fail (the call is still recorded).
  if (process.env.FAKE_FAIL_SECRET_PUT === args[2]) {
    save();
    console.error("fake wrangler: secret put " + args[2] + " failed");
    process.exit(1);
  }
  // A put with nothing on stdin fails at once, as it must not wait for a hidden prompt nobody will answer.
  const value = fs.readFileSync(0, "utf8");
  if (value === "") {
    save();
    console.error("fake wrangler: secret put " + args[2] + " got no value on stdin");
    process.exit(1);
  }
  // FAKE_FLOOD_ON_PUT=<name> plays a wrangler that started and read the secret, then wrote more than 1 MiB to stdout
  // (and echoed the value to stderr) before exiting 0: spawnSync kills it and reports ENOBUFS. Nothing is stored.
  if (process.env.FAKE_FLOOD_ON_PUT === args[2]) {
    (state.flooded = state.flooded || []).push(value);
    save();
    fs.writeSync(2, "fake wrangler debug log: request body " + value + "\\n");
    fs.writeSync(1, "x".repeat(2 * 1024 * 1024));
    process.exit(0);
  }
  // FAKE_PREFIX_FLOOD_ON_PUT=<name> plays a wrangler that echoes only the FIRST 20 characters of the value to stderr
  // and then writes more than 1 MiB to stdout: spawnSync kills it (ENOBUFS), so stderr holds a cut-off piece of the value.
  if (process.env.FAKE_PREFIX_FLOOD_ON_PUT === args[2]) {
    (state.flooded = state.flooded || []).push(value);
    save();
    fs.writeSync(2, "fake wrangler debug log: request body " + value.slice(0, 20) + "\\n");
    fs.writeSync(1, "x".repeat(2 * 1024 * 1024));
    process.exit(0);
  }
  // FAKE_SHAPED_STDERR_ON_PUT=<name> (#215) plays a wrangler that writes FAKE_SHAPED_STDERR (a JSON string, so it may hold
  // newlines and escape sequences) to stderr and exits 1 (or dies by the FAKE_SIGNAL_ON_CALL signal). Placeholders, each
  // with empty-means-open slice bounds: {{s:a:b}} the value's slice(a, b); {{j:a:b}} the same slice of its JSON-escaped form
  // (JSON.stringify without the quotes); {{r:n:a:b}} n copies of the value's slice(a, b); {{rand:n}} n random base64 characters.
  if (process.env.FAKE_SHAPED_STDERR_ON_PUT === args[2]) {
    const secret = value.replace(/\\n$/, "");
    const escaped = JSON.stringify(secret).slice(1, -1);
    const bound = (text) => (text === "" || text === undefined ? undefined : Number(text));
    const text = JSON.parse(process.env.FAKE_SHAPED_STDERR).replace(/[{][{]([a-z]+)((?::[0-9]*)*)[}][}]/g, (_whole, kind, rest) => {
      const [first, second, third] = rest.split(":").slice(1);
      if (kind === "s") return secret.slice(bound(first), bound(second));
      if (kind === "j") return escaped.slice(bound(first), bound(second));
      if (kind === "r") return secret.slice(bound(second), bound(third)).repeat(Number(first));
      return require("node:crypto").randomBytes(Number(first)).toString("base64").slice(0, Number(first));
    });
    (state.echoed = state.echoed || []).push(value);
    save();
    fs.writeSync(2, text);
    if (sigHit) dieBySignal();
    process.exit(1);
  }
  // FAKE_TAIL_ON_PUT=<name> plays a wrangler that exits 1 with stderr ending in the first FAKE_TAIL_LEN (default 12)
  // characters of the value, with no newline after them: output cut off in the middle of the secret.
  if (process.env.FAKE_TAIL_ON_PUT === args[2]) {
    (state.echoed = state.echoed || []).push(value);
    save();
    fs.writeSync(2, "fake wrangler: request failed near " + value.slice(0, Number(process.env.FAKE_TAIL_LEN || 12)));
    process.exit(1);
  }
  // FAKE_ECHO_STDIN_ON_PUT=1 plays a wrangler that logs the request body to stderr and then fails.
  if (process.env.FAKE_ECHO_STDIN_ON_PUT === "1") {
    (state.echoed = state.echoed || []).push(value);
    save();
    console.error("fake wrangler debug log: request body " + value);
    process.exit(1);
  }
  state.secrets.push(args[2]);
  state.secretValues[args[2]] = value;
} else {
  console.error("fake wrangler: unexpected " + args.join(" "));
  process.exit(9);
}
save();
`;

const FAKE_COPY_CATALOG = `import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
export async function copyCatalogAssets({ sourceDir, targetDir }) {
  const files = (await readdir(sourceDir)).sort();
  await mkdir(targetDir, { recursive: true });
  await writeFile(join(targetDir, "index.json"), JSON.stringify({ files }));
  return { providerCount: files.length, chunks: ["apps-0000.json"] };
}
`;

const GENERATE = `node -e "const fs=require('fs');fs.mkdirSync('catalog/apps',{recursive:true});for(const s of ['github','gmail','notion','slack','netlify','cloudflare_dns','cloudflare_worker','mail_watch'])fs.writeFileSync('catalog/apps/'+s+'.json','{}')"`;

interface FakeAccount {
  calls: string[];
  d1: { name: string; uuid: string }[];
  kv: { title: string; id: string }[];
  secrets: string[];
  secretValues: Record<string, string>;
  deployedOrigins: string[];
  probes?: string[];
  // One entry per `secret put`: the call and the WRANGLER_LOG_SANITIZE it ran with (null when unset).
  putEnv?: { call: string; sanitize: string | null }[];
  // The stdin of each put that FAKE_ECHO_STDIN_ON_PUT made fail.
  echoed?: string[];
  // The stdin of each put that FAKE_FLOOD_ON_PUT made overflow spawnSync's output buffer.
  flooded?: string[];
  // Set by a `login` call (unless FAKE_LOGIN_FAILS=1); read by `whoami --json` when FAKE_LOGGED_OUT=1.
  loggedIn?: boolean;
}

let dir: string;
let checkout: string;
let engine: string;
let account: string;
let wrangler: string;
// The commit the fixture's superproject pins for the engine (#83).
let engineGitlink: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "splitmind-deploy-"));
  checkout = join(dir, "checkout");
  engine = join(checkout, "vendor/open-connector");
  mkdirSync(join(checkout, "scripts"), { recursive: true });
  mkdirSync(join(engine, "scripts"), { recursive: true });
  mkdirSync(join(engine, "node_modules"), { recursive: true });
  mkdirSync(join(checkout, "web/setup"), { recursive: true });
  mkdirSync(join(checkout, "web/privacy"), { recursive: true });
  mkdirSync(join(checkout, "slack"), { recursive: true });
  for (const file of [
    "scripts/deploy.ts",
    "scripts/catalog-assets.ts",
    "scripts/verify-deployment.ts",
    "wrangler.template.jsonc",
    "web/setup/index.html",
    "web/setup/setup.js",
    "web/privacy/index.html",
    "web/_headers",
    "slack/app-manifest.json",
    ".gitignore",
  ]) {
    copyFileSync(join(repo, file), join(checkout, file));
  }
  writeFileSync(join(engine, "scripts/copy-catalog-assets.ts"), FAKE_COPY_CATALOG);
  writeFileSync(
    join(engine, "package.json"),
    JSON.stringify({ type: "module", version: "1.9.2", scripts: { "generate:catalog": GENERATE, "build:web": "node -e \"\"" } }),
  );

  // A real repo, as a checkout is: the engine is its own repo recorded as a gitlink, and everything else is committed.
  // deploy.ts refuses to deploy a dirty tree (#83), so deployWith commits whatever a test wrote before it runs.
  ({ gitlink: engineGitlink } = initFixtureRepo(checkout));

  wrangler = join(dir, "wrangler");
  writeFileSync(wrangler, FAKE_WRANGLER);
  chmodSync(wrangler, 0o755);
  account = join(dir, "account.json");
  setAccount({ calls: [], d1: [], kv: [], secrets: [], secretValues: {}, deployedOrigins: [] });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setAccount(value: FakeAccount): void {
  writeFileSync(account, JSON.stringify(value));
}

function readAccount(): FakeAccount {
  return JSON.parse(readFileSync(account, "utf8")) as FakeAccount;
}

function deployEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Secrets in the outer environment (e.g. a cloud session set up to deploy) must not leak into these runs.
  // Likewise the interactive seam (#64) and the log-sanitize flag: an outer value must not decide what these runs see.
  const {
    SPLITMIND_ADMIN_TOKEN: _admin,
    SPLITMIND_ENCRYPTION_KEY: _key,
    SPLITMIND_TEST_INTERACTIVE: _interactive,
    WRANGLER_LOG_SANITIZE: _sanitize,
    // #205: a developer's own SSH session must not add the login hint to, or the retry wait to, other tests' runs.
    SSH_CONNECTION: _sshConnection,
    SSH_TTY: _sshTty,
    SPLITMIND_VERIFY_RETRY_MS: _retryMs,
    ...outer
  } = process.env;
  return { ...outer, SPLITMIND_WRANGLER: wrangler, FAKE_CF_STATE: account, ...env };
}

function runDeploy(env: NodeJS.ProcessEnv, args: string[]) {
  return spawnSync(process.execPath, [join(checkout, "scripts/deploy.ts"), ...args], {
    cwd: checkout,
    encoding: "utf8",
    env: deployEnv(env),
  });
}

/** Like deployWith, but asynchronous, and keeps when (Date.now()) each piece of stdout arrived. */
function deployWithTimedStdout(env: NodeJS.ProcessEnv): Promise<{ status: number | null; stderr: string; chunks: { at: number; text: string }[] }> {
  if (existsSync(join(checkout, ".git"))) commitSuperproject(checkout, "test setup");
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(checkout, "scripts/deploy.ts")], {
      cwd: checkout,
      env: deployEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: { at: number; text: string }[] = [];
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => chunks.push({ at: Date.now(), text }));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stderr, chunks }));
  });
}

// Most tests are not about cleanliness: whatever they wrote into the checkout (patches, notes) is committed first, so
// the tree is clean when the script runs. Changes inside vendor/open-connector never count, so those stay as written.
function deployWith(env: NodeJS.ProcessEnv, ...args: string[]) {
  if (existsSync(join(checkout, ".git"))) commitSuperproject(checkout, "test setup");
  return runDeploy(env, args);
}

// Runs the script on the tree exactly as the test left it, dirty or not.
function deployAsIs(env: NodeJS.ProcessEnv, ...args: string[]) {
  return runDeploy(env, args);
}

function deploy(...args: string[]) {
  return deployWith({}, ...args);
}

// A stand-in for scripts/bootstrap.sh (#64 part 2), reached through SPLITMIND_BOOTSTRAP. It appends one line per run
// to bootstrap-runs.log (its argument count and how many wrangler calls had been made by then), prints on both
// streams, and either installs (makes the engine's node_modules) or, per env: FAKE_BOOTSTRAP_EXIT=<n> exits n without
// installing, FAKE_BOOTSTRAP_NO_INSTALL=1 exits 0 without installing. Plain sh, so it runs the same whether deploy
// executes it directly or through bash.
function bootstrapEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const script = join(dir, "fake-bootstrap.sh");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `calls=$("$FAKE_NODE" -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.env.FAKE_CF_STATE,"utf8")).calls.length))')`,
      'echo "argc=$# wranglerCalls=$calls" >> "$FAKE_BOOTSTRAP_LOG"',
      'echo "fake bootstrap stdout line"',
      'echo "fake bootstrap stderr line" >&2',
      'if [ -n "$FAKE_BOOTSTRAP_EXIT" ] && [ "$FAKE_BOOTSTRAP_EXIT" != "0" ]; then exit "$FAKE_BOOTSTRAP_EXIT"; fi',
      'if [ -z "$FAKE_BOOTSTRAP_NO_INSTALL" ]; then mkdir -p "$FAKE_ENGINE/node_modules"; fi',
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  return {
    SPLITMIND_BOOTSTRAP: script,
    FAKE_NODE: process.execPath,
    FAKE_ENGINE: engine,
    FAKE_BOOTSTRAP_LOG: join(dir, "bootstrap-runs.log"),
    ...extra,
  };
}

function bootstrapRuns(): string[] {
  const log = join(dir, "bootstrap-runs.log");
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
}

// Built at runtime so secret scanners don't flag test fixtures.
const encryptionKey = Buffer.from(Array.from({ length: 32 }, (_, index) => 255 - index)).toString("base64");
const adminToken = Buffer.from(Array.from({ length: 32 }, (_, index) => index * 7)).toString("base64");

// Each test runs the script and its npm build steps as real processes, which is slow on a loaded machine.
describe("scripts/deploy.ts", { timeout: 30_000 }, () => {
  it("creates the resources, learns the workers.dev origin, redeploys with it, then stops for secrets", () => {
    const result = deploy();

    expect(result.status).toBe(1);
    const state = readAccount();
    expect(state.d1).toEqual([{ name: "splitmind-db", uuid: "d1-id-0" }]);
    expect(state.kv).toEqual([
      { title: "splitmind-transit-files", id: "kv-id-0" },
      { title: "splitmind-oauth", id: "kv-id-1" },
    ]);
    expect(state.calls).toContain("d1 migrations apply splitmind-db --remote --config wrangler.local.jsonc");
    // First pass has no origin (the Worker answers 503 until it has one); the second pass has the printed URL.
    expect(state.deployedOrigins).toEqual(["", "https://splitmind.fake-subdomain.workers.dev"]);
    expect(result.stdout).toContain("bundle: 2.00 MiB (gzip 1.00 MiB)");
    expect(result.stderr).toContain(
      "secrets not set: OOMOL_CONNECT_ADMIN_TOKEN, OOMOL_CONNECT_ENCRYPTION_KEY",
    );
    expect(result.stderr).toContain(
      "(cd vendor/open-connector && npx wrangler secret put OOMOL_CONNECT_ENCRYPTION_KEY --config wrangler.local.jsonc)",
    );
    expect(state.calls.some((call) => call.startsWith("secret put"))).toBe(false);

    const rendered = readFileSync(join(engine, "wrangler.local.jsonc"), "utf8");
    expect(rendered).toContain('"database_id": "d1-id-0"');
    expect(rendered).toContain('{ "binding": "TRANSIT_FILES", "id": "kv-id-0" }');
    expect(rendered).toContain('{ "binding": "OAUTH_KV", "id": "kv-id-1" }');
    expect(rendered).toContain('"OOMOL_CONNECT_ORIGIN": "https://splitmind.fake-subdomain.workers.dev"');
    expect(rendered).not.toMatch(/"<[a-z0-9-]+>"/);
    // The engine's sourcemap is over Cloudflare's 60 MiB cap; uploading it fails the deploy.
    expect(rendered).toContain('"upload_source_maps": false');
    // gmail.* is allowed, but not the mailbox-settings writes.
    expect(rendered).toContain(
      '"OOMOL_CONNECT_ALLOWED_ACTIONS": "notion.*,slack.*,gmail.*,netlify.*,cloudflare_dns.*,cloudflare_worker.*,mail_watch.*"',
    );
    expect(rendered).toContain('"OOMOL_CONNECT_BLOCKED_ACTIONS": "gmail.update_vacation_settings,');
    // Only Claude's callbacks may finish MCP OAuth (#77).
    expect(rendered).toContain(
      '"OOMOL_CONNECT_MCP_OAUTH_ALLOWED_REDIRECT_URIS": "https://claude.ai/api/mcp/auth_callback,http://localhost/callback,http://127.0.0.1/callback"',
    );

    // Only the allowlisted providers reach the Worker's catalog assets.
    expect(JSON.parse(readFileSync(join(engine, "dist/web/catalog/index.json"), "utf8"))).toEqual({
      files: [
        "cloudflare_dns.json",
        "cloudflare_worker.json",
        "gmail.json",
        "mail_watch.json",
        "netlify.json",
        "notion.json",
        "slack.json",
      ],
    });
  });

  it("leaves the email watch off: neither variable is in the template or the rendered config (patch 0009)", () => {
    deploy();

    const rendered = readFileSync(join(engine, "wrangler.local.jsonc"), "utf8");
    const template = readFileSync(join(repo, "wrangler.template.jsonc"), "utf8");
    for (const name of ["OOMOL_CONNECT_EMAIL_WATCH_CONNECTIONS", "OOMOL_CONNECT_EMAIL_WATCH_INTERVAL_MINUTES"]) {
      expect(rendered).not.toContain(name);
      // Not even as a commented-out example: Sam names the connections and the chief approves, in a later change.
      expect(template).not.toContain(name);
    }
    expect(rendered).not.toContain("EMAIL_WATCH");
    // The Worker's cron already fires every minute; the watch rides on it and adds no second trigger.
    expect(rendered).toContain('"crons": ["* * * * *"]');
  });

  it("allows the mail_watch actions, or the list and acknowledge actions would be refused and left out of the catalog (patch 0009)", () => {
    deploy();

    const rendered = readFileSync(join(engine, "wrangler.local.jsonc"), "utf8");
    const allowed = rendered.match(/"OOMOL_CONNECT_ALLOWED_ACTIONS": "([^"]*)"/)![1]!.split(",");
    expect(allowed).toContain("mail_watch.*");
    // The watcher's own Gmail reads stay inside gmail.* and the blocked list does not name them.
    expect(allowed).toContain("gmail.*");
    const blocked = rendered.match(/"OOMOL_CONNECT_BLOCKED_ACTIONS": "([^"]*)"/)![1]!.split(",");
    for (const action of ["gmail.get_profile", "gmail.list_history", "gmail.fetch_message_by_message_id"]) {
      expect(blocked).not.toContain(action);
    }
  });

  it("renders the anonymous-write budget: Durable Object binding, SQLite migration and both daily limits (#78)", () => {
    deploy();
    const rendered = parseJsonc(readFileSync(join(engine, "wrangler.local.jsonc"), "utf8"));

    expect(rendered.durable_objects).toEqual({
      bindings: [{ name: "MCP_OAUTH_ANONYMOUS_WRITES", class_name: "McpOAuthAnonymousWriteBudget" }],
    });
    // new_sqlite_classes, not new_classes: the key-value-backed kind is not available on Workers Free.
    expect(rendered.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["McpOAuthAnonymousWriteBudget"] }]);
    const vars = rendered.vars as Record<string, unknown>;
    expect(vars.OOMOL_CONNECT_MCP_OAUTH_MAX_ANONYMOUS_WRITES_PER_DAY).toBe("100");
    expect(vars.OOMOL_CONNECT_MCP_OAUTH_MAX_ANONYMOUS_WRITES_PER_IP_PER_DAY).toBe("20");
    // The class lives in the Worker's main module, so the binding needs no script_name.
    expect(rendered.main).toBe("src/server/cloudflare.ts");
    expect(JSON.stringify(rendered.durable_objects)).not.toContain("script_name");
    // Nothing is left over from the registration-only cap this replaced.
    expect(JSON.stringify(rendered)).not.toContain("REGISTRATION");
    expect(JSON.stringify(rendered)).not.toContain("McpOAuthRegistrationCounter");
  });

  it("renders the same budget config when the deploy runs again", () => {
    deploy();
    const first = parseJsonc(readFileSync(join(engine, "wrangler.local.jsonc"), "utf8"));
    deploy();
    const second = parseJsonc(readFileSync(join(engine, "wrangler.local.jsonc"), "utf8"));
    expect(second.durable_objects).toEqual(first.durable_objects);
    expect(second.migrations).toEqual(first.migrations);
    expect(second.migrations).toHaveLength(1);
  });

  it("sets missing secrets from the environment without printing them", () => {
    const result = deployWith({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey });

    const state = readAccount();
    expect(state.secretValues).toEqual({
      OOMOL_CONNECT_ADMIN_TOKEN: adminToken,
      OOMOL_CONNECT_ENCRYPTION_KEY: encryptionKey,
    });
    expect(result.stdout).toContain("OOMOL_CONNECT_ADMIN_TOKEN: set from SPLITMIND_ADMIN_TOKEN");
    expect(result.stdout).toContain("OOMOL_CONNECT_ENCRYPTION_KEY: set from SPLITMIND_ENCRYPTION_KEY");
    expect(result.stderr).not.toContain("secrets not set");
    for (const output of [result.stdout, result.stderr]) {
      expect(output).not.toContain(adminToken);
      expect(output).not.toContain(encryptionKey);
    }
  });

  it("refuses an encryption key that is not 32 base64 bytes, without echoing it", () => {
    const shortKey = Buffer.from("sixteen byte key").toString("base64");

    const result = deployWith({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: shortKey });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("SPLITMIND_ENCRYPTION_KEY must be exactly 32 bytes in base64");
    expect(result.stderr).not.toContain(shortKey);
    expect(readAccount().secrets).toEqual([]);
  });

  it("reuses everything on a re-run and deploys once", () => {
    deploy();
    const before = readAccount();
    setAccount({ ...before, calls: [], deployedOrigins: [] });

    const result = deploy();

    const state = readAccount();
    expect(result.stdout).toContain("D1 splitmind-db: exists");
    expect(result.stdout).toContain("KV splitmind-oauth: exists");
    expect(state.calls.filter((call) => call.includes("create"))).toEqual([]);
    expect(state.d1).toHaveLength(1);
    expect(state.kv).toHaveLength(2);
    expect(state.deployedOrigins).toEqual(["https://splitmind.fake-subdomain.workers.dev"]);
  });

  it("applies a patch the engine doesn't have yet, once, before building", () => {
    writeFileSync(join(engine, "greeting.txt"), "hello\n");
    mkdirSync(join(checkout, "patches"));
    writeFileSync(
      join(checkout, "patches/0001-greeting.patch"),
      ["--- a/greeting.txt", "+++ b/greeting.txt", "@@ -1 +1 @@", "-hello", "+hello, patched", ""].join("\n"),
    );

    const first = deploy();
    const second = deploy();

    expect(readFileSync(join(engine, "greeting.txt"), "utf8")).toBe("hello, patched\n");
    expect(first.stdout).toContain("applied: patches/0001-greeting.patch");
    expect(second.stdout).not.toContain("applied: patches/0001-greeting.patch");
  });

  it("applies a new patch on top of stacked patches that no longer reverse one by one", () => {
    writeFileSync(join(engine, "greeting.txt"), "hello\n");
    writeFileSync(join(engine, "farewell.txt"), "bye\n");
    mkdirSync(join(checkout, "patches"));
    const edit = (file: string, from: string, to: string) =>
      [`--- a/${file}`, `+++ b/${file}`, "@@ -1 +1 @@", `-${from}`, `+${to}`, ""].join("\n");
    writeFileSync(join(checkout, "patches/0001-greeting.patch"), edit("greeting.txt", "hello", "hello, patched"));
    writeFileSync(
      join(checkout, "patches/0002-greeting-again.patch"),
      edit("greeting.txt", "hello, patched", "hello, patched twice"),
    );
    deploy();
    writeFileSync(join(checkout, "patches/0003-farewell.patch"), edit("farewell.txt", "bye", "bye, patched"));

    const result = deploy();

    expect(result.stderr).not.toContain("does not apply");
    expect(result.stdout).toContain("applied: patches/0003-farewell.patch");
    expect(result.stdout).not.toContain("applied: patches/0001-greeting.patch");
    expect(readFileSync(join(engine, "greeting.txt"), "utf8")).toBe("hello, patched twice\n");
    expect(readFileSync(join(engine, "farewell.txt"), "utf8")).toBe("bye, patched\n");
  });

  describe("patches missing from the middle of the stack, or with repeated context", () => {
    const edit = (file: string, from: string, to: string) =>
      [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1 +1 @@", `-${from}`, `+${to}`, ""].join("\n");
    const reset = "git -C vendor/open-connector checkout -- . && git -C vendor/open-connector clean -fd";
    const deployed = () => readAccount().calls.some((call) => call.startsWith("deploy"));

    it("stops before building, naming the patch and the recovery steps, when 0002 is missing but 0001 and 0003 are on", () => {
      // Engine as it would be with 0001 and 0003 applied by hand and 0002 left out.
      writeFileSync(join(engine, "a.txt"), "a.txt one\n");
      writeFileSync(join(engine, "b.txt"), "b.txt original\n");
      writeFileSync(join(engine, "c.txt"), "c.txt three\n");
      mkdirSync(join(checkout, "patches"));
      writeFileSync(join(checkout, "patches/0001-a.patch"), edit("a.txt", "a.txt original", "a.txt one"));
      writeFileSync(join(checkout, "patches/0002-b.patch"), edit("b.txt", "b.txt original", "b.txt two"));
      writeFileSync(join(checkout, "patches/0003-c.patch"), edit("c.txt", "c.txt original", "c.txt three"));

      const result = deploy();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("0002-b.patch");
      expect(result.stderr).toContain(reset);
      expect(result.stderr).toMatch(/bootstrap[^\n]*again|again[^\n]*bootstrap/i);
      expect(result.stdout).not.toMatch(/^\s*applied: patches\/0002/m);
      expect(readFileSync(join(engine, "b.txt"), "utf8")).toBe("b.txt original\n");
      expect(deployed()).toBe(false);
    });

    it("treats a patch as applied when its context also appears elsewhere in the file, and goes on to deploy", () => {
      writeFileSync(join(engine, "rep.txt"), "a\nb\nc\nd\ne\nf\na\nb\nc\nd\ne\nf\n");
      mkdirSync(join(checkout, "patches"));
      writeFileSync(
        join(checkout, "patches/0001-rep.patch"),
        ["diff --git a/rep.txt b/rep.txt", "--- a/rep.txt", "+++ b/rep.txt", "@@ -7,6 +7,7 @@", " a", " b", " c", "+X", " d", " e", " f", ""].join("\n"),
      );
      writeFileSync(
        join(checkout, "patches/0002-new.patch"),
        ["diff --git a/new.txt b/new.txt", "new file mode 100644", "--- /dev/null", "+++ b/new.txt", "@@ -0,0 +1 @@", "+new file", ""].join("\n"),
      );
      const first = deploy();
      expect(first.stdout).toMatch(/^\s*applied: patches\/0001-rep\.patch/m);
      expect(first.stdout).toMatch(/^\s*applied: patches\/0002-new\.patch/m);
      setAccount({ ...readAccount(), calls: [], deployedOrigins: [] });

      const second = deploy();

      expect(second.stderr).not.toContain("not applied");
      expect(second.stderr).not.toContain("does not apply");
      expect(second.stdout).not.toMatch(/^\s*applied: /m);
      expect(readFileSync(join(engine, "rep.txt"), "utf8")).toBe("a\nb\nc\nd\ne\nf\na\nb\nc\nX\nd\ne\nf\n");
      expect(deployed()).toBe(true);
    });
  });

  it("says to run bootstrap when wrangler is not installed", () => {
    const result = deployWith({ SPLITMIND_WRANGLER: join(engine, "node_modules/.bin/wrangler") });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("could not start wrangler");
    expect(result.stderr).toContain("run scripts/bootstrap.sh first");
  });

  it("stops before building when a patch no longer fits the engine", () => {
    writeFileSync(join(engine, "greeting.txt"), "something else\n");
    mkdirSync(join(checkout, "patches"));
    writeFileSync(
      join(checkout, "patches/0001-greeting.patch"),
      ["--- a/greeting.txt", "+++ b/greeting.txt", "@@ -1 +1 @@", "-hello", "+hello, patched", ""].join("\n"),
    );

    const result = deploy();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("patches/0001-greeting.patch does not apply to vendor/open-connector");
    expect(readAccount().calls.some((call) => call.startsWith("deploy"))).toBe(false);
  });

  describe("patches and the engine check come before anything touches the Cloudflare account", () => {
    const edit = (file: string, from: string, to: string) =>
      [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1 +1 @@", `-${from}`, `+${to}`, ""].join("\n");
    const reset = "git -C vendor/open-connector checkout -- . && git -C vendor/open-connector clean -fd";
    const patchesDir = () => {
      mkdirSync(join(checkout, "patches"), { recursive: true });
      return join(checkout, "patches");
    };
    // An engine with greeting.txt that patch 0001 can no longer be applied to.
    const stalePatch = () => {
      writeFileSync(join(engine, "greeting.txt"), "something else\n");
      writeFileSync(join(patchesDir(), "0001-greeting.patch"), edit("greeting.txt", "hello", "hello, patched"));
    };
    const untouched = (result: { stdout: string }) => {
      expect(readAccount().calls).toEqual([]);
      expect(existsSync(join(checkout, "splitmind.local.json"))).toBe(false);
      expect(existsSync(join(engine, "wrangler.local.jsonc"))).toBe(false);
      expect(result.stdout).not.toContain("==> Checking Cloudflare login");
      expect(result.stdout).not.toContain("==> Cloudflare resources");
      expect(result.stdout).not.toContain("==> Applying D1 migrations");
    };

    it("a patch that does not apply: exit 1, the existing message, and no wrangler call, no saved state, no rendered config", () => {
      stalePatch();

      const result = deploy();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("patches/0001-greeting.patch does not apply to vendor/open-connector");
      untouched(result);
    });

    it("a later patch that does not apply, after an earlier one applied: still no wrangler call", () => {
      writeFileSync(join(engine, "greeting.txt"), "hello\n");
      writeFileSync(join(engine, "farewell.txt"), "something else\n");
      writeFileSync(join(patchesDir(), "0001-greeting.patch"), edit("greeting.txt", "hello", "hello, patched"));
      writeFileSync(join(patchesDir(), "0002-farewell.patch"), edit("farewell.txt", "bye", "bye, patched"));

      const result = deploy();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("patches/0002-farewell.patch does not apply to vendor/open-connector");
      untouched(result);
    });

    it("a missing middle patch (0001 and 0003 on, 0002 not): exit 1 with the recovery message and no wrangler call", () => {
      writeFileSync(join(engine, "a.txt"), "a.txt one\n");
      writeFileSync(join(engine, "b.txt"), "b.txt original\n");
      writeFileSync(join(engine, "c.txt"), "c.txt three\n");
      writeFileSync(join(patchesDir(), "0001-a.patch"), edit("a.txt", "a.txt original", "a.txt one"));
      writeFileSync(join(patchesDir(), "0002-b.patch"), edit("b.txt", "b.txt original", "b.txt two"));
      writeFileSync(join(patchesDir(), "0003-c.patch"), edit("c.txt", "c.txt original", "c.txt three"));

      const result = deploy();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("patches/0002-b.patch is not applied, but a later patch is");
      expect(result.stderr).toContain(reset);
      expect(result.stderr).toMatch(/bootstrap[^\n]*again|again[^\n]*bootstrap/i);
      expect(readFileSync(join(engine, "b.txt"), "utf8")).toBe("b.txt original\n");
      untouched(result);
    });

    it("an engine with no node_modules: exit 1 with the existing message and no wrangler call", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      // Deploy now runs bootstrap itself (#64 part 2); one that finishes without installing leaves the old message.
      const result = deployWith(bootstrapEnv({ FAKE_BOOTSTRAP_NO_INSTALL: "1" }));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("vendor/open-connector has no node_modules; run scripts/bootstrap.sh first");
      untouched(result);
    });

    describe("stale vendor dependencies (#150)", () => {
      // The engine's manifests are what patches change; node_modules is what bootstrap installs.
      const lock = (versions: Record<string, string>) =>
        writeFileSync(
          join(engine, "package-lock.json"),
          JSON.stringify({
            lockfileVersion: 3,
            packages: { "": {}, ...Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }])) },
          }),
        );
      const manifest = (dependencies: Record<string, string>) =>
        writeFileSync(
          join(engine, "package.json"),
          JSON.stringify({ type: "module", dependencies, scripts: { "generate:catalog": GENERATE, "build:web": 'node -e ""' } }),
        );
      const install = (name: string, version: string) => {
        mkdirSync(join(engine, "node_modules", name), { recursive: true });
        writeFileSync(join(engine, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
      };
      const message = "vendor/open-connector dependencies are out of date (graphql); run scripts/bootstrap.sh, then deploy again";

      it("a locked dependency that is not installed: exit 1 with the message and no wrangler call, no saved state, no rendered config", () => {
        manifest({ graphql: "^16.0.0" });
        lock({ graphql: "16.9.0" });

        const result = deploy();

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
        untouched(result);
      });

      it("--dry-run stops the same way, before the build", () => {
        manifest({ graphql: "^16.0.0" });
        lock({ graphql: "16.9.0" });

        const result = deploy("--dry-run");

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
        expect(readAccount().calls).toEqual([]);
        expect(result.stdout).not.toContain("==> Building");
      });

      it("an installed version that differs from the lockfile also stops the deploy", () => {
        manifest({ graphql: "^16.0.0" });
        lock({ graphql: "16.9.0" });
        install("graphql", "16.8.0");

        const result = deploy();

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
        untouched(result);
      });

      it("a re-run after a pulled patch added a dependency leaves the account and the saved state alone", () => {
        deploy();
        const savedBefore = readFileSync(join(checkout, "splitmind.local.json"), "utf8");
        setAccount({ ...readAccount(), calls: [], deployedOrigins: [] });
        manifest({ graphql: "^16.0.0" });
        lock({ graphql: "16.9.0" });

        const result = deploy();

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
        expect(readAccount().calls).toEqual([]);
        expect(readFileSync(join(checkout, "splitmind.local.json"), "utf8")).toBe(savedBefore);
      });

      it("checks after the patches apply: a patch that adds a dependency to the manifests is what makes it stale", () => {
        // Build the patch with git itself, from a scratch repo holding the manifests before and after.
        const scratch = join(dir, "scratch");
        mkdirSync(scratch);
        const git = (...args: string[]) =>
          spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: scratch, encoding: "utf8" });
        const write = (dependencies: Record<string, string>, packages: Record<string, { version: string }>) => {
          writeFileSync(join(scratch, "package.json"), JSON.stringify({ name: "engine", dependencies }, null, 2) + "\n");
          writeFileSync(
            join(scratch, "package-lock.json"),
            JSON.stringify({ name: "engine", lockfileVersion: 3, packages: { "": { name: "engine", dependencies }, ...packages } }, null, 2) + "\n",
          );
        };
        git("init", "-q");
        write({}, {});
        git("add", "-A");
        git("commit", "-q", "-m", "before");
        // The engine starts exactly as the scratch repo did, with the dependency list empty and nothing missing.
        copyFileSync(join(scratch, "package.json"), join(engine, "package.json"));
        copyFileSync(join(scratch, "package-lock.json"), join(engine, "package-lock.json"));
        write({ graphql: "^16.0.0" }, { "node_modules/graphql": { version: "16.9.0" } });
        const patch = git("diff").stdout;
        expect(patch).toContain("graphql");
        writeFileSync(join(patchesDir(), "0001-graphql.patch"), patch);

        const result = deploy();

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
        expect(readFileSync(join(engine, "package.json"), "utf8")).toContain("graphql");
        untouched(result);
      });

      it("everything installed at the locked versions deploys as before", () => {
        manifest({ graphql: "^16.0.0" });
        lock({ graphql: "16.9.0" });
        install("graphql", "16.9.0");

        const result = deploy();

        expect(result.stderr).not.toContain("dependencies are out of date");
        expect(readAccount().calls).toContain("whoami --json");
      });
    });

    it("a re-run with a new patch that does not apply leaves the account and the saved state alone", () => {
      deploy();
      const savedBefore = readFileSync(join(checkout, "splitmind.local.json"), "utf8");
      setAccount({ ...readAccount(), calls: [], deployedOrigins: [] });
      stalePatch();

      const result = deploy();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("patches/0001-greeting.patch does not apply to vendor/open-connector");
      expect(readAccount().calls).toEqual([]);
      expect(readFileSync(join(checkout, "splitmind.local.json"), "utf8")).toBe(savedBefore);
    });

    it("--dry-run with a patch that does not apply: exit 1, the existing message, no wrangler call", () => {
      stalePatch();

      const result = deploy("--dry-run");

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("patches/0001-greeting.patch does not apply to vendor/open-connector");
      expect(readAccount().calls).toEqual([]);
      expect(result.stdout).not.toContain("==> Building");
    });

    it("--dry-run with a missing middle patch or no node_modules: exit 1, no wrangler call, no build", () => {
      writeFileSync(join(engine, "a.txt"), "a.txt one\n");
      writeFileSync(join(engine, "b.txt"), "b.txt original\n");
      writeFileSync(join(engine, "c.txt"), "c.txt three\n");
      writeFileSync(join(patchesDir(), "0001-a.patch"), edit("a.txt", "a.txt original", "a.txt one"));
      writeFileSync(join(patchesDir(), "0002-b.patch"), edit("b.txt", "b.txt original", "b.txt two"));
      writeFileSync(join(patchesDir(), "0003-c.patch"), edit("c.txt", "c.txt original", "c.txt three"));
      const middle = deploy("--dry-run");
      expect(middle.status).toBe(1);
      expect(middle.stderr).toContain(reset);
      expect(middle.stdout).not.toContain("==> Building");

      rmSync(join(engine, "node_modules"), { recursive: true });
      const bare = deployWith(bootstrapEnv({ FAKE_BOOTSTRAP_NO_INSTALL: "1" }), "--dry-run");
      expect(bare.status).toBe(1);
      expect(bare.stderr).toContain("vendor/open-connector has no node_modules; run scripts/bootstrap.sh first");
      expect(bare.stdout).not.toContain("==> Building");
      expect(readAccount().calls).toEqual([]);
    });

    it("--dry-run applies each patch once, then builds, and stays offline: the only wrangler call is deploy --dry-run (#161)", () => {
      writeFileSync(join(engine, "greeting.txt"), "hello\n");
      writeFileSync(join(patchesDir(), "0001-greeting.patch"), edit("greeting.txt", "hello", "hello, patched"));

      const result = deploy("--dry-run");

      expect(result.status).toBe(0);
      expect(result.stdout.match(/^\s*applied: patches\/0001-greeting\.patch$/gm)).toHaveLength(1);
      expect(result.stdout.match(/^==> Patches$/gm)).toHaveLength(1);
      expect(result.stdout.indexOf("==> Patches")).toBeLessThan(result.stdout.indexOf("==> Building"));
      expect(result.stdout.indexOf("applied: patches/0001-greeting.patch")).toBeLessThan(result.stdout.indexOf("==> Building"));
      expect(readFileSync(join(engine, "greeting.txt"), "utf8")).toBe("hello, patched\n");
      const calls = readAccount().calls;
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/^deploy .*--dry-run/);
      const offending = calls.filter((call) => !/^deploy( |$)/.test(call) || !call.split(" ").includes("--dry-run"));
      expect(offending).toEqual([]);
      for (const online of ["whoami", "d1 ", "kv ", "secret "]) {
        expect(calls.some((call) => call.startsWith(online))).toBe(false);
      }
      expect(result.stdout).not.toContain("==> Checking Cloudflare login");
      expect(result.stdout).not.toContain("==> Cloudflare resources");
      expect(existsSync(join(checkout, "splitmind.local.json"))).toBe(false);
    });

    it("--render-only needs no patches, no node_modules and no wrangler call", () => {
      deploy();
      rmSync(join(engine, "node_modules"), { recursive: true });
      stalePatch();
      setAccount({ ...readAccount(), calls: [] });

      const result = deploy("--render-only");

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain("==> Patches");
      expect(readAccount().calls).toEqual([]);
    });

    it("happy path: patches are on disk at the first wrangler call and applied once; then login, resources, migrations, build, deploy", () => {
      writeFileSync(join(engine, "greeting.txt"), "hello\n");
      writeFileSync(join(patchesDir(), "0001-greeting.patch"), edit("greeting.txt", "hello", "hello, patched"));

      const result = deployWith({ FAKE_PROBE_FILE: join(engine, "greeting.txt") });

      const out = result.stdout;
      expect(result.stdout.match(/^\s*applied: patches\/0001-greeting\.patch$/gm)).toHaveLength(1);
      expect(out.match(/^==> Patches$/gm)).toHaveLength(1);
      const order = [
        "==> Patches",
        "applied: patches/0001-greeting.patch",
        "==> Checking Cloudflare login",
        "==> Cloudflare resources",
        "==> Applying D1 migrations",
        "==> Building",
        "==> Deploying",
      ].map((marker) => ({ marker, at: out.indexOf(marker) }));
      for (const { marker, at } of order) expect(at, `${marker} is in the output`).toBeGreaterThanOrEqual(0);
      const positions = order.map((entry) => entry.at);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));

      const state = readAccount();
      expect(state.calls[0]).toBe("whoami --json");
      const indexOf = (prefix: string) => state.calls.findIndex((call) => call.startsWith(prefix));
      const sequence = [indexOf("whoami"), indexOf("d1 list"), indexOf("kv namespace list"), indexOf("d1 migrations apply"), indexOf("deploy")];
      expect(sequence.every((index) => index >= 0)).toBe(true);
      expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
      // Every wrangler call, the very first included, saw the patched file.
      expect(state.probes).toHaveLength(state.calls.length);
      expect(new Set(state.probes)).toEqual(new Set(["hello, patched"]));
    });
  });

  it("keeps the saved state out of git", () => {
    deploy();

    const saved = JSON.parse(readFileSync(join(checkout, "splitmind.local.json"), "utf8")) as { origin: string };
    expect(saved.origin).toBe("https://splitmind.fake-subdomain.workers.dev");
    const ignored = spawnSync("git", ["check-ignore", "-q", "--no-index", "splitmind.local.json"], { cwd: repo });
    expect(ignored.status).toBe(0);
  });

  it("refuses an origin with a path", () => {
    const result = deploy("--origin", "https://connector.example.com/mcp");

    expect(result.status).toBe(2);
    // #213: the shared predicate names the problem and the canonical form (it was a bespoke regex message before).
    expect(result.stderr).toContain("deploy: --origin https://connector.example.com/mcp: not in canonical form; use https://connector.example.com");
    expect(existsSync(join(checkout, "splitmind.local.json"))).toBe(false);
    expect(readAccount().calls).toEqual([]);
  });

  it("will not reuse state saved for a different Worker name", () => {
    deploy();

    const result = deploy("--name", "splitmind-dry-run");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('splitmind.local.json is for Worker "splitmind"');
  });
});

describe("staleDependencies (#150)", () => {
  let engineDir: string;

  beforeEach(() => {
    engineDir = mkdtempSync(join(tmpdir(), "splitmind-stale-deps-"));
  });
  afterEach(() => {
    rmSync(engineDir, { recursive: true, force: true });
  });

  interface Manifest {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  }
  const writeManifest = (manifest: Manifest) => writeFileSync(join(engineDir, "package.json"), JSON.stringify({ name: "engine", ...manifest }));
  const writeLock = (packages: Record<string, { version: string; optional?: boolean }>) =>
    writeFileSync(
      join(engineDir, "package-lock.json"),
      JSON.stringify({ name: "engine", lockfileVersion: 3, packages: { "": { name: "engine" }, ...packages } }),
    );
  const installed = (name: string, version: string) => {
    mkdirSync(join(engineDir, "node_modules", name), { recursive: true });
    writeFileSync(join(engineDir, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
  };

  it("D1: returns [] when every direct dependency is installed at its lockfile version", () => {
    writeManifest({ dependencies: { hono: "^4.0.0", zod: "^3.0.0" } });
    writeLock({ "node_modules/hono": { version: "4.6.3" }, "node_modules/zod": { version: "3.23.8" } });
    installed("hono", "4.6.3");
    installed("zod", "3.23.8");

    expect(staleDependencies(engineDir)).toEqual([]);
  });

  it("D1: a transitive package that is not installed is not reported (only direct dependencies count)", () => {
    writeManifest({ dependencies: { hono: "^4.0.0" } });
    writeLock({ "node_modules/hono": { version: "4.6.3" }, "node_modules/left-pad": { version: "1.3.0" } });
    installed("hono", "4.6.3");

    expect(staleDependencies(engineDir)).toEqual([]);
  });

  it("D2: a locked dependency that is not installed is reported by name", () => {
    writeManifest({ dependencies: { hono: "^4.0.0", graphql: "^16.0.0" } });
    writeLock({ "node_modules/hono": { version: "4.6.3" }, "node_modules/graphql": { version: "16.9.0" } });
    installed("hono", "4.6.3");

    expect(staleDependencies(engineDir)).toEqual(["graphql"]);
  });

  it("D2: a node_modules directory that does not exist at all reports every locked direct dependency", () => {
    writeManifest({ dependencies: { hono: "^4.0.0", graphql: "^16.0.0" } });
    writeLock({ "node_modules/hono": { version: "4.6.3" }, "node_modules/graphql": { version: "16.9.0" } });

    expect(staleDependencies(engineDir)).toEqual(["graphql", "hono"]);
  });

  it("D2: a package directory with no package.json counts as not installed", () => {
    writeManifest({ dependencies: { graphql: "^16.0.0" } });
    writeLock({ "node_modules/graphql": { version: "16.9.0" } });
    mkdirSync(join(engineDir, "node_modules/graphql"), { recursive: true });

    expect(staleDependencies(engineDir)).toEqual(["graphql"]);
  });

  it("D3: an installed version that differs from the lockfile is reported, older or newer", () => {
    writeManifest({ dependencies: { hono: "^4.0.0", zod: "^3.0.0", ok: "^1.0.0" } });
    writeLock({
      "node_modules/hono": { version: "4.6.3" },
      "node_modules/zod": { version: "3.23.8" },
      "node_modules/ok": { version: "1.0.0" },
    });
    installed("hono", "4.5.0");
    installed("zod", "3.24.0");
    installed("ok", "1.0.0");

    expect(staleDependencies(engineDir)).toEqual(["hono", "zod"]);
  });

  it("D3: versions are compared exactly, not by prefix", () => {
    writeManifest({ dependencies: { hono: "^4.0.0" } });
    writeLock({ "node_modules/hono": { version: "4.6.3" } });
    installed("hono", "4.6.30");

    expect(staleDependencies(engineDir)).toEqual(["hono"]);
  });

  it("D4: a scoped dependency is looked up under node_modules/@scope/name", () => {
    writeManifest({ dependencies: { "@scope/x": "^1.0.0", "@scope/y": "^2.0.0" } });
    writeLock({ "node_modules/@scope/x": { version: "1.2.3" }, "node_modules/@scope/y": { version: "2.0.0" } });
    installed("@scope/x", "1.2.3");

    expect(staleDependencies(engineDir)).toEqual(["@scope/y"]);

    installed("@scope/y", "2.0.0");
    expect(staleDependencies(engineDir)).toEqual([]);

    installed("@scope/x", "1.0.0");
    expect(staleDependencies(engineDir)).toEqual(["@scope/x"]);
  });

  it("D5: an optional dependency that is not installed is not reported", () => {
    writeManifest({ dependencies: { hono: "^4.0.0" }, optionalDependencies: { "@rollup/rollup-darwin-arm64": "^4.0.0" } });
    writeLock({
      "node_modules/hono": { version: "4.6.3" },
      "node_modules/@rollup/rollup-darwin-arm64": { version: "4.24.0", optional: true },
    });
    installed("hono", "4.6.3");

    expect(staleDependencies(engineDir)).toEqual([]);
  });

  it("D5: an optional dependency that is installed at a different version is still reported", () => {
    writeManifest({ optionalDependencies: { fsevents: "^2.0.0" } });
    writeLock({ "node_modules/fsevents": { version: "2.3.3", optional: true } });
    installed("fsevents", "2.3.0");

    expect(staleDependencies(engineDir)).toEqual(["fsevents"]);
  });

  it("D5: a missing dependency whose lockfile entry is not optional is reported even if another is optional", () => {
    writeManifest({ dependencies: { graphql: "^16.0.0" }, optionalDependencies: { fsevents: "^2.0.0" } });
    writeLock({ "node_modules/graphql": { version: "16.9.0" }, "node_modules/fsevents": { version: "2.3.3", optional: true } });

    expect(staleDependencies(engineDir)).toEqual(["graphql"]);
  });

  it("D5: a direct dependency with no lockfile entry is skipped", () => {
    writeManifest({ dependencies: { hono: "^4.0.0", unlocked: "^1.0.0" } });
    writeLock({ "node_modules/hono": { version: "4.6.3" } });
    installed("hono", "4.6.3");

    expect(staleDependencies(engineDir)).toEqual([]);
  });

  it("D6: no package-lock.json returns [] and does not block", () => {
    writeManifest({ dependencies: { hono: "^4.0.0" } });

    expect(staleDependencies(engineDir)).toEqual([]);
  });

  it("D6: an unreadable package-lock.json (not JSON) returns []", () => {
    writeManifest({ dependencies: { hono: "^4.0.0" } });
    writeFileSync(join(engineDir, "package-lock.json"), "{ not json");

    expect(staleDependencies(engineDir)).toEqual([]);
  });

  it("D6: a package-lock.json that is a directory (unreadable) returns []", () => {
    writeManifest({ dependencies: { hono: "^4.0.0" } });
    mkdirSync(join(engineDir, "package-lock.json"));

    expect(staleDependencies(engineDir)).toEqual([]);
  });

  it("D7: names come back sorted, whatever order the manifest and lockfile list them in", () => {
    writeManifest({ dependencies: { zeta: "^1.0.0", alpha: "^1.0.0", "@scope/mid": "^1.0.0", mu: "^1.0.0" } });
    writeLock({
      "node_modules/zeta": { version: "1.0.0" },
      "node_modules/alpha": { version: "1.0.0" },
      "node_modules/@scope/mid": { version: "1.0.0" },
      "node_modules/mu": { version: "1.0.0" },
    });

    const names = staleDependencies(engineDir);
    expect(names).toEqual(["@scope/mid", "alpha", "mu", "zeta"]);
    expect(names).toEqual([...names].sort());
  });

  it("D7: devDependencies are included, and a name in more than one group is reported once", () => {
    writeManifest({
      dependencies: { hono: "^4.0.0" },
      devDependencies: { vitest: "^2.0.0", hono: "^4.0.0" },
    });
    writeLock({ "node_modules/hono": { version: "4.6.3" }, "node_modules/vitest": { version: "2.1.0" } });
    installed("hono", "4.6.3");

    expect(staleDependencies(engineDir)).toEqual(["vitest"]);
  });

  it("D7: a stale dependency in each of the three groups is reported", () => {
    writeManifest({
      dependencies: { d: "^1.0.0" },
      devDependencies: { a: "^1.0.0" },
      optionalDependencies: { o: "^1.0.0" },
    });
    writeLock({ "node_modules/d": { version: "1.0.0" }, "node_modules/a": { version: "1.0.0" }, "node_modules/o": { version: "1.0.0" } });
    installed("o", "0.9.0");

    expect(staleDependencies(engineDir)).toEqual(["a", "d", "o"]);
  });

  describe("entries that are not registry installs (#158)", () => {
    const writeRawLock = (packages: Record<string, unknown>) =>
      writeFileSync(
        join(engineDir, "package-lock.json"),
        JSON.stringify({ name: "engine", lockfileVersion: 3, packages: { "": { name: "engine" }, ...packages } }),
      );

    it("R1: a link: dependency (lockfile entry has link: true and no version) is not reported, even though node_modules holds the target's version", () => {
      writeManifest({ dependencies: { "local-lib": "link:../local-lib", hono: "^4.0.0" } });
      writeRawLock({
        "node_modules/local-lib": { resolved: "../local-lib", link: true },
        "node_modules/hono": { version: "4.6.3" },
      });
      installed("local-lib", "0.0.1");
      installed("hono", "4.6.3");

      expect(staleDependencies(engineDir)).toEqual([]);
    });

    it("R1: an entry with link: true is skipped even if it carries a version that differs from the installed one", () => {
      writeManifest({ dependencies: { "local-lib": "file:../local-lib" } });
      writeRawLock({ "node_modules/local-lib": { resolved: "../local-lib", link: true, version: "9.9.9" } });
      installed("local-lib", "0.0.1");

      expect(staleDependencies(engineDir)).toEqual([]);
    });

    it("R1: a link: dependency that is not installed at all is not reported either", () => {
      writeManifest({ dependencies: { "local-lib": "link:../local-lib" } });
      writeRawLock({ "node_modules/local-lib": { resolved: "../local-lib", link: true } });

      expect(staleDependencies(engineDir)).toEqual([]);
    });

    it("R1: an entry with no version (and no link flag) is skipped", () => {
      writeManifest({ dependencies: { "ws-pkg": "workspace:*" } });
      writeRawLock({ "node_modules/ws-pkg": { resolved: "packages/ws-pkg" } });
      installed("ws-pkg", "1.0.0");

      expect(staleDependencies(engineDir)).toEqual([]);
    });

    it("R1: skipping link entries does not hide a genuinely stale registry dependency next to them", () => {
      writeManifest({ dependencies: { "local-lib": "link:../local-lib", hono: "^4.0.0" } });
      writeRawLock({
        "node_modules/local-lib": { resolved: "../local-lib", link: true },
        "node_modules/hono": { version: "4.6.3" },
      });
      installed("local-lib", "0.0.1");
      installed("hono", "4.5.0");

      expect(staleDependencies(engineDir)).toEqual(["hono"]);
    });

    it("R1: an npm: alias dependency whose installed version matches the lockfile is not reported", () => {
      writeManifest({ dependencies: { aliased: "npm:real-package@^2.0.0" } });
      writeRawLock({ "node_modules/aliased": { name: "real-package", version: "2.3.4" } });
      mkdirSync(join(engineDir, "node_modules/aliased"), { recursive: true });
      writeFileSync(join(engineDir, "node_modules/aliased/package.json"), JSON.stringify({ name: "real-package", version: "2.3.4" }));

      expect(staleDependencies(engineDir)).toEqual([]);
    });

    it("R1: an npm: alias dependency whose installed version differs is still reported under the alias name", () => {
      writeManifest({ dependencies: { aliased: "npm:real-package@^2.0.0" } });
      writeRawLock({ "node_modules/aliased": { name: "real-package", version: "2.3.4" } });
      mkdirSync(join(engineDir, "node_modules/aliased"), { recursive: true });
      writeFileSync(join(engineDir, "node_modules/aliased/package.json"), JSON.stringify({ name: "real-package", version: "2.0.0" }));

      expect(staleDependencies(engineDir)).toEqual(["aliased"]);
    });
  });
});

describe("staleDependenciesMessage (#150)", () => {
  const prefix = "vendor/open-connector dependencies are out of date";
  const suffix = "run scripts/bootstrap.sh, then deploy again";

  it("D8: names up to five are all listed, with no 'more'", () => {
    expect(staleDependenciesMessage(["graphql"])).toBe(`${prefix} (graphql); ${suffix}`);
    expect(staleDependenciesMessage(["a", "b", "c", "d", "e"])).toBe(`${prefix} (a, b, c, d, e); ${suffix}`);
  });

  it("D8: six names list the first five and say 'and 1 more'", () => {
    expect(staleDependenciesMessage(["a", "b", "c", "d", "e", "f"])).toBe(`${prefix} (a, b, c, d, e and 1 more); ${suffix}`);
  });

  it("D8: many names list the first five and count the rest", () => {
    const names = Array.from({ length: 12 }, (_, index) => `pkg${index}`);
    expect(staleDependenciesMessage(names)).toBe(`${prefix} (pkg0, pkg1, pkg2, pkg3, pkg4 and 7 more); ${suffix}`);
  });

  it("D8: scoped names are printed as they are", () => {
    expect(staleDependenciesMessage(["@scope/x", "graphql"])).toBe(`${prefix} (@scope/x, graphql); ${suffix}`);
  });
});

/** Parses JSONC: drops // and /* *\/ comments outside strings, and trailing commas. */
function parseJsonc(text: string): Record<string, unknown> {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === "\\") out += text[++i];
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (char === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else {
      out += char;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
}

// #83. What a deploy publishes at <origin>/version.json, and the refusal to deploy a tree that isn't committed.
describe("version.json and the clean-tree check (#83)", { timeout: 30_000 }, () => {
  const versionPath = () => join(engine, "dist/web/version.json");
  const readVersion = () => JSON.parse(readFileSync(versionPath(), "utf8")) as {
    splitmind: { commit: string; dirty: boolean };
    openconnector: { version: string; commit: string };
    patches: { name: string; sha256: string }[];
    builtAt: string;
  };
  const edit = (file: string, from: string, to: string) =>
    [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1 +1 @@", `-${from}`, `+${to}`, ""].join("\n");
  const hint = "commit or stash them, or pass --allow-dirty";
  const dirtyTree = () => writeFileSync(join(checkout, "notes.txt"), "scratch\n");
  const settle = () => commitSuperproject(checkout, "settle");
  const keys = (value: object) => Object.keys(value).sort();

  describe("V3: the file is written into the web build output on every build path", () => {
    it("--dry-run writes version.json next to the setup page, with the documented fields", () => {
      writeFileSync(join(engine, "greeting.txt"), "hello\n");
      // The engine sits past the commit the checkout pins, as it does after bootstrap.
      git(engine, "add", "-A");
      git(engine, "commit", "-q", "-m", "local baseline");
      mkdirSync(join(checkout, "patches"));
      writeFileSync(join(checkout, "patches/0002-second.patch"), edit("greeting.txt", "hello, patched", "hello, twice"));
      writeFileSync(join(checkout, "patches/0001-first.patch"), edit("greeting.txt", "hello", "hello, patched"));
      const before = Date.now();

      const result = deploy("--dry-run");

      expect(result.status).toBe(0);
      expect(existsSync(join(engine, "dist/web/setup/index.html"))).toBe(true);
      const info = readVersion();
      expect(keys(info)).toEqual(["builtAt", "openconnector", "patches", "splitmind"]);
      expect(keys(info.splitmind)).toEqual(["commit", "dirty"]);
      expect(keys(info.openconnector)).toEqual(["commit", "version"]);
      expect(info.splitmind).toEqual({ commit: git(checkout, "rev-parse", "HEAD"), dirty: false });
      expect(info.openconnector).toEqual({ version: "1.9.2", commit: engineGitlink });
      // The pin is reported, not the engine's own (later) HEAD.
      expect(git(engine, "rev-parse", "HEAD")).not.toBe(engineGitlink);
      expect(info.patches).toEqual(
        ["0001-first.patch", "0002-second.patch"].map((name) => ({
          name,
          sha256: createHash("sha256").update(readFileSync(join(checkout, "patches", name))).digest("hex"),
        })),
      );
      expect(info.builtAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(Date.parse(info.builtAt)).toBeGreaterThanOrEqual(before - 1000);
      expect(Date.parse(info.builtAt)).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it("--dry-run makes only the one `deploy --dry-run` wrangler call", () => {
      const result = deploy("--dry-run");

      expect(result.status).toBe(0);
      const calls = readAccount().calls;
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/^deploy .*--dry-run/);
      expect(existsSync(versionPath())).toBe(true);
    });

    it("--dry-run on a dirty tree is not refused, and records dirty: true", () => {
      dirtyTree();

      const result = deployAsIs({}, "--dry-run");

      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain("--allow-dirty");
      expect(readVersion().splitmind.dirty).toBe(true);
      expect(readVersion().splitmind.commit).toBe(git(checkout, "rev-parse", "HEAD"));
      expect(readAccount().calls).toHaveLength(1);
    });

    it("a real deploy writes it too, and the second build pass keeps it", () => {
      const result = deploy();

      // Stops at the secrets prompt, after both builds and deploys.
      expect(result.status).toBe(1);
      expect(readAccount().calls.filter((call) => call.startsWith("deploy"))).toHaveLength(2);
      const info = readVersion();
      expect(info.splitmind).toEqual({ commit: git(checkout, "rev-parse", "HEAD"), dirty: false });
      expect(info.openconnector.commit).toBe(engineGitlink);
    });

    it("version.json stays parseable and fresh across two dry runs", () => {
      deploy("--dry-run");
      const first = readVersion();

      const second = deploy("--dry-run");

      expect(second.status).toBe(0);
      expect(readVersion().splitmind).toEqual(first.splitmind);
      expect(Date.parse(readVersion().builtAt)).toBeGreaterThanOrEqual(Date.parse(first.builtAt));
    });
  });

  describe("V4: a real deploy refuses a dirty tree", () => {
    it("an untracked file: exit non-zero, names the file and the hint, and the account is never touched", () => {
      dirtyTree();

      const result = deployAsIs({});

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("notes.txt");
      expect(result.stderr).toContain(hint);
      expect(readAccount().calls).toEqual([]);
      expect(existsSync(join(checkout, "splitmind.local.json"))).toBe(false);
      expect(existsSync(join(engine, "wrangler.local.jsonc"))).toBe(false);
      expect(result.stdout).not.toContain("==> Checking Cloudflare login");
      expect(result.stdout).not.toContain("==> Cloudflare resources");
    });

    it("a modified tracked file: refused, naming it", () => {
      writeFileSync(join(checkout, "wrangler.template.jsonc"), `${readFileSync(join(checkout, "wrangler.template.jsonc"), "utf8")}\n// local edit\n`);

      const result = deployAsIs({});

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("wrangler.template.jsonc");
      expect(result.stderr).toContain(hint);
      expect(readAccount().calls).toEqual([]);
    });

    it("a staged but uncommitted file: refused", () => {
      dirtyTree();
      git(checkout, "add", "notes.txt");

      const result = deployAsIs({});

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(hint);
      expect(readAccount().calls).toEqual([]);
    });

    it("with many dirty files it names the first few, not all of them", () => {
      for (let n = 1; n <= 20; n++) writeFileSync(join(checkout, `scratch-${String(n).padStart(2, "0")}.txt`), "x\n");

      const result = deployAsIs({});

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("scratch-01.txt");
      expect(result.stderr).not.toContain("scratch-20.txt");
      expect(result.stderr).toContain(hint);
      expect(readAccount().calls).toEqual([]);
    });

    it("--allow-dirty goes ahead: wrangler is called, nothing is refused, and the file records dirty: true", () => {
      dirtyTree();

      const result = deployAsIs({}, "--allow-dirty");

      expect(result.stderr).not.toContain(hint);
      expect(result.stderr).not.toMatch(/unknown option|allow-dirty/i);
      const calls = readAccount().calls;
      expect(calls[0]).toBe("whoami --json");
      expect(calls.some((call) => call.startsWith("deploy"))).toBe(true);
      expect(readVersion().splitmind.dirty).toBe(true);
      expect(readVersion().splitmind.commit).toBe(git(checkout, "rev-parse", "HEAD"));
    });

    it("--allow-dirty on a clean tree still records dirty: false", () => {
      settle();

      deployAsIs({}, "--allow-dirty");

      expect(readVersion().splitmind.dirty).toBe(false);
    });

    it("--allow-dirty works with --dry-run too", () => {
      dirtyTree();

      const result = deployAsIs({}, "--dry-run", "--allow-dirty");

      expect(result.status).toBe(0);
      expect(readVersion().splitmind.dirty).toBe(true);
    });

    it("--render-only is not refused on a dirty tree", () => {
      deploy();
      dirtyTree();
      setAccount({ ...readAccount(), calls: [] });

      const result = deployAsIs({}, "--render-only");

      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain(hint);
    });

    it("the engine being modified, patched or ahead of its pin does not count as dirty", () => {
      settle();
      writeFileSync(join(engine, "greeting.txt"), "hello\n");
      writeFileSync(join(engine, "package.json"), `${readFileSync(join(engine, "package.json"), "utf8")}\n`);
      git(engine, "add", "-A");
      git(engine, "commit", "-q", "-m", "local baseline");
      writeFileSync(join(engine, "package.json"), `${readFileSync(join(engine, "package.json"), "utf8")}\n`);
      expect(git(checkout, "status", "--porcelain")).toBe(" M vendor/open-connector");

      const result = deployAsIs({});

      expect(result.stderr).not.toContain(hint);
      expect(readAccount().calls[0]).toBe("whoami --json");
      expect(readVersion().splitmind.dirty).toBe(false);
      expect(readVersion().openconnector.commit).toBe(engineGitlink);
    });

    it("an untracked .spec-*.md does not count", () => {
      settle();
      writeFileSync(join(checkout, ".spec-83.md"), "spec\n");

      const result = deployAsIs({});

      expect(result.stderr).not.toContain(hint);
      expect(readAccount().calls[0]).toBe("whoami --json");
    });

    it("a re-run is not refused for the saved state or rendered config its own first run left behind", () => {
      deploy();
      expect(existsSync(join(checkout, "splitmind.local.json"))).toBe(true);
      setAccount({ ...readAccount(), calls: [] });

      const result = deployAsIs({});

      expect(result.stderr).not.toContain(hint);
      expect(readAccount().calls[0]).toBe("whoami --json");
    });

    it("a folder that is not a git repo is treated as dirty: refused (R3 wording), and the account is never touched", () => {
      rmSync(join(checkout, ".git"), { recursive: true, force: true });

      const result = deployAsIs({});

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        "deploy: not a git repository, or it has no commits yet; pass --allow-dirty to deploy anyway",
      );
      // Nothing to commit or stash in a folder that is not a repository.
      expect(result.stderr).not.toContain("commit or stash");
      expect(readAccount().calls).toEqual([]);
    });

    it("a folder that is not a git repo deploys with --allow-dirty, recording commit unknown and dirty: true", () => {
      rmSync(join(checkout, ".git"), { recursive: true, force: true });

      deployAsIs({}, "--allow-dirty");

      expect(readAccount().calls[0]).toBe("whoami --json");
      expect(readVersion().splitmind).toEqual({ commit: "unknown", dirty: true });
    });

    it("--help lists --allow-dirty", () => {
      const result = deployAsIs({}, "--help");

      expect(result.status).toBe(0);
      expect(result.stdout).toContain("--allow-dirty");
    });
  });

  // Slice D of the 1126 follow-ups (#167.1 to #167.4).
  describe("dirty-tree check follow-ups (#167)", () => {
    // The paths named in "uncommitted changes in the SplitMind tree (a, b and 3 more); commit or stash ...".
    const namedPaths = (stderr: string) => {
      const match = stderr.match(/uncommitted changes in the SplitMind tree \((.*?)\); commit or stash/);
      return match ? match[1]!.split(", ") : undefined;
    };

    describe("D1: a working-tree-only rename (porcelain Y = R)", () => {
      it("is dirty, and the message names the paths cleanly (no mangled fragments)", () => {
        writeFileSync(join(checkout, "renamed-from.txt"), "some content\nthat is long enough\nfor rename detection\n");
        settle();
        renameSync(join(checkout, "renamed-from.txt"), join(checkout, "renamed-to.txt"));
        git(checkout, "add", "-N", "renamed-to.txt");
        // Oracle: git itself reports a rename in the work tree column.
        expect(git(checkout, "status", "--porcelain")).toBe(" R renamed-from.txt -> renamed-to.txt");

        const result = deployAsIs({});

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(hint);
        expect(readAccount().calls).toEqual([]);
        const named = namedPaths(result.stderr);
        expect(named, result.stderr).toBeDefined();
        // Each item is a real path, or a clean "old -> new"; never the old path with its first three characters cut off.
        for (const item of named!) {
          expect(["renamed-to.txt", "renamed-from.txt", "renamed-from.txt -> renamed-to.txt"]).toContain(item);
        }
        expect(named!.some((item) => item.includes("renamed-to.txt"))).toBe(true);
      });

      it("version.json records dirty: true for it on a dry run", () => {
        writeFileSync(join(checkout, "renamed-from.txt"), "some content\nthat is long enough\nfor rename detection\n");
        settle();
        renameSync(join(checkout, "renamed-from.txt"), join(checkout, "renamed-to.txt"));
        git(checkout, "add", "-N", "renamed-to.txt");

        const result = deployAsIs({}, "--dry-run");

        expect(result.status).toBe(0);
        expect(readVersion().splitmind.dirty).toBe(true);
      });

      it("a staged rename (X = R) still names the new path once, cleanly", () => {
        writeFileSync(join(checkout, "renamed-from.txt"), "some content\nthat is long enough\nfor rename detection\n");
        settle();
        git(checkout, "mv", "renamed-from.txt", "renamed-to.txt");

        const result = deployAsIs({});

        expect(result.status).not.toBe(0);
        const named = namedPaths(result.stderr);
        expect(named, result.stderr).toBeDefined();
        for (const item of named!) {
          expect(["renamed-to.txt", "renamed-from.txt", "renamed-from.txt -> renamed-to.txt"]).toContain(item);
        }
      });
    });

    describe("D2: the .spec-*.md exclusion covers untracked entries only", () => {
      it("a tracked, modified .spec-x.md makes the tree dirty, and the message names it", () => {
        writeFileSync(join(checkout, ".spec-x.md"), "spec\n");
        settle();
        expect(git(checkout, "ls-files", ".spec-x.md")).toBe(".spec-x.md");
        writeFileSync(join(checkout, ".spec-x.md"), "spec, edited\n");

        const result = deployAsIs({});

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(".spec-x.md");
        expect(result.stderr).toContain(hint);
        expect(readAccount().calls).toEqual([]);
      });

      it("a tracked .spec-x.md that was deleted makes the tree dirty", () => {
        writeFileSync(join(checkout, ".spec-x.md"), "spec\n");
        settle();
        rmSync(join(checkout, ".spec-x.md"));

        const result = deployAsIs({});

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(".spec-x.md");
        expect(readAccount().calls).toEqual([]);
      });

      it("a newly staged .spec-y.md (tracked in the index) makes the tree dirty", () => {
        settle();
        writeFileSync(join(checkout, ".spec-y.md"), "spec\n");
        git(checkout, "add", ".spec-y.md");

        const result = deployAsIs({});

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(".spec-y.md");
        expect(readAccount().calls).toEqual([]);
      });

      it("records dirty: true in version.json for a tracked, modified .spec-x.md", () => {
        writeFileSync(join(checkout, ".spec-x.md"), "spec\n");
        settle();
        writeFileSync(join(checkout, ".spec-x.md"), "spec, edited\n");

        const result = deployAsIs({}, "--dry-run");

        expect(result.status).toBe(0);
        expect(readVersion().splitmind.dirty).toBe(true);
      });

      it("still ignores an untracked .spec-*.md, at the top level and in a subfolder, even beside a tracked clean one", () => {
        writeFileSync(join(checkout, ".spec-x.md"), "spec\n");
        settle();
        writeFileSync(join(checkout, ".spec-new.md"), "untracked\n");
        mkdirSync(join(checkout, "notes"));
        writeFileSync(join(checkout, "notes/.spec-deep.md"), "untracked\n");

        const result = deployAsIs({});

        expect(result.stderr).not.toContain(hint);
        expect(readAccount().calls[0]).toBe("whoami --json");
      });
    });

    describe("R3: dirtyTreeMessage", () => {
      it("an unreadable repo (not a repository, or no commits yet) gets exactly the pass-the-flag hint", () => {
        expect(dirtyTreeMessage({ kind: "unreadable" })).toBe(
          "not a git repository, or it has no commits yet; pass --allow-dirty to deploy anyway",
        );
      });

      it("an unreadable repo is not told to commit or stash", () => {
        expect(dirtyTreeMessage({ kind: "unreadable" })).not.toMatch(/commit or stash/);
      });

      it("the dirty-paths message is unchanged", () => {
        expect(dirtyTreeMessage({ kind: "readable", head: "abc", dirtyPaths: ["a.txt", "b/c.txt"] })).toBe(
          "uncommitted changes in the SplitMind tree (a.txt, b/c.txt); commit or stash them, or pass --allow-dirty",
        );
        expect(
          dirtyTreeMessage({ kind: "readable", head: "abc", dirtyPaths: ["1", "2", "3", "4", "5", "6", "7"] }),
        ).toBe("uncommitted changes in the SplitMind tree (1, 2, 3, 4, 5 and 2 more); commit or stash them, or pass --allow-dirty");
      });
    });

    describe("D3: no commits, or not a git repository", () => {
      const sentence = "not a git repository, or it has no commits yet";

      it("a repo with no commits is refused with that sentence, not an empty or file list", () => {
        rmSync(join(checkout, ".git"), { recursive: true, force: true });
        git(checkout, "init", "-q");

        const result = deployAsIs({});

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(sentence);
        expect(result.stderr).not.toContain("uncommitted changes in the SplitMind tree");
        expect(result.stderr).not.toContain("()");
        expect(readAccount().calls).toEqual([]);
      });

      it("a folder that is not a git repository is refused with that sentence", () => {
        rmSync(join(checkout, ".git"), { recursive: true, force: true });

        const result = deployAsIs({});

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(sentence);
        expect(result.stderr).not.toContain("uncommitted changes in the SplitMind tree");
        expect(result.stderr).not.toContain("()");
        expect(readAccount().calls).toEqual([]);
      });

      it("a repo with commits and a dirty tree still gets the uncommitted-changes message", () => {
        dirtyTree();

        const result = deployAsIs({});

        expect(result.stderr).toContain("uncommitted changes in the SplitMind tree (notes.txt)");
        expect(result.stderr).not.toContain(sentence);
      });

      it("a clean repo is not told it has no commits", () => {
        settle();

        const result = deployAsIs({});

        expect(result.stderr).not.toContain(sentence);
        expect(readAccount().calls[0]).toBe("whoami --json");
      });

      it("a repo with no commits deploys with --allow-dirty, recording commit unknown and dirty: true", () => {
        rmSync(join(checkout, ".git"), { recursive: true, force: true });
        git(checkout, "init", "-q");

        deployAsIs({}, "--allow-dirty");

        expect(readAccount().calls[0]).toBe("whoami --json");
        expect(readVersion().splitmind).toEqual({ commit: "unknown", dirty: true });
      });
    });

    // D4. There is no injectable git runner, and none is needed: deploy.ts starts `git` by name, so a counting `git`
    // placed first on PATH (it logs its arguments, then runs the real git) sees every call at the process boundary.
    describe("D4: one `git status` per deploy, the result reused", () => {
      const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

      // Runs the deploy with the counting shim first on PATH. Returns the result and the number of `git status` calls.
      function withStatusCount(args: string[], prepare: (() => void) | undefined = undefined) {
        const shimDir = join(dir, "git-shim");
        const log = join(dir, "git-calls.log");
        mkdirSync(shimDir, { recursive: true });
        writeFileSync(log, "");
        writeFileSync(join(shimDir, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${realGit}" "$@"\n`);
        chmodSync(join(shimDir, "git"), 0o755);
        prepare?.();
        const result = deployAsIs({ PATH: `${shimDir}:${process.env.PATH}` }, ...args);
        const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
        // `git status ...` or `git -C <dir> status ...`.
        const statusCalls = lines.filter((line) => {
          const words = line.split(" ");
          return words[0] === "status" || (words[0] === "-C" && words[2] === "status");
        });
        return { result, statusCalls, lines };
      }

      it("the shim sees git at all (guard against a vacuous count)", () => {
        const { lines } = withStatusCount(["--dry-run"], () => settle());

        expect(lines.length).toBeGreaterThan(0);
      });

      it("a deploy that goes ahead runs git status exactly once", () => {
        const { result, statusCalls } = withStatusCount([], () => settle());

        expect(readAccount().calls[0]).toBe("whoami --json");
        expect(result.stderr).not.toContain(hint);
        expect(statusCalls).toHaveLength(1);
        // And the reused result still lands in version.json.
        expect(readVersion().splitmind).toEqual({ commit: git(checkout, "rev-parse", "HEAD"), dirty: false });
      });

      it("a refused (dirty) deploy runs git status exactly once, and still names the file", () => {
        const { result, statusCalls } = withStatusCount([], dirtyTree);

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("notes.txt");
        expect(result.stderr).toContain(hint);
        expect(statusCalls).toHaveLength(1);
      });

      it("--allow-dirty on a dirty tree runs git status exactly once, and records dirty: true", () => {
        const { statusCalls } = withStatusCount(["--allow-dirty"], dirtyTree);

        expect(statusCalls).toHaveLength(1);
        expect(readVersion().splitmind.dirty).toBe(true);
      });

      it("--dry-run runs git status exactly once", () => {
        const { result, statusCalls } = withStatusCount(["--dry-run"], () => settle());

        expect(result.status).toBe(0);
        expect(statusCalls).toHaveLength(1);
        expect(readVersion().splitmind.dirty).toBe(false);
      });
    });
  });

  describe("V5: nothing private is published", () => {
    it("holds no origin, worker name, resource id, account id, secret, token, user or host", () => {
      const shortKey = Buffer.from("sixteen byte key").toString("base64");
      const env = {
        SPLITMIND_ADMIN_TOKEN: adminToken,
        // Refused as too short, which stops the run after the build: version.json is written by then.
        SPLITMIND_ENCRYPTION_KEY: shortKey,
        CLOUDFLARE_API_TOKEN: "dummy-cloudflare-api-token-4c1e9a",
        CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        MY_SERVICE_SECRET: "dummy-service-secret-77d2f0",
        GITHUB_TOKEN: "dummy-github-token-91ab33",
        OAUTH_CLIENT_SECRET: "dummy-oauth-client-secret-5e5e5e",
      };

      const result = deployWith(env, "--name", "very-private-worker", "--origin", "https://connector.private-origin.test");

      expect(result.stderr).toContain("SPLITMIND_ENCRYPTION_KEY must be exactly 32 bytes in base64");
      const text = readFileSync(versionPath(), "utf8");
      expect(keys(JSON.parse(text) as object)).toEqual(["builtAt", "openconnector", "patches", "splitmind"]);
      const forbidden = [
        "very-private-worker",
        "private-origin.test",
        "https://",
        "d1-id-",
        "kv-id-",
        "fake-subdomain",
        adminToken,
        encryptionKey,
        shortKey,
        checkout,
        dir,
        tmpdir(),
        ...Object.values(env),
        // Every other value in the environment the script ran in.
        ...Object.values(process.env).filter((value): value is string => typeof value === "string" && value.length >= 16),
      ];
      for (const value of forbidden) expect(text, `version.json must not contain ${value.slice(0, 12)}...`).not.toContain(value);
      const person = userInfo().username;
      if (person.length >= 5 && !/^[0-9a-f]+$/.test(person)) expect(text).not.toContain(person);
      const host = hostname();
      if (host.length >= 5 && !/^[0-9a-f]+$/.test(host)) expect(text).not.toContain(host);
      expect(text).not.toContain("Version Fixture Person");
      expect(text).not.toContain("person@fixture.example");
    });
  });
});

// Interactive runs set this seam (spec #64 decision 8) because spawnSync cannot give the script a TTY. Nothing is typed:
// a put that gets no value on stdin fails in the fake wrangler at once, so the old hidden-prompt path cannot hang.
const INTERACTIVE = { SPLITMIND_TEST_INTERACTIVE: "1" };
// Replaces fetch in the deploy process (NODE_OPTIONS=--import) with a stand-in Worker that answers /health and every
// request scripts/verify-deployment.ts makes the way a correctly configured SplitMind Worker does, so the health check
// and the verify step at the end of a deploy answer at once instead of hitting a made-up workers.dev host.
// Env: FAKE_VERIFY_LOG=<file> appends one JSON line per request ({ method, host, path, auth }, auth being the sha256 of the
// Authorization header or "" when there is none, so the log never holds a token); FAKE_VERIFY_FAIL=no-csp drops the
// setup page's Content-Security-Policy, which fails exactly one verify check; FAKE_HEALTH_DOWN=1 answers /health 503;
// FAKE_VERIFY_THROW=1 makes any request with an Authorization header throw, with that header in the message;
// FAKE_FLAKY_AUTH="<METHOD> <path>:<n>" answers the first n requests to that endpoint 401 unauthorized, as a secret that has
// not propagated yet would, and then answers normally (the counter lives in the deploy process, so it spans both verify runs).
// FAKE_DELETE_FAILS=1 answers every DELETE of a runtime token 500, so verify's "temporary runtime token deleted" check fails.
// FAKE_ANSWERS="<METHOD> <path>=<status>,..." answers every request to those endpoints with that status and errorCode
// "internal", on every run (a per-action status seam; combine it with FAKE_FLAKY_AUTH to mix a 401 with another answer).
// FAKE_THROW_ON_SECOND_RUN=1 makes the second POST /api/runtime-tokens (the second verify run's first authenticated request)
// throw, with its Authorization header in the message, as a dropped connection would (#221).
// Every logged line also carries ts (Date.now()).
const FAKE_WORKER_STUB = `import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
const OFFERED = ["cloudflare_dns", "cloudflare_worker", "gmail", "mail_watch", "netlify", "notion", "slack"];
const RUNTIME = "fake-runtime-token";
let flakySeen = 0;
let tokenPosts = 0;
const reply = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const method = init.method || "GET";
  const auth = new Headers(init.headers || {}).get("authorization") || "";
  const body = init.body === undefined ? "" : String(init.body);
  if (process.env.FAKE_VERIFY_LOG) {
    const hashed = auth ? createHash("sha256").update(auth).digest("hex") : "";
    appendFileSync(process.env.FAKE_VERIFY_LOG, JSON.stringify({ method, host: url.host, path: url.pathname, auth: hashed, ts: Date.now() }) + "\\n");
  }
  // FAKE_VERIFY_THROW=1: a request that carries a credential fails the way fetch does, with the header in the message.
  if (process.env.FAKE_VERIFY_THROW === "1" && auth) throw new TypeError("fetch failed while sending " + auth);
  // A saved origin with a trailing slash makes deploy request //health; a real server serves it, so the stand-in does too (#1493).
  const key = method + " " + (url.pathname.startsWith("//") ? url.pathname.slice(1) : url.pathname);
  if (process.env.FAKE_THROW_ON_SECOND_RUN === "1" && key === "POST /api/runtime-tokens" && ++tokenPosts >= 2) {
    throw new TypeError("fetch failed while sending " + auth);
  }
  if (process.env.FAKE_FLAKY_AUTH) {
    const cut = process.env.FAKE_FLAKY_AUTH.lastIndexOf(":");
    if (key === process.env.FAKE_FLAKY_AUTH.slice(0, cut) && flakySeen++ < Number(process.env.FAKE_FLAKY_AUTH.slice(cut + 1))) {
      return reply(401, { errorCode: "unauthorized" });
    }
  }
  // FAKE_ANSWERS="<METHOD> <path>=<status>,..." answers every request to that endpoint with that status, on every run (#1493).
  if (process.env.FAKE_ANSWERS) {
    for (const entry of process.env.FAKE_ANSWERS.split(",")) {
      const cut = entry.lastIndexOf("=");
      if (key === entry.slice(0, cut)) return reply(Number(entry.slice(cut + 1)), { errorCode: "internal" });
    }
  }
  if (key === "GET /health") {
    return process.env.FAKE_HEALTH_DOWN === "1" ? reply(503, "unavailable") : reply(200, '{"ok":true}\\n');
  }
  if (key === "GET /setup/") {
    const csp = "default-src 'none'; script-src 'self'; frame-ancestors 'none'";
    return new Response("<h1>Connect your accounts</h1>", {
      status: 200,
      headers: { "content-type": "text/html", ...(process.env.FAKE_VERIFY_FAIL === "no-csp" ? {} : { "content-security-policy": csp }) },
    });
  }
  if (key === "GET /privacy/") return new Response("<h1>SplitMind privacy policy</h1>", { status: 200, headers: { "content-type": "text/html" } });
  if (key === "GET /.well-known/oauth-authorization-server") return reply(200, { issuer: url.origin });
  if (key === "POST /oauth/mcp/register") return reply(400, { error: "invalid_client_metadata" });
  if (key === "POST /oauth/mcp/token") {
    const params = new URLSearchParams(body);
    if (params.has("client_assertion")) {
      return reply(401, { error: "invalid_client", error_description: "Client assertions are not supported by this gateway." });
    }
    return reply(401, { error: "invalid_client", error_description: "Client not found" });
  }
  if (key === "GET /oauth/mcp/authorize") {
    return new Response("Invalid client_id", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (key === "POST /mcp" && auth !== "Bearer " + RUNTIME) return reply(401, { error: "invalid_token" });
  if (key === "POST /mcp") {
    const call = JSON.parse(body);
    const code = call.params.arguments.connectionName ? "connection_not_found" : "connection_required";
    const result = { structuredContent: { ok: false, error: { code } } };
    return new Response("event: message\\ndata: " + JSON.stringify({ result, jsonrpc: "2.0", id: 1 }) + "\\n\\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }
  const admin = auth.startsWith("Bearer ") && auth !== "Bearer " + RUNTIME;
  if (key === "GET /api/connections") return admin ? reply(200, []) : reply(401, { errorCode: "unauthorized" });
  if (key === "POST /api/runtime-tokens") return admin ? reply(201, { token: RUNTIME, record: { id: "token-1" } }) : reply(401, { errorCode: "unauthorized" });
  if (method === "DELETE" && url.pathname.startsWith("/api/runtime-tokens/")) {
    return process.env.FAKE_DELETE_FAILS === "1" ? reply(500, { errorCode: "internal" }) : reply(200, { ok: true });
  }
  if (auth !== "Bearer " + RUNTIME) return reply(401, { errorCode: "unauthorized" });
  if (url.pathname.startsWith("/v1/proxy/")) return reply(403, { success: false, errorCode: "proxy_blocked" });
  if (key === "GET /v1/providers") return reply(200, { success: true, data: OFFERED.map((service) => ({ service })) });
  if (key === "POST /v1/actions/github.get_current_user") return reply(404, { success: false, errorCode: "unknown_action" });
  if (url.pathname.startsWith("/v1/actions/gmail.update_") || url.pathname === "/v1/actions/gmail.stop_watch") {
    return reply(400, { success: false, errorCode: "action_blocked" });
  }
  if (key === "POST /v1/actions/notion.search") return reply(400, { success: false, errorCode: "invalid_input" });
  return reply(500, { unexpected: key });
};
`;

const ADMIN = "OOMOL_CONNECT_ADMIN_TOKEN";
const KEY = "OOMOL_CONNECT_ENCRYPTION_KEY";
const KEY_NOTICE =
  "    OOMOL_CONNECT_ENCRYPTION_KEY: generated and stored as a Worker secret (not shown). If it is ever lost, reconnect your accounts; see docs/security.md.";

// A secret scanner-safe stand-in for an existing secret's value.
const existingKey = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 11 + 3) % 256)).toString("base64");

describe("deploy generates its own secrets (#64)", { timeout: 30_000 }, () => {
  // Answers the health check, and (since the deploy ends by running verify) every verify request, at once.
  let healthStub: string;
  beforeEach(() => {
    healthStub = join(dir, "health-stub.mjs");
    writeFileSync(healthStub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}) {
    return deployWith({ NODE_OPTIONS: `--import=${healthStub}`, ...env });
  }

  function puts(): string[] {
    return readAccount()
      .calls.filter((call) => call.startsWith("secret put"))
      .map((call) => call.split(" ")[2]!);
  }

  function seed(secrets: Record<string, string>): void {
    setAccount({ ...readAccount(), secrets: Object.keys(secrets), secretValues: { ...secrets } });
  }

  // Both generated values are 32 random bytes in canonical base64, and the sanity bar secretProblem sets.
  function expectRandom32(value: string | undefined): void {
    expect(value).toBeDefined();
    const text = value!.replace(/\n$/, "");
    expect(text).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(Buffer.from(text, "base64")).toHaveLength(32);
    expect(Buffer.from(text, "base64").toString("base64")).toBe(text);
  }

  function generated(name: string): string {
    const value = readAccount().secretValues[name];
    expect(value, `${name} was never put`).toBeDefined();
    return value!.replace(/\n$/, "");
  }

  function count(text: string, needle: string): number {
    return text.split(needle).length - 1;
  }

  it("with both missing, puts the key then the admin token, each a fresh 32-byte base64 value on stdin, never argv", () => {
    const result = run(INTERACTIVE);

    expect(result.status, result.stderr).toBe(0);
    expect(puts()).toEqual([KEY, ADMIN]);
    const state = readAccount();
    expect(Object.keys(state.secretValues).sort()).toEqual([ADMIN, KEY]);
    expectRandom32(state.secretValues[KEY]);
    expectRandom32(state.secretValues[ADMIN]);
    expect(generated(KEY)).not.toBe(generated(ADMIN));
    // Argv holds names and flags only.
    for (const call of state.calls) {
      expect(call).not.toContain(generated(KEY));
      expect(call).not.toContain(generated(ADMIN));
    }
    expect(state.calls).toContain(`secret put ${KEY} --config wrangler.local.jsonc`);
    expect(state.calls).toContain(`secret put ${ADMIN} --config wrangler.local.jsonc`);
    // No pasted openssl value is asked for any more.
    expect(result.stdout).not.toContain("openssl rand");
  });

  it("prints the admin token exactly once, in the pinned block, and never the encryption key", () => {
    const result = run(INTERACTIVE);

    expect(result.status, result.stderr).toBe(0);
    const token = generated(ADMIN);
    const key = generated(KEY);
    expectRandom32(token);
    expect(count(result.stdout, token)).toBe(1);
    expect(count(result.stderr, token)).toBe(0);
    expect(result.stdout).toContain(
      [
        "",
        "",
        "    Admin token (shown once; save it in your password manager now):",
        "",
        `        ${token}`,
        "",
        "    You need it to sign in to the Web Console and /setup/, and to approve Claude's consent page.",
        "",
      ].join("\n"),
    );
    for (const output of [result.stdout, result.stderr]) expect(output).not.toContain(key);
    // Not even a fragment of it.
    for (const output of [result.stdout, result.stderr]) expect(output).not.toContain(key.slice(0, 20));
  });

  it("prints one line saying the key was generated and stored, after its put", () => {
    const result = run(INTERACTIVE);

    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.split("\n");
    expect(lines.filter((line) => line === KEY_NOTICE)).toHaveLength(1);
    expect(lines.filter((line) => line.includes("generated and stored"))).toHaveLength(1);
    // Key first, then the admin token block.
    expect(result.stdout.indexOf(KEY_NOTICE)).toBeLessThan(result.stdout.indexOf("Admin token (shown once"));
  });

  it("never writes a generated value to any file in the checkout, including splitmind.local.json and wrangler.local.jsonc", () => {
    const result = run(INTERACTIVE);

    expect(result.status, result.stderr).toBe(0);
    const values = [generated(KEY), generated(ADMIN)];
    values.forEach((value) => expectRandom32(value));
    expect(existsSync(join(checkout, "splitmind.local.json"))).toBe(true);
    expect(existsSync(join(engine, "wrangler.local.jsonc"))).toBe(true);
    const walk = (folder: string): string[] =>
      spawnSync("find", [folder, "-type", "f", "-not", "-path", "*/.git/*"], { encoding: "utf8" })
        .stdout.split("\n")
        .filter(Boolean);
    const files = walk(dir).filter((path) => path !== account && path !== wrangler && path !== healthStub);
    expect(files.length).toBeGreaterThan(5);
    for (const path of files) {
      const text = readFileSync(path, "latin1");
      for (const value of values) expect(text, path).not.toContain(value);
    }
  });

  it("generates different values on each run (randomness is used)", () => {
    const first = run(INTERACTIVE);
    expect(first.status, first.stderr).toBe(0);
    const firstValues = [generated(KEY), generated(ADMIN)];
    setAccount({ ...readAccount(), secrets: [], secretValues: {} });

    const second = run(INTERACTIVE);

    expect(second.status, second.stderr).toBe(0);
    expectRandom32(generated(KEY));
    expect(generated(KEY)).not.toBe(firstValues[0]);
    expect(generated(ADMIN)).not.toBe(firstValues[1]);
  });

  it("with only the admin token missing, puts only it and leaves the existing key alone", () => {
    seed({ [KEY]: existingKey });

    const result = run(INTERACTIVE);

    expect(result.status, result.stderr).toBe(0);
    expect(puts()).toEqual([ADMIN]);
    const state = readAccount();
    expect(state.secretValues[KEY]).toBe(existingKey);
    expectRandom32(state.secretValues[ADMIN]);
    expect(count(result.stdout, generated(ADMIN))).toBe(1);
    expect(result.stdout).not.toContain(KEY_NOTICE);
    expect(result.stdout).not.toContain(existingKey);
  });

  it("with only the key missing, puts only it, prints the notice and no admin token", () => {
    seed({ [ADMIN]: adminToken });

    const result = run(INTERACTIVE);

    expect(result.status, result.stderr).toBe(0);
    expect(puts()).toEqual([KEY]);
    const state = readAccount();
    expect(state.secretValues[ADMIN]).toBe(adminToken);
    expectRandom32(state.secretValues[KEY]);
    expect(result.stdout.split("\n")).toContain(KEY_NOTICE);
    expect(result.stdout).not.toContain("Admin token (shown once");
    for (const output of [result.stdout, result.stderr]) {
      expect(output).not.toContain(generated(KEY));
      expect(output).not.toContain(adminToken);
    }
  });

  it("with both present, changes nothing and prints nothing secret", () => {
    seed({ [KEY]: existingKey, [ADMIN]: adminToken });

    const result = run(INTERACTIVE);

    expect(result.status, result.stderr).toBe(0);
    expect(puts()).toEqual([]);
    expect(readAccount().secretValues).toEqual({ [KEY]: existingKey, [ADMIN]: adminToken });
    expect(result.stdout).toContain("secrets: all set");
    expect(result.stdout).not.toContain("Admin token (shown once");
    expect(result.stdout).not.toContain("generated and stored");
  });

  it("uses environment values and generates nothing when both are given", () => {
    const result = run({ ...INTERACTIVE, SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey });

    expect(result.status, result.stderr).toBe(0);
    expect(puts().sort()).toEqual([ADMIN, KEY]);
    expect(readAccount().secretValues).toEqual({ [ADMIN]: adminToken, [KEY]: encryptionKey });
    expect(result.stdout).toContain("OOMOL_CONNECT_ADMIN_TOKEN: set from SPLITMIND_ADMIN_TOKEN");
    expect(result.stdout).not.toContain("Admin token (shown once");
    expect(result.stdout).not.toContain("generated and stored");
    for (const output of [result.stdout, result.stderr]) {
      expect(output).not.toContain(adminToken);
      expect(output).not.toContain(encryptionKey);
    }
  });

  it("generates only what the environment leaves out: key from the environment, admin token generated", () => {
    const result = run({ ...INTERACTIVE, SPLITMIND_ENCRYPTION_KEY: encryptionKey });

    expect(result.status, result.stderr).toBe(0);
    const state = readAccount();
    expect(state.secretValues[KEY]).toBe(encryptionKey);
    expectRandom32(state.secretValues[ADMIN]);
    expect(state.secretValues[ADMIN]).not.toBe(adminToken);
    expect(count(result.stdout, generated(ADMIN))).toBe(1);
    expect(result.stdout).not.toContain("generated and stored");
    expect(result.stdout).not.toContain(encryptionKey);
  });

  it("still refuses a bad environment value, generating nothing", () => {
    const shortKey = Buffer.from("sixteen byte key").toString("base64");

    const result = run({ ...INTERACTIVE, SPLITMIND_ENCRYPTION_KEY: shortKey });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("SPLITMIND_ENCRYPTION_KEY must be exactly 32 bytes in base64");
    expect(puts()).toEqual([]);
    expect(readAccount().secrets).toEqual([]);
  });

  it("when not interactive, generates and puts nothing and says how to proceed", () => {
    const result = run({ SPLITMIND_TEST_INTERACTIVE: undefined });

    expect(result.status).toBe(1);
    expect(puts()).toEqual([]);
    expect(readAccount().secrets).toEqual([]);
    expect(result.stderr).toContain("secrets not set: OOMOL_CONNECT_ADMIN_TOKEN, OOMOL_CONNECT_ENCRYPTION_KEY");
    expect(result.stderr).toContain(
      "run deploy in a terminal to generate them, or set SPLITMIND_ADMIN_TOKEN and SPLITMIND_ENCRYPTION_KEY",
    );
    for (const name of [ADMIN, KEY]) {
      expect(result.stderr).toContain(`(cd vendor/open-connector && npx wrangler secret put ${name} --config wrangler.local.jsonc)`);
    }
    expect(result.stdout).not.toContain("Admin token (shown once");
    expect(result.stdout).not.toContain("generated and stored");
    expect(result.stderr).not.toMatch(/[A-Za-z0-9+/]{43}=/);
  });

  it("treats only SPLITMIND_TEST_INTERACTIVE=1 as interactive: any other value stays non-interactive", () => {
    const result = run({ SPLITMIND_TEST_INTERACTIVE: "0" });

    expect(result.status).toBe(1);
    expect(puts()).toEqual([]);
    expect(result.stderr).toContain("run deploy in a terminal to generate them");
  });

  it("when the admin put fails: exits non-zero, the key was set, and the token is never printed", () => {
    const result = run({ ...INTERACTIVE, FAKE_FAIL_SECRET_PUT: ADMIN });

    expect(result.status).not.toBe(0);
    expect(puts()).toEqual([KEY, ADMIN]);
    const state = readAccount();
    expectRandom32(state.secretValues[KEY]);
    expect(state.secretValues[ADMIN]).toBeUndefined();
    const output = result.stdout + result.stderr;
    expect(output).not.toContain("Admin token (shown once");
    expect(output).not.toContain(generated(KEY));
    // No generated secret of any kind reached the terminal.
    expect(output).not.toMatch(/[A-Za-z0-9+/]{43}=/);
    expect(result.stderr).toMatch(/admin token was not set/i);
    expect(result.stderr).not.toContain("Health check");
    // The key is already stored, so the notice is true.
    expect(result.stdout.split("\n")).toContain(KEY_NOTICE);
  });

  it("re-running after a failed admin put keeps the stored key and generates a new admin token", () => {
    const failed = run({ ...INTERACTIVE, FAKE_FAIL_SECRET_PUT: ADMIN });
    expect(failed.status).not.toBe(0);
    const keyAfterFailure = generated(KEY);
    expectRandom32(keyAfterFailure);

    const again = run(INTERACTIVE);

    expect(again.status, again.stderr).toBe(0);
    expect(puts()).toEqual([KEY, ADMIN, ADMIN]);
    expect(generated(KEY)).toBe(keyAfterFailure);
    expectRandom32(generated(ADMIN));
    expect(count(again.stdout, generated(ADMIN))).toBe(1);
    expect(again.stdout).not.toContain(KEY_NOTICE);
  });

  it("when the key put fails: exits non-zero, no admin put is attempted, and nothing generated is printed", () => {
    const result = run({ ...INTERACTIVE, FAKE_FAIL_SECRET_PUT: KEY });

    expect(result.status).not.toBe(0);
    // The key comes first, and is attempted; the admin token waits behind it.
    expect(puts()).toEqual([KEY]);
    expect(readAccount().secrets).toEqual([]);
    const output = result.stdout + result.stderr;
    expect(output).not.toContain("Admin token (shown once");
    expect(output).not.toContain("generated and stored");
    expect(output).not.toMatch(/[A-Za-z0-9+/]{43}=/);
  });

  // Delta 1 of spec #64. Pinned export: scripts/deploy.ts exports
  //   isInteractive(env?: NodeJS.ProcessEnv, stdinIsTTY?: boolean, stdoutIsTTY?: boolean): boolean
  // defaulting to process.env, process.stdin.isTTY and process.stdout.isTTY. Both streams must be terminals; the
  // seam (SPLITMIND_TEST_INTERACTIVE === "1") counts only when env.SPLITMIND_WRANGLER is a non-empty string.
  describe("isInteractive (delta 1)", () => {
    const fake = { SPLITMIND_WRANGLER: "/tmp/fake-wrangler" };

    it("is true only when stdin and stdout are both terminals", () => {
      expect(isInteractive({}, true, true)).toBe(true);
    });

    it("is false when stdin is a terminal and stdout is piped or redirected (| tee log, > file)", () => {
      expect(isInteractive({}, true, false)).toBe(false);
      expect(isInteractive({}, true, undefined)).toBe(false);
    });

    it("is false when stdout is a terminal and stdin is not", () => {
      expect(isInteractive({}, false, true)).toBe(false);
      expect(isInteractive({}, undefined, true)).toBe(false);
    });

    it("is false when neither is a terminal", () => {
      expect(isInteractive({}, false, false)).toBe(false);
      expect(isInteractive({}, undefined, undefined)).toBe(false);
    });

    it("honours SPLITMIND_TEST_INTERACTIVE=1 when the fake wrangler is in use", () => {
      expect(isInteractive({ ...fake, SPLITMIND_TEST_INTERACTIVE: "1" }, false, false)).toBe(true);
    });

    it("ignores SPLITMIND_TEST_INTERACTIVE=1 against real wrangler (SPLITMIND_WRANGLER unset or empty)", () => {
      expect(isInteractive({ SPLITMIND_TEST_INTERACTIVE: "1" }, false, false)).toBe(false);
      expect(isInteractive({ SPLITMIND_TEST_INTERACTIVE: "1", SPLITMIND_WRANGLER: "" }, false, false)).toBe(false);
      expect(isInteractive({ SPLITMIND_TEST_INTERACTIVE: "1" }, true, false)).toBe(false);
    });

    it("still treats a real terminal as interactive when the seam is set without the fake", () => {
      expect(isInteractive({ SPLITMIND_TEST_INTERACTIVE: "1" }, true, true)).toBe(true);
    });

    it("treats any seam value other than 1 as not interactive, even with the fake", () => {
      for (const value of ["0", "", "true", "yes"]) {
        expect(isInteractive({ ...fake, SPLITMIND_TEST_INTERACTIVE: value }, false, false), value).toBe(false);
      }
      expect(isInteractive(fake, false, false)).toBe(false);
    });
  });

  describe("secret put hardening (delta 1)", () => {
    const sanitizeOf = () => readAccount().putEnv ?? [];

    it("runs every generated put with WRANGLER_LOG_SANITIZE=true", () => {
      const result = run(INTERACTIVE);

      expect(result.status, result.stderr).toBe(0);
      expect(sanitizeOf()).toEqual([
        { call: `secret put ${KEY} --config wrangler.local.jsonc`, sanitize: "true" },
        { call: `secret put ${ADMIN} --config wrangler.local.jsonc`, sanitize: "true" },
      ]);
    });

    it("runs puts of values taken from the environment with WRANGLER_LOG_SANITIZE=true too", () => {
      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey });

      expect(result.status, result.stderr).toBe(0);
      expect(sanitizeOf()).toHaveLength(2);
      expect(sanitizeOf().map((put) => put.sanitize)).toEqual(["true", "true"]);
    });

    it("overrides an outer WRANGLER_LOG_SANITIZE=false", () => {
      const result = run({ ...INTERACTIVE, WRANGLER_LOG_SANITIZE: "false" });

      expect(result.status, result.stderr).toBe(0);
      expect(sanitizeOf().map((put) => put.sanitize)).toEqual(["true", "true"]);
    });

    it("redacts a generated value that wrangler echoes to stderr when the put fails", () => {
      const result = run({ ...INTERACTIVE, FAKE_ECHO_STDIN_ON_PUT: "1" });

      expect(result.status).not.toBe(0);
      const echoed = readAccount().echoed ?? [];
      // The key put is first and fails, so only it was attempted; the echo carried a real generated value.
      expect(echoed).toHaveLength(1);
      expectRandom32(echoed[0]);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain(echoed[0]!.replace(/\n$/, ""));
      expect(output).not.toContain(echoed[0]!.replace(/\n$/, "").slice(0, 20));
      expect(result.stderr).toContain("[redacted]");
      expect(result.stderr).toContain("fake wrangler debug log: request body");
      expect(output).not.toContain("Admin token (shown once");
    });

    it("redacts the admin token when its put fails with wrangler echoing the body", () => {
      seed({ [KEY]: existingKey });

      const result = run({ ...INTERACTIVE, FAKE_ECHO_STDIN_ON_PUT: "1" });

      expect(result.status).not.toBe(0);
      const echoed = readAccount().echoed ?? [];
      expect(echoed).toHaveLength(1);
      expectRandom32(echoed[0]);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain(echoed[0]!.replace(/\n$/, ""));
      expect(output).not.toMatch(/[A-Za-z0-9+/]{43}=/);
      expect(result.stderr).toContain("[redacted]");
    });

    it("redacts an environment-sourced value that wrangler echoes when the put fails", () => {
      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey, FAKE_ECHO_STDIN_ON_PUT: "1" });

      expect(result.status).not.toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain(adminToken);
      expect(output).not.toContain(encryptionKey);
      expect(result.stderr).toContain("[redacted]");
    });

    it("tells the person how to recover when the admin put fails: it may have landed, so rotate", () => {
      const result = run({ ...INTERACTIVE, FAKE_FAIL_SECRET_PUT: ADMIN });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/admin token was not set/i);
      expect(result.stderr).toContain("If a re-run says the secrets are all set");
      expect(result.stderr).toContain("the put may have landed anyway");
      expect(result.stderr).toContain("rotate the admin token (docs/security.md#rotate-the-admin-token)");
    });

    it("keeps the could-not-start-wrangler hint when wrangler cannot be spawned during a generated put", () => {
      const result = run({ ...INTERACTIVE, FAKE_BREAK_AFTER_SECRET_LIST: "1" });

      expect(result.status).not.toBe(0);
      // The put never ran: nothing was stored, so nothing can have been echoed or printed.
      expect(puts()).toEqual([]);
      expect(result.stderr).toContain("could not start wrangler");
      expect(result.stderr).toContain("scripts/bootstrap.sh");
      const output = result.stdout + result.stderr;
      expect(output).not.toMatch(/[A-Za-z0-9+/]{43}=/);
      expect(output).not.toContain("Admin token (shown once");
      expect(output).not.toContain("generated and stored");
    });
  });
});

// #64 part 2: `git clone && cd SplitMind && npm run deploy` is the whole setup. Deploy bootstraps a checkout whose
// engine has no node_modules, logs in to Cloudflare through the browser when wrangler is not logged in, and ends by
// running the same checks as `npm run verify`.
describe("one command from a fresh clone (#64 part 2)", { timeout: 30_000 }, () => {
  let workerStub: string;
  let verifyLog: string;
  beforeEach(() => {
    workerStub = join(dir, "worker-stub.mjs");
    verifyLog = join(dir, "verify-requests.ndjson");
    writeFileSync(workerStub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}, ...args: string[]) {
    return deployWith({ NODE_OPTIONS: `--import=${workerStub}`, FAKE_VERIFY_LOG: verifyLog, ...env }, ...args);
  }

  const calls = () => readAccount().calls;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const FIRST_RUN = "==> First run: preparing the checkout (scripts/bootstrap.sh)";

  function requests(): { method: string; path: string; auth: string }[] {
    return existsSync(verifyLog)
      ? readFileSync(verifyLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { method: string; path: string; auth: string })
      : [];
  }

  /** Requests other than the health check's: the ones verify makes. */
  const verifyRequests = () => requests().filter((request) => request.path !== "/health");

  const count = (text: string, needle: string) => text.split(needle).length - 1;

  function storedAdminToken(): string {
    const value = readAccount().secretValues.OOMOL_CONNECT_ADMIN_TOKEN;
    expect(value, "the admin token was put").toBeDefined();
    return value!.replace(/\n$/, "");
  }

  function seedSecrets(): void {
    setAccount({
      ...readAccount(),
      secrets: ["OOMOL_CONNECT_ADMIN_TOKEN", "OOMOL_CONNECT_ENCRYPTION_KEY"],
      secretValues: { OOMOL_CONNECT_ADMIN_TOKEN: adminToken, OOMOL_CONNECT_ENCRYPTION_KEY: encryptionKey },
    });
  }

  /** Reads "All <n> checks passed." and checks that many PASS lines came before it and no FAIL line did. */
  function expectAllChecksPassed(stdout: string): number {
    const summary = stdout.match(/^All (\d+) checks passed\.$/m);
    expect(summary, "the verify summary line").not.toBeNull();
    const total = Number(summary![1]);
    expect(total).toBeGreaterThanOrEqual(20);
    expect(stdout.match(/^PASS {2}.+ {2}\(.*\)$/gm)).toHaveLength(total);
    expect(stdout).not.toMatch(/^FAIL {2}/m);
    return total;
  }

  describe("bootstrap (A1-A5)", () => {
    it("A1: engine without node_modules: bootstrap runs once, before the first wrangler call, with no arguments, then the deploy completes", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run({ ...INTERACTIVE, ...bootstrapEnv() });

      expect(result.status, result.stderr).toBe(0);
      expect(bootstrapRuns()).toEqual(["argc=0 wranglerCalls=0"]);
      expect(existsSync(join(engine, "node_modules"))).toBe(true);
      expect(result.stdout).toContain(FIRST_RUN);
      expect(count(result.stdout, FIRST_RUN)).toBe(1);
      // Before anything else touches the engine or the account.
      expect(result.stdout.indexOf(FIRST_RUN)).toBeLessThan(result.stdout.indexOf("==> Patches"));
      expect(result.stdout.indexOf(FIRST_RUN)).toBeLessThan(result.stdout.indexOf("==> Checking Cloudflare login"));
      expect(calls()[0]).toBe("whoami --json");
      expect(calls().some((call) => call.startsWith("deploy"))).toBe(true);
    });

    it("A1: bootstrap's own output reaches the terminal (stdio inherited)", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run({ ...INTERACTIVE, ...bootstrapEnv() });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("fake bootstrap stdout line");
      expect(result.stderr).toContain("fake bootstrap stderr line");
    });

    it("A2: node_modules present: bootstrap is not run and the First run line is not printed", () => {
      const result = run({ ...INTERACTIVE, ...bootstrapEnv() });

      expect(result.status, result.stderr).toBe(0);
      expect(bootstrapRuns()).toEqual([]);
      expect(result.stdout).not.toContain("First run");
    });

    it("A2: the second run of a fresh clone does not bootstrap again", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });
      const env = { ...INTERACTIVE, ...bootstrapEnv() };

      const first = run(env);
      const second = run(env);

      expect(first.status, first.stderr).toBe(0);
      expect(second.status, second.stderr).toBe(0);
      expect(bootstrapRuns()).toHaveLength(1);
      expect(second.stdout).not.toContain("First run");
    });

    it("A3: bootstrap exits 3: deploy exits 1 naming the exit code, makes no wrangler call, and shows bootstrap's output", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run(bootstrapEnv({ FAKE_BOOTSTRAP_EXIT: "3" }));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "deploy: scripts/bootstrap.sh failed (exit 3); fix the error above and re-run npm run deploy",
      );
      expect(result.stdout).toContain(FIRST_RUN);
      expect(result.stderr).toContain("fake bootstrap stderr line");
      expect(bootstrapRuns()).toHaveLength(1);
      expect(calls()).toEqual([]);
      expect(requests()).toEqual([]);
      expect(result.stdout).not.toContain("==> Deployed");
    });

    it("A3: the exit code in the message is the script's own (7, not a fixed 3)", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run(bootstrapEnv({ FAKE_BOOTSTRAP_EXIT: "7" }));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/bootstrap.sh failed (exit 7)");
      expect(calls()).toEqual([]);
    });

    it("A3: --dry-run with a failing bootstrap also exits 1 with that message and calls nothing", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run(bootstrapEnv({ FAKE_BOOTSTRAP_EXIT: "3" }), "--dry-run");

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/bootstrap.sh failed (exit 3)");
      expect(calls()).toEqual([]);
      expect(result.stdout).not.toContain("==> Building");
    });

    it("A3: bootstrap succeeds but leaves no node_modules: the existing no-node_modules error stands and nothing is called", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run(bootstrapEnv({ FAKE_BOOTSTRAP_NO_INSTALL: "1" }));

      expect(result.status).toBe(1);
      expect(bootstrapRuns()).toHaveLength(1);
      expect(result.stderr).toContain("vendor/open-connector has no node_modules; run scripts/bootstrap.sh first");
      expect(calls()).toEqual([]);
    });

    it("A5: --dry-run with node_modules missing also bootstraps, then dry-runs offline", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run(bootstrapEnv(), "--dry-run");

      expect(result.status, result.stderr).toBe(0);
      expect(bootstrapRuns()).toEqual(["argc=0 wranglerCalls=0"]);
      expect(result.stdout).toContain(FIRST_RUN);
      expect(result.stdout.indexOf(FIRST_RUN)).toBeLessThan(result.stdout.indexOf("==> Patches"));
      expect(result.stdout).toContain("==> Dry run complete; nothing was uploaded.");
      expect(calls()).toHaveLength(1);
      expect(calls()[0]).toMatch(/^deploy .*--dry-run/);
    });

    it("A5: --dry-run with node_modules present does not bootstrap", () => {
      const result = run(bootstrapEnv(), "--dry-run");

      expect(result.status, result.stderr).toBe(0);
      expect(bootstrapRuns()).toEqual([]);
    });

    it("--render-only never bootstraps, even with node_modules missing", () => {
      run({ ...INTERACTIVE });
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run(bootstrapEnv(), "--render-only");

      expect(result.status, result.stderr).toBe(0);
      expect(bootstrapRuns()).toEqual([]);
      expect(result.stdout).not.toContain("First run");
    });

    describe("A4: SPLITMIND_BOOTSTRAP is a test seam, honoured only with the fake wrangler", () => {
      // Pinned export: scripts/deploy.ts exports bootstrapCommand(env?: NodeJS.ProcessEnv), defaulting to process.env,
      // returning the script to run (a path, or a command array whose parts are joined here): SPLITMIND_BOOTSTRAP when
      // SPLITMIND_WRANGLER is a non-empty string, else the real scripts/bootstrap.sh.
      const text = (env: NodeJS.ProcessEnv) => [bootstrapCommand(env)].flat().join(" ");

      it("is exported", () => {
        expect(typeof bootstrapCommand).toBe("function");
      });

      it("returns the override when SPLITMIND_WRANGLER is a non-empty string", () => {
        expect(text({ SPLITMIND_WRANGLER: "/tmp/fake-wrangler", SPLITMIND_BOOTSTRAP: "/tmp/fake-bootstrap" })).toContain(
          "/tmp/fake-bootstrap",
        );
      });

      it("returns the real scripts/bootstrap.sh without an override", () => {
        expect(text({})).toContain("scripts/bootstrap.sh");
        expect(text({ SPLITMIND_WRANGLER: "/tmp/fake-wrangler" })).toContain("scripts/bootstrap.sh");
      });

      it("ignores the override when SPLITMIND_WRANGLER is unset or empty", () => {
        for (const env of [
          { SPLITMIND_BOOTSTRAP: "/tmp/fake-bootstrap" },
          { SPLITMIND_BOOTSTRAP: "/tmp/fake-bootstrap", SPLITMIND_WRANGLER: "" },
        ]) {
          expect(text(env)).not.toContain("/tmp/fake-bootstrap");
          expect(text(env)).toContain("scripts/bootstrap.sh");
        }
      });

      it("a deploy with an empty SPLITMIND_WRANGLER does not run the override (the real script is used; the fixture has none, so it fails)", () => {
        rmSync(join(engine, "node_modules"), { recursive: true });

        const result = run(bootstrapEnv({ SPLITMIND_WRANGLER: "" }));

        expect(bootstrapRuns()).toEqual([]);
        expect(result.status).toBe(1);
        // It tried the real script (which the fixture lacks) instead of stopping at the old no-node_modules error.
        expect(result.stderr).toContain("bootstrap.sh");
        expect(result.stderr).not.toContain("has no node_modules");
        expect(calls()).toEqual([]);
      });
    });
  });

  describe("Cloudflare login (A6-A8)", () => {
    it("already logged in: one `whoami --json`, no login, and never the bare `whoami`", () => {
      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stderr).toBe(0);
      expect(calls()[0]).toBe("whoami --json");
      expect(calls()).not.toContain("login");
      expect(calls()).not.toContain("whoami");
      expect(calls().filter((call) => call.startsWith("whoami"))).toHaveLength(1);
      expect(result.stdout).toContain("==> Checking Cloudflare login");
      expect(result.stdout).not.toContain("Not logged in");
    });

    it("A6: logged out and interactive: whoami --json, login, whoami --json, then the normal flow, and it succeeds", () => {
      const result = run({ ...INTERACTIVE, FAKE_LOGGED_OUT: "1" });

      expect(result.status, result.stderr).toBe(0);
      expect(calls().slice(0, 4)).toEqual(["whoami --json", "login", "whoami --json", "d1 list --json"]);
      expect(calls().filter((call) => call === "login")).toHaveLength(1);
      expect(calls().some((call) => call.startsWith("deploy"))).toBe(true);
      expect(readAccount().loggedIn).toBe(true);
      expect(result.stdout).toContain("    Not logged in to Cloudflare: opening a browser to log in (wrangler login)");
      expect(result.stdout.indexOf("==> Checking Cloudflare login")).toBeLessThan(
        result.stdout.indexOf("Not logged in to Cloudflare"),
      );
      expect(result.stdout.indexOf("Not logged in to Cloudflare")).toBeLessThan(result.stdout.indexOf("==> Cloudflare resources"));
    });

    it("A6: the login does not stop the rest of the deploy from creating resources and setting secrets", () => {
      const result = run({ ...INTERACTIVE, FAKE_LOGGED_OUT: "1" });

      expect(result.status, result.stderr).toBe(0);
      expect(calls()).toContain("login");
      expect(readAccount().d1).toHaveLength(1);
      expect(readAccount().kv).toHaveLength(2);
      expect(Object.keys(readAccount().secretValues).sort()).toEqual(["OOMOL_CONNECT_ADMIN_TOKEN", "OOMOL_CONNECT_ENCRYPTION_KEY"]);
    });

    it("A7: logged out and not interactive: exit 1, the message names both ways out, and whoami --json is the only wrangler call", () => {
      const result = run({ FAKE_LOGGED_OUT: "1" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "deploy: not logged in to Cloudflare. Run (cd vendor/open-connector && npx wrangler login) in a terminal, or set CLOUDFLARE_API_TOKEN, then re-run.",
      );
      expect(calls()).toEqual(["whoami --json"]);
      expect(readAccount().d1).toEqual([]);
      expect(readAccount().kv).toEqual([]);
      expect(existsSync(join(checkout, "splitmind.local.json"))).toBe(false);
    });

    it("A8: logged out, login does not help: exit 1 with `still not logged in`, after exactly one login and no resources", () => {
      const result = run({ ...INTERACTIVE, FAKE_LOGGED_OUT: "1", FAKE_LOGIN_FAILS: "1" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("deploy: still not logged in to Cloudflare after wrangler login");
      expect(calls()).toEqual(["whoami --json", "login", "whoami --json"]);
      expect(result.stdout).not.toContain("==> Cloudflare resources");
    });

    it("a wrangler that cannot start keeps the could-not-start message, with no login attempt, even interactively", () => {
      const result = run({ ...INTERACTIVE, SPLITMIND_WRANGLER: join(dir, "no-such-wrangler") });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("could not start wrangler");
      expect(result.stderr).toContain("scripts/bootstrap.sh");
      expect(result.stderr).not.toContain("not logged in");
      expect(result.stdout).not.toContain("Not logged in");
      expect(calls()).toEqual([]);
    });

    it("--dry-run never checks the login, even when logged out", () => {
      const result = run({ FAKE_LOGGED_OUT: "1" }, "--dry-run");

      expect(result.status, result.stderr).toBe(0);
      expect(calls().some((call) => call.startsWith("whoami") || call === "login")).toBe(false);
    });
  });

  describe("verify at the end (A9-A12)", () => {
    const generatedRun = (env: NodeJS.ProcessEnv = {}) => run({ ...INTERACTIVE, ...env });

    it("A9: a first interactive run that generates the token runs verify: heading, PASS lines, summary, exit 0", () => {
      const result = generatedRun();

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("==> Verify");
      expectAllChecksPassed(result.stdout);
      expect(result.stdout).toContain("PASS  GET /health returns {\"ok\":true}  (200)");
      expect(result.stdout).toContain("PASS  an action outside the allowlist is refused  (404 unknown_action)");
      const at = (marker: string) => result.stdout.indexOf(marker);
      expect(at("==> Health check")).toBeGreaterThan(-1);
      expect(at("==> Health check")).toBeLessThan(at("==> Verify"));
      expect(at("==> Verify")).toBeLessThan(at("All "));
      expect(at("All ")).toBeLessThan(at("==> Deployed. Open https://splitmind.fake-subdomain.workers.dev"));
    });

    it("A9: verify authenticates with the token this run generated, which appears in stdout exactly once and never in stderr", () => {
      const result = generatedRun();

      expect(result.status, result.stderr).toBe(0);
      const token = storedAdminToken();
      expect(token).toMatch(/^[A-Za-z0-9+/]{43}=$/);
      expect(count(result.stdout, token)).toBe(1);
      expect(count(result.stderr, token)).toBe(0);
      const adminCalls = requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens");
      expect(adminCalls).toHaveLength(1);
      expect(adminCalls[0]!.auth).toBe(sha(`Bearer ${token}`));
      // The generation block is still before the verify output.
      expect(result.stdout.indexOf(token)).toBeLessThan(result.stdout.indexOf("==> Verify"));
    });

    it("A9: verify's temporary runtime token is deleted before deploy finishes", () => {
      const result = generatedRun();

      expect(result.status, result.stderr).toBe(0);
      expect(requests().some((request) => request.method === "DELETE" && request.path === "/api/runtime-tokens/token-1")).toBe(true);
      expect(result.stdout).toMatch(/^PASS {2}temporary runtime token deleted /m);
    });

    it("A10: one failing verify check: exit 1, the FAIL line, the failed-of-total summary, the pinned message, no Deployed line", () => {
      const result = generatedRun({ FAKE_VERIFY_FAIL: "no-csp" });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("==> Verify");
      expect(result.stdout).toContain(
        "FAIL  the setup page has a strict Content-Security-Policy  (no Content-Security-Policy header)",
      );
      expect(result.stdout).toMatch(/^1 of \d+ checks failed\.$/m);
      expect(result.stdout).not.toMatch(/^All \d+ checks passed\.$/m);
      expect(result.stdout.match(/^PASS {2}/gm)!.length).toBeGreaterThanOrEqual(20);
      expect(result.stderr).toContain("deploy: deployed, but 1 verify check(s) failed; see above. Re-run npm run verify after fixing.");
      expect(result.stdout).not.toContain("==> Deployed. Open");
      // The deploy itself went through: the secrets are stored, and the token was shown once.
      expect(Object.keys(readAccount().secretValues)).toHaveLength(2);
      expect(count(result.stdout, storedAdminToken())).toBe(1);
      expect(result.stderr).not.toContain(storedAdminToken());
    });

    it("A11: secrets already set and no SPLITMIND_ADMIN_TOKEN: verify makes no request, says to run npm run verify, exit 0", () => {
      seedSecrets();

      const result = generatedRun();

      expect(result.status, result.stderr).toBe(0);
      expect(verifyRequests()).toEqual([]);
      expect(requests().every((request) => request.path === "/health")).toBe(true);
      expect(result.stdout).toContain("==> Deployed. Run npm run verify to check it (it asks for the admin token).");
      expect(result.stdout).not.toContain("==> Verify");
      expect(result.stdout).not.toMatch(/^(PASS|FAIL) {2}/m);
      expect(result.stdout).not.toContain(adminToken);
      expect(result.stderr).not.toContain(adminToken);
    });

    it("A11: the same when not interactive (a plain re-run in CI without the token)", () => {
      seedSecrets();

      const result = run();

      expect(result.status, result.stderr).toBe(0);
      expect(verifyRequests()).toEqual([]);
      expect(result.stdout).toContain("Run npm run verify");
    });

    it("A12: SPLITMIND_ADMIN_TOKEN in the environment (non-interactive, secrets set from env): verify runs with exactly that token, and it is never printed", () => {
      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("==> Verify");
      expectAllChecksPassed(result.stdout);
      const adminCalls = requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens");
      expect(adminCalls).toHaveLength(1);
      expect(adminCalls[0]!.auth).toBe(sha(`Bearer ${adminToken}`));
      for (const output of [result.stdout, result.stderr]) {
        expect(output).not.toContain(adminToken);
        expect(output).not.toContain(encryptionKey);
        expect(output).not.toContain("Admin token (shown once");
      }
      expect(result.stdout).not.toContain("Run npm run verify");
    });

    it("A12: secrets already set and SPLITMIND_ADMIN_TOKEN in the environment: no put, and verify runs with that token", () => {
      seedSecrets();

      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken });

      expect(result.status, result.stderr).toBe(0);
      expect(calls().some((call) => call.startsWith("secret put"))).toBe(false);
      expectAllChecksPassed(result.stdout);
      const adminCalls = requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens");
      expect(adminCalls).toHaveLength(1);
      expect(adminCalls[0]!.auth).toBe(sha(`Bearer ${adminToken}`));
      expect(result.stdout).not.toContain(adminToken);
      expect(result.stderr).not.toContain(adminToken);
    });

    it("A12: a failing check with an environment token still exits 1 with the pinned message", () => {
      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey, FAKE_VERIFY_FAIL: "no-csp" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("deployed, but 1 verify check(s) failed; see above. Re-run npm run verify after fixing.");
      expect(result.stdout).not.toContain(adminToken);
      expect(result.stderr).not.toContain(adminToken);
    });

    it("verify does not run when the health check fails: exit 1 with the health message and no verify request", { timeout: 60_000 }, () => {
      const result = generatedRun({ FAKE_HEALTH_DOWN: "1" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('deploy: /health did not return {"ok":true}');
      expect(result.stdout).not.toContain("==> Verify");
      expect(result.stdout).not.toContain("Run npm run verify");
      expect(verifyRequests()).toEqual([]);
    });

    it("--dry-run runs no verify and makes no request", () => {
      const result = run({}, "--dry-run");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("==> Verify");
      expect(requests()).toEqual([]);
    });
  });

  describe("the whole first run, end to end (the issue's `Done when`)", () => {
    it("fresh clone: no node_modules, logged out, no secrets: bootstrap, one login, resources, secrets, health, verify, all in order", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });

      const result = run({ ...INTERACTIVE, ...bootstrapEnv(), FAKE_LOGGED_OUT: "1" });

      expect(result.status, result.stderr).toBe(0);
      expect(bootstrapRuns()).toEqual(["argc=0 wranglerCalls=0"]);
      expect(calls().slice(0, 3)).toEqual(["whoami --json", "login", "whoami --json"]);
      const order = [
        FIRST_RUN,
        "==> Patches",
        "==> Checking Cloudflare login",
        "Not logged in to Cloudflare",
        "==> Cloudflare resources",
        "==> Applying D1 migrations",
        "==> Building",
        "==> Deploying",
        "==> Secrets",
        "Admin token (shown once",
        "==> Health check",
        "==> Verify",
        "==> Deployed. Open https://splitmind.fake-subdomain.workers.dev",
      ].map((marker) => ({ marker, at: result.stdout.indexOf(marker) }));
      for (const { marker, at } of order) expect(at, `${marker} is in the output`).toBeGreaterThanOrEqual(0);
      const positions = order.map((entry) => entry.at);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      expectAllChecksPassed(result.stdout);
      expect(count(result.stdout, storedAdminToken())).toBe(1);
    });
  });

  describe("docs (decision 4)", () => {
    const read = (path: string) => readFileSync(join(repo, path), "utf8");
    const plain = (text: string) => text.replace(/[`*]/g, "").replace(/\s+/g, " ").trim();

    /** The ```bash blocks of a document up to and including the first one that runs `npm run deploy`. */
    function commandsUpToDeploy(markdown: string): string {
      const blocks = [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]!);
      const last = blocks.findIndex((block) => block.includes("npm run deploy"));
      expect(last, "a bash block with npm run deploy").toBeGreaterThan(-1);
      return blocks.slice(0, last + 1).join("\n");
    }

    for (const [name, path] of [
      ["docs/setup/cloudflare.md", "docs/setup/cloudflare.md"],
      ["README.md quickstart", "README.md"],
    ] as const) {
      it(`${name}: the commands are git clone, cd SplitMind, npm run deploy, with no submodule flag, bootstrap or wrangler login`, () => {
        const commands = commandsUpToDeploy(read(path));

        const lines = commands.split("\n").map((line) => line.replace(/\s+#.*$/, "").trim()).filter(Boolean);
        expect(lines.slice(0, 3)).toEqual(["git clone https://github.com/samfeder/SplitMind.git", "cd SplitMind", "npm run deploy"]);
        expect(commands).not.toContain("--recurse-submodules");
        expect(commands).not.toContain("scripts/bootstrap.sh");
        expect(commands).not.toContain("wrangler login");
      });

      it(`${name}: says the first run bootstraps the checkout and opens a browser to log in to Cloudflare`, () => {
        const text = plain(read(path));

        expect(text).toMatch(/first run[^.]*bootstrap/i);
        expect(text).toMatch(/browser[^.]*(log|sign) in[^.]*Cloudflare|Cloudflare[^.]*(log|sign) in[^.]*browser/i);
      });
    }

    it("docs/setup/cloudflare.md still documents bootstrap.sh and wrangler login for manual use", () => {
      const text = read("docs/setup/cloudflare.md");

      expect(text).toContain("scripts/bootstrap.sh");
      expect(text).toContain("wrangler login");
    });

    it("deploy.ts's header comment lists the new steps (bootstrap, login, verify)", () => {
      const header = read("scripts/deploy.ts").split("\nimport ")[0]!;
      const steps = plain(header.slice(header.indexOf("// Steps:")));

      expect(steps).toMatch(/bootstrap/i);
      expect(steps).toMatch(/login/i);
      expect(steps).toMatch(/verify/i);
    });
  });

  // Review round 2 of #64 part 2.
  describe("review round 2", () => {
    const ADMIN_NAME = "OOMOL_CONNECT_ADMIN_TOKEN";
    // An otherwise valid admin token with a line break inside it (a trailing one would be trimmed).
    const brokenToken = `${adminToken.slice(0, 20)}\n${adminToken.slice(20)}`;
    const pieces = [adminToken.slice(0, 20), adminToken.slice(20)];

    function expectNoToken(...outputs: string[]): void {
      for (const output of outputs) {
        expect(output).not.toContain(adminToken);
        expect(output).not.toContain(brokenToken);
        for (const piece of pieces) expect(output).not.toContain(piece);
      }
    }

    describe("R1: a token verify cannot send as a header never reaches the output", () => {
      it("secretProblem rejects control characters, spaces and non-ASCII, says why, and never repeats the value", () => {
        const base = "A".repeat(40);
        for (const bad of [`${base}\n${base}`, `${base}\r${base}`, `${base}\0${base}`, `${base}\t${base}`, `${base} ${base}`, `${base}é${base}`]) {
          const problem = secretProblem(ADMIN_NAME, bad);
          expect(problem, JSON.stringify(bad)).toBe("must be printable ASCII with no spaces or control characters");
          expect(problem).not.toContain(base);
        }
        expect(secretProblem(ADMIN_NAME, adminToken)).toBeUndefined();
        expect(secretProblem(ADMIN_NAME, "A".repeat(40))).toBeUndefined();
        // The short-value rule is unchanged.
        expect(secretProblem(ADMIN_NAME, "short")).toContain("at least 32 characters");
      });

      it("secrets missing and SPLITMIND_ADMIN_TOKEN holds a newline: exit non-zero, nothing stored or put, the token is never printed", () => {
        const result = run({ SPLITMIND_ADMIN_TOKEN: brokenToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey });

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("SPLITMIND_ADMIN_TOKEN");
        expect(result.stderr).toContain("printable ASCII");
        expect(calls().some((call) => call.startsWith("secret put"))).toBe(false);
        expect(readAccount().secretValues).toEqual({});
        expect(verifyRequests()).toEqual([]);
        expectNoToken(result.stdout, result.stderr);
        expect(result.stderr).not.toContain(encryptionKey);
      });

      it("secrets already set and SPLITMIND_ADMIN_TOKEN holds a newline: deployed, not verified, exit 1, token never printed", () => {
        seedSecrets();

        const result = run({ SPLITMIND_ADMIN_TOKEN: brokenToken });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("deploy: SPLITMIND_ADMIN_TOKEN is not usable for verify (");
        expect(result.stderr).toContain("); deployed, but not verified");
        expect(result.stderr).toContain("printable ASCII");
        expect(verifyRequests()).toEqual([]);
        expect(result.stdout).not.toContain("==> Deployed. Open");
        expectNoToken(result.stdout, result.stderr);
      });

      it("a control character other than a newline (CR, tab) is refused the same way", () => {
        seedSecrets();
        for (const control of ["\r", "\t"]) {
          const token = `${adminToken.slice(0, 20)}${control}${adminToken.slice(20)}`;

          const result = run({ SPLITMIND_ADMIN_TOKEN: token });

          expect(result.status, JSON.stringify(control)).toBe(1);
          expect(result.stderr).toContain("is not usable for verify");
          expect(verifyRequests()).toEqual([]);
          expectNoToken(result.stdout, result.stderr);
        }
      });

      it("verify throwing (fetch failed with the token in its message): redacted, pinned message, exit 1, the deploy stays in place", () => {
        const result = run({ ...INTERACTIVE, FAKE_VERIFY_THROW: "1" });

        expect(result.status).toBe(1);
        const token = storedAdminToken();
        expect(result.stderr).toContain("deploy: deployed, but verify could not run: ");
        expect(result.stderr).toContain("fetch failed while sending Bearer [redacted]");
        expect(result.stderr).toContain(". The deploy and its secrets are in place; run npm run verify.");
        expect(count(result.stdout, token)).toBe(1);
        expect(result.stderr).not.toContain(token);
        expect(result.stdout).not.toContain("==> Deployed. Open");
        expect(Object.keys(readAccount().secretValues)).toHaveLength(2);
      });

      it("the same redaction holds for an environment token", () => {
        const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey, FAKE_VERIFY_THROW: "1" });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("deployed, but verify could not run: ");
        expect(result.stderr).toContain("Bearer [redacted]");
        expectNoToken(result.stdout, result.stderr);
      });
    });

    describe("R2: the admin token goes only to an https origin", () => {
      function saveOrigin(origin: string): void {
        writeFileSync(
          join(checkout, "splitmind.local.json"),
          JSON.stringify({
            workerName: "splitmind",
            d1: { name: "splitmind-db", id: "d1-id-0" },
            kv: {
              transit: { title: "splitmind-transit-files", id: "kv-id-0" },
              oauth: { title: "splitmind-oauth", id: "kv-id-1" },
            },
            origin,
          }),
        );
      }

      it("a saved http:// origin with a generated token: verify is skipped with a note, exit 0, the token is not sent", () => {
        saveOrigin("http://splitmind.fake.example");

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stderr).toBe(0);
        // #219: the problem line names the origin and says what to run; it no longer says to run npm run verify.
        expect(result.stdout).toContain(
          "==> Deployed, but verify cannot run against http://splitmind.fake.example; re-run npm run deploy -- --origin <an https origin>.",
        );
        expect(result.stdout).not.toContain("Run npm run verify to check it");
        expect(result.stderr).toContain("deploy: not running verify against http://splitmind.fake.example: use https");
        expect(result.stdout).not.toContain("==> Verify");
        expect(verifyRequests()).toEqual([]);
        expect(requests().every((request) => request.auth === "")).toBe(true);
        expect(count(result.stdout, storedAdminToken())).toBe(1);
      });

      it("a saved http:// origin with an environment token: skipped the same way, and the token is never printed", () => {
        saveOrigin("http://splitmind.fake.example");

        const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey });

        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain("deploy: not running verify against http://splitmind.fake.example: use https");
        expect(verifyRequests()).toEqual([]);
        expect(requests().every((request) => request.auth === "")).toBe(true);
        expectNoToken(result.stdout, result.stderr);
      });

      it("an https origin still verifies (control)", () => {
        saveOrigin("https://splitmind.fake.example");

        // The saved origin is among this deploy's targets (#204), or verify would be skipped.
        const result = run({ ...INTERACTIVE, FAKE_DEPLOY_TARGETS: JSON.stringify(["https://splitmind.fake.example"]) });

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("==> Verify");
        expect(result.stderr).not.toContain("non-https");
      });
    });

    describe("R3: the bootstrap child's environment", () => {
      // Wraps the standard fake bootstrap: records what the child saw, then runs it.
      function recordingBootstrap(): NodeJS.ProcessEnv {
        const inner = bootstrapEnv();
        const wrapper = join(dir, "recording-bootstrap.sh");
        const envLog = join(dir, "bootstrap-env.log");
        writeFileSync(
          wrapper,
          [
            "#!/bin/sh",
            'echo "pathhead=${PATH%%:*}" >> "$FAKE_ENV_LOG"',
            'if [ -n "${SPLITMIND_ADMIN_TOKEN+x}" ]; then echo "SPLITMIND_ADMIN_TOKEN=set" >> "$FAKE_ENV_LOG"; else echo "SPLITMIND_ADMIN_TOKEN=unset" >> "$FAKE_ENV_LOG"; fi',
            'if [ -n "${SPLITMIND_ENCRYPTION_KEY+x}" ]; then echo "SPLITMIND_ENCRYPTION_KEY=set" >> "$FAKE_ENV_LOG"; else echo "SPLITMIND_ENCRYPTION_KEY=unset" >> "$FAKE_ENV_LOG"; fi',
            'if [ -n "${CLOUDFLARE_API_TOKEN+x}" ]; then echo "CLOUDFLARE_API_TOKEN=set" >> "$FAKE_ENV_LOG"; else echo "CLOUDFLARE_API_TOKEN=unset" >> "$FAKE_ENV_LOG"; fi',
            'if [ -n "${CLOUDFLARE_API_KEY+x}" ]; then echo "CLOUDFLARE_API_KEY=set" >> "$FAKE_ENV_LOG"; else echo "CLOUDFLARE_API_KEY=unset" >> "$FAKE_ENV_LOG"; fi',
            'if [ -n "${CLOUDFLARE_EMAIL+x}" ]; then echo "CLOUDFLARE_EMAIL=set" >> "$FAKE_ENV_LOG"; else echo "CLOUDFLARE_EMAIL=unset" >> "$FAKE_ENV_LOG"; fi',
            'if [ -n "${CF_API_TOKEN+x}" ]; then echo "CF_API_TOKEN=set" >> "$FAKE_ENV_LOG"; else echo "CF_API_TOKEN=unset" >> "$FAKE_ENV_LOG"; fi',
            'if [ -n "${CF_API_KEY+x}" ]; then echo "CF_API_KEY=set" >> "$FAKE_ENV_LOG"; else echo "CF_API_KEY=unset" >> "$FAKE_ENV_LOG"; fi',
            'if [ -n "${CF_EMAIL+x}" ]; then echo "CF_EMAIL=set" >> "$FAKE_ENV_LOG"; else echo "CF_EMAIL=unset" >> "$FAKE_ENV_LOG"; fi',
            'for name in CLOUDFLARE_API_USER_SERVICE_KEY CLOUDFLARE_ACCESS_CLIENT_ID CLOUDFLARE_ACCESS_CLIENT_SECRET WRANGLER_CF_AUTHORIZATION_TOKEN WRANGLER_BASIN_SQL_AUTH_TOKEN; do if [ -n "$(printenv "$name")" ]; then echo "$name=set" >> "$FAKE_ENV_LOG"; else echo "$name=unset" >> "$FAKE_ENV_LOG"; fi; done',
            'exec "$FAKE_INNER_BOOTSTRAP"',
            "",
          ].join("\n"),
        );
        chmodSync(wrapper, 0o755);
        return { ...inner, SPLITMIND_BOOTSTRAP: wrapper, FAKE_INNER_BOOTSTRAP: inner.SPLITMIND_BOOTSTRAP, FAKE_ENV_LOG: envLog };
      }

      const seen = () => {
        const log = join(dir, "bootstrap-env.log");
        return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
      };

      it("PATH starts with the directory of the node running deploy, even when another node is first on the caller's PATH", () => {
        rmSync(join(engine, "node_modules"), { recursive: true });
        const decoy = join(dir, "decoy-bin");
        mkdirSync(decoy);

        const result = run({ ...INTERACTIVE, ...recordingBootstrap(), PATH: `${decoy}:${process.env.PATH}` });

        expect(result.status, result.stderr).toBe(0);
        expect(seen()).toContain(`pathhead=${dirname(process.execPath)}`);
        expect(bootstrapRuns()).toHaveLength(1);
      });

      it("the admin token, the encryption key and the Cloudflare API token are not passed down, while deploy itself still uses them", () => {
        rmSync(join(engine, "node_modules"), { recursive: true });

        const result = run({
          ...recordingBootstrap(),
          SPLITMIND_ADMIN_TOKEN: adminToken,
          SPLITMIND_ENCRYPTION_KEY: encryptionKey,
          CLOUDFLARE_API_TOKEN: "fake-cloudflare-api-token-for-the-test",
        });

        expect(result.status, result.stderr).toBe(0);
        expect(seen()).toEqual(
          expect.arrayContaining(["SPLITMIND_ADMIN_TOKEN=unset", "SPLITMIND_ENCRYPTION_KEY=unset", "CLOUDFLARE_API_TOKEN=unset"]),
        );
        // Deploy's own environment is untouched: it still put both secrets from the environment and verified with them.
        expect(readAccount().secretValues[ADMIN_NAME]).toBeDefined();
        expect(calls().filter((call) => call.startsWith("secret put"))).toHaveLength(2);
        expect(result.stdout).toContain("==> Verify");
      });

      it("the legacy Cloudflare global API key and account email are not passed down either (#208)", () => {
        rmSync(join(engine, "node_modules"), { recursive: true });

        const result = run({
          ...INTERACTIVE,
          ...recordingBootstrap(),
          CLOUDFLARE_API_KEY: "fake-cloudflare-global-api-key-for-the-test",
          CLOUDFLARE_EMAIL: "someone@example.invalid",
        });

        expect(result.status, result.stderr).toBe(0);
        expect(bootstrapRuns()).toHaveLength(1);
        expect(seen()).toEqual(expect.arrayContaining(["CLOUDFLARE_API_KEY=unset", "CLOUDFLARE_EMAIL=unset"]));
        expect(seen()).not.toContain("CLOUDFLARE_API_KEY=set");
        expect(seen()).not.toContain("CLOUDFLARE_EMAIL=set");
      });

      it("every other credential name wrangler reads is not passed down either (#213 R4)", () => {
        rmSync(join(engine, "node_modules"), { recursive: true });
        const names = [
          "CLOUDFLARE_API_USER_SERVICE_KEY",
          "CLOUDFLARE_ACCESS_CLIENT_ID",
          "CLOUDFLARE_ACCESS_CLIENT_SECRET",
          "WRANGLER_CF_AUTHORIZATION_TOKEN",
          "WRANGLER_BASIN_SQL_AUTH_TOKEN",
        ];

        const result = run({
          ...INTERACTIVE,
          ...recordingBootstrap(),
          ...Object.fromEntries(names.map((name) => [name, `fake-${name.toLowerCase()}-for-the-test`])),
        });

        expect(result.status, result.stderr).toBe(0);
        expect(bootstrapRuns()).toHaveLength(1);
        expect(seen()).toEqual(expect.arrayContaining(names.map((name) => `${name}=unset`)));
        for (const name of names) expect(seen(), name).not.toContain(`${name}=set`);
        for (const name of names) expect(result.stdout + result.stderr).not.toContain(`fake-${name.toLowerCase()}-for-the-test`);
      });

      it("the deprecated wrangler aliases CF_API_TOKEN, CF_API_KEY and CF_EMAIL are not passed down either (#213)", () => {
        rmSync(join(engine, "node_modules"), { recursive: true });

        const result = run({
          ...INTERACTIVE,
          ...recordingBootstrap(),
          CF_API_TOKEN: "fake-cf-api-token-alias-for-the-test",
          CF_API_KEY: "fake-cf-global-api-key-alias-for-the-test",
          CF_EMAIL: "someone@example.invalid",
        });

        expect(result.status, result.stderr).toBe(0);
        expect(bootstrapRuns()).toHaveLength(1);
        expect(seen()).toEqual(expect.arrayContaining(["CF_API_TOKEN=unset", "CF_API_KEY=unset", "CF_EMAIL=unset"]));
        for (const name of ["CF_API_TOKEN", "CF_API_KEY", "CF_EMAIL"]) expect(seen()).not.toContain(`${name}=set`);
        // The names the earlier tests cover are still dropped, and the values never appear in deploy's output.
        expect(result.stdout + result.stderr).not.toContain("fake-cf-api-token-alias-for-the-test");
        expect(result.stdout + result.stderr).not.toContain("fake-cf-global-api-key-alias-for-the-test");
      });

      it("other variables still reach bootstrap (the fake's own FAKE_* settings work)", () => {
        rmSync(join(engine, "node_modules"), { recursive: true });

        const result = run({ ...INTERACTIVE, ...recordingBootstrap() });

        expect(result.status, result.stderr).toBe(0);
        expect(existsSync(join(engine, "node_modules"))).toBe(true);
      });
    });

    describe("R4: a rejected API token is not a reason to open a browser", () => {
      const API = { CLOUDFLARE_API_TOKEN: "fake-cloudflare-api-token-for-the-test" };
      const REJECTED =
        "deploy: Cloudflare rejected CLOUDFLARE_API_TOKEN (wrangler whoami failed); check the token and its permissions.";
      const HINT = "    (wrangler whoami failed; if you are logged in, the cause is in wrangler's output above)";

      it("(a) CLOUDFLARE_API_TOKEN set and whoami --json failing, interactive: no login call, the rejected message, exit 1", () => {
        const result = run({ ...INTERACTIVE, ...API, FAKE_LOGGED_OUT: "1" });

        expect(result.status).toBe(1);
        expect(calls()).toEqual(["whoami --json"]);
        expect(result.stderr).toContain(REJECTED);
        expect(result.stdout).not.toContain("opening a browser");
        expect(result.stderr).not.toContain(API.CLOUDFLARE_API_TOKEN);
        expect(result.stdout).not.toContain(API.CLOUDFLARE_API_TOKEN);
      });

      it("(a) the same when not interactive (the CI case)", () => {
        const result = run({ ...API, FAKE_LOGGED_OUT: "1" });

        expect(result.status).toBe(1);
        expect(calls()).toEqual(["whoami --json"]);
        expect(result.stderr).toContain("Cloudflare rejected CLOUDFLARE_API_TOKEN");
        expect(result.stderr).not.toContain("not logged in to Cloudflare");
      });

      it("(a) with the API token set and whoami working, nothing changes (control)", () => {
        const result = run({ ...INTERACTIVE, ...API });

        expect(result.status, result.stderr).toBe(0);
        expect(calls().filter((call) => call.startsWith("whoami"))).toEqual(["whoami --json"]);
      });

      it("(b) without an API token, after a failed whoami (not interactive), stdout says the cause is in wrangler's output", () => {
        const result = run({ FAKE_LOGGED_OUT: "1" });

        expect(result.status).toBe(1);
        expect(result.stdout).toContain(HINT);
        // The pinned message stays.
        expect(result.stderr).toContain("deploy: not logged in to Cloudflare. Run (cd vendor/open-connector && npx wrangler login)");
      });

      it("(b) the same line follows the failed whoami before the browser opens (interactive)", () => {
        const result = run({ ...INTERACTIVE, FAKE_LOGGED_OUT: "1" });

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(HINT);
        expect(result.stdout).toContain("    Not logged in to Cloudflare: opening a browser to log in (wrangler login)");
        expect(result.stdout.indexOf(HINT)).toBeLessThan(result.stdout.indexOf("opening a browser"));
      });

      it("(b) a successful whoami prints no such line", () => {
        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).not.toContain("wrangler whoami failed");
      });
    });

    describe("R5: docs and header", () => {
      it("CONTRIBUTING.md no longer tells a new contributor to clone with --recurse-submodules and bootstrap first", () => {
        const text = readFileSync(join(repo, "CONTRIBUTING.md"), "utf8");

        expect(text).not.toContain("--recurse-submodules");
        expect(text).toContain("npm run deploy");
      });

      it("deploy.ts's header comment stays within 120 columns and no longer says secrets only ever go to wrangler", () => {
        const header = readFileSync(join(repo, "scripts/deploy.ts"), "utf8").split("\nimport ")[0]!;

        for (const line of header.split("\n")) expect(line.length, line).toBeLessThanOrEqual(120);
        expect(header).not.toMatch(/go to wrangler on stdin only/);
        expect(header.replace(/\s*\n\/\/\s*/g, " ")).toMatch(/admin token[^.]*(verify|origin)|(verify|origin)[^.]*admin token/i);
      });
    });
  });
});

// #199: spawnSync reports an error for a wrangler that DID start too (EPIPE, ENOBUFS, ETIMEDOUT). Only a wrangler that
// could not be found (ENOENT) or run (EACCES) is sent to bootstrap.
describe("a wrangler that started but failed is not sent to bootstrap (#199)", { timeout: 30_000 }, () => {
  let healthStub: string;
  beforeEach(() => {
    healthStub = join(dir, "health-stub.mjs");
    writeFileSync(healthStub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}) {
    return deployWith({ NODE_OPTIONS: `--import=${healthStub}`, ...env });
  }

  function flooded(): string[] {
    return (readAccount().flooded ?? []).map((value) => value.replace(/\n$/, ""));
  }

  const BASE64_43 = /[A-Za-z0-9+/]{43}=/;

  it("A1: a generated admin-token put that overflows wrangler's output says the token was not set and to rotate, not bootstrap", () => {
    const result = run({ ...INTERACTIVE, FAKE_FLOOD_ON_PUT: ADMIN });

    expect(result.status, result.stderr).toBe(1);
    // The key put (not flooded) landed; the admin put is the one that was attempted and flooded.
    expect(readAccount().calls.filter((call) => call.startsWith("secret put")).map((call) => call.split(" ")[2])).toEqual([
      KEY,
      ADMIN,
    ]);
    expect(result.stderr).toMatch(/admin token was not set/i);
    expect(result.stderr).toContain("rotate the admin token");
    expect(result.stderr).not.toMatch(/bootstrap/i);
    expect(result.stderr).not.toContain("could not start wrangler");
    const [token] = flooded();
    expect(token).toMatch(BASE64_43);
    const output = result.stdout + result.stderr;
    expect(output).not.toContain(token!);
    expect(output).not.toContain(token!.slice(0, 20));
    expect(output).not.toContain("Admin token (shown once");
    // The key that did land is not printed either.
    expect(output).not.toContain(readAccount().secretValues[KEY]!.replace(/\n$/, ""));
  });

  it("A2: a generated encryption-key put that overflows wrangler's output says the key was not set, with no bootstrap and no rotation hint", () => {
    const result = run({ ...INTERACTIVE, FAKE_FLOOD_ON_PUT: KEY });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/encryption key was not set/i);
    expect(result.stderr).not.toMatch(/bootstrap/i);
    expect(result.stderr).not.toContain("could not start wrangler");
    expect(result.stderr).not.toContain("rotate the admin token");
    expect(result.stderr).not.toContain("the put may have landed anyway");
    // Only the key was attempted; the admin token is never generated after it.
    expect(readAccount().calls.filter((call) => call.startsWith("secret put")).map((call) => call.split(" ")[2])).toEqual([KEY]);
    const [value] = flooded();
    expect(value).toMatch(BASE64_43);
    const output = result.stdout + result.stderr;
    expect(output).not.toContain(value!);
    expect(output).not.toContain(value!.slice(0, 20));
    expect(output).not.toContain("Admin token (shown once");
  });

  it("A3: an environment-sourced put that overflows wrangler's output names failed (ENOBUFS), never bootstrap, never the value", () => {
    const result = run({
      SPLITMIND_ADMIN_TOKEN: adminToken,
      SPLITMIND_ENCRYPTION_KEY: encryptionKey,
      FAKE_FLOOD_ON_PUT: KEY,
    });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`wrangler secret put ${KEY} failed (ENOBUFS)`);
    expect(result.stderr).not.toMatch(/bootstrap/i);
    expect(result.stderr).not.toContain("could not start wrangler");
    const output = result.stdout + result.stderr;
    expect(output).not.toContain(encryptionKey);
    expect(output).not.toContain(adminToken);
    expect(output).not.toContain(encryptionKey.slice(0, 20));
    expect(output).not.toContain(adminToken.slice(0, 20));
  });

  it("A3: the same for the admin token taken from the environment", () => {
    const result = run({
      SPLITMIND_ADMIN_TOKEN: adminToken,
      SPLITMIND_ENCRYPTION_KEY: encryptionKey,
      FAKE_FLOOD_ON_PUT: ADMIN,
    });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`wrangler secret put ${ADMIN} failed (ENOBUFS)`);
    expect(result.stderr).not.toMatch(/bootstrap/i);
    const output = result.stdout + result.stderr;
    expect(output).not.toContain(encryptionKey);
    expect(output).not.toContain(adminToken);
    expect(output).not.toContain(adminToken.slice(0, 20));
  });

  it("decision 3: a whoami that overflows wrangler's output is a failed login check, not a missing wrangler", () => {
    const result = deployWith({ FAKE_FLOOD_ON_WHOAMI: "1" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toMatch(/bootstrap/i);
    expect(result.stderr).not.toContain("could not start wrangler");
    expect(result.stderr).toContain("deploy: wrangler whoami --json failed (ENOBUFS)");
  });

  describe("A4: a wrangler that cannot be found or run still gets the bootstrap hint", () => {
    it("ENOENT during a generated put", () => {
      const result = run({ ...INTERACTIVE, FAKE_BREAK_AFTER_SECRET_LIST: "1" });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("could not start wrangler");
      expect(result.stderr).toContain("run scripts/bootstrap.sh first");
      expect(result.stderr).not.toMatch(/was not set/);
    });

    it("ENOENT during an environment-sourced put", () => {
      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey, FAKE_BREAK_AFTER_SECRET_LIST: "1" });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("could not start wrangler");
      expect(result.stderr).toContain("run scripts/bootstrap.sh first");
      expect(result.stderr).not.toMatch(/failed \(ENOENT\)/);
    });

    it("EACCES (wrangler is not executable) during a generated put", () => {
      const result = run({ ...INTERACTIVE, FAKE_NOEXEC_AFTER_SECRET_LIST: "1" });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("could not start wrangler");
      expect(result.stderr).toContain("run scripts/bootstrap.sh first");
      expect(result.stderr).not.toMatch(/was not set/);
      expect(readAccount().calls.filter((call) => call.startsWith("secret put"))).toEqual([]);
    });
  });
});

// #204: the end-of-run verify sends the admin token to state.origin once /health says ok. A mistyped --origin (or a
// stale saved one) whose /health answers ok must not get it, so verify runs only when state.origin is one of the targets
// the LAST `wrangler deploy` of this run reported. The stand-in Worker answers /health for any host, as such a host would.
describe("deploy sends the admin token only to a target of this deploy (#204)", { timeout: 30_000 }, () => {
  const WORKERS_DEV = "https://splitmind.fake-subdomain.workers.dev";
  const TYPO = "https://typo.example";
  const SAVED = "https://saved.example";
  const NOT_AMONG = "is not among this deploy's targets";
  const RUN_LINE = "==> Deployed. Run npm run verify to check it (it asks for the admin token).";
  const hostOf = (origin: string) => new URL(origin).host;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const count = (text: string, needle: string) => text.split(needle).length - 1;

  let stub: string;
  let verifyLog: string;
  beforeEach(() => {
    stub = join(dir, "worker-stub.mjs");
    verifyLog = join(dir, "verify-requests.ndjson");
    writeFileSync(stub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}, ...args: string[]) {
    return deployWith({ NODE_OPTIONS: `--import=${stub}`, FAKE_VERIFY_LOG: verifyLog, ...env }, ...args);
  }

  function requests(): { method: string; host: string; path: string; auth: string }[] {
    return existsSync(verifyLog)
      ? readFileSync(verifyLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { method: string; host: string; path: string; auth: string })
      : [];
  }

  function saveOrigin(origin: string): void {
    writeFileSync(
      join(checkout, "splitmind.local.json"),
      JSON.stringify({
        workerName: "splitmind",
        d1: { name: "splitmind-db", id: "d1-id-0" },
        kv: {
          transit: { title: "splitmind-transit-files", id: "kv-id-0" },
          oauth: { title: "splitmind-oauth", id: "kv-id-1" },
        },
        origin,
      }),
    );
  }

  const targets = (...list: string[]) => ({ FAKE_DEPLOY_TARGETS: JSON.stringify(list) });
  const envToken = { SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey };

  // Round 3 (R8): the line deploy prints when it skips verify because the origin is not one of the targets. It names the
  // origin that was checked and does not suggest a workers.dev URL (a Worker configured for another origin fails the
  // issuer check there).
  // #219: the originProblem path's stdout line (its stderr line is unchanged).
  const PROBLEM_LINE = (origin: string) => `==> Deployed, but verify cannot run against ${origin}; re-run npm run deploy -- --origin <an https origin>.`;
  const SKIP_PREFIX = "==> Deployed, but verify did not run.";
  const SKIP_LINE = (origin: string) =>
    `${SKIP_PREFIX} If ${origin} is right (a custom domain routed in the dashboard), run npm run verify and confirm it; if not, re-run npm run deploy -- --origin <the right origin>.`;

  /** Verify was skipped: nothing carried the admin token to anyone, the health check still ran, and the run is a success. */
  function expectSkipped(result: ReturnType<typeof run>, origin: string, targetText: string): void {
    // No request to any host carried an Authorization header.
    expect(requests().filter((request) => request.auth !== "")).toEqual([]);
    expect(requests().filter((request) => request.path !== "/health")).toEqual([]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`deploy: not running verify: ${origin} ${NOT_AMONG} (${targetText})`);
    expect(result.stdout).toContain(SKIP_LINE(origin));
    expect(result.stdout).not.toContain("Run npm run verify to check it");
    expect(result.stdout).not.toContain("To check it, run npm run verify");
    expect(result.stdout).not.toContain("==> Verify");
    expect(result.stdout).not.toContain("==> Deployed. Open");
    expect(result.stdout).not.toMatch(/^(PASS|FAIL) {2}/m);
    // The health check is unchanged: it still asked the origin.
    expect(requests().some((request) => request.path === "/health" && request.host === hostOf(origin))).toBe(true);
  }

  describe("A1: the origin is not among the deploy's targets", () => {
    it("a saved origin that is not a target, generated token: verify skipped, token never sent, printed once on stdout only", () => {
      saveOrigin(TYPO);

      const result = run({ ...INTERACTIVE });

      expectSkipped(result, TYPO, WORKERS_DEV);
      const token = readAccount().secretValues[ADMIN]!.replace(/\n$/, "");
      expect(count(result.stdout, token)).toBe(1);
      expect(count(result.stderr, token)).toBe(0);
    });

    it("the same with the token from the environment: skipped, and the token is not printed anywhere", () => {
      saveOrigin(TYPO);

      const result = run({ ...envToken });

      expectSkipped(result, TYPO, WORKERS_DEV);
      for (const output of [result.stdout, result.stderr]) {
        expect(output).not.toContain(adminToken);
        expect(output).not.toContain(encryptionKey);
      }
      expect(requests().some((request) => request.auth === sha(`Bearer ${adminToken}`))).toBe(false);
    });

    it("a mistyped --origin with nothing saved is skipped the same way", () => {
      const result = run({ ...INTERACTIVE }, "--origin", TYPO);

      expectSkipped(result, TYPO, WORKERS_DEV);
    });

    it("--origin overrides a saved origin: the flag's origin is the one checked against the targets", () => {
      saveOrigin(WORKERS_DEV);

      const result = run({ ...INTERACTIVE }, "--origin", TYPO);

      expectSkipped(result, TYPO, WORKERS_DEV);
    });

    it("names every target, joined by a comma and a space, in the order wrangler reported them", () => {
      saveOrigin(TYPO);

      const result = run({ ...INTERACTIVE, ...targets(WORKERS_DEV, "https://second.example", "https://first.example") });

      expectSkipped(result, TYPO, `${WORKERS_DEV}, https://second.example, https://first.example`);
    });

    it("the match is exact: a longer host, another scheme or a subdomain of the saved origin is not a match", () => {
      saveOrigin(SAVED);

      const result = run({
        ...INTERACTIVE,
        ...targets("https://saved.example.evil.test", "http://saved.example", "https://sub.saved.example", "https://saved.example:8443"),
      });

      expectSkipped(
        result,
        SAVED,
        "https://saved.example.evil.test, http://saved.example, https://sub.saved.example, https://saved.example:8443",
      );
    });

    it("only one trailing slash is stripped from a target: https://saved.example// is not https://saved.example", () => {
      saveOrigin(SAVED);

      const result = run({ ...INTERACTIVE, ...targets(`${SAVED}//`) });

      expectSkipped(result, SAVED, `${SAVED}//`);
    });
  });

  describe("A2 (control): the origin is among the deploy's targets", () => {
    it("a saved origin that the deploy reported: verify runs with the token, as before", () => {
      saveOrigin(SAVED);

      const result = run({ ...INTERACTIVE, ...targets(WORKERS_DEV, SAVED) });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("==> Verify");
      expect(result.stdout).toMatch(/^All \d+ checks passed\.$/m);
      expect(result.stdout).toContain('PASS  GET /health returns {"ok":true}  (200)');
      expect(result.stderr).not.toContain(NOT_AMONG);
      expect(result.stdout).not.toContain(RUN_LINE);
      const token = readAccount().secretValues[ADMIN]!.replace(/\n$/, "");
      const created = requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens");
      expect(created).toHaveLength(1);
      expect(created[0]!.host).toBe(hostOf(SAVED));
      expect(created[0]!.auth).toBe(sha(`Bearer ${token}`));
    });

    // #219: origins are compared exactly, so a target written with a trailing slash is not the origin.
    it("a target that carries one trailing slash is not a match: compared exactly, verify is skipped (#219)", () => {
      saveOrigin(SAVED);

      const result = run({ ...envToken, ...targets(`${SAVED}/`) });

      expectSkipped(result, SAVED, `${SAVED}/`);
      expect(requests().some((request) => request.auth === sha(`Bearer ${adminToken}`))).toBe(false);
    });

    it("a --origin that the deploy reported verifies", () => {
      const result = run({ ...envToken, ...targets(SAVED) }, "--origin", SAVED);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("==> Verify");
      expect(result.stderr).not.toContain(NOT_AMONG);
    });
  });

  describe("A3: no usable record of this deploy's targets", () => {
    it("no output file at all: skipped, with none reported", () => {
      saveOrigin(TYPO);

      const result = run({ ...INTERACTIVE, FAKE_NO_DEPLOY_OUTPUT: "1" });

      expectSkipped(result, TYPO, "none reported");
    });

    it("an empty target list: skipped, with none reported", () => {
      saveOrigin(TYPO);

      const result = run({ ...INTERACTIVE, FAKE_DEPLOY_TARGETS: "[]" });

      expectSkipped(result, TYPO, "none reported");
    });

    it("a deploy entry with no targets key: skipped, with none reported", () => {
      saveOrigin(TYPO);

      const result = run({ ...INTERACTIVE, FAKE_DEPLOY_TARGETS: "null" });

      expectSkipped(result, TYPO, "none reported");
    });

    it("no output file with the token from the environment: skipped, token never printed", () => {
      saveOrigin(SAVED);

      const result = run({ ...envToken, FAKE_NO_DEPLOY_OUTPUT: "1" });

      expectSkipped(result, SAVED, "none reported");
      expect(result.stdout + result.stderr).not.toContain(adminToken);
    });
  });

  describe("the last deploy of the run decides", () => {
    it("no origin yet: the first deploy reports the workers.dev URL, the redeploy's targets are the ones that count", () => {
      const elsewhere = "https://elsewhere.example";

      const result = run({
        ...INTERACTIVE,
        FAKE_DEPLOY_TARGETS_PER_DEPLOY: JSON.stringify([[WORKERS_DEV], [elsewhere]]),
      });

      expect(readAccount().deployedOrigins).toEqual(["", WORKERS_DEV]);
      expectSkipped(result, WORKERS_DEV, elsewhere);
    });

    it("no origin yet and the redeploy reports it too: verify runs (control)", () => {
      const result = run({
        ...INTERACTIVE,
        FAKE_DEPLOY_TARGETS_PER_DEPLOY: JSON.stringify([[WORKERS_DEV], ["https://custom.example", WORKERS_DEV]]),
      });

      expect(readAccount().deployedOrigins).toEqual(["", WORKERS_DEV]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("==> Verify");
      expect(result.stderr).not.toContain(NOT_AMONG);
    });

    it("no origin yet and the redeploy reports no targets: skipped, with none reported", () => {
      // The first deploy must report the URL (that is how the origin is learned), so only the second one is empty.
      const result = run({
        ...INTERACTIVE,
        FAKE_DEPLOY_TARGETS_PER_DEPLOY: JSON.stringify([[WORKERS_DEV], []]),
      });

      expectSkipped(result, WORKERS_DEV, "none reported");
    });
  });

  describe("ordering with the other guards", () => {
    it("the https message wins when the origin is both non-https and not a target", () => {
      saveOrigin("http://typo.example");

      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("deploy: not running verify against http://typo.example: use https");
      expect(result.stderr).not.toContain(NOT_AMONG);
      expect(result.stdout).toContain(PROBLEM_LINE("http://typo.example"));
      expect(result.stdout).not.toContain(RUN_LINE);
      expect(requests().filter((request) => request.auth !== "")).toEqual([]);
    });

    it("a failing health check still stops the run first (exit 1, the health message), before any skip message", () => {
      saveOrigin(TYPO);

      const result = run({ ...INTERACTIVE, FAKE_HEALTH_DOWN: "1" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('deploy: /health did not return {"ok":true}');
      expect(result.stderr).not.toContain(NOT_AMONG);
      expect(result.stdout).not.toContain(RUN_LINE);
      expect(requests().filter((request) => request.auth !== "")).toEqual([]);
    });

    // #219: "run npm run verify" sends the admin token to the origin the person types, so with no token in hand an origin that
    // is not a target gets the same skip line as when there is one (and no stderr line: nothing is being refused).
    it("with no admin token to verify with, a non-target origin gets the skip line, not 'run npm run verify': exit 0, nothing sent (#219)", () => {
      saveOrigin(TYPO);
      setAccount({
        ...readAccount(),
        secrets: [ADMIN, KEY],
        secretValues: { [ADMIN]: adminToken, [KEY]: encryptionKey },
      });

      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(SKIP_LINE(TYPO));
      expect(result.stdout).not.toContain(RUN_LINE);
      expect(result.stdout).not.toContain("Run npm run verify to check it");
      expect(result.stderr).not.toContain("not running verify");
      expect(result.stderr).not.toContain(NOT_AMONG);
      expect(result.stdout).not.toContain("==> Verify");
      expect(requests().filter((request) => request.auth !== "")).toEqual([]);
    });

    // #1493 B3: an old saved origin that is not canonical (a trailing slash) can never be verified, so with no token in hand
    // the line says so instead of suggesting `npm run verify`, which would refuse it too. No stderr line: nothing is refused.
    it("with no admin token and a saved origin that is not canonical: the problem line, not 'run npm run verify' or the skip line (#1493)", () => {
      saveOrigin("https://x.example/");
      setAccount({ ...readAccount(), secrets: [ADMIN, KEY], secretValues: { [ADMIN]: adminToken, [KEY]: encryptionKey } });

      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(PROBLEM_LINE("https://x.example/"));
      expect(result.stdout).not.toContain("Run npm run verify");
      expect(result.stdout).not.toContain("If https://x.example/ is right");
      expect(result.stdout).not.toContain(SKIP_PREFIX);
      expect(result.stdout).not.toContain("==> Verify");
      expect(result.stderr).not.toContain("not running verify");
      expect(result.stderr).not.toContain("deploy:");
      expect(result.stderr).toBe("");
      expect(requests().filter((request) => request.auth !== "")).toEqual([]);
    });

    // #235 C1: the health check builds its URL with new URL("/health", origin), so an old saved origin with a trailing slash
    // asks for /health, not //health. The stand-in serves //health like /health but logs the raw path, so the log tells them apart.
    it("a saved origin with a trailing slash: the health check requests /health, never //health (#235)", () => {
      saveOrigin("https://x.example/");
      setAccount({ ...readAccount(), secrets: [ADMIN, KEY], secretValues: { [ADMIN]: adminToken, [KEY]: encryptionKey } });

      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      const paths = requests()
        .filter((request) => request.host === "x.example")
        .map((request) => `${request.method} ${request.path}`);
      expect(paths).toContain("GET /health");
      expect(paths.filter((path) => path.includes("//"))).toEqual([]);
      expect(requests().filter((request) => request.auth !== "")).toEqual([]);
    });

    it("a canonical saved origin: the health check still requests exactly /health (control, #235)", () => {
      saveOrigin(SAVED);
      setAccount({ ...readAccount(), secrets: [ADMIN, KEY], secretValues: { [ADMIN]: adminToken, [KEY]: encryptionKey } });

      const result = run({ ...INTERACTIVE, ...targets(WORKERS_DEV, SAVED) });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      const paths = requests()
        .filter((request) => request.host === hostOf(SAVED))
        .map((request) => `${request.method} ${request.path}`);
      expect(paths).toContain("GET /health");
      expect(paths.filter((path) => path.includes("//"))).toEqual([]);
    });

    // #235 C2: with no token the advice is `npm run verify`, which accepts http to 127.0.0.1 and [::1], so a saved loopback
    // http origin gets the targets line (run-verify when it is a target, the skip line when not), not "verify cannot run".
    describe("no admin token and a saved loopback http origin (#235)", () => {
      const noToken = () =>
        setAccount({ ...readAccount(), secrets: [ADMIN, KEY], secretValues: { [ADMIN]: adminToken, [KEY]: encryptionKey } });

      const loopback = "http://127.0.0.1:8787";

      // #1501 S2: the skip line's parenthetical says "a local server" for a loopback origin; nothing else in the line changes.
      const LOCAL_SKIP_LINE = (origin: string) =>
        `${SKIP_PREFIX} If ${origin} is right (a local server), run npm run verify and confirm it; if not, re-run npm run deploy -- --origin <the right origin>.`;

      it(`${loopback}, not a target: the skip line saying '(a local server)', not 'verify cannot run'; exit 0, nothing carries a token (#235, #1501)`, () => {
        saveOrigin(loopback);
        noToken();

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(LOCAL_SKIP_LINE(loopback));
        expect(result.stdout).not.toContain("a custom domain routed in the dashboard");
        expect(result.stdout).not.toContain("verify cannot run");
        expect(result.stdout).not.toContain("==> Verify");
        expect(result.stderr).toBe("");
        expect(requests().filter((request) => request.auth !== "")).toEqual([]);
      });

      it(`${loopback}, a target of this deploy: the run-verify line, not 'verify cannot run' (#235)`, () => {
        saveOrigin(loopback);
        noToken();

        const result = run({ ...INTERACTIVE, ...targets(WORKERS_DEV, loopback) });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(RUN_LINE);
        expect(result.stdout).not.toContain("verify cannot run");
        expect(result.stdout).not.toContain(SKIP_PREFIX);
        expect(result.stdout).not.toContain("==> Verify");
        expect(result.stderr).toBe("");
        expect(requests().filter((request) => request.auth !== "")).toEqual([]);
      });

      // #1501 A2 controls: only a loopback origin changes the wording.
      it("control: a non-loopback custom-domain origin that is not a target keeps '(a custom domain routed in the dashboard)' (#1501)", () => {
        saveOrigin(TYPO);
        noToken();

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(SKIP_LINE(TYPO));
        expect(result.stdout).toContain("(a custom domain routed in the dashboard)");
        expect(result.stdout).not.toContain("a local server");
        expect(result.stderr).toBe("");
        expect(requests().filter((request) => request.auth !== "")).toEqual([]);
      });

      it("control: a hostname that merely starts with 127.0.0.1 is not loopback and keeps the custom-domain wording (#1501)", () => {
        const lookalike = "https://127.0.0.1.example";
        saveOrigin(lookalike);
        noToken();

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(SKIP_LINE(lookalike));
        expect(result.stdout).not.toContain("a local server");
      });

      // #1501 N3: deploy's template-value gate rejects `[` and `]`, so a saved [::1] origin is refused earlier (exit 1), before
      // verify or any skip line. The gate deliberately excludes the brackets; this pins that it does.
      it("a saved http://[::1]:8787 origin is refused by the template-value gate: exit 1, nothing carries a token (#1501)", () => {
        saveOrigin("http://[::1]:8787");
        noToken();

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toContain("unsafe value for <public-origin>");
        expect(result.stdout).not.toContain(SKIP_PREFIX);
        expect(result.stdout).not.toContain("==> Verify");
        expect(requests().filter((request) => request.auth !== "")).toEqual([]);
      });

      it("control: a non-canonical origin (trailing slash) still gets 'verify cannot run' (#235)", () => {
        saveOrigin("https://x.example/");
        noToken();

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(PROBLEM_LINE("https://x.example/"));
        expect(result.stdout).not.toContain(RUN_LINE);
        expect(result.stdout).not.toContain(SKIP_PREFIX);
        expect(result.stderr).toBe("");
        expect(requests().filter((request) => request.auth !== "")).toEqual([]);
      });

      it("control: a loopback http origin with a non-canonical form (trailing slash) still gets 'verify cannot run' (#235)", () => {
        saveOrigin("http://127.0.0.1:8787/");
        noToken();

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(PROBLEM_LINE("http://127.0.0.1:8787/"));
        expect(result.stdout).not.toContain(SKIP_PREFIX);
        expect(result.stderr).toBe("");
      });

      it("control: http to a non-loopback host still gets 'verify cannot run' (#235)", () => {
        saveOrigin("http://example.com");
        noToken();

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain(PROBLEM_LINE("http://example.com"));
        expect(result.stdout).not.toContain(RUN_LINE);
        expect(result.stdout).not.toContain(SKIP_PREFIX);
        expect(result.stderr).toBe("");
        expect(requests().filter((request) => request.auth !== "")).toEqual([]);
      });
    });

    it("with no admin token and an origin that IS a target: the run-verify line stays, no stderr line (control, #219)", () => {
      saveOrigin(SAVED);
      setAccount({
        ...readAccount(),
        secrets: [ADMIN, KEY],
        secretValues: { [ADMIN]: adminToken, [KEY]: encryptionKey },
      });

      const result = run({ ...INTERACTIVE, ...targets(WORKERS_DEV, SAVED) });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(RUN_LINE);
      expect(result.stdout).not.toContain(SKIP_PREFIX);
      expect(result.stdout).not.toContain("==> Verify");
      expect(result.stderr).not.toContain("not running verify");
      expect(requests().filter((request) => request.auth !== "")).toEqual([]);
    });

    it("with no admin token and no targets reported, the origin is not among them: the skip line says none (#219)", () => {
      saveOrigin(SAVED);
      setAccount({ ...readAccount(), secrets: [ADMIN, KEY], secretValues: { [ADMIN]: adminToken, [KEY]: encryptionKey } });

      const result = run({ ...INTERACTIVE, FAKE_DEPLOY_TARGETS: "[]" });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(SKIP_LINE(SAVED));
      expect(result.stdout).not.toContain(RUN_LINE);
      expect(result.stderr).not.toContain("not running verify");
    });
  });

  describe("round 2/3: what the skip tells the person to run (R1, R8)", () => {
    it("a target that is a prefix of the origin is not a match: https://saved.example does not cover https://saved.example.evil", () => {
      saveOrigin("https://saved.example.evil");

      const result = run({ ...INTERACTIVE, ...targets(SAVED) });

      expectSkipped(result, "https://saved.example.evil", SAVED);
    });

    it("R8: the line names the origin that was checked and never suggests a workers.dev URL, even when the deploy reported one", () => {
      saveOrigin(TYPO);

      const result = run({ ...INTERACTIVE, ...targets("https://custom.example", WORKERS_DEV) });

      expectSkipped(result, TYPO, `https://custom.example, ${WORKERS_DEV}`);
      expect(result.stdout).not.toMatch(/npm run verify -- --origin/);
      expect(result.stdout).not.toContain(`--origin ${WORKERS_DEV}`);
      expect(result.stdout.split("\n").filter((line) => line.startsWith(SKIP_PREFIX))).toEqual([SKIP_LINE(TYPO)]);
    });

    it("#219: a non-https origin gets the problem line, and no admin token in hand gets the skip line for a non-target origin", () => {
      saveOrigin("http://typo.example");
      const https = run({ ...INTERACTIVE });
      expect(https.stdout).toContain(PROBLEM_LINE("http://typo.example"));
      expect(https.stdout).not.toContain(RUN_LINE);
      expect(https.stdout).not.toContain(SKIP_PREFIX);

      saveOrigin(TYPO);
      setAccount({ ...readAccount(), secrets: [ADMIN, KEY], secretValues: { [ADMIN]: adminToken, [KEY]: encryptionKey } });
      const noToken = run({ ...INTERACTIVE });
      expect(noToken.stdout).toContain(SKIP_LINE(TYPO));
      expect(noToken.stdout).not.toContain(RUN_LINE);
    });
  });

  describe("round 2: deploy records the last deploy's targets for npm run verify (R1)", () => {
    const savedState = () => JSON.parse(readFileSync(join(checkout, "splitmind.local.json"), "utf8")) as Record<string, unknown>;

    it("a first run writes lastTargets: the workers.dev URL the deploy reported, next to the origin it learned", () => {
      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stderr).toBe(0);
      expect(savedState().lastTargets).toEqual([WORKERS_DEV]);
      expect(savedState().origin).toBe(WORKERS_DEV);
    });

    it("after the redeploy it holds the LAST deploy's targets, not the first's", () => {
      const result = run({
        ...INTERACTIVE,
        FAKE_DEPLOY_TARGETS_PER_DEPLOY: JSON.stringify([[WORKERS_DEV], [WORKERS_DEV, "https://custom.example"]]),
      });

      expect(result.status, result.stderr).toBe(0);
      expect(savedState().lastTargets).toEqual([WORKERS_DEV, "https://custom.example"]);
    });

    it("targets are kept as wrangler reported them, in order, even when verify is skipped", () => {
      saveOrigin(TYPO);

      const result = run({ ...INTERACTIVE, ...targets("https://b.example", WORKERS_DEV, `${SAVED}/`) });

      expectSkipped(result, TYPO, `https://b.example, ${WORKERS_DEV}, ${SAVED}/`);
      expect(savedState().lastTargets).toEqual(["https://b.example", WORKERS_DEV, `${SAVED}/`]);
      expect(savedState().origin).toBe(TYPO);
    });

    it("a later run replaces them", () => {
      saveOrigin(SAVED);
      run({ ...INTERACTIVE, ...targets(WORKERS_DEV, SAVED) });
      expect(savedState().lastTargets).toEqual([WORKERS_DEV, SAVED]);

      const second = run({ ...envToken, ...targets(WORKERS_DEV) });

      expect(second.status, second.stderr).toBe(0);
      expect(savedState().lastTargets).toEqual([WORKERS_DEV]);
      expect(savedState().origin).toBe(SAVED);
    });

    it("the rest of the state file is untouched and holds no secret", () => {
      const result = run({ ...envToken });

      expect(result.status, result.stderr).toBe(0);
      const state = savedState();
      expect(Object.keys(state).sort()).toEqual(["d1", "kv", "lastTargets", "origin", "workerName"]);
      expect(JSON.stringify(state)).not.toContain(adminToken);
      expect(JSON.stringify(state)).not.toContain(encryptionKey);
    });
  });

  describe("round 3: an interrupted deploy leaves lastTargets that verify can trust (R5)", () => {
    const savedState = () => JSON.parse(readFileSync(join(checkout, "splitmind.local.json"), "utf8")) as Record<string, unknown>;
    const writeSaved = (origin: string, lastTargets: unknown) =>
      writeFileSync(
        join(checkout, "splitmind.local.json"),
        JSON.stringify({
          workerName: "splitmind",
          d1: { name: "splitmind-db", id: "d1-id-0" },
          kv: {
            transit: { title: "splitmind-transit-files", id: "kv-id-0" },
            oauth: { title: "splitmind-oauth", id: "kv-id-1" },
          },
          origin,
          lastTargets,
        }),
      );

    it("E3: a changed origin whose wrangler deploy fails leaves lastTargets [], so the next verify asks (and refuses non-interactively)", () => {
      writeSaved(WORKERS_DEV, [WORKERS_DEV]);

      const result = run({ ...envToken, FAKE_FAIL_DEPLOY: "1" }, "--origin", TYPO);

      expect(result.status).toBe(1);
      expect(readAccount().calls.some((call) => call.startsWith("deploy"))).toBe(true);
      expect(savedState().origin).toBe(TYPO);
      expect(savedState().lastTargets).toEqual([]);
      // The same checkout, the same script, a bare verify with the token in the environment.
      const verifyLogFile = join(dir, "verify-after.ndjson");
      const recorder = join(dir, "recorder.mjs");
      writeFileSync(
        recorder,
        [
          'import { appendFileSync } from "node:fs";',
          "globalThis.fetch = async (input, init = {}) => {",
          "  const url = new URL(String(input));",
          '  appendFileSync(process.env.REQUEST_LOG, JSON.stringify({ host: url.host, path: url.pathname }) + String.fromCharCode(10));',
          '  return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });',
          "};",
          "",
        ].join("\n"),
      );
      const { SPLITMIND_TEST_INTERACTIVE: _i, NODE_OPTIONS: _o, ...outer } = process.env;
      const verifyRun = spawnSync(process.execPath, [join(checkout, "scripts/verify-deployment.ts")], {
        cwd: checkout,
        encoding: "utf8",
        env: { ...outer, SPLITMIND_ADMIN_TOKEN: adminToken, NODE_OPTIONS: `--import=${recorder}`, REQUEST_LOG: verifyLogFile },
      });
      expect(existsSync(verifyLogFile) ? readFileSync(verifyLogFile, "utf8") : "").toBe("");
      expect(verifyRun.status, verifyRun.stdout + verifyRun.stderr).toBe(2);
      expect(verifyRun.stderr).toContain(
        `verify: ${TYPO} was not among the last deploy's targets (none); pass --origin <another host>, re-run npm run deploy, or pass --trust-origin`,
      );
    });

    it("an unchanged origin whose deploy fails keeps the saved list", () => {
      writeSaved(WORKERS_DEV, [WORKERS_DEV, "https://custom.example"]);

      const result = run({ ...envToken, FAKE_FAIL_DEPLOY: "1" });

      expect(result.status).toBe(1);
      expect(savedState().origin).toBe(WORKERS_DEV);
      expect(savedState().lastTargets).toEqual([WORKERS_DEV, "https://custom.example"]);
    });

    it("an explicit --origin equal to the saved one counts as unchanged: the saved list is kept", () => {
      writeSaved(WORKERS_DEV, [WORKERS_DEV]);

      const result = run({ ...envToken, FAKE_FAIL_DEPLOY: "1" }, "--origin", WORKERS_DEV);

      expect(result.status).toBe(1);
      expect(savedState().lastTargets).toEqual([WORKERS_DEV]);
    });

    it("a changed origin starts from [] even when the old list held the new origin, and a deploy that succeeds then records the new targets", () => {
      writeSaved(WORKERS_DEV, [WORKERS_DEV, SAVED]);

      const failed = run({ ...envToken, FAKE_FAIL_DEPLOY: "1" }, "--origin", SAVED);
      expect(failed.status).toBe(1);
      expect(savedState().lastTargets).toEqual([]);

      const ok = run({ ...envToken, ...targets(SAVED) }, "--origin", SAVED);
      expect(ok.status, ok.stderr).toBe(0);
      expect(savedState().lastTargets).toEqual([SAVED]);
    });
  });

  describe("round 2: docs (R3)", () => {
    it("the Verify step in docs/setup/cloudflare.md says it runs only for a target wrangler reported, and what to do with a custom domain", () => {
      const text = readFileSync(join(repo, "docs/setup/cloudflare.md"), "utf8");
      const start = text.indexOf("**Verify.**");
      expect(start, "the Verify step").toBeGreaterThan(-1);
      const step = text.slice(start, text.indexOf("\n\n", start)).replace(/\s+/g, " ");

      expect(step).toMatch(/target/i);
      expect(step).toContain("workers.dev");
      expect(step).toMatch(/custom domain/i);
      expect(step).toContain("npm run verify");
      expect(step).toContain("--trust-origin");
    });

    it("round 3 (R8): the step agrees with the skip line: confirm the origin, or re-run deploy with the right --origin; no workers.dev suggestion for verify", () => {
      const text = readFileSync(join(repo, "docs/setup/cloudflare.md"), "utf8");
      const start = text.indexOf("**Verify.**");
      const step = text.slice(start, text.indexOf("\n\n", start)).replace(/\s+/g, " ");

      expect(step).toContain("npm run deploy -- --origin");
      expect(step).toMatch(/confirm/i);
      expect(step).not.toMatch(/npm run verify -- --origin/);
    });
  });
});

// #210: the spawn-error path of wrangler() forwarded stderr that could hold a cut-off piece of a secret, a whoami that
// failed to spawn was reported as a login problem, and the generated-secret message dropped the failure code.
describe("spawn-error hardening (#210)", { timeout: 30_000 }, () => {
  let healthStub: string;
  beforeEach(() => {
    healthStub = join(dir, "health-stub.mjs");
    writeFileSync(healthStub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}) {
    return deployWith({ NODE_OPTIONS: `--import=${healthStub}`, ...env });
  }

  function putNames(): string[] {
    return readAccount()
      .calls.filter((call) => call.startsWith("secret put"))
      .map((call) => call.split(" ")[2]!);
  }

  const WITHHELD = "(wrangler's output was withheld because it may hold the secret)";
  const WITHHELD_LINE = /^ {4}\(wrangler's output was withheld because it may hold the secret\)$/gm;

  describe("decision 1: a spawn error on a put with a secret on stdin forwards none of wrangler's stderr", () => {
    it("A1: a generated admin token put that echoes the first 20 characters and then floods stdout leaks no prefix, and says the output was withheld", () => {
      const result = run({ ...INTERACTIVE, FAKE_PREFIX_FLOOD_ON_PUT: ADMIN });

      expect(result.status, result.stderr).toBe(1);
      expect(putNames()).toEqual([KEY, ADMIN]);
      const [token] = (readAccount().flooded ?? []).map((value) => value.replace(/\n$/, ""));
      expect(token).toMatch(/[A-Za-z0-9+/]{43}=/);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain(token!.slice(0, 20));
      expect(output).not.toContain(token!.slice(0, 8));
      expect(result.stderr).toContain(WITHHELD);
      expect(result.stderr.match(WITHHELD_LINE)).toHaveLength(1);
      // Wrangler's own words went nowhere either.
      expect(output).not.toContain("fake wrangler debug log");
      // The rest of the existing contract holds.
      expect(result.stderr).toMatch(/admin token was not set/i);
      expect(result.stderr).not.toMatch(/bootstrap/i);
    });

    it("A1: the same for a generated encryption key put", () => {
      const result = run({ ...INTERACTIVE, FAKE_PREFIX_FLOOD_ON_PUT: KEY });

      expect(result.status, result.stderr).toBe(1);
      const [value] = (readAccount().flooded ?? []).map((v) => v.replace(/\n$/, ""));
      const output = result.stdout + result.stderr;
      expect(output).not.toContain(value!.slice(0, 20));
      expect(output).not.toContain(value!.slice(0, 8));
      expect(result.stderr.match(WITHHELD_LINE)).toHaveLength(1);
      expect(output).not.toContain("fake wrangler debug log");
    });

    it("A1: the same for secrets taken from the environment", () => {
      for (const [name, secret] of [
        [KEY, encryptionKey],
        [ADMIN, adminToken],
      ] as const) {
        const result = run({
          SPLITMIND_ADMIN_TOKEN: adminToken,
          SPLITMIND_ENCRYPTION_KEY: encryptionKey,
          FAKE_PREFIX_FLOOD_ON_PUT: name,
        });

        expect(result.status, result.stderr).toBe(1);
        const output = result.stdout + result.stderr;
        expect(output, name).not.toContain(secret.slice(0, 20));
        expect(output, name).not.toContain(secret.slice(0, 8));
        expect(result.stderr, name).toContain(WITHHELD);
        expect(result.stderr, name).toContain(`wrangler secret put ${name} failed (ENOBUFS)`);
        expect(result.stderr, name).not.toMatch(/bootstrap/i);
        setAccount({ calls: [], d1: [], kv: [], secrets: [], secretValues: {}, deployedOrigins: [] });
      }
    });

    it("a put that floods and echoes the whole value is withheld too (the earlier #199 leak check still holds)", () => {
      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey, FAKE_FLOOD_ON_PUT: KEY });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(WITHHELD);
      expect(result.stdout + result.stderr).not.toContain(encryptionKey.slice(0, 12));
      expect(result.stdout + result.stderr).not.toContain("fake wrangler debug log");
    });

    it("a spawn error with no input forwards stderr, capped at its last 64 KiB", () => {
      // Whoami has no stdin input. The fake writes 2 MiB of numbered 16-byte lines; spawnSync keeps the first 1 MiB
      // (L000000..L065535). Forwarding the last 64 KiB of that is 4096 lines, so the earliest forwarded line is ~L061440.
      const result = deployWith({ FAKE_FLOOD_STDERR_ON_WHOAMI: "1" });

      expect(result.stderr).not.toContain(WITHHELD);
      const indexes = [...result.stderr.matchAll(/^L(\d{6})\.{8}$/gm)].map((match) => Number(match[1]));
      expect(indexes.length).toBeGreaterThan(4000);
      expect(indexes.length).toBeLessThanOrEqual(4097);
      expect(Math.min(...indexes)).toBeGreaterThanOrEqual(61000);
      expect(Math.max(...indexes)).toBeGreaterThanOrEqual(65000);
      // The whole stderr is the capped tail plus deploy's own few lines, nowhere near the 1 MiB wrangler wrote.
      expect(Buffer.byteLength(result.stderr)).toBeGreaterThanOrEqual(65536 - 16);
      expect(Buffer.byteLength(result.stderr)).toBeLessThan(65536 + 2048);
      // (On a run that forwards the whole 1 MiB, deploy's own output overflows the harness's buffer and status is null.)
      expect(result.status).toBe(1);
    });
  });

  describe("decision 1: a non-zero exit also redacts a trailing prefix of the secret", () => {
    const envSecrets = { SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey };

    it("A2: a generated admin token put that exits 1 with stderr ending in the first 12 characters shows [redacted], not the prefix", () => {
      const result = run({ ...INTERACTIVE, FAKE_TAIL_ON_PUT: ADMIN });

      expect(result.status, result.stderr).toBe(1);
      expect(putNames()).toEqual([KEY, ADMIN]);
      const [token] = (readAccount().echoed ?? []).map((value) => value.replace(/\n$/, ""));
      const output = result.stdout + result.stderr;
      expect(output).not.toContain(token!.slice(0, 12));
      // Even a 4-character piece of it is gone: the whole trailing prefix is replaced, not trimmed.
      expect(output).not.toContain(token!.slice(0, 4));
      expect(result.stderr).toContain("fake wrangler: request failed near [redacted]");
      expect(result.stderr).toMatch(/admin token was not set/i);
      expect(result.stderr).toContain("failed (exit 1)");
    });

    it("A2: the same for an environment-sourced encryption key, with the surrounding text kept", () => {
      const result = run({ ...envSecrets, FAKE_TAIL_ON_PUT: KEY });

      expect(result.status, result.stderr).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain(encryptionKey.slice(0, 12));
      expect(output).not.toContain(encryptionKey.slice(0, 4));
      // The fake writes no newline after the cut-off value, so deploy's own line follows it directly.
      expect(result.stderr).toMatch(/^fake wrangler: request failed near \[redacted\]/m);
      expect(result.stderr).toContain(`wrangler secret put ${KEY} failed (exit 1)`);
      // A non-zero exit still forwards wrangler's words (the withheld line is for spawn errors only).
      expect(result.stderr).not.toContain(WITHHELD);
    });

    it("a trailing piece of only 4 characters (the shortest that counts) is redacted", () => {
      const result = run({ ...envSecrets, FAKE_TAIL_ON_PUT: ADMIN, FAKE_TAIL_LEN: "4" });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toMatch(/^fake wrangler: request failed near \[redacted\]/m);
      expect(result.stderr).not.toContain(`near ${adminToken.slice(0, 4)}`);
    });

    it("a trailing piece of 3 characters is below the threshold and is forwarded as written", () => {
      const result = run({ ...envSecrets, FAKE_TAIL_ON_PUT: ADMIN, FAKE_TAIL_LEN: "3" });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`fake wrangler: request failed near ${adminToken.slice(0, 3)}`);
      expect(result.stderr).not.toMatch(/near \[redacted\]/);
    });

    it("the full value is still redacted wherever it appears, and wrangler's other words stay", () => {
      const result = run({ ...envSecrets, FAKE_ECHO_STDIN_ON_PUT: "1" });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("fake wrangler debug log: request body [redacted]");
      expect(result.stdout + result.stderr).not.toContain(encryptionKey);
    });
  });

  describe("decision 2/3: a whoami that cannot be read is its own error, not a login problem", () => {
    const MESSAGE = "deploy: wrangler whoami --json failed (ENOBUFS)";

    function expectCodeNotLogin(result: ReturnType<typeof run>) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(MESSAGE);
      expect(result.stderr).not.toMatch(/rejected/i);
      expect(result.stderr).not.toMatch(/not logged in/i);
      expect(result.stderr).not.toMatch(/still not logged in/i);
      expect(result.stderr).not.toMatch(/bootstrap/i);
      expect(result.stderr).not.toContain("could not start wrangler");
      expect(result.stdout).not.toContain("opening a browser");
      expect(result.stdout).not.toContain("wrangler whoami failed");
      expect(readAccount().calls).not.toContain("login");
    }

    it("A3: a whoami that overflows wrangler's output, not interactive, names the code exactly", () => {
      const result = deployWith({ FAKE_FLOOD_ON_WHOAMI: "1" });

      expectCodeNotLogin(result);
      expect(readAccount().calls).toEqual(["whoami --json"]);
    });

    it("A3: the same with CLOUDFLARE_API_TOKEN set: no claim that Cloudflare rejected the token", () => {
      const result = deployWith({ FAKE_FLOOD_ON_WHOAMI: "1", CLOUDFLARE_API_TOKEN: "fake-cloudflare-token" });

      expectCodeNotLogin(result);
      expect(result.stderr).not.toContain("CLOUDFLARE_API_TOKEN");
      expect(readAccount().calls).toEqual(["whoami --json"]);
    });

    it("A3: the same in an interactive run: no browser login is started", () => {
      const result = deployWith({ ...INTERACTIVE, FAKE_FLOOD_ON_WHOAMI: "1" });

      expectCodeNotLogin(result);
      expect(readAccount().calls).toEqual(["whoami --json"]);
    });

    it("a whoami that overflows its output after a successful login is reported the same way, not as 'still not logged in'", () => {
      const result = deployWith({ ...INTERACTIVE, FAKE_LOGGED_OUT: "1", FAKE_FLOOD_WHOAMI_AFTER_LOGIN: "1" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(MESSAGE);
      expect(result.stderr).not.toMatch(/still not logged in/i);
      expect(readAccount().calls.slice(0, 3)).toEqual(["whoami --json", "login", "whoami --json"]);
    });

    it("a whoami that ran and exited non-zero is still a login problem (unchanged)", () => {
      const loggedOut = deployWith({ FAKE_LOGGED_OUT: "1" });
      expect(loggedOut.status).toBe(1);
      expect(loggedOut.stderr).toContain("not logged in to Cloudflare");
      expect(loggedOut.stderr).not.toContain("ENOBUFS");

      const rejected = deployWith({ FAKE_LOGGED_OUT: "1", CLOUDFLARE_API_TOKEN: "fake-cloudflare-token" });
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain("Cloudflare rejected CLOUDFLARE_API_TOKEN");
      expect(rejected.stderr).not.toContain("ENOBUFS");
    });
  });

  describe("decision 4: the generated-secret message carries the failure code, never the value", () => {
    it("A4: a generated admin token put that floods says failed (ENOBUFS) inside the 'was not set' message, then the rotation hint", () => {
      const result = run({ ...INTERACTIVE, FAKE_FLOOD_ON_PUT: ADMIN });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        `the admin token was not set (wrangler secret put ${ADMIN} failed (ENOBUFS)). Re-run deploy:`,
      );
      expect(result.stderr).toContain("rotate the admin token (docs/security.md#rotate-the-admin-token)");
      const [token] = (readAccount().flooded ?? []).map((value) => value.replace(/\n$/, ""));
      expect(result.stdout + result.stderr).not.toContain(token!);
    });

    it("A4: a generated encryption key put that floods says failed (ENOBUFS), with no rotation hint", () => {
      const result = run({ ...INTERACTIVE, FAKE_FLOOD_ON_PUT: KEY });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        `the encryption key was not set (wrangler secret put ${KEY} failed (ENOBUFS)). Re-run deploy:`,
      );
      expect(result.stderr).not.toContain("rotate the admin token");
    });

    it("a generated put that exits non-zero says failed (exit 1) in the same place", () => {
      const result = run({ ...INTERACTIVE, FAKE_FAIL_SECRET_PUT: ADMIN });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        `the admin token was not set (wrangler secret put ${ADMIN} failed (exit 1)). Re-run deploy:`,
      );
      expect(result.stderr).toContain("rotate the admin token");
    });

    it("a generated put that exits non-zero while echoing a trailing prefix still carries only the code", () => {
      const result = run({ ...INTERACTIVE, FAKE_TAIL_ON_PUT: KEY });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        `the encryption key was not set (wrangler secret put ${KEY} failed (exit 1)). Re-run deploy:`,
      );
      const [value] = (readAccount().echoed ?? []).map((v) => v.replace(/\n$/, ""));
      expect(result.stdout + result.stderr).not.toContain(value!.slice(0, 12));
    });

    it("a wrangler that cannot be found still gets its bootstrap hint, not the 'was not set' message", () => {
      const result = run({ ...INTERACTIVE, FAKE_BREAK_AFTER_SECRET_LIST: "1" });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("could not start wrangler");
      expect(result.stderr).not.toMatch(/was not set/);
    });

    it("the stale comment near putGenerated no longer says wrangler 'never started'", () => {
      const source = readFileSync(join(repo, "scripts/deploy.ts"), "utf8");

      expect(source.includes("wrangler never started"), "comment still says 'wrangler never started'").toBe(false);
      expect(source.includes("could not be found or run"), "comment should say 'could not be found or run'").toBe(true);
    });
  });
});

// Shared by the #205 and #221 describes: the retry line deploy prints, the seam that makes one authenticated check fail
// (each verify run makes exactly one GET /v1/providers), and the stub's request log (FAKE_VERIFY_LOG, one JSON line each).
const RETRY_LINE = /^ {4}(\d+) check\(s\) failed right after setting secrets; retrying once in \S+s in case they are still propagating$/m;
const PROVIDERS = "GET /v1/providers";
const flaky = (times: number) => ({ FAKE_FLAKY_AUTH: `${PROVIDERS}:${times}` });
type LoggedRequest = { method: string; path: string; auth: string; ts: number };
function readVerifyLog(file: string): LoggedRequest[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LoggedRequest)
    : [];
}

describe("SSH login hint and verify retry (#205)", { timeout: 60_000 }, () => {
  const HINT = [
    "    This looks like an SSH session: wrangler login's browser callback goes to localhost on this machine. If the",
    "    browser cannot reach it, press Ctrl-C and either set CLOUDFLARE_API_TOKEN or reconnect with",
    "    ssh -L 8976:localhost:8976 and re-run.",
  ].join("\n");
  const SSH = { SSH_CONNECTION: "203.0.113.5 50000 192.0.2.7 22" };
  const FAILED_MESSAGE = /deploy: deployed, but \d+ verify check\(s\) failed; see above\. Re-run npm run verify after fixing\./;
  const FAST = { SPLITMIND_VERIFY_RETRY_MS: "0" };

  const count = (text: string, needle: string) => text.split(needle).length - 1;
  let stub: string;
  let verifyLog: string;
  beforeEach(() => {
    stub = join(dir, "worker-stub.mjs");
    verifyLog = join(dir, "verify-requests.ndjson");
    writeFileSync(stub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}, ...args: string[]) {
    return deployWith({ NODE_OPTIONS: `--import=${stub}`, FAKE_VERIFY_LOG: verifyLog, ...env }, ...args);
  }

  const requests = () => readVerifyLog(verifyLog);

  /** How many times verify ran: it creates one temporary runtime token per run. */
  const verifyRuns = () => requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens").length;
  /**
   * Milliseconds from the first verify run's last request (its DELETE of the temporary runtime token, the final request
   * of a run) to the next logged request, which is the second run's first one. Verify makes about ten requests before
   * its token POST, so the POST is not the second run's start.
   */
  function gapBetweenRuns(): number {
    const all = requests();
    const lastOfFirst = all.findIndex((request) => request.method === "DELETE");
    expect(lastOfFirst, "the first run's DELETE was logged").toBeGreaterThan(-1);
    expect(all[lastOfFirst + 1], "a request from the second run follows").toBeDefined();
    return all[lastOfFirst + 1]!.ts - all[lastOfFirst]!.ts;
  }
  const providerRequests = () => requests().filter((request) => request.method === "GET" && request.path === "/v1/providers");

  function storedAdminToken(): string {
    const value = readAccount().secretValues.OOMOL_CONNECT_ADMIN_TOKEN;
    expect(value, "the admin token was put").toBeDefined();
    return value!.replace(/\n$/, "");
  }

  function seedSecrets(): void {
    setAccount({
      ...readAccount(),
      secrets: ["OOMOL_CONNECT_ADMIN_TOKEN", "OOMOL_CONNECT_ENCRYPTION_KEY"],
      secretValues: { OOMOL_CONNECT_ADMIN_TOKEN: adminToken, OOMOL_CONNECT_ENCRYPTION_KEY: encryptionKey },
    });
  }

  describe("A1: SSH_CONNECTION or SSH_TTY set, interactive, logged out", () => {
    it("prints the hint before the login call, still runs wrangler login, and the deploy succeeds", () => {
      const result = run({ ...INTERACTIVE, ...SSH, FAKE_LOGGED_OUT: "1" });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(HINT);
      expect(count(result.stdout, HINT)).toBe(1);
      expect(readAccount().calls.slice(0, 4)).toEqual(["whoami --json", "login", "whoami --json", "d1 list --json"]);
      expect(readAccount().loggedIn).toBe(true);
      // The hint is on screen before wrangler login (whose stand-in prints this line) gets going, and before any resource work.
      expect(result.stdout.indexOf(HINT)).toBeLessThan(result.stdout.indexOf("Successfully logged in."));
      expect(result.stdout.indexOf("==> Checking Cloudflare login")).toBeLessThan(result.stdout.indexOf(HINT));
      expect(result.stdout.indexOf(HINT)).toBeLessThan(result.stdout.indexOf("==> Cloudflare resources"));
    });

    it("SSH_TTY alone is enough", () => {
      const result = run({ ...INTERACTIVE, SSH_TTY: "/dev/pts/3", FAKE_LOGGED_OUT: "1" });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(HINT);
      expect(readAccount().calls).toContain("login");
    });

    it("the hint goes to stdout, not stderr", () => {
      const result = run({ ...INTERACTIVE, ...SSH, FAKE_LOGGED_OUT: "1" });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("This looks like an SSH session");
      expect(result.stderr).not.toContain("This looks like an SSH session");
    });

    it("a login that does not help still ends in `still not logged in`, after one login and the hint", () => {
      const result = run({ ...INTERACTIVE, ...SSH, FAKE_LOGGED_OUT: "1", FAKE_LOGIN_FAILS: "1" });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(HINT);
      expect(result.stderr).toContain("deploy: still not logged in to Cloudflare after wrangler login");
      expect(readAccount().calls).toEqual(["whoami --json", "login", "whoami --json"]);
    });
  });

  describe("A2 (control): no hint without the SSH variables, or on the paths that never log in", () => {
    it("interactive, logged out, no SSH variables: login runs, no hint", () => {
      const result = run({ ...INTERACTIVE, FAKE_LOGGED_OUT: "1" });

      expect(result.status, result.stderr).toBe(0);
      expect(readAccount().calls.slice(0, 3)).toEqual(["whoami --json", "login", "whoami --json"]);
      expect(result.stdout).not.toContain("SSH");
      expect(result.stdout).not.toContain("ssh -L");
    });

    it("empty SSH_CONNECTION and SSH_TTY count as unset", () => {
      const result = run({ ...INTERACTIVE, SSH_CONNECTION: "", SSH_TTY: "", FAKE_LOGGED_OUT: "1" });

      expect(result.status, result.stderr).toBe(0);
      expect(readAccount().calls).toContain("login");
      expect(result.stdout).not.toContain("SSH session");
    });

    it("already logged in over SSH: no login and no hint", () => {
      const result = run({ ...INTERACTIVE, ...SSH });

      expect(result.status, result.stderr).toBe(0);
      expect(readAccount().calls).not.toContain("login");
      expect(result.stdout).not.toContain("SSH session");
    });

    it("not interactive over SSH: the same not-logged-in error, no login, no hint", () => {
      const result = run({ ...SSH, FAKE_LOGGED_OUT: "1" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "deploy: not logged in to Cloudflare. Run (cd vendor/open-connector && npx wrangler login) in a terminal, or set CLOUDFLARE_API_TOKEN, then re-run.",
      );
      expect(readAccount().calls).toEqual(["whoami --json"]);
      expect(result.stdout).not.toContain("SSH session");
    });

    it("a rejected CLOUDFLARE_API_TOKEN over SSH keeps its own error and prints no hint", () => {
      const result = run({ ...INTERACTIVE, ...SSH, FAKE_LOGGED_OUT: "1", CLOUDFLARE_API_TOKEN: "not-a-real-token" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Cloudflare rejected CLOUDFLARE_API_TOKEN");
      expect(readAccount().calls).toEqual(["whoami --json"]);
      expect(result.stdout).not.toContain("SSH session");
    });
  });

  describe("A3: the first verify fails right after secrets were put", () => {
    it("prints the retry line, verifies again, and exits 0; the token is shown exactly once", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1) });

      expect(result.status, result.stderr).toBe(0);
      const match = result.stdout.match(RETRY_LINE);
      expect(match, `the retry line in:\n${result.stdout}`).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThanOrEqual(1);
      expect(verifyRuns()).toBe(2);
      expect(providerRequests()).toHaveLength(2);

      // The second run decides: everything after the retry line passes, and its summary is the last word.
      const after = result.stdout.slice(result.stdout.indexOf(match![0]) + match![0].length);
      const summary = after.match(/^All (\d+) checks passed\.$/m);
      expect(summary, "the second run's summary").not.toBeNull();
      expect(after).not.toMatch(/^FAIL {2}/m);
      expect(after.match(/^PASS {2}.+ {2}\(.*\)$/gm)).toHaveLength(Number(summary![1]));
      expect(Number(summary![1])).toBeGreaterThanOrEqual(20);
      expect(after).not.toMatch(/checks failed\./);
      expect(result.stderr).not.toMatch(FAILED_MESSAGE);
      expect(result.stdout).toContain("==> Deployed. Open https://splitmind.fake-subdomain.workers.dev");

      const token = storedAdminToken();
      expect(count(result.stdout, token)).toBe(1);
      expect(count(result.stderr, token)).toBe(0);
      expect(result.stdout.indexOf(token)).toBeLessThan(result.stdout.indexOf(match![0]));
    });

    it("both verify runs authenticate with this run's token, and each cleans up its temporary runtime token", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1) });

      expect(result.status, result.stderr).toBe(0);
      const token = storedAdminToken();
      const expected = createHash("sha256").update(`Bearer ${token}`).digest("hex");
      const created = requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens");
      expect(created.map((request) => request.auth)).toEqual([expected, expected]);
      expect(requests().filter((request) => request.method === "DELETE")).toHaveLength(2);
    });

    it("waits SPLITMIND_VERIFY_RETRY_MS between the runs (with the fake wrangler)", () => {
      const result = run({ ...INTERACTIVE, SPLITMIND_VERIFY_RETRY_MS: "1500", ...flaky(1) });

      expect(result.status, result.stderr).toBe(0);
      expect(verifyRuns()).toBe(2);
      expect(gapBetweenRuns()).toBeGreaterThanOrEqual(1400);
    });

    it("a retry wait of 0 does not slow the run down (no hidden default wait)", () => {
      const started = Date.now();
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1) });

      expect(result.status, result.stderr).toBe(0);
      expect(Date.now() - started).toBeLessThan(14_000);
      expect(verifyRuns()).toBe(2);
      expect(gapBetweenRuns()).toBeLessThan(1000);
    });

    it("one secret put this run is enough: the admin token already set and in the env, the encryption key generated", () => {
      setAccount({
        ...readAccount(),
        secrets: ["OOMOL_CONNECT_ADMIN_TOKEN"],
        secretValues: { OOMOL_CONNECT_ADMIN_TOKEN: adminToken },
      });

      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1), SPLITMIND_ADMIN_TOKEN: adminToken });

      expect(result.status, result.stderr).toBe(0);
      expect(readAccount().calls.filter((call) => call.startsWith("secret put"))).toEqual([`secret put ${KEY} --config wrangler.local.jsonc`]);
      expect(result.stdout).toMatch(RETRY_LINE);
      expect(verifyRuns()).toBe(2);
      expect(result.stdout).toMatch(/^All \d+ checks passed\.$/m);
      expect(result.stdout + result.stderr).not.toContain(adminToken);
    });

    it("secrets put from the environment (not generated) also count as put this run", () => {
      const result = run({
        SPLITMIND_ADMIN_TOKEN: adminToken,
        SPLITMIND_ENCRYPTION_KEY: encryptionKey,
        ...FAST,
        ...flaky(1),
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(RETRY_LINE);
      expect(verifyRuns()).toBe(2);
      expect(result.stdout + result.stderr).not.toContain(adminToken);
    });
  });

  describe("A4: the second verify fails too", () => {
    it("exits 1 with the existing message, after exactly two verify runs and one retry line", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(99) });

      expect(result.status).toBe(1);
      expect(count(result.stdout, "==> Verify")).toBeGreaterThanOrEqual(1);
      expect(result.stdout.match(new RegExp(RETRY_LINE.source, "gm")) ?? [], "retry lines").toHaveLength(1);
      expect(verifyRuns()).toBe(2);
      expect(providerRequests()).toHaveLength(2);
      expect(result.stderr).toMatch(FAILED_MESSAGE);
      expect(result.stdout).toMatch(/^\d+ of \d+ checks failed\.$/m);
      expect(result.stdout).not.toMatch(/^All \d+ checks passed\.$/m);
      expect(result.stdout).not.toContain("==> Deployed. Open");
      // The deploy and its secrets are in place, and the token was shown once.
      expect(Object.keys(readAccount().secretValues)).toHaveLength(2);
      const token = storedAdminToken();
      expect(count(result.stdout, token)).toBe(1);
      expect(result.stderr).not.toContain(token);
    });

    it("the exit code and the failed count come from the second run, not the first", () => {
      // First run: 1 request fails. Second run: the same endpoint fails again (2 in total), so both fail the same one check.
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(2) });

      expect(result.status).toBe(1);
      expect(verifyRuns()).toBe(2);
      const retryAt = result.stdout.search(RETRY_LINE);
      expect(retryAt).toBeGreaterThan(-1);
      expect(result.stdout.slice(retryAt)).toMatch(/^\d+ of \d+ checks failed\.$/m);
    });
  });

  describe("R2 (round 2): a run whose temporary runtime token was not deleted is not retried", () => {
    const DELETE_FAIL_LINE = /^FAIL {2}temporary runtime token deleted {2}\(.*\)$/m;

    it("the delete fails along with another check, after secrets were put: no retry line, one verify run, exit 1, the deletion FAIL line printed", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1), FAKE_DELETE_FAILS: "1" });

      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(DELETE_FAIL_LINE);
      expect(result.stdout).not.toContain("retrying once");
      expect(result.stdout).not.toMatch(RETRY_LINE);
      expect(verifyRuns()).toBe(1);
      expect(providerRequests()).toHaveLength(1);
      expect(requests().filter((request) => request.method === "DELETE")).toHaveLength(1);
      expect(result.stdout).toMatch(/^2 of \d+ checks failed\.$/m);
      expect(result.stderr).toMatch(FAILED_MESSAGE);
      expect(result.stdout).not.toContain("==> Deployed. Open");
      const token = storedAdminToken();
      expect(count(result.stdout, token)).toBe(1);
      expect(result.stderr).not.toContain(token);
    });

    it("the delete failing alone is not retried either", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_DELETE_FAILS: "1" });

      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(DELETE_FAIL_LINE);
      expect(result.stdout).toMatch(/^1 of \d+ checks failed\.$/m);
      expect(result.stdout).not.toContain("retrying once");
      expect(verifyRuns()).toBe(1);
      expect(result.stderr).toMatch(FAILED_MESSAGE);
    });

    it("control: the delete succeeds and another check fails, so it still retries and passes", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1) });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(RETRY_LINE);
      expect(result.stdout).not.toMatch(DELETE_FAIL_LINE);
      expect(verifyRuns()).toBe(2);
      expect(requests().filter((request) => request.method === "DELETE")).toHaveLength(2);
    });

    it("control: the delete succeeds and another check keeps failing: retried once, exit 1", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(99) });

      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(RETRY_LINE);
      expect(verifyRuns()).toBe(2);
    });
  });

  describe("A5 (control): nothing was put this run, so a failure is real", () => {
    it("secrets already set, token in the env, one failing check: no retry line, exit 1, one verify run", () => {
      seedSecrets();

      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, ...FAST, ...flaky(99) });

      expect(result.status).toBe(1);
      expect(readAccount().calls.some((call) => call.startsWith("secret put"))).toBe(false);
      expect(result.stdout).not.toContain("retrying once");
      expect(result.stdout).not.toMatch(RETRY_LINE);
      expect(verifyRuns()).toBe(1);
      expect(providerRequests()).toHaveLength(1);
      expect(result.stderr).toMatch(FAILED_MESSAGE);
      expect(result.stdout + result.stderr).not.toContain(adminToken);
    });

    it("a failure that is not about auth (a missing CSP header) is not retried either when nothing was put", () => {
      seedSecrets();

      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, ...FAST, FAKE_VERIFY_FAIL: "no-csp" });

      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("retrying once");
      expect(verifyRuns()).toBe(1);
    });
  });

  describe("limits of the retry", () => {
    it("all checks pass the first time: no retry line, one verify run", () => {
      const result = run({ ...INTERACTIVE, ...FAST });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("retrying once");
      expect(verifyRuns()).toBe(1);
    });

    it("a verify that throws is not retried and keeps the #64 message, without the token", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_VERIFY_THROW: "1" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("deploy: deployed, but verify could not run:");
      expect(result.stdout).not.toContain("retrying once");
      const token = storedAdminToken();
      expect(result.stderr).not.toContain(token);
      expect(count(result.stdout, token)).toBe(1);
      // Only the one run's first authenticated request reached the stub.
      expect(requests().filter((request) => request.auth !== "")).toHaveLength(1);
    });

    it("npm run verify never retries: a failing first admin request gives exit 1 and exactly one verify run", () => {
      // The checkout has no package.json of its own; give it the real one so `npm run verify` is the real script.
      copyFileSync(join(repo, "package.json"), join(checkout, "package.json"));
      const { NODE_OPTIONS: _o, SPLITMIND_ADMIN_TOKEN: _a, ...outer } = process.env;
      // NODE_OPTIONS=--import=<stub> below is inherited by every node process this command starts, so the stub is loaded
      // into npm itself as well as into scripts/verify-deployment.ts. That is harmless: npm makes no request through fetch
      // that the stub's log would show (the assertions count only verify's requests).
      const result = spawnSync("npm", ["run", "--silent", "verify", "--", "--origin", "https://splitmind.fake-subdomain.workers.dev", "--trust-origin"], {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...outer,
          PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
          NODE_OPTIONS: `--import=${stub}`,
          FAKE_VERIFY_LOG: verifyLog,
          // The first admin-token request (verify's POST of the temporary runtime token) fails, as an unpropagated secret would.
          FAKE_FLAKY_AUTH: "POST /api/runtime-tokens:1",
          SPLITMIND_VERIFY_RETRY_MS: "0",
          SPLITMIND_ADMIN_TOKEN: adminToken,
        },
      });

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toMatch(/^FAIL {2}create a temporary runtime token/m);
      expect(result.stdout).toMatch(/^\d+ of \d+ checks failed\.$/m);
      expect(result.stdout + result.stderr).not.toContain("retrying once");
      expect(result.stdout + result.stderr).not.toContain("second run");
      expect(result.stdout + result.stderr).not.toContain("first run");
      // One run: one POST of the temporary runtime token (a retry would make a second one).
      expect(requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens")).toHaveLength(1);
      expect(result.stdout + result.stderr).not.toContain(adminToken);
    });
  });

  describe("A6: SPLITMIND_VERIFY_RETRY_MS is a test seam, honoured only with the fake wrangler", () => {
    // Pinned export: scripts/deploy.ts exports verifyRetryMs(env?: NodeJS.ProcessEnv): number, defaulting to process.env:
    // the wait in milliseconds before the one verify retry. SPLITMIND_VERIFY_RETRY_MS (a non-negative integer) when
    // SPLITMIND_WRANGLER is a non-empty string, else 15000.
    it("is exported", () => {
      expect(typeof verifyRetryMs).toBe("function");
    });

    it("is 15000 ms by default", () => {
      expect(verifyRetryMs({})).toBe(15_000);
      expect(verifyRetryMs({ SPLITMIND_WRANGLER: "/tmp/fake-wrangler" })).toBe(15_000);
    });

    it("returns the override when SPLITMIND_WRANGLER is a non-empty string", () => {
      expect(verifyRetryMs({ SPLITMIND_WRANGLER: "/tmp/fake-wrangler", SPLITMIND_VERIFY_RETRY_MS: "0" })).toBe(0);
      expect(verifyRetryMs({ SPLITMIND_WRANGLER: "/tmp/fake-wrangler", SPLITMIND_VERIFY_RETRY_MS: "250" })).toBe(250);
    });

    it("ignores the override when SPLITMIND_WRANGLER is unset or empty", () => {
      expect(verifyRetryMs({ SPLITMIND_VERIFY_RETRY_MS: "0" })).toBe(15_000);
      expect(verifyRetryMs({ SPLITMIND_VERIFY_RETRY_MS: "0", SPLITMIND_WRANGLER: "" })).toBe(15_000);
    });

    it("falls back to 15000 for a value that is not a non-negative integer", () => {
      for (const bad of ["", "abc", "-5", "1.5", "NaN"]) {
        expect(verifyRetryMs({ SPLITMIND_WRANGLER: "/tmp/fake-wrangler", SPLITMIND_VERIFY_RETRY_MS: bad }), bad).toBe(15_000);
      }
    });
  });

  describe("A7: docs", () => {
    it("docs/setup/cloudflare.md tells an SSH user to set CLOUDFLARE_API_TOKEN or forward port 8976", () => {
      const docs = readFileSync(join(repo, "docs/setup/cloudflare.md"), "utf8").replace(/\s+/g, " ");

      expect(/SSH/.test(docs), "docs mention SSH").toBe(true);
      expect(docs.includes("ssh -L 8976:localhost:8976"), "docs give the ssh -L 8976:localhost:8976 forward").toBe(true);
      expect(/headless/i.test(docs), "docs say headless").toBe(true);
    });
  });
});

// #215: redact() on a failed wrangler's stderr caught only whole copies of a secret and a cut-off prefix at the very end of
// the output. A partial value followed by a newline or ANSI reset, a partial value mid-output, a JSON-escaped copy and a
// value split across lines got through. And a wrangler killed by a signal was reported as `failed (exit null)`.
describe("wider redaction and signal names (#215)", { timeout: 30_000 }, () => {
  let healthStub: string;
  beforeEach(() => {
    healthStub = join(dir, "health-stub.mjs");
    writeFileSync(healthStub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}) {
    return deployWith({ NODE_OPTIONS: `--import=${healthStub}`, ...env });
  }

  /** A random 44-character base64 value, as deploy generates (and as the admin token and the key may be given). */
  const randomSecret = () => randomBytes(32).toString("base64");

  /**
   * Brute-force oracle: does `output` hold any `length` consecutive characters of `form`? Checks every window by plain
   * substring search, a different way from any run-merging an implementation does.
   */
  function holdsRun(output: string, form: string, length = 8): boolean {
    for (let at = 0; at + length <= form.length; at++) {
      if (output.includes(form.slice(at, at + length))) return true;
    }
    return false;
  }
  const escapedForm = (secret: string) => JSON.stringify(secret).slice(1, -1);

  /**
   * Draws random secrets until `ok` accepts one. Used where a test places a piece of the secret next to other text and
   * expects that text NOT to be absorbed into the run: for some random values the next character happens to continue
   * the secret (or the pieces happen to join into an 8-character run), and the test would then be right to see a longer
   * redaction. Every use below states the condition it removes.
   */
  function drawSecret(ok: (secret: string) => boolean): string {
    for (let attempt = 0; attempt < 10_000; attempt++) {
      const secret = randomSecret();
      if (ok(secret)) return secret;
    }
    throw new Error("no random secret met the condition");
  }
  /** The next character after "near <12 chars>\n" is the "m" of "more text": it continues the secret iff secret[12] is "m". */
  const notFollowedByM = (secret: string) => secret[12] !== "m";

  /**
   * Runs a deploy whose put of ADMIN (secrets from the environment, so the test knows the value) makes the fake wrangler
   * write `template` to stderr and exit 1, or die by `signal`. See FAKE_SHAPED_STDERR_ON_PUT in the fake.
   */
  function failingPut(template: string, options: { admin?: string; key?: string; signal?: string; name?: string } = {}) {
    const name = options.name ?? ADMIN;
    const admin = options.admin ?? randomSecret();
    const key = options.key ?? randomSecret();
    const result = run({
      SPLITMIND_ADMIN_TOKEN: admin,
      SPLITMIND_ENCRYPTION_KEY: key,
      FAKE_SHAPED_STDERR_ON_PUT: name,
      FAKE_SHAPED_STDERR: JSON.stringify(template),
      ...(options.signal ? { FAKE_SIGNAL_ON_CALL: `${options.signal}:secret put ${name}` } : {}),
    });
    const secret = name === ADMIN ? admin : key;
    return { result, secret, admin, key, output: result.stdout + result.stderr };
  }

  /** The same through a generated secret (interactive), where the test learns the value only from what the fake saw. */
  function failingGeneratedPut(template: string, name = ADMIN) {
    const result = run({ ...INTERACTIVE, FAKE_SHAPED_STDERR_ON_PUT: name, FAKE_SHAPED_STDERR: JSON.stringify(template) });
    const [value] = (readAccount().echoed ?? []).map((v) => v.replace(/\n$/, ""));
    return { result, secret: value!, output: result.stdout + result.stderr };
  }

  /** Whatever else happened, neither secret is on any path in full or as a long piece. */
  function expectNoSecrets(output: string, ...secrets: string[]): void {
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
      expect(holdsRun(output, secret), "no 8-character run of a secret in the output").toBe(false);
    }
  }

  const REDACTED = "[redacted]";

  describe("A1: a partial value followed by a newline is redacted", () => {
    it("near <12 chars>\\nmore text\\n: the prefix appears nowhere and [redacted] does", () => {
      // The secret is drawn so that its 13th character is not the "m" that starts the next line (see notFollowedByM).
      const { result, secret, output } = failingPut("near {{s:0:12}}\nmore text\n", { admin: drawSecret(notFollowedByM) });

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(0, 12));
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(`near ${REDACTED}\nmore text\n`);
      expect(result.stderr).toContain(`wrangler secret put ${ADMIN} failed (exit 1)`);
    });

    it("the same through a generated secret, where the value is only known from what wrangler saw", () => {
      // The value is generated by deploy, so it cannot be drawn: a space before the newline ends the run whatever it is.
      const { result, secret, output } = failingGeneratedPut("near {{s:0:12}} \nmore text\n");

      expect(result.status, result.stderr).toBe(1);
      expect(secret).toMatch(/^[A-Za-z0-9+/]{43}=$/);
      expect(output).not.toContain(secret.slice(0, 12));
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(`near ${REDACTED} \nmore text\n`);
      expect(result.stderr).toContain(`the admin token was not set (wrangler secret put ${ADMIN} failed (exit 1)). Re-run deploy:`);
    });

    it("the same for the encryption key", () => {
      const { result, secret, output } = failingPut("near {{s:0:12}}\nmore text\n", { name: KEY, key: drawSecret(notFollowedByM) });

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(0, 12));
      expect(result.stderr).toContain(`near ${REDACTED}\nmore text\n`);
    });
  });

  describe("A2: a partial value mid-output is redacted (any run of 8 or more characters)", () => {
    it("x <20 chars from the middle> y: the slice appears nowhere, one [redacted] stands in for it", () => {
      const { result, secret, output } = failingPut("x {{s:10:30}} y\n");

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(10, 30));
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(`x ${REDACTED} y\n`);
    });

    it("the same through a generated secret", () => {
      const { result, secret, output } = failingGeneratedPut("x {{s:10:30}} y\n", KEY);

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(10, 30));
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(`x ${REDACTED} y\n`);
    });

    it("a run of exactly 8 characters is redacted (threshold from above)", () => {
      const { result, secret, output } = failingPut("x {{s:10:18}} y\n");

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(10, 18));
      expect(result.stderr).toContain(`x ${REDACTED} y\n`);
    });

    it("a run at the very end of the secret, and one at the very start, in the same output: two runs, two [redacted]", () => {
      const { result, secret, output } = failingPut("a {{s:0:12}} b {{s:30:}} c\n");

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(0, 12));
      expect(output).not.toContain(secret.slice(30));
      expect(result.stderr).toContain(`a ${REDACTED} b ${REDACTED} c\n`);
    });

    it("a maximal run is replaced once, not once per window; two runs apart by a non-secret character stay two", () => {
      const one = failingPut("x {{s:2:42}} y\n");
      expect(one.result.status, one.result.stderr).toBe(1);
      expect(one.result.stderr).toContain(`x ${REDACTED} y\n`);
      expect(one.result.stderr.split(REDACTED)).toHaveLength(2);

      // "!" is not a base64 character, so it ends the first run and starts nothing.
      const two = failingPut("x {{s:0:10}}!{{s:20:30}} y\n");
      expect(two.result.status, two.result.stderr).toBe(1);
      expect(two.result.stderr).toContain(`x ${REDACTED}!${REDACTED} y\n`);
      expect(holdsRun(two.output, two.secret)).toBe(false);
    });

    it("the whole secret printed twice, and a run on either side of other text, are all redacted in one pass", () => {
      const { result, output, secret } = failingPut("{{s::}} then {{s:5:20}} then {{s::}}\n");

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret);
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(`${REDACTED} then ${REDACTED} then ${REDACTED}\n`);
    });
  });

  describe("A3: a JSON-escaped copy is redacted (a value holding a double quote and a backslash)", () => {
    // The admin token may be any printable ASCII of 32+ characters, so an environment-sourced one can hold " and \.
    // A double quote or backslash every 5th character keeps every plain stretch under 8 characters, so only the
    // escaped form (\" and \\) can be matched as a whole or in long pieces.
    function trickyToken(): string {
      const base = randomBytes(33).toString("base64");
      let token = "";
      for (let at = 0; at < base.length; at++) {
        token += base[at];
        if (at % 5 === 4) token += at % 10 === 4 ? '"' : "\\";
      }
      return token;
    }

    it("the fixture is what the test says it is: valid for the admin token, escapes differ, no plain stretch reaches 8", () => {
      const token = trickyToken();

      expect(secretProblem(ADMIN, token)).toBeUndefined();
      expect(escapedForm(token)).not.toBe(token);
      expect(escapedForm(token)).toContain('\\"');
      expect(escapedForm(token)).toContain("\\\\");
      expect(Math.max(...token.split(/["\\]/).map((part) => part.length))).toBeLessThan(8);
    });

    it("the whole escaped copy, as a JSON log line prints it, leaves no 8-character run of the escaped form", () => {
      const admin = trickyToken();
      const { result, output } = failingPut('{"body": "{{j::}}"}\n', { admin });

      expect(result.status, result.stderr).toBe(1);
      expect(holdsRun(output, escapedForm(admin)), "an 8-character run of the escaped form").toBe(false);
      expect(output).not.toContain(escapedForm(admin));
      expect(output).not.toContain(admin);
      expect(result.stderr).toContain(`{"body": "${REDACTED}"}\n`);
    });

    it("an escaped piece mid-output (28 characters of the escaped form) is redacted too", () => {
      const admin = trickyToken();
      const { result, output } = failingPut("x {{j:7:35}} y\n", { admin });

      expect(result.status, result.stderr).toBe(1);
      expect(holdsRun(output, escapedForm(admin))).toBe(false);
      expect(result.stderr).toContain(`x ${REDACTED} y\n`);
    });

    it("the raw copy of the same value is still redacted whole", () => {
      const admin = trickyToken();
      const { result, output } = failingPut("body {{s::}} end\n", { admin });

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(admin);
      expect(result.stderr).toContain(`body ${REDACTED} end\n`);
    });

    it("an ordinary value (nothing to escape) prints no escaped copy of its own: the rule does not mangle other text", () => {
      const { result, secret } = failingPut('{"error": "bad request", "path": "/accounts/secrets"}\n');

      expect(escapedForm(secret)).toBe(secret);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('{"error": "bad request", "path": "/accounts/secrets"}\n');
      expect(result.stderr).not.toContain(REDACTED);
    });
  });

  describe("A4: a value split across lines is redacted", () => {
    it("<22 chars>\\n<the rest>\\n: no 8-character run of the secret survives", () => {
      const { result, secret, output } = failingPut("{{s:0:22}}\n{{s:22:}}\n");

      expect(result.status, result.stderr).toBe(1);
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(REDACTED);
      expect(result.stderr).toContain(`wrangler secret put ${ADMIN} failed (exit 1)`);
    });

    it("the same through a generated secret", () => {
      const { result, secret, output } = failingGeneratedPut("{{s:0:22}}\n{{s:22:}}\n");

      expect(result.status, result.stderr).toBe(1);
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(REDACTED);
    });

    it("split with a Windows line ending", () => {
      const { result, secret, output } = failingPut("{{s:0:22}}\r\n{{s:22:}}\r\n");

      expect(result.status, result.stderr).toBe(1);
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(REDACTED);
    });

    it("a short first piece (5 characters, under the run threshold on its own) is redacted with its line, because the lines joined cover a run", () => {
      const { result, secret, output } = failingPut("head {{s:0:5}}\n{{s:5:}}\ntail\n");

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(0, 5) + "\n");
      expect(output).not.toContain(`head ${secret.slice(0, 5)}`);
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain("head ");
      expect(result.stderr).toContain("\ntail\n");
    });

    it("two short pieces of a middle slice, one per line: both are gone", () => {
      const { result, secret, output } = failingPut("x {{s:10:15}}\n{{s:15:20}} y\n");

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(10, 15));
      expect(output).not.toContain(secret.slice(15, 20));
      expect(result.stderr).toContain("x ");
      expect(result.stderr).toContain(" y\n");
    });

    it("two unrelated short lines that are each under 8 characters of the secret and do not join into one are left alone", () => {
      // Seven consecutive characters of the secret, a newline, and seven more from far away: joined they do not form a
      // run of the secret (they are not adjacent in it), so neither line is touched.
      // Drawn so that the two pieces, joined, hold no 8-character run of the secret (for about 6% of random values
      // they do, e.g. when the first piece's last character is followed in the secret by the second piece's first).
      const admin = drawSecret((value) => !holdsRun(value.slice(0, 7) + value.slice(30, 37), value));
      const { result, secret } = failingPut("{{s:0:7}}\n{{s:30:37}}\n", { admin });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`${secret.slice(0, 7)}\n${secret.slice(30, 37)}\n`);
      expect(result.stderr).not.toContain(REDACTED);
    });
  });

  describe("A5: a cut-off prefix at the end, followed only by whitespace or ANSI sequences, is redacted", () => {
    it("<6 chars> ESC[0m \\n: the 6-character prefix appears nowhere", () => {
      const { result, secret, output } = failingPut("failed near {{s:0:6}}\u001b[0m\n");

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(0, 6));
      expect(output).not.toContain(secret.slice(0, 4));
      expect(result.stderr).toContain(`failed near ${REDACTED}`);
    });

    it("through a generated secret", () => {
      const { result, secret, output } = failingGeneratedPut("failed near {{s:0:6}}\u001b[0m\n", KEY);

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret.slice(0, 6));
      expect(result.stderr).toContain(`failed near ${REDACTED}`);
    });

    it("trailing spaces, a bare newline, a CRLF, a color code with parameters and several resets all count as trailing", () => {
      for (const tail of ["\n", "  \n", "\r\n", " \t \n\n", "\u001b[1;31m\n", "\u001b[0m\u001b[0m", "\u001b[0m \n \u001b[39m\n"]) {
        const { result, secret, output } = failingPut(`failed near {{s:0:9}}${tail}`);

        expect(result.status, JSON.stringify(tail)).toBe(1);
        expect(output, JSON.stringify(tail)).not.toContain(secret.slice(0, 5));
        expect(result.stderr, JSON.stringify(tail)).toContain(`failed near ${REDACTED}`);
      }
    });

    it("a prefix of 4 characters (the shortest that counts) before an ANSI reset is redacted; 3 is not", () => {
      const four = failingPut("near {{s:0:4}}\u001b[0m\n");
      expect(four.result.status, four.result.stderr).toBe(1);
      expect(four.result.stderr).toContain(`near ${REDACTED}`);
      expect(four.result.stderr).not.toContain(`near ${four.secret.slice(0, 4)}`);

      const three = failingPut("near {{s:0:3}}\u001b[0m\n");
      expect(three.result.status, three.result.stderr).toBe(1);
      expect(three.result.stderr).toContain(`near ${three.secret.slice(0, 3)}\u001b[0m\n`);
      expect(three.result.stderr).not.toContain(REDACTED);
    });

    it("a prefix of the secret NOT at the end, followed by ordinary text, is not a trailing prefix (6 characters mid-output stay)", () => {
      const { result, secret } = failingPut("near {{s:0:6}} and then more words\n");

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`near ${secret.slice(0, 6)} and then more words\n`);
    });
  });

  describe("A6: a wrangler killed by a signal is named by the signal, never `exit null`", () => {
    const NOT_EXIT_NULL = (result: ReturnType<typeof run>) => {
      expect(result.stderr).not.toContain("exit null");
      expect(result.stdout).not.toContain("exit null");
    };

    it("a generated admin-token put killed with SIGKILL: 'was not set (... failed (signal SIGKILL))', then the rotation hint", () => {
      const result = run({ ...INTERACTIVE, FAKE_SIGNAL_ON_CALL: `SIGKILL:secret put ${ADMIN}` });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        `the admin token was not set (wrangler secret put ${ADMIN} failed (signal SIGKILL)). Re-run deploy:`,
      );
      expect(result.stderr).toContain("rotate the admin token (docs/security.md#rotate-the-admin-token)");
      expect(result.stderr).not.toMatch(/bootstrap/i);
      expect(result.stderr).not.toContain("could not start wrangler");
      NOT_EXIT_NULL(result);
    });

    it("a generated encryption-key put killed with SIGTERM names SIGTERM, with no rotation hint", () => {
      const result = run({ ...INTERACTIVE, FAKE_SIGNAL_ON_CALL: `SIGTERM:secret put ${KEY}` });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        `the encryption key was not set (wrangler secret put ${KEY} failed (signal SIGTERM)). Re-run deploy:`,
      );
      expect(result.stderr).not.toContain("rotate the admin token");
      NOT_EXIT_NULL(result);
    });

    it("an environment-sourced put killed with SIGKILL: 'wrangler secret put ... failed (signal SIGKILL)'", () => {
      const result = run({
        SPLITMIND_ADMIN_TOKEN: adminToken,
        SPLITMIND_ENCRYPTION_KEY: encryptionKey,
        FAKE_SIGNAL_ON_CALL: `SIGKILL:secret put ${KEY}`,
      });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`wrangler secret put ${KEY} failed (signal SIGKILL)`);
      NOT_EXIT_NULL(result);
      expectNoSecrets(result.stdout + result.stderr, adminToken, encryptionKey);
    });

    it("a put that wrote a cut-off value to stderr and then died by a signal is redacted as a non-zero exit is", () => {
      const { result, secret, output } = failingPut("near {{s:0:12}}\nmore text\n", {
        signal: "SIGKILL",
        admin: drawSecret(notFollowedByM),
      });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`wrangler secret put ${ADMIN} failed (signal SIGKILL)`);
      NOT_EXIT_NULL(result);
      expect(output).not.toContain(secret.slice(0, 12));
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(`near ${REDACTED}\nmore text\n`);
    });

    it("whoami killed by a signal is rethrown with the signal named: no browser login, no 'not logged in'", () => {
      for (const signal of ["SIGKILL", "SIGTERM"]) {
        setAccount({ calls: [], d1: [], kv: [], secrets: [], secretValues: {}, deployedOrigins: [] });
        const result = run({ ...INTERACTIVE, FAKE_SIGNAL_ON_CALL: `${signal}:whoami` });

        expect(result.status, signal).toBe(1);
        expect(result.stderr, signal).toContain(`deploy: wrangler whoami --json failed (signal ${signal})`);
        NOT_EXIT_NULL(result);
        expect(result.stderr, signal).not.toMatch(/not logged in/i);
        expect(result.stderr, signal).not.toMatch(/rejected/i);
        expect(result.stdout, signal).not.toContain("opening a browser");
        expect(result.stdout, signal).not.toContain("wrangler whoami failed");
        expect(readAccount().calls, signal).toEqual(["whoami --json"]);
      }
    });

    it("whoami killed by a signal with CLOUDFLARE_API_TOKEN set is not blamed on the token", () => {
      const result = run({ FAKE_SIGNAL_ON_CALL: "SIGKILL:whoami", CLOUDFLARE_API_TOKEN: "fake-cloudflare-token" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("deploy: wrangler whoami --json failed (signal SIGKILL)");
      expect(result.stderr).not.toContain("CLOUDFLARE_API_TOKEN");
      NOT_EXIT_NULL(result);
      expect(readAccount().calls).toEqual(["whoami --json"]);
    });

    it("the whoami after a login killed by a signal is reported the same way, not as 'still not logged in'", () => {
      const result = run({ ...INTERACTIVE, FAKE_LOGGED_OUT: "1", FAKE_SIGNAL_ON_CALL: "SIGTERM:whoami:2" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("deploy: wrangler whoami --json failed (signal SIGTERM)");
      expect(result.stderr).not.toMatch(/still not logged in/i);
      NOT_EXIT_NULL(result);
      expect(readAccount().calls.slice(0, 3)).toEqual(["whoami --json", "login", "whoami --json"]);
    });

    it("other wrangler calls killed by a signal name it too (d1 list)", () => {
      const result = run({ FAKE_SIGNAL_ON_CALL: "SIGKILL:d1 list" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("failed (signal SIGKILL)");
      NOT_EXIT_NULL(result);
    });

    it("a bootstrap script killed by a signal: 'scripts/bootstrap.sh failed (signal SIGKILL)'", () => {
      rmSync(join(engine, "node_modules"), { recursive: true });
      const script = join(dir, "killed-bootstrap.sh");
      writeFileSync(script, "#!/bin/sh\nkill -KILL $$\n");
      chmodSync(script, 0o755);

      const result = run({ ...INTERACTIVE, SPLITMIND_BOOTSTRAP: script });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/bootstrap.sh failed (signal SIGKILL); fix the error above and re-run npm run deploy");
      NOT_EXIT_NULL(result);
    });

    it("an engine build step killed by a signal: 'npm run build:web failed (signal SIGKILL)'", () => {
      writeFileSync(
        join(engine, "package.json"),
        JSON.stringify({
          type: "module",
          version: "1.9.2",
          scripts: { "generate:catalog": GENERATE, "build:web": "kill -KILL $PPID" },
        }),
      );

      const result = run();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("npm run build:web failed (signal SIGKILL)");
      NOT_EXIT_NULL(result);
    });

    it("a wrangler that exits non-zero is still 'exit N' (unchanged)", () => {
      const result = run({ ...INTERACTIVE, FAKE_FAIL_SECRET_PUT: ADMIN });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`wrangler secret put ${ADMIN} failed (exit 1)`);
      expect(result.stderr).not.toContain("signal");
    });
  });

  describe("A7: controls", () => {
    it("a run of 7 characters mid-output is forwarded as written (the threshold from below)", () => {
      const { result, secret } = failingPut("x {{s:10:17}} y\n");

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`x ${secret.slice(10, 17)} y\n`);
      expect(result.stderr).not.toContain(REDACTED);
    });

    it("a 7-character run and an 8-character run in one output: only the 8 goes", () => {
      const { result, secret } = failingPut("a {{s:3:10}} b {{s:20:28}} c\n");

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`a ${secret.slice(3, 10)} b ${REDACTED} c\n`);
    });

    it("stderr with nothing of the secret in it passes through intact, byte for byte", () => {
      const text = "Error: Authentication error [code: 10000]\n  at fetch (wrangler/src/cfetch.ts:12:34)\n\u001b[31mX [ERROR]\u001b[0m A request to the Cloudflare API failed.\n\n";
      const { result } = failingPut(text);

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(text);
      expect(result.stderr).not.toContain(REDACTED);
    });

    it("the whole value still goes wherever it appears (the earlier #210 rule) and wrangler's other words stay", () => {
      const { result, secret, output } = failingPut("request body {{s::}} rejected\n");

      expect(result.status, result.stderr).toBe(1);
      expect(output).not.toContain(secret);
      expect(result.stderr).toContain(`request body ${REDACTED} rejected\n`);
    });

    it("the other secret, which was never put, is on no path", () => {
      const { result, key, admin, output } = failingPut("near {{s:0:12}}\nmore text\n");

      expect(result.status, result.stderr).toBe(1);
      expectNoSecrets(output, key);
      expect(output).not.toContain(admin);
    });

    it("a successful put prints nothing of the secret and no redaction marker", () => {
      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout + result.stderr).not.toContain(REDACTED);
      expectNoSecrets(result.stdout + result.stderr, adminToken, encryptionKey);
    });

    it("a spawn error on a put still withholds stderr, and says so (the #210 path is unchanged)", () => {
      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey, FAKE_PREFIX_FLOOD_ON_PUT: ADMIN });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("(wrangler's output was withheld because it may hold the secret)");
      expect(result.stderr).toContain(`wrangler secret put ${ADMIN} failed (ENOBUFS)`);
      expect(result.stdout + result.stderr).not.toContain(adminToken.slice(0, 8));
    });

    it("no digit, length or piece of the secret is added to the marker: it is the bare text [redacted]", () => {
      const { result } = failingPut("x {{s:10:30}} y\n");

      expect(result.stderr).toMatch(/x \[redacted\] y\n/);
      expect(result.stderr).not.toMatch(/\[redacted[^\]]/);
      expect(result.stderr).not.toMatch(/\[redacted\]\(/);
    });

    it("a long stderr of 7-character pieces of the secret comes back intact through a real deploy", () => {
      // Drawn so that no 8 consecutive characters of the output (line breaks removed) are part of the secret: the
      // repeated piece, in every rotation, and its joins with "start" and "end". Timing is checked on redact() itself.
      const joined = (value: string) => "start" + value.slice(10, 17).repeat(3) + "end";
      const admin = drawSecret((value) => !holdsRun(joined(value), value));
      const { result, secret } = failingPut("start\n{{r:1000:10:17}}\nend\n", { admin });

      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`start\n${secret.slice(10, 17).repeat(1000)}\nend\n`);
      expect(result.stderr).not.toContain(REDACTED);
    });

    it("a long stderr that holds the secret in many places has every copy redacted through a real deploy", () => {
      const { result, secret, output } = failingPut("{{rand:20000}}\n{{r:300:5:30}}\n{{rand:10000}}\n{{s:0:6}}\n");

      expect(result.status, result.stderr).toBe(1);
      expect(holdsRun(output, secret)).toBe(false);
      expect(result.stderr).toContain(REDACTED);
    });
  });

  // R2/R3: redact() called directly, with literal secrets and a brute-force expectation, so that timing is measured on the
  // function alone (a whole deploy adds seconds of its own) and nothing depends on a random value.
  describe("redact called directly (round 2)", () => {
    // 44 distinct characters: no 8-character stretch that repeats a character can be part of it.
    const S = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqr";
    // A value with a double quote and a backslash, so its JSON-escaped form differs.
    const Q = 'ab"cd\\efghijklmnopqrstuvwxyz0123456789ABCDEFGH';
    const timed = <T>(work: () => T): { value: T; ms: number } => {
      const started = performance.now();
      const value = work();
      return { value, ms: performance.now() - started };
    };

    it("is exported, and an absent secret or output changes nothing", () => {
      expect(typeof redact).toBe("function");
      expect(redact("some output\n", undefined)).toBe("some output\n");
      expect(redact("some output\n", "")).toBe("some output\n");
      expect(redact(null, S)).toBe("");
      expect(redact(undefined, S)).toBe("");
    });

    it("the pinned shapes of A1, A2, A4 and A5, with literal expected text", () => {
      expect(redact(`near ${S.slice(0, 12)}\nmore text\n`, S)).toBe("near [redacted]\nmore text\n");
      expect(redact(`x ${S.slice(10, 30)} y\n`, S)).toBe("x [redacted] y\n");
      expect(redact(`${S.slice(0, 22)}\n${S.slice(22)}\n`, S)).toBe("[redacted]\n");
      expect(redact(`${S.slice(0, 22)}\r\n${S.slice(22)}\r\n`, S)).toBe("[redacted]\r\n");
      expect(redact(`head ${S.slice(0, 5)}\n${S.slice(5)}\ntail\n`, S)).toBe("head [redacted]\ntail\n");
      expect(redact(`failed near ${S.slice(0, 6)}\u001b[0m\n`, S)).toBe("failed near [redacted]\u001b[0m\n");
    });

    it("the threshold: 7 characters stay, 8 go", () => {
      expect(redact(`x ${S.slice(10, 17)} y`, S)).toBe(`x ${S.slice(10, 17)} y`);
      expect(redact(`x ${S.slice(10, 18)} y`, S)).toBe("x [redacted] y");
    });

    it("a JSON-escaped copy goes whole, and so does a long piece of it", () => {
      const escaped = JSON.stringify(Q).slice(1, -1);
      expect(escaped).not.toBe(Q);
      expect(redact(`{"b": "${escaped}"}\n`, Q)).toBe('{"b": "[redacted]"}\n');
      expect(redact(`x ${escaped.slice(3, 30)} y`, Q)).toBe("x [redacted] y");
      expect(redact(`x ${Q} y`, Q)).toBe("x [redacted] y");
    });

    it("a trailing prefix before cursor and erase sequences, not only colour resets", () => {
      expect(redact(`near ${S.slice(0, 6)}\u001b[2K\n`, S)).toBe("near [redacted]\u001b[2K\n");
      expect(redact(`near ${S.slice(0, 6)}\u001b[?25h`, S)).toBe("near [redacted]\u001b[?25h");
      expect(redact(`near ${S.slice(0, 6)}\u001b[1;31m \t\n\u001b[0m`, S)).toBe("near [redacted]\u001b[1;31m \t\n\u001b[0m");
      expect(redact(`near ${S.slice(0, 3)}\u001b[0m\n`, S)).toBe(`near ${S.slice(0, 3)}\u001b[0m\n`);
    });

    it("trailing noise is scanned in linear time: 100000 spaces, then 'x', is unchanged in under a second", () => {
      const text = " ".repeat(100_000) + "x";
      const { value, ms } = timed(() => redact(text, S));

      expect(value).toBe(text);
      expect(ms).toBeLessThan(1000);
    });

    it("30000 repetitions of ' ESC[0m', then 'x', is unchanged in under a second", () => {
      const text = " \u001b[0m".repeat(30_000) + "x";
      const { value, ms } = timed(() => redact(text, S));

      expect(value).toBe(text);
      expect(ms).toBeLessThan(1000);
    });

    it("a prefix followed by 100000 spaces is still found, in under a second", () => {
      const { value, ms } = timed(() => redact(`${S.slice(0, 6)}${" ".repeat(100_000)}`, S));

      expect(value).toBe(`[redacted]${" ".repeat(100_000)}`);
      expect(ms).toBeLessThan(1000);
    });

    it("400 KB made of 7-character pieces of the secret is unchanged, in under 2 seconds", () => {
      const piece = S.slice(10, 17);
      // Premise: nothing in the text, line breaks removed, is an 8-character stretch of the secret.
      expect(holdsRun("start" + piece.repeat(3) + "end", S)).toBe(false);
      const text = `start\n${piece.repeat(58_000)}\nend\n`;
      const { value, ms } = timed(() => redact(text, S));

      expect(value).toBe(text);
      expect(ms).toBeLessThan(2000);
    });

    it("3000 whole copies among other text are each replaced, in under 2 seconds", () => {
      const filler = "lorem ipsum dolor sit amet. ";
      const { value, ms } = timed(() => redact(filler + `copy ${S}\n`.repeat(3000), S));

      expect(value).toBe(filler + "copy [redacted]\n".repeat(3000));
      expect(ms).toBeLessThan(2000);
    });

    it("3000 partial copies, and 2000 copies split across lines, in under 2 seconds each", () => {
      const partial = timed(() => redact(`p ${S.slice(5, 30)}\n`.repeat(3000), S));
      expect(partial.value).toBe("p [redacted]\n".repeat(3000));
      expect(partial.ms).toBeLessThan(2000);

      const split = timed(() => redact(`${S.slice(0, 22)}\n${S.slice(22)}\n`.repeat(2000), S));
      expect(split.value).toBe("[redacted]\n".repeat(2000));
      expect(split.ms).toBeLessThan(2000);
    });

    it("200 KB of unrelated text with a few copies in it is redacted exactly, in under 2 seconds", () => {
      const filler = "the quick brown fox jumps over the lazy dog; ".repeat(4500);
      const { value, ms } = timed(() => redact(`${filler}${S}\n${filler}${S.slice(3, 40)} end\n${filler}`, S));

      expect(value).toBe(`${filler}[redacted]\n${filler}[redacted] end\n${filler}`);
      expect(ms).toBeLessThan(2000);
    });
  });

  describe("decisions 2 and 3: constants and comments", () => {
    const source = readFileSync(join(repo, "scripts/deploy.ts"), "utf8");

    it("MIN_SECRET_RUN = 8 sits next to MIN_SECRET_PREFIX", () => {
      expect(source).toMatch(/const MIN_SECRET_PREFIX = 4;\s*\nconst MIN_SECRET_RUN = 8;/);
    });

    it("the putGenerated docblock says wrangler() withholds stderr on spawn errors and redacts it on non-zero exits", () => {
      const at = source.indexOf("function putGenerated");
      const docblock = source.slice(source.lastIndexOf("/**", at), at);

      expect(docblock).not.toContain("redacts the value from any stderr it forwards");
      expect(docblock).toMatch(/withhold/i);
      expect(docblock).toMatch(/spawn error/i);
      expect(docblock).toMatch(/redact/i);
      expect(docblock).toMatch(/non-zero/i);
    });
  });
});

// #213: deploy and verify share ONE origin predicate, `originProblem` in scripts/deploy.ts. It returns undefined for an
// acceptable origin and a short problem text otherwise. An origin is acceptable when `new URL(origin).origin` is the string
// itself (so lower-case host, no default port, no path, query, hash or userinfo, no characters URL parsing would strip,
// punycode host) and the scheme is https, or, only where the caller allows it, http to 127.0.0.1 or [::1].
describe("originProblem: the one origin predicate (#213)", () => {
  const LOOPBACK_ONLY = "use https (plain http only for 127.0.0.1 or [::1])";
  const canonical = (origin: string) => `not in canonical form; use ${origin}`;
  const NOT_AN_ORIGIN = "not a URL origin";
  const U = undefined;

  // [input, problem with { loopbackHttp: false }, problem with { loopbackHttp: true }]
  const table: [string, string | undefined, string | undefined][] = [
    // acceptable over https, whatever the host looks like
    ["https://b.example", U, U],
    ["https://b.example:8443", U, U],
    ["https://sub.b.example", U, U],
    ["https://xn--bcher-kva.example", U, U],
    ["https://localhost", U, U],
    ["https://localhost:8443", U, U],
    ["https://127.0.0.1", U, U],
    ["https://[::1]:8443", U, U],
    // plain http: the loopback IPs, and only when the caller allows it
    ["http://127.0.0.1", "use https", U],
    ["http://127.0.0.1:8787", "use https", U],
    ["http://[::1]", "use https", U],
    ["http://[::1]:8787", "use https", U],
    ["http://localhost", "use https", LOOPBACK_ONLY],
    ["http://localhost:8787", "use https", LOOPBACK_ONLY],
    ["http://127.0.0.2", "use https", LOOPBACK_ONLY],
    ["http://0.0.0.0", "use https", LOOPBACK_ONLY],
    ["http://example.com", "use https", LOOPBACK_ONLY],
    ["http://example.com:8080", "use https", LOOPBACK_ONLY],
    ["http://127.0.0.1.example.invalid", "use https", LOOPBACK_ONLY],
    ["http://localhostx", "use https", LOOPBACK_ONLY],
    ["http://10.0.0.5", "use https", LOOPBACK_ONLY],
    // another scheme that is a real origin
    ["ftp://b.example", "use https", "use https"],
    ["ws://b.example", "use https", "use https"],
    ["wss://b.example", "use https", "use https"],
    // an origin that parses but is not written the way `new URL` writes it: the canonical form is named
    ["https://a@b.example", canonical("https://b.example"), canonical("https://b.example")],
    ["https://user:secret@b.example", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example?x", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example#x", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example\\x", canonical("https://b.example"), canonical("https://b.example")],
    ["https://B.example", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example:443", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example/", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example:8443/", canonical("https://b.example:8443"), canonical("https://b.example:8443")],
    ["https://b.example/mcp", canonical("https://b.example"), canonical("https://b.example")],
    ["HTTPS://b.example", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example\n", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example\r\n", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.example\u0001", canonical("https://b.example"), canonical("https://b.example")],
    ["\thttps://b.example", canonical("https://b.example"), canonical("https://b.example")],
    [" https://b.example", canonical("https://b.example"), canonical("https://b.example")],
    ["https://b.\texample", canonical("https://b.example"), canonical("https://b.example")],
    ["https://bücher.example", canonical("https://xn--bcher-kva.example"), canonical("https://xn--bcher-kva.example")],
    // R1 (round 2): when the canonical form would itself be refused, the hint would point at a refused origin, so the
    // scheme problem is given instead. http://127.0.0.1 is refused with loopbackHttp false and accepted with it true.
    ["http://127.0.0.1:80", "use https", canonical("http://127.0.0.1")],
    ["http://127.0.0.1/", "use https", canonical("http://127.0.0.1")],
    ["http://2130706433", "use https", canonical("http://127.0.0.1")],
    ["http://127.1", "use https", canonical("http://127.0.0.1")],
    ["http://[0:0:0:0:0:0:0:1]", "use https", canonical("http://[::1]")],
    ["http://user:pw@127.0.0.1:8787", "use https", canonical("http://127.0.0.1:8787")],
    ["http://HTTP-ONLY.example", "use https", LOOPBACK_ONLY],
    ["http://Example.com", "use https", LOOPBACK_ONLY],
    ["http://LOCALHOST", "use https", LOOPBACK_ONLY],
    ["http://localhost@example.invalid", "use https", LOOPBACK_ONLY],
    ["http://127.0.0.1@example.invalid", "use https", LOOPBACK_ONLY],
    ["http://[::ffff:127.0.0.1]", "use https", LOOPBACK_ONLY],
    ["http://[::ffff:127.0.0.1]:8787", "use https", LOOPBACK_ONLY],
    // canonical-form hints are only for http(s) origins; any other parsed origin is just not an origin we take
    ["ftp://B.example", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["ws://B.example", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    // not an origin at all
    ["", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["b.example", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["//b.example", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["/path", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["https://", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["not a url", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["https://b.exa mple", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["file:///etc/passwd", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["data:text/plain,x", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
    ["javascript:alert(1)", NOT_AN_ORIGIN, NOT_AN_ORIGIN],
  ];

  for (const [origin, strict, loopback] of table) {
    it(`${JSON.stringify(origin)}: ${strict ?? "accepted"} / ${loopback ?? "accepted"} (loopbackHttp false / true)`, () => {
      expect(originProblem(origin, { loopbackHttp: false })).toBe(strict);
      expect(originProblem(origin, { loopbackHttp: true })).toBe(loopback);
    });
  }

  it("a blob: URL wrapping an https origin is never accepted, in either mode", () => {
    for (const loopbackHttp of [false, true]) {
      const problem = originProblem("blob:https://b.example", { loopbackHttp });
      expect(problem, `loopbackHttp ${loopbackHttp}`).toEqual(expect.any(String));
      expect(problem).not.toBe("");
    }
  });

  it("the problem text never repeats the userinfo, path, query or hash it was given", () => {
    for (const loopbackHttp of [false, true]) {
      const problem = originProblem("https://user:secret@b.example/private/path?token=abc#frag", { loopbackHttp })!;

      expect(problem).toBe("not in canonical form; use https://b.example");
      expect(problem).not.toMatch(/user|secret|private|path|token|abc|frag/);
    }
  });

  it("a problem is one short line", () => {
    for (const [origin] of table) {
      for (const loopbackHttp of [false, true]) {
        const problem = originProblem(origin, { loopbackHttp });
        if (problem !== undefined) {
          expect(problem.length, JSON.stringify(origin)).toBeLessThan(120);
          expect(problem, JSON.stringify(origin)).not.toMatch(/[\r\n]/);
        }
      }
    }
  });

  it("a canonical-form hint never points at an origin the same call would refuse (R1)", () => {
    const inputs = [...table.map(([origin]) => origin), "http://Example.com", "http://127.0.0.1/x", "HTTP://127.0.0.1", "http://[::ffff:127.0.0.1]"];
    let hints = 0;
    for (const origin of inputs) {
      for (const loopbackHttp of [false, true]) {
        const problem = originProblem(origin, { loopbackHttp });
        const hint = problem?.match(/^not in canonical form; use (.+)$/)?.[1];
        if (hint === undefined) continue;
        hints++;
        expect(originProblem(hint, { loopbackHttp }), `${JSON.stringify(origin)} loopbackHttp=${loopbackHttp} suggests ${hint}`).toBeUndefined();
      }
    }
    expect(hints).toBeGreaterThan(20);
  });

  it("agrees with a hand-written oracle on every combination of scheme, userinfo, host, port and suffix", () => {
    // The oracle works on the pieces, never parses anything, and so does not share the predicate's way of deciding.
    const schemes = ["https", "http", "HTTPS", "ftp"];
    const userinfos = ["", "u@"];
    const hosts = ["b.example", "B.example", "127.0.0.1", "[::1]", "localhost", "127.0.0.2", "bücher.example", "xn--bcher-kva.example"];
    const ports = ["", ":443", ":80", ":8787"];
    const suffixes = ["", "/", "/p", "?q", "#f", "\n", " "];
    const defaultPort: Record<string, string> = { https: ":443", http: ":80" };
    const loopbackHosts = ["127.0.0.1", "[::1]"];
    let checked = 0;

    for (const scheme of schemes) {
      for (const userinfo of userinfos) {
        for (const host of hosts) {
          for (const port of ports) {
            for (const suffix of suffixes) {
              const origin = `${scheme}://${userinfo}${host}${port}${suffix}`;
              const written =
                userinfo === "" &&
                suffix === "" &&
                (scheme === "https" || scheme === "http") &&
                !/[A-Z]/.test(host) &&
                [...host].every((char) => char.charCodeAt(0) < 128) &&
                port !== defaultPort[scheme];
              for (const loopbackHttp of [false, true]) {
                const expected = written && (scheme === "https" || (loopbackHttp && loopbackHosts.includes(host)));
                const problem = originProblem(origin, { loopbackHttp });
                expect(problem === undefined, `${JSON.stringify(origin)} loopbackHttp=${loopbackHttp}: ${problem}`).toBe(expected);
                if (problem !== undefined) expect(problem.length).toBeGreaterThan(0);
                // R1: a canonical-form hint is only given when the hinted origin is itself acceptable here.
                const hint = problem?.match(/^not in canonical form; use (.+)$/)?.[1];
                if (hint !== undefined) expect(originProblem(hint, { loopbackHttp }), `${JSON.stringify(origin)} -> ${hint}`).toBeUndefined();
                checked++;
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(schemes.length * userinfos.length * hosts.length * ports.length * suffixes.length * 2);
  });

  it("is the only origin check: deploy.ts and verify-deployment.ts carry no origin regex of their own", () => {
    for (const file of ["scripts/deploy.ts", "scripts/verify-deployment.ts"]) {
      const text = readFileSync(join(repo, file), "utf8");

      expect(text, file).not.toMatch(/\^https\??:/);
      expect(text, file).not.toContain("must be https://host with no path");
    }
  });

  // #219: not only ^https?: but any regex literal that mentions http (^http(s)?:, https?:, ...). A legitimate one would be
  // allowed here by its exact source.
  const ALLOWED_HTTP_REGEXES: string[] = [];
  it("no regex literal in deploy.ts or verify-deployment.ts mentions http (#219)", () => {
    for (const file of ["scripts/deploy.ts", "scripts/verify-deployment.ts"]) {
      const found = httpRegexLiterals(readFileSync(join(repo, file), "utf8")).filter((source) => !ALLOWED_HTTP_REGEXES.includes(source));

      expect(found, file).toEqual([]);
    }
  });
});

describe("workersDevOrigin picks only a plain https workers.dev origin (#213 R2)", () => {
  const pick = (...targets: string[]) => workersDevOrigin({ targets });

  it("takes https://<worker>.<subdomain>.workers.dev", () => {
    expect(pick("https://a.b.workers.dev")).toBe("https://a.b.workers.dev");
    expect(pick("https://splitmind.fake-subdomain.workers.dev")).toBe("https://splitmind.fake-subdomain.workers.dev");
    expect(pick("https://a1-x.b-2.workers.dev")).toBe("https://a1-x.b-2.workers.dev");
  });

  const refused = [
    "https://a.b.workers.dev:8443",
    "https://a.b.workers.dev:443",
    "http://a.b.workers.dev",
    "http://a.b.workers.dev:8787",
    "https://a.b.workers.dev/x",
    "https://a.b.workers.dev/",
    "https://a.b.workers.dev?x",
    "https://a.b.workers.dev#x",
    "https://u@a.b.workers.dev",
    "https://A.b.workers.dev",
    "https://b.workers.dev",
    "https://a.b.c.workers.dev",
    "https://a.b.workers.dev.evil.example",
    "https://a.b.workers.devx",
    "https://workers.dev",
    "https://a_b.c.workers.dev",
    "not a url",
    "",
  ];
  for (const target of refused) {
    it(`refuses ${JSON.stringify(target)}`, () => {
      expect(pick(target)).toBeUndefined();
    });
  }

  it("skips a refused target and returns the first acceptable one, in order", () => {
    expect(pick("https://a.b.workers.dev:8443", "http://a.b.workers.dev", "https://c.d.workers.dev", "https://e.f.workers.dev")).toBe("https://c.d.workers.dev");
    expect(pick("https://custom.example", "https://a.b.workers.dev")).toBe("https://a.b.workers.dev");
  });

  it("has nothing to return for no targets", () => {
    expect(pick()).toBeUndefined();
  });
});

describe("deploy checks its origins with the shared predicate (#213)", { timeout: 30_000 }, () => {
  const WORKERS_DEV = "https://splitmind.fake-subdomain.workers.dev";
  const NOT_AMONG = "is not among this deploy's targets";
  const hostOf = (origin: string) => new URL(origin).host;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  let stub: string;
  let verifyLog: string;
  beforeEach(() => {
    stub = join(dir, "worker-stub.mjs");
    verifyLog = join(dir, "verify-requests.ndjson");
    writeFileSync(stub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}, ...args: string[]) {
    return deployWith({ NODE_OPTIONS: `--import=${stub}`, FAKE_VERIFY_LOG: verifyLog, ...env }, ...args);
  }

  function requests(): { method: string; host: string; path: string; auth: string }[] {
    return existsSync(verifyLog)
      ? readFileSync(verifyLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { method: string; host: string; path: string; auth: string })
      : [];
  }

  /** A state file that already has an origin, written straight to disk: it never went through the --origin check. */
  function saveOrigin(origin: string): void {
    writeFileSync(
      join(checkout, "splitmind.local.json"),
      JSON.stringify({
        workerName: "splitmind",
        d1: { name: "splitmind-db", id: "d1-id-0" },
        kv: {
          transit: { title: "splitmind-transit-files", id: "kv-id-0" },
          oauth: { title: "splitmind-oauth", id: "kv-id-1" },
        },
        origin,
      }),
    );
  }

  const envToken = { SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey };

  describe("A1: --origin goes through the predicate (https only), before anything touches the account", () => {
    const flagged: [string, string][] = [
      ["https://a@b.example", "not in canonical form; use https://b.example"],
      ["https://user:secret@b.example", "not in canonical form; use https://b.example"],
      ["https://b.example?x", "not in canonical form; use https://b.example"],
      ["https://b.example#x", "not in canonical form; use https://b.example"],
      ["https://b.example\\x", "not in canonical form; use https://b.example"],
      ["https://B.example", "not in canonical form; use https://b.example"],
      ["https://b.example:443", "not in canonical form; use https://b.example"],
      ["https://b.example/", "not in canonical form; use https://b.example"],
      ["https://b.example/mcp", "not in canonical form; use https://b.example"],
      ["HTTPS://b.example", "not in canonical form; use https://b.example"],
      ["http://127.0.0.1:8787", "use https"],
      ["http://127.0.0.1:80", "use https"],
      ["http://Example.com", "use https"],
      ["http://[::1]:8787", "use https"],
      ["http://localhost", "use https"],
      ["http://b.example", "use https"],
      ["ftp://b.example", "use https"],
      ["b.example", "not a URL origin"],
      ["not a url", "not a URL origin"],
      ["", "not a URL origin"],
    ];

    // #223: how the flag's value is named in the message, written out by hand. Userinfo is masked up to its last "@"; a value
    // with a space is shown as a JSON string. Every other value is shown as it is.
    const SHOWN: Record<string, string> = {
      "https://a@b.example": "https://***@b.example",
      "https://user:secret@b.example": "https://***@b.example",
      "not a url": '"not a url"',
    };

    for (const [origin, problem] of flagged) {
      it(`--origin ${JSON.stringify(origin)}: exit 2, the pinned line, no wrangler call, nothing saved, nothing fetched`, () => {
        const result = run({ ...INTERACTIVE, ...envToken }, "--origin", origin);

        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.stderr).toContain(`deploy: --origin ${SHOWN[origin] ?? origin}: ${problem}`);
        expect(readAccount().calls).toEqual([]);
        expect(existsSync(join(checkout, "splitmind.local.json"))).toBe(false);
        expect(requests()).toEqual([]);
        expect(result.stdout).not.toContain("==> Verify");
        expect(result.stdout + result.stderr).not.toContain(adminToken);
      });
    }

    it("the old regex message is gone", () => {
      const result = run({}, "--origin", "https://b.example?x");

      expect(result.stderr).not.toContain("must be https://host");
    });

    it("an origin in canonical form is accepted and verified when the deploy reports it (control)", () => {
      const origin = "https://b.example:8443";

      const result = run({ ...envToken, FAKE_DEPLOY_TARGETS: JSON.stringify([origin]) }, "--origin", origin);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("--origin");
      expect(result.stdout).toContain("==> Verify");
      expect(result.stdout).toMatch(/^All \d+ checks passed\.$/m);
      const created = requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens");
      expect(created).toHaveLength(1);
      expect(created[0]!.host).toBe(hostOf(origin));
      expect(created[0]!.auth).toBe(sha(`Bearer ${adminToken}`));
    });

    it("the same refusal holds for a dry run and a render-only run: the flag is checked first", () => {
      for (const flag of ["--dry-run", "--render-only"]) {
        const result = run({ ...INTERACTIVE }, flag, "--origin", "https://B.example");

        expect(result.status, flag).toBe(2);
        expect(result.stderr, flag).toContain("deploy: --origin https://B.example: not in canonical form; use https://b.example");
        expect(readAccount().calls, flag).toEqual([]);
      }
    });
  });

  describe("#223 A1: --origin names the value masked", () => {
    // A generated test value, not a credential.
    const PW = "pw-4e7b2d";

    it("--origin https://user:pw@b.example: exit 2, https://***@b.example, never the user or the password", () => {
      const result = run({ ...INTERACTIVE, ...envToken }, "--origin", "https://user:pw@b.example");

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain("deploy: --origin https://***@b.example: not in canonical form; use https://b.example");
      expect(result.stderr).not.toContain("user");
      expect(result.stderr).not.toContain("pw@");
      expect(readAccount().calls).toEqual([]);
      expect(requests()).toEqual([]);
    });

    it("--origin with a password and an ESC byte: masked, JSON-escaped, no raw ESC and no password anywhere", () => {
      const result = run({ ...INTERACTIVE, ...envToken }, "--origin", `https://u:${PW}@x.example\u001b[31m`);

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain('deploy: --origin "https://***@x.example\\u001b[31m": ');
      expect(result.stdout + result.stderr).not.toContain(PW);
      expect(result.stdout + result.stderr).not.toContain(String.fromCharCode(27));
      expect(readAccount().calls).toEqual([]);
    });

    it("--origin with a tab: named as a JSON string", () => {
      const result = run({ ...INTERACTIVE, ...envToken }, "--origin", "https://b.example\tx");

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('deploy: --origin "https://b.example\\tx": ');
    });

    it("A9: --origin with a C1 control byte: the message shows \\u009b, never the raw byte", () => {
      const result = run({ ...INTERACTIVE, ...envToken }, "--origin", "https://h.example\u009b31m");

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain('deploy: --origin "https://h.example\\u009b31m": ');
      expect(result.stdout + result.stderr).not.toContain("\u009b");
    });

    it("a canonical origin is named exactly as typed (control)", () => {
      const result = run({ ...INTERACTIVE, ...envToken }, "--origin", "https://B.example:8443");

      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("deploy: --origin https://B.example:8443: not in canonical form; use https://b.example:8443");
    });
  });

  describe("#223 A8: the template gate does not echo a saved origin's userinfo", () => {
    it("a saved origin with userinfo: non-zero exit, 'unsafe value' names it masked, the password appears nowhere", () => {
      saveOrigin("https://u:pw-x@x.example");

      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain('unsafe value for <public-origin>: "https://***@x.example"');
      expect(result.stdout + result.stderr).not.toContain("pw-x");
    });

    it("with a raw ESC byte after the host: still masked, and the ESC is JSON-escaped", () => {
      saveOrigin("https://u:pw-x@x.example\u001b[31m");

      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain('unsafe value for <public-origin>: "https://***@x.example\\u001b[31m"');
      expect(result.stdout + result.stderr).not.toContain("pw-x");
      expect(result.stdout + result.stderr).not.toContain(String.fromCharCode(27));
    });

    it("A9: a saved origin with a C1 control byte: the message shows \\u009b, never the raw byte", () => {
      saveOrigin("https://u:pw-x@x.example\u009b31m");

      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain('unsafe value for <public-origin>: "https://***@x.example\\u009b31m"');
      expect(result.stdout + result.stderr).not.toContain("pw-x");
      expect(result.stdout + result.stderr).not.toContain("\u009b");
    });

    it("A9: a saved origin with a bidi override and a DEL: both spelled out", () => {
      saveOrigin("https://x.example\u202e\u007f");

      const result = run({ ...INTERACTIVE });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('unsafe value for <public-origin>: "https://x.example\\u202e\\u007f"');
      expect(result.stdout + result.stderr).not.toContain("\u202e");
      expect(result.stdout + result.stderr).not.toContain("\u007f");
    });

    it("control: a saved origin without userinfo that the gate refuses is named as it is", () => {
      saveOrigin("https://b.example?x");

      const result = run({ ...INTERACTIVE });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('unsafe value for <public-origin>: "https://b.example?x"');
    });
  });

  describe("A2: a saved origin that the flag check never saw is skipped before the verify step", () => {
    // Only origins made of characters the config renderer allows (letters, digits, _ . : / -) get this far: a saved origin
    // with userinfo, a query or a hash stops earlier, at the renderer's own check (see the last test of this block).
    const saved: [string, string][] = [
      ["https://B.example", "not in canonical form; use https://b.example"],
      ["https://b.example:443", "not in canonical form; use https://b.example"],
      ["http://127.0.0.1:8787", "use https"],
      ["http://splitmind.fake.example", "use https"],
    ];

    for (const [origin, problem] of saved) {
      it(`saved ${origin}, generated token: verify skipped with the new line, no token-carrying request, exit 0`, () => {
        saveOrigin(origin);

        const result = run({ ...INTERACTIVE });

        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain(`deploy: not running verify against ${origin}: ${problem}`);
        expect(result.stderr).not.toContain("non-https origin");
        expect(result.stdout).toContain(`==> Deployed, but verify cannot run against ${origin}; re-run npm run deploy -- --origin <an https origin>.`);
        expect(result.stdout).not.toContain("Run npm run verify to check it");
        expect(result.stdout).not.toContain("==> Verify");
        expect(result.stdout).not.toContain("==> Deployed. Open");
        expect(requests().filter((request) => request.auth !== "")).toEqual([]);
        expect(requests().filter((request) => request.path !== "/health")).toEqual([]);
      });

      it(`saved ${origin}, token from the environment: the same skip, and the token is printed nowhere`, () => {
        saveOrigin(origin);

        const result = run({ ...envToken });

        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain(`deploy: not running verify against ${origin}: ${problem}`);
        expect(result.stdout).toContain(`==> Deployed, but verify cannot run against ${origin}; re-run npm run deploy -- --origin <an https origin>.`);
        expect(result.stdout).not.toContain("Run npm run verify to check it");
        expect(requests().filter((request) => request.auth !== "")).toEqual([]);
        expect(result.stdout + result.stderr).not.toContain(adminToken);
        expect(result.stdout + result.stderr).not.toContain(encryptionKey);
      });
    }

    it("the predicate decides before the targets check: a bad-form origin that is also not a target gets the origin problem only", () => {
      saveOrigin("https://B.example");

      const result = run({ ...INTERACTIVE });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("deploy: not running verify against https://B.example: not in canonical form; use https://b.example");
      expect(result.stderr).not.toContain(NOT_AMONG);
      expect(result.stdout).not.toContain("verify did not run");
    });

    it("a saved origin with userinfo, a query or a hash never gets a token-carrying request (the renderer stops it first)", () => {
      for (const origin of ["https://a@b.example", "https://b.example?x", "https://b.example#x"]) {
        saveOrigin(origin);

        const result = run({ ...INTERACTIVE });

        expect(result.status, origin).not.toBe(0);
        expect(result.stdout, origin).not.toContain("==> Verify");
        expect(result.stdout, origin).not.toContain("==> Deployed. Open");
        expect(requests().filter((request) => request.auth !== ""), origin).toEqual([]);
      }
    });

    it("a failing health check still stops the run first, before the origin problem is mentioned", () => {
      saveOrigin("https://B.example");

      const result = run({ ...INTERACTIVE, FAKE_HEALTH_DOWN: "1" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('deploy: /health did not return {"ok":true}');
      expect(result.stderr).not.toContain("not running verify against");
      expect(requests().filter((request) => request.auth !== "")).toEqual([]);
    });

    it("a canonical saved origin that the deploy reported verifies as before (control)", () => {
      saveOrigin("https://b.example:8443");

      const result = run({ ...INTERACTIVE, FAKE_DEPLOY_TARGETS: JSON.stringify(["https://b.example:8443", WORKERS_DEV]) });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("==> Verify");
      expect(result.stderr).not.toContain("not running verify");
      expect(requests().some((request) => request.method === "POST" && request.path === "/api/runtime-tokens" && request.host === "b.example:8443")).toBe(true);
    });
  });
});

describe("verify retry output and coverage (#221)", { timeout: 60_000 }, () => {
  const FAST = { SPLITMIND_VERIFY_RETRY_MS: "0" };
  const FIRST_RUN_SUMMARY = /^(\d+) of (\d+) checks failed on the first run\.$/m;

  let stub: string;
  let verifyLog: string;
  beforeEach(() => {
    stub = join(dir, "worker-stub.mjs");
    verifyLog = join(dir, "verify-requests.ndjson");
    writeFileSync(stub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}, ...args: string[]) {
    return deployWith({ NODE_OPTIONS: `--import=${stub}`, FAKE_VERIFY_LOG: verifyLog, ...env }, ...args);
  }

  const requests = () => readVerifyLog(verifyLog);
  const tokenPosts = () => requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens").length;
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  const storedAdminToken = () => readAccount().secretValues.OOMOL_CONNECT_ADMIN_TOKEN!.replace(/\n$/, "");

  describe("A1: retry path output order", () => {
    it("run 1 lines, `X of Y checks failed on the first run.`, the retry line, `==> Verify (second run)`, run 2 lines, run 2 summary", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1) });

      expect(result.status, result.stderr).toBe(0);
      const out = result.stdout;
      const total = Number(out.match(/^All (\d+) checks passed\.$/m)?.[1]);
      expect(total, `run 2's summary in:\n${out}`).toBeGreaterThanOrEqual(20);

      // Non-blank lines of the verify section, in order, compared against the literal expected shape.
      const section = out.slice(out.indexOf("==> Verify\n"), out.indexOf("==> Deployed."));
      const lines = section.split("\n").filter((line) => line.trim() !== "");
      const kinds = lines.map((line) => {
        if (line === "==> Verify") return "H1";
        if (line === "==> Verify (second run)") return "H2";
        if (/^FAIL {2}/.test(line)) return "FAIL";
        if (/^PASS {2}/.test(line)) return "PASS";
        if (FIRST_RUN_SUMMARY.test(line)) return "S1";
        if (RETRY_LINE.test(line)) return "RETRY";
        if (/^All \d+ checks passed\.$/.test(line)) return "S2";
        return `OTHER(${line})`;
      });
      expect(kinds.length, `verify section:\n${section}`).toBe(1 + total + 1 + 1 + 1 + total + 1);
      expect(kinds.slice(0, 1)).toEqual(["H1"]);
      const firstRun = kinds.slice(1, 1 + total);
      expect(firstRun.every((kind) => kind === "PASS" || kind === "FAIL"), `run 1 lines:\n${section}`).toBe(true);
      expect(firstRun.filter((kind) => kind === "FAIL")).toHaveLength(1);
      expect(kinds.slice(1 + total)).toEqual(["S1", "RETRY", "H2", ...Array.from({ length: total }, () => "PASS"), "S2"]);

      expect(out).toContain(`1 of ${total} checks failed on the first run.`);
      expect(count(out, "checks failed on the first run.")).toBe(1);
      expect(count(out, "==> Verify (second run)")).toBe(1);
      expect(out.indexOf("==> Deployed.")).toBeGreaterThan(out.indexOf("All "));
    });

    it("`==> Verify (second run)` is printed after the wait, not before it", async () => {
      const WAIT_MS = 2000;
      const result = await deployWithTimedStdout({ NODE_OPTIONS: `--import=${stub}`, FAKE_VERIFY_LOG: verifyLog, ...INTERACTIVE, SPLITMIND_VERIFY_RETRY_MS: String(WAIT_MS), ...flaky(1) });

      expect(result.status, result.stderr).toBe(0);
      const chunkWith = (needle: string | RegExp) =>
        result.chunks.findIndex((chunk) => (typeof needle === "string" ? chunk.text.includes(needle) : needle.test(chunk.text)));
      const retried = chunkWith(RETRY_LINE);
      const header = chunkWith("==> Verify (second run)");
      expect(retried, "the retry line arrived").toBeGreaterThan(-1);
      expect(header, "the second-run header arrived").toBeGreaterThan(-1);
      // The wait sits between them, so they cannot have been written in one go.
      expect(header, "header and retry line arrived in separate pieces").toBeGreaterThan(retried);
      // A timer never fires early, so the header is at least WAIT_MS after the retry line was written; allow slack for
      // the retry line's own delivery delay.
      const SLACK_MS = 1000;
      expect(result.chunks[header]!.at - result.chunks[retried]!.at).toBeGreaterThanOrEqual(WAIT_MS - SLACK_MS);
      // The request log agrees: the header is not on screen until WAIT_MS after run 1's last request (its DELETE).
      const log = requests();
      // The first runtime-token DELETE ends run 1.
      const lastOfFirst = log.findIndex((request) => request.method === "DELETE" && request.path.startsWith("/api/runtime-tokens/"));
      expect(lastOfFirst, "run 1's DELETE was logged").toBeGreaterThan(-1);
      expect(result.chunks[header]!.at - log[lastOfFirst]!.ts).toBeGreaterThanOrEqual(WAIT_MS - SLACK_MS);
    });

    it("run 2 failing too: the first-run summary and the second-run header still appear, then run 2's summary, exit 1", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(99) });

      expect(result.status).toBe(1);
      const out = result.stdout;
      const total = Number(out.match(/^1 of (\d+) checks failed\.$/m)?.[1]);
      expect(total, `run 2's summary in:\n${out}`).toBeGreaterThanOrEqual(20);
      const at = (needle: string | RegExp) => (typeof needle === "string" ? out.indexOf(needle) : out.search(needle));
      const order = [
        at("==> Verify\n"),
        at(`1 of ${total} checks failed on the first run.\n`),
        at(RETRY_LINE),
        at("==> Verify (second run)\n"),
        at(new RegExp(`^1 of ${total} checks failed\\.$`, "m")),
      ];
      expect(order.every((index) => index >= 0), `positions ${order.join(",")} in:\n${out}`).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(tokenPosts()).toBe(2);
    });

    it("the new lines never carry the admin token", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1) });

      expect(result.status, result.stderr).toBe(0);
      const token = storedAdminToken();
      expect(count(result.stdout, token)).toBe(1);
      expect(result.stdout.indexOf(token)).toBeLessThan(result.stdout.indexOf("==> Verify\n"));
      expect(result.stderr).not.toContain(token);
    });
  });

  describe("A2: the no-retry paths have neither new line", () => {
    const expectNeither = (result: { stdout: string; stderr: string }) => {
      expect(result.stdout + result.stderr).not.toContain("first run");
      expect(result.stdout + result.stderr).not.toContain("(second run)");
      expect(result.stdout).not.toMatch(RETRY_LINE);
    };

    it("all checks pass the first time", () => {
      const result = run({ ...INTERACTIVE, ...FAST });

      expect(result.status, result.stderr).toBe(0);
      expectNeither(result);
      expect(tokenPosts()).toBe(1);
    });

    it("secrets already set (nothing put this run) and a failing check: one run, one summary", () => {
      setAccount({
        ...readAccount(),
        secrets: ["OOMOL_CONNECT_ADMIN_TOKEN", "OOMOL_CONNECT_ENCRYPTION_KEY"],
        secretValues: { OOMOL_CONNECT_ADMIN_TOKEN: adminToken, OOMOL_CONNECT_ENCRYPTION_KEY: encryptionKey },
      });

      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, ...FAST, ...flaky(99) });

      expect(result.status).toBe(1);
      expectNeither(result);
      expect(result.stdout).toMatch(/^1 of \d+ checks failed\.$/m);
      expect(tokenPosts()).toBe(1);
    });

    it("the temporary-token delete failed (so no retry): one run, one summary", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_DELETE_FAILS: "1" });

      expect(result.status).toBe(1);
      expectNeither(result);
      expect(result.stdout).toMatch(/^1 of \d+ checks failed\.$/m);
      expect(tokenPosts()).toBe(1);
    });

    it("a first verify that throws (no retry)", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_VERIFY_THROW: "1" });

      expect(result.status).toBe(1);
      expectNeither(result);
    });
  });

  describe("2b: the second verify throws after a retry", () => {
    it("keeps the #64 message with `run npm run verify`, exit 1, run 1 and the retry line printed, token redacted", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1), FAKE_THROW_ON_SECOND_RUN: "1" });

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("deploy: deployed, but verify could not run:");
      expect(result.stderr).toContain("run npm run verify");
      // Run 1 ran in full and was shown, then the retry was announced.
      expect(result.stdout).toMatch(/^FAIL {2}.+ {2}\(.*\)$/m);
      expect(result.stdout.match(/^PASS {2}.+ {2}\(.*\)$/gm)!.length).toBeGreaterThanOrEqual(19);
      expect(result.stdout).toMatch(RETRY_LINE);
      // Both runs reached their token POST; the second one threw there.
      expect(tokenPosts()).toBe(2);
      // No summary, no success line.
      expect(result.stdout).not.toMatch(/checks passed\./);
      expect(result.stdout).not.toContain("==> Deployed. Open");
      expect(result.stderr).not.toMatch(/verify check\(s\) failed; see above/);

      const token = storedAdminToken();
      expect(count(result.stderr, token)).toBe(0);
      expect(count(result.stdout, token)).toBe(1);
      expect(result.stdout.indexOf(token), "the token is shown (generation block) before verify starts").toBeLessThan(
        result.stdout.indexOf("==> Verify\n"),
      );
      expect(result.stderr).toContain("[redacted]");
    });
  });
});

// #219: follow-ups from the #204 and #213 reviews that are about tests rather than behaviour: a tripwire on the wrangler
// output format the targets check relies on, a regex-literal scanner for the "one origin predicate" source tests, and the
// pre-deploy state write when the saved lastTargets is malformed.
describe("origin follow-ups (#219)", { timeout: 30_000 }, () => {
  describe("wrangler's output-file format (the targets check depends on it)", () => {
    // deploy.ts decides whether the admin token may go to an origin by looking for it in the targets wrangler reports. With
    // wrangler 4.150 only workers.dev targets carry `https://`; routes and custom domains are bare hosts. A newer wrangler
    // may print them differently, and this check would then quietly refuse (or accept) the wrong things.
    // The vendored engine is a git submodule; it is installed by scripts/bootstrap.sh. Where it is not (a bare checkout, the
    // `npm test` CI job) there is nothing to compare, so the test is skipped rather than passed.
    const wranglerPackage = join(repo, "vendor/open-connector/node_modules/wrangler/package.json");

    // SPLITMIND_REQUIRE_VENDORED_WRANGLER=1 (set on the CI bootstrap step that runs this) turns "not installed" from a skip
    // into a failure, so the tripwire cannot go quiet where it is meant to run.
    const required = process.env.SPLITMIND_REQUIRE_VENDORED_WRANGLER === "1";

    it.skipIf(!required && !existsSync(wranglerPackage))("the wrangler that deploy runs is 4.150.0", () => {
      expect(
        existsSync(wranglerPackage),
        "SPLITMIND_REQUIRE_VENDORED_WRANGLER=1 but vendor/open-connector/node_modules/wrangler is missing: run scripts/bootstrap.sh first",
      ).toBe(true);
      const { version } = JSON.parse(readFileSync(wranglerPackage, "utf8")) as { version: string };

      expect(
        version,
        "wrangler changed: re-check that deploy's targets check still matches its output-file targets format, then update this pin",
      ).toBe("4.150.0");
    });
  });

  describe("the CI bootstrap step that runs the tripwire requires it", () => {
    it("sets SPLITMIND_REQUIRE_VENDORED_WRANGLER=1 on the step that runs it", () => {
      const ci = readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8");
      const run = ci.indexOf("the wrangler that deploy runs is 4.150.0");
      expect(run, "a CI step that runs the tripwire").toBeGreaterThan(-1);
      const start = ci.lastIndexOf("- name:", run);
      const next = ci.indexOf("- name:", run);
      const step = ci.slice(start, next === -1 ? undefined : next);

      expect(step).toMatch(/env:\s*\n\s+SPLITMIND_REQUIRE_VENDORED_WRANGLER: ["']?1["']?\s*(\n|$)/);
    });
  });

  describe("regexLiterals: the scanner behind the 'no origin regex' source tests", () => {
    it("finds a regex literal that mentions http, however it is written", () => {
      for (const source of [
        "const a = /^https?:/.test(x);",
        "const a = /^http(s)?:/.test(x);",
        "const a = /https?:/.test(x);",
        "const a = /^https?:\\/\\//i.test(x);",
        "const a = /HTTP/.test(x);",
        "const a = x.replace(/^http(s)?:\\/\\/[^/]+/, '');",
        "if (x.match(/a|https/)) {}",
        "return /http/.test(x);",
        "const a = [/ftp/, /http/];",
        "const a = cond ? /http/ : /ftp/;",
        "const a = `${/https?:/.test(x)}`;",
        "const a = /[/]http/.test(x);",
      ]) {
        expect(httpRegexLiterals(source), source).toHaveLength(1);
      }
    });

    it("returns the regex's own source, flags left out", () => {
      expect(regexLiterals("const a = /^a+b$/gi.test(x);")).toEqual(["^a+b$"]);
      expect(regexLiterals("const a = /a\\/b/.test(x); const b = /[/]/u;")).toEqual(["a\\/b", "[/]"]);
    });

    it("does not report a string, a comment, a template's text, a division or a regex without http", () => {
      for (const source of [
        'const a = "https://example.com/";',
        "const a = 'http://x' + \"/https?:/\";",
        "// the regex /^https?:/ is gone\nconst a = 1;",
        "/* /https?:/ */ const a = 1;",
        "const a = `https://${host}/path`;",
        "const a = total / count / https;",
        "const a = (x) / http / 2;",
        "const a = /^[a-z0-9-]+$/.test(x);",
        "const a = x.protocol === 'https:';",
      ]) {
        expect(httpRegexLiterals(source), source).toEqual([]);
      }
    });

    it("scans the scripts it guards without losing its place: it finds the regexes that are there, and none mentions http", () => {
      for (const file of ["scripts/deploy.ts", "scripts/verify-deployment.ts"]) {
        const found = regexLiterals(readFileSync(join(repo, file), "utf8"));

        expect(found.length, file).toBeGreaterThan(0);
        expect(found, file).toContain(file.endsWith("deploy.ts") ? "^[a-z0-9][a-z0-9-]{0,62}$" : "\\u001b\\[20[01]~");
      }
    });
  });

  describe("a saved lastTargets that is not a list of strings is written back as [] before the deploy", () => {
    const WORKERS_DEV = "https://splitmind.fake-subdomain.workers.dev";
    const savedState = () => JSON.parse(readFileSync(join(checkout, "splitmind.local.json"), "utf8")) as Record<string, unknown>;
    const writeSaved = (lastTargets: unknown) =>
      writeFileSync(
        join(checkout, "splitmind.local.json"),
        JSON.stringify({
          workerName: "splitmind",
          d1: { name: "splitmind-db", id: "d1-id-0" },
          kv: {
            transit: { title: "splitmind-transit-files", id: "kv-id-0" },
            oauth: { title: "splitmind-oauth", id: "kv-id-1" },
          },
          origin: WORKERS_DEV,
          lastTargets,
        }),
      );
    const envToken = { SPLITMIND_ADMIN_TOKEN: adminToken, SPLITMIND_ENCRYPTION_KEY: encryptionKey };

    const malformed: [string, unknown][] = [
      ['the string "x"', "x"],
      ["[1]", [1]],
      ["{}", {}],
      ["an object keyed like a list", { 0: WORKERS_DEV }],
      ["null", null],
      ["a number", 5],
      ["a list with one non-string", [WORKERS_DEV, 7]],
      ["a list of lists", [[WORKERS_DEV]]],
    ];
    for (const [label, value] of malformed) {
      // The deploy fails, so the state on disk is the one written before it: it must not carry the malformed value.
      it(`${label}, same origin, the deploy fails: lastTargets on disk is []`, () => {
        writeSaved(value);

        const result = deployWith({ ...envToken, FAKE_FAIL_DEPLOY: "1" });

        expect(result.status, result.stderr).toBe(1);
        expect(readAccount().calls.some((call) => call.startsWith("deploy"))).toBe(true);
        expect(savedState().origin).toBe(WORKERS_DEV);
        expect(savedState().lastTargets).toEqual([]);
      });
    }

    it("a well-formed list is kept as it is (control)", () => {
      writeSaved([WORKERS_DEV, "https://custom.example"]);

      const result = deployWith({ ...envToken, FAKE_FAIL_DEPLOY: "1" });

      expect(result.status, result.stderr).toBe(1);
      expect(savedState().lastTargets).toEqual([WORKERS_DEV, "https://custom.example"]);
    });

    it("an empty list stays an empty list (control)", () => {
      writeSaved([]);

      const result = deployWith({ ...envToken, FAKE_FAIL_DEPLOY: "1" });

      expect(result.status, result.stderr).toBe(1);
      expect(savedState().lastTargets).toEqual([]);
    });
  });
});

// #221 item 5: the end-of-run verify retries once, but only when every failure in run 1 is one that a secret that has not
// propagated yet can cause (verify marks those checks `authFailure`). Anything else (a CSP, a static page, OAuth discovery,
// anonymous /mcp, a policy refusal) is a real failure that a second run cannot fix, so run 1 stands: no 15 s wait and no
// second send of the admin token. FAKE_VERIFY_FAIL=no-csp is the non-auth failure; FAKE_FLAKY_AUTH is the auth-class one.
describe("verify retries only on auth-class failures (#221 item 5)", { timeout: 60_000 }, () => {
  const FAST = { SPLITMIND_VERIFY_RETRY_MS: "0" };
  const NO_CSP = { FAKE_VERIFY_FAIL: "no-csp" };
  const CSP_FAIL_LINE = /^FAIL {2}the setup page has a strict Content-Security-Policy {2}\(no Content-Security-Policy header\)$/m;
  const FIRST_RUN_SUMMARY = /^\d+ of \d+ checks failed on the first run\.$/m;

  let stub: string;
  let verifyLog: string;
  beforeEach(() => {
    stub = join(dir, "worker-stub.mjs");
    verifyLog = join(dir, "verify-requests.ndjson");
    writeFileSync(stub, FAKE_WORKER_STUB);
  });

  function run(env: NodeJS.ProcessEnv = {}, ...args: string[]) {
    return deployWith({ NODE_OPTIONS: `--import=${stub}`, FAKE_VERIFY_LOG: verifyLog, ...env }, ...args);
  }

  const requests = () => readVerifyLog(verifyLog);
  const tokenPosts = () => requests().filter((request) => request.method === "POST" && request.path === "/api/runtime-tokens").length;
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  const matches = (text: string, pattern: RegExp) => text.match(new RegExp(pattern.source, "gm")) ?? [];
  const storedAdminToken = () => readAccount().secretValues.OOMOL_CONNECT_ADMIN_TOKEN!.replace(/\n$/, "");

  /** Run 1 stands: no retry was announced or run, one admin-token request to create the temporary token, run 1's summary is final. */
  function expectNoRetry(result: ReturnType<typeof run>, failed: number, deletes = 1): void {
    expect(result.status, result.stdout + result.stderr).toBe(1);
    // Secrets were put this run, so today's retry conditions hold; only the kind of failure keeps it from retrying.
    expect(readAccount().calls.some((call) => call.startsWith("secret put")), "secrets were put this run").toBe(true);
    expect(result.stdout).not.toContain("retrying once");
    expect(result.stdout).not.toMatch(RETRY_LINE);
    expect(result.stdout).not.toContain("==> Verify (second run)");
    expect(result.stdout).not.toMatch(FIRST_RUN_SUMMARY);
    expect(tokenPosts(), "exactly one POST /api/runtime-tokens").toBe(1);
    expect(requests().filter((request) => request.method === "DELETE"), "temporary tokens deleted (none exists when the create failed)").toHaveLength(deletes);
    // Run 1's own summary is the final summary, and its lines are printed once.
    expect(matches(result.stdout, /^\d+ of \d+ checks failed\.$/)).toHaveLength(1);
    expect(result.stdout).toMatch(new RegExp(`^${failed} of \\d+ checks failed\\.$`, "m"));
    expect(matches(result.stdout, /^FAIL {2}/)).toHaveLength(failed);
    expect(count(result.stdout, "==> Verify\n")).toBe(1);
    expect(result.stderr).toContain(`deploy: deployed, but ${failed} verify check(s) failed; see above. Re-run npm run verify after fixing.`);
    expect(result.stdout).not.toContain("==> Deployed. Open");
    // The admin token is shown once (the generation block) and never in the error output.
    const token = storedAdminToken();
    expect(count(result.stdout, token)).toBe(1);
    expect(result.stderr).not.toContain(token);
  }

  describe("A1: run 1 fails only a check that new secrets cannot cause", () => {
    it("the setup page has no CSP, secrets put this run: not retried, one token POST, run 1's summary is final", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...NO_CSP });

      expectNoRetry(result, 1);
      expect(result.stdout).toMatch(CSP_FAIL_LINE);
      expect(result.stdout).toMatch(/^1 of \d+ checks failed\.$/m);
      // Every other check passed and the whole run is printed once: total lines = the summary's total.
      const total = Number(result.stdout.match(/^1 of (\d+) checks failed\.$/m)![1]);
      expect(total).toBeGreaterThanOrEqual(20);
      expect(matches(result.stdout, /^(PASS|FAIL) {2}/)).toHaveLength(total);
    });

    it("the real wait is not paid: with an 8 s retry wait the deploy still finishes in under 6 s", () => {
      const started = Date.now();

      const result = run({ ...INTERACTIVE, SPLITMIND_VERIFY_RETRY_MS: "8000", ...NO_CSP });

      const elapsed = Date.now() - started;
      expectNoRetry(result, 1);
      // A retry would add the 8000 ms wait to a deploy that takes about 2.5 s with the fake wrangler.
      expect(elapsed, `deploy took ${elapsed} ms`).toBeLessThan(6000);
    });
  });

  describe("A2: run 1 fails an auth-class check and a non-auth check", () => {
    it("a 401 on GET /v1/providers plus a missing CSP: not retried, one token POST, both FAIL lines, '2 of N checks failed.'", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1), ...NO_CSP });

      expectNoRetry(result, 2);
      expect(result.stdout).toMatch(CSP_FAIL_LINE);
      expect(result.stdout).toMatch(/^FAIL {2}only .* are offered {2}\(401 unauthorized\)$/m);
      expect(result.stdout).toMatch(/^2 of \d+ checks failed\.$/m);
      // Run 1's one providers request is the only one: no second run asked again.
      expect(requests().filter((request) => request.method === "GET" && request.path === "/v1/providers")).toHaveLength(1);
    });

    it("the admin create answering 401 plus a missing CSP: not retried either", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_FLAKY_AUTH: "POST /api/runtime-tokens:1", ...NO_CSP });

      expectNoRetry(result, 2, 0);
      expect(result.stdout).toMatch(CSP_FAIL_LINE);
      expect(result.stdout).toMatch(/^FAIL {2}create a temporary runtime token \(admin token accepted\) {2}\(401 unauthorized; is this the admin token, not the encryption key\?\)$/m);
    });
  });

  describe("A3 (control): run 1 fails only auth-class checks, so it still retries", () => {
    it("a 401 on GET /v1/providers once: one retry, second run passes, exit 0", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1) });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(matches(result.stdout, RETRY_LINE)).toHaveLength(1);
      expect(result.stdout).toMatch(FIRST_RUN_SUMMARY);
      expect(result.stdout).toContain("==> Verify (second run)");
      expect(result.stdout).toMatch(/^All \d+ checks passed\.$/m);
      expect(tokenPosts()).toBe(2);
    });

    it("the admin create answering 401 once: one retry, second run passes, exit 0", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_FLAKY_AUTH: "POST /api/runtime-tokens:1" });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(matches(result.stdout, RETRY_LINE)).toHaveLength(1);
      expect(result.stdout).toMatch(/^FAIL {2}create a temporary runtime token/m);
      expect(result.stdout).toMatch(/^All \d+ checks passed\.$/m);
      expect(tokenPosts()).toBe(2);
    });

    it("several auth-class failures at once (the admin's connection list refused once): every one is auth-class, one retry, exit 0", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_FLAKY_AUTH: "GET /api/connections:1" });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      const failedFirst = Number(result.stdout.match(RETRY_LINE)?.[1]);
      expect(failedFirst, "run 1 failed the connection checks of more than one service").toBeGreaterThanOrEqual(2);
      expect(matches(result.stdout, RETRY_LINE)).toHaveLength(1);
      expect(tokenPosts()).toBe(2);
    });

    it("auth-class failures that persist: retried once only, run 2's failures are final, exit 1", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(99) });

      expect(result.status).toBe(1);
      expect(matches(result.stdout, RETRY_LINE)).toHaveLength(1);
      expect(tokenPosts()).toBe(2);
      expect(result.stderr).toMatch(/deploy: deployed, but 1 verify check\(s\) failed; see above\./);
    });
  });

  // #1493 B2: the blocked-actions check is an authFailure only when every non-blocked answer was 401. FAKE_FLAKY_AUTH makes
  // the first blocked action answer 401 once; FAKE_ANSWERS makes the second answer 500 on every run, so run 1 holds a 401
  // AND a real failure in one check.
  describe("#1493 A2: a blocked-actions check that fails on a mix of answers is not retried", () => {
    const FIRST = "POST /v1/actions/gmail.update_vacation_settings";
    const SECOND = "POST /v1/actions/gmail.update_imap_settings";
    const BLOCKED_FAIL = /^FAIL {2}the 5 blocked action\(s\) are refused by policy {2}\(/m;

    it("one 401 and one 500 among the blocked actions: not retried, one token POST, run 1's summary is final", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_FLAKY_AUTH: `${FIRST}:1`, FAKE_ANSWERS: `${SECOND}=500` });

      expectNoRetry(result, 1);
      expect(result.stdout).toMatch(BLOCKED_FAIL);
      expect(tokenPosts()).toBe(1);
    });

    it("control: one 401 once, every other blocked action action_blocked: retried once, second run passes, exit 0", () => {
      const result = run({ ...INTERACTIVE, ...FAST, FAKE_FLAKY_AUTH: `${FIRST}:1` });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toMatch(BLOCKED_FAIL);
      expect(matches(result.stdout, RETRY_LINE)).toHaveLength(1);
      expect(result.stdout).toMatch(/^All \d+ checks passed\.$/m);
      expect(tokenPosts()).toBe(2);
    });
  });

  describe("limits unchanged", () => {
    it("nothing put this run and a non-auth failure: still one run (control)", () => {
      setAccount({
        ...readAccount(),
        secrets: ["OOMOL_CONNECT_ADMIN_TOKEN", "OOMOL_CONNECT_ENCRYPTION_KEY"],
        secretValues: { OOMOL_CONNECT_ADMIN_TOKEN: adminToken, OOMOL_CONNECT_ENCRYPTION_KEY: encryptionKey },
      });

      const result = run({ SPLITMIND_ADMIN_TOKEN: adminToken, ...FAST, ...NO_CSP });

      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("retrying once");
      expect(tokenPosts()).toBe(1);
      expect(result.stdout + result.stderr).not.toContain(adminToken);
    });

    it("an auth-class failure plus a failed temporary-token delete: still not retried (control)", () => {
      const result = run({ ...INTERACTIVE, ...FAST, ...flaky(1), FAKE_DELETE_FAILS: "1" });

      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("retrying once");
      expect(tokenPosts()).toBe(1);
    });
  });
});

// #1506 T2: one predicate for "plain http to this machine": http, and hostname exactly 127.0.0.1 or [::1].
describe("isLoopbackHttp (#1506 T2)", () => {
  const isLoopbackHttp = (url: URL): boolean => {
    const value = (deployModule as Record<string, unknown>).isLoopbackHttp;
    if (typeof value !== "function") throw new Error("#1506: scripts/deploy.ts does not export a function named isLoopbackHttp");
    return (value as (url: URL) => boolean)(url);
  };

  const CASES: [string, boolean][] = [
    ["http://127.0.0.1", true],
    ["http://127.0.0.1:8787", true],
    ["http://[::1]", true],
    ["http://[::1]:8787", true],
    ["https://127.0.0.1", false],
    ["https://[::1]:8787", false],
    ["http://localhost", false],
    ["http://localhost:8787", false],
    ["http://127.0.0.1.example", false],
    ["http://127.0.0.2", false],
    ["http://0.0.0.0", false],
    ["https://splitmind.example", false],
  ];

  for (const [origin, expected] of CASES) {
    it(`isLoopbackHttp(new URL(${JSON.stringify(origin)})) is ${expected} (#1506)`, () => {
      expect(isLoopbackHttp(new URL(origin))).toBe(expected);
    });
  }

  it("agrees with originProblem: an http origin passes originProblem(loopbackHttp: true) exactly when it is loopback http (#1506)", () => {
    for (const [origin, expected] of CASES.filter(([origin]) => origin.startsWith("http:"))) {
      expect(originProblem(origin, { loopbackHttp: true }) === undefined, origin).toBe(expected);
      expect(isLoopbackHttp(new URL(origin)), origin).toBe(expected);
    }
  });
});

// #226 items 1, 2 and 7: redact() and a prefix of the secret that sits at the end of the output behind a cut-off escape.
// Called directly, with literal secrets and literal expected text. Every secret here is a generated test value.
describe("redact: a prefix at the end behind a cut-off or lookalike escape (#226)", () => {
  // 44 distinct characters, none of them ESC, "[" or a digit. "z" is not among them.
  const S = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqr";
  // A secret that starts like the parameters of an escape sequence: "1234a".
  const N = "1234abcdefghijklmnopqrstuvwxyzQRSTUVWXYZ";
  // Q holds a double quote and a backslash, so its JSON-escaped form differs.
  const Q = 'ab"cd\\efghijklmnopqrstuvwxyz0123456789ABCDEFGH';
  const ESC = "\u001b";
  const R = "[redacted]";

  describe("decision 3: pinned shapes", () => {
    it("a prefix of 4 to 7 characters followed by '[0m' with no ESC is literal text, not at the end: unchanged", () => {
      for (const length of [4, 5, 6, 7]) {
        const text = `near ${S.slice(0, length)}[0m`;
        expect(redact(text, S), `${length} characters`).toBe(text);
      }
    });

    it("a prefix followed by a cut-off ESC [ 0 is redacted, the cut-off escape stays", () => {
      expect(redact(`near ${S.slice(0, 4)}${ESC}[0`, S)).toBe(`near ${R}${ESC}[0`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}[0`, S)).toBe(`near ${R}${ESC}[0`);
      expect(redact(`near ${S.slice(0, 7)}${ESC}[0`, S)).toBe(`near ${R}${ESC}[0`);
    });

    it("a prefix followed by a lone ESC is redacted", () => {
      expect(redact(`near ${S.slice(0, 4)}${ESC}`, S)).toBe(`near ${R}${ESC}`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}`, S)).toBe(`near ${R}${ESC}`);
      expect(redact(`near ${S.slice(0, 7)}${ESC}`, S)).toBe(`near ${R}${ESC}`);
    });

    it("a prefix followed by ESC [ is redacted", () => {
      expect(redact(`near ${S.slice(0, 4)}${ESC}[`, S)).toBe(`near ${R}${ESC}[`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}[`, S)).toBe(`near ${R}${ESC}[`);
      expect(redact(`near ${S.slice(0, 7)}${ESC}[`, S)).toBe(`near ${R}${ESC}[`);
    });

    it("a cut-off escape with parameters (digits, ';', '?') is removed the same way", () => {
      expect(redact(`near ${S.slice(0, 6)}${ESC}[1;3`, S)).toBe(`near ${R}${ESC}[1;3`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}[?25`, S)).toBe(`near ${R}${ESC}[?25`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}[12;`, S)).toBe(`near ${R}${ESC}[12;`);
    });

    it("a complete escape between the prefix and the cut-off one does not hide the prefix", () => {
      expect(redact(`near ${S.slice(0, 6)}${ESC}[0m${ESC}[1`, S)).toBe(`near ${R}${ESC}[0m${ESC}[1`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}[0m${ESC}`, S)).toBe(`near ${R}${ESC}[0m${ESC}`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}[1m${ESC}[0m${ESC}[`, S)).toBe(`near ${R}${ESC}[1m${ESC}[0m${ESC}[`);
    });

    it("whitespace around the cut-off escape and a line break after it are skipped", () => {
      expect(redact(`near ${S.slice(0, 6)}${ESC}[0\n`, S)).toBe(`near ${R}${ESC}[0\n`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}\r\n`, S)).toBe(`near ${R}${ESC}\r\n`);
      expect(redact(`near ${S.slice(0, 6)} ${ESC}[0 \n`, S)).toBe(`near ${R} ${ESC}[0 \n`);
      expect(redact(`near ${S.slice(0, 6)}${ESC}[0m \n${ESC}`, S)).toBe(`near ${R}${ESC}[0m \n${ESC}`);
    });

    it("the cut-off escape holds for the JSON-escaped form of the secret too", () => {
      const escaped = JSON.stringify(Q).slice(1, -1);
      expect(escaped).not.toBe(Q);
      expect(redact(`x ${escaped.slice(0, 6)}${ESC}[0`, Q)).toBe(`x ${R}${ESC}[0`);
      expect(redact(`x ${escaped.slice(0, 6)}${ESC}`, Q)).toBe(`x ${R}${ESC}`);
    });

    it("the whole of the secret before a cut-off escape is redacted too (a full copy is not a prefix)", () => {
      expect(redact(`near ${S}${ESC}[0`, S)).toBe(`near ${R}${ESC}[0`);
    });
  });

  describe("item 7: the secret starts like an escape's parameters", () => {
    it("output ending ESC [ 1234a, secret starting 1234a: the 1234a is redacted, the ESC [ stays", () => {
      expect(redact(`x ${ESC}[1234a`, N)).toBe(`x ${ESC}[${R}`);
    });

    it("with a line break inside the digits, and nothing before the escape", () => {
      expect(redact(`${ESC}[1234a`, N)).toBe(`${ESC}[${R}`);
      expect(redact(`x ${ESC}[12\n34a`, N)).toBe(`x ${ESC}[${R}`);
    });

    it("every match is redacted: a copy mid-output and the trailing 1234a, in one pass", () => {
      expect(redact(`mid ${N.slice(10, 20)} end ${ESC}[1234a`, N)).toBe(`mid ${R} end ${ESC}[${R}`);
    });

    it("control: the same ending, a secret that does not start with 1234a: a genuine colour code, unchanged", () => {
      expect(redact(`x ${ESC}[1234a`, S)).toBe(`x ${ESC}[1234a`);
    });

    it("control: 1234 without the final letter is not the start of the secret, 3 characters are too few", () => {
      expect(redact(`x ${ESC}[123`, N)).toBe(`x ${ESC}[123`);
    });
  });

  describe("controls: nothing else is redacted", () => {
    it("unrelated trailing escapes leave the text unchanged", () => {
      for (const text of [
        `output done${ESC}[0m\n${ESC}[1`,
        `output done${ESC}`,
        `output done${ESC}[`,
        `near zzzzzz${ESC}[0`,
        `near zzzzzz${ESC}`,
        `near zzzzzz${ESC}[`,
        `near zzzzzz${ESC}[0m`,
      ]) {
        expect(redact(text, S), JSON.stringify(text)).toBe(text);
      }
    });

    it("a 3-character prefix is not redacted, whatever follows", () => {
      for (const tail of [`${ESC}[0`, ESC, `${ESC}[`, `${ESC}[1;3`]) {
        const text = `near ${S.slice(0, 3)}${tail}`;
        expect(redact(text, S), JSON.stringify(tail)).toBe(text);
      }
    });

    it("a prefix that is followed by more text after the cut-off escape is not at the end: unchanged", () => {
      for (const text of [`near ${S.slice(0, 6)}${ESC}[0 and more words`, `near ${S.slice(0, 6)}${ESC} and more words`]) {
        expect(redact(text, S), JSON.stringify(text)).toBe(text);
      }
    });

    it("a prefix followed by '[0' with no ESC is literal text: unchanged", () => {
      const text = `near ${S.slice(0, 6)}[0`;
      expect(redact(text, S)).toBe(text);
    });

    it("the existing shapes still hold: a prefix before a complete reset, and a prefix at the very end", () => {
      expect(redact(`failed near ${S.slice(0, 6)}${ESC}[0m\n`, S)).toBe(`failed near ${R}${ESC}[0m\n`);
      expect(redact(`near ${S.slice(0, 6)}`, S)).toBe(`near ${R}`);
    });
  });

  describe("linear time", () => {
    const timed = <T>(work: () => T): { value: T; ms: number } => {
      const started = performance.now();
      const value = work();
      return { value, ms: performance.now() - started };
    };

    it("200000 characters of filler, then a prefix and a cut-off ESC [, in under a second", () => {
      const filler = "x".repeat(200_000);
      const { value, ms } = timed(() => redact(`${filler}${S.slice(0, 6)}${ESC}[`, S));

      expect(value).toBe(`${filler}${R}${ESC}[`);
      expect(ms).toBeLessThan(1000);
    });

    it("a prefix, then 30000 repetitions of ESC [ with nothing after them, is unchanged and found in under a second", () => {
      const text = `near ${S.slice(0, 6)}${`${ESC}[`.repeat(30_000)}`;
      const { value, ms } = timed(() => redact(text, S));

      expect(value).toBe(text);
      expect(ms).toBeLessThan(1000);
    });

    it("100000 repetitions of ESC, then 'x', is unchanged in under a second", () => {
      const text = `${ESC}`.repeat(100_000) + "x";
      const { value, ms } = timed(() => redact(text, S));

      expect(value).toBe(text);
      expect(ms).toBeLessThan(1000);
    });
  });
});

// #223 item 1: how an origin-like value is named in a message. Reached through `import * as`, so only these tests fail
// until the function exists. Expected text is written out by hand.
describe("shownOrigin: naming an origin in a message (#223 origin)", () => {
  const shownOrigin = (value: string): string => {
    const fn = (deployModule as Record<string, unknown>).shownOrigin;
    if (typeof fn !== "function") throw new Error("#1535: scripts/deploy.ts does not export a function named shownOrigin");
    return (fn as (value: string) => string)(value);
  };

  describe("A3: a value that needs no change prints exactly as it is", () => {
    for (const value of [
      "https://b.example",
      "https://b.example:8443",
      "https://splitmind.fake-subdomain.workers.dev",
      "http://127.0.0.1:8787",
      "http://[::1]:8787",
      "http://localhost",
      "https://b.example/path?x=1#frag",
      "https://b.example/~tilde",
      "file:///etc/passwd",
      "data:,x",
      "",
    ]) {
      it(`${JSON.stringify(value)} is unchanged`, () => {
        expect(shownOrigin(value)).toBe(value);
      });
    }
  });

  describe("A3: userinfo is masked up to the last @ of the authority", () => {
    const CASES: [string, string][] = [
      ["https://a@b.example", "https://***@b.example"],
      ["https://user:pw@b.example", "https://***@b.example"],
      ["https://user:pw@b.example:8443", "https://***@b.example:8443"],
      ["http://user:pw@127.0.0.1:8787", "http://***@127.0.0.1:8787"],
      ["https://a@b@c.example", "https://***@c.example"],
      ["https://a:p@ss@b.example", "https://***@b.example"],
      ["https://a@b@c@d.example/x", "https://***@d.example/x"],
      ["https://@b.example", "https://***@b.example"],
      ["https://u@", "https://***@"],
      ["https://user:pw@b.example/path?q=1#f", "https://***@b.example/path?q=1#f"],
      ["https://user:pw@b.example?q=1", "https://***@b.example?q=1"],
      ["https://user:pw@b.example#f", "https://***@b.example#f"],
      ["HTTPS://user:pw@b.example", "HTTPS://***@b.example"],
    ];
    for (const [value, expected] of CASES) {
      it(`${value} is shown as ${expected}`, () => {
        expect(shownOrigin(value)).toBe(expected);
      });
    }

    it("an @ after the authority ends (in the path, query or fragment) is not userinfo: unchanged", () => {
      for (const value of ["https://b.example/x@y", "https://b.example?x=a@b", "https://b.example#@", "https://b.example/a@b/c@d"]) {
        expect(shownOrigin(value), value).toBe(value);
      }
    });

    it("the user and the password never appear in what is shown", () => {
      const shown = shownOrigin("https://hunter:pw-4e7b2d@b.example");

      expect(shown).not.toContain("hunter");
      expect(shown).not.toContain("pw-4e7b2d");
    });

    it("masking comes first: a space or control character that sat inside the userinfo goes with it", () => {
      expect(shownOrigin("https://a:p w@b.example")).toBe("https://***@b.example");
      expect(shownOrigin("https://a:p\u001bw@b.example")).toBe("https://***@b.example");
    });
  });

  describe("A3: no :// means no masking", () => {
    for (const value of ["x@y", "a@b.example", "user:pw@b.example", "mailto:a@b.example", "@", "b.example"]) {
      it(`${JSON.stringify(value)} is unchanged`, () => {
        expect(shownOrigin(value)).toBe(value);
      });
    }
  });

  describe("A3: a control character, a space or a non-ASCII character makes it a JSON string", () => {
    const CASES: [string, string][] = [
      ["https://b.example\n", '"https://b.example\\n"'],
      ["https://b.example\r\n", '"https://b.example\\r\\n"'],
      ["https://b.example\t", '"https://b.example\\t"'],
      ["https://b.example\u0001", '"https://b.example\\u0001"'],
      ["https://b.example\u001b[31m", '"https://b.example\\u001b[31m"'],
      ["https://b.\texample", '"https://b.\\texample"'],
      ["https://b.example x", '"https://b.example x"'],
      [" https://b.example", '" https://b.example"'],
      ["https://b.example ", '"https://b.example "'],
      ["not a url", '"not a url"'],
      ["a b", '"a b"'],
      ["\n", '"\\n"'],
      // Everything outside 0x20-0x7e is written as \uXXXX (lower-case hex), also what JSON.stringify leaves as it is.
      ["https://bücher.example", '"https://b\\u00fccher.example"'],
      ["https://b.example\u00a0", '"https://b.example\\u00a0"'],
      ["https://b.example\u2028", '"https://b.example\\u2028"'],
    ];
    for (const [value, expected] of CASES) {
      it(`${JSON.stringify(value)} is shown as ${expected.replace(/[^\x20-\x7e]/g, "?")}`, () => {
        expect(shownOrigin(value)).toBe(expected);
      });
    }

    it("DEL (0x7f) is a control character too: the result is quoted", () => {
      expect(shownOrigin("https://b.example\u007f")).toBe('"https://b.example\\u007f"');
    });

    it("the tilde (0x7e) is the last plain character and the space (0x20) the first non-plain one", () => {
      expect(shownOrigin("https://b.example/~")).toBe("https://b.example/~");
      expect(shownOrigin("https://b.example/ ")).toBe('"https://b.example/ "');
      expect(shownOrigin("https://b.example/!")).toBe("https://b.example/!");
    });

    it("userinfo and a control character together: masked first, then quoted, and no raw ESC is left", () => {
      const shown = shownOrigin("https://u:pw-4e7b2d@x.example\u001b[31m");

      expect(shown).toBe('"https://***@x.example\\u001b[31m"');
      expect(shown).not.toContain("\u001b");
      expect(shown).not.toContain("pw-4e7b2d");
    });
  });
});

// Addendum 2, decision 8 (A9): quoted output escapes every non-printable character, so no raw byte of it reaches a terminal.
describe("shownOrigin and the unsafe-value message escape every non-printable character (#223 origin, A9)", () => {
  const shownOrigin = (value: string): string => {
    const fn = (deployModule as Record<string, unknown>).shownOrigin;
    if (typeof fn !== "function") throw new Error("#1535: scripts/deploy.ts does not export a function named shownOrigin");
    return (fn as (value: string) => string)(value);
  };
  const PRINTABLE = /^[\x20-\x7e]*$/;

  const CASES: [string, string, string][] = [
    ["C1 CSI (U+009B)", "https://h.example\u009b31m", '"https://h.example\\u009b31m"'],
    ["bidi override (U+202E)", "https://h.example\u202e", '"https://h.example\\u202e"'],
    ["DEL (U+007F)", "https://h.example\u007f", '"https://h.example\\u007f"'],
    ["C1 next line (U+0085)", "https://h.example\u0085x", '"https://h.example\\u0085x"'],
    ["paragraph separator (U+2029)", "https://h.example\u2029", '"https://h.example\\u2029"'],
    ["line separator (U+2028)", "https://h.example\u2028", '"https://h.example\\u2028"'],
    ["zero-width space (U+200B)", "https://h.example\u200b", '"https://h.example\\u200b"'],
    ["a non-ASCII letter", "https://h\u00e9.example", '"https://h\\u00e9.example"'],
    ["an astral character as two code units", "https://h.example\ud83d\ude00", '"https://h.example\\ud83d\\ude00"'],
    ["JSON's short forms stay", "https://h.example\t\n", '"https://h.example\\t\\n"'],
    ["a backslash and a quote keep JSON's escapes", 'https://h.example\\"\u009b', '"https://h.example\\\\\\"\\u009b"'],
  ];
  for (const [label, value, expected] of CASES) {
    it(`${label}: every character of the result is 0x20-0x7e, and the escape is spelled out`, () => {
      const shown = shownOrigin(value);

      expect(shown).toBe(expected);
      expect(shown).toMatch(PRINTABLE);
    });
  }

  it("userinfo and a C1 byte: masked, escaped, all printable", () => {
    const shown = shownOrigin("https://u:pw-x@x.example\u009b31m");

    expect(shown).toBe('"https://***@x.example\\u009b31m"');
    expect(shown).toMatch(PRINTABLE);
  });

  it("a plain origin is still returned as it is, unquoted (control)", () => {
    expect(shownOrigin("https://h.example:8443")).toBe("https://h.example:8443");
    expect(shownOrigin("https://h.example/~!")).toBe("https://h.example/~!");
  });

  describe("quoted (tested when deploy.ts exports it)", () => {
    const quoted = (deployModule as Record<string, unknown>).quoted as ((value: string) => string) | undefined;
    const have = typeof quoted === "function";

    it.skipIf(!have)("escapes DEL, C1 controls, bidi overrides, separators and non-ASCII as lower-case \\uXXXX, per code unit", () => {
      expect(quoted!("a\u007fb")).toBe('"a\\u007fb"');
      expect(quoted!("\u009b\u0085")).toBe('"\\u009b\\u0085"');
      expect(quoted!("\u202e")).toBe('"\\u202e"');
      expect(quoted!("\u2028\u2029")).toBe('"\\u2028\\u2029"');
      expect(quoted!("\u00e9\u00ff")).toBe('"\\u00e9\\u00ff"');
      expect(quoted!("\ud83d\ude00")).toBe('"\\ud83d\\ude00"');
    });

    it.skipIf(!have)("keeps JSON's own forms and leaves printable ASCII alone", () => {
      expect(quoted!("a\tb\nc\r")).toBe('"a\\tb\\nc\\r"');
      expect(quoted!('q"b\\')).toBe('"q\\"b\\\\"');
      expect(quoted!("\u0001\u001b")).toBe('"\\u0001\\u001b"');
      expect(quoted!("plain ~!")).toBe('"plain ~!"');
      expect(quoted!("")).toBe('""');
    });
  });
});

// #223 item 1 (addendum): the masking step on its own. Reached through `import * as`.
describe("maskUserinfo: the *** masking without the quoting (#223 origin)", () => {
  const maskUserinfo = (value: string): string => {
    const fn = (deployModule as Record<string, unknown>).maskUserinfo;
    if (typeof fn !== "function") throw new Error("#1535: scripts/deploy.ts does not export a function named maskUserinfo");
    return (fn as (value: string) => string)(value);
  };

  const MASKED: [string, string][] = [
    ["https://a@b.example", "https://***@b.example"],
    ["https://u:pw-x@x.example", "https://***@x.example"],
    ["https://a@b@c.example", "https://***@c.example"],
    ["https://a:p@ss@b.example/x@y", "https://***@b.example/x@y"],
    ["https://user:pw@b.example/path?q=1#f", "https://***@b.example/path?q=1#f"],
  ];
  for (const [value, expected] of MASKED) {
    it(`${value} is masked to ${expected}`, () => {
      expect(maskUserinfo(value)).toBe(expected);
    });
  }

  it("a value with no :// is unchanged", () => {
    for (const value of ["x@y", "a@b.example", "b.example", ""]) expect(maskUserinfo(value), value).toBe(value);
  });

  it("a value with no userinfo is unchanged", () => {
    for (const value of ["https://b.example", "https://b.example/x@y", "http://127.0.0.1:8787"]) expect(maskUserinfo(value), value).toBe(value);
  });

  it("it never quotes: a space or control character outside the userinfo is returned as it is", () => {
    expect(maskUserinfo("https://b.example x")).toBe("https://b.example x");
    expect(maskUserinfo("https://u:pw@x.example\u001b[31m")).toBe("https://***@x.example\u001b[31m");
  });
});
