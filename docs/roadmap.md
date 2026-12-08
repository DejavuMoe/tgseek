# Roadmap & Progress Tracker

English | [简体中文](zh-CN/roadmap.md)

> **Current baseline**: `master` · Released `v0.3.2` (Phases 1–6, zero-builtin pluggable Cordis core, generic Secrets Vault v12, departed-chat purge, top-level Permissions & unified Web Admin UI) · DB Schema `v12`
>
> **Verification baseline**: `pnpm run build:ui` · `pnpm run typecheck` (0 errors) · `pnpm test` (573 pass / 0 fail across 34 test files) · `pnpm run release:check` · `pnpm run build` (single binary compiles cleanly) · GitHub Actions CI (`Typecheck & unit tests` + `Container smoke test` Distroless smoke: green)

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
- [ ] **Remote plugins over MCP** *(planned, not implemented)*: connect to owner-configured remote MCP servers (Streamable HTTP client) without loading code into the binary. Remote tools would register through `ToolExecutor` with owner-assigned capabilities and scopes per server, so pruning and re-authorization still apply; tool outputs are treated as untrusted data; server credentials come from the vault (`mcp:<server>` consumers); egress follows the SSRF and `WEB_PROXY` fail-closed rules; off by default and managed in the Web Admin. Write-capable remote tools need an explicit per-tool opt-in.
- [ ] **Additional channel plugins**: Discord and Feishu/Lark adapters built as Cordis plugins on top of `src/channels/` and `src/agent/conversation.ts`.
- [ ] **Additional read-only Playbooks**: e.g., release-watcher, status-page monitor, or uptime/TLS certificate expiry watch using the `PlaybookRunner` contract.
- [ ] **English UI toggle in Web Admin**: Optional i18n switch in the embedded Web Admin Console (currently Chinese UI).
