# tgseek Engineering Specification (spec.md)

English | [简体中文](zh-CN/spec.md)

* **Specification Version**: `v2.0.0` — Phases 1–6, task templates and the plugin SDK implemented; latest release `v0.3.0` (see [roadmap.md](roadmap.md))
* **Runtime Stack**: TypeScript + Bun (`bun build --compile` single binary) + `bun:sqlite` (WAL mode)
* **Toolchain**: Pinned in `mise.toml` via mise (Bun `1.4.5`, pnpm `12.26.0`, Node.js `26.14.0` dev-only)
* **Container Base**: `jdxcode/mise:<version>-debian` (builder, cross-compiling on `$BUILDPLATFORM`) → `gcr.io/distroless/cc-debian13:nonroot` (runtime, UID `65532`, no shell)
* **Distribution**: `ghcr.io/dejavumoe/tgseek` (`linux/amd64`, `linux/arm64`) and standalone GitHub Release binaries
* **License**: Apache License 2.0

---

## 0. v0.4.0 Core (Milestones M1–M3, M5)

v0.4.0 is a clean break from v0.3.x: no configuration, database or Telegram-specific code is carried over. This section is the canonical description of the M1 core, the M2 plugin engine and the M3 channel manager, persona, skills, MCP transports and egress routing. **Where sections 1–11 below still mention Telegram, grammY, `.env` settings, schema `v11`, `bot.sqlite`, the heartbeat file or a Distroless single binary, this section takes precedence**; those sections are rewritten as the remaining v0.4.0 milestones land.

### 0.1 Configuration

- The process reads five environment variables and nothing else: `TZ` (`Asia/Shanghai`), `ADMIN_WEB_BIND` (`0.0.0.0`), `ADMIN_WEB_PORT` (`8787`), `ADMIN_WEB_TRUST_PROXY_BIND` (`true`) and the internal `DATA_DIR` (`/data`). An empty environment is a complete configuration.
- Everything else is a runtime setting in `kv_settings`, edited in the Web Admin Console (`src/settings.ts`): rate limits, web proxy, direct web access, sensitive values, public IP detection, log level, high-risk MCP tool switch (`allowDangerousPlugins`) and the egress policies (`proxyRouting`, §0.8). Proxy and routing changes apply without a restart.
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

### 0.7 Plugin Engine (Milestone M2) (`src/plugins/`, `src/sdk/`, `src/channels/drivers.ts`)

Developer guide: [plugin-sdk.md](plugin-sdk.md). This replaces the compile-time extension plugins and declarative JSON plugins of v0.3.x.

- **Bundles** (`esm-loader.ts`): an installed plugin is one ES module at `<DATA_DIR>/plugins/<id>/<sha256>.mjs` beside `manifest.json` (files `0600`, written atomically; bundle ≤ 8 MiB, manifest ≤ 256 KiB). The file name is the SHA-256 of the bytes, so each version has its own module identity. It is imported with `import(pathToFileURL(file).href)`, the only runtime code loading in the process.
- **Host modules**: `registerHostVirtualModules()` registers `@tgseek/sdk`, `cordis` and `zod` with `Bun.plugin()` as virtual modules backed by the host's own instances, so a bundle shares the core's `Context`, `z` and SDK. `inspectBundle()` refuses, before anything is written, a bundle that is not UTF-8 JavaScript, imports anything besides those three and the pure helpers in `ALLOWED_BUILTINS`, or uses `import()` / `require`. This is screening, not a sandbox.
- **Manifest v2** (`permissions.ts`): `schemaVersion: 2`, `id`, `kind` (`plugin`; `template` and `skill` are reserved and refused with `422 UNSUPPORTED_KIND`), `version`, `minCoreVersion`, `risk` (`safe` / `standard` / `elevated`), `category`, `name`, `description`, `author`, `entry`, `permissions`, optional `configSchema`. It mirrors `plugins/scripts/schema.ts` of the marketplace repository. The bundle's default export must be a `definePlugin()` result with the same `id` and `version`, and the same `risk`, `category` and `permissions` when the code declares them (`422 MANIFEST_MISMATCH`).
- **Six permission domains**: `channel` (platform ids), `tools` (tool names), `storage` (`plugin`, `chat`), `network` (host, `*.host`, `*`), `secrets` (vault secret kinds, `*`), `automation` (`interval`, `playbook:<id>`). Lists are canonical (deduplicated, sorted, at most 100 entries). The effective risk is the higher of the declared tier and the tier the permissions imply (`secrets` or `channel` → `elevated`, `network` → `standard`).
- **Approval**: `diffPermissions(prev, next)` returns `{ requiresApproval, riskEscalated, addedDomains, addedNetworkDomains, addedSecrets, addedTools, added, removed, risk, summary }`; entries a previous wildcard covers are not new. Approval is required for a first installation, a higher effective risk, any added entry, a downgrade, and a reinstall of the same version with other bytes. An approval is `{ approved: true, permissionsHash }`, where `permissionsHash` is the SHA-256 of the canonical risk and permission lists; `assertApproved` answers `APPROVAL_REQUIRED` without it and `PERMISSIONS_CHANGED` when the hash is not the one being installed.
- **`PluginEngine`** (`engine.ts`): `install` (always `enabled = false`), `enable`, `disable`, `configure`, `reload`, `uninstall` (optionally purging `plugin_kv`; refused while the plugin owns channel instances) and upgrade through `install` over an existing id. Changes to one plugin run one at a time. An upgrade keeps settings, data and channel instances, swaps a running plugin to the new module, restores the previous version when the new one does not start, and removes the old file afterwards. `loadInstalled()` re-hashes every stored bundle at startup and marks a mismatch as broken instead of importing it; `startEnabled()` mounts the enabled ones after the console is up. State lives in `installed_plugins` (`version`, `sha256`, `bundle_path`, `manifest_json`, `permissions_json`, `source_id`, `enabled`, `config_json`).
- **Facade** (`src/sdk/runtime.ts`): `toPluginDefinition()` turns a plugin into a kernel `PluginDefinition` that waits for `repos`, `tools`, `tasks`, `log`, `appConfig`, `playbooks`, `secrets`, `http` (and `channelDrivers` when it has a `channel` permission). `setup(api)` receives `PluginApi` only (`id`, `config`, `timeZone`, `log`, `tool`, `playbook`, `channel`, `every`, `onDispose`, `storage`, `http`, `secrets`). Every call is checked against the approved permissions (`PluginPermissionError`), and every registration is a Cordis effect undone on disable, reload, upgrade or shutdown.
- **Tools, playbooks, loops, storage, HTTP**: tool names match `^[a-z][a-z0-9_]{2,47}$`, never start with `sys_`, are unique, need `anyOf`, default to scopes `chat`/`dm`, and time out after 30 s (at most 120 s); the executor's pruning, re-authorization, trusted context and privacy scrubbing apply unchanged. Playbook ids match `^[a-z][a-z0-9-]{1,63}$`. `api.every()` needs ≥ 60 s and never overlaps. Storage is `plugin_kv` (`api.storage` plugin-wide, `ctx.storage` bound to the trusted scope key; key ≤ 200 chars, value ≤ 64 KiB, 5 000 entries per plugin). `api.http` / `ctx.http` wrap `ReadOnlyHttpClient` (GET, HEAD, GraphQL query) limited to the hosts in `network`; `auth: { secret }` needs `plugin:<id>` among the secret's consumers and the secret's kind in `secrets`, and only writes the value into a request header.
- **Channel drivers** (`src/channels/drivers.ts`): `api.channel(defineChannelDriver(...))` registers a driver in `ChannelDriverRegistry`. Each row of `channel_instances` (`id`, `plugin_id`, `platform`, `name`, `config_json`, `proxy_mode`, `enabled`, `status_json`) of that platform becomes one adapter created by `createInstance(ctx)` and registered in `ChannelRegistry` under the instance id. The instance context offers validated settings, instance storage, `secrets.resolve()` as consumer `channel:<instanceId>` (the only place plugin code reads a vault plaintext), and `http.fetch()` to the hosts in `network` with redirects not followed. `proxy_mode` is `inherit` (web proxy when configured), `direct` or `proxy` (required); `inherit` and `proxy` never fall back to a direct connection. Disabling the plugin or the instance stops the adapter.
- **Marketplace** (`marketplace.ts`): sources are HTTPS index URLs in `kv_settings` (`marketplace.sources`, at most 20); the official one is `marketplace.json` on the `master` branch of `DejavuMoe/tgseek-plugins`. Indexes (≤ 2 MiB, ≤ 1 000 items, cached 15 minutes) are fetched with the read-only client. A generation-2 item carries the manifest fields, `manifestUrl` + `sha256` and `bundleUrl` + `bundleSha256`; older items are counted as `legacy` and are not installable. Manifest and bundle are verified against the index hashes before the review and again at installation.
- **REST** (`src/web-admin/routes.ts`): `GET /api/plugins`, `GET /api/plugins/:id`, `POST /api/plugins/preview`, `POST /api/plugins/install`, `POST /api/plugins/upload[?preview=1]` (multipart `manifest` + `bundle`), `GET|POST /api/plugins/:id/upgrade`, `POST /api/plugins/:id/enable|disable|reload`, `PUT /api/plugins/:id/config`, `DELETE /api/plugins/:id[?purgeData=1]`; `GET /api/marketplace[?refresh=1]`, `POST /api/marketplace/sources`, `PATCH|DELETE /api/marketplace/sources/:id`, `POST /api/marketplace/preview`, `POST /api/marketplace/install`; `GET|POST /api/channels`, `PATCH|DELETE /api/channels/:id`. Errors are `{ error, code }` with stable codes (`APPROVAL_REQUIRED`, `PERMISSIONS_CHANGED`, `BUNDLE_SHA256_MISMATCH`, `BUNDLE_FORBIDDEN_IMPORT`, `MANIFEST_MISMATCH`, `CORE_TOO_OLD`, `PLUGIN_START_FAILED`, `PLUGIN_HAS_CHANNELS`, …). `approved: true` without `permissionsHash` is `400 APPROVAL_HASH_REQUIRED`.
- **Webhooks**: replaced in M3 by the unified ingress `/webhooks/channel/<instanceId>` and `/ws/channel/<instanceId>` (§0.8).
- **Request limits**: API bodies ≤ 64 KiB, plugin uploads ≤ bundle + manifest limits, webhook bodies and WebSocket messages ≤ 1 MiB (`413`); requests with `Transfer-Encoding` are refused with `411`.


### 0.8 Channels, Persona, Skills, MCP and Egress (Milestone M3)

- **`ChannelManager`** (`src/channels/manager.ts`): the one place that creates, changes, starts, stops, restarts and deletes channel instances (at most 64). Settings are validated against the driver's `instanceConfigSchema` before they are stored (`400 CHANNEL_CONFIG_INVALID`); an instance needs a registered driver (`409 CHANNEL_DRIVER_MISSING`). A view adds the live `state` (`running`, `registered`, `starting`, `stopped`, `disabled`, `unavailable`, `error`), `running`, `driverAvailable`, `health`, `webhookPath` and `wsPath`. The lifecycle itself stays in `ChannelDriverRegistry`, serialized per instance.
- **Instance context**: besides settings, storage, `secrets` (consumer `channel:<id>`) and `http`, every instance gets `inbound.dispatch(event)` (feeds the core pipeline outside the `start` sink; an event of another instance throws, a stopped instance answers `false`), `actions.lookup(token)` (button tokens of its own scopes only) and `verification.isPending(scopeKey, userId)` (its own scopes only), and the paths `webhookPath` / `wsPath`. Plugins never receive the `ActionTokenStore`, the verification service or the channel registry themselves.
- **Unified ingress** (`src/web-admin/server.ts`): `GET|POST|PUT /webhooks/channel/<instanceId>[/<sub-path>]` goes to `handleWebhook(req)`, and the WebSocket upgrade of `GET /ws/channel/<instanceId>` to `handleWebSocketUpgrade(req)`. No admin session, no CSRF token; the driver authenticates each request. A stopped or unknown instance answers `404`; a plain `GET` of the socket path is not a webhook. The M2 paths `/hooks/<id>` are gone.
- **Channel REST** (`src/web-admin/agent-routes.ts`): `GET|POST /api/channels`, `GET /api/channels/drivers`, `POST /api/channels/validate`, `GET|PATCH|DELETE /api/channels/:id`, `GET /api/channels/:id/status`, `POST /api/channels/:id/start|stop|restart` (`start`/`stop` also switch `enabled`; `restart` of a disabled instance is `409 CHANNEL_DISABLED`).
- **Persona** (`src/llm/persona.ts`): three layers stored as one JSON document under `kv_settings.agent_persona`: `identity` (who the bot is, how it talks), `rules` (operating rules) and `ownerPrefs` (free-form owner preferences, empty by default); each ≤ 8 000 characters, a missing layer falls back to the default. A conversation may override any subset in `chat_configs.persona_override_json`. `personaFor(store, scopeKey)` renders the merged layers as `## Identity & style`, `## Operating rules` and `## Owner preferences`. The default (about 15 lines) is a direct, honest, concise assistant that answers in the user's language and does no role-play; there is no character, no tone dice and no default wake keyword. `sys_persona_update` takes `{ layer, text }`, `{ append }` (adds a line to `ownerPrefs`) or `{ reset: true }`. REST: `GET|PUT /api/agent/persona`, `POST /api/agent/persona/reset`, `GET /api/agent/persona/scopes`, `GET|PUT|DELETE /api/agent/persona/scopes/:scopeKey`.
- **Skills** (`src/skills/manager.ts`): a skill is a `SKILL.md` file with YAML frontmatter (`name`, `description` required; `triggers`, `scopes` optional; ≤ 64 KiB, at most 200 skills). Rows live in `skills` (`id`, `name`, `description`, `content_md`, `enabled`, `scopes_json`, `source_url`) and are mirrored atomically to `<DATA_DIR>/skills/<id>/SKILL.md`; a file the operator drops there is adopted, disabled, at startup. Scopes are `global`, a scope type (`chat`, `channel`, `dm`) or a full scope key. HTTPS import (`importUrl`) uses the read-only client on the owner's behalf (proxy and SSRF rules apply) and stores the skill disabled. The prompt gets a compact catalog of the skills active in the conversation (id, name, one line and triggers, ≤ 1 500 characters); the model loads a body with the read-only tool `skill_read` (`chat` capability, ≤ 12 000 characters, only skills enabled for the trusted scope). Skills are instructions, never permissions. REST: `GET|POST /api/skills`, `POST /api/skills/import-url`, `GET|PUT|PATCH|DELETE /api/skills/:id`, `POST /api/skills/:id/enable|disable`.
- **MCP** (`src/mcp/`): servers live in `mcp_servers` (transport, URL or command, arguments, vault credential, capabilities, scopes, owner-DM-only flag, write/destructive allow lists, proxy mode, plus `options_json` for `env`, `allowPrivateNetwork`, header name/scheme, `disabledTools` and `timeoutMs` ≤ 120 s). Transports:
  - `streamable-http` (default): JSON or SSE responses, `Mcp-Session-Id`, protocol negotiation (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`).
  - `sse` (legacy HTTP+SSE): one `GET` event stream; the `endpoint` event must name a URL on the stream's own origin; requests are `POST`ed there and answered by `message` events.
  - `stdio`: `Bun.spawn` of an allowlisted command (`bunx`, `npx`, `uvx`, `bun`, `node`, `uv`, `python3`) as an argv array (no shell) in `<DATA_DIR>/mcp-work/<id>` with a minimal environment (`PATH`, `TZ`, `LANG`, a private `HOME` and cache directories, the operator's plain variables and vault secrets released to `mcp:<id>`); newline-delimited JSON-RPC, server `ping` answered, 512 KiB per message, 64 MiB per session, SIGTERM then SIGKILL after 2 s.
  Every response is size-capped and scrubbed of the server's credentials before it reaches the model. A tool is registered only when it is not switched off, is read-only or on the write list, and — when destructive — is on the destructive list, the high-risk switch is on and the server is owner-DM-only. REST: `GET /api/mcp/transports`, `GET|POST /api/mcp/servers`, `GET|PATCH|DELETE /api/mcp/servers/:id`, `POST /api/mcp/servers/:id/sync|test`, `PUT /api/mcp/servers/:id/tools/:tool` (`{ enabled?, write?, destructive? }`).
- **`ProxyRouter`** (`src/web/proxy-router.ts`): holds the web proxy (SOCKS5/5h through the in-process bridge, or HTTP) and swaps it when the runtime settings change, without a restart; the old bridge stops after the swap, an unchanged working proxy is kept. `proxyRouting` in the runtime settings sets a policy per domain: `webAndPlugins` (web fetching, read-only connectors, playbooks, marketplace and skill downloads; default `inherit`), `llm` (model providers; default `direct`, per-provider overrides in `providers`), `channelsDefault` (channel instances with `proxy_mode = inherit`; default `inherit`). `inherit` uses the proxy when one is configured; `proxy` requires it. Consumers ask per request, and a request that should use the proxy fails closed when it is missing or broken; a broken proxy also closes direct web access. MCP HTTP servers follow their own `proxyMode` within `webAndPlugins`; a stdio server's own traffic is not routed. `GET /api/proxy/status` shows kind, endpoint (never credentials), health, generation and policies.
- **Live logs** (`src/logger.ts`): every log line also goes to an in-memory ring buffer (500 entries) with subscribers, after secret redaction and the server-address redactor. `GET /api/logs/recent` and `GET /api/logs/stream` (Server-Sent Events, `backlog` replay, 10 s heartbeat, at most 8 streams) filter by minimum `level` and `mod` (exact or `prefix*`).
- **Playground** (`src/llm/playground.ts`): `POST /api/playground/run` sends one message to a slot or a provider + model with the persona (optionally a conversation's override), the skills catalog and mock tools. `skill_read` runs for real (read-only); mock tools return their canned `result`; nothing else runs and nothing is sent to or stored for a chat. Up to 4 rounds; the answer reports text, tool calls, usage, latency per call and the system prompt that was sent (redacted).
---

### 0.9 Web Admin Console Redesign (Milestone M5)

- **Source and bundle.** `web-admin/` (Svelte 5 + Vite, devDependencies only) is built by `pnpm run build:ui` into one HTML file, one stylesheet, one script and the favicon, embedded as `src/web-admin/assets.generated.ts`. No `{@html}`, inline `style`, external URL, native select/checkbox or code loading by string; `test/web-admin.test.ts` scans the sources and the bundle.
- **Structure.** Seven sections addressed by hash route (`#/dashboard`, `#/channels`, `#/models`, `#/agent[/persona|skills|memory|rbac]`, `#/extensions[/market|installed|mcp]`, `#/automation`, `#/system[/account|vault|network|general|playground]`). Lists open drawers for editing; the live-log terminal docks under every page and reads `GET /api/logs/recent` and the SSE `GET /api/logs/stream`.
- **Look and language.** `data-theme` (`light`, `dark`, system) and `data-accent` (`blue`, `emerald`, `violet`, `amber`, `rose`, `slate`) live in the browser's local storage. Strings come from per-area dictionaries in `web-admin/src/lib/i18n/` (zh-CN and en, `{name}` placeholders); `test/web-admin-i18n.test.ts` checks that both languages carry the same keys and that every literal `t()` key exists.
- **Secrets in forms.** A form never reads a secret. A secret field stores a vault secret name in the configuration; on save the console either creates the secret (`POST /api/secrets` with `kind`, `value` and `allowedConsumers: ["<kind>:<id>"]`) or adds the consumer to an existing one (the same call without `value`). Consumers are `channel:<instanceId>`, `plugin:<id>`, `mcp:<id>`, `template:<id>` and `tool:<name>`.
- **Two-factor setup.** The `otpauth://` link is drawn as an inline SVG QR code by a dependency-free encoder (`web-admin/src/lib/qr.ts`: byte mode, error correction M, versions 1 to 10).
- **Added API.** `POST /api/owners` (`{ instanceId, userId, displayName? }`, the channel must exist; the identity is stored with `verified_via = web_admin`) and `PUT /api/chats/:scopeKey/verification` (`enabled`, `timeoutSec` 10 to 3600; only the named fields change). `GET /api/chats` returns `verifyEnabled` and `verifyTimeoutSec`. Both sit behind the admin session and CSRF checks like every other mutation.
## 1. Overview & Design Principles

### 1.1 Product Positioning

**tgseek** is a security-bounded Telegram group assistant and 24/7 automation bot. It is **not** a host-shell or local-computer-control agent (not an OpenClaw replacement): it intentionally excludes shell execution, arbitrary filesystem access, code loading outside the plugin engine (§0.7), and uncontrolled write connectors.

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
| `src/plugins/` | Plugin engine (§0.7): ESM loader, permissions and approval, `PluginEngine`, `MarketplaceService`, reserved ids; the built-in list is empty. |
| `src/sdk/` | Plugin SDK v2 (`@tgseek/sdk`): `definePlugin`, `defineTool`, `definePlaybook`, `defineChannelDriver`, the `PluginApi` facade and its runtime (`runtime.ts`) that turns a plugin into a kernel `PluginDefinition`. |
| `plugins/` | Git submodule of the official marketplace repository (not compiled into the core); `examples/plugins/` holds tested examples. |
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
- `PluginManager` mounts plugin definitions as Cordis fibers and disposes their tools, playbooks, intervals and channel drivers on disable. Installed plugins are added, replaced and removed at runtime by `PluginEngine` (§0.7); enablement and settings persist in `installed_plugins`. `status()` reports each plugin's `kind`, `version`, and what it currently registered (`contributes`: tools, playbooks, channels, intervals).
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

### 8.3 Plugin SDK v2 and the Plugin Engine

See §0.7 and the developer guide [plugin-sdk.md](plugin-sdk.md).

---

## 9. Secrets Vault & Hybrid Playbooks (Phase 5)

### 9.1 Write-Only Secrets Vault (`src/secrets/vault.ts`)

- Master key `SECRET_ENCRYPTION_KEY` is read strictly from `.env` and **never** written to `/data`.
- Secrets are encrypted with AES-256-GCM + AAD (`secretName` bound as AAD) in `secrets`, with `allowed_playbooks` scoping. Plugins are listed there as `plugin:<id>`; `*` never covers them (§0.7).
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

- Zero external CDN dependencies — HTML/CSS/JS are embedded in the Bun bundle. See §0.9 for the current layout.
- **Always on.** First sign-in uses the one-time `ADMIN_AUTH_TOKEN`, then a username and password are set (see §0.4).
- **Network Guardrail**: Defaults to `127.0.0.1:8787`. Binding any non-loopback address (e.g., `0.0.0.0` in Docker behind `127.0.0.1:8787:8787` or a reverse proxy) requires `ADMIN_WEB_TRUST_PROXY_BIND=true`.
- **Security Controls**: Constant-time auth comparison, `HttpOnly + SameSite=Strict` session cookies, CSRF tokens on mutations, strict `script-src 'self'` CSP, and 5-failure / 15-minute IP lockout.
- **Six Management Sections**: Status (health, 24h/7d/30d usage & hourly trend, fallback), Models (4 slots + multi-model provider catalog & per-model protocol/baseUrl/vision overrides), Chats & Memory (global rules, persona, per-chat memory/L1 summary edit & clear/ACL), Automation (scheduled jobs, L3 state/runs, dry-run preview & playbook templates, including those provided by plugins), Plugins & Templates (installed plugins with status, permissions, contributions and settings; the plugin store with permission review; manual installation), and System (write-only Secrets Vault that can authorize templates and plugins, and runtime switches).

---

## 11. Verification & Release Engineering

- **CI Pipeline (`.github/workflows/ci.yml`)**: Runs `pnpm run typecheck`, `pnpm test`, and `bash scripts/smoke.sh` (full Distroless container smoke test against mocked Telegram & LLM upstreams) on every push and PR.
- **Release Pipeline**: Triggered on `vX.Y.Z` tags; verifies tag matches `package.json` and that the release notes list `compose.yaml` and `.env.example` changes since the previous tag (`scripts/check-release-notes.ts`), publishes multi-arch GHCR images (`vX.Y.Z`, `vX.Y`, `latest`, `sha-<commit>`), builds `linux-x64` / `linux-arm64` release tarballs + `SHA256SUMS`, and extracts release notes from `CHANGELOG.md`.
- **Release Notes Rule**: Every `## [vX.Y.Z]` section of `CHANGELOG.md` and `docs/zh-CN/CHANGELOG.md` contains `### Configuration Changes` / `### 配置变更`. For `compose.yaml` and `.env.example` it either says "No changes" / "无变更" or shows every changed line (from `git diff <previous tag>`) in a `diff` block. `pnpm run release:check` runs the check before tagging, `test/release-notes.test.ts` keeps the shape of every release from `v0.3.0` on, and the tag CI job fails before publishing when a changed line is missing.
- **Full Chinese Technical Details**: For granular SQL DDL, prompt templates, and historical Phase 1–6 design rationale, see [docs/zh-CN/spec.md](zh-CN/spec.md).

### Streamable HTTP MCP tools

Owner-managed server configurations live in `kv_settings` under `mcp.servers`. Startup discovery registers tools through `ToolExecutor` with the configured capabilities, scopes, and owner-DM restriction. An unknown write classification requires per-tool opt-in. Destructive tools additionally require the global high-risk MCP tool switch and owner DM. Remote results are untrusted and redacted before reaching the model.

Public connections use SSRF-checked addresses, reject redirects, and follow the configured `WEB_PROXY` with no direct fallback. Explicit private-network permission bypasses the public address policy and proxy for an administrator-chosen endpoint. Vault credentials require the exact `mcp:<id>` consumer and honor origin and header bindings when configured.

The optional `tgseek-sandbox` container shares an internal Compose network with the bot. Each invocation has its own temporary directory, a 15-second process-group deadline, and a combined 64 KiB output limit. Landlock confines writes to that directory. Seccomp blocks sockets and process-group escape. Python also disables process creation. Only `PATH` is passed in the interpreter's environment.
