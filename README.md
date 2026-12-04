# SplitMind

[![CI](https://github.com/samfeder/SplitMind/actions/workflows/ci.yml/badge.svg)](https://github.com/samfeder/SplitMind/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/samfeder/SplitMind/badge)](https://scorecard.dev/viewer/?uri=github.com/samfeder/SplitMind)

**One Claude connector, many accounts.** Self-hosted on Cloudflare, built on
[OpenConnector](https://github.com/oomol-lab/open-connector).

> **Status: pre-alpha.** Nothing here is ready to self-host yet. Follow the
> [v0.1 milestone](https://github.com/samfeder/SplitMind/milestone/1) for progress.

## The problem

Claude's connectors hold one account per service. claude.ai keys custom
connectors by URL and rejects a second connector whose URL it already has
([anthropics/claude-ai-mcp#178](https://github.com/anthropics/claude-ai-mcp/issues/178)),
and its connector form offers custom request headers only as a beta for some
organizations. So if you have two Notion workspaces, two Slack workspaces or
two Gmail accounts, you can only connect one of each.

## How it works

SplitMind is a single self-hosted Claude custom connector that reaches many
accounts of any service. It deploys OpenConnector to your own Cloudflare
account and adds the setup, policy, docs and tests around it. Each account you
connect becomes a **named connection**, and every write names the account it
acts as.

```mermaid
flowchart LR
    C[Claude<br/>web · desktop · mobile · Code] -->|MCP over HTTPS| O[OAuth<br/>consent + tokens]
    O --> W[OpenConnector Worker<br/>Cloudflare Workers · D1 · KV]
    W --> N1[named connection<br/>notion: work]
    W --> N2[named connection<br/>notion: personal]
    W --> S1[named connection<br/>slack: team-a]
    W --> S2[named connection<br/>slack: team-b]
    W --> G1[named connection<br/>gmail: personal]
    W --> G2[named connection<br/>gmail: work]
    N1 --> NA[(Notion)]
    N2 --> NA
    S1 --> SA[(Slack)]
    S2 --> SA
    G1 --> GA[(Gmail)]
    G2 --> GA
```

- **Engine:** OpenConnector provides encrypted credential storage, named
  connections, runtime tokens scoped to chosen connections, an action
  allow/block policy, run logs, and five MCP tools: `list_apps`,
  `list_connections`, `search_actions`, `get_action_guide` and
  `execute_action`. SplitMind writes no provider code; gaps are fixed
  upstream.
- **Host:** your Cloudflare account: Workers, D1, KV and Static Assets for the
  Web Console.
- **Sign-in:** Claude connects through OpenConnector's built-in MCP OAuth.
- **Providers:** Notion and Slack workspaces, Gmail accounts, and Netlify and
  Cloudflare accounts (DNS and Workers), as many of each as you connect. The design stays general; adding another provider is
  configuration ([adding a provider](docs/adding-a-provider.md)).

## Repository layout

| Path | What it is |
| --- | --- |
| `vendor/open-connector/` | OpenConnector, as a git submodule pinned to a release tag |
| `patches/` | Patches for unmerged upstream fixes, applied at build time only |
| `scripts/` | Bootstrap, setup and deploy scripts |
| `docs/` | Setup guides, provider guides and ADRs |

## Quickstart

> Written and tested piece by piece, but not yet run end to end on a real account. Until the v0.1 milestone
> closes, expect rough edges.

You need Node.js 22.18+, git, a Cloudflare account and a password manager.

```bash
git clone --recurse-submodules https://github.com/samfeder/SplitMind.git
cd SplitMind
scripts/bootstrap.sh                                  # pinned OpenConnector + patches + dependencies
(cd vendor/open-connector && npx wrangler login)      # authorize wrangler in the browser
npm run deploy                                        # patches, resources, migrations, build, deploy, secrets
npm run verify                                        # health, OAuth discovery, policy and guardrails
```

Then:

1. Open `<your-worker-url>/setup/` and connect each account with a nickname and one click:
   [setup page](docs/setup/connect-accounts.md). Provider details: [Notion](docs/providers/notion.md),
   [Slack](docs/providers/slack.md), [Gmail](docs/providers/gmail.md), [Netlify](docs/providers/netlify.md),
   [Cloudflare](docs/providers/cloudflare.md).
2. Add `<your-worker-url>/mcp` as a custom connector in Claude: [web, desktop, mobile and Claude Code](docs/claude.md).
3. Ask Claude to "list my connections", then name the account in each request.

More: [Cloudflare setup and Free vs. Paid](docs/setup/cloudflare.md) ·
[guardrails and run logs](docs/guardrails.md) · [security, threat model and runbooks](docs/security.md) ·
[adding a provider](docs/adding-a-provider.md) ·
[decisions](docs/adr/).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see
[SECURITY.md](SECURITY.md). Never put secrets or tokens in issues.

## License

[Apache-2.0](LICENSE). SplitMind builds on OpenConnector; see [NOTICE](NOTICE).
