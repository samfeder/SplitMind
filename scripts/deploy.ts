// Deploys SplitMind's OpenConnector Worker to the Cloudflare account wrangler is logged in to. Safe to re-run: it
// finds the D1 database and KV namespaces it created before, and only sets secrets that are not set yet.
//
// Usage: node scripts/deploy.ts [--name <worker-name>] [--origin <url>] [--render-only] [--dry-run] [--allow-dirty]
//
//   --name         Worker name (default: splitmind). Resource names derive from it.
//   --origin       Public origin, e.g. a custom domain. Default: the workers.dev URL wrangler prints.
//   --render-only  Write vendor/open-connector/wrangler.local.jsonc from the saved state and stop.
//   --dry-run      Build and bundle with placeholder resource ids; needs no Cloudflare login and changes nothing.
//   --allow-dirty  Deploy even though the SplitMind tree has uncommitted changes (version.json then says dirty).
//
// Steps: bootstrap the checkout if vendor/open-connector has no node_modules (scripts/bootstrap.sh) -> check the
// wrangler login, opening a browser to log in when run in a terminal and not yet logged in -> create or find D1 + two
// KV namespaces -> render wrangler.local.jsonc -> apply D1 migrations -> apply any new patches -> build with the
// trimmed catalog -> deploy -> set missing secrets -> GET /health -> run the `npm run verify` checks when this run
// holds the admin token (generated now, or SPLITMIND_ADMIN_TOKEN).
// Missing secrets come first from SPLITMIND_ADMIN_TOKEN / SPLITMIND_ENCRYPTION_KEY. Any still missing are generated
// when stdin and stdout are both terminals: the encryption key is never shown, the admin token is shown once.
// Account-specific state (resource ids, origin) is saved to splitmind.local.json, which git ignores. Secret values
// are piped to wrangler's stdin with its logs sanitized, and this script never stores them. The admin token is also
// sent, as a Bearer header, to the deployment's own https origin by the verify step.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

// Only node builtins at the top level: `npm run deploy` runs on a fresh clone with no root node_modules.
const root = resolve(import.meta.dirname, "..");
const engine = join(root, "vendor/open-connector");
const statePath = join(root, "splitmind.local.json");
const renderedPath = join(engine, "wrangler.local.jsonc");
const requiredSecrets = ["OOMOL_CONNECT_ADMIN_TOKEN", "OOMOL_CONNECT_ENCRYPTION_KEY"];

// Where a non-interactive run (CI, a cloud session) may take each secret from. Values are piped to wrangler and
// never printed.
const secretSources: Record<string, string> = {
  OOMOL_CONNECT_ADMIN_TOKEN: "SPLITMIND_ADMIN_TOKEN",
  OOMOL_CONNECT_ENCRYPTION_KEY: "SPLITMIND_ENCRYPTION_KEY",
};

/**
 * Why this string is not an origin the admin token may be sent to, or undefined when it is one. The string must equal
 * what `new URL` reports as its origin, so what is checked is exactly what fetch requests. https always passes; plain
 * http passes only with loopbackHttp, and only for 127.0.0.1 or [::1] (localhost goes through the OS resolver).
 */
export function originProblem(origin: string, options: { loopbackHttp: boolean }): string | undefined {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "not a URL origin";
  }
  const isWeb = url.protocol === "https:" || url.protocol === "http:";
  if (url.origin !== origin) {
    // Non-http(s) schemes never get a hint (blob:https://x is deliberately "not a URL origin").
    if (!isWeb) return "not a URL origin";
    // Never point at an origin this same call would refuse: report why that one is refused instead.
    return originProblem(url.origin, options) ?? `not in canonical form; use ${url.origin}`;
  }
  if (url.protocol === "https:") return undefined;
  if (url.protocol !== "http:") return "use https";
  if (!options.loopbackHttp) return "use https";
  return isLoopbackHttp(url) ? undefined : "use https (plain http only for 127.0.0.1 or [::1])";
}

/** True for plain http to a loopback IP (127.0.0.1 or [::1]); localhost goes through the OS resolver, so it is not. */
export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
}

/** An admin token is sent in an Authorization header, so it must be printable ASCII (no spaces or controls). */
export function tokenCharsProblem(value: string): string | undefined {
  return /^[\x21-\x7e]+$/.test(value) ? undefined : "must be printable ASCII with no spaces or control characters";
}

// Returns why a secret value is unusable, without repeating the value.
export function secretProblem(name: string, value: string): string | undefined {
  if (name === "OOMOL_CONNECT_ADMIN_TOKEN") {
    const problem = tokenCharsProblem(value);
    if (problem) return problem;
  }
  if (name === "OOMOL_CONNECT_ENCRYPTION_KEY") {
    const bytes = Buffer.from(value, "base64");
    if (bytes.length !== 32 || bytes.toString("base64") !== value) {
      return "must be exactly 32 bytes in base64 (the output of `openssl rand -base64 32`)";
    }
  } else if (value.length < 32) {
    return "must be at least 32 characters (use `openssl rand -base64 32`)";
  }
  return undefined;
}

export interface DeployState {
  workerName: string;
  d1: { name: string; id: string };
  kv: { transit: { title: string; id: string }; oauth: { title: string; id: string } };
  origin?: string;
  /** The targets wrangler reported for the last deploy, in its order. `npm run verify` checks the origin against them. */
  lastTargets?: string[];
}

export interface RenderValues {
  workerName: string;
  d1Name: string;
  d1Id: string;
  transitKvId: string;
  oauthKvId: string;
  origin: string;
}

/**
 * Hides userinfo in a value that holds "://": the authority's text up to and including its last "@" becomes "***@".
 * A value without "://" is returned unchanged.
 */
export function maskUserinfo(value: string): string {
  const scheme = value.indexOf("://");
  if (scheme < 0) return value;
  const authorityStart = scheme + 3;
  let authorityEnd = authorityStart;
  while (authorityEnd < value.length && !"/?#".includes(value[authorityEnd]!)) authorityEnd++;
  const at = value.lastIndexOf("@", authorityEnd - 1);
  if (at < authorityStart) return value;
  return `${value.slice(0, authorityStart)}***@${value.slice(at + 1)}`;
}

/** JSON-quotes a value, then writes each UTF-16 code unit outside 0x20-0x7e as \u plus 4 lower-case hex digits. */
export function quoted(value: string): string {
  // oxlint-disable-next-line no-control-regex -- matching every non-printable code unit is the point
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** An origin-like value for a message: userinfo masked, quoted when it holds control, non-ASCII or space characters. */
export function shownOrigin(value: string): string {
  const masked = maskUserinfo(value);
  // oxlint-disable-next-line no-control-regex -- detecting control and non-printable characters is the point
  return /[\x00-\x1f\x7f-\uffff\s]/.test(masked) ? quoted(masked) : masked;
}

/** Fills the template's <placeholders>. Throws if any placeholder is left, so a half-rendered config never deploys. */
export function renderTemplate(template: string, values: RenderValues): string {
  const replacements: Record<string, string> = {
    "<worker-name>": values.workerName,
    "<d1-database-name>": values.d1Name,
    "<d1-database-id>": values.d1Id,
    "<transit-kv-namespace-id>": values.transitKvId,
    "<oauth-kv-namespace-id>": values.oauthKvId,
    "<public-origin>": values.origin,
  };
  let rendered = template;
  for (const [placeholder, value] of Object.entries(replacements)) {
    if (!/^[\w.:/-]*$/.test(value)) throw new Error(`unsafe value for ${placeholder}: ${quoted(maskUserinfo(value))}`);
    rendered = rendered.replaceAll(`"${placeholder}"`, JSON.stringify(value));
  }
  const left = stripComments(rendered).match(/"<[a-z0-9-]+>"/g);
  if (left) throw new Error(`template placeholders not filled: ${[...new Set(left)].join(", ")}`);
  return rendered;
}

/** The provider ids in the template's OOMOL_CONNECT_ALLOWED_ACTIONS ("notion.*,slack.*,gmail.*" -> gmail, notion, slack). */
export function allowlistedProviders(template: string): string[] {
  const match = stripComments(template).match(/"OOMOL_CONNECT_ALLOWED_ACTIONS"\s*:\s*"([^"]*)"/);
  if (!match) throw new Error("template has no OOMOL_CONNECT_ALLOWED_ACTIONS");
  const providers = match[1]!
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split(".")[0]!);
  return [...new Set(providers)].sort();
}

/** The exact action ids in the template's OOMOL_CONNECT_BLOCKED_ACTIONS; empty if it has none. */
export function blockedActions(template: string): string[] {
  const match = stripComments(template).match(/"OOMOL_CONNECT_BLOCKED_ACTIONS"\s*:\s*"([^"]*)"/);
  if (!match) return [];
  return [...new Set(match[1]!.split(",").map((entry) => entry.trim()).filter(Boolean))].sort();
}

export interface DeployRecord {
  targets: string[];
  rawBytes?: number;
  gzipBytes?: number;
}

/** The last "deploy" entry in wrangler's ND-JSON output file (WRANGLER_OUTPUT_FILE_PATH). */
export function parseDeployRecord(ndjson: string): DeployRecord | undefined {
  let record: DeployRecord | undefined;
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as {
      type?: string;
      targets?: string[];
      bundle_size?: { raw_bytes?: number; gzip_bytes?: number };
    };
    if (entry.type !== "deploy") continue;
    record = {
      targets: entry.targets ?? [],
      ...(entry.bundle_size?.raw_bytes === undefined ? {} : { rawBytes: entry.bundle_size.raw_bytes }),
      ...(entry.bundle_size?.gzip_bytes === undefined ? {} : { gzipBytes: entry.bundle_size.gzip_bytes }),
    };
  }
  return record;
}

/** The workers.dev URL among a deploy's targets. */
export function workersDevOrigin(record: DeployRecord): string | undefined {
  return record.targets.find((target) => {
    try {
      const url = new URL(target);
      return url.protocol === "https:" && url.origin === target && url.port === "" && /^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname);
    } catch {
      return false;
    }
  });
}

function stripComments(text: string): string {
  return text.replace(/^\s*\/\/.*$/gm, "");
}

// --- wrangler -------------------------------------------------------------------------------------------------------

function wranglerCommand(): string[] {
  // Tests point this at a stand-in; normal runs use the engine's pinned wrangler.
  const override = process.env.SPLITMIND_WRANGLER;
  return override ? [override] : [join(engine, "node_modules/.bin/wrangler")];
}

/**
 * The command that prepares a fresh checkout. Tests point SPLITMIND_BOOTSTRAP at a stand-in, honoured only with the
 * fake wrangler (SPLITMIND_WRANGLER), like SPLITMIND_TEST_INTERACTIVE.
 */
export function bootstrapCommand(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env.SPLITMIND_BOOTSTRAP;
  if (override && env.SPLITMIND_WRANGLER) return [override];
  return ["bash", join(root, "scripts/bootstrap.sh")];
}

/**
 * The environment for bootstrap: the node running deploy comes first on PATH (so bootstrap's node and npm are the
 * same ones), and the secrets and Cloudflare token deploy holds are not handed to a script that does not need them.
 */
function bootstrapEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env, PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter) };
  for (const name of [...Object.values(secretSources), "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL", "CF_API_TOKEN", "CF_API_KEY", "CF_EMAIL", "CLOUDFLARE_API_USER_SERVICE_KEY", "CLOUDFLARE_ACCESS_CLIENT_ID", "CLOUDFLARE_ACCESS_CLIENT_SECRET", "WRANGLER_CF_AUTHORIZATION_TOKEN", "WRANGLER_BASIN_SQL_AUTH_TOKEN"]) delete child[name];
  return child;
}

/** Runs scripts/bootstrap.sh (submodule, install, patches) when the engine has no node_modules yet. */
function bootstrapIfNeeded(): void {
  if (existsSync(join(engine, "node_modules"))) return;
  console.log("==> First run: preparing the checkout (scripts/bootstrap.sh)");
  const [command, ...args] = bootstrapCommand();
  const result = spawnSync(command!, args, { cwd: root, stdio: "inherit", env: bootstrapEnvironment() });
  if (result.error || result.status !== 0) {
    const exit = result.error ? `could not start: ${result.error.message}` : failure(result);
    throw new Error(`scripts/bootstrap.sh failed (${exit}); fix the error above and re-run npm run deploy`);
  }
}

/** Checks the login, and in a terminal opens a browser to log in when there is none. */
function ensureLoggedIn(): void {
  const whoami = () => {
    try {
      wrangler(["whoami", "--json"]);
      return true;
    } catch (error) {
      // Only a wrangler that ran and said no is a login problem. Anything else (not found, ENOBUFS, a timeout) is
      // rethrown so the message shows what happened.
      if (/failed \(exit \d+\)/.test((error as Error).message)) return false;
      throw error;
    }
  };
  if (whoami()) return;
  if (process.env.CLOUDFLARE_API_TOKEN) {
    throw new Error("Cloudflare rejected CLOUDFLARE_API_TOKEN (wrangler whoami failed); check the token and its permissions.");
  }
  console.log("    (wrangler whoami failed; if you are logged in, the cause is in wrangler's output above)");
  if (!isInteractive()) {
    throw new Error(
      "not logged in to Cloudflare. Run (cd vendor/open-connector && npx wrangler login) in a terminal, or set CLOUDFLARE_API_TOKEN, then re-run.",
    );
  }
  console.log("    Not logged in to Cloudflare: opening a browser to log in (wrangler login)");
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) {
    console.log(
      "    This looks like an SSH session: wrangler login's browser callback goes to localhost on this machine. If the\n" +
        "    browser cannot reach it, press Ctrl-C and either set CLOUDFLARE_API_TOKEN or reconnect with\n" +
        "    ssh -L 8976:localhost:8976 and re-run.",
    );
  }
  wrangler(["login"], { interactive: true });
  if (!whoami()) throw new Error("still not logged in to Cloudflare after wrangler login");
}

const MIN_SECRET_PREFIX = 4;
const MIN_SECRET_RUN = 8;
const MAX_FORWARDED_STDERR = 64 * 1024;

/** How a finished process failed: `signal SIGKILL` when a signal ended it, otherwise `exit N`. */
function failure(result: { status: number | null; signal?: NodeJS.Signals | null }): string {
  return result.status === null && result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
}

/** Longest stretch of `text` starting at `at` that is a substring of one of `forms`. */
function longestRunAt(text: string, at: number, forms: string[]): number {
  let best = 0;
  for (const form of forms) {
    for (let start = form.indexOf(text[at]!); start >= 0; start = form.indexOf(text[at]!, start + 1)) {
      let length = 1;
      while (at + length < text.length && start + length < form.length && text[at + length] === form[start + length]) length++;
      if (length > best) best = length;
    }
  }
  return best;
}

/** Index where trailing whitespace and ANSI CSI sequences (ESC [ params letter) begin; one linear scan from the end. */
function endOfContent(text: string): number {
  let end = text.length;
  for (;;) {
    if (end > 0 && /\s/.test(text[end - 1]!)) {
      end--;
      continue;
    }
    const letter = end > 0 ? text[end - 1]! : "";
    if (/[A-Za-z]/.test(letter)) {
      let start = end - 2;
      while (start >= 0 && /[0-9;?]/.test(text[start]!)) start--;
      if (start >= 1 && text[start] === "[" && text[start - 1] === "\x1b") {
        end = start - 1;
        continue;
      }
    }
    return end;
  }
}

/** Index where one trailing incomplete escape (a lone ESC, or ESC [ params with no final letter) begins, else `end`. */
function withoutIncompleteEscape(text: string, end: number): number {
  if (end > 0 && text[end - 1] === "\x1b") return end - 1;
  let start = end - 1;
  while (start >= 0 && /[0-9;?]/.test(text[start]!)) start--;
  if (start >= 1 && text[start] === "[" && text[start - 1] === "\x1b") return start - 1;
  return end;
}

/**
 * The ends of `flat` where a cut-off start of the secret may sit: the raw end, the end after trailing whitespace and
 * complete CSI sequences, and that end again after one trailing incomplete escape is removed. Each costs one scan.
 */
function candidateEnds(flat: string): number[] {
  const stripped = endOfContent(flat);
  const ends = [flat.length, stripped];
  const uncut = withoutIncompleteEscape(flat, stripped);
  if (uncut !== stripped) ends.push(endOfContent(flat.slice(0, uncut)));
  return ends;
}

/**
 * Replaces, with one [redacted] per maximal stretch: full copies of the secret (also JSON-escaped), any run of
 * MIN_SECRET_RUN or more characters that is part of it, a cut-off start of it at the very end of the output (even
 * followed by whitespace or ANSI CSI sequences, complete or cut off), and a copy split across lines. Matching runs
 * on the output with line breaks removed; an index map takes each match back to the original text, line breaks
 * inside it included.
 */
export function redact(output: string | null | undefined, secret: string | undefined): string {
  const text = output ?? "";
  if (!secret) return text;
  const escaped = JSON.stringify(secret).slice(1, -1);
  const forms = escaped === secret ? [secret] : [secret, escaped];

  const kept: string[] = [];
  const origin: number[] = []; // flat index -> index in text
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\r" || text[i] === "\n") continue;
    kept.push(text[i]!);
    origin.push(i);
  }
  const flat = kept.join("");

  const found: Array<[number, number]> = []; // [start, end) in flat
  for (const form of forms) {
    for (let at = flat.indexOf(form); at >= 0; at = flat.indexOf(form, at + form.length)) found.push([at, at + form.length]);
  }
  for (let at = 0; at < flat.length; ) {
    const length = longestRunAt(flat, at, forms);
    if (length >= MIN_SECRET_RUN) {
      found.push([at, at + length]);
      at += length;
    } else {
      at++;
    }
  }
  for (const end of candidateEnds(flat)) {
    const body = flat.slice(0, end);
    for (const form of forms) {
      for (let length = Math.min(form.length - 1, body.length); length >= MIN_SECRET_PREFIX; length--) {
        if (body.endsWith(form.slice(0, length))) {
          found.push([body.length - length, body.length]);
          break;
        }
      }
    }
  }
  if (found.length === 0) return text;

  const spans = found
    .map(([start, end]): [number, number] => [origin[start]!, origin[end - 1]! + 1])
    .sort((x, y) => x[0] - y[0]);
  const parts: string[] = [];
  let copied = 0;
  for (let i = 0; i < spans.length; ) {
    const start = spans[i]![0];
    let end = spans[i]![1];
    for (i++; i < spans.length && spans[i]![0] <= end; i++) end = Math.max(end, spans[i]![1]);
    parts.push(text.slice(copied, start), "[redacted]");
    copied = end;
  }
  parts.push(text.slice(copied));
  return parts.join("");
}

function wrangler(
  args: string[],
  options: { cwd?: string; interactive?: boolean; env?: NodeJS.ProcessEnv; input?: string } = {},
): string {
  const [command, ...prefix] = wranglerCommand();
  const result = spawnSync(command!, [...prefix, ...args], {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    input: options.input,
    stdio: options.interactive ? "inherit" : [options.input === undefined ? "inherit" : "pipe", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", ...options.env },
  });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "EACCES") {
    // Not a wrangler failure: it cannot be run, usually because the engine's node_modules is missing.
    throw new Error(`could not start wrangler (${command}: ${result.error!.message}); run scripts/bootstrap.sh first`);
  }
  if (result.error) {
    // wrangler started and then failed (EPIPE, ENOBUFS, ETIMEDOUT): not a bootstrap problem. The message names only
    // the code, never the input. The output may end mid-secret, so with input it is withheld, not redacted.
    if (!options.interactive) {
      if (options.input !== undefined) {
        process.stderr.write("    (wrangler's output was withheld because it may hold the secret)\n");
      } else {
        process.stderr.write((result.stderr ?? "").slice(-MAX_FORWARDED_STDERR));
      }
    }
    throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed (${code ?? "unknown error"})`);
  }
  if (result.status !== 0) {
    // A secret passed as `input` must never reach the terminal, even if wrangler were to echo it back.
    if (!options.interactive) process.stderr.write(redact(result.stderr, options.input));
    throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed (${failure(result)})`);
  }
  return result.stdout ?? "";
}

function parseJsonOutput<T>(output: string): T {
  // Wrangler can print warnings (e.g. about proxies) before the JSON.
  const start = output.search(/^\s*[[{]/m);
  return JSON.parse(start >= 0 ? output.slice(start) : output) as T;
}

function findOrCreateD1(name: string): string {
  const list = () => parseJsonOutput<{ name: string; uuid: string }[]>(wrangler(["d1", "list", "--json"]));
  let found = list().find((db) => db.name === name);
  if (found) {
    console.log(`    D1 ${name}: exists`);
  } else {
    wrangler(["d1", "create", name, "--update-config=false"]);
    found = list().find((db) => db.name === name);
    if (!found) throw new Error(`created D1 ${name} but cannot find it in wrangler d1 list`);
    console.log(`    D1 ${name}: created`);
  }
  return found.uuid;
}

function findOrCreateKv(title: string): string {
  const list = () => parseJsonOutput<{ title: string; id: string }[]>(wrangler(["kv", "namespace", "list"]));
  let found = list().find((ns) => ns.title === title);
  if (found) {
    console.log(`    KV ${title}: exists`);
  } else {
    wrangler(["kv", "namespace", "create", title, "--update-config=false"]);
    found = list().find((ns) => ns.title === title);
    if (!found) throw new Error(`created KV namespace ${title} but cannot find it in wrangler kv namespace list`);
    console.log(`    KV ${title}: created`);
  }
  return found.id;
}

// --- steps ----------------------------------------------------------------------------------------------------------

/** A saved list of strings; anything else (missing, null, a string, a list with a non-string) is the empty list. */
function stringList(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : [];
}

function readState(): DeployState | undefined {
  return existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as DeployState) : undefined;
}

function writeState(state: DeployState): void {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function readTemplate(): string {
  return readFileSync(join(root, "wrangler.template.jsonc"), "utf8");
}

function render(state: DeployState): void {
  const rendered = renderTemplate(readTemplate(), {
    workerName: state.workerName,
    d1Name: state.d1.name,
    d1Id: state.d1.id,
    transitKvId: state.kv.transit.id,
    oauthKvId: state.kv.oauth.id,
    // Before the first deploy the workers.dev URL is unknown. An empty origin keeps the Worker failing closed
    // (503 on every request) until the second pass fills it in.
    origin: state.origin ?? "",
  });
  writeFileSync(renderedPath, rendered);
  console.log(`    wrote ${renderedPath.slice(root.length + 1)}`);
}

function run(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${failure(result)})`);
}

/**
 * Applies any of SplitMind's patches the engine doesn't have yet, the same way scripts/bootstrap.sh does, so a
 * `git pull` that brings a new patch can't deploy without it. Throws if a patch neither applies nor is applied, or if
 * a patch inside the applied prefix is missing (it applies forward and does not reverse): applying it out of order
 * could break later patches, so the error gives the reset command.
 *
 * Patches are applied in name order and later ones may edit lines earlier ones added, so an applied patch can stop
 * reversing cleanly once a later one is on top. The newest patch that reverses cleanly therefore marks the applied
 * prefix: it and everything before it are applied, and only the patches after it are applied now.
 */
export function applyPatches(repoRoot: string, engineDir: string): void {
  const dir = join(repoRoot, "patches");
  const patches = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".patch")).sort() : [];
  const git = (...args: string[]) => spawnSync("git", ["-C", engineDir, "apply", ...args], { stdio: "ignore" }).status === 0;
  const applied = patches.findLastIndex((file) => git("--reverse", "--check", join(dir, file)));
  for (const file of patches.slice(0, Math.max(applied, 0))) {
    const patch = join(dir, file);
    if (git("--check", patch) && !git("--reverse", "--check", patch)) {
      throw new Error(
        `patches/${file} is not applied, but a later patch is. Reset the submodule and run bootstrap again:\n` +
          "  git -C vendor/open-connector checkout -- . && git -C vendor/open-connector clean -fd",
      );
    }
  }
  for (const file of patches.slice(applied + 1)) {
    const patch = join(dir, file);
    if (!git("--check", patch)) {
      throw new Error(`patches/${file} does not apply to vendor/open-connector; see docs/upgrading-openconnector.md`);
    }
    if (!git(patch)) throw new Error(`git apply patches/${file} failed`);
    console.log(`    applied: patches/${file}`);
  }
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * Direct dependencies of the engine whose installed version is missing or differs from package-lock.json. Patches
 * can change the manifests, so run this after applyPatches. Returns [] when there is no readable lockfile, and skips
 * dependencies the lockfile does not list and optional ones that are not installed (platform-specific binaries).
 */
export function staleDependencies(engineDir: string): string[] {
  const lock = readJson<{ packages?: Record<string, { version?: string; optional?: boolean; link?: boolean } | undefined> }>(
    join(engineDir, "package-lock.json"),
  );
  const manifest = readJson<Record<string, Record<string, string> | undefined>>(join(engineDir, "package.json"));
  if (!lock?.packages || !manifest) return [];
  const names = new Set(
    ["dependencies", "devDependencies", "optionalDependencies"].flatMap((key) => Object.keys(manifest[key] ?? {})),
  );
  const stale: string[] = [];
  for (const name of names) {
    const locked = lock.packages[`node_modules/${name}`];
    // `link:` dependencies have no version in the lockfile; skip them. `npm:` aliases work as-is: the lockfile and
    // the installed package.json both carry the target's version. peerDependencies are not checked.
    if (!locked || locked.link || locked.version === undefined) continue;
    const installed = readJson<{ version?: string }>(join(engineDir, "node_modules", name, "package.json"));
    if (!installed && locked.optional) continue;
    if (installed?.version !== locked.version) stale.push(name);
  }
  return stale.sort();
}

export function staleDependenciesMessage(names: string[]): string {
  const shown = names.slice(0, 5).join(", ");
  const more = names.length > 5 ? ` and ${names.length - 5} more` : "";
  return `vendor/open-connector dependencies are out of date (${shown}${more}); run scripts/bootstrap.sh, then deploy again`;
}

// Runs before any wrangler call or file write, so a broken engine stops the deploy before it touches the account.
function preparePatchedEngine(): void {
  bootstrapIfNeeded();
  if (!existsSync(join(engine, "node_modules"))) {
    throw new Error("vendor/open-connector has no node_modules; run scripts/bootstrap.sh first");
  }
  console.log("==> Patches");
  applyPatches(root, engine);
  const stale = staleDependencies(engine);
  if (stale.length > 0) throw new Error(staleDependenciesMessage(stale));
}

// --- version record -------------------------------------------------------------------------------------------------

export interface VersionInfo {
  splitmind: { commit: string; dirty: boolean };
  openconnector: { version: string; commit: string };
  patches: { name: string; sha256: string }[];
  builtAt: string;
}

/** Runs git in `cwd`; undefined if git is missing or the command fails. */
function gitOutput(cwd: string, args: string[]): string | undefined {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.error || result.status !== 0 ? undefined : result.stdout;
}

// Paths that never make the tree dirty: the engine submodule (bootstrap patches it) and deploy state.
function ignoredForDirty(path: string): boolean {
  return path === "vendor/open-connector" || path === "splitmind.local.json";
}

/** What git says about the SplitMind tree. Read once per deploy (`readGitState`) and passed along. */
export type GitState =
  | { kind: "unreadable" } // no git, not a repository, or no commits yet
  | { kind: "readable"; head: string; dirtyPaths: string[] };

/** One `git rev-parse` and one `git status`; never throws. */
export function readGitState(repoRoot: string): GitState {
  const head = gitOutput(repoRoot, ["rev-parse", "HEAD"])?.trim();
  const out = gitOutput(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!head || out === undefined) return { kind: "unreadable" };
  const entries = out.split("\0").filter(Boolean);
  const dirtyPaths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const path = entry.slice(3);
    // Agent spec notes never count while untracked; a tracked or staged one is a real change.
    const untracked = entry.startsWith("??");
    const specNote = untracked && /^\.spec-.*\.md$/.test(path.split("/").pop()!);
    if (!specNote && !ignoredForDirty(path)) dirtyPaths.push(path);
    // A rename or copy (staged in X or in the work tree in Y) is followed by its source path as a separate entry.
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return { kind: "readable", head, dirtyPaths };
}

/** What is being built, for <origin>/version.json. Synchronous and never throws. */
export function buildVersionInfo(repoRoot: string, now: Date = new Date(), gitState: GitState = readGitState(repoRoot)): VersionInfo {
  const pin = gitOutput(repoRoot, ["ls-tree", "HEAD", "vendor/open-connector"])?.match(/^160000 commit ([0-9a-f]{40})\t/)?.[1];
  const manifest = readJson<{ version?: string }>(join(repoRoot, "vendor/open-connector/package.json"));
  const patchDir = join(repoRoot, "patches");
  let names: string[] = [];
  try {
    names = readdirSync(patchDir).filter((file) => file.endsWith(".patch")).sort();
  } catch {
    // No patches directory.
  }
  const patches = names.flatMap((name) => {
    try {
      return [{ name, sha256: createHash("sha256").update(readFileSync(join(patchDir, name))).digest("hex") }];
    } catch {
      return [];
    }
  });
  // Upstream's package.json says 0.0.0-development, so the patch headers ("SplitMind patch 0001 for OpenConnector
  // v1.9.2.") are the record of which release the stack targets. The newest patch wins.
  let headerVersion: string | undefined;
  for (const name of [...names].reverse()) {
    try {
      const first = readFileSync(join(patchDir, name), "utf8").split("\n", 1)[0] ?? "";
      headerVersion = first.match(/\bfor OpenConnector v(\d+\.\d+\.\d+(?:-[\w.]+)?)/)?.[1];
    } catch {
      // Unreadable patch: try the next one.
    }
    if (headerVersion) break;
  }
  return {
    splitmind:
      gitState.kind === "readable"
        ? { commit: gitState.head, dirty: gitState.dirtyPaths.length > 0 }
        : { commit: "unknown", dirty: true },
    openconnector: { version: headerVersion ?? manifest?.version ?? "unknown", commit: pin ?? "unknown" },
    patches,
    builtAt: now.toISOString(),
  };
}

/** Writes <webDist>/version.json, served as a static asset at <origin>/version.json. */
export function writeVersionFile(repoRoot: string, webDist: string, info: VersionInfo = buildVersionInfo(repoRoot)): void {
  mkdirSync(webDist, { recursive: true });
  writeFileSync(join(webDist, "version.json"), `${JSON.stringify(info, null, 2)}\n`);
  console.log("    version: /version.json");
}

/** The refusal message for a dirty tree, naming the first few paths. */
export function dirtyTreeMessage(state: GitState): string {
  if (state.kind === "unreadable") return "not a git repository, or it has no commits yet; pass --allow-dirty to deploy anyway";
  const paths = state.dirtyPaths;
  const shown = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
  return `uncommitted changes in the SplitMind tree (${shown}); commit or stash them, or pass --allow-dirty`;
}

function build(template: string, version: VersionInfo): void {
  console.log("==> Building (catalog, Web Console, trimmed catalog assets)");
  run("npm", ["run", "generate:catalog"], engine);
  run("npm", ["run", "build:web"], engine);
  run(process.execPath, [join(root, "scripts/catalog-assets.ts"), engine, allowlistedProviders(template).join(",")], root);
  installSetupPage(root, join(engine, "dist/web"));
  installPrivacyPage(root, join(engine, "dist/web"));
  installSecurityHeaders(root, join(engine, "dist/web"));
  writeVersionFile(root, join(engine, "dist/web"), version);
}

const headersBegin = "# --- SplitMind security headers (web/_headers) ---";
const headersEnd = "# --- end SplitMind security headers ---";

/**
 * Appends SplitMind's security headers (web/_headers) to the Web Console's _headers, keeping upstream's rules. A
 * re-run replaces the earlier SplitMind block rather than adding a second one.
 */
export function installSecurityHeaders(repoRoot: string, webDist: string): void {
  const target = join(webDist, "_headers");
  const upstream = existsSync(target) ? readFileSync(target, "utf8") : "";
  const start = upstream.indexOf(headersBegin);
  const end = upstream.indexOf(headersEnd);
  const kept = start === -1 || end === -1 ? upstream : upstream.slice(0, start) + upstream.slice(end + headersEnd.length);
  const ours = readFileSync(join(repoRoot, "web/_headers"), "utf8").trimEnd();
  const base = kept.trimEnd();
  writeFileSync(target, `${base ? `${base}\n\n` : ""}${headersBegin}\n${ours}\n${headersEnd}\n`);
  console.log("    security headers: _headers");
}

/**
 * Adds SplitMind's account setup page (web/setup/) to the Web Console build, served at <origin>/setup/. The Slack
 * manifest goes alongside it with its <origin> placeholder intact: the page fills in its own origin.
 */
export function installSetupPage(repoRoot: string, webDist: string): void {
  const target = join(webDist, "setup");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(join(repoRoot, "web/setup"), target, { recursive: true });
  cpSync(join(repoRoot, "slack/app-manifest.json"), join(target, "slack-manifest.json"));
  console.log("    setup page: /setup/");
}

/**
 * Adds the privacy policy (web/privacy/), served at <origin>/privacy/. Google won't publish an OAuth app with Gmail's
 * restricted scopes to production without a privacy policy link, and Testing mode signs mailboxes out every 7 days.
 */
export function installPrivacyPage(repoRoot: string, webDist: string): void {
  const target = join(webDist, "privacy");
  rmSync(target, { recursive: true, force: true });
  cpSync(join(repoRoot, "web/privacy"), target, { recursive: true });
  console.log("    privacy policy: /privacy/");
}

function deploy(extraArgs: string[] = []): DeployRecord | undefined {
  console.log("==> Deploying");
  // Interactive, so wrangler can ask first-time questions (e.g. registering a workers.dev subdomain). The URL and
  // bundle size come back through wrangler's machine-readable output file instead of scraping the terminal.
  const outputFile = join(engine, ".wrangler/splitmind-deploy-output.ndjson");
  rmSync(outputFile, { force: true });
  wrangler(["deploy", "--config", "wrangler.local.jsonc", "--minify", ...extraArgs], {
    cwd: engine,
    interactive: true,
    env: { WRANGLER_OUTPUT_FILE_PATH: outputFile },
  });
  const record = existsSync(outputFile) ? parseDeployRecord(readFileSync(outputFile, "utf8")) : undefined;
  if (record?.rawBytes !== undefined) {
    const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
    console.log(`    bundle: ${mib(record.rawBytes)} (gzip ${mib(record.gzipBytes ?? 0)})`);
  }
  return record;
}

/** What ensureSecrets did: the admin token when this run generated it, and whether any secret was put this run. */
interface SecretsResult {
  generatedAdminToken: string | undefined;
  putAny: boolean;
}

function ensureSecrets(): SecretsResult {
  const present = new Set(
    parseJsonOutput<{ name: string }[]>(
      wrangler(["secret", "list", "--config", "wrangler.local.jsonc", "--format", "json"], { cwd: engine }),
    ).map((secret) => secret.name),
  );
  let missing = requiredSecrets.filter((name) => !present.has(name));
  if (missing.length === 0) {
    console.log("    secrets: all set");
    return { generatedAdminToken: undefined, putAny: false };
  }
  // Check every value first, so a bad one doesn't leave the Worker with only some of its secrets.
  const fromEnv = missing.flatMap((name) => {
    const source = secretSources[name]!;
    const value = process.env[source]?.trim();
    if (!value) return [];
    const problem = secretProblem(name, value);
    if (problem) throw new Error(`${source} ${problem}`);
    return [{ name, source, value }];
  });
  for (const { name, source, value } of fromEnv) {
    putSecret(name, value);
    console.log(`    ${name}: set from ${source}`);
  }
  missing = missing.filter((name) => !fromEnv.some((secret) => secret.name === name));
  if (missing.length === 0) return { generatedAdminToken: undefined, putAny: fromEnv.length > 0 };
  const commands = missing.map((name) => `  (cd vendor/open-connector && npx wrangler secret put ${name} --config wrangler.local.jsonc)`);
  if (!isInteractive()) {
    console.error(
      `deploy: secrets not set: ${missing.join(", ")}; run deploy in a terminal to generate them, or set ` +
        `${missing.map((name) => secretSources[name]).join(" and ")} in the environment, then re-run this script. ` +
        "Or set them by hand:",
    );
    console.error(commands.join("\n"));
    throw new Error("missing secrets");
  }
  let generatedAdminToken: string | undefined;
  // Encryption key first: if the admin token's put fails, the key is already stored and a re-run only makes a new token.
  for (const name of requiredSecrets.slice().reverse().filter((secret) => missing.includes(secret))) {
    const value = randomBytes(32).toString("base64");
    const problem = secretProblem(name, value);
    if (problem) throw new Error(`generated ${name} ${problem}`);
    putGenerated(name, value);
    if (name === "OOMOL_CONNECT_ENCRYPTION_KEY") {
      console.log(
        `    ${name}: generated and stored as a Worker secret (not shown). If it is ever lost, reconnect your accounts; see docs/security.md.`,
      );
    } else {
      // Printed only now that the put has succeeded, and only here.
      console.log("\n    Admin token (shown once; save it in your password manager now):\n");
      console.log(`        ${value}\n`);
      console.log("    You need it to sign in to the Web Console and /setup/, and to approve Claude's consent page.");
      generatedAdminToken = value;
    }
  }
  return { generatedAdminToken, putAny: true };
}

const DEFAULT_VERIFY_RETRY_MS = 15000;

/**
 * How long deploy waits before its one verify retry. SPLITMIND_VERIFY_RETRY_MS (a non-negative integer) is honoured
 * only with the fake wrangler (SPLITMIND_WRANGLER), like the other test seams.
 */
export function verifyRetryMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = env.SPLITMIND_VERIFY_RETRY_MS;
  if (override && env.SPLITMIND_WRANGLER && /^\d+$/.test(override)) return Number(override);
  return DEFAULT_VERIFY_RETRY_MS;
}

/**
 * True when a person can see this run: stdin and stdout are both terminals (a piped stdout could be logged, and the
 * admin token is printed). SPLITMIND_TEST_INTERACTIVE=1 is honoured only with the fake wrangler (SPLITMIND_WRANGLER).
 */
export function isInteractive(
  env: NodeJS.ProcessEnv = process.env,
  stdinIsTTY: boolean | undefined = process.stdin.isTTY,
  stdoutIsTTY: boolean | undefined = process.stdout.isTTY,
): boolean {
  if (stdinIsTTY === true && stdoutIsTTY === true) return true;
  return env.SPLITMIND_TEST_INTERACTIVE === "1" && Boolean(env.SPLITMIND_WRANGLER);
}

/** Pipes a secret to wrangler on stdin, with wrangler's debug log sanitized so the request body is never written. */
function putSecret(name: string, value: string): void {
  wrangler(["secret", "put", name, "--config", "wrangler.local.jsonc"], {
    cwd: engine,
    input: value,
    env: { WRANGLER_LOG_SANITIZE: "true" },
  });
}

/**
 * Stores a generated secret through wrangler's stdin. The thrown message names the secret, never the value: it is
 * built here. wrangler() withholds its stderr on spawn errors and redacts the value from it on non-zero exits.
 */
function putGenerated(name: string, value: string): void {
  try {
    putSecret(name, value);
  } catch (error) {
    // wrangler could not be found or run: keep its hint (it names the command, not the value).
    if ((error as Error).message.startsWith("could not start wrangler")) throw error;
    const failure = /failed \([^)]*\)/.exec((error as Error).message)?.[0] ?? "failed";
    const rotate =
      name === "OOMOL_CONNECT_ADMIN_TOKEN"
        ? " If a re-run says the secrets are all set, the put may have landed anyway: rotate the admin token (docs/security.md#rotate-the-admin-token)."
        : "";
    throw new Error(
      `the ${name === "OOMOL_CONNECT_ADMIN_TOKEN" ? "admin token" : "encryption key"} was not set (wrangler secret put ${name} ${failure}). ` +
        "Re-run deploy: it generates a new value for each secret that is still missing and keeps the ones already set." +
        rotate,
    );
  }
}

async function checkHealth(origin: string): Promise<boolean> {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await fetch(new URL("/health", origin));
      const body = await response.text();
      console.log(`    GET /health -> ${response.status} ${body.trim()}`);
      if (response.status === 200 && body.trim() === '{"ok":true}') return true;
    } catch (error) {
      console.log(`    GET /health -> ${(error as Error).message}`);
    }
    await new Promise((done) => setTimeout(done, 3000));
  }
  return false;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      name: { type: "string" },
      origin: { type: "string" },
      "render-only": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "allow-dirty": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log("Usage: node scripts/deploy.ts [--name <worker-name>] [--origin <url>] [--render-only] [--dry-run] [--allow-dirty]");
    return 0;
  }
  const originError = values.origin === undefined ? undefined : originProblem(values.origin, { loopbackHttp: false });
  if (originError) {
    console.error(`deploy: --origin ${shownOrigin(values.origin ?? "")}: ${originError}`);
    return 2;
  }

  const template = readTemplate();
  const saved = readState();
  const workerName = values.name ?? saved?.workerName ?? "splitmind";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName)) {
    console.error("deploy: --name must be lowercase letters, digits and dashes");
    return 2;
  }
  if (saved && saved.workerName !== workerName) {
    console.error(`deploy: splitmind.local.json is for Worker "${saved.workerName}"; move it aside to deploy "${workerName}"`);
    return 2;
  }

  if (values["dry-run"]) {
    preparePatchedEngine();
    const placeholder = "0".repeat(32);
    writeFileSync(
      renderedPath,
      renderTemplate(template, {
        workerName,
        d1Name: `${workerName}-db`,
        d1Id: "00000000-0000-0000-0000-000000000000",
        transitKvId: placeholder,
        oauthKvId: placeholder,
        origin: values.origin ?? `https://${workerName}.example.workers.dev`,
      }),
    );
    build(template, buildVersionInfo(root));
    deploy(["--dry-run", "--outdir", join(engine, ".wrangler/splitmind-dry-run")]);
    console.log("==> Dry run complete; nothing was uploaded.");
    return 0;
  }

  if (values["render-only"]) {
    if (!saved) {
      console.error("deploy: no splitmind.local.json yet; run a full deploy first");
      return 1;
    }
    render({ ...saved, ...(values.origin ? { origin: values.origin } : {}) });
    return 0;
  }

  // Before any wrangler call, so a refused deploy touches nothing.
  const gitState = readGitState(root);
  const version = buildVersionInfo(root, new Date(), gitState);
  if (!values["allow-dirty"] && version.splitmind.dirty) {
    console.error(`deploy: ${dirtyTreeMessage(gitState)}`);
    return 1;
  }

  preparePatchedEngine();

  console.log("==> Checking Cloudflare login");
  ensureLoggedIn();

  console.log("==> Cloudflare resources");
  const state: DeployState = {
    workerName,
    d1: { name: `${workerName}-db`, id: findOrCreateD1(`${workerName}-db`) },
    kv: {
      transit: { title: `${workerName}-transit-files`, id: findOrCreateKv(`${workerName}-transit-files`) },
      oauth: { title: `${workerName}-oauth`, id: findOrCreateKv(`${workerName}-oauth`) },
    },
    ...(values.origin ? { origin: values.origin } : saved?.origin ? { origin: saved.origin } : {}),
  };
  // The saved targets describe the saved origin only. A new origin starts with none, so a run that fails before a
  // deploy finishes leaves a state `npm run verify` will ask about.
  state.lastTargets = state.origin && state.origin === saved?.origin ? stringList(saved.lastTargets) : [];
  writeState(state);
  render(state);

  console.log("==> Applying D1 migrations");
  wrangler(["d1", "migrations", "apply", state.d1.name, "--remote", "--config", "wrangler.local.jsonc"], {
    cwd: engine,
    interactive: true,
  });

  build(template, version);
  const record = deploy();
  let lastRecord = record;
  state.lastTargets = record?.targets ?? [];
  writeState(state);

  if (!state.origin) {
    const url = record && workersDevOrigin(record);
    if (!url) throw new Error("could not find the workers.dev URL in wrangler's output; re-run with --origin");
    state.origin = url;
    writeState(state);
    console.log(`==> Origin is ${url}; redeploying with it`);
    render(state);
    lastRecord = deploy();
    state.lastTargets = lastRecord?.targets ?? [];
    writeState(state);
  }

  console.log("==> Secrets");
  const { generatedAdminToken, putAny: putSecretsThisRun } = ensureSecrets();

  console.log("==> Health check");
  if (!(await checkHealth(state.origin))) {
    console.error("deploy: /health did not return {\"ok\":true}. See docs/setup/cloudflare.md, Troubleshooting.");
    return 1;
  }

  const adminToken = generatedAdminToken ?? process.env.SPLITMIND_ADMIN_TOKEN?.trim();
  // Only a Worker this deploy reported (the last `wrangler deploy` of this run) gets the admin token.
  // Wrangler 4.150 writes workers.dev targets as https://<host> and routes and custom domains with no scheme, so a
  // custom domain is never among the targets here (a test pins the wrangler version; see tests/deploy.test.ts).
  const targets = lastRecord?.targets ?? [];
  const isTarget = targets.includes(state.origin);
  const cannotVerifyLine = `==> Deployed, but verify cannot run against ${shownOrigin(state.origin)}; re-run npm run deploy -- --origin <an https origin>.`;
  // The origin may not parse (the checks below refuse it); only a parsed http loopback host is "a local server".
  const originUrl = URL.canParse(state.origin) ? new URL(state.origin) : undefined;
  const originNote = originUrl && isLoopbackHttp(originUrl) ? "a local server" : "a custom domain routed in the dashboard";
  const skippedLine = `==> Deployed, but verify did not run. If ${shownOrigin(state.origin)} is right (${originNote}), run npm run verify and confirm it; if not, re-run npm run deploy -- --origin <the right origin>.`;
  // A non-canonical loopback spelling never reaches the skip line: originProblem sends it to the "verify cannot run" line first.
  if (!adminToken) {
    if (originProblem(state.origin, { loopbackHttp: true })) {
      console.log(cannotVerifyLine);
      return 0;
    }
    console.log(isTarget ? "==> Deployed. Run npm run verify to check it (it asks for the admin token)." : skippedLine);
    return 0;
  }
  const verifyOriginError = originProblem(state.origin, { loopbackHttp: false });
  if (verifyOriginError) {
    console.error(`deploy: not running verify against ${shownOrigin(state.origin)}: ${verifyOriginError}`);
    console.log(cannotVerifyLine);
    return 0;
  }
  if (!isTarget) {
    console.error(
      `deploy: not running verify: ${shownOrigin(state.origin)} is not among this deploy's targets (${targets.map(shownOrigin).join(", ") || "none reported"})`,
    );
    console.log(skippedLine);
    return 0;
  }
  const tokenProblem = tokenCharsProblem(adminToken);
  if (tokenProblem) {
    console.error(`deploy: SPLITMIND_ADMIN_TOKEN is not usable for verify (${tokenProblem}); deployed, but not verified`);
    return 1;
  }
  console.log("==> Verify");
  let checks;
  try {
    // Imported here, not at the top: verify-deployment.ts imports this file.
    const { verify } = await import("./verify-deployment.ts");
    checks = await verify(state.origin, adminToken);
    const firstFailures = checks.filter((item) => !item.ok).length;
    // A failed delete leaves a temporary runtime token behind; a second run would leave another, so it is not retried.
    const leftToken = checks.some((item) => !item.ok && item.name === "temporary runtime token deleted");
    // Only a refusal of a just-set secret can clear once the secrets propagate; any other failure would fail again.
    const onlyAuthFailures = checks.every((item) => item.ok || item.authFailure);
    if (firstFailures > 0 && putSecretsThisRun && !leftToken && onlyAuthFailures) {
      // Secrets set a moment ago may still be propagating: show this run, wait, and verify once more.
      printChecks(checks);
      console.log(`${firstFailures} of ${checks.length} checks failed on the first run.`);
      const wait = verifyRetryMs();
      console.log(
        `    ${firstFailures} check(s) failed right after setting secrets; retrying once in ${wait / 1000}s in case they are still propagating`,
      );
      await new Promise((resolve) => setTimeout(resolve, wait));
      console.log("==> Verify (second run)");
      checks = await verify(state.origin, adminToken);
    }
  } catch (error) {
    const message = (error as Error).message.split(adminToken).join("[redacted]");
    console.error(
      `deploy: deployed, but verify could not run: ${message}. The deploy and its secrets are in place; run npm run verify.`,
    );
    return 1;
  }
  printChecks(checks);
  const failed = checks.filter((item) => !item.ok).length;
  console.log(failed === 0 ? `All ${checks.length} checks passed.` : `${failed} of ${checks.length} checks failed.`);
  if (failed > 0) {
    console.error(`deploy: deployed, but ${failed} verify check(s) failed; see above. Re-run npm run verify after fixing.`);
    return 1;
  }
  console.log(`==> Deployed. Open ${state.origin} and sign in with the admin token.`);
  return 0;
}

function printChecks(checks: { name: string; ok: boolean; detail: string }[]): void {
  for (const { name, ok, detail } of checks) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${detail})`);
  }
}

if (import.meta.main) {
  // Not a top-level await: the verify step imports verify-deployment.ts, which imports this file, and a module that is
  // still awaiting at the top level would never finish evaluating for that import to complete.
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`deploy: ${(error as Error).message}`);
      process.exitCode = 1;
    },
  );
}
