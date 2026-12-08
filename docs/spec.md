# tgseek Engineering Specification (spec.md)

English | [简体中文](zh-CN/spec.md)

* **Specification Version**: `v2.0.0` — Phases 1–6, task templates and the plugin SDK implemented; latest release `v0.3.0` (see [roadmap.md](roadmap.md))
* **Runtime Stack**: TypeScript + Bun (`bun build --compile` single binary) + `bun:sqlite` (WAL mode)
* **Toolchain**: Pinned in `mise.toml` via mise (Bun `1.4.5`, pnpm `12.26.0`, Node.js `26.14.0` dev-only)
* **Container Base**: `jdxcode/mise:<version>-debian` (builder, cross-compiling on `$BUILDPLATFORM`) → `gcr.io/distroless/cc-debian13:nonroot` (runtime, UID `65532`, no shell)
* **Distribution**: `ghcr.io/dejavumoe/tgseek` (`linux/amd64`, `linux/arm64`) and standalone GitHub Release binaries
* **License**: Apache License 2.0

---

## 0. v0.4.0 Core (Milestone M1)

v0.4.0 is a clean break from v0.3.x: no configuration, database or Telegram-specific code is carried over. This section is the canonical description of the M1 core. **Where sections 1–11 below still mention Telegram, grammY, `.env` settings, schema `v11`, `bot.sqlite`, the heartbeat file or a Distroless single binary, this section takes precedence**; those sections are rewritten as the remaining v0.4.0 milestones land.

### 0.1 Configuration

- The process reads five environment variables and nothing else: `TZ` (`Asia/Shanghai`), `ADMIN_WEB_BIND` (`0.0.0.0`), `ADMIN_WEB_PORT` (`8787`), `ADMIN_WEB_TRUST_PROXY_BIND` (`true`) and the internal `DATA_DIR` (`/data`). An empty environment is a complete configuration.
- Everything else is a runtime setting in `kv_settings`, edited in the Web Admin Console (`src/settings.ts`): rate limits, web proxy, direct web access, sensitive values, public IP detection, log level, dangerous-plugin switch.
- Production dependencies: `zod`, `croner`, `cordis`.
- The service starts with zero channels and zero model providers. The Web Admin Console listens before anything that needs the network.

### 0.2 Master Key File (`src/secrets/keyfile.ts`)

- `<DATA_DIR>/.secret_key`: 32 random bytes as hex, created on the first start with mode `0600` through a temporary file and an atomic rename.
- Later starts read it; if `(mode & 0o077) !== 0` the file is chmod-ed back to `0600` and a warning is logged.
- Subkeys are derived with HKDF-SHA256 (`tgseek:vault`, `tgseek:totp`, `tgseek:session`), so no key is used for two purposes.
- **Fail closed**: when encrypted rows exist (vault secrets or an admin TOTP secret) and the key file is missing, malformed or does not match the stored key check, startup stops with `KeyfileError`. A new key is never generated over existing data.
- Vault secrets name their consumers: `channel:<instanceId>`, `plugin:<id>`, `mcp:<id>`, `template:<id>`, `tool:<name>`. The `*` wildcard covers templates only.

### 0.3 Schema `v1` (`src/db/migrations.ts`)

- One migration, `V1_INIT`, creates the whole schema in `<DATA_DIR>/tgseek.sqlite` (WAL). `LATEST_SCHEMA_VERSION = 1`; a database written by a newer binary is refused untouched. v0.3.x databases are not migrated.
- Tables: `channel_instances`, `owner_identities`, `pairing_codes`, `admin_auth`, `admin_sessions`, `chat_configs`, `messages`, `chat_summaries`, `memories`, `consolidation_runs`, `acl_rules`, `known_users`, `pending_verifications`, `action_tokens`, `scheduled_jobs`, `task_states`, `task_runs`, `providers`, `provider_models`, `model_slots`, `usage_events`, `secrets`, `installed_plugins`, `plugin_kv`, `skills`, `mcp_servers`, `kv_settings`.
- Every id is TEXT. A conversation is a `scope_key`: `<instanceId>:<chat|channel|dm>:<chatId>`, or `global` for owner-wide memory. Users are known per platform, and ownership and ACL rules are bound to a channel instance, so the same user id on another instance is a different person.

### 0.4 Admin Authentication (`src/web-admin/auth.ts`, `totp.ts`)

- **First boot**: a random one-time token is stored as a hash and printed once to stdout in a banner (`ADMIN_AUTH_TOKEN: <token>`), outside the JSON logger. Restarts print nothing.
- `POST /api/auth/login` with `{ token }` opens a 30-minute `setup_only` session. Such a session reaches only `/api/healthz`, `/api/auth/me`, `/api/auth/logout`, `/api/auth/totp/init` and `/api/auth/complete-setup`; every other route answers `403 { "error": "ADMIN_SETUP_REQUIRED", "code": "ADMIN_SETUP_REQUIRED" }`.
- `POST /api/auth/complete-setup` sets the username and password (at least 10 characters, hashed with `Bun.password`), optionally confirms a TOTP secret, invalidates the token and every setup session, and returns an `admin` session.
- Afterwards sign-in is username + password, plus a TOTP code or a one-time recovery code when two-step sign-in is on. TOTP is RFC 6238 (HMAC-SHA1, 6 digits, 30-second steps, one step of drift) in pure TypeScript; an accepted step cannot be replayed. Eight recovery codes are stored as hashes; the TOTP secret is sealed with the `totp` subkey.
- `POST /api/auth/password`, `/api/auth/totp/enable` and `/api/auth/totp/disable` manage the account. Sessions use `HttpOnly; SameSite=Strict` cookies signed with the `session` subkey, a CSRF token on every write, and a 5-failure / 15-minute lockout per client address.
- `GET /api/healthz` needs no session and returns `{ ok: true, version, setupRequired }`.

### 0.5 Command Line (`src/index.ts`, `src/bootstrap.ts`)

| Flag | Behaviour |
| --- | --- |
| `--version` | Prints `vX.Y.Z (<revision>)`; touches nothing. |
| `--healthcheck` | Exit `0` when `http://127.0.0.1:<ADMIN_WEB_PORT>/api/healthz` answers `ok` (the bind address is used when it is a specific one). |
| `--reset-admin` | Replaces the admin account with a new one-time token (printed once), signs every session out and forces the setup again. Other data is kept. |

### 0.6 Channels, Owners and the Inbound Pipeline

- The core holds no platform code. A platform is a `ChannelAdapter` registered in `ChannelRegistry`; the core `ActionPort` (`src/channels/action-port.ts`) sends, chunks, falls back from rich to plain text, scrubs server details and records outgoing messages. An ability a channel lacks is a `ChannelUnsupportedError`, never a crash.
- `InboundPipeline` (`src/agent/inbound.ts`) receives every channel's events: the inbound gate, archiving, wake decision, rate limits, turn scheduling, member events and button presses.
- **Inbound gate**: a direct message from a caller without `chat` is dropped before anything is stored or sent to a model.
- **Owners** are rows in `owner_identities`, bound to one channel instance by redeeming a one-time pairing code (`XXXX-XXXX`, 10 minutes, 5 failed attempts per sender per 15 minutes) that the Web Admin Console issues. The pairing message itself is never archived.

---

## 1. Overview & Design Principles

### 1.1 Product Positioning

**tgseek** is a security-bounded Telegram group assistant and 24/7 automation bot. It is **not** a host-shell or local-computer-control agent (not an OpenClaw replacement): it intentionally excludes shell execution, arbitrary filesystem access, dynamic runtime code loading, and uncontrolled write connectors.

### 1.2 Core Engineering Principles

1. **Minimal Physical Attack Surface**: The runtime container has no `/bin/sh`, no package manager, runs as non-root UID `65532`, and deploys with `read_only: true`, `cap_drop: ALL`, and `no-new-privileges: true`.
2. **Zero-Trust Prompting**: Authorization never relies on prompt instructions. Every request passes three hard code gates: inbound gate, dynamic tool pruning, and `ToolExecutor` re-verification with trusted context injection.
3. **Single-File Self-Contained State**: Configuration, provider keys, RBAC rules, user index, archived messages, tiered memory, encrypted secrets, task states, and scheduled jobs live in `/data/bot.sqlite`.
4. **Additive Schema Evolution**: Schema migrations (`v1`–`v11`) are strictly additive and run automatically at startup. Startup refuses to open a database whose schema version is newer than the binary.

### 1.3 Delivery Phases

| Phase | Scope | Schema | Status |
| --- | --- | --- | --- |
| **Phase 1** | Distroless container, SQLite WAL, multi-protocol LLM gateway, Scoped RBAC, dual-mode AI join verification, natural-language moderation, per-group memory, HTML formatter, persona & stickers | `v1`–`v2` | Implemented & shipped (`v0.1.0`) |
| **Phase 2** | Group/channel digests, SSRF-guarded web/RSS fetch, channel publishing, chat resolution, history query & export | `v2`, `v4` | Implemented & shipped (`v0.1.0`–`v0.1.1`) |
| **Phase 3** | Persistent `croner` scheduler (`digest`, `web_push`, `mod_curfew`, `active_chat`, `agent`), free fallback chain, `WEB_PROXY` SOCKS5 bridge, privacy redactor, usage metrics, Memory v2, Forum Topics | `v3`, `v5`–`v6` | Implemented & shipped (`v0.1.0`–`v0.2.0`) |
| **Phase 4** | Cordis plugin microkernel, platform-agnostic conversation core, Markdown AST → Telegram HTML engine (CJK adaptive tables, `<tg-time>`/`<tg-emoji>`, streaming drafts, scoped action tokens), 4-protocol multimodal vision | `v6` | Implemented on `master` |
| **Phase 5** | Write-only AES-256-GCM Secrets Vault (`.env`-only key), per-task atomic state (`task_states`/`task_runs`), protocol-level read-only HTTP/GraphQL/GitHub/Advisory connectors, Hybrid Playbook engine (`github-security-watch`, `http-json-watch`) | `v7` | Implemented on `master` |
| **Phase 6** | Tiered Memory v3 (owner global memory `scope="global"`, L1 rolling summaries, L2 nightly dedupe/consolidation), owner in-group/DM persona updates, persistent action tokens, zero-CDN embedded Web Admin Console | `v8`–`v9` | Implemented on `master` |

---

## 2. Runtime, Dependency Whitelist & Container Build

### 2.1 Strict Dependency Whitelist

Production `dependencies` in `package.json` are strictly limited to 5 pure JS/TS packages (no ORMs, no HTML/XML DOM libraries, no `.node` native addons):

| Package | Role |
| --- | --- |
| `grammy` | Telegram Bot API framework |
| `@grammyjs/auto-retry` | Automatic `429 Too Many Requests` `retry_after` backoff (max 3 retries, 30s cap) |
| `zod` (v4) | Runtime validation for env config, tool inputs, structured LLM output, and task state; JSON Schema via `z.toJSONSchema()` |
| `croner` | Zero-dependency IANA-timezone 5-part cron scheduler |
| `cordis` | Pure ESM plugin microkernel with typed `Service` DI and LIFO `ctx.effect()` cleanup |

Development dependencies are limited to `typescript` and `@types/bun`. HTTP, SQLite, crypto, password hashing, and HTTP server all use Bun built-ins.

### 2.2 Container Build & PID 1 Lifecycle

- Multi-arch images (`linux/amd64`, `linux/arm64`) cross-compile via `bun build ./src/index.ts --compile --target=bun-linux-{x64,arm64}` on `$BUILDPLATFORM` without QEMU.
- The binary runs directly as **PID 1** inside `gcr.io/distroless/cc-debian13:nonroot` and registers `SIGTERM` / `SIGINT` handlers: stop polling → wait up to 10s for in-flight turns → dispose Cordis plugins in LIFO order → checkpoint SQLite WAL → exit cleanly.
- `HEALTHCHECK` runs `/app/tgseek --healthcheck`, verifying `/data/.heartbeat` was refreshed within 90s (only updated while Telegram polling is active).

---

## 3. Module Architecture & Boundaries

| Module | Responsibility |
| --- | --- |
| `src/kernel/` | `createKernel()`, typed `CoreServices`, `PluginDefinition`, `PluginManager` (enable/disable/reload with LIFO resource disposal), `useTool` / `useChannel` / `useInterval` helpers. |
| `src/plugins/` | Compiled built-in plugins: `channel-telegram`, `playbooks-builtin`, `web-admin`; mounts the extension plugins listed in `src/plugins/extensions.ts`. |
| `src/sdk/` | Extension plugin SDK (`@tgseek/sdk`): `definePlugin`, `defineTool`, `definePlaybook`, the `PluginApi` facade and its runtime (`runtime.ts`) that turns an extension into a kernel `PluginDefinition`. |
| `plugins/` | Manifest of extension plugins compiled into the binary (ships empty); `examples/plugins/` holds tested examples. |
| `src/agent/` | Platform-agnostic conversation core (`conversation.ts`: wake decision, rate limiting, per-chat turn scheduler, prompt assembly, tool loop) and persona definitions (`persona.ts`). |
| `src/channels/` | Platform-independent abstractions (`ChannelPort`, `ChannelAdapter`, `ChannelRegistry`, `TelegramChannelPort`, cross-platform renderer) and scoped keys (`src/scope.ts`). |
| `src/bot/` | Telegram runtime integration: grammY handlers, callback router (`callback.ts`), HTML sanitizer/chunker (`format.ts`), in-memory image fetcher (`media.ts`), sticker sync. |
| `src/format/` | Zero-dependency GFM-subset Markdown AST parser (`markdown-ast.ts`), CJK display-width 3-tier adaptive tables (`table.ts`), Telegram HTML compiler (`renderer.ts`), `DraftStreamer` (`draft.ts`), `ActionTokenStore` (`action-tokens.ts`). |
| `src/llm/` | Multi-protocol adapters (`openai`, `openai-responses`, `anthropic`, `gemini`), 10 provider presets (`presets.ts`) with `modelSupportsVision()`, 2-step connectivity probes, 3-backup free fallback chain, usage recorder. |
| `src/db/` | `bun:sqlite` WAL bootstrap, additive migrations `v1`–`v11` (`migrations.ts`), and typed repositories (`src/db/repo/*`). |
| `src/memory/` | L1 `RollingSummaryService` (`summaries.ts`) and L2 `consolidateMemories` (`consolidator.ts`). |
| `src/secrets/` | AES-256-GCM + AAD `SecretsVault` (`vault.ts`), `.env`-only master key, redaction preload. |
| `src/connectors/` | Protocol-level read-only `ReadOnlyHttpClient` (`http-ro.ts`), `GitHubReadOnlyClient` (`github.ts`), `AdvisoryLookupClient` (`advisory.ts`: GHSA, OSV, NVD, CISA KEV). |
| `src/playbooks/` | `PlaybookDefinition`, `PlaybookRegistry`, `PlaybookRunner`, `github-security-watch`, `http-json-watch`. |
| `src/features/` | AI join verification (`verify.ts`), digests (`digest.ts`), channel publishing, history query & in-memory export. |
| `src/scheduler/` | `JobRunner` and `croner` scheduler for `digest`, `web_push`, `mod_curfew`, `active_chat`, `agent`, `playbook`. |
| `src/tools/` | Tool specifications and `ToolExecutor` (`register` / `registerOn`, RBAC re-check, trusted context injection). |
| `src/web/` | `WebFetcher`, SSRF IP guard (`ssrf.ts`), HTML/RSS extractor (`extract.ts`), in-process authenticated SOCKS5 CONNECT bridge (`socks.ts`), proxy startup self-check. |
| `src/web-admin/` | Zero-CDN embedded admin server (`server.ts`, `routes.ts`, `auth.ts`, `ui.ts` + generated `assets.generated.ts` built from the Svelte 5 source in `web-admin/` by `pnpm run build:ui`). |

---

## 4. Data Model & Schema Migrations (`v1`–`v11`)

All state is stored in `/data/bot.sqlite` with `journal_mode = WAL`, `foreign_keys = ON`, and `busy_timeout = 5000`.

| Version | Migration Name | Tables / Columns Added |
| --- | --- | --- |
| `v1` | Initial schema | `meta`, `providers`, `model_slots`, `acl_grants`, `chat_configs`, `users`, `messages`, `memories` (+ `memories_fts` FTS5 trigram), `pending_verifications`, `scheduled_jobs`, `stickers` |
| `v2` | Persona & settings | `settings` (global key-value store for `base_persona`, fallback config, etc.) |
| `v3` | Scheduled jobs v2 | `scheduled_jobs.title`, `params_json`, `state_json`, `fail_count` |
| `v4` | Chat identity | `chat_configs.username`, `is_member`, username index |
| `v5` | Usage observability | `usage_events` (30-day retention, cleaned daily with `PRAGMA wal_checkpoint(PASSIVE)`) |
| `v6` | Smart memory & threads | `memories.category`, `pinned`, `expires_at`, `updated_at`; `messages.thread_id` |
| `v7` | Vault & task state | `secrets` (AES-256-GCM ciphertext/IV/tag/allowed_playbooks), `task_states`, `task_runs` (90-day retention), `scheduled_jobs.playbook_id` |
| `v8` | Tiered memory v3 | `chat_summaries` (L1 rolling summaries per scope & thread), `memories.supersedes_id`, `consolidated_at` |
| `v9` | Plugin configs & actions | `plugin_configs` (persisted plugin enable/config state), `action_tokens` (persisted short-token callback payloads & RBAC metadata) |
| `v10` | Provider model catalog | `provider_models` (per-provider saved models with optional `protocol`, `base_url`, and `supports_vision` overrides) |
| `v11` | Plugin storage | `plugin_kv` (`plugin_id`, `scope_key`, `key`, `value_json`, `updated_at`; key/value storage of extension plugins, namespaced per plugin and chat scope) |

---

## 5. Multi-Protocol LLM Gateway & Vision

### 5.1 Logical Slots

Four logical slots decouple workloads from concrete models: `chat` (conversation & tools), `guard` (join verification challenges, 4096 tokens / 60s default), `digest` (summaries & L1 rolling summaries), and `planner` (structured reasoning & Playbook triage). Each slot binds to `(providerId, model, temperature, maxTokens, timeoutMs)` and can be hot-swapped after passing a two-step probe (basic reasoning + tool calling).

### 5.2 Supported Protocols & Presets

- **Protocols**: `openai` (Chat Completions, auto-handling `o1`/`o3`/`o4`/`gpt-5` `max_completion_tokens`), `openai-responses` (Responses API with reasoning pass-through and cached token accounting), `anthropic` (preserving `thinking`/`redacted_thinking` across tool loops), `gemini`.
- **Presets**: `opencode-go`, `openai`, `openai-responses`, `anthropic`, `gemini`, `openrouter`, `deepseek`, `xai`, `groq`, `ollama`.
- **Free Fallback Chain**: Scans enabled providers at startup (+15s) and every 24h for tool-capable free models, ranks non-training models first, probes sequentially, and keeps up to 3 verified backups. Primary failures (network/timeout/non-400/413/422 HTTP) trigger automatic failover and primary cooldown (10m for 401/402/403/429, 1m otherwise).

### 5.3 Multimodal Vision (Phase 4)

- User messages accept `string | LlmContentPart[]` (text + base64 image parts) translated across all 4 protocol adapters.
- `modelSupportsVision(providerId, model, override?)` detects vision capability using provider preset metadata and model-name patterns, honoring explicit per-model `supports_vision` overrides from `provider_models`.
- Per-model catalog (`provider_models`, v10) lets multi-model gateways (e.g., `opencode-go`, `openrouter`) define multiple models under one API key with optional per-model `protocol`, `base_url` (auto-matched for `opencode-go`), and `supports_vision` overrides, manageable via `sys_provider_models` or Web Admin.
- Telegram and web images share an eight-image conversation turn budget. Each download is capped at 4 MB while streaming, verified by JPEG/PNG/WebP magic bytes, and processed in memory. Telegram image downloads are skipped for text-only chat models.
- `web_fetch_clean` lists up to ten image URLs from HTML metadata and image tags, or from a public X/Twitter post via FxTwitter. The X lookup shares a timeout with the HTML fallback. The read-only `web_inspect_images` tool requires the `chat` capability and vision support across the chat slot and available fallbacks. It is available in live chat, channel, and DM scopes. It downloads up to four images per call and sends them as transient multimodal input after the textual tool results.

---

## 6. Security Model, Scoped RBAC & Privacy Guard

### 6.1 Scoped RBAC

- **Capabilities**: `chat`, `mod`, `acl`, `task`, `system`.
- **Scopes**: `global`, `chat:<id>`, `channel:<id>`, `dm:<userId>` (and `platform:type:id` for future non-Telegram channels via `src/scope.ts`).
- **Subjects**: `user:<tgId>`, `tg_admin` (group admins), `everyone`.
- **`system` hard-lock**: Hardcoded exclusively to `OWNER_TG_ID`, never stored in `acl_grants`.
- **Three-layer enforcement**: Inbound gate → dynamic tool list pruning → `ToolExecutor` re-verification + trusted `chat_id`/`scope_key` injection.

### 6.2 Outbound Network & Privacy Guard

- **SSRF Protection** for `web_fetch_clean`, `web_inspect_images`, and `ReadOnlyHttpClient` allows only HTTP(S) URLs without credentials. Requests check each redirect for blocked names and IPs, with a 15-second timeout and a 2 MB text or 4 MB image cap. Direct and HTTP proxy connections can resolve the destination again after validation. SOCKS5 sends a locally validated IP. SOCKS5h delegates DNS and the resulting address policy to the proxy, which must block private destinations.
- **Fail-Closed Proxy (`WEB_PROXY`)**: Supports `socks5h://`, `socks5://`, `http(s)://`. Because Bun's `fetch` ignores SOCKS proxies, SOCKS5 runs through an in-process `127.0.0.1` authenticated HTTP CONNECT bridge (`src/web/socks.ts`) while preserving end-to-end TLS. Never falls back to direct egress when configured; Telegram and LLM APIs bypass `WEB_PROXY`.
- **Direct-Access Gate**: Without `WEB_PROXY`, `WEB_DIRECT_ACCESS` defaults to `owner`.
- **Redaction**: Server public IPv4/IPv6 (`/64`), interface IPs, and `SENSITIVE_VALUES` are redacted in tool results and outbound messages outside the owner's DM (including obfuscated forms like `1[.]2[.]3[.]4`). Bot tokens, API keys, and vault secrets are redacted everywhere.

---

## 7. Core Features (Phases 1–3)

- **AI Join Verification**: Direct join (mute + in-group button challenge) and join request (DM challenge + auto-approve). Capacity-5 AI question pool with local parameterized fallback; 2 wrong attempts or timeout → soft-kick / decline.
- **Natural-Language Moderation**: Reply-aware mute, kick, ban, unban, and 10-minute batch message delete; refuses targeting owner, bot, or group admins.
- **Digests & Channel Publishing**: Topic-grouped HTML digests with `<blockquote expandable>` and message jump links (`↗`); chunk-and-merge for long windows; channel publishing with silent delivery.
- **Chat Resolution & Forwarding**: Resolves `@username`, `t.me/...`, `t.me/c/...`, chat title, or `chat_id`; archives `forward_origin` tags with sanitized titles; `chat_lookup` enables owner cross-chat dispatch.
- **Chat History Query & Export**: 30-day search and in-memory `.md`/`.txt`/`.json` export (`sendDocument`); cross-chat owner exports deliver privately to owner DM.
- **Persistent Scheduler (`croner`)**: Supports `digest`, `web_push`, `mod_curfew` (permission snapshot & restore), `active_chat` (quiet-hours aware), `agent` (frozen safe tool subset), and `playbook`. Every execution re-verifies the creator's current permissions; 5 consecutive failures auto-pause and alert the owner.

---

## 8. Microkernel, Rich Formatting & Scoped Actions (Phase 4)

### 8.1 Cordis Microkernel (`src/kernel/`)

- `createKernel()` instantiates a `cordis` `Context` and provides typed core services (`config`, `db`, `repos`, `llm`, `fallback`, `tools`, `channels`, `privacy`, `secrets`, `playbooks`, `http`, `runtimeInfo`, `telegram`, `webAdminDeps`).
- `PluginManager` manages compiled built-in plugins (`channel-telegram`, `playbooks-builtin`, `web-admin`) and extension plugins (§8.3) with persisted enablement (`plugin_configs`) and LIFO disposal of tools, intervals, channels, and HTTP servers. `status()` reports each plugin's `kind` (`builtin` / `extension`), `version`, and what an extension currently registered (`contributes`: tools, playbooks, intervals).
- `src/agent/conversation.ts` is platform-agnostic; `src/plugins/channel-telegram.ts` adapts Telegram updates to the conversation core.

### 8.2 Rich Formatting, Streaming Drafts & Action Tokens (`src/format/`)

- **Markdown → Telegram HTML**: Zero-dependency GFM-subset AST compiler supporting headings, lists, links, blockquotes, fenced code, and tables.
- **CJK 3-Tier Adaptive Tables**: Measures East Asian display width (`wcwidth`-style):
  1. Narrow tables → aligned `<pre>` monospace table.
  2. Wide tables → compact mobile-friendly card layout.
  3. Tables with >20 rows → top summary visible + `<blockquote expandable>` details + optional in-memory `.md` attachment (`attachFullMarkdown`).
- **Bot API 9.x Entities**: Preserves `<tg-time unix="..." format="...">` and `<tg-emoji emoji-id="...">` through sanitizer and chunker.
- **Streaming Drafts & Group Thinking Indicator (`DraftStreamer` / `replaceHtml`)**: Wraps `sendRichMessageDraft` in private chats (250ms throttle, `can_stop` abort support, graceful `typing` fallback); in group chats (where Telegram restricts drafts), explicit wakes send a temporary `<i>思考中…</i>` placeholder edited in place with the final rich reply (`editMessageText` + `rich_message`).
- **Rich Message Delivery (`TelegramActionPort`)**: Every outgoing bot text goes out as a Bot API rich message. `sendHtml`, `sendRichMarkdown` and photo/album caption overflow call `sendRichMessage` with `rich_message.html` (sanitized Telegram HTML; line breaks outside `<pre>` become `<br>` because rich HTML follows HTML whitespace rules); `editHtml` and `replaceHtml` call `editMessageText` with `rich_message`; `sendPlain` sends `rich_message.blocks` paragraphs, which Telegram never parses. When Telegram rejects the markup (`400 … can't parse …`), the chunk is re-sent as paragraph blocks. Rich messages carry no link preview cards, so `link_preview_options` is no longer sent and `channel_publish` has no `linkPreview` argument. Photos, albums, stickers and documents still use their native media methods.
- **Scoped Action Tokens (`ActionTokenStore`)**: Short callback tokens (`act:<id>`) persisted in `action_tokens` (v9), re-verifying `scopeKey`, `requiredCaps`, and `allowedUserId` on every button click.

### 8.3 Compile-Time Plugin SDK (`src/sdk/`, `plugins/`)

Developer guide: [plugin-sdk.md](plugin-sdk.md).

- **Declarative extensions**: Startup reads versioned JSON manifests from `DATA_DIR/plugins/<id>/plugin.json` and `DATA_DIR/templates/<id>.json`. Plugins use the SDK executor, scoped storage and `plugin:<id>` credentials. Standalone templates use `template:<id>` credentials. Catalogs and collectors use the guarded read-only connector. An install from the marketplace verifies the manifest bytes before parsing and registration.
- **Compiled extensions**: extension plugins are static imports listed in `src/plugins/extensions.ts` (`EXTENSION_PLUGINS`) and bundled by `bun build --compile`. There is no runtime code loading. Plugins import only `@tgseek/sdk` (a tsconfig path alias to `src/sdk/index.ts`, which re-exports `z`) and their own files; `test/plugin-sdk-lint.test.ts` rejects other imports and direct use of `fetch`, `Bun`, `process`, `globalThis`, sockets, `eval` and dynamic `import()`. The 5-dependency whitelist is unchanged.
- **Facade, not kernel**: `toPluginDefinition()` turns each plugin into a kernel `PluginDefinition` (`kind: "extension"`, `defaultEnabled: false` unless set, injecting `repos`, `tools`, `tasks`, `log`, `appConfig`, `playbooks`, `secrets`, `http`). `setup(api)` receives `PluginApi` only; every registration is a Cordis effect undone on disable, reload or shutdown. Extensions mount right after `playbooks-builtin`; one that fails at boot is logged and left off.
- **Tools**: `api.tool()` wraps the spec into a core `ToolSpec` (`phase: 3`). Names must match `^[a-z][a-z0-9_]{2,47}$`, may not start with `sys_`, and must be unique. `anyOf` is required; `system` forces `ownerDmOnly`. Default scopes `chat`/`dm`. A 30 s timeout (max 120 s) aborts the tool's signal. The executor's pruning, re-authorization, trusted context and privacy scrubbing apply unchanged.
- **Playbooks and loops**: `api.playbook()` registers into `PlaybookRegistry` (ids `^[a-z][a-z0-9-]{1,63}$`); `api.every()` requires ≥ 60 s, never overlaps, runs through `TaskTracker` and aborts on dispose.
- **Storage**: `plugin_kv` (v11). `api.storage` uses scope `""`; a tool's `ctx.storage` is bound to the trusted scope key. Keys ≤ 200 chars, values ≤ 64 KiB, 5 000 entries per plugin.
- **HTTP and secrets**: `api.http` / `ctx.http` wrap `ReadOnlyHttpClient` (GET, HEAD, GraphQL query). `auth: { secret }` resolves through `SecretsVault.resolveForPlugin()`, which requires `plugin:<id>` in the secret's allowed consumers (`*` covers playbooks, never plugins) and only writes the value into a request header.
- **Web Admin**: `GET /api/plugins` adds `kind`, `description`, `version`, `contributes` and, for extensions, the full config. `PUT /api/plugins/:id/config` answers `400 配置无效：…` for a config the plugin's schema rejects and `409 插件没有启动：…` (redacted cause) when `setup` throws. `GET /api/playbooks` adds `registered` and the providing `plugin` name, and keeps switched-off built-in templates listed.

---

## 9. Secrets Vault & Hybrid Playbooks (Phase 5)

### 9.1 Write-Only Secrets Vault (`src/secrets/vault.ts`)

- Master key `SECRET_ENCRYPTION_KEY` is read strictly from `.env` and **never** written to `/data`.
- Secrets are encrypted with AES-256-GCM + AAD (`secretName` bound as AAD) in `secrets`, with `allowed_playbooks` scoping. Extension plugins are listed there as `plugin:<id>`; `*` never covers them (§8.3).
- `sys_secret_manage` (owner DM only) supports `set`, `list` (metadata only), and `delete`. Plaintexts are preloaded into the privacy redactor at startup and on every write.

### 9.2 Protocol-Level Read-Only Connectors (`src/connectors/`)

- `ReadOnlyHttpClient`: Shares `WebFetcher` proxy/SSRF/redaction policy. Enforces `GET`/`HEAD` for REST and `assertReadOnlyGraphql()` for GraphQL (`mutation`/`subscription` throw `ReadOnlyViolationError`).
- `GitHubReadOnlyClient`: Full pagination for owned active repos, unread notifications, issues/PRs, Dependabot, Code Scanning, and Secret Scanning; strips secret values; 403/404/disabled features surface as explicit `CoverageGap` entries instead of silent zeros.
- `AdvisoryLookupClient`: Read-only lookups against GHSA, OSV, NVD, and CISA KEV.

### 9.3 Three-Stage Hybrid Playbook Engine (`src/playbooks/`)

Playbooks run as `kind="playbook"` scheduled jobs (15-minute execution cap) in three deterministic stages:

1. **Deterministic Collect**: Read-only connectors fetch full paginated datasets using scoped vault credentials.
2. **Controlled LLM Triage**: Optional `planner` slot runs a bounded read-only tool loop (e.g., `gh_read_repo_file`, `advisory_lookup`) to classify new alerts into four states (`confirmed_applicable`, `not_applicable`, `needs_verification`, `informational`), distinguishing verified facts from hypotheses.
3. **Deterministic Render, Deliver & Atomic Commit**: Renders via the rich Markdown engine with bottom action buttons (*Export full Markdown*, *Re-run now*). Only after delivery succeeds does `task_states` commit in a single transaction; any failure or truncation preserves the previous baseline and records a failed `task_runs` row.

Built-in playbooks: `github-security-watch` and `http-json-watch`.

### 9.4 Task Templates (`src/playbooks/templates.ts`)

A registered playbook is a **template**, not a job: enabling it only makes it available. A job is created from it with `job_manage action=create kind=playbook` or from the Web Admin.

* **Template metadata**: `PlaybookDefinition.setup` declares `defaultCron`, the vault credentials it needs (`secrets: [{ param, kind, label, hint, optional? }]`) and the user-facing form fields (`fields`, keyed by `paramsSchema` keys). Field types come from `z.toJSONSchema(paramsSchema)`.
* **Readiness**: `describeTemplate(def, vault)` returns fields, credential candidates (stored secrets authorized for the template, matching `kind` first), `ready`, and `missing` hints that point to the Web Admin vault. The chat tool never asks users to paste tokens into Telegram.
* **Chat path**: `job_manage action=templates` lists templates; credential names are only shown to the owner. On `create`, the owner's lone authorized credential is bound automatically and a missing schedule falls back to `defaultCron`; several candidates require an explicit `secretName`.
* **Web Admin path**: `GET /api/playbooks` returns the template descriptions; `POST /api/jobs` (`{ playbookId, title?, cron, targetChatId, params }`) creates a playbook job as the owner. Both paths share `validateTemplateParams` (schema, owner-only secret binding, secret existence and authorization) plus cron minimum-gap and job-cap checks.

---

## 10. Tiered Memory v3 & Embedded Web Admin (Phase 6)

### 10.1 Four-Tier Memory Model (L0–L3)

| Tier | Storage | Scope & Behavior |
| --- | --- | --- |
| **L0 Working Context** | `messages` (30-day retention) | Recent turns per chat/topic with timestamps and ≥2h dividers. |
| **L1 Rolling Summary** | `chat_summaries` (v8) | `RollingSummaryService` rewrites concise bullet summaries every 40 new messages via `digest` slot (strictly excluding bot internal config/capabilities and permanent rules, clipping at sentence/line boundaries; clearable via `DELETE /api/summaries`). |
| **L2 Long-Term Memory** | `memories` + `memories_fts` | **Owner Global Memory** (`scope="global"`, owner-only, cap 10 pinned, injected as `【全局约定与说话准则】` before per-chat memory) + **Per-Chat Memory** (strictly isolated per chat/DM, FTS5 + CJK bigram recall, categories, TTL, cap 5 pinned, nightly `consolidateMemories` deduplication that never alters pinned or global entries). |
| **L3 Task State** | `task_states` / `task_runs` (v7) | Structured per-job baselines and audit logs, completely isolated from chat memory. |

Owner persona updates (`sys_persona_update`) work in both groups and DMs (owner-only, supports `append`), and default persona wording no longer blocks renaming or custom self-references.

### 10.2 Embedded Web Admin Console (`src/web-admin/`, `web-admin` Plugin)

- Zero external CDN dependencies — HTML/CSS/JS are embedded inside the compiled binary.
- **Off by default** (`ADMIN_WEB_ENABLED=false`). Requires `ADMIN_AUTH_TOKEN` or `ADMIN_PASSWORD_HASH`.
- **Network Guardrail**: Defaults to `127.0.0.1:8787`. Binding any non-loopback address (e.g., `0.0.0.0` in Docker behind `127.0.0.1:8787:8787` or a reverse proxy) requires `ADMIN_WEB_TRUST_PROXY_BIND=true`.
- **Security Controls**: Constant-time auth comparison, `HttpOnly + SameSite=Strict` session cookies, CSRF tokens on mutations, strict `script-src 'self'` CSP, and 5-failure / 15-minute IP lockout.
- **Five Management Sections**: Status (health, 24h/7d/30d usage & hourly trend, fallback), Models (4 slots + multi-model provider catalog & per-model protocol/baseUrl/vision overrides), Chats & Memory (global rules, persona, per-chat memory/L1 summary edit & clear/ACL), Automation (scheduled jobs, L3 state/runs, dry-run preview & playbook templates, including those provided by extension plugins), and System (write-only Secrets Vault that can authorize templates and extension plugins, runtime switches, and extension plugins with status, contributions and JSON config).

---

## 11. Verification & Release Engineering

- **CI Pipeline (`.github/workflows/ci.yml`)**: Runs `pnpm run typecheck`, `pnpm test`, and `bash scripts/smoke.sh` (full Distroless container smoke test against mocked Telegram & LLM upstreams) on every push and PR.
- **Release Pipeline**: Triggered on `vX.Y.Z` tags; verifies tag matches `package.json` and that the release notes list `compose.yaml` and `.env.example` changes since the previous tag (`scripts/check-release-notes.ts`), publishes multi-arch GHCR images (`vX.Y.Z`, `vX.Y`, `latest`, `sha-<commit>`), builds `linux-x64` / `linux-arm64` release tarballs + `SHA256SUMS`, and extracts release notes from `CHANGELOG.md`.
- **Release Notes Rule**: Every `## [vX.Y.Z]` section of `CHANGELOG.md` and `docs/zh-CN/CHANGELOG.md` contains `### Configuration Changes` / `### 配置变更`. For `compose.yaml` and `.env.example` it either says "No changes" / "无变更" or shows every changed line (from `git diff <previous tag>`) in a `diff` block. `pnpm run release:check` runs the check before tagging, `test/release-notes.test.ts` keeps the shape of every release from `v0.3.0` on, and the tag CI job fails before publishing when a changed line is missing.
- **Full Chinese Technical Details**: For granular SQL DDL, prompt templates, and historical Phase 1–6 design rationale, see [docs/zh-CN/spec.md](zh-CN/spec.md).

### Streamable HTTP MCP tools

Owner-managed server configurations live in `kv_settings` under `mcp.servers`. Startup discovery registers tools through `ToolExecutor` with the configured capabilities, scopes, and owner-DM restriction. An unknown write classification requires per-tool opt-in. Destructive tools additionally require the global dangerous-plugin flag and owner DM. Remote results are untrusted and redacted before reaching the model.

Public connections use SSRF-checked addresses, reject redirects, and follow the configured `WEB_PROXY` with no direct fallback. Explicit private-network permission bypasses the public address policy and proxy for an administrator-chosen endpoint. Vault credentials require the exact `mcp:<id>` consumer and honor origin and header bindings when configured.

The optional `tgseek-sandbox` container shares an internal Compose network with the bot. Each invocation has its own temporary directory, a 15-second process-group deadline, and a combined 64 KiB output limit. Landlock confines writes to that directory. Seccomp blocks sockets and process-group escape. Python also disables process creation. Only `PATH` is passed in the interpreter's environment.
