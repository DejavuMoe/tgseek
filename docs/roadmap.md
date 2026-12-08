# Roadmap & Progress Tracker

English | [简体中文](zh-CN/roadmap.md)

> **Current baseline**: `master` · Released `v0.3.3` (Phases 1–6, declarative JSON plugins & official marketplace submodule, Streamable HTTP MCP client & optional Landlock/seccomp sandbox sidecar, cross-protocol web/tweet image vision, whale brand mark & unified Web Admin UI) · DB Schema `v12`
>
> **Verification baseline**: `pnpm run build:ui` · `pnpm run typecheck` (0 errors) · `pnpm test` (602 pass / 0 fail across 36 test files) · `pnpm run release:check` · `pnpm run build` (single binary compiles cleanly) · GitHub Actions CI (`Typecheck & unit tests` + `Container smoke test` Distroless smoke: green)

---

## 1. Phase Overview

| Phase | Scope | Schema | Status | Reference |
| --- | --- | --- | --- | --- |
| **Phase 1** | Distroless container, SQLite WAL, multi-protocol LLM gateway, Scoped RBAC, AI join verification, natural-language moderation, per-group memory, HTML formatter, persona & stickers | `v1`–`v2` | **Shipped (`v0.1.0`)** | [spec.md §1–§7](spec.md) |
| **Phase 2** | Group & channel digests, safe web/RSS fetcher, channel publishing, chat resolution, history query & export | `v2`, `v4` | **Shipped (`v0.1.0`–`v0.1.1`)** | [spec.md §7](spec.md) |
| **Phase 3** | Persistent `croner` scheduler (`digest`, `web_push`, `mod_curfew`, `active_chat`, `agent`), free fallback chain, outbound SOCKS5 proxy, privacy guard, usage metrics, Memory v2, Forum Topics | `v3`, `v5`–`v6` | **Shipped (`v0.1.0`–`v0.2.0`)** | [spec.md §7](spec.md) |
| **Phase 4** | Cordis plugin microkernel (`cordis`), platform-agnostic conversation core, Markdown AST → Telegram HTML compiler, CJK adaptive tables, `<tg-time>`/`<tg-emoji>`, streaming drafts, scoped action tokens, 4-protocol multimodal vision | `v6` | **Shipped (`v0.2.1`)** | PR #1 (`5f4ab1d`) |
| **Phase 5** | Write-only AES-256-GCM Secrets Vault (`.env`-only key), per-task atomic state (`task_states`/`task_runs`), protocol-level read-only HTTP/GraphQL/GitHub/Advisory connectors, Hybrid Playbook engine (`github-security-watch`, `http-json-watch`) | `v7` | **Shipped (`v0.2.1`)** | PR #2 (`c48fb0b`) |
| **Phase 6** | Tiered Memory v3 (owner global memory `scope="global"`, L1 rolling summaries, L2 nightly dedupe/consolidation), owner in-group/DM persona hot-edit, persistent action tokens, zero-CDN embedded Web Admin Console (`web-admin` plugin, 6 views) | `v8`–`v9` | **Shipped (`v0.2.1`)** | PR #3 (`592456b`) |
| **Templates & Console** | Playbooks as task templates (readiness, credential binding, default schedule) with a template API, and a redesigned Web Admin built on one design system | `v10` | **Shipped (`v0.3.0`)** | PR #5 (`734212d`), PR #6 (`07e32e1`) |
| **Plugin SDK** | Compile-time extension plugins (`@tgseek/sdk`): tools, task templates, background loops and per-chat storage under the core's RBAC, read-only egress and write-only vault rules; Web Admin management | `v11` | **Shipped (`v0.3.0`)** | PR #7 (`a5cc589`), [plugin-sdk.md](plugin-sdk.md) |

---

## 2. Detailed Milestone Status

### Phase 1–3 (Released in `v0.1.0` – `v0.2.0`)
- [x] Distroless Debian 13 non-root multi-arch build (`linux/amd64`, `linux/arm64`) with PID 1 graceful shutdown and `--healthcheck`
- [x] Multi-protocol LLM gateway (`openai`, `openai-responses`, `anthropic`, `gemini`), 10 provider presets, two-step connectivity probes, and 3-tier free fallback chain
- [x] Three-layer Zero-Trust Prompting & Scoped RBAC (`chat`, `mod`, `acl`, `task`, `system`)
- [x] Dual-mode AI join verification (5-question pool + local fallback) & natural-language moderation
- [x] Digests, safe SSRF-checked `web_fetch_clean`, `WEB_PROXY` fail-closed SOCKS5 bridge (`warpsocks`), server privacy redactor, and chat history query/export
- [x] Persistent `croner` scheduler (`digest`, `web_push`, `mod_curfew`, `active_chat`, `agent`)
- [x] Usage observability (`usage_events`, `sys_status`), sliding-window rate limiter, Memory v2 (categories, pins, TTL, CJK bigram recall), and Forum Topics isolation

### Phase 4 — Microkernel, Rich Formatting & Vision (PR #1 · `5f4ab1d`)
- [x] `cordis` plugin microkernel (`src/kernel/*`, `PluginManager`, `useTool`/`useChannel`/`useInterval`) with LIFO cleanup
- [x] Dynamic `ToolExecutor.register` / `registerOn` and decoupled `src/agent/conversation.ts` + `src/plugins/channel-telegram.ts`
- [x] Zero-dependency Markdown AST → Telegram HTML compiler (`src/format/*`), 3-tier CJK adaptive tables, `<tg-time>` & `<tg-emoji>`
- [x] `DraftStreamer` (`sendMessageDraft` with 250ms throttle & `typing` fallback) and RBAC-verified `ActionTokenStore` (`act:*`)
- [x] 4-protocol multimodal vision (`LlmContentPart[]`), `modelSupportsVision()`, and in-memory Telegram and web images (up to 8 per turn, 4 MB each, magic-byte checks)

### Phase 5 — Secrets Vault & Hybrid Playbooks (PR #2 · `c48fb0b`)
- [x] Migration `v7` (`secrets`, `task_states`, `task_runs`, `scheduled_jobs.playbook_id`)
- [x] `SecretsVault` (AES-256-GCM + AAD, `.env`-only `SECRET_ENCRYPTION_KEY`, redaction preload) and `sys_secret_manage`
- [x] Protocol-level read-only connectors (`ReadOnlyHttpClient`, `GitHubReadOnlyClient`, `AdvisoryLookupClient` for GHSA/OSV/NVD/CISA KEV) with full pagination & explicit `CoverageGap`
- [x] Three-stage `PlaybookRunner` (collect → LLM triage → render/deliver → atomic state commit) and `playbooks-builtin` plugin
- [x] Built-in `github-security-watch` and `http-json-watch` playbooks wired into `job_manage` (`kind=playbook`) and `JobRunner`

### Phase 6 — Tiered Memory v3 & Embedded Web Admin (PR #3 · `592456b`)
- [x] Owner-only global memory (`scope="global"`, cap 10 pinned) injected before per-chat memory
- [x] Owner `sys_persona_update` usable in groups & DMs with `append` mode; softened default persona & name-independent tone triggers
- [x] Migrations `v8` (`chat_summaries`, `memories.supersedes_id`/`consolidated_at`) & `v9` (`plugin_configs`, `action_tokens`)
- [x] L1 `RollingSummaryService` (every 40 messages) and L2 nightly `consolidateMemories` deduplication
- [x] Persistent `ActionTokenStore` and zero-CDN embedded `web-admin` plugin (loopback/proxy-bind guard, auth/CSRF/CSP/lockout, 6 management views)

### Task Templates & Web Admin Redesign (PR #5 · `734212d`, PR #6 · `07e32e1`)
- [x] Playbook template metadata (`setup`: default cron, credentials, form fields), `describeTemplate` readiness, `job_manage action=templates`, automatic credential binding
- [x] Template API (`GET /api/playbooks`, `POST /api/jobs`) and the Web Admin "Create job" form
- [x] Web Admin redesign: one design system and shared components; CSP-clean bundle with no inline-style code

### Compile-Time Plugin SDK (PR #7 · `a5cc589`)
- [x] Migration `v11` (`plugin_kv`) and `PluginKvRepo`
- [x] `@tgseek/sdk` (`src/sdk/`): `definePlugin`, `defineTool`, `definePlaybook`, `PluginApi` facade (tools, playbooks, `every`, storage, read-only HTTP with vault-backed `auth`)
- [x] Extension plugins mount through `PluginManager` as `kind: "extension"` (default off, LIFO disposal, contributions in `status()`), listed in `src/plugins/extensions.ts`; a failed extension never stops the bot
- [x] Vault consumer `plugin:<id>` (`resolveForPlugin`; `*` excludes plugins)
- [x] Guardrails: tool name/capability/scope/timeout rules, storage quotas, `test/plugin-sdk-lint.test.ts` import and API restrictions
- [x] Web Admin: System → Extension plugins (status, contributions, JSON config), plugin consumers in the vault, plugin templates under Automation
- [x] Tested example `examples/plugins/chat-notes` and bilingual guide [plugin-sdk.md](plugin-sdk.md)

### v0.4.0 Overhaul — Milestone M1: Core & Admin Auth (in development)

A clean break from v0.3.x (no config, schema or Telegram-code compatibility). See [spec.md §0](spec.md#0-v040-core-milestones-m1m2).

- [x] Five-variable environment (`TZ`, `ADMIN_WEB_BIND`, `ADMIN_WEB_PORT`, `ADMIN_WEB_TRUST_PROXY_BIND`, internal `DATA_DIR`); Web Admin always on; runtime settings in the console
- [x] `grammy` / `@grammyjs/auto-retry` removed; `src/bot/` and the `channel-telegram` plugin deleted; platform-agnostic `ActionPort` and `InboundPipeline`
- [x] Auto-generated master key file `<DATA_DIR>/.secret_key` (`0600`, HKDF-SHA256 subkeys, fail closed on a missing key with encrypted data)
- [x] Fresh schema `v1` in `tgseek.sqlite` (TEXT ids, `scope_key` = `<instanceId>:<chat|channel|dm>:<chatId>`), typed repositories
- [x] One-time first-boot token, forced setup (`403 ADMIN_SETUP_REQUIRED`), username + password, pure-TypeScript TOTP with recovery codes, `--reset-admin`, `GET /api/healthz`
- [x] Owner pairing per channel instance through one-time codes
- [x] Unit and integration tests, a real-process boot test, and a container smoke test for the zero-configuration first boot
- [ ] Later milestones: channel plugins (Telegram first) and the console screens to create channel instances; rewrite the remaining v0.3-era sections of `spec.md` and `manual-test.md`

### v0.4.0 Overhaul — Milestone M2: Plugin Engine, SDK v2 & Marketplace v2 (in development)

Replaces compile-time extensions and declarative JSON plugins. See [spec.md §0.7](spec.md#07-plugin-engine-milestone-m2-srcplugins-srcsdk-srcchannelsdriversts) and [plugin-sdk.md](plugin-sdk.md).

- [x] Dynamic ESM loader: host virtual modules for `@tgseek/sdk`, `cordis` and `zod`; content-addressed bundles in `<DATA_DIR>/plugins/<id>/<sha256>.mjs` with `manifest.json`; import screening
- [x] `PluginEngine`: install (always off), enable, disable, configure, reload, hot upgrade with rollback, uninstall; SHA-256 re-check at every start
- [x] SDK v2: `definePlugin` (`risk`, `category`, `permissions`, `configSchema`), `defineTool`, `definePlaybook`, `defineChannelDriver`; `PluginApi` checked against the approved permissions
- [x] Channel drivers: `ChannelDriverRegistry`, multi-instance lifecycle, per-instance secrets, HTTP and proxy mode, webhook and WebSocket routes (moved to `/webhooks/channel/<instanceId>` and `/ws/channel/<instanceId>` in M3)
- [x] Six permission domains, `diffPermissions`, and approval bound to `permissionsHash` for installs and permission-expanding upgrades
- [x] Marketplace v2: online official index, custom sources, installation from two HTTPS URLs or an upload; `/api/marketplace/*` and `/api/plugins/*`
- [x] Console: permission review, approval, manual installation; `src/declarative/*`, `/api/templates/*` and the `dangerous` tier removed
- [x] `test/plugin-engine-v2.test.ts` on real bundles (host singletons, tool and driver lifecycle, hot upgrade 1.0.0 → 1.1.0, approval gate, SHA-256 mismatch, index parsing)
- [ ] Publish generation-2 entries on the `master` branch of `DejavuMoe/tgseek-plugins` (the official source lists nothing installable until then)
- [ ] Console screens for channel instances (REST only for now); `template` and `skill` packages; an English console

### v0.4.0 Overhaul — Milestone M3: Multi-Channel, Persona, Skills, MCP & Egress (in development)

See [spec.md §0.8](spec.md#08-channels-persona-skills-mcp-and-egress-milestone-m3).

- [x] `ChannelManager`: multi-instance CRUD, start/stop/restart, config validation against the driver schema, live status; `/api/channels/*`
- [x] Instance context facades: `inbound.dispatch`, `actions.lookup`, `verification.isPending` (own instance only), `webhookPath`, `wsPath`
- [x] Unified ingress `/webhooks/channel/<instanceId>[/<sub-path>]` and `/ws/channel/<instanceId>`; `/hooks/*` removed
- [x] Three-layer persona (`identity`, `rules`, `ownerPrefs`) with per-scope overrides; whale persona, tone dice and default wake keywords removed; `/api/agent/persona*`
- [x] `SKILL.md` skills: frontmatter, file mirror in `<DATA_DIR>/skills`, HTTPS import, global/per-scope switches, prompt catalog and `skill_read`; `/api/skills/*`
- [x] MCP transports `streamable-http`, `sse` and `stdio` (allowlisted commands, private work directory, minimal environment, vault env secrets, size caps, SIGTERM → SIGKILL); per-tool read/write/destructive switches
- [x] Hot-reloadable `ProxyRouter` with `webAndPlugins` / `llm` / `channelsDefault` policies and per-provider / per-instance overrides, wired into the web fetcher, read-only connectors, LLM adapters, marketplace, MCP and channels
- [x] Live log ring buffer (500) with `GET /api/logs/recent` and the SSE `GET /api/logs/stream`; `POST /api/playground/run`; `GET /api/proxy/status`
- [x] Tests: `channel-manager`, `skills`, `mcp-transports` (real stdio child, legacy SSE), `proxy-router`, and console API tests for persona, skills, logs, playground and MCP tool switches
- [x] Console screens for skills, MCP transports, egress policies, live logs and the playground (delivered in M5)


### v0.4.0 Overhaul — Milestone M5: Web Admin Redesign (in development)

See [spec.md §0.9](spec.md#09-web-admin-console-redesign-milestone-m5).

- [x] Dashboard + drawers console in seven sections (Dashboard, Channels, Models, Agent & RBAC, Extensions, Automation, System & Security) with hash routes and redirects from the old addresses
- [x] Neutral hub brand mark and favicon; light/dark/system theme and six accent colours; English and Chinese with a one-click toggle
- [x] Sign-in and setup wizard with an inline SVG QR code (`web-admin/src/lib/qr.ts`) and recovery codes
- [x] Channels: schema-driven settings, vault secret binding, per-instance proxy, lifecycle, owner pairing, manual binding and revocation
- [x] Agent & RBAC: persona layers, skills, memory and summaries, grant matrix, per-chat join verification
- [x] Extensions: store, installed plugins and MCP servers with per-tool switches; Automation: jobs, dry run, history and the template wizard
- [x] System & Security: account and authenticator, vault with consumer bindings, egress routing and self-check, rate limits, log level, privacy redaction, playground; live-log terminal on every page
- [x] `POST /api/owners` and `PUT /api/chats/:scopeKey/verification`
- [x] Tests: console API tests for both routes, `web-admin-i18n` (every `t()` key exists in both languages), `web-admin-qr` (QR encoder)

### Documentation & AI-Native Governance
- [x] Canonical `AGENTS.md` + `CLAUDE.md` pointer
- [x] Bilingual documentation structure (English default at root/`docs/`, Simplified Chinese at `README.zh-CN.md`/`docs/zh-CN/`)
- [x] Structured roadmap & VPS manual test checklist updated through Phase 6 and the plugin SDK
- [x] Release-notes rule: every release lists `compose.yaml` and `.env.example` changes (exact diff or "No changes"), checked by `pnpm run release:check`, `test/release-notes.test.ts` and the tag CI job

---

## 3. Pre-Release Checklist (Next Tagged Release)

Before bumping `package.json` and pushing a release tag:

- [ ] Decide the target version with the maintainer
- [ ] Complete VPS acceptance verification using [manual-test.md](manual-test.md) for the areas the release touches
- [ ] Consolidate `[Unreleased]` in both changelogs into `## [vX.Y.Z] - YYYY-MM-DD` with Added / Changed / Fixed, **Configuration Changes** (`compose.yaml` and `.env.example`: "No changes" or every changed line in a `diff` block) and Upgrade Notes (`schemaFrom` → `schemaTo` when the schema changes)
- [ ] Update `package.json` `version`, `TGSEEK_VERSION` examples in `.env.example` and the READMEs, and the roadmap baseline
- [ ] Run `pnpm run release:check`, then push the matching `vX.Y.Z` tag; CI re-checks the release notes against the previous tag before publishing images and the GitHub Release

---

## 4. Post-Blueprint Backlog

Candidate enhancements after the Phase 1–6 release (not yet scheduled):

- [x] **Editable per-model vision & protocol override (Schema v10)**: Added `provider_models` catalog supporting multi-model providers (`opencode-go`, `openrouter`, etc.) with per-model `protocol`, `baseUrl`, and `supportsVision` overrides via `sys_provider_models` and Web Admin.
- [x] **MCP remote tools** (Unreleased): owner-managed Streamable HTTP server configurations, scoped registration, per-tool write opt-in, Vault consumers, and an optional isolated sandbox sidecar.
- [ ] **Additional channel plugins**: Discord and Feishu/Lark adapters built as Cordis plugins on top of `src/channels/` and `src/agent/conversation.ts`.
- [ ] **Additional read-only Playbooks**: e.g., release-watcher, status-page monitor, or uptime/TLS certificate expiry watch using the `PlaybookRunner` contract.
- [ ] **English UI toggle in Web Admin**: Optional i18n switch in the embedded Web Admin Console (currently Chinese UI).
