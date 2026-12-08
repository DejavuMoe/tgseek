# tgseek

English | [简体中文](README.zh-CN.md)

A security-first Telegram group AI assistant and 24/7 automation bot: AI-generated join verification, natural-language moderation, scoped permissions (RBAC), tiered memory, group/channel digests, scheduled jobs, read-only Secrets Vault & deterministic Playbooks, and an optional embedded Web Admin Console — compiled into a single binary running inside a shell-less Distroless container.

- **Runtime**: TypeScript + Bun (`bun build --compile` single binary) + `bun:sqlite` (WAL)
- **Container**: `ghcr.io/dejavumoe/tgseek` (`linux/amd64` + `linux/arm64`), cross-compiled in the builder stage and shipped on `gcr.io/distroless/cc-debian13:nonroot` (UID `65532`, no shell)
- **Toolchain**: Managed by pnpm and pinned in `mise.toml` via [mise](https://mise.jdx.dev/) (shared across local dev, CI, and Docker builds)
- **LLM Gateway**: First-class [OpenCode Go](https://opencode.ai/docs/go/) support plus any OpenAI (Chat Completions / Responses), Anthropic, or Gemini compatible provider — hot-swappable at runtime with built-in provider presets and multimodal vision
- **Runtime Dependencies**: Strictly 5 pure JS/TS packages (`grammy`, `@grammyjs/auto-retry`, `zod`, `croner`, `cordis`) — no ORM, no native `.node` addons

See the [Documentation Hub](docs/README.md), [Engineering Specification](docs/spec.md), and [Roadmap & Progress](docs/roadmap.md). For AI coding agents, start with [AGENTS.md](AGENTS.md).

---

## Features

### Core Assistant & Moderation (Phase 1)

| Capability | Description |
| --- | --- |
| **AI Join Verification** | Direct join: mute immediately and post a challenge in-group. Join request: DM the applicant and auto-approve on pass. Backed by a 5-question AI pool plus a local fallback bank so join bursts are handled with zero wait. Soft-kicks or declines after 2 wrong answers or timeout. |
| **Natural-Language Moderation** | Reply to spam with *"mute him for 1 day and delete all his recent spam"* — the bot resolves the target user and deletes their messages from the last 10 minutes in one turn. |
| **Scoped Permissions (RBAC)** | Five capabilities (`chat`, `mod`, `acl`, `task`, `system`) granted per scope (`global`, `chat:*`, `channel:*`, `dm:*`). The owner grants or revokes access in plain language (e.g., *"give group admins chat and mod here"*). |
| **Tiered Memory (L0–L3)** | Four layers: **Owner Global Memory** (owner-only, up to 10 pinned rules applied across all chats), **Per-Chat Long-Term Memory** (isolated per chat/DM, FTS5 + CJK bigram search, categories, TTL, up to 5 pinned items, nightly deduplication), **L1 Rolling Summary** (background summary every 40 messages so long conversations keep context), and **L3 Task State** (strictly isolated from chat memory). |
| **Owner DM Control Plane** | Manage providers and API keys (presets for OpenCode Go, OpenAI, OpenAI Responses, Anthropic, Gemini, OpenRouter, DeepSeek, xAI, Groq, Ollama), two-step connectivity probes (reasoning + tool calling), hot slot switching, free fallback models, persona updates, cross-group read-only inspection, and an ops status panel (uptime, memory, DB size, polling health, 24h/7d call & token stats). |
| **Owner Cross-Chat Dispatch** | Privacy isolation restricts non-owners only. The owner can create/edit jobs for other groups/channels, look up chats, or reference messages forwarded to DM from any group — public groups receive only a brief confirmation without leaking other chats' content. |
| **Free Fallback Chain** | Scans enabled providers at startup and daily for tool-capable free models, probes them, and keeps an ordered backup chain (up to 3). Automatically fails over on quota exhaustion or upstream errors and notifies the owner via DM. Training-data models are ranked last and can be disabled. |
| **Silent Archiving & Context** | Archives group messages and channel posts (with media placeholders) for batch moderation and digests. Messages include compact timestamps and 2-hour gap dividers; Telegram Forum Topics keep isolated context per topic. |
| **Rate Limiting & Stickers** | Sliding-window rate limits (default 20 triggers/min per group, 8/min per user; owner exempt). Syncs the `deepseek_whale_girl` sticker pack with per-group 60s cooldown and owner-annotated semantics. |

### Digests, Web Fetch & Channels (Phase 2)

| Capability | Description |
| --- | --- |
| **Group & Channel Digests** | Topic-grouped rich-text daily/weekly digests with expandable `<blockquote expandable>` details and jump-back links (`↗`) to original messages. Long windows are summarized in chunks and merged. |
| **Safe Web & RSS Fetch** | `web_fetch_clean` fetches text and image links from public pages and X/Twitter posts, or reads RSS/Atom/RDF feeds. `web_inspect_images` downloads selected images for vision-capable chat models. Both follow the [outbound web policy](docs/spec.md#62-outbound-network--privacy-guard) and treat fetched content as untrusted. |
| **Channel Publishing** | Formats announcements into clean rich messages (`sendRichMessage`) with collapsible quotes and silent delivery. |
| **Human-Friendly Chat Resolution** | Reference targets by `@username`, `https://t.me/...`, `t.me/c/...`, group name, or numeric `chat_id`. Forwarded messages record their origin so you can reply to a forward and subscribe or dispatch directly. |
| **History Query & Export** | `mod` members and the owner can search the last 30 days by time range, author, or keyword, and export `.md`, `.txt`, or `.json` files in memory (never written to disk). |

### Persistent Scheduled Jobs (Phase 3)

Create, inspect, pause, resume, update in place, delete, and trigger jobs in natural language (backed by `croner`, restored automatically across restarts):

| Job Kind | Example |
| --- | --- |
| `digest` | *"Send a daily digest to this group at 22:00"* / *"Post @channel's weekly digest here every Sunday at 21:00"* |
| `web_push` | *"Check https://example.com/feed.xml every hour and push new posts to the channel"* |
| `mod_curfew` | *"Mute everyone from 23:30 to 07:00 daily"* (snapshots default permissions and restores them on end, pause, delete, or restart) |
| `active_chat` | *"Start a conversation about games if the group is quiet for 3 hours"* (respects quiet hours and never double-posts) |
| `agent` | *"Fetch tech news every weekday at 09:00 and share 3 highlights"* / *"Remind everyone tomorrow at 20:00"* (one-shot) |
| `playbook` | *"Run GitHub daily security watch every morning at 09:00"* (Phase 5 deterministic Playbook engine) |

Job guardrails: non-owners are limited to 5 jobs in scopes where they hold `task`; every run re-verifies the creator's **current** permissions; `agent` jobs freeze a safe tool subset at creation time (never `job_manage`, `acl_*`, or `sys_*`); 5 consecutive failures auto-pause the job and notify the owner.

### Microkernel, Rich Format, Vision, Playbooks & Web Admin (Phases 4–6)

| Capability | Description |
| --- | --- |
| **Cordis Plugin Microkernel** | Built-in plugins (`channel-telegram`, `playbooks-builtin`, `web-admin`) run inside a `cordis` kernel compiled into the single binary, with safe runtime start/stop and LIFO cleanup of timers and listeners. |
| **Rich Formatting & Vision** | Zero-dependency Markdown → Telegram HTML compiler with CJK-width adaptive tables (auto-folds >20 rows with an in-memory `.md` attachment), `<tg-time>` local timestamps, `<tg-emoji>`, private-chat streaming drafts, RBAC-verified action buttons, and 4-protocol multimodal image understanding (up to 8 Telegram and web images per turn, 4 MB each, in memory). |
| **Secrets Vault & Read-Only Playbooks** | `SECRET_ENCRYPTION_KEY` lives only in `.env` (never written to `/data`). Secrets are encrypted with AES-256-GCM + AAD and are strictly write-only. Built-in protocol-level read-only connectors (`GET`/`HEAD` & GraphQL `query` only) power two-phase atomic Playbooks, exposed as task templates (ask the bot "what templates are there?" or create a job from the Web Admin): `github-security-watch` (full-pagination star delta table, permanent exclusions, explicit coverage gaps, 4-state Dependabot triage) and `http-json-watch`. |
| **Embedded Web Admin Console** | Zero-CDN Svelte 5 management console compiled into the binary and **off by default**. Binds to `127.0.0.1:8787` by default (non-loopback requires `ADMIN_WEB_TRUST_PROXY_BIND=true`), protected by constant-time token/password auth, `HttpOnly + SameSite=Strict` cookies, CSRF checks, strict CSP, and 5-failure/15m IP lockout. Includes 6 monochrome light/dark sections: Status, Models (slots + multi-model catalog & overrides), Chats & Memory (global/chat memory with auto-consolidation badges, L1 summary edit/clear, persona, ACL), Automation (scheduled jobs with scheduled/paused/blocked status, dry-run preview, and in-place template parameter editing), Plugins & Templates (Cordis plugins with hot on/off, config editing even while off, live contributions, and creating jobs from the registered templates), and System (write-only Secrets Vault). |
| **Plugin SDK** | Add your own tools, task templates, background loops and per-chat storage as extension plugins compiled into the binary. Plugins import only `@tgseek/sdk`, start disabled, and follow the same permission checks, chat isolation, read-only network access and write-only credentials as built-in code. Turn them on and configure them in Web Admin → System. See [docs/plugin-sdk.md](docs/plugin-sdk.md). |

---

## Security & Privacy Model

Authorization never relies on prompt wording — it is enforced in code at three hard boundaries:

1. **Inbound Gate**: Private chats without `chat` capability are silently dropped before database writes or LLM calls.
2. **Tool Pruning**: The model only sees tools the caller is authorized to use.
3. **Executor Re-Verification**: Every tool call re-checks permissions against trusted context; `chat_id` and `scope_key` are injected by the executor (model-supplied overrides are stripped); moderation tools cannot target the owner, the bot itself, or group admins.

`system` capability is hardcoded exclusively to `OWNER_TG_ID`. Sensitive `sys_*` tools (keys, providers, cross-chat inspection) are restricted to the owner's DM; non-sensitive `sys_persona_update` and owner global memory work in both groups and DMs.

### Server Privacy Guard

- **Outbound Proxy (`WEB_PROXY`)**: Route web fetches, RSS/web pushes, and read-only Playbook connectors through `socks5h://`, `socks5://`, or `http(s)://` (e.g., the commented [warpsocks](https://github.com/DejavuMoe/warpsocks) service in `compose.yaml`). Fails closed — if the proxy is unreachable, requests fail rather than falling back to direct egress. Telegram Bot API and LLM calls never use `WEB_PROXY`.
- **Direct-Access Gate**: Without `WEB_PROXY`, only the owner can trigger direct outbound web fetches (`WEB_DIRECT_ACCESS=owner`).
- **Outbound Redaction**: The server's public IPv4/IPv6 (IPv6 by `/64`), local interface addresses, and `SENSITIVE_VALUES` are redacted before leaving any chat other than the owner's DM (including obfuscated variants like `1[.]2[.]3[.]4`). Bot tokens, API keys, and vault secrets are redacted everywhere.

---

## Quick Start

### 1. Prepare the Telegram Bot

In [@BotFather](https://t.me/BotFather):

- Create a bot and copy the Bot Token.
- Disable **Group Privacy** (`Bot Settings → Group Privacy → Turn off`) so the bot can read normal group messages.
- Add the bot to your group as an admin with **Delete messages**, **Ban users** (required for mute/curfew), and **Invite users** (required for join-request approval).
- For channel digests or publishing, add the bot to the channel as an admin with **Post messages**.

### 2. Configure & Launch (Docker Compose)

No need to clone the repository:

```bash
mkdir tgseek && cd tgseek
curl -fsSLO https://raw.githubusercontent.com/DejavuMoe/tgseek/master/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/DejavuMoe/tgseek/master/.env.example
# Edit .env: set TG_BOT_TOKEN, OWNER_TG_ID, OPENCODE_GO_API_KEY, OPENCODE_GO_DEFAULT_MODEL
mkdir -p ./data && sudo chown 65532:65532 ./data
TGSEEK_VERSION=v0.3.3 docker compose up -d
docker compose logs -f
```

`OPENCODE_GO_API_KEY` / `LLM_API_KEY` and the default model only seed the database on first boot. All subsequent provider and slot changes happen live in the owner's DM (or Web Admin) without rebuilding.

Without Docker, download `tgseek-vX.Y.Z-linux-{x64,arm64}.tar.gz` (plus `SHA256SUMS`) from [Releases](https://github.com/DejavuMoe/tgseek/releases) and run `DATA_DIR=./data ./tgseek` next to your `.env`.

### 3. Talk to the Bot

DM the bot as the owner (only the owner has DM access by default):

- *"Test opencode-go's kimi-k3 and list available models"*
- *"Switch the chat slot to opencode-go `<model-id>`"* (runs a two-step probe before switching)
- *"Show system status and 7-day token usage"*
- *"Add provider deepseek with key sk-…"*
- *"Grant chat and mod to group admins in chat:-100123456"*
- *"Send yesterday's digest of @mychannel every day at 22:00 to MyGroup"*

---

## Upgrading

```bash
cp -a ./data ./data.bak-$(date +%Y%m%d)
TGSEEK_VERSION=v0.3.3 docker compose pull
TGSEEK_VERSION=v0.3.3 docker compose up -d
docker compose logs tgseek | grep '"database ready"'
```

SQLite migrations run automatically at startup and are strictly additive. If the database schema is newer than the binary, startup refuses to run to prevent corruption — restore your `./data` backup before rolling back to an older version. See [CHANGELOG.md](CHANGELOG.md) for per-release upgrade notes. Before upgrading, read each release's **Configuration Changes** section: it lists every changed line of `compose.yaml` and `.env.example` (or says there are none), so you know what to copy into your own files.

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TG_BOT_TOKEN` | Yes | — | Bot token from BotFather |
| `OWNER_TG_ID` | Yes | — | Immutable numeric Telegram ID of the owner |
| `OPENCODE_GO_API_KEY` | First boot¹ | — | Seed provider API key |
| `OPENCODE_GO_DEFAULT_MODEL` | First boot¹ | — | Initial model for all 4 slots (`chat`/`guard`/`digest`/`planner`) |
| `OPENCODE_GO_PROTOCOL` | No | `openai` | `openai` / `openai-responses` / `anthropic` / `gemini` |
| `OPENCODE_GO_BASE_URL` | No | Official endpoint | Override seed provider base URL |
| `LLM_PRESET` | No | — | Cold-start preset: `opencode-go`, `openai`, `openai-responses`, `anthropic`, `gemini`, `openrouter`, `deepseek`, `xai`, `groq`, `ollama` |
| `LLM_API_KEY` / `LLM_DEFAULT_MODEL` | First boot¹ | — | Generic seed API key and model (takes precedence over `OPENCODE_GO_*`) |
| `LLM_PROVIDER_ID` / `LLM_PROTOCOL` / `LLM_BASE_URL` | No | From preset | Override seed provider id, protocol, or base URL |
| `RATE_LIMIT_CHAT_PER_MIN` | No | `20` | Max triggers per group per minute (owner exempt; `0` disables) |
| `RATE_LIMIT_USER_PER_MIN` | No | `8` | Max triggers per user per minute across groups (owner exempt; `0` disables) |
| `TG_API_ROOT` | No | `https://api.telegram.org` | Self-hosted Bot API Server URL |
| `DATA_DIR` | No | `/data` | Directory storing `bot.sqlite` and `.heartbeat` |
| `TZ` | No | `Asia/Shanghai` | IANA timezone for quiet hours, scheduled jobs, and daily maintenance |
| `LOG_LEVEL` | No | `info` | `debug` / `info` / `warn` / `error` (JSON lines, secrets redacted) |
| `WEB_PROXY` | No | — | Outbound proxy for web fetches & playbooks: `socks5h://` (recommended), `socks5://`, `http(s)://` |
| `WEB_DIRECT_ACCESS` | No | `owner` | Who can trigger direct web fetches when no proxy is set: `owner` / `all` / `none` |
| `SENSITIVE_VALUES` | No | — | Comma-separated extra values (IPs, domains, hostnames; ≥4 chars) hidden outside owner DM |
| `DETECT_PUBLIC_IP` | No | `true` | Auto-detect and redact server public IPv4/IPv6 at startup and every 6 hours |
| `SECRET_ENCRYPTION_KEY` | No | — | Master encryption key for the Secrets Vault (kept in `.env` only, never written to `/data`) |
| `ADMIN_WEB_ENABLED` | No | `false` | Enable the embedded Web Admin Console |
| `ADMIN_WEB_BIND` / `ADMIN_WEB_PORT` | No | `127.0.0.1` / `8787` | Web Admin bind address & port (in Docker, bind `0.0.0.0` with `ADMIN_WEB_TRUST_PROXY_BIND=true` and publish only `127.0.0.1:8787:8787`) |
| `ADMIN_WEB_TRUST_PROXY_BIND` | No | `false` | Explicit acknowledgement when binding non-loopback behind a reverse proxy or host loopback port mapping |
| `ADMIN_AUTH_TOKEN` / `ADMIN_PASSWORD_HASH` | If Web Admin enabled | — | Static bearer/login token or `Bun.password.hash` for Web Admin login |

¹ Required only when the database has no providers yet. For `ollama`, use a container-reachable base URL rather than `localhost`.

### Using the `warpsocks` Proxy

Uncomment the `warpsocks` service (and `depends_on`) in `compose.yaml`, run `mkdir -p ./warpsocks`, add `WEB_PROXY=socks5h://warpsocks:1080` to `.env`, and run `docker compose up -d`. Initial WARP registration takes a few seconds (transient `web proxy not reachable yet` logs are normal) before `web proxy ready` (`"warp":"on"`) appears.

---

## Versioning & Images

Git tags, GitHub Releases, container tags, and `tgseek --version` all share `vX.Y.Z` (CI verifies tag parity with `package.json`).

| Tag | Meaning |
| --- | --- |
| `v0.3.3` | Immutable release tag (recommended for production) |
| `v0.3` | Latest patch on that minor line |
| `latest` | Latest stable release |
| `edge` | Latest build from `master` (unreleased) |
| `sha-<commit>` | Exact commit build |

---

## Operations

- **Backup & Migration**: All state lives in `./data/bot.sqlite`. Copy `./data` to back up or migrate.
- **Graceful Shutdown**: Runs as PID 1 and handles `SIGTERM`/`SIGINT` (stops polling, waits up to 10s for in-flight turns, checkpoints WAL, closes SQLite).
- **Healthcheck**: `HEALTHCHECK` runs `/app/tgseek --healthcheck` against `/data/.heartbeat` (refreshed only while polling is active).
- **Retention**: Messages are retained for 30 days (cleaned daily after 04:00); task runs for 90 days; long-term memories and scheduled jobs are retained permanently.
- **Acceptance Testing**: Follow [docs/manual-test.md](docs/manual-test.md) after deploying to a VPS.

---

## Development

Toolchain versions are pinned in `mise.toml` (Bun `1.4.5`, pnpm `12.26.0`, Node.js `26.14.0` dev-only):

```bash
mise trust && mise install
pnpm install
pnpm run typecheck
pnpm test                         # bun test
DATA_DIR=./data pnpm run dev      # requires .env
pnpm run build                    # compile single binary -> ./dist/tgseek
pnpm run smoke                    # Linux + Docker: end-to-end Distroless smoke test
```

To cut a release: set `version` in `package.json`, turn `[Unreleased]` in both changelogs into `## [vX.Y.Z] - date` (Added / Changed / Fixed / Configuration Changes / Upgrade Notes), run `pnpm run release:check`, commit, and push the `vX.Y.Z` tag. **Configuration Changes** must cover `compose.yaml` and `.env.example`: "No changes", or every changed line in a `diff` block. The tag build runs the same check against the previous tag and stops before publishing if it fails.

Import declarative JSON plugins and task templates through Web Admin. Use a direct HTTPS URL when the file or pasted JSON would exceed the 64 KiB request limit. The marketplace starts with the official catalog enabled and verifies each downloaded manifest against its SHA-256 digest. Imported manifests live under `DATA_DIR` and can be exported or removed from Web Admin.

For compiled extensions, use `src/plugins/extensions/<id>/` and register them in `src/plugins/extensions.ts`. See [the plugin SDK guide](docs/plugin-sdk.md).

See [AGENTS.md](AGENTS.md) for engineering invariants, [docs/spec.md](docs/spec.md) for architecture details, [docs/roadmap.md](docs/roadmap.md) for current milestone status, and [CHANGELOG.md](CHANGELOG.md) for release history.

## License

[Apache License 2.0](LICENSE)

### Optional MCP tools

Configure a Streamable HTTP MCP server in Web Admin. New servers start disabled and default to the owner's DM and `system` capability. The Vault grants access to an authentication credential only through the matching `mcp:<id>` consumer. Grant write access individually and enable `TGSEEK_ALLOW_DANGEROUS_PLUGINS=true` for destructive tools, which remain restricted to the owner's DM.

To add the Python and Bash sidecar, enable the commented service and network sections in `compose.yaml`. Provide `SANDBOX_AUTH_TOKEN` in the shell running Compose, store the same token in the Vault, and configure `http://tgseek-sandbox:8788/mcp` with private-network access enabled. The sidecar requires a Linux kernel with Landlock ABI 3 or newer and runs scripts without network access. `bash_exec` also requires an explicit write opt-in.
