# tgseek

English | [简体中文](README.zh-CN.md)

A self-hosted personal assistant that learns and evolves with use; conversations and memory are isolated per person and per conversation. Connect **Telegram, Discord, Feishu / Lark, Slack, QQ (OneBot v11), WeCom and personal WeChat (ClawBot, private chats only)** through channel plugins.

- **Runtime**: TypeScript on Bun (`bun build --target=bun` bundle) with `bun:sqlite` (WAL). Three runtime dependencies: `zod`, `croner`, `cordis`.
- **Container**: `ghcr.io/dejavumoe/tgseek` (`linux/amd64`, `linux/arm64`) on `debian:13-slim`, running as the non-root user `tgseek` (`10001:10001`) with a read-only root filesystem, no capabilities and `no-new-privileges`.
- **Platform-agnostic core**: the core contains no chat platform code. Every platform is a channel plugin installed at runtime from the plugin store; one plugin can run several bot accounts as separate channel instances.
- **Model gateway**: OpenAI Chat Completions and Responses, Anthropic and Gemini protocols, ten provider presets (first-class [OpenCode Go](https://opencode.ai/docs/go/)), free fallback chain, multimodal vision and optional speech-to-text, text-to-speech, image, music, video and embedding slots.
- **Toolchain**: pnpm, with versions pinned in `mise.toml` through [mise](https://mise.jdx.dev/) for development, CI and image builds.

See the [Documentation Hub](docs/README.md), the [Engineering Specification](docs/spec.md) and the [Roadmap](docs/roadmap.md). AI coding agents start with [AGENTS.md](AGENTS.md).

---

## Highlights

| | |
| --- | --- |
| **Zero-config start** | Nothing to fill in before the first start: no bot token, no model key. The service boots with zero channels and zero providers, prints a one-time admin token, and everything else is set up in the console. |
| **Hardened by default** | Admin sign-in with username + password and optional TOTP (RFC 6238, recovery codes), CSRF, strict CSP, a sign-in lockout per browser that a stranger behind the same proxy cannot trigger for you, an optional list of allowed host names. A master key file (`.secret_key`, `0600`) seals the write-only credential vault; startup fails closed if it is missing. |
| **Seven official channels** | Telegram, Discord, Feishu / Lark, Slack, OneBot v11 (QQ via NapCat, Lagrange, LLOneBot, go-cqhttp), WeCom (企业微信), and Personal WeChat (微信 ClawBot via official iLink QR binding), each with streaming or its closest fallback, buttons (or numbered replies), and platform-supported moderation. |
| **[Models, costs and daily budgets](docs/guide/models.md)** | Choose a model for one group, add backups per slot and cap each member’s daily usage. |
| **Runtime plugin store** | Plugins are ES module bundles from the official marketplace ([`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins), branch `master`, MIT), your own sources, two HTTPS links or an upload. SHA-256 verified, permissions reviewed and approved before install, installed switched off, hot-upgraded without a restart. You choose the conversations each plugin runs in; a plugin that reads messages starts off everywhere. |
| **Plugins that do real work** | A plugin can add tools and slash commands, react to messages, joins and reactions, put buttons under its messages, call a model within a daily budget of its own, read recent history, save facts you can undo, ship a skill, offer a web search backend or keep the knowledge base in step with a website, a GitHub repository or Notion ([`kb-sync`](docs/guide/kb-sync.md)). Write your own with `bun create tgseek-plugin` and [`@tgseek/sdk`](docs/plugin-sdk.md). |
| **Slash commands** | `/help`, `/me`, `/learned`, `/forget me`, `/new`, `/retry`, `/skill` and `/stop` work on every platform, `/usage` shows an owner the last day's model use, `/model` lets an owner pick, in their direct chat, which of the configured models that chat answers with, `/think` sets the reasoning effort of that chat, next to the commands plugins add. A command runs no model, except `/retry`, which runs your last request again, and `/skill` with a request. |
| **Zero-Trust Prompting** | Authorization is enforced in code at three gates (inbound gate, tool pruning, executor re-check), never by prompt wording. Owners are bound per channel instance by a one-time pairing code. |
| **Skills, MCP & Sandbox** | `SKILL.md` skills installed one-click from the marketplace or edited in the console (enabled globally or per chat). MCP servers over Streamable HTTP, legacy SSE or stdio (`bunx` / `npx` / `uvx`), with per-tool enable, write and destructive switches. Optional **assistant sandbox** (off by default, tiered presets) for running real shell commands and workspace files inside `<DATA_DIR>/sandbox` with scrubbed env, timeouts and output redaction: owners in private chats or anywhere, and members an owner granted the `code` capability in their own Landlock-confined workspace. Tools an owner installs into the shared toolbox (`uv`, `npm -g`, browsers, and Debian packages without root through `tgseek-pkg`, signature-checked, with a size cap and a console panel) are found by name and stay across restarts, every command has process, CPU and memory limits, and its network follows the web proxy without ever seeing the proxy's credentials; members can be limited to a list of hosts such as a package index. Generated charts, audio, video, PDFs and CSV reports go back to the chat as native media, and files users send (text, code, CSV, PDF) can be read or processed there. An owner can run jobs of up to an hour (a large download, a build), every command, job and file sent is recorded for 30 days (**Sandbox activity**, `sandbox_history`), and the sandbox's limits and what it does not protect are in the [sandbox guide](docs/guide/sandbox.md). |
| **Egress control** | A web proxy that applies without a restart, with per-domain routing for web & plugins, model providers and channels, and per-provider / per-instance overrides. Traffic that should use the proxy fails closed. |

---

## Features

### Community assistant

| Capability | Description |
| --- | --- |
| **AI join verification** | New members are muted (or asked privately for join requests) and answer a short question; questions come from an AI-written library that accumulates and is reused (once full it costs no tokens; the owner can have it extended or rotated), with a local fallback bank, so join bursts never wait for a model. Wrong answers or a timeout remove or decline the member. Per-chat switch and timeout in the console. |
| **Natural-language moderation** | Reply to a spammer with *"mute him for a day and delete his recent messages"*: the bot resolves the target and acts in one turn. Owners, the bot itself and chat admins can never be targeted. A group can also let members ask to be muted themselves (a "mute me" game) without giving anyone moderator rights. Each platform maps mute, ban, kick, delete and lock to what it supports. |
| **Scoped permissions (RBAC)** | Six capabilities (`chat`, `mod`, `acl`, `task`, `code`, `system`) granted per scope (`global`, a chat, a channel, a private chat) to users, chat admins or everyone, in plain language or in the console's grant matrix. `system` belongs to owners only; `code` (use of the isolated sandbox) can be granted, but only by an owner. |
| **[First-post spam review](docs/guide/moderation.md)** | Each group can check the first three messages per member without a wake word. Off by default. Log, delete, or delete and permanently ban high-confidence spam. |
| **[Group rules without a model](docs/guide/access.md#group-rules)** | Per group: flood control, locks on links, forwards, stickers, media and commands for other bots, a blocklist, a welcome that removes itself, `@admin`, a raid switch, and on Telegram service messages, posts sent as a channel and the pins of the linked channel. Decided by code, so they cost no tokens; owners and admins are never touched, and every action is in a log. |
| **[Group self-service and delegation](docs/guide/access.md)** | Let members mute themselves, leave, delete their own messages or set public reminders. Give a helper a single moderation tool with a limit on mute duration or message age. Optionally let members ask the moderators to pin, delete or mute; nothing runs until a moderator presses **Approve**. |
| **Layered memory & self-learning** | Each layer has one owner and one place: owner global rules (up to 10); a **profile per person** holding only what they said about themselves (how to address and answer them follows them into every group, the rest stays in their direct chat, and nobody else's turn receives it); long-term memory isolated per conversation; short standing notes (`MEMORY.md`, `USER.md`, `LESSONS.md`); **episodes** of earlier work the bot can look up ("what did you find last week?"), private to the person who asked; a session transcript that lets follow-ups reuse earlier tool results; and a context budget with automatic compaction. Recall uses words and, with an embedding model, meaning, and stays quiet when nothing is relevant. Facts and preferences are extracted after each turn, a newer fact replaces the old one, and anything replaced, merged or archived can be **restored for 30 days**. |
| **Learning & evolution** | The bot notices how an answer landed (a correction in the next message, a 👍 or 👎 on its reply, a repeated request, a tool error) and keeps what is worth keeping as **lessons** that later turns receive when they fit. Who can teach what is fixed in code: an owner everywhere, a moderator for that conversation, a member only how to answer *them* there; web pages, files and tool results teach nothing. Goals, scheduled agent jobs and background tasks can teach too, under the authority their creator still holds (checked again when it is learned, every proposal waiting for confirmation; a run started by an event teaches nothing). Each lesson keeps a record of how often it was carried, praised or corrected. A repeated multi-step task becomes a **skill** draft (a skill may carry script files that run read-only in the sandbox), a corrected skill proposes a revision, an unused or failing one is switched off. Every learned change is listed under **Agent & RBAC → Learning** with its evidence and an **Undo**; each kind can be automatic, ask-first or off, under a daily token budget. See the [learning guide](docs/guide/learning.md). |
| **Knowledge base with sources** | Import Markdown, text, HTML, CSV, JSON, DOCX and PDF files or a web page in the console or by sending them to the bot. Everything is stored as Markdown, split into passages and searched by words and meaning. Questions get the relevant passages automatically and answers **cite their sources**. Per-conversation **strict mode** answers only from the knowledge base, for FAQ and support groups. The owner can share global documents with chosen conversations. |
| **Persona** | Three short layers — identity & style, operating rules, owner preferences — with optional per-chat overrides. The default is a plain, direct assistant that answers in the user's language. |
| **Streaming answers & follow-ups** | Answers appear while the model writes: a growing draft in private chats, an edited message in groups, with one short status line while tools run. A reader can stop a draft on platforms that offer it (the Telegram stop button needs `channel-telegram` `2.2.0`); what was written so far is kept as the reply. After the bot answers a member in a group it keeps listening to that member for a few minutes without a mention (`followup`, the default; `strict` answers only when called, apart from random remarks and self-service requests you switched on). Both are set per conversation. |
| **Web search with sources** | `web_search` through your own SearXNG, Brave Search or Tavily, or the chat model's own search where its provider has one. Off until set up under **System & Security → Web search**, which also has a test search. Answers that used the web end with the sources actually used, as numbered links. See the [web search guide](docs/guide/web-search.md). |
| **Guided onboarding** | The dashboard checklist walks through who may talk to the bot in each group (owners only, group admins or everyone) and sends a test message. A member who mentions the bot in a closed group gets a short notice, and the owners get a private message with buttons to open the group. Health hints on the dashboard point out a group nobody can talk in, a missing Digest model, web search that is off and channel set-up problems. See [who may talk to the bot](docs/guide/access.md). |
| **Notices in the chat's language** | What the bot posts on its own (pairing, errors, status lines, rate limits, verification, access and learning notices) comes in Simplified Chinese or English, per conversation or by a default; the console's error messages follow the console's language. Answers follow the language people write in. |
| **Digests & web reading** | Topic-grouped daily or weekly digests of a group or channel, with links back to the original messages. `web_fetch_clean` reads public pages, RSS/Atom feeds and X/Twitter posts through the SSRF guard and the web proxy, in pages, from the main content of the page. |
| **Goals & background tasks** | Persistent goals the bot pursues on its own: each keeps Markdown progress notes and wakes on a heartbeat (5 min to 30 days, optionally only within daily active hours), a self-scheduled follow-up, chat keywords, a member joining or a webhook tag, then acts, reports or stays silent, re-checking its creator's permissions every time. Heavy research or coding can run as a cancellable background task outside the chat's turn queue ("run this in the background"), with progress in the console and the summary posted back to the chat. Every task is stored with its steps: one that a restart interrupted is marked as such and its chat gets a **Run again** button bound to whoever started it (their permissions are checked again); nothing resumes by itself. See the [automation guide](docs/guide/automation.md). |
| **Scheduled jobs** | `digest`, `web_push`, `mod_curfew`, `active_chat`, `agent` and `playbook` jobs created in plain language or in the console, persisted across restarts. Every run re-checks the creator's current permissions; five failures pause a job. An agent job can run in one conversation and post to another (owners, same account), declare the tools it must use, and reports how each run really ended; its creator is told privately when it fails. |
| **Read-only playbooks** | Deterministic collect → optional model triage → render and deliver → atomic state commit. Connectors are read-only at the protocol level (`GET`/`HEAD`, GraphQL `query`). Official playbook plugins: GitHub security watch, HTTP JSON watch, and feed watch (RSS / Atom feeds and GitHub releases). |
| **Rich output & vision** | Markdown is compiled for each platform's format (HTML, Markdown dialect or plain text) with CJK-aware tables, streaming previews where the platform allows (link addresses are kept on plain-text platforms), and RBAC-checked buttons. Images from chats and the web are understood by vision models across all four protocols (in memory, up to 8 per turn). Compatible Gemini and OpenAI Responses models accept audio and video. The optional `stt` slot transcribes voice when native input is unavailable. With `tts` and `image`, the bot can send speech and pictures. Reply to your own generated image to continue editing it in the same chat. |
| **Music & video** | Assign Lyria 4 and Gemini Omni 1.2 to the `music` and `video` slots under **Models**. By default only owners can generate tracks and clips. Open each group to enable either feature for members and set daily limits under media settings. |

### Official channel plugins

| Plugin | Transports | Notes |
| --- | --- | --- |
| `channel-telegram` | Long polling or webhook (secret token) | Streaming drafts in private chats, inline buttons, join requests, forum topics, full moderation. |
| `channel-discord` | Gateway, Interactions endpoint (Ed25519) | Streaming by editing a preview, buttons, timeouts or a quarantine role, threads and forums. |
| `channel-feishu` | Long connection or Events webhook (token, encrypt key, signature) | CardKit streaming with a card-edit fallback, card buttons, topics. Works with Feishu and Lark. |
| `channel-slack` | Socket Mode or Events / Interactivity request URLs (HMAC-SHA256) | Streaming via `chat.update`, Block Kit buttons, `thread_ts` threads. |
| `channel-onebot` | Forward WebSocket, reverse WebSocket (`/ws/channel/<id>`, token) or HTTP POST (HMAC-SHA1) | QQ cannot edit messages or show buttons: replies arrive without streaming and options are numbered (`1.`, `2.` …). Soft mute by default for verification. |
| `channel-wecom` | AI Bot WebSocket long connection (`wss://openws.work.weixin.qq.com`) or Self-built App XML webhook + REST | Streaming via `aibot_respond_msg`, template card buttons, proactive `aibot_send_msg` pushes, AES-256-CBC image decryption (no public URL in `aibot` mode). |
| `channel-weixin` | Tencent official iLink Bot HTTP long polling (`ilinkai.weixin.qq.com`) | Personal WeChat ClawBot: inline SVG QR code binding in the Web Admin Console (no public URL), `context_token` replies, typing indicator, AES-128-ECB encrypted images. |

Platforms reach an instance at `/webhooks/channel/<instanceId>` or `/ws/channel/<instanceId>` on the console's listener; the channel plugin authenticates every request. Platform limits are listed honestly in the [marketplace README](https://github.com/DejavuMoe/tgseek-plugins#official-plugins).

### Web Admin Console

A zero-CDN Svelte 5 console embedded in the bundle, always on, in English and Chinese with light/dark themes. Seven sections in a dashboard-and-drawer layout; the menu links to them and their tabs in three groups (Conversations, Assistant, System):

- **Dashboard** — first-run checklist (including who may talk to the bot in each group and a test message), health hints, channel health, 24 h / 7 d usage, jobs, and a live-log terminal docked under every page.
- **Channels** — instances per platform with schema-driven settings, vault-bound credentials, proxy mode, webhook and WebSocket addresses, start / stop / restart, owner pairing and manual binding.
- **Models** — six text slots (`chat`, plus the optional `guard`, `digest`, `planner`, `fast` and `agent`; an empty `digest`, `planner`, `fast` or `agent` is answered by a stand-in, down to `chat`) and six optional multimodal slots (`stt`, `tts`, `image`, `music`, `video`, `embedding`), providers and per-model overrides, connectivity probes, usage by purpose.
- **Agent & RBAC** — persona layers and per-chat overrides, skills, memory (per conversation, per person, retired memories with restore, work records), the knowledge base (import, passages, search test, sharing, strict mode), grant matrix, join verification.
- **Extensions** — marketplace with permission review, installed plugins, MCP servers, and a notice on plugins and skills that are no longer maintained.
- **Automation** — scheduled jobs (run now, dry run, history with each run's outcome and tools, a check with reviewed fixes, template wizard), persistent **Goals** (create, edit notes and triggers, run now, pause, run history) and a live **Background Tasks** monitor with cancel.
- **System & Security** — account and authenticator, write-only credential vault, network egress and self-check, web search (with a test search), default notice language, rate limits, log level, privacy redaction, and the **Sandbox** workbench (settings and limits, records and jobs, workspace files, toolbox, snapshots).

---

## Security model

Authorization never relies on prompt wording. It is enforced in code at three boundaries:

1. **Inbound gate** — a private message from someone without `chat` is dropped before anything is stored or sent to a model.
2. **Tool pruning** — the model only sees the tools the caller may use.
3. **Executor re-check** — every tool call is authorized again against trusted context; `chat_id` and `scope_key` are injected by the executor and model-supplied values are discarded.

Owners are identities bound to **one channel instance** by redeeming a one-time pairing code (`/pair XXXX-XXXX`) issued in the console; a user id means nothing on another instance. Plugins get a permission-checked facade, never the kernel context, the database or another instance's events. Vault plaintexts are released only to the consumer a secret names (`channel:<instanceId>`, `plugin:<id>`, `mcp:<id>`, `template:<id>`, `tool:<name>`) and are redacted from every log, chat and API response.

**Privacy guard.** With a web proxy configured, web fetching, read-only connectors and plugin downloads never fall back to a direct connection. Without one, only owners may trigger direct web fetches by default. The server's public addresses, interface addresses and configured sensitive values are redacted from everything that leaves the owner's private chat.

---

## Quick start

### 1. Start the container

No need to clone the repository, and nothing to fill in first:

```bash
mkdir tgseek && cd tgseek
curl -fsSLO https://raw.githubusercontent.com/DejavuMoe/tgseek/master/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/DejavuMoe/tgseek/master/.env.example
mkdir -p ./data && sudo chown 10001:10001 ./data
docker compose up -d
docker compose logs tgseek
```

The console is published on `127.0.0.1:8787`. For remote access put a TLS-terminating reverse proxy in front of it, or use an SSH tunnel (`ssh -L 8787:127.0.0.1:8787 your-server`).

### 2. Set up the admin account (with two-step sign-in)

The first start prints a one-time token:

```text
  ADMIN_AUTH_TOKEN: <token>
```

Open `http://127.0.0.1:8787`, sign in with the token and follow the setup: choose a username and a password (at least 10 characters) and, recommended, scan the QR code with an authenticator app and keep the eight recovery codes (two-step sign-in can also be turned on later under **System & Security → Account**).

- The token is printed **once** and stops working when the setup is finished. Until then every other request answers `403 ADMIN_SETUP_REQUIRED`.
- Lost the token or locked out? `docker compose exec tgseek bun run /app/dist/index.js --reset-admin` prints a new token and asks for the setup again. Channels, secrets and chat data are kept.
- The first start also creates `./data/.secret_key` (mode `0600`). **Back it up together with the database**: encrypted data cannot be read without it, and the service refuses to start rather than create a new key.

### 3. Connect a model and a channel

1. **Models** → add a provider (preset or custom URL and key), save a model and assign it to the `chat` slot. One model is enough; `guard`, `digest`, `planner`, `fast` and `agent` are optional, and an embedding model in the `embedding` slot adds search by meaning to memory and the knowledge base.
2. **Extensions → Marketplace** → pick a channel plugin (Telegram, Discord, Feishu / Lark, Slack, OneBot v11, WeCom or WeChat ClawBot), review its permissions and install it, then switch it on.
3. **Channels → New instance** → pick the platform and an instance ID (e.g. `telegram-main`). Credentials are never stored directly in instance settings: in the **Credentials (vault)** section at the top of the drawer, choose **Create a new secret…** (the required Vault `kind` such as `telegram_bot_token` is pre-filled automatically, and saving releases it to `channel:<instanceId>`) or pick an existing Vault secret of the matching `kind`. See the [channel setup & Vault secrets table](https://github.com/DejavuMoe/tgseek-plugins#channel-setup--vault-secrets) for every official channel's required `kind` and default transport. Save and start the instance.
4. **Channels → Owner identities** → generate a pairing code and send `/pair XXXX-XXXX` to the bot in a private chat on that platform. You are now the owner on that instance.
5. **Dashboard** → choose who may talk to the bot in each group it is in (owners only, group admins or everyone), and send the test message. Until a group is open, the bot answers only owners there. See [Who may talk to the bot](docs/guide/access.md).
6. Talk to the bot. In your private chat you can also manage it in plain language: *"show system status and 7-day token usage"*, *"grant chat and mod to the admins of this group"*, *"send a digest of this group every day at 22:00"*.

Optional: set up web search (**System & Security → Web search**), add skills (**Agent & RBAC → Skills**), MCP servers (**Extensions → MCP servers**) and test each model with **Test** under **Models**.

---

## Environment variables

Five settings, all with working defaults; an empty environment is a complete configuration.

| Variable | Default | Description |
| --- | --- | --- |
| `TZ` | `Asia/Shanghai` | IANA time zone for schedules, quiet hours and daily maintenance. |
| `ADMIN_WEB_BIND` | `0.0.0.0` | Address the console listens on inside the container. |
| `ADMIN_WEB_PORT` | `8787` | Port of the console (and of the channel webhook / WebSocket ingress). |
| `ADMIN_WEB_TRUST_PROXY_BIND` | `true` | Acknowledges that a non-loopback bind sits behind a host-loopback port mapping or a reverse proxy. With `false`, a non-loopback bind stops the start. |
| `TGSEEK_VERSION` | `v0.6.38` | Image tag picked by `compose.yaml` (not read by the service). |

`DATA_DIR` (`/data`) is set by the image; change it only when running the bundle outside Docker. Everything else — model providers, channels, rate limits, web proxy and routing, direct web access, sensitive values, log level, secrets — lives in the database and is edited in the console. Legacy pre-v0.4 environment variables are ignored.

### Web proxy (`warpsocks`)

Uncomment the `warpsocks` service and `depends_on` in `compose.yaml`, run `mkdir -p ./warpsocks && docker compose up -d`, then set the web proxy to `socks5h://warpsocks:1080` in **System & Security → Network egress**. It applies at once. Routing policies (`inherit`, `proxy`, `direct`) decide which traffic uses it: web & plugins (default `inherit`), model providers (default `direct`, per-provider overrides) and channels (default `inherit`, per-instance overrides).

WebSocket transports (Discord Gateway, Slack Socket Mode, Feishu long connection, WeCom AI Bot, OneBot forward WebSocket) follow the instance's proxy mode like every HTTP call, through the SDK's `ctx.ws.connect` (supported since `v0.4.2`). `proxy` mode connects through the web proxy and fails closed when it is unavailable, `inherit` follows the channels routing policy, and `direct` connects without it.

---

## Upgrading

Before upgrading to `v0.6.x`, read **Configuration Changes** for each intervening release in the [changelog](CHANGELOG.md). Apply any required changes to `compose.yaml` and your settings from `.env.example`, then set `TGSEEK_VERSION` in `.env` to the target version.

For installations from v0.4 onward, keep the existing data. Pull the image first, then stop the service for a consistent backup of the database and key file.

```bash
docker compose pull
docker compose stop tgseek
cp -a ./data ./data.bak-$(date +%Y%m%d-%H%M%S)
docker compose up -d
docker compose logs tgseek | grep '"database ready"'
```

Additive migrations run at startup. The service refuses a newer database schema, so restore the backup before rolling back. Databases from before v0.4 have no migration path. For those installations, start fresh with a separate empty `./data` directory owned by `10001:10001`.

---

## Operations

- **Backup** — everything lives in `./data`: `tgseek.sqlite`, `.secret_key`, `plugins/`, `skills/`, `memory/` and `mcp-work/`. Copy the whole directory; the database is unreadable without its key file.
- **Graceful shutdown** — the bundle runs as PID 1 and handles `SIGTERM` / `SIGINT`: stops channels, disposes plugins, waits up to 10 s for in-flight turns, checkpoints the WAL and closes SQLite.
- **Health check** — `bun run /app/dist/index.js --healthcheck` probes `GET /api/healthz` (no sign-in, returns `{ ok, version, setupRequired }`).
- **Logs** — JSON lines on stdout (`docker compose logs`), and the last 500 redacted entries live in the console terminal (`/api/logs/recent`, `/api/logs/stream`).
- **Retention** — messages 30 days, task runs 90 days, usage events 30 days; memories and jobs are kept.
- **Acceptance test** — follow [docs/manual-test.md](docs/manual-test.md) after deploying.

### Versions and images

Git tags, GitHub Releases, image tags and `tgseek --version` share `vX.Y.Z` (CI checks the tag against `package.json`).

| Tag | Meaning |
| --- | --- |
| `vX.Y.Z` | Immutable release (recommended) |
| `vX.Y` | Latest patch of that minor line |
| `latest` | Latest stable release |
| `edge` | Latest build of `master` |
| `sha-<commit>` | Exact commit |

Each GitHub Release also carries `tgseek-vX.Y.Z-bundle.tar.gz`: the runtime bundle with its production `node_modules`, to run with Bun 1.4+ outside Docker (`DATA_DIR=./data bun run dist/index.js`).

---

## Development

```bash
mise trust && mise install        # Bun 1.4.5, pnpm 12.26.0, Node 26.14.0 (dev only)
pnpm install --frozen-lockfile
pnpm run build:ui                 # Svelte console -> src/web-admin/assets.generated.ts
pnpm run typecheck
pnpm test                         # unit, integration, boot and end-to-end tests (v0.4.0, v0.5.0, v0.6.0 through v0.6.6, including test/e2e-v066.test.ts)
pnpm exec playwright install --with-deps chromium --only-shell  # first run on Linux
pnpm run test:ui-e2e              # browser layout checks across all Web Admin sections at 1440×900 and 820×900
pnpm run accept:live              # optional live-platform probe (set LIVE_* env vars)
DATA_DIR=./data pnpm run dev      # prints the setup token on the first start
pnpm run build                    # Bun bundle -> ./dist/index.js
pnpm run smoke                    # Linux + Docker: container smoke test
```

To write a plugin or a channel driver, start with [Writing a plugin](docs/guide/writing-plugins.md) and the [Plugin SDK guide](docs/plugin-sdk.md); the npm packages `@tgseek/sdk` and `create-tgseek-plugin` are built from [`packages/`](packages/) (`pnpm run build:sdk`), and official plugins live in the [`plugins/`](https://github.com/DejavuMoe/tgseek-plugins) submodule. The pages under [`docs/reference/`](docs/reference/README.md) are generated from the code (`pnpm run docs:gen`). Release steps are in the [roadmap's release checklist](docs/roadmap.md#4-release-checklist). Engineering invariants are in [AGENTS.md](AGENTS.md).

## License

[Apache License 2.0](LICENSE). The official plugins in [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins) are MIT-licensed.
