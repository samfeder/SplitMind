# Security

SplitMind holds the keys to your Gmail, Notion, Slack, Netlify and Cloudflare accounts. This page says where those
keys live, who can use them, what an attacker could do, and what you do to keep the risk small. Where the code does not
settle a fact, the page says "not verified" or "depends on your Cloudflare plan" rather than guess.

> Placeholders are in `<angle brackets>`. Never put real tokens, keys, account ids or your Worker URL in an issue or a
> commit. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

SplitMind runs on your own Cloudflare account. No one else runs it for you and no one else holds your data.

## What is stored, where, how it is encrypted

| Data | Where | Encrypted by SplitMind |
|---|---|---|
| Each account's OAuth tokens or API token, and its profile (nickname, address, workspace) | D1, `connections` | Yes |
| The OAuth app's client secret (Gmail, Slack) | D1, `oauth_client_configs` | Yes |
| Sign-in state in the middle of a connection | D1, `oauth_states` and pending requests | Yes |
| Completed responses of idempotent actions | D1, `idempotency_records.response_value` | Yes |
| Runtime tokens (Claude Code, and the key behind each Claude grant) | D1, `runtime_tokens` | No. Only a SHA-256 hash is stored, never the token. |
| Run log: action, time, outcome, redacted input and output | D1, `runs` | No. Redacted and cut short instead. |
| Email watch: sender domain, subject, category (off by default) | D1, `email_watch_*` | No. Subjects are stored as plain text, cut to 200 characters, with runs of 4 or more digits masked. Kept 14 days or less. |
| Claude's OAuth grants | KV, `OAUTH_KV` | Partly. The OAuth library (`@cloudflare/workers-oauth-provider` 1.2.3) stores tokens only as hashes and encrypts each grant's props, which hold the backing runtime token, with AES-GCM under a key wrapped by the token. |
| Downloaded attachments and other transit files | KV, `TRANSIT_FILES` | No. They are deleted after 1 hour. |
| Admin token, encryption key | Worker secrets | Held by Cloudflare as secrets, not in D1 or KV. |

**The cipher.** Credentials use AES-256-GCM with a fresh random 12-byte IV for each record. The key comes from the
Worker secret `OOMOL_CONNECT_ENCRYPTION_KEY`. If that secret is 32 random bytes in base64 (the output of
`openssl rand -base64 32`), the Worker derives the AES key with HKDF-SHA-256 and writes records that start with
`enc:worker:v2:` ([patch 0001](../patches/README.md)). Any other value is treated as a passphrase, stretched with
PBKDF2 (100,000 rounds) and written as `enc:worker:v1:`. Old v1 records still decode. On a first deploy, the script
generates the key itself (32 random bytes in base64) and stores it without showing it; a value from the
`SPLITMIND_ENCRYPTION_KEY` environment variable is checked for the 32-byte form. Only a key you set by hand with
`wrangler secret put` can be any value, so paste the `openssl` output exactly if you do.

**Limits of the encryption.**

- One key covers everything. Records carry no key id, so there is no way to hold two keys at once.
- The key lives in the same Cloudflare account as the data. It protects a copy of the database, not a live account
  takeover (see the threat model).
- A record without the `enc:` prefix is read as plain text. If the key secret is unset, the Worker stores credentials
  unencrypted. With Claude's OAuth turned on (an `OAUTH_KV` binding, as deployed here), the Worker answers 503 instead of
  starting without a key.
- Whether Cloudflare also encrypts D1 and KV at rest is Cloudflare's matter. Not verified here.

## Who can reach what

**Admin token** (`OOMOL_CONNECT_ADMIN_TOKEN`). Full control of the deployment. It signs you in to the Web Console and
`/setup/`, connects and disconnects accounts, creates and deletes runtime tokens, approves Claude's consent page, and
can run any action your deployment allows. Sign-in sets a cookie that is HttpOnly, SameSite=Strict and lasts 30 days.
The cookie is signed with the admin token, so changing the token signs every browser out. Tokens are compared in
constant time.

**Claude through MCP OAuth** (claude.ai, desktop, mobile). Each approval on the consent page creates one backing
runtime token named `MCP OAuth • <client name>`. Claude never sees the admin token. The consent page offers:

- **Access.** *Read only* is the default. It grants the rule `@read`, which allows an action only while the catalog
  labels it `read`, checked on every request ([patches 0004 and 0030](../patches/README.md)). *Read and write* grants
  every action your deployment allows.
- **Accounts.** Leave it empty for every account, or name accounts such as `work, slack:team`. Claude can then use only
  those connections. A name that matches no account is refused.
- **Never granted:** raw provider proxies, triggers, administrator settings.
- **Lifetime.** Access tokens last 1 hour. A grant lasts 30 days unless you set another lifetime
  ([patch 0002](../patches/README.md)). Only Claude's callback addresses may finish the flow.
- **Revocation works on every request.** The Worker re-checks the backing token in D1 on each MCP call and on each
  refresh. Delete the key and Claude stops at once.

**Runtime tokens** (for example Claude Code). `oct_` plus 32 random bytes. The Web Console and API can limit each one to
named actions, to `@read`, and to chosen connections. Only a hash is stored. Treat the copy in `~/.claude.json` as a
secret ([Claude setup](claude.md)).

**What every caller shares.** The deployment's own policy applies to all of them: no raw proxies, only the providers in
`OOMOL_CONNECT_ALLOWED_ACTIONS`, five Gmail settings writes blocked, and a write must name an account (while no connection is named `default`)
([guardrails](guardrails.md)). You can also mark single connections read-only for every caller
([guardrails, section 5](guardrails.md#5-read-only-accounts-e64)).

**Transit file URLs.** A downloaded attachment is served at `/api/files/<id>` **without any sign-in**. The id is 128
random bits plus the file's extension, so it cannot be guessed, but anyone who holds the URL can fetch the file until it
expires. This deployment sets a 1-hour lifetime (`OOMOL_CONNECT_TRANSIT_FILE_TTL_SECONDS=3600`) and a 10 MiB cap
(`OOMOL_CONNECT_TRANSIT_FILE_MAX_BYTES=10485760`) in `wrangler.template.jsonc`. Without those settings the code's
defaults are 24 hours and 100 MiB, and KV caps a file at 25 MiB. KV removes an entry when its lifetime ends; that exact
timing is Cloudflare's. A URL is not deleted after the first download.

## Threat model

### Prompt injection across accounts

Text that Claude reads (an email, a Notion page, a Slack message) can carry instructions. Claude may follow them and
call SplitMind. SplitMind cannot tell an instruction from data, so it limits what a followed instruction can reach.

**What limits the damage today**

- Read-only is the default grant. It cannot send, post, change or delete, and a later relabel of an action to `write`
  takes effect at once.
- A grant can name its accounts, so an injected instruction in one account cannot touch the others.
- A write that names no account fails, so a call cannot fall through to a default account, as long as you have not
  named a connection `default`
  ([guardrails, section 2](guardrails.md#2-writes-must-name-an-account-decision-8-e61)).
- No raw proxies, no triggers, and only the listed providers, whatever the grant says.
- Every call is in the run log with the token that made it, so you can see afterward what ran.
- The consent page is the only place that grants scope, and it needs the admin token, so injection cannot widen a grant.

**What does not**

- A *Read and write* grant over several accounts lets one account's text steer actions in another. Name the accounts, or
  use read only.
- Read only still reads. Injected text can have Claude read private data into the chat. What happens next depends on
  the other tools Claude has, which SplitMind does not control.
- Read only trusts the catalog's `read` labels. A wrong label is a hole. Patches 0019 and 0020 fix the known ones.
- SplitMind asks for no confirmation per action. Any approval prompt is Claude's own.

### A stolen admin token

**What limits the damage today.** The token is a Worker secret, never stored in D1 or KV. A wrong token on the consent
page is logged as a warning that names no token, address or client. The cookie is HttpOnly and SameSite=Strict. The
deployment's policy (allowed providers, blocked proxies, blocked actions) lives in Worker variables, which the admin token
cannot change. The Web Console's runtime policy (`PUT /api/runtime-policy`) is checked as a further layer after the
deployment policy, so it can only narrow it.

**What does not.** With the token, an attacker can connect accounts, mint runtime tokens with any scope, approve their
own Claude grant, and run any allowed action as your accounts. Runtime tokens and grants made earlier keep working after
you change the token. SplitMind adds no lockout for wrong guesses and the template configures no rate limit. A token made
with `openssl rand -base64 32` is not guessable, so the risk is theft, not guessing. Follow the
[admin token runbook](#rotate-the-admin-token).

### Cloudflare account takeover

**What limits the damage today.** Nothing in SplitMind does. Everything it holds is inside the account. Anyone who can
deploy a Worker there can deploy code that reads the Worker's secrets, so the encryption key gives no protection. They
can also read D1 and KV and delete the deployment. Your defenses are on the Cloudflare side: hardware-key 2FA, few
members, scoped tokens (see the [checklist](#operator-checklist)).

**What does not.** All connected accounts are exposed until you revoke each at its provider. Revoke from the
provider's side, because Cloudflare may no longer be yours to act in. If Claude can reach `cloudflare_worker` on the
same account, it can edit or delete this Worker too
([Cloudflare providers](providers/cloudflare.md#careful-with-splitminds-own-account)).

### Upstream compromise

SplitMind runs [OpenConnector](https://github.com/oomol-lab/open-connector) inside your Worker. Upstream code and its
npm dependencies run with the same access as SplitMind's own.

**What limits the damage today.**

- Upstream is pinned to one commit, recorded in this repository's tree. Moving the pin is a reviewed change, with
  release notes read and the licence checked first ([upgrading](upgrading-openconnector.md)).
- Upstream fixes that SplitMind needs are carried as patches in this repository and reviewed here
  ([patch list](../patches/README.md)).
- `/version.json` on your origin lists the SplitMind commit, the pinned upstream commit and each patch's SHA-256, so you
  can check what is running after a deploy.
- The repository runs CodeQL, OpenSSF Scorecard and Dependabot for this repository's npm packages and GitHub Actions.
  Dependabot watches only the repository root, not the npm dependencies under `vendor/`.
- Deploy refuses to run on a dirty tree unless you pass `--allow-dirty`, and then `version.json` says so.

**What does not.** There is no sandbox between upstream code and your secrets. A bad upstream release you pull in would
have the encryption key and every stored credential. Review what you upgrade, and keep unused providers out of the
allowlist.

## Redacting wrangler output

`npm run deploy` masks the admin token as `[redacted]` wherever it shows up in wrangler's output, including a run of 8
or more characters of it. An admin token supplied through the environment should be random: use `npm run deploy` to
generate one. With a low-entropy token, 8 or more characters of wrangler's own error text that also occur in the token
are masked as `[redacted]`, which can hide the error.

## Operator checklist

- [ ] **Cloudflare sign-in.** Turn on 2FA with hardware security keys for every member of the account, and keep a
  spare key. Remove members you do not need.
- [ ] **Scoped API tokens, never the Global API Key.** SplitMind asks for API tokens
  ([Cloudflare providers](providers/cloudflare.md)). Use the token templates, limit each token to the accounts and zones
  Claude needs, and use a separate token per account. If you deploy from automation, give that token only the Workers,
  D1 and KV edit rights it needs.
- [ ] **Save the admin token in a password manager** when deploy shows it ([Cloudflare setup](setup/cloudflare.md)).
  The encryption key is never shown, so there is nothing to save. If you need a key you can restore from a backup,
  set `SPLITMIND_ENCRYPTION_KEY` yourself before the first deploy. Never paste either into a chat, an issue or a commit.
- [ ] **Consent page.** Keep *Read only* unless you need writes. Name the accounts. Check the page says
  `Client domain: claude.ai`.
- [ ] **Read-only connections.** Set `OOMOL_CONNECT_READ_ONLY_CONNECTIONS` as a Wrangler secret, never a dashboard
  variable, and check `list_connections` after each deploy.
- [ ] **Review keys and runs monthly.** In the Web Console, delete API Keys you do not recognize, and scan **Runs** for
  calls you did not expect.
- [ ] **Log retention.** See below.
- [ ] **Run `npm run verify`** after each deploy ([guardrails](guardrails.md#check-a-deployment)).

**Log retention.** What each log keeps, as the code and `wrangler.template.jsonc` set it:

| Log | Kept |
|---|---|
| Run log (D1) | The newest 5,000 runs. `OOMOL_CONNECT_RUN_LIMIT` changes it. |
| Email watch items (D1) | Pending items 14 days, acknowledged items 7 days. |
| Transit files (KV) | 1 hour. |
| Workers Logs (Cloudflare) | On, with invocation logs. The retention period depends on your Cloudflare plan. Not verified here. |
| Logpush | Not configured by SplitMind. |

Run-log copies of input and output cut strings to 256 characters and mask keys that look like secrets, but can still
hold message text and search queries. Treat the database as private. What an invocation log records for each request is
Cloudflare's decision; not verified here. To keep less, turn off `observability` in your copy of the template.

## Runbooks

Run the Wrangler commands from the repository root. `npm run deploy` renders `vendor/open-connector/wrangler.local.jsonc`
first, so run `npm run deploy -- --render-only` once if that file is missing. It writes the file and stops. Type secrets at the prompt. Never put them on a command line.

### Rotate the admin token

Do this on a schedule, when a person who knew it leaves, or at once if you think it was stolen.

1. In another terminal, run `openssl rand -base64 32` and save the output in your password manager.
2. Set it:

   ```bash
   (cd vendor/open-connector && npx wrangler secret put OOMOL_CONNECT_ADMIN_TOKEN --config wrangler.local.jsonc)
   ```

3. Open `<origin>/setup/` and sign in with the new token. Every old browser session is now signed out.
4. Existing runtime tokens and Claude grants keep working, because they do not use the admin token. If the old token
   may have been stolen, also:
   - In the Web Console (API Keys), delete every key you do not recognize. To cut off all of Claude, delete the keys named
     `MCP OAuth •` and reconnect.
   - Check **Connections** for accounts you did not add, and **Runs** for calls you did not make.
   - Revoke the connected accounts' own tokens at each provider if you saw anything unexpected. Not verified here:
     whether any admin endpoint returns a stored credential. Assume the attacker could run actions as each account.

### Rotate the encryption key

> This procedure has not been run end to end yet. Try it on a scratch deployment first. Tracking issue:
> https://github.com/samfeder/SplitMind/issues/196

**In-place rotation is not supported on Cloudflare.** Upstream's `runtime:data rotate-key` (with
`OOMOL_CONNECT_NEW_ENCRYPTION_KEY`) re-encodes stored data, but covers only the Node server on SQLite or Postgres. See
"Reset And Key Rotation" in upstream's `docs/credentials.md`. On D1, a record written under the old key fails to decrypt
under the new one, so rotation means clearing the old data and reconnecting every account.

Order matters. One old-key row makes the connection list fail, and so does an old-key OAuth client secret. The setup
page loads both lists, so it shows no cards until they are clear.

1. Write down your connections (Web Console, **Connections**): the nickname of each, and which runtime tokens and
   Claude grants are limited to which connections. Keep the Gmail and Slack OAuth app client secrets to hand.
2. Generate the new key with `openssl rand -base64 32` and save it in your password manager. Use that output exactly.
3. Put the new key in place:

   ```bash
   (cd vendor/open-connector && npx wrangler secret put OOMOL_CONNECT_ENCRYPTION_KEY --config wrangler.local.jsonc)
   ```

4. Clear every D1 table that holds old-key ciphertext, using your D1 database's name:

   ```bash
   (cd vendor/open-connector &&
     for t in connections oauth_client_configs oauth_states connection_requests idempotency_records trigger_subscriptions; do
       npx wrangler d1 execute <d1-database-name> --remote --config wrangler.local.jsonc --command "DELETE FROM $t"
     done)
   ```

   This disconnects every account. `trigger_subscriptions` is included because its rows are encrypted too. Table names
   come from this repository's migrations under `vendor/open-connector/migrations` (SplitMind's patches add some). Two
   upstream tables also hold ciphertext, `managed_project` and `marketplace_config`; SplitMind doesn't use them, so
   they stay empty.
5. Re-enter the OAuth client configs (the Gmail and Slack client secrets) **before** you reconnect anything.
6. Open `<origin>/setup/` and reconnect each account.
7. Redo what pointed at the old connections: runtime tokens limited by connection, and Claude grants limited to named
   accounts. Delete and re-create them.
8. Run `npm run verify`, then `list_connections` from Claude.

If the old key may have leaked, copies of the database made under it stay readable by whoever holds both. Revoke each
account's token at its provider so those copies are worthless. If you lost the old key, the stored credentials are
gone and you do the same steps.

### Revoke a Claude grant

1. Open the Web Console, **API Keys**.
2. Delete the key named `MCP OAuth • <client name>` (or the Claude Code token you made).
3. Claude's next call, and its next refresh, is refused.
4. To change what a grant can reach, delete it and connect again. Scope is fixed at approval.

The grant record in `OAUTH_KV` is not deleted by this. It is useless once its backing token is gone, and it expires on
its own. Whether anything removes it sooner is not verified. Connecting again from the same client replaces its earlier
grant, and an hourly sweep removes backing tokens whose grants are gone ([patches 0025 and 0029](../patches/README.md)).
