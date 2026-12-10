# tgseek Engineering Specification (spec.md)

English | [简体中文](zh-CN/spec.md)

* **Specification version**: `v3.2.0` — describes tgseek `v0.6.x` (see [roadmap.md](roadmap.md))
* **Runtime**: TypeScript on Bun `1.4.5`, shipped as a `bun build --target=bun` bundle (`dist/index.js`); `bun:sqlite` in WAL mode
* **Container**: builder `jdxcode/mise:<version>-debian` on `$BUILDPLATFORM` → runtime `debian:13-slim`, user `tgseek` (`10001:10001`)
* **Distribution**: `ghcr.io/dejavumoe/tgseek` (`linux/amd64`, `linux/arm64`) and a runtime bundle archive per GitHub Release
* **Official plugins**: [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins) (branch `master`, MIT), the `plugins/` submodule
* **License**: Apache License 2.0

This document is the canonical engineering description of tgseek `v0.5.x`. Engineering invariants that agents must not break are restated in [AGENTS.md](../AGENTS.md); the plugin developer guide is [plugin-sdk.md](plugin-sdk.md).

---

## 1. Overview & Principles

### 1.1 Positioning

tgseek is a security-first, multi-channel AI assistant and community platform: one self-hosted core serves groups, channels and private chats on any number of chat platforms, attached at runtime as channel plugins. It provides AI join verification, natural-language moderation, scoped RBAC, tiered memory, digests and scheduled jobs, skills, MCP tools and deterministic read-only playbooks, all configured in an always-on embedded Web Admin Console.

tgseek is **not** a host-shell or local-computer-control agent. The core never executes shell commands, never reads or writes host files outside its data directory, loads code only through the plugin engine (§9) and exposes no uncontrolled write connectors.

### 1.2 Principles

1. **Small attack surface.** Non-root container with a read-only root filesystem, no capabilities and `no-new-privileges`; three runtime dependencies; no native addons.
2. **Zero-config, console-first.** An empty environment is a complete configuration. The core starts with zero channels and zero model providers, and the Web Admin Console comes up before anything that needs the network.
3. **Zero-Trust Prompting.** Authorization is enforced in code (inbound gate, tool pruning, executor re-check with trusted context), never by prompt wording. Persona and skills are prompt text and never grant anything.
4. **Platform-agnostic core.** The core talks to `ChannelPort`; every platform is a channel driver plugin. A user id is meaningful only on its own channel instance.
5. **Fail closed.** A missing master key with encrypted data, an unusable proxy for traffic that must use it, a bundle whose hash does not match, a schema newer than the binary: each stops the operation instead of degrading silently.
6. **Single data directory.** All state lives under `DATA_DIR` (`/data`): `tgseek.sqlite`, `.secret_key`, `plugins/`, `skills/`, `mcp-work/`, `.cache/`.

---

## 2. Runtime, Container & Process

### 2.1 Dependencies

Production `dependencies` are exactly `zod` (validation, JSON Schema via `z.toJSONSchema()`), `croner` (IANA-time-zone cron) and `cordis` (`4.0.0-rc`, the plugin microkernel). Everything else uses Bun built-ins: `bun:sqlite`, `fetch`, `crypto`, `Bun.serve`, `Bun.password`, `Bun.spawn`, `Bun.plugin`. Platform SDKs, ORMs, DOM libraries, heavy loggers, CDN assets and `.node` addons are forbidden. Development dependencies build the console (`svelte`, `vite`, `@sveltejs/vite-plugin-svelte`) and type-check (`typescript`, `@types/bun`).

### 2.2 Image (`Dockerfile`)

- **Builder** (`jdxcode/mise:<version>-debian`, on the build machine's platform): installs Bun and pnpm from `mise.toml`, builds the console (`pnpm run build:ui`), bundles `src/index.ts` with `bun build --target=bun --sourcemap --define __TGSEEK_REVISION__=<git sha>` and installs production `node_modules` (pure JavaScript, architecture independent).
- **Runtime** (`debian:13-slim`): `ca-certificates`, `tzdata`, `bun` (+ `bunx`), `node` / `npm` / `npx` and `uv` / `uvx` copied from their official images for the target architecture, so operator-configured stdio MCP servers work. `/app` holds `package.json`, `node_modules` and `dist/`; `/data` is the volume. User `tgseek` (`10001:10001`), `HOME=/data`, caches under `/data/.cache`, `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`.
- No `--compile` single binary: runtime plugins resolve `@tgseek/sdk`, `cordis` and `zod` to the host's own module instances (§9.2), which needs the bundle and `node_modules` side by side.
- Deployment (`compose.yaml`): `read_only: true`, `tmpfs: /tmp`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `stop_grace_period: 15s`, console published on `127.0.0.1:8787`.

### 2.3 Process lifecycle (`src/index.ts`, `src/bootstrap.ts`)

- `bun run /app/dist/index.js` is PID 1. Startup: parse the environment → open storage and migrate → load or create the master key file → first-boot token banner → vault, skills and MCP configuration → load and hash-verify installed plugins (no network) → start the Web Admin listener → start channel instances and enabled plugins → scheduler and background services → `tgseek ready` (logs `channels` and `providers` counts).
- `SIGTERM` / `SIGINT`: stop the listener, stop every channel instance, dispose plugins (LIFO Cordis effects), close MCP sessions, stop the scheduler and background services, wait up to 10 s for in-flight turns (then abort them), stop the proxy bridge, checkpoint the WAL and close SQLite, log `shutdown complete`, exit `0`.

| Flag | Behaviour |
| --- | --- |
| `--version` | Prints `vX.Y.Z (<revision>)`; touches nothing. |
| `--healthcheck` | Exit `0` when `http://127.0.0.1:<ADMIN_WEB_PORT>/api/healthz` answers `ok` (a specific bind address is used instead of loopback). The image `HEALTHCHECK` runs it every 30 s. |
| `--reset-admin` | Replaces the admin account with a new one-time token (printed once), revokes every session and forces the setup again. Other data is kept. A running instance picks the reset up at once. |

### 2.4 Configuration (`src/config.ts`, `src/settings.ts`)

- The process reads exactly `TZ` (`Asia/Shanghai`), `ADMIN_WEB_BIND` (`0.0.0.0`), `ADMIN_WEB_PORT` (`8787`), `ADMIN_WEB_TRUST_PROXY_BIND` (`true`) and `DATA_DIR` (`/data`, set by the image). `.env.example` adds `TGSEEK_VERSION` for `compose.yaml`. No variable ever carries a credential.
- Runtime settings live in `kv_settings` and are edited in the console: rate limits (default 20 triggers/min per chat, 8 per user, owners exempt), web proxy, direct web access (`owner` / `all` / `none`), sensitive values, public IP detection, log level, the high-risk MCP tool switch, the egress policies (§8), the context budget preset (`contextBudget`: `compact`, `balanced` or `generous`, §6.8) and the reply time limit (`chatTurnTimeoutSec`, 60–900 s, default 180, §6.9). All apply at once except public IP detection (next start).

---

## 3. Module Map

| Path | Responsibility |
| --- | --- |
| `src/index.ts`, `src/bootstrap.ts` | Entrypoint, CLI flags, PID 1 signal handling; network-free startup steps shared with tests. |
| `src/config.ts`, `src/settings.ts` | Environment schema; runtime settings in `kv_settings`. |
| `src/kernel/` | Cordis wrapper: `createKernel`, typed `CoreServices`, `PluginManager`, `useTool` / `useChannel` / `useInterval`. |
| `src/plugins/` | Plugin engine: ESM loader and host virtual modules, manifest and permissions, `PluginEngine`, `MarketplaceService`, reserved ids; `BUILTIN_PLUGINS` is empty. |
| `src/sdk/` | `@tgseek/sdk`: `definePlugin`, `defineTool`, `definePlaybook`, `defineChannelDriver`, the `PluginApi` facade and its runtime. |
| `src/channels/` | `ChannelPort` / `ChannelAdapter` types, `ChannelRegistry`, `ChannelDriverRegistry` (instances of plugin drivers), `ChannelManager`, the core `ActionPort`, per-format rendering. |
| `src/agent/` | `InboundPipeline` (gate, archive, pairing, wake, turns, member events, buttons), the conversation core (prompt assembly, tool loop, streaming), the session transcript (`transcript.ts`), the context budget (`context.ts`) and `BackgroundTaskManager` (`background.ts`, asynchronous sub-agent tasks). |
| `src/goals/` | `GoalEngine`: persistent goals, the 30 s heartbeat, follow-ups and event triggers (storage in `src/db/repo/goals.ts`). |
| `src/auth/`, `src/scope.ts` | Owner directory, ACL cache and capability merge, owner pairing; scope keys. |
| `src/llm/` | Protocol adapters, presets, registry and probes, fallback chain, usage, token estimation and calibration (`tokens.ts`), the agent loop and its claimed-action guard (`agent-loop.ts`, `guards.ts`), in-memory media, `MultimodalClient` (`multimodal.ts`, optional `stt` / `tts` / `image` / `embedding` slots), persona, prompts, playground. |
| `src/skills/` | `SKILL.md` manager, prompt catalog, `skill_read`, revisions, drafts and `proposeOrApply` (agent and reflection changes). |
| `src/mcp/` | MCP client (Streamable HTTP, SSE, stdio) and `McpManager`. |
| `src/db/` | SQLite connection, additive migrations (`V1_INIT` … `v6`), typed repositories. |
| `src/memory/` | Context compaction (`compaction.ts`: the compacted summary of older talk), nightly consolidation, hybrid recall (`search.ts`), Markdown knowledge base (`kb.ts`), post-turn auto-extract (`auto-extract.ts`) and the daily reflection engine (`reflection.ts`). |
| `src/secrets/` | Master key file and HKDF subkeys; `SecretsVault`. |
| `src/connectors/` | Read-only HTTP / GraphQL client, GitHub read-only client, advisory lookup. |
| `src/playbooks/` | `PlaybookRegistry`, `PlaybookRunner`, task templates (playbooks themselves come from plugins). |
| `src/features/` | Join verification and its question pool; digests. |
| `src/sandbox/` | Assistant sandbox: `SandboxRunner` (tiered presets, owner and per-member workspaces, `.inbox/` staging, Linux Landlock launcher `exec-linux.c`) and artifact media-kind detection. |
| `src/scheduler/` | Persistent `croner` job scheduler and runners. |
| `src/tools/` | Tool specifications and `ToolExecutor`. |
| `src/format/` | Markdown AST, renderers, HTML sanitizer and chunker, CJK tables, `DraftStreamer`, `ActionTokenStore`. |
| `src/web/` | `WebFetcher`, SSRF guard, extractor, SOCKS5 bridge, `ProxyRouter`, proxy self-check. |
| `src/web-admin/` | Console server, auth and TOTP, REST routes, channel ingress, generated assets. |
| `web-admin/` | Svelte 5 + Vite source of the console. |
| `plugins/` | Submodule of the official marketplace; nothing in it is compiled into the core. |
| `examples/plugins/` | Tested example plugins (`chat-notes`, `github-watch`, `http-json-watch`, `web-toolkit`). |
| `test/` | `bun test` suites, real-process boot and end-to-end tests, fixtures. |
| `scripts/` | Console build, release-notes check, documentation check (`check-docs.ts`), prompt evaluation (`eval-prompts.ts`), container smoke test. |

---

## 4. Data Model (`src/db/`)

- One database, `<DATA_DIR>/tgseek.sqlite`: `journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`.
- **Schema `v6`** (`LATEST_SCHEMA_VERSION = 6`) is reached through six migrations: `v1` `V1_INIT` (the base tables below), `v2` memory v4 (rebuilds the `memories_fts` trigram index, adds `memory_embeddings`), `v3` skill evolution (`skill_revisions`, `skill_drafts`), `v4` self-learning traces (`agent_traces`, indexed by `created_at` and `(scope_key, created_at)`), `v5` persistent goals (`goals`, indexed by status and `next_wake_at`; `goal_runs`, the per-goal progress log, 200 runs kept per goal; a goal and its runs are deleted with their chat) and `v6` session transcript and model limits (`session_events`: one row per event of a turn, keyed by scope, lane and turn, deleted with its chat; `provider_models` gains `context_window`, `max_output_tokens` and `token_ratio`; `chat_configs` gains `agent_config_json`, which holds the conversation's `contextBudget`). Base tables of `v1`: `channel_instances`, `owner_identities`, `pairing_codes`, `admin_auth`, `admin_sessions`, `chat_configs`, `messages`, `chat_summaries`, `memories` (+ FTS5), `consolidation_runs`, `acl_rules`, `known_users`, `pending_verifications`, `action_tokens`, `scheduled_jobs`, `task_states`, `task_runs`, `providers`, `provider_models`, `model_slots`, `usage_events`, `secrets`, `installed_plugins`, `plugin_kv`, `skills`, `mcp_servers`, `kv_settings`.
- **Ids are TEXT.** A conversation is a scope key `<instanceId>:<chat|channel|dm>:<chatId>`; owner-wide memory uses `global`. Users are known per channel instance (`known_users`), and owners and ACL rules are bound to an instance.
- **Migrations** from `v1` on are strictly additive and idempotent; a released migration is never rewritten. A database whose version is newer than the binary is refused untouched (pre-v0.4 databases are incompatible and not migrated).
- **Retention**: messages and session events 30 days, usage events 30 days, `agent_traces` 30 days, task runs 90 days (daily after 04:00, followed by a passive WAL checkpoint and the daily reflection pass).

---

## 5. Secrets & Admin Authentication

### 5.1 Master key file (`src/secrets/keyfile.ts`)

- `<DATA_DIR>/.secret_key`: 32 random bytes as hex, created on first start with mode `0600` through a temporary file and an atomic rename. Later starts restrict a looser mode back to `0600` with a warning.
- HKDF-SHA256 derives independent subkeys `vault`, `totp` and `session`.
- **Fail closed**: when encrypted rows exist (vault secrets, an admin TOTP secret) and the key file is missing, malformed or does not match the stored key check, startup stops with `KeyfileError`. A new key is never generated over existing data. The key is never read from the environment, stored in SQLite or logged.

### 5.2 Secrets vault (`src/secrets/vault.ts`)

- AES-256-GCM with the secret name as AAD, keyed by the `vault` subkey. Write-only at every boundary: APIs, tools and the console see metadata only.
- Every secret names its consumers: `channel:<instanceId>`, `plugin:<id>`, `mcp:<id>`, `template:<id>`, `tool:<name>`. The `*` wildcard admits templates only. Optional bindings restrict a secret to an origin and header.
- Plaintexts are registered with the privacy redactor at startup and on every write. Only a channel instance (as `channel:<instanceId>`, through `ctx.secrets.resolve()`) receives a plaintext in plugin code; feature plugins only have a secret written into an outgoing request header.

### 5.3 Admin authentication (`src/web-admin/auth.ts`, `totp.ts`)

- **First boot**: a random one-time token is stored as a hash and printed once to stdout in a banner (`ADMIN_AUTH_TOKEN: <token>`), outside the JSON logger. Restarts print nothing.
- `POST /api/auth/login` with `{ token }` opens a 30-minute `setup_only` session that reaches only `/api/healthz`, `/api/auth/me`, `/api/auth/logout`, `/api/auth/totp/init` and `/api/auth/complete-setup`; every other route answers `403 { "error": "ADMIN_SETUP_REQUIRED", "code": "ADMIN_SETUP_REQUIRED" }`.
- `POST /api/auth/totp/init` offers a TOTP secret and `otpauth://` URI to the session (nothing stored). `POST /api/auth/complete-setup` takes `username`, `password` (≥ 10 characters, Argon2id via `Bun.password`) and optionally `totpCode` confirming the offered secret; it burns the token, revokes every setup session and returns a 12-hour `admin` session plus eight recovery codes when TOTP was enrolled.
- Afterwards sign-in is username + password, plus a TOTP code (`totp`) or a recovery code (`recoveryCode`) when TOTP is on (`401 TOTP_REQUIRED` otherwise). TOTP is RFC 6238 (HMAC-SHA1, 6 digits, 30-second steps, ±1 step) in pure TypeScript; an accepted step cannot be replayed, also across restarts (the last accepted step is kept in `kv_settings` as `admin.totp_last_step`, reset when the authenticator is replaced or disabled and by `--reset-admin`); recovery codes are single-use hashes; the TOTP secret is sealed with the `totp` subkey.
- `POST /api/auth/password`, `/api/auth/totp/enable` and `/api/auth/totp/disable` manage the account. Cookies are `HttpOnly; SameSite=Strict` (plus `Secure` behind HTTPS) and HMAC-signed with the `session` subkey; every write needs the `x-csrf-token`; five failures lock a client address out for 15 minutes (`429`).
- `GET /api/healthz` needs no session: `{ ok: true, version, setupRequired }`.

---

## 6. Channels

### 6.1 Abstractions (`src/channels/`)

- A platform is a `ChannelAdapter` registered in `ChannelRegistry` under its **instance id**. Capabilities declare `richFormat` (`html`, `markdown` or `plain`), `maxMessageLength`, and support for threads, edits, deletes, files, typing, buttons and moderation.
- The core `ActionPort` sends on behalf of every feature: renders Markdown to the instance's format, chunks to the length limit, falls back from rich to plain text when the platform rejects markup, scrubs server details outside the owner's private chat and records outgoing messages. A missing ability is a `ChannelUnsupportedError`, never a crash.

- **Media and interaction (SDK v2.1).** `ChannelPort` has optional `sendMedia` (`photo`, `audio`, `voice`, `video`, `animation`, `document`, `sticker`), `react`, `sendPoll` and `stopPoll`; `ActionPort.sendMedia` / `react` / `sendPoll` add size caps (50 MiB), caption scrubbing, recording, and a clean fallback (`document` media goes through `sendDocument`; anything else raises `ChannelUnsupportedError`). `InboundMessage.attachments` (and `replyTo.attachments`) carry `InboundAttachment` metadata with a lazy, memory-only `load()`.

### 6.2 Channel manager and drivers (`manager.ts`, `drivers.ts`)

- A channel plugin registers a driver with `api.channel(defineChannelDriver(...))`. Every row of `channel_instances` (`id`, `plugin_id`, `platform`, `name`, `config_json`, `proxy_mode`, `enabled`, `status_json`) of that platform becomes one adapter from `createInstance(ctx)`.
- `ChannelManager` is the only place that creates, changes, starts, stops, restarts and deletes instances (at most 64). Settings are validated against the driver's `instanceConfigSchema` (`400 CHANNEL_CONFIG_INVALID`); an instance needs a registered driver (`409 CHANNEL_DRIVER_MISSING`). `DriverInfo` also exposes `secretKinds` from the plugin's `permissions.secrets` so the console can pre-fill matching Vault kinds and warn on mismatches. Views add the live `state` (`running`, `registered`, `starting`, `stopped`, `disabled`, `unavailable`, `error`), `running`, `driverAvailable`, `health`, `webhookPath` and `wsPath`. Lifecycle changes are serialized per instance.
- **Instance context**: validated settings, instance storage, `secrets.resolve()` as consumer `channel:<instanceId>`, `http.fetch()` limited to the plugin's `network` hosts with redirects not followed and the instance's proxy mode applied, `ws.connect()` (outbound `ws:`/`wss:` WebSockets under the same host and proxy rules, failing closed), `inbound.dispatch(event)` (only events of its own instance; a stopped instance answers `false`), `actions.lookup(token)` and `verification.isPending(scopeKey, userId)` (own scopes only), `proxyMode`, `webhookPath`, `wsPath`, `reportStatus()`.

- **Channel tools.** A driver may return `ChannelAdapter.tools` (`defineChannelTool`): platform-native tools bound to that live instance. They are registered when the instance starts, removed when it stops, listed in `permissions.tools`, and offered only in conversations of that very instance; standard RBAC (`anyOf`, `scopes`, `ownerDmOnly`, timeout, redaction) applies.

### 6.3 Unified ingress (`src/web-admin/server.ts`)

- `GET|POST|PUT /webhooks/channel/<instanceId>[/<sub-path>]` is handed to the instance's `handleWebhook(req)`; the WebSocket upgrade of `GET /ws/channel/<instanceId>` to `handleWebSocketUpgrade(req)`. No admin session and no CSRF token: the driver authenticates every request (secret token, HMAC or Ed25519 signature, access token). A stopped or unknown instance answers `404`; a plain `GET` of the socket path is not a webhook.
- Limits: webhook bodies and WebSocket messages ≤ 1 MiB (`413`), a body without `Content-Length` (chunked) is refused (`411`).

### 6.4 Official channel plugins

| Plugin | Transports | Streaming | Buttons | Proxy behaviour |
| --- | --- | --- | --- | --- |
| `channel-telegram` | Long polling; webhook with `X-Telegram-Bot-Api-Secret-Token` | `sendMessageDraft` in private chats (250 ms throttle), typing otherwise | Inline keyboard | HTTP: follows the instance's proxy mode |
| `channel-discord` | Gateway (heartbeat, resume, intents); Interactions endpoint (Ed25519) | Edits a preview message | Components | Gateway is a WebSocket (see below) |
| `channel-feishu` | Long connection (protobuf frames); Events webhook (Verification Token, Encrypt Key, signature) | CardKit streaming, card-edit fallback | Card buttons | Long connection is a WebSocket |
| `channel-slack` | Socket Mode; Events / Interactivity request URLs (HMAC-SHA256, 5-minute window) | `chat.update` | Block Kit | Socket Mode is a WebSocket |
| `channel-onebot` | Forward WebSocket; reverse WebSocket at `/ws/channel/<id>` (access token); HTTP POST (HMAC-SHA1 `X-Signature`) with the HTTP API | None (QQ cannot edit) | Numbered replies (`1.`, `2.` …, answered by number, also privately) | Forward WS is a WebSocket; reverse WS is inbound |
| `channel-wecom` | AI Bot WebSocket long connection (`wss://openws.work.weixin.qq.com`); Self-built App XML webhook + REST (`qyapi.weixin.qq.com`) | `aibot_respond_msg` stream frames (`aibot` mode) | Template cards (`aibot` mode) | AI Bot long connection is a WebSocket; `app` mode uses HTTP |
| `channel-weixin` | Tencent official iLink Bot HTTP long polling (`ilinkai.weixin.qq.com`) with console QR binding | None | None | HTTP: follows the instance's proxy mode |

The first five implement join verification and moderation mapped to the platform (Telegram restrict / ban; Discord timeout or quarantine role, bans; Slack and Feishu hide or recall a muted member's messages, ban = kick + rejoin removal; QQ soft mute by default, `set_group_ban` with `verifyMuteMode: hard`, ban = kick + refused rejoin). WeCom exposes no group moderation APIs for bots, so `channel-wecom` honestly omits moderation.

**WebSocket egress.** Since `v0.4.2` the SDK has a proxied WebSocket facade, `ctx.ws.connect(url, options?)`. It accepts only `ws:` and `wss:` URLs whose host is in `permissions.network`, and applies the instance's proxy mode through `ProxyRouter` like `ctx.http.fetch`: `proxy` uses the web proxy and fails closed when it is missing or broken, `inherit` follows the `channelsDefault` policy, `direct` connects directly. All WebSocket transports of the official channel plugins use it.

### 6.5 Owners and pairing (`src/auth/pairing.ts`)

- Owners are rows of `owner_identities` bound to one channel instance. The console issues a one-time code (`XXXX-XXXX` from a 32-letter alphabet, 10 minutes); whoever sends it (optionally as `/pair XXXX-XXXX`) in a private chat becomes an owner of that instance (`verified_via = pairing_code`). Five wrong codes per sender lock pairing for 15 minutes. The pairing message is never archived and never reaches a model.
- `POST /api/owners` binds an identity by platform user id from the console (`verified_via = web_admin`); `DELETE /api/owners/:instanceId/:userId` removes one.

### 6.6 Inbound pipeline (`src/agent/inbound.ts`, `conversation.ts`)

Every channel event goes through `InboundPipeline`: pairing codes in private chats → **inbound gate** (a private message from a caller without `chat` is dropped before anything is stored) → archiving (groups and channels) → wake decision (private chat, mention, reply to the bot, wake keywords) → rate limits → per-lane turn scheduler → context assembly within the budget (§6.8) → prompt assembly (§6.10) → tool loop → reply through `ActionPort` (streaming previews where the platform supports edits or drafts) → session transcript (§6.7). Member events drive join verification; button presses are resolved through `ActionTokenStore` with RBAC re-checked.

A **lane** is the serial queue of a turn (`turnQueueKey`): a direct chat is one lane; a group has one lane per topic and caller, so members run concurrently while one member's messages stay in order. Autonomous work has lanes of its own: `goal:<id>`, `bg:<id>` and `job:<id>`.

### 6.7 Session transcript (`src/agent/transcript.ts`, `src/db/repo/session-events.ts`)

- **What is stored.** `TurnTranscript` writes every turn to `session_events`: the trigger (`user`), each tool call with its arguments (`tool_call`) and result (`tool_result`, with an error flag), and the reply (`assistant`), each with a sequence number and a token estimate. Content is scrubbed by the privacy guard and the secret redactor before it is stored, and bounded per event: redaction runs before the cut, and the strings inside tool arguments are scrubbed in their decoded form, so a secret that JSON escaped is masked as well. Goal wakeups, background tasks and agent jobs record their own lanes. Rows are kept as long as messages (30 days) and deleted with their chat.
- **Replay.** The next turn of the same lane gets the tool work of that lane's earlier turns back as a digest under the message that triggered it, for up to twelve earlier turns: the newest three with result excerpts, the older ones as one line naming the tools. A digest is indented text inside the user turn, so it cannot forge a message header and no provider-specific tool-call replay is needed.
- **Privacy.** A digest is offered only to its own lane. In a group, another member sees the public messages and never the tool results of someone else's turn; only what the bot said in the chat is shared. Two more rules keep a lane from saying more than its caller may read now. A turn is stored with the authority it ran under (owner or not, and its capabilities) and is replayed only while the caller still holds all of it, so a result fetched as an owner or with a capability that was revoked since does not come back; the same holds for the lane note. Callers the platform does not tell apart (anonymous group admins, who all post as the group) share a lane key: their turns are recorded for the console and never replayed.
- **Lane note.** When the message that triggered tool work leaves the prompt (compaction, §6.8), its digest is folded into the lane's note, a `compaction` event of at most 1 500 characters that names the tools used and stays private to the lane.
- **Console.** `GET /api/sessions` lists conversations that have a transcript; `GET /api/sessions?scope=<scopeKey>&limit=&before=` pages through the turns of one (newest first by their last event, `before` being the `nextBefore` of the previous page; content redacted). **Agent → Memory & chats → Sessions** shows them read-only.

### 6.8 Context budget and compaction (`src/agent/context.ts`, `src/memory/compaction.ts`, `src/llm/tokens.ts`)

- **Budget.** A turn carries a bounded amount of conversation: the summary, the history and the lane's digests. The presets are `compact` (8 000 tokens), `balanced` (24 000, default) and `generous` (64 000), set globally (`contextBudget`) or per conversation (`PUT /api/chats/<scopeKey>/context`), and never more than half of the chat model's context window. The fixed prompt layers and the tool definitions are not counted against it.
- **Model limits.** `provider_models` holds `context_window` and `max_output_tokens`. The console fills them from the provider's model listing where it carries them (`context_length`, `context_window`, `max_input_tokens`, `inputTokenLimit`, `limit.context`, `top_provider.context_length` and their output counterparts) and the operator can edit them. Without a stored window a table of model families applies; an unknown model counts as 32 000 tokens.
- **Token estimate.** There is no tokenizer: one token per CJK character and one per four other characters, corrected by a per-model ratio (`token_ratio`, 0.5–2.5) learned as a moving average from the input-token counts providers report for the first call of a turn. Turns with images are not used for calibration.
- **History.** Messages after the summary's watermark are fitted newest first into what the summary, the lane note and the digests leave of the budget. The newest four are kept past the budget as long as that takes the history no further than twice the budget, and the newest one always; a model row declares a window of at least 1 000 tokens, so the smallest budget is 500. A message is clipped at 4 000 characters and names its attachments (`[image]`, `[document: name]`).
- **Compaction.** `ContextCompactor` replaces the rolling summary that was rewritten every 40 messages. Before a turn, a backlog larger than the history budget is folded into the summary (`overflow`, with a 20 s deadline: when it is exceeded the turn goes ahead and the prompt says `[N earlier messages are not shown]`); after a turn, a backlog above 80 % of the budget is folded in the background (`soft`); after daily housekeeping the conversations active in the last 24 hours are refreshed. A pass reads at most 12 000 tokens or 300 messages, and never more than the budget leaves beside the previous summary, so a small model is not handed more than it can read; when the summary model still refuses the input as too large, the pass is retried with half the log (down to 500 tokens). Up to four passes run in a row, and half of the history budget stays as verbatim messages. Empty messages and the bot's own status lines are left out of the input; a member's message is never dropped. The summary is rewritten as a whole with the `digest` slot (the `chat` slot when none is set): plain text of at most 2 000 characters under the headings Topics, Decisions, Open and People, in the conversation's language, with its watermark in `chat_summaries.last_msg_id`. It is redacted before it is stored and never records what the assistant can do, its settings or its jobs. A result that arrives after the summary was edited or cleared, or after the chat's history was purged, is dropped instead of written.
- **Memory flush.** Before messages are folded away, `AutoExtractService.extractSegment` saves durable facts from them into the conversation's own memory (never `global`, never a rule), when auto-extract is on.
- **A request the provider refuses as too large.** A turn that has not run a tool yet is rebuilt once on half of the budget, with a forced compaction, one-line digests and only the trigger message kept unconditionally; the retry runs on what is left of the reply time limit. Inside the tool loop the tool results gathered so far are cut to 2 000 characters each (head and tail) and the call is retried once. A turn that already ran tools is never restarted.

### 6.9 Turn resilience (`src/agent/inbound.ts`, `src/llm/agent-loop.ts`)

- **Time limit.** One reply may take `chatTurnTimeoutSec` (default 180 s). At 80 % no further tool round starts: when the caller may start a background task (owner, `task` or `code`), the rest of the work continues as one (§10.8), with the request and a digest of the work already done as its instruction, and the model tells the user so; otherwise the model is asked to wrap up with what it has. Tool calls of one model response run batch by batch: once the soft deadline has passed, the calls not yet started are answered as not run, and once the turn is over (time limit, shutdown, a cancelled preview) nothing further starts, so a write never runs after its turn ended. A turn that still runs out of time answers with a timeout notice, not with the "model unavailable" notice of a provider failure.
- **Read-only tools run together.** A tool marked `readOnly` changes nothing; up to four neighbouring read-only calls of one model response run at the same time, and results keep the order of the calls. Everything else runs alone, in order.
- **Claimed actions.** A reply that says an action was done although no tool ran in the turn is sent back to the model once (`src/llm/guards.ts`: pattern tables for Chinese, English and Japanese).
- **Notices.** A rate-limited caller is told once per window (a reaction where the platform has them, else a short text); a full lane answers with a reaction instead of dropping the message silently.

### 6.10 Prompt layers (`src/llm/prompts.ts`, `src/agent/conversation.ts`)

Everything the core writes into a chat prompt is English, and the model is told to reply in the language of the user's latest message unless the persona says otherwise. The layers are ordered so that a provider's prefix cache keeps hitting:

1. **Stable** — persona (§10.2), output format, security boundaries, ground rules (reply language, grounding, no claimed action without a tool call). Identical for every caller of a conversation.
2. **Semi-stable** — environment (where the turn runs, the bot's identity, version and model, the caller, what the caller may do, and the tool guidance that follows from it), the skills catalog, the owner's global rules.
3. **Volatile** — the live runtime snapshot, the compacted summary, the conversation's memories.

The history follows; the current time, the reason for waking and the reply marker close the final user turn. Tool descriptions and tool results are English as well. Notices the core sends to a chat, and the prompts of digests, scheduled jobs, goals, verification and memory maintenance, are still Chinese and move with `v0.6.1`–`v0.6.5` (roadmap PR-2, ME-9, MG-10).

---

## 7. Authorization & Privacy

### 7.1 Scoped RBAC (`src/auth/`, `src/scope.ts`)

- **Capabilities**: `chat`, `mod`, `acl`, `task`, `code`, `system`. `code` lets a non-owner use the isolated sandbox tools (§7.3); only owners can grant it.
- **Scopes**: `global` or a scope key (`<instanceId>:chat:<id>`, `<instanceId>:channel:<id>`, `<instanceId>:dm:<userId>`).
- **Subjects**: a user on an instance, the role `chat_admin` (the chat's admins as the platform reports them) or `everyone`.
- **`system`** belongs to owners only and is never grantable through `acl_rules`.
- **Three gates**: inbound gate → tool list pruning to the caller's capabilities and scope → `ToolExecutor` re-verification with trusted `chat_id` / `scope_key` injected and model-supplied overrides stripped. Moderation tools refuse owners, the bot and chat admins.
- **Memory isolation**: non-owner data is isolated per scope; owner global memory (`global`, at most 10 pinned rules) is writable only by owners.

### 7.2 Privacy guard (`src/privacy.ts`, `src/web/ssrf.ts`)

- **Redaction**: the server's public IPv4 / IPv6 (by `/64`), interface addresses and configured sensitive values are redacted from tool results and messages outside the owner's private chat, including obfuscated forms (`1[.]2[.]3[.]4`). Bot tokens, API keys, passwords and vault secrets are redacted everywhere, including logs and the console.
- **SSRF guard** for web fetching, image inspection, read-only connectors, marketplace and skill downloads: HTTP(S) only, no credentials in URLs, blocked names and private / link-local / metadata addresses checked on every redirect, 15 s timeout, 2 MB text and 4 MB image caps.
- **Direct-access gate**: without a web proxy only owners trigger direct web fetches by default.

### 7.3 Assistant sandbox (`src/sandbox/`)

- **Presets** (`sandboxMode`, edited in **System → General**, applied at once): `off` (default), `owner_dm` (owners in private chats) and `owner_anywhere` (owners also in groups and scheduled jobs). Any mode except `off` also gives a non-owner who holds `code` a workspace of their own. `sandboxEnabled` is kept as a compatibility flag.
- **Workspaces**: the owner works in `<DATA_DIR>/sandbox/owner`; every member gets `<DATA_DIR>/sandbox/scopes/<hash>` (hash of scope and user). Path containment rejects `..`, absolute paths, symlinks and hard links that leave the workspace, the master key, the database and the plugin, skill and memory stores.
- **Limits**: scrubbed environment, output redaction, owner command timeout up to 600 s (`sandboxTimeoutSec`). Member commands (`sandboxCodeTimeoutSec` ≤ 60 s, `sandboxCodeMaxOutputBytes` ≤ 64 KiB, network off unless `sandboxCodeAllowNetwork`) run only through the Linux launcher, which confines them with Landlock (ABI 1–6, negotiated at start), a 50 MiB workspace quota and 6 commands per minute; without the launcher a member command is refused, never run unconfined. On Linux the owner's commands need the launcher as well: when it is missing the sandbox refuses to run instead of falling back to an unconfined shell.
- **Optional `/workspace` mount**: with `sandboxMountEnabled` and a directory mounted at `/workspace` (`compose.yaml`), owners reach it as `@workspace/…`. Members never can, and a mount that overlaps `DATA_DIR` is refused.
- **Tools**: `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`, `sandbox_list_files`, `sandbox_edit_file`, `sandbox_send_file`. `sandbox_send_file` (≤ 10 MiB) picks `photo` (PNG/JPEG/WebP), `animation` (GIF), `audio`, `video` or `document` (PDF, CSV, text, anything else) from the file's bytes, accepts an optional `kind` and `caption`, scrubs text files and captions, and falls back to a document when the channel cannot show the media natively.
- **Inbound files**: a document attached to a message (or to the replied message) is read through `collectInboundDocuments` (`src/llm/media.ts`): UTF-8 text, code, logs, CSV, JSON and Markdown (≤ 128 KiB per turn, redacted) are shown as an excerpt framed as untrusted data, at most four files per turn. A caller who may use the sandbox also gets the file (≤ 4 MiB; also PDF and other binaries) saved as `.inbox/<sanitized name>` in their own workspace, so scripts can process it. Identical content is reused.

---

## 8. Egress Routing (`src/web/proxy-router.ts`)

- `ProxyRouter` holds the web proxy (`socks5h://`, `socks5://` through the in-process authenticated HTTP CONNECT bridge, or `http(s)://`) and swaps it when the runtime settings change, without a restart; an unchanged working proxy is kept and the old bridge stops after the swap.
- **Policies** (`proxyRouting`): `webAndPlugins` (web fetching, read-only connectors, playbooks, marketplace and skill downloads; default `inherit`), `llm` (model providers; default `direct`, per-provider override), `channelsDefault` (instances with `proxy_mode = inherit`; default `inherit`, per-instance override). `inherit` uses the proxy when one is configured; `proxy` requires it; `direct` never uses it.
- Consumers ask the router per request. A request that should use the proxy **fails closed** while it is missing or broken; a broken proxy also closes direct web access. MCP HTTP servers follow their own `proxyMode` within `webAndPlugins`; a stdio MCP server's own traffic is not routed by tgseek. WebSocket channel transports: §6.4.
- `GET /api/proxy/status` reports kind, endpoint (never credentials), health, generation and policies; the console's self-check probes egress.
- `POST /api/proxy/test` (admin session and CSRF, empty body; any field is refused) measures the saved routes against the fixed target `https://www.cloudflare.com/cdn-cgi/trace`, 10 s per probe, one test at a time: through the proxy (a missing proxy is `skipped`; an unusable one is `failed` with reason `unavailable` and nothing is sent, around it or through it) and, only when a saved policy sends some domain directly, once directly. Each probe returns the round trip, the Cloudflare location, WARP and whether it left from the server's own address; error text is redacted and the proxy address and password are never returned.

---

## 9. Plugin Engine (`src/plugins/`, `src/sdk/`)

### 9.1 Bundles

An installed plugin is one ES module at `<DATA_DIR>/plugins/<id>/<sha256>.mjs` beside its `manifest.json` (files `0600`, written atomically; bundle ≤ 8 MiB, manifest ≤ 256 KiB). The file name is the SHA-256 of its bytes, so every version has its own module identity. It is imported with `import(pathToFileURL(file).href)` in `esm-loader.ts` — the only runtime code loading in the process. Every start re-hashes stored bundles; a mismatch is marked broken and never imported.

### 9.2 Host modules

`registerHostVirtualModules()` registers `@tgseek/sdk`, `cordis` and `zod` with `Bun.plugin()` as virtual modules backed by the host's own instances, so every bundle shares the core's `Context`, `z` and SDK singletons. `inspectBundle()` refuses, before anything is written, a bundle that is not UTF-8 JavaScript, uses dynamic `import()` or `require`, or imports anything besides the three host modules and the pure Node built-ins in `ALLOWED_BUILTINS` (`assert`, `async_hooks`, `buffer`, `crypto`, `events`, `path`, `querystring`, `stream`, `string_decoder`, `timers`, `url`, `util`, `zlib`). This is screening, not a sandbox: the trust decision is the operator's approval.

### 9.3 Manifest and permissions (`permissions.ts`)

- `schemaVersion: 2`, `id`, `kind` (`plugin`; `template` and `skill` are reserved, `422 UNSUPPORTED_KIND`), `version`, `minCoreVersion` (`409 CORE_TOO_OLD` when the core is older), `risk` (`safe` / `standard` / `elevated`), `category`, `name`, `description`, `author`, `entry`, `permissions`, optional `configSchema`. It mirrors `plugins/scripts/schema.ts`. The bundle's default export must be a `definePlugin()` with the same `id` and `version`, and the same risk, category and permissions when the code declares them (`422 MANIFEST_MISMATCH`).
- **Six domains**: `channel` (platform ids), `tools` (tool names), `storage` (`plugin`, `chat`), `network` (host, `*.host`, `*`), `secrets` (vault secret kinds, `*`), `automation` (`interval`, `playbook:<id>`). Lists are canonical (deduplicated, sorted, ≤ 100). The effective risk is the higher of the declared tier and the implied tier (`secrets` or `channel` → `elevated`, `network` → `standard`).
- **Approval**: `diffPermissions(prev, next)` reports added domains, hosts, secrets and tools and risk escalation; entries a previous wildcard covers are not new. A first installation, a higher effective risk, any added entry, a downgrade and a same-version reinstall with other bytes need `{ approved: true, permissionsHash }`, where the hash is the SHA-256 of the canonical risk and lists. `assertApproved` answers `APPROVAL_REQUIRED` without it and `PERMISSIONS_CHANGED` when the hash differs; `approved: true` without a hash is `400 APPROVAL_HASH_REQUIRED`.

### 9.4 `PluginEngine` (`engine.ts`)

`install` (always disabled), `enable`, `disable`, `configure`, `reload`, `uninstall` (optionally purging `plugin_kv`; refused while the plugin owns channel instances) and upgrade through `install` over an existing id. Changes to one plugin run one at a time. An upgrade keeps settings, data and channel instances, swaps the running module, restores the previous version when the new one fails to start, and removes the old file afterwards. State: `installed_plugins` (`version`, `sha256`, `bundle_path`, `manifest_json`, `permissions_json`, `source_id`, `enabled`, `config_json`).

### 9.5 Facade (`src/sdk/runtime.ts`)

`setup(api)` receives `PluginApi` only (`id`, `config`, `timeZone`, `log`, `tool`, `playbook`, `channel`, `every`, `onDispose`, `storage`, `http`, `secrets`); never the Cordis `Context`, repositories, a core channel adapter or the LLM registry. Every call is checked against the approved permissions (`PluginPermissionError`) and every registration is a Cordis effect undone on disable, reload, upgrade or shutdown.

- **Tools**: names `^[a-z][a-z0-9_]{2,47}$`, never `sys_*`, unique, need `anyOf` capabilities, default scopes `chat` / `dm`, 30 s timeout (≤ 120 s); executor pruning, re-authorization, trusted context and scrubbing apply unchanged.
- **Playbooks** (`^[a-z][a-z0-9-]{1,63}$`), **loops** (`api.every()` ≥ 60 s, never overlapping), **storage** (`plugin_kv`; `api.storage` plugin-wide, `ctx.storage` bound to the trusted scope; key ≤ 200 chars, value ≤ 64 KiB, 5 000 entries per plugin), **HTTP** (`ReadOnlyHttpClient` limited to `network` hosts; `auth: { secret }` needs `plugin:<id>` among the consumers and the kind in `secrets`, and only writes the value into a header).

### 9.6 Marketplace (`marketplace.ts`)

- Sources are HTTPS index URLs in `kv_settings` (≤ 20). The official source, enabled by default, is `marketplace.json` on the `master` branch of `DejavuMoe/tgseek-plugins`. Indexes (≤ 2 MiB, ≤ 1 000 items, cached 15 minutes) are fetched through the read-only client and the `webAndPlugins` policy.
- A generation-2 item carries the manifest fields plus `manifestUrl` + `sha256` and `bundleUrl` + `bundleSha256`; older items are listed as `legacy` and are not installable. Manifest and bundle are verified against the index before the review and again at installation.
- Plugins can also be installed from two HTTPS URLs (`POST /api/plugins/preview|install`) or uploaded (`POST /api/plugins/upload[?preview=1]`, multipart `manifest` + `bundle`, optional `bundleSha256`, `approved`, `permissionsHash`).
- REST: `GET /api/plugins`, `GET|DELETE /api/plugins/:id`, `GET|POST /api/plugins/:id/upgrade`, `POST /api/plugins/:id/enable|disable|reload`, `PUT /api/plugins/:id/config`; `GET /api/marketplace[?refresh=1]`, `POST /api/marketplace/sources`, `PATCH|DELETE /api/marketplace/sources/:id`, `POST /api/marketplace/preview|install`. Errors are `{ error, code }` with stable codes (`APPROVAL_REQUIRED`, `PERMISSIONS_CHANGED`, `BUNDLE_SHA256_MISMATCH`, `BUNDLE_FORBIDDEN_IMPORT`, `MANIFEST_MISMATCH`, `CORE_TOO_OLD`, `PLUGIN_START_FAILED`, `PLUGIN_HAS_CHANNELS`, …).

---

## 10. Agent: Models, Persona, Skills, Memory

### 10.1 Model gateway (`src/llm/`)

- **Slots**: `chat` (conversation and tools), `guard` (verification questions), `digest` (summaries), `planner` (structured reasoning and playbook triage), each bound to provider, model, temperature, max tokens and timeout, switched after a two-step probe (reasoning + tool calling). A request for an unset `digest` or `planner` slot is served by the `chat` slot with its settings, so summaries, consolidation, digests, goals, agent jobs and playbook triage work with one configured model.
- **Protocols**: `openai` (Chat Completions, reasoning-model token budgets), `openai-responses` (reasoning replay, cached tokens), `anthropic` (thinking blocks kept across tool loops), `gemini`. **Presets**: `opencode-go`, `openai`, `openai-responses`, `anthropic`, `gemini`, `openrouter`, `deepseek`, `xai`, `groq`, `ollama`. `provider_models` holds per-model protocol, base URL and vision overrides, the model's context window and output limit, and the learned token ratio (§6.8).
- **Free fallback chain**: tool-capable free models are scanned at startup and daily, probed and kept as up to three backups; models that train on requests are left out unless the operator allows them (`allowTraining`, off by default); network errors, timeouts and server errors fail over with a cooldown of the primary. In manual mode the operator sets an ordered chain of up to five models (console, or `sys_fallback_manage` with `models`); each model new to the chain is probed first, a failed probe leaves the saved chain unchanged, and requests walk the chain in order.
- **Vision**: chat and web images (JPEG, PNG, WebP by magic bytes, ≤ 4 MB each, ≤ 8 per turn) are kept in memory and passed to vision-capable models across all four protocols.
- **Optional multimodal slots** (`multimodal.ts`, `MultimodalClient`): `stt`, `tts`, `image` and `embedding` use the same providers (credentials, extra headers and the per-provider proxy mode) and are assigned, probed (`POST /api/llm/slots/<slot>/test`) and cleared like the text slots; an unassigned slot changes nothing. OpenAI-compatible providers use `/audio/transcriptions`, `/audio/speech`, `/images/generations` and `/embeddings`; Gemini uses `generateContent` (audio in, image out), Imagen `predict` and `embedContent`. Consumers: inbound voice transcription (`stt`: audio ≤ 10 MiB, ≤ 4 files per turn, 30 s timeout, shown to the model as a redacted `[voice transcript]` annotation and never stored), `media_generate_image` and `media_generate_speech` (`image`, `tts`; visible only while the slot is set and the channel's `sendMedia` supports the kind; generated files ≤ 16 MiB, delivered through `ActionPort.sendMedia`) and the Memory v4 index and recall (`embedding`, see 10.4).
- Usage events are recorded per call (tokens, cache, latency) for the dashboard and `sys_status`.

### 10.2 Persona (`src/llm/persona.ts`)

Three layers in `kv_settings.agent_persona`: `identity`, `rules` and `ownerPrefs` (each ≤ 8 000 characters; a missing layer falls back to the default). A conversation may override any subset in `chat_configs.persona_override_json`. The default is a direct, honest, concise assistant that answers in the user's language: no character, no tone dice, no default wake keyword. `sys_persona_update` takes `{ layer, text }`, `{ append }` or `{ reset: true }`. REST: `GET|PUT /api/agent/persona`, `POST /api/agent/persona/reset`, `GET /api/agent/persona/scopes`, `GET|PUT|DELETE /api/agent/persona/scopes/:scopeKey`.

### 10.3 Skills (`src/skills/manager.ts`)

A skill is a `SKILL.md` file with frontmatter (`name`, `description` required; `triggers`, `scopes` optional; ≤ 64 KiB, ≤ 200 skills). Rows in `skills` are mirrored atomically to `<DATA_DIR>/skills/<id>/SKILL.md`; a file dropped there is adopted, disabled, at startup. Scopes are `global`, a scope type or a full scope key. HTTPS import uses the read-only client and stores the skill disabled. The prompt carries a compact catalog of the skills active in the conversation (≤ 1 500 characters); the model reads a body with the read-only `skill_read` tool (`chat` capability, ≤ 12 000 characters, only skills enabled for the trusted scope). Skills are instructions, never permissions. REST: `GET|POST /api/skills`, `POST /api/skills/import-url`, `GET|PUT|PATCH|DELETE /api/skills/:id`, `POST /api/skills/:id/enable|disable`.

**Skill evolution (schema `v3`).** Every content or scope save is snapshotted in `skill_revisions` (≤ 50 per skill; `GET /api/skills/:id/revisions`, `POST /api/skills/:id/rollback`). The owner-only `skill_create` / `skill_update` tools (`system`, owner callers only) and the reflection engine submit changes through `SkillManager.proposeOrApply`, which validates frontmatter, id, size and scopes and then follows the runtime setting `learningMode`: `auto` applies the change at once (enabled, with a revision; the tools send a revert button), `confirm` stores a `skill_drafts` row for the owner (**Approve / Reject** buttons, `GET /api/skill-drafts`, `POST /api/skill-drafts/:id/approve|reject`).

### 10.4 Memory (`src/memory/`, `src/tools/memory.ts`)

| Tier | Storage | Behaviour |
| --- | --- | --- |
| Working context | `messages` (30 days) | Recent turns per conversation and thread, with timestamps and gap dividers. |
| Compacted summary | `chat_summaries` | Older talk folded in when the backlog outgrows the context budget (§6.8), with the `digest` slot or else `chat`; clearable in the console. |
| Long-term memory | `memories` + FTS5 (+ `memory_embeddings`) | Owner global rules (`global`, ≤ 10 pinned, owner-only) and per-conversation memory (isolated, FTS5 trigram + CJK bigram recall fused with cosine similarity by Reciprocal Rank Fusion when an embedding provider is available, categories, TTL, ≤ 5 pinned, nightly consolidation that never touches pinned or global entries). |
| Knowledge base | `<DATA_DIR>/memory/` | Markdown notes: `global/` (owner-writable only, e.g. `USER.md`, `LESSONS.md`) and `scopes/<sha256-prefix>/` per conversation; path containment, no symlinks or hard links, redaction, ≤ 128 KiB per note, ≤ 200 notes. Tools `kb_list`, `kb_read`, `kb_write` (in a group it needs `mod` or ownership; members write notes in their own direct chat), `kb_search`; REST `GET /api/kb`, `GET|PUT|DELETE /api/kb/file`. |
| Task state | `task_states` / `task_runs` | Per-job baselines and audit rows, isolated from chat memory. |

### 10.5 Self-learning (`src/memory/auto-extract.ts`, `src/memory/reflection.ts`)

Two stages, both configured under **System → General → Self-Learning & Evolution** and both silent no-ops while no suitable model slot is configured.

- **Post-turn auto-extract** (`autoExtractEnabled`, default on). After a completed turn the inbound pipeline queues `AutoExtractService.schedule` on the `TaskTracker`, so the reply is never delayed. Random wake-ups, empty replies, greetings and messages under 12 characters are skipped before any model call. The `digest` slot (else `guard`) receives the user message and the reply (redacted, ≤ 2 000 characters each, framed with `UNTRUSTED_DATA_RULE`) and must answer `{ facts: [{ fact, category, aboutCaller? }], correction? }`; the reply is validated with zod. At most five facts per turn are written, each only when `findDuplicate` / `normalizeFact` finds no equal memory, into the caller's own scope (`aboutCaller` sets the member as subject; `created_by = system:auto-extract`; never pinned). The `global` scope is written only for `rule` facts from the owner's own DM, unpinned. A fact that would carry a secret or server detail is dropped. An owner `correction` becomes a `correction` trace. Invalid output and model errors are logged and dropped.
- **Traces** (`agent_traces`, schema `v4`). `ToolExecutor.onFailure` reports tool calls that threw or failed argument validation (`tool_error`, with tool name and the redacted reason the model saw); a turn with at least three tool calls and no error is a `workflow` trace (the tool sequence); owner corrections come from auto-extract. Summaries are redacted and capped at 400 characters; traces are recorded only while `reflectionEnabled` and pruned after 30 days.
- **Daily deep reflection** (`reflectionEnabled`, default on). Started in the background after daily housekeeping, or on demand with `POST /api/agent/reflect` (runs even when the setting is off and returns `{ lessonsAdded, proposals, applied, drafts, rejected, traces, pruned, skipped? }`). One pass prunes old traces, reads up to 150 traces of the last 72 hours, the owner's global memories (never per-chat memories), the tail of `LESSONS.md` and the skill catalog (with bounded excerpts), and asks the `digest` slot (else `chat`) for `{ lessons: string[], skillProposals: [{ skillId?, content, scopes?, reason }] }`. New lessons (deduplicated by normalized text, ≤ 10 per pass, redacted) are appended under a dated heading to `global/LESSONS.md` through the knowledge base, which is kept below 32 KiB by dropping the oldest lines. Up to three proposals go through `SkillManager.proposeOrApply` with `source: "reflection"` and the current `learningMode`; invalid or secret-bearing proposals are refused and counted. When something changed the owner gets a one-line DM summary. `GET /api/agent/traces?limit=&kind=` lists recent traces (≤ 100, redacted).

### 10.6 Playground (`src/llm/playground.ts`)

`POST /api/playground/run` sends one message to a slot or a provider + model with the persona (optionally a conversation's override), the skills catalog and mock tools. `skill_read` runs for real (read-only), mock tools return their canned result, nothing else runs and nothing is sent to or stored for a chat. Up to four rounds; the result reports text, tool calls, usage, per-call latency and the redacted system prompt.

### 10.7 Persistent goals (`src/goals/engine.ts`, `src/tools/goals.ts`)

A goal is a long-running objective that wakes up on its own, keeps Markdown progress notes and reports to its conversation.

- **Storage** (schema `v5`): `goals` (scope, creator and whether they were an owner, title ≤ 120, objective ≤ 4 000, success criteria ≤ 2 000, heartbeat `cadence_min`, `event_trigger_json`, status `active` / `paused` / `completed` / `cancelled`, `state_md` ≤ 16 KiB, `next_wake_at`, `last_run_at`) and `goal_runs` (trigger `heartbeat` / `followup` / `event` / `manual`, status `acted` / `skipped` / `completed` / `failed`, a ≤ 500-character summary).
- **Wakeups.** `GoalEngine` runs a 30 s heartbeat over active goals whose `next_wake_at` is due: no overlap per goal, at most three runs at once, a 5 min run timeout, at most 20 active goals per conversation. The heartbeat interval is 0 (no timed wakeups) or 5 to 43 200 minutes; a one-shot follow-up (`schedule_followup`) completes the goal once it has fired. **Event triggers** (`keywords`, `onMemberJoin`, `webhookTag`) are matched by the inbound pipeline off the turn path, with a 5 min cooldown per goal, so a trigger never blocks normal chat. `POST /api/goals/:id/run` wakes a goal by hand (a paused goal too, a finished one not).
- **A run** is an agent loop on the `planner` slot with the goal, success criteria, `state_md`, recent runs and related memories; the model may use its tools, update the notes (`goal_manage` `update_state`), reschedule (`schedule_followup`), complete the goal or answer `[SKIP]` to stay silent. Anything else is sent to the conversation as `🎯 <title>` and recorded as `acted`; a failed timed run is retried and the goal is paused after three failures in a row.
- **Authority.** Every wakeup looks the creator's capabilities up again and pauses the goal when they are gone (owners are re-checked through `OwnerDirectory`). An event wakeup runs on text other members wrote, so it never has owner authority or the `system`, `acl` and `code` capabilities. Goals made in the console act with `ADMIN_ACTOR` on owner authority.
- **Tools.** `goal_manage` (`create`, `list`, `get`, `update`, `pause`, `resume`, `complete`, `cancel`, `update_state`; `task` or `system`) and `schedule_followup` (`chat` and up). Non-owners see the goals of their own conversation and change only the ones they created.

### 10.8 Background tasks (`src/agent/background.ts`, `src/tools/background.ts`)

`BackgroundTaskManager` runs heavy work as an independent agent loop (`chat` slot, the caller's tool permissions) outside the conversation's serial turn queue, so the chat stays responsive.

- **Hybrid triggering.** The model calls `spawn_background_task` (`title`, `instruction`, optional `timeoutSec` 30–1 800, default 600) on its own judgement for long research or coding work, or because the user asked for it; the tool answers at once with a task id (`bg_<hex>`). Starting a task needs `task`, `code` or ownership (`chat` alone can list and cancel). A chat turn that reaches its soft deadline hands the rest of its work to a background task the same way (§6.9). It is hidden from scheduled jobs and from background tasks themselves, so tasks cannot fan out. `manage_background_task` lists, reports and cancels tasks (members see only their conversation, owners everything). The instruction and the step log of a task are shown only to whoever started it and to an owner, because a turn handed over at its soft deadline passes its own tool work on in the instruction; other members of the conversation get the status, the title and the result that was posted to the chat.
- **Lifecycle.** `queued` → `running` → `done` / `failed` / `cancelled`. Each task has its own `AbortController` (cancel, timeout, shutdown), a step log (≤ 30 steps of ≤ 160 characters: the start and every tool call), at most two running tasks per conversation and four overall, and the last 100 finished tasks are kept in memory. The result summary (≤ 2 000 characters) and any generated files or media go back to the originating chat when the task ends; a delivery failure marks the task failed.
- **Transcript.** A task records its own lane `bg:<id>` in the session transcript (§6.7).
- **State.** Tasks live in memory only: they are cancelled on shutdown and do not survive a restart. `GET /api/background-tasks` and `POST /api/background-tasks/:id/cancel` (`409` once finished) drive the console monitor.

---

## 11. MCP (`src/mcp/`)

- Servers live in `mcp_servers`: transport, URL or command and arguments, vault credential, capabilities, scopes, owner-DM-only flag, write and destructive allow lists, proxy mode, and `options_json` (`env`, `allowPrivateNetwork`, header name and scheme, `disabledTools`, `trusted`, `allowedReadTools`, `timeoutMs` ≤ 120 s). New servers start disabled, owner-DM-only with `system`.
- **Transports**: `streamable-http` (JSON or SSE responses, `Mcp-Session-Id`, protocol negotiation `2025-11-25` … `2024-11-05`); `sse` (legacy HTTP+SSE: the `endpoint` event must name a URL on the stream's own origin); `stdio` (`Bun.spawn` of an allowlisted command — `bunx`, `npx`, `uvx`, `bun`, `node`, `uv`, `python3` — as an argv array without a shell, in `<DATA_DIR>/mcp-work/<id>`, with only `PATH`, `TZ`, `LANG`, a private `HOME` and cache directories, the operator's plain variables and vault secrets released to `mcp:<id>`; newline-delimited JSON-RPC, 512 KiB per message, 64 MiB per session, `SIGTERM` then `SIGKILL` after 2 s).
- A tool is registered only when it is not switched off and is approved: a tool the server marks read-only must be on the read list (`allowedReadTools`) or come from a server the operator marked `trusted`, since the server's own hint is a claim and not an approval; any other tool must be on the write list; a destructive one must also be on the destructive list while the high-risk switch is on and the server is owner-DM-only. A server stored before read approvals existed keeps the read-only tools it had. A session that dies (stdio exit, SSE or HTTP failure) shows as an error, its tools are withdrawn, and it reconnects with a backoff from 5 s up to 5 min. Responses are size-capped and scrubbed of the server's credentials; remote content is untrusted. HTTP transports use SSRF-checked addresses and the routing policy unless private-network access is explicitly allowed.
- REST: `GET /api/mcp/transports`, `GET|POST /api/mcp/servers`, `GET|PATCH|DELETE /api/mcp/servers/:id`, `POST /api/mcp/servers/:id/sync|test`, `PUT /api/mcp/servers/:id/tools/:tool` (`{ enabled?, read?, write?, destructive? }`).

---

## 12. Features

- **Join verification** (`src/features/verify.ts`, `verify-pool.ts`): a joined member is restricted and challenged in the chat; a join request is challenged privately and approved on success. Questions come from a pool kept filled by the `guard` slot (five ready questions), with a parameterized local bank used while no guard model is configured or the pool is empty. Two wrong answers or the timeout (10–3 600 s, per chat) remove or decline the member. Pending verifications survive restarts.
- **Moderation** (`src/tools/mod.ts`): `mod_restrict` (mute / unmute), `mod_kick_ban` (kick, ban, unban), `mod_delete_batch` (the target's messages of the last 10 minutes), `mod_pass_verify`, `mod_config_chat`; chat locks through `mod_curfew` jobs. Reply-aware target resolution; never against owners, the bot or chat admins.
- **Digests** (`src/features/digest.ts`): topic-grouped summaries of a group or channel window, chunked and merged for long windows, with links back to the original messages where the platform has them.
- **Web reading** (`src/web/`): `web_fetch_clean` (text, links and image URLs of public pages, RSS / Atom / RDF, X/Twitter posts) and `web_inspect_images` (up to four images per call for vision models).
- **Scheduler** (`src/scheduler/`): persistent `croner` jobs `digest`, `web_push`, `mod_curfew` (permission snapshot and restore), `active_chat` (quiet-hours aware), `agent` (frozen safe tool subset, never `job_manage`, `acl_*` or `sys_*`) and `playbook`. Non-owners hold at most five jobs where they have `task`; every run re-checks the creator's current permissions; five consecutive failures (or a permanent error) pause the job and notify the owner.
- **Playbooks & templates** (`src/playbooks/`): playbooks come from plugins (`definePlaybook`). A run is collect (read-only connectors, full pagination, explicit coverage gaps) → optional `planner` triage with read-only tools → render and deliver → **atomic commit** of `task_states` only after delivery succeeds; any error or truncation keeps the previous baseline and records a failed `task_runs` row. A registered playbook is a template; jobs are created with `job_manage` or `POST /api/jobs` after shared parameter, credential and schedule validation.
- **Read-only connectors** (`src/connectors/`): `ReadOnlyHttpClient` (`GET` / `HEAD`, GraphQL `query` only; anything else throws `ReadOnlyViolationError`), `GitHubReadOnlyClient`, `AdvisoryLookupClient` (GHSA, OSV, NVD, CISA KEV).
- **Formatting** (`src/format/`; the model-facing `FORMAT_RULES` in `src/llm/prompts.ts` teach `||spoiler||`, `<tg-time>` and `:::details`, and point to `chat_react`, `chat_send_poll` and `sandbox_send_file`): zero-dependency GFM-subset Markdown AST compiled per channel format, CJK display-width tables (aligned, card layout, or summary + attachment beyond 20 rows), `DraftStreamer` for streaming previews, `ActionTokenStore` (persisted `act:<id>` tokens re-checking scope, capabilities and user on every press).

---

## 13. Web Admin Console (`src/web-admin/`, `web-admin/`)

- **Always on.** Listens on `ADMIN_WEB_BIND:ADMIN_WEB_PORT`; a non-loopback bind needs `ADMIN_WEB_TRUST_PROXY_BIND=true`. Strict CSP (`script-src 'self'`), no external URLs; API bodies ≤ 64 KiB, plugin uploads ≤ about 8 MiB.
- **Bundle.** `web-admin/` (Svelte 5 + Vite) is built by `pnpm run build:ui` into one HTML file, one stylesheet, one script and the favicon, embedded as `src/web-admin/assets.generated.ts` (gitignored). No `{@html}`, inline styles, external URLs or string code loading; `test/web-admin.test.ts` scans the sources and the bundle.
- **Sections** (hash routes): `#/dashboard`, `#/channels`, `#/models`, `#/agent[/persona|skills|memory|rbac]`, `#/extensions[/market|installed|mcp]`, `#/automation[/jobs|goals|tasks]`, `#/system[/account|vault|network|general|playground]`. Lists open drawers; the live-log terminal docks under every page.
- **Look and language.** `data-theme` (light, dark, system) and `data-accent` (six colours) in local storage; zh-CN and en dictionaries in `web-admin/src/lib/i18n/`, kept in sync by `test/web-admin-i18n.test.ts` (English plural forms are written `"{n} item|{n} items"`).
- **Errors and unsaved edits.** A rejected request body answers `400 { "error", "code": "INVALID_INPUT", "field" }`, where `field` is the dotted path of the first problem; an unexpected failure answers `500` with `"code": "INTERNAL"`. The console shows known codes in the interface language and puts field errors under the field. A drawer or editor with unsaved edits asks before Escape, the backdrop, another section, another tab, sign-out or closing the page drops them; a drawer cannot be dismissed while it saves.
- **Secrets in forms.** A form never reads a secret: a secret field stores a vault secret name; saving creates the secret (`POST /api/secrets` with `kind`, `value`, `allowedConsumers`) or adds the consumer to an existing one.
- **Two-step setup.** The `otpauth://` URI is drawn as an inline SVG QR code by a dependency-free encoder (`web-admin/src/lib/qr.ts`).
- **Permissions and sandbox panels.** The RBAC matrix (**Agent → Permissions**) has a `Code` column next to `Chat`, `Moderate`, `Tasks` and `Grant`. **System → General** holds the sandbox panel: the freedom preset (`sandboxMode`), owner timeout up to 600 s, member quotas (`sandboxCodeTimeoutSec`, `sandboxCodeMaxOutputBytes`, `sandboxCodeAllowNetwork`), the owner-only `/workspace` mount toggle and a workspace reset; `PUT /api/settings` validates every field.
- **Automation tabs.** **Scheduled jobs** (templates, dry runs, history), **Goals** (`GET|POST /api/goals`, `GET|PATCH|DELETE /api/goals/:id`, `POST /api/goals/:id/run`, `GET /api/goals/:id/runs`: create, inspect and edit the objective, success criteria, heartbeat, event triggers, status and `state_md` notes, run now, pause and resume, delete, run history; polls while a goal runs) and **Background tasks** (`GET /api/background-tasks`, `POST /api/background-tasks/:id/cancel`: status, elapsed time, step list, result or error, cancel; polls every few seconds while a task is queued or running). Goals created here act with `ADMIN_ACTOR` on owner authority.
- **Context and sessions.** **System → General → Budgets & limits** holds the context budget preset and the reply time limit; a conversation's own preset is set from **Agent → Memory & chats** (`GET|PUT /api/chats/<scopeKey>/context` → `{ scopeKey, contextBudget, effective, budgetTokens }`, `null` follows the global setting). The model form edits `contextWindow` and `maxOutputTokens` (`POST /api/providers/<id>/models`; the listing returns them for upstream models and back-fills saved models that have none) and shows the learned `tokenRatio`. The Sessions view reads `GET /api/sessions` (§6.7).
- **Fallback chain and egress test.** **Models → Fallback chain** edits the mode; in manual mode `PUT /api/llm/fallback` takes `chain`, an ordered list of 1–5 distinct `{ providerId, modelId }` of enabled providers (the single `providerId` / `modelId` form still works); models new to the manual chain are probed, and a failed probe answers `400` naming the model. **System → Network egress → Active egress → Test latency** calls `POST /api/proxy/test` (§8) for the saved settings; with unsaved edits in the form the console says so instead of testing.
- **Other APIs**: overview, providers and models, slots (`/api/llm/slots/<slot>`, `…/test` for the multimodal ones), chats and verification, ACL and permission inspection, memories and summaries (`GET /api/summaries?scope=<scopeKey>` lists one conversation's threads), jobs and templates (`GET /api/jobs` also names the `timeZone` cron schedules run in; running a job whose template is gone answers `409` with `code: "TEMPLATE_UNAVAILABLE"`), secrets, settings, owners and pairing codes (`POST /api/owners/pairing-code`).

### Logs (`src/logger.ts`)

JSON lines on stdout. Every line also enters a 500-entry ring buffer after secret and server-address redaction. `GET /api/logs/recent` and `GET /api/logs/stream` (Server-Sent Events, `backlog` replay, 10 s heartbeat, at most 8 streams) filter by minimum `level` and `mod` (exact or `prefix*`).

---

## 14. Verification & Release Engineering

- **Unit and integration tests** (`bun test`, `test/`): repositories and migrations, auth and TOTP, vault and key file (POSIX permission cases skipped on Windows), RBAC and tools, inbound pipeline, channel manager and drivers, plugin engine on real ESM bundles, marketplace, SDK lint of the examples, MCP transports (the `SIGTERM` grace case is POSIX-only), proxy router, console sources and i18n, release notes.
- **Real-process tests**: `test/boot.test.ts` (zero-config first boot, banner once, forced setup, restart, `--reset-admin`, `--healthcheck`) and `test/e2e-v040.test.ts`: boot with an empty data directory → token → setup with password + TOTP → sign-in with the second factor → upload and approval of the official OneBot v11 channel plugin (`test/fixtures/channel-onebot`, byte-exact copy of the marketplace bundle) → vault secret → channel instance against a mock OneBot HTTP API → signed events on `/webhooks/channel/<id>` (bad signatures refused) → `/pair` → mock OpenAI-compatible provider → owner turn answered in the chat → skills → playground → `/api/logs/recent` without secrets → `SIGTERM`.
- **`test/e2e-v050.test.ts`** (v0.5 line): the real process again, with a loopback channel plugin uploaded and approved like any bundle and one scripted OpenAI-compatible server for every model. It walks through forced setup → three instances of the plugin's driver (its native tool is offered and routed only in the conversations of the instances that declare it) → the four multimodal slots (assign, probe, clear) → Memory v4 (FTS5 recall, background embedding index, embedding-assisted recall) and the Markdown knowledge base through tools and `/api/kb` → skill evolution in `auto` and `confirm` mode with draft approval → persistent goals (created by the agent, run from the console, woken by a keyword, paused and resumed, completed, deleted) → background tasks (spawned from chat, finished and reported, cancelled from the console) → voice transcription, `media_generate_image`, `media_generate_speech` → `SIGTERM`.
- **`test/e2e-v060.test.ts`** (v0.6.0 Foundation): the real process with the loopback channel plugin (group messages, a lookup tool and a slow tool) and a scripted model that reports realistic token counts. It checks the three English prompt layers and their order → a follow-up answered from the session transcript without calling the tool again, while another member of the same group never receives the tool result → the per-conversation context budget capped at half of the model's window → a backlog of twenty long messages compacted before the turn by the `chat` model (no `digest` model set) → a request refused as too large retried on half the budget without a failure notice → a 50 s tool call: the turn wraps up at the soft deadline and a background task finishes the request → transcript lanes in `/api/sessions` → `SIGTERM`.
- **Documentation check** (`pnpm run docs:check`, `scripts/check-docs.ts`, also `test/docs-check.test.ts`): version and schema stamps, relative links and anchors, and the pairing of English and Chinese pages.
- **Prompt evaluation** (`pnpm run eval:prompts`, `scripts/eval-prompts.ts`): opt-in, driven by `EVAL_*` variables against real models; scenarios for reply language, claimed actions, refusals and transcript follow-ups, written to a Markdown scorecard. Its harness is covered by `test/eval-prompts.test.ts` with scripted models.
- **Container smoke test** (`scripts/smoke.sh`, Linux + Docker): builds the image and runs it with no `-e` flags, `--read-only`, `--cap-drop ALL`, `no-new-privileges`; checks `uid`/`gid` `10001`, zero `CapEff`, `NoNewPrivs`, PID 1, `.secret_key` mode `0600`, one banner, `403 ADMIN_SETUP_REQUIRED`, setup with TOTP (codes computed with the image's Bun), sign-in with a recovery code and with a TOTP code, CSRF, `/api/healthz`, `SIGTERM` exit `0` in under 5 s, restart without a banner and with state kept, and `--reset-admin`.
- **CI** (`.github/workflows/ci.yml`): `test` (build console, typecheck, tests, bundle build; on tags also tag = `package.json` version and the release-notes check), `smoke`, `image` (multi-arch GHCR image on pushes), `release` (on tags: runtime bundle archive `tgseek-vX.Y.Z-bundle.tar.gz` with production `node_modules`, `README.md`, `LICENSE`, `NOTICE`, `.env.example`, plus `SHA256SUMS`; release notes extracted from `CHANGELOG.md`).
- **Release-notes rule**: every `## [vX.Y.Z]` of `CHANGELOG.md` and `docs/zh-CN/CHANGELOG.md` has `### Configuration Changes` / `### 配置变更` covering `compose.yaml` and `.env.example` since the previous tag ("No changes" / "无变更", or every changed line in a `diff` block). `pnpm run release:check` (or `bun run scripts/check-release-notes.ts Unreleased` before the version is set) checks it; `test/release-notes.test.ts` and the tag job enforce it.
