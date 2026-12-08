# tgseek

English | [简体中文](README.zh-CN.md)

A security-first group AI assistant and 24/7 automation bot: AI-generated join verification, natural-language moderation, scoped permissions (RBAC), tiered memory, group/channel digests, scheduled jobs, read-only Secrets Vault & deterministic Playbooks, and an embedded Web Admin Console where everything is configured.

- **Runtime**: TypeScript + Bun (`bun build --target=bun` bundle) + `bun:sqlite` (WAL)
- **Container**: `ghcr.io/dejavumoe/tgseek` (`linux/amd64` + `linux/arm64`) on `debian:13-slim`, running as the non-root user `tgseek` (`10001:10001`) with a read-only root filesystem and no capabilities
- **Toolchain**: Managed by pnpm and pinned in `mise.toml` via [mise](https://mise.jdx.dev/) (shared across local dev, CI, and Docker builds)
- **LLM Gateway**: First-class [OpenCode Go](https://opencode.ai/docs/go/) support plus any OpenAI (Chat Completions / Responses), Anthropic, or Gemini compatible provider — hot-swappable at runtime with built-in provider presets and multimodal vision
- **Runtime Dependencies**: Strictly 3 pure JS/TS packages (`zod`, `croner`, `cordis`) — no ORM, no native `.node` addons

> **v0.4.0 is in development.** It is a clean break from v0.3.x: configuration moved from `.env` into the Web Admin Console, the database starts from a fresh schema, and the core no longer contains any platform code. The core starts with no channel and no model provider; chat platforms (Telegram first) connect as channel plugins. The plugin engine that loads them is in place; the Telegram plugin itself arrives in a later v0.4.0 milestone. Sections below that describe chat features apply once a channel is connected. For a working Telegram bot today, use [v0.3.3](https://github.com/DejavuMoe/tgseek/releases/tag/v0.3.3).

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
| **Rate Limiting** | Sliding-window rate limits (default 20 triggers/min per group, 8/min per user; owner exempt). |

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
| **Cordis Plugin Microkernel** | Plugins run inside a `cordis` kernel and are installed, switched on and off, reconfigured, upgraded and removed while the service runs; their tools, timers and channels are cleaned up when they stop. The core holds no platform code: a chat platform is a channel driver plugin, and one driver can run several bot accounts as separate instances. |
| **Rich Formatting & Vision** | Zero-dependency Markdown → Telegram HTML compiler with CJK-width adaptive tables (auto-folds >20 rows with an in-memory `.md` attachment), `<tg-time>` local timestamps, `<tg-emoji>`, private-chat streaming drafts, RBAC-verified action buttons, and 4-protocol multimodal image understanding (up to 8 Telegram and web images per turn, 4 MB each, in memory). |
| **Secrets Vault & Read-Only Playbooks** | The master key is generated on first start in `<DATA_DIR>/.secret_key` (mode `0600`); the vault, TOTP secrets and session signing each use their own HKDF-SHA256 subkey. Secrets are encrypted with AES-256-GCM + AAD, are strictly write-only, and are released only to the consumers they name (`channel:<id>`, `plugin:<id>`, `mcp:<id>`, `template:<id>`, `tool:<name>`). Built-in protocol-level read-only connectors (`GET`/`HEAD` & GraphQL `query` only) power two-phase atomic Playbooks, exposed as task templates (ask the bot "what templates are there?" or create a job from the Web Admin): `github-security-watch` (full-pagination star delta table, permanent exclusions, explicit coverage gaps, 4-state Dependabot triage) and `http-json-watch`. |
| **Embedded Web Admin Console** | Zero-CDN Svelte 5 management console, **always on**: it is where the service is configured. First start prints a one-time `ADMIN_AUTH_TOKEN`; until a username and password are set, every other request answers `403 ADMIN_SETUP_REQUIRED`. Sign-in is username + password with optional TOTP (pure TypeScript, RFC 6238) and one-time recovery codes, protected by `HttpOnly + SameSite=Strict` cookies, CSRF checks, strict CSP, and 5-failure/15m IP lockout. Seven sections in a dashboard-and-drawer layout with light/dark themes, six accent colours and a one-click English/Chinese toggle: Dashboard (first-run checklist, channel health, usage), Channels (multi-instance management, owner pairing), Models (slots, providers, per-model overrides), Agent & RBAC (persona layers, skills, memory, grant matrix, join verification), Extensions (plugin store, installed plugins, MCP servers), Automation (jobs, dry runs, template wizard) and System & Security (account and authenticator, write-only credential vault, network egress, privacy redaction, model playground). A live-log terminal docks under every page. |
| **Multi-Channel Manager** | Run several bot accounts and platforms side by side: each channel instance has its own settings (checked against the driver's schema), secrets, proxy mode and live status, and is started, stopped or restarted on its own. Platforms reach an instance at `/webhooks/channel/<id>` or `/ws/channel/<id>` (WebSocket). |
| **Three-Layer Persona & Skills** | The persona is three short layers (identity & style, operating rules, owner preferences) with optional per-chat overrides; the default is a plain, direct assistant with no character. Skills are `SKILL.md` files (written in the console, imported from HTTPS or dropped into the data directory) switched on globally or per chat; the bot sees a short list and reads a skill in full only when it is relevant. |
| **MCP, Egress Routing, Live Logs & Playground** | MCP servers over Streamable HTTP, legacy SSE or stdio (`bunx`/`npx`/`uvx` child processes in their own work directory), with per-tool read/write/destructive switches. Proxy changes apply without a restart, with separate policies for web & plugins, model providers and channels. A live, redacted log stream and a model playground (persona, skills and mock tools) are built into the console. |
| **Plugins & Plugin Store** | Add tools, task templates, background loops, per-chat storage and chat platforms as plugins built on `@tgseek/sdk`. A plugin is one ES module file installed from the plugin store, from two HTTPS links or by upload, with no rebuild and no restart. Each plugin declares a risk level and six kinds of permission (channel, tools, storage, network, secrets, automation); you review and approve them before it is installed, and again when an upgrade asks for more. Files are verified by SHA-256, new plugins start switched off, and anything outside the approved permissions is refused. See [docs/plugin-sdk.md](docs/plugin-sdk.md). |

---

## Security & Privacy Model

Authorization never relies on prompt wording — it is enforced in code at three hard boundaries:

1. **Inbound Gate**: Private chats without `chat` capability are silently dropped before database writes or LLM calls.
2. **Tool Pruning**: The model only sees tools the caller is authorized to use.
3. **Executor Re-Verification**: Every tool call re-checks permissions against trusted context; `chat_id` and `scope_key` are injected by the executor (model-supplied overrides are stripped); moderation tools cannot target the owner, the bot itself, or group admins.

`system` capability belongs only to owners: identities paired per channel instance with a one-time code issued in the Web Admin Console. It is never stored as a grantable permission. Sensitive `sys_*` tools (keys, providers, cross-chat inspection) are restricted to the owner's DM; non-sensitive `sys_persona_update` and owner global memory work in both groups and DMs.

### Server Privacy Guard

- **Outbound Proxy (runtime setting)**: Route web fetches, RSS/web pushes, and read-only Playbook connectors through `socks5h://`, `socks5://`, or `http(s)://` (e.g., the commented [warpsocks](https://github.com/DejavuMoe/warpsocks) service in `compose.yaml`). Fails closed — if the proxy is unreachable, requests fail rather than falling back to direct egress. Saving the proxy applies it at once. Separate egress policies (`inherit` / `proxy` / `direct`) cover web & plugins, model providers (direct by default, overridable per provider) and channels (overridable per instance).
- **Direct-Access Gate**: Without a web proxy, only an owner can trigger direct outbound web fetches by default (runtime setting: `owner` / `all` / `none`).
- **Outbound Redaction**: The server's public IPv4/IPv6 (IPv6 by `/64`), local interface addresses, and the sensitive values listed in the runtime settings are redacted before leaving any chat other than the owner's DM (including obfuscated variants like `1[.]2[.]3[.]4`). Bot tokens, API keys, and vault secrets are redacted everywhere.

---

## Quick Start

### 1. Launch (Docker Compose)

No need to clone the repository, and nothing to fill in before the first start:

```bash
mkdir tgseek && cd tgseek
curl -fsSLO https://raw.githubusercontent.com/DejavuMoe/tgseek/master/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/DejavuMoe/tgseek/master/.env.example
mkdir -p ./data && sudo chown 10001:10001 ./data
docker compose up -d
docker compose logs tgseek
```

The service starts with no channel and no model provider. The Web Admin Console is always on and is published on `127.0.0.1:8787` by default.

### 2. Finish the Admin Setup

The first start prints a one-time token to the container log:

```text
  ADMIN_AUTH_TOKEN: <token>
```

Open `http://127.0.0.1:8787` (or your reverse proxy), sign in with the token, then choose a username and password. An authenticator app (TOTP) with recovery codes is optional and can be turned on later.

- The token is printed **once**. Restarts never print it again, and it stops working when the setup is finished.
- Until the setup is finished, the console answers every other request with `403 ADMIN_SETUP_REQUIRED`.
- Lost the token or locked out? Run `docker compose exec tgseek bun run /app/dist/index.js --reset-admin`. It prints a new token, signs every session out and asks for the setup again. Channels, secrets and chat data are kept.

The first start also creates the master key file `./data/.secret_key` (mode `0600`). It encrypts stored secrets, so **back it up together with the database**: without it, encrypted data cannot be read and the service refuses to start rather than create a new key.

### 3. Configure in the Console

Add a model provider and assign the model slots, review the runtime settings (rate limits, web proxy, log level), and pair an owner once a channel is connected. Model providers and slots can also be managed in the owner's direct chat:

- *"Test opencode-go's kimi-k3 and list available models"*
- *"Switch the chat slot to opencode-go `<model-id>`"* (runs a two-step probe before switching)
- *"Show system status and 7-day token usage"*
- *"Add provider deepseek with key sk-…"*
- *"Grant chat and mod to the group admins of MyGroup"*
- *"Send yesterday's digest of @mychannel every day at 22:00 to MyGroup"*

---

## Upgrading

**From v0.3.x to v0.4.0 there is no upgrade path.** v0.4.0 does not read v0.3.x `.env` settings or databases: keep your old `./data` as a backup and start from an empty directory owned by `10001:10001`.

Between v0.4.x releases:

```bash
cp -a ./data ./data.bak-$(date +%Y%m%d)
docker compose pull
docker compose up -d
docker compose logs tgseek | grep '"database ready"'
```

SQLite migrations run automatically at startup and are strictly additive. If the database schema is newer than the binary, startup refuses to run to prevent corruption — restore your `./data` backup before rolling back to an older version. See [CHANGELOG.md](CHANGELOG.md) for per-release upgrade notes. Before upgrading, read each release's **Configuration Changes** section: it lists every changed line of `compose.yaml` and `.env.example` (or says there are none), so you know what to copy into your own files.

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `TZ` | `Asia/Shanghai` | IANA timezone for quiet hours, scheduled jobs, and daily maintenance |
| `ADMIN_WEB_BIND` | `0.0.0.0` | Address the Web Admin Console listens on |
| `ADMIN_WEB_PORT` | `8787` | Port the Web Admin Console listens on |
| `ADMIN_WEB_TRUST_PROXY_BIND` | `true` | Acknowledges that a non-loopback bind sits behind a reverse proxy or a host-loopback port mapping. With `false`, a non-loopback `ADMIN_WEB_BIND` stops the start |
| `DATA_DIR` | `/data` | Where `tgseek.sqlite` and `.secret_key` live (set by the image; change it only outside Docker) |

These are the only variables the service reads. `TGSEEK_VERSION` in `.env.example` is used by `compose.yaml` to pick the image tag. Everything else (model providers, rate limits, web proxy, direct web access, sensitive values, log level, secrets) is configured in the Web Admin Console and stored in the database. Variables from v0.3.x such as `TG_BOT_TOKEN`, `OWNER_TG_ID`, `LLM_*`, `WEB_PROXY`, `SECRET_ENCRYPTION_KEY` and `ADMIN_AUTH_TOKEN` are ignored.

The console is reachable by anyone who can reach its port. Keep it on host loopback (the `compose.yaml` default) or behind a TLS-terminating reverse proxy.

### Using the `warpsocks` Proxy

Uncomment the `warpsocks` service (and `depends_on`) in `compose.yaml`, run `mkdir -p ./warpsocks` and `docker compose up -d`, then set the web proxy to `socks5h://warpsocks:1080` in the Web Admin Console (it applies without a restart). Initial WARP registration takes a few seconds (transient `web proxy not reachable yet` logs are normal) before `web proxy ready` (`"warp":"on"`) appears. With a proxy configured, web fetches and read-only connectors never fall back to a direct connection.

---

## Versioning & Images

Git tags, GitHub Releases, container tags, and `tgseek --version` all share `vX.Y.Z` (CI verifies tag parity with `package.json`).

| Tag | Meaning |
| --- | --- |
| `vX.Y.Z` | Immutable release tag (recommended for production) |
| `vX.Y` | Latest patch on that minor line |
| `latest` | Latest stable release |
| `edge` | Latest build from `master` (unreleased) |
| `sha-<commit>` | Exact commit build |

---

## Operations

- **Backup & Migration**: All state lives in `./data`: the database `tgseek.sqlite` and the master key file `.secret_key`. Copy the whole directory to back up or migrate; the database is unreadable without its key file.
- **Graceful Shutdown**: Runs as PID 1 and handles `SIGTERM`/`SIGINT` (stops channels, waits up to 10s for in-flight turns, checkpoints WAL, closes SQLite).
- **Healthcheck**: `HEALTHCHECK` runs `bun run /app/dist/index.js --healthcheck`, which probes `http://127.0.0.1:<ADMIN_WEB_PORT>/api/healthz`. The endpoint needs no sign-in and returns `{ ok, version, setupRequired }`.
- **Admin Reset**: `--reset-admin` prints a new one-time token, signs every session out and forces the setup again; other data is kept.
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
DATA_DIR=./data pnpm run dev      # no .env needed; prints the setup token on first start
pnpm run build                    # Bun bundle -> ./dist/index.js
pnpm run smoke                    # Linux + Docker: end-to-end container smoke test
```

To cut a release: set `version` in `package.json`, turn `[Unreleased]` in both changelogs into `## [vX.Y.Z] - date` (Added / Changed / Fixed / Configuration Changes / Upgrade Notes), run `pnpm run release:check`, commit, and push the `vX.Y.Z` tag. **Configuration Changes** must cover `compose.yaml` and `.env.example`: "No changes", or every changed line in a `diff` block. The tag build runs the same check against the previous tag and stops before publishing if it fails.

Plugins are installed in Web Admin → Plugins & Templates: from the plugin store (the official source is on by default; you can add your own), from two HTTPS links, or by uploading `manifest.json` and the built `.mjs` file. Every download is verified against its SHA-256, and you approve the plugin's permissions before it is installed. Installed plugins live in `<DATA_DIR>/plugins`. To write one, see [the plugin SDK guide](docs/plugin-sdk.md).

See [AGENTS.md](AGENTS.md) for engineering invariants, [docs/spec.md](docs/spec.md) for architecture details, [docs/roadmap.md](docs/roadmap.md) for current milestone status, and [CHANGELOG.md](CHANGELOG.md) for release history.

## License

[Apache License 2.0](LICENSE)

### Optional MCP tools

Configure an MCP server in Web Admin: Streamable HTTP, legacy HTTP+SSE, or a local stdio server started with `bunx`, `npx`, `uvx`, `bun`, `node`, `uv` or `python3` (no shell; it runs in `<DATA_DIR>/mcp-work/<id>` with a minimal environment, and vault secrets can be passed as environment variables). New servers start disabled and default to the owner's DM and `system` capability. Each tool can be switched off, and write or destructive use is granted per tool. The Vault grants access to an authentication credential only through the matching `mcp:<id>` consumer. Grant write access individually and turn on "allow high-risk MCP tools" in the runtime settings for destructive tools, which remain restricted to the owner's DM.
