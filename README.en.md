# ToolPlane

> A self-hosted agent workbench: bring your own model subscriptions, run each agent session in its own sandbox, and send work from chat apps or any browser. MCP servers, skills, and plugins are pinned to GitHub commits and take effect only after review.

[中文](README.md) · [Docs (Chinese)](https://asharca.github.io/toolplane-docs/docs/zh) · [Operations](https://asharca.github.io/toolplane-docs/docs/zh/developers/docs/RUNTIME_OPERATIONS) · [Official plugins](https://github.com/asharca/toolplane-plugins)

## Features

- **Use the subscriptions you already pay for**: sign in to Claude Pro/Max, ChatGPT (Codex), or GitHub Copilot with OAuth; API keys and OpenAI/Anthropic-compatible endpoints work too.
- **Send work from anywhere**: the browser Work console; Telegram, Feishu/Lark, QQ, WeChat, Discord, and Slack channels; [external apps](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/EXTERNAL_APPS) (OpenAI-compatible server API and an embeddable zero-backend `<script>` website widget); MCP clients such as Claude Code or Codex through [Agent Control MCP](https://asharca.github.io/toolplane-docs/docs/zh/api/docs/AGENT_CONTROL_MCP); agent-to-agent delegation over A2A.
- **Per-session isolation**: every session owns a gVisor sandbox and workspace volume and shares nothing writable with other sessions. Connect your own computer with the Connector, or bridge Android over ADB.
- **Review before execution**: plugins are captured only from pinned GitHub commits and scanned for credentials. Adding one to a workspace grants nothing; an agent gains it only after its immutable revision is reviewed and applied. New MCP permissions or code changes require another review, and running sessions stay on the version they started with.
- **Community skills as-is**: a plugin source can be a `registry.json` multi-plugin repo, a single Pi package, or an Agent Skills repo that only contains `SKILL.md` directories.
- **Observability**: MCP calls, latency, errors, and runtime logs.

## How it works

```mermaid
flowchart LR
  Source["Pinned GitHub commit<br/>Pi package · Agent Skills"] -->|scan · capture| Plugin["Immutable plugin version"]
  MCP["MCP server · explicit tool grants"] --> Revision
  Plugin -->|review & apply| Revision["Agent revision"]
  Entry["Work · chat channels · MCP clients · A2A"] --> Session
  Revision --> Session["Pi session · pinned revision"]
  Session --> Sandbox["Per-session gVisor sandbox"]
```

## Quick start

Requires Docker Compose. Keep your existing `.env` if you have one:

```bash
git clone https://github.com/asharca/ToolPlane.git
cd ToolPlane
test -f .env || cp .env.example .env
# Set AUTH_SECRET in .env to the output of `openssl rand -base64 32`,
# and NEXT_PUBLIC_APP_URL to the URL you will use (default http://localhost:10030)
docker compose pull app lsp-tools-image
docker compose up -d
```

Open `http://localhost:10030`, sign up, follow the workspace welcome steps to add a model provider (subscription OAuth or API key) and create an agent, then apply its revision and start chatting.

- The Pi runtime image is checked at startup and before each use and pulled when missing; offline deployments must load it into the same Docker daemon beforehand.
- A running Compose stack does not prove agents can execute: after applying the first revision, run one real tool call.
- Before exposing it publicly, set up HTTPS, port access control, and backups.
- ToolPlane needs a single long-running application process. It does not fit serverless platforms, and multiple instances must not operate the same runtime domain.

## Versions and upgrades

Releases after `v0.x` use UTC calendar versions (`YYYY.MM.MICRO`). The month has no leading zero and the counter starts at zero each month, for example `v2026.12.0` → `v2026.12.1` → `v2027.1.0`. Git tags and GitHub Releases include `v`. Pin container images by the full numeric version, for example `ghcr.io/asharca/toolplane:2027.1.0`. Historical tags and artifacts remain available. Version numbers do not indicate compatibility. Check the [release notes](https://github.com/asharca/ToolPlane/releases) for breaking changes and migration steps before upgrading.

## Development

Requires Node.js **≥26.12.1**, pnpm, and Docker. Use local addresses in `.env`:

```dotenv
DATABASE_URL="postgresql://mcp:mcp@localhost:5433/toolplane?schema=public"
NEXT_PUBLIC_APP_URL="http://localhost:3000"
```

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres
pnpm install --frozen-lockfile
pnpm db:generate
pnpm db:migrate
pnpm dev
```

`pnpm db:seed` creates the local demo account `smoke@example.com` / `password123`; never run it against a production database. `pnpm check` runs Biome and TypeScript and is the required PR check; `pnpm test` needs a separate pgvector test database. Read [AGENTS.md](AGENTS.md) before contributing.

The documentation site is Chinese-first and tracks the development branch. A running instance serves its own API reference at `/docs-api` and `/api/v1/openapi.json`.
