# AGENTS.md

> Engineering contract and operating guide for AI coding agents working on **tgseek**.
>
> **Language policy**: Repository documentation defaults to **English** (`README.md`, `AGENTS.md`, `CHANGELOG.md`, `docs/*.md`). Simplified Chinese companion docs live at `README.zh-CN.md` and `docs/zh-CN/*.md`. Keep both languages in sync when changing architecture, configuration, or user-facing behavior.

---

## 1. Project Identity & Scope

**tgseek** is a security-first Telegram group assistant and 24/7 automation bot packaged as a single compiled Bun binary running inside a shell-less Distroless container.

- **What tgseek IS**: AI join verification, natural-language group moderation, Scoped RBAC, tiered memory (owner global rules + per-chat isolated memory + rolling summaries + isolated task state), multi-protocol LLM gateway (with multimodal vision and free fallback chains), scheduled digests/jobs, read-only Secrets Vault + deterministic Hybrid Playbooks, an optional embedded Web Admin Console, and compile-time extension plugins built on `@tgseek/sdk`.
- **What tgseek IS NOT**: It is **not** a host-shell or local-computer-control agent (not an OpenClaw replacement). Never add shell execution, arbitrary host filesystem access, dynamic runtime code loading, or uncontrolled write connectors.

---

## 2. Repository Map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Process entrypoint, PID 1 signal handling (`SIGTERM`/`SIGINT`), Cordis kernel bootstrap, CLI flags (`--version`, `--healthcheck`). |
| `src/config.ts` | Zod-validated environment configuration (`TG_*`, `LLM_*`, `WEB_*`, `SECRET_ENCRYPTION_KEY`, `ADMIN_WEB_*`). |
| `src/kernel/` | Cordis microkernel wrapper (`createKernel`, typed `CoreServices`, `PluginManager`, `useTool`/`useChannel`/`useInterval`). |
| `src/plugins/` | Built-in compiled plugins (`channel-telegram`, `playbooks-builtin`, `web-admin`); mounts the extension plugins from `src/plugins/extensions.ts`. |
| `src/sdk/` | Extension plugin SDK (`@tgseek/sdk` tsconfig alias): `definePlugin`/`defineTool`/`definePlaybook`, `PluginApi` facade, and `runtime.ts` (`toPluginDefinition`: tool wrapping, storage quotas, vault-backed read-only HTTP). |
| `plugins/` | Git submodule containing the official marketplace catalog and declarative bundles. |
| `examples/plugins/` | Tested example extension plugins (`chat-notes`); not compiled into the binary. |
| `src/agent/` | Platform-agnostic conversation core (`conversation.ts`: wake logic, rate limit, turn scheduler, prompt assembly) and personas (`persona.ts`). |
| `src/bot/` | Telegram adapter layer (grammY wiring, callback router, HTML sanitizer/chunker, in-memory image download `media.ts`, sticker sync). |
| `src/channels/` | Multi-platform channel abstractions (`ChannelPort`, `ChannelAdapter`, `ChannelRegistry`, cross-platform formatting). |
| `src/format/` | Zero-dependency Markdown AST → Telegram HTML compiler, CJK adaptive tables, `<tg-time>`/`<tg-emoji>`, `DraftStreamer`, `ActionTokenStore`. |
| `src/llm/` | Multi-protocol LLM gateway (`openai`, `openai-responses`, `anthropic`, `gemini`), provider presets (`presets.ts`), probing, fallback chain, usage logging. |
| `src/db/` | `bun:sqlite` (WAL) connection, additive schema migrations (`migrations.ts`, currently **v11**), and repositories (`src/db/repo/*`). |
| `src/memory/` | Tiered memory v3: L1 rolling summaries (`summaries.ts`), L2 nightly consolidation & deduplication (`consolidator.ts`). |
| `src/secrets/` | AES-256-GCM + AAD write-only `SecretsVault` (`vault.ts`) with redaction preloading. |
| `src/connectors/` | Strictly read-only HTTP/GraphQL client (`http-ro.ts`), GitHub read-only connector (`github.ts`), and vulnerability advisory lookup (`advisory.ts`). |
| `src/playbooks/` | Hybrid Playbook engine (`PlaybookRunner`, `PlaybookRegistry`) and built-in playbooks (`github-security-watch`, `http-json-watch`). |
| `src/features/` | Join verification (`verify.ts`), group/channel digests (`digest.ts`), channel publishing, chat history query/export. |
| `src/scheduler/` | `croner`-backed persistent job scheduler (`JobRunner`, `mod_curfew`, `web_push`, `active_chat`, `digest`, `agent`, `playbook`). |
| `src/tools/` | Tool specifications, Zod schemas, `ToolExecutor` (dynamic register/unregister, RBAC re-check, trusted context injection). |
| `src/web/` | Outbound `WebFetcher`, SSRF guard (`ssrf.ts`), HTML/RSS extractor (`extract.ts`), in-process SOCKS5 CONNECT bridge (`socks.ts`), proxy self-check. |
| `src/web-admin/` | Zero-CDN embedded Web Admin Console server (loopback/proxy-bind guard, auth/CSRF/CSP/lockout, REST API); serves `assets.generated.ts` (gitignored, built by `pnpm run build:ui`). |
| `web-admin/` | Svelte 5 + Vite source of the admin UI (devDependencies only; no `{@html}`, no inline styles, no external URLs). |
| `src/util/` | Rate limiter (`ratelimit.ts`), time utilities, background task helpers. |
| `test/` | Unit and integration tests (`bun test`), plus container smoke mock (`test/smoke/mock-upstream.ts`). |
| `docs/` | Canonical English engineering docs (`README.md`, `spec.md`, `roadmap.md`, `manual-test.md`) and Chinese companions (`docs/zh-CN/`). |
| `scripts/smoke.sh` | End-to-end Distroless Docker container smoke test against mocked Telegram & LLM upstreams. |

---

## 3. Hard Architectural Invariants

### Official marketplace submodule

- `plugins/` is the `DejavuMoe/tgseek-plugins` Git submodule. It holds official declarative plugins, templates, and `marketplace.json`.
- Regenerate `marketplace.json` with `bun run scripts/build-index.ts` inside `plugins/`. Commit and push there before committing the updated submodule pointer in tgseek.
- Core plugins such as `channel-telegram` and `web-admin` and the declarative primitives live in `src/` and ship with every release.
- Docker images bundle the core only and enable the official marketplace by default.

Agents **MUST NOT** violate any of the following invariants:

1. **Distroless No-Shell Runtime**:
   - Runtime container is `gcr.io/distroless/cc-debian13:nonroot` (UID `65532`, no `/bin/sh`, `read_only: true`, `cap_drop: ALL`, `no-new-privileges`).
   - Binary runs as PID 1 and must handle `SIGTERM` / `SIGINT` cleanly (stop polling, drain active turns, checkpoint WAL, close SQLite).
   - Never depend on shell commands, external binaries, or writing outside `DATA_DIR` (`/data`) and `/tmp`.
2. **Strict 5-Dependency Runtime Whitelist**:
   - Production `dependencies` in `package.json` are strictly limited to: `grammy`, `@grammyjs/auto-retry`, `zod`, `croner`, `cordis`.
   - **Forbidden**: ORMs (Prisma/Drizzle), heavy loggers, HTML/XML DOM libraries, external CDN assets, or native `.node` C++ addons. Use Bun built-ins (`bun:sqlite`, `fetch`, `crypto`, `Bun.serve`, `Bun.password`).
3. **Zero-Trust Prompting (Three-Layer Security Enforcement)**:
   - Never rely on prompt wording for authorization. Enforce in code at: (a) inbound gate, (b) dynamic tool list pruning, and (c) `ToolExecutor` re-verification with trusted `chat_id`/`scope_key` injection (strip model-supplied overrides).
   - `system` capability is hardcoded to `OWNER_TG_ID` only and never persisted to the database.
   - Non-owner memory and data are strictly isolated per scope; owner global memory (`scope="global"`, cap 10) is writable only by `OWNER_TG_ID`.
4. **SQLite WAL & Additive Migrations**:
   - All persistent state lives in `/data/bot.sqlite` (current schema: **v11**).
   - Migrations in `src/db/migrations.ts` must be strictly additive and idempotent. Never rewrite historical migrations. Reject startup if DB schema is newer than the binary.
5. **Secrets, Privacy & Network Guardrails**:
   - `SECRET_ENCRYPTION_KEY` lives **only** in `.env` — never persist it to `/data` or SQLite.
   - `SecretsVault` is write-only at the API/tool/UI boundary; plaintext secrets must never be returned to LLMs, Telegram chats, logs, or Web Admin responses, and must be registered with the privacy redactor on startup and write.
   - When `WEB_PROXY` is configured, outbound web fetching and read-only connectors **fail closed** (never fall back to direct egress). Telegram Bot API and LLM providers bypass `WEB_PROXY`.
   - `web-admin` is disabled by default (`ADMIN_WEB_ENABLED=false`) and refuses non-loopback binds unless `ADMIN_WEB_TRUST_PROXY_BIND=true` is explicitly set.
6. **Playbook Safety & Atomic State**:
   - Playbook connectors are protocol-level read-only (`GET`/`HEAD` and GraphQL `query` only; mutations and write verbs throw `ReadOnlyViolationError`).
   - `task_states` must only commit after report delivery succeeds; any error or truncation preserves the previous baseline and records a failed `task_runs` entry.
7. **Extension Plugins (`docs/plugin-sdk.md`)**:
   - Compiled extensions use static imports in `src/plugins/extensions.ts`. Declarative plugins and templates under `DATA_DIR` are validated JSON executed by built-in primitives. Never load runtime code with `import()`, `require`, `eval`, or `new Function`.
   - Plugin code imports only `@tgseek/sdk` and its own files, and never adds dependencies; `test/plugin-sdk-lint.test.ts` enforces this. Do not weaken that test to make a plugin pass.
   - Plugins get `PluginApi`, never the Cordis `Context`, repositories, the bot or the LLM registry. New capabilities go into the SDK facade with the same guarantees (RBAC through `ToolExecutor`, scope-bound storage, read-only egress, vault plaintext never handed to plugin code).
   - A vault secret is available to a plugin only when its allowed consumers list `plugin:<id>`; `*` never covers plugins.
   - Remote plugins over MCP are roadmap-only; do not implement them unless asked.
8. **Versioning & CI Coupling**:
   - **Never bump `package.json` `version`** unless the user explicitly asks to cut a release.
   - Preserve `## [vX.Y.Z]` headings in `CHANGELOG.md` — `.github/workflows/ci.yml` extracts release notes from `CHANGELOG.md` via `awk` and packages `README.md`, `LICENSE`, `NOTICE`, `.env.example` into release tarballs.
   - **Every release states its configuration changes.** Each `## [vX.Y.Z]` section of `CHANGELOG.md` and `docs/zh-CN/CHANGELOG.md` has `### Configuration Changes` / `### 配置变更` covering `compose.yaml` and `.env.example` since the previous tag: either "No changes" / "无变更" for a file, or every changed line in a ```` ```diff ```` block plus what operators must do. Any PR that edits either file records its diff under `[Unreleased]` → Configuration Changes in both languages right away. Run `pnpm run release:check` before tagging; `test/release-notes.test.ts` and the tag CI job enforce the rule (`scripts/check-release-notes.ts`). Never weaken the check to pass a release.

---

## 4. Toolchain & Verification Commands

Toolchain versions are pinned in `mise.toml` (Bun `1.4.5`, pnpm `12.26.0`, Node `26.14.0` dev-only).

```bash
mise trust && mise install
pnpm install --frozen-lockfile

# Required checks before committing any code change:
pnpm run typecheck          # tsc --noEmit (0 errors required)
pnpm test                   # bun test (all tests must pass)
pnpm run build              # bun build --compile -> ./dist/tgseek

# Container end-to-end smoke test (Linux / WSL with Docker):
pnpm run smoke              # bash scripts/smoke.sh

# Before pushing a release tag (compares compose.yaml / .env.example with the previous tag):
pnpm run release:check      # bun run scripts/check-release-notes.ts
```

> **Windows note**: `pnpm run build` compiles a native binary; for Linux container verification or `scripts/smoke.sh`, run inside WSL/Linux or rely on GitHub Actions CI (`Container smoke test`).

---

## 5. Development & Documentation Workflow

1. **Branching & PRs**: Work on a descriptive feature/fix/docs branch (never commit directly to `master` when PR workflow is active). Ensure GitHub Actions CI (`Typecheck & unit tests` + `Container smoke test`) is green before merging.
2. **Untracked local files**: Do not blindly `git add .` — check `git status` first (e.g. local `assets/` sticker scratch files must remain untracked unless requested).
3. **Keep Docs & Progress in Sync**:
   - Architecture, schema, tool, or security boundary change → update `docs/spec.md` and `docs/zh-CN/spec.md`.
   - Phase, milestone, or backlog change → update `docs/roadmap.md` and `docs/zh-CN/roadmap.md`.
   - User-visible feature, config var, or behavior change → update `README.md`, `README.zh-CN.md`, `CHANGELOG.md` (`[Unreleased]`), and `docs/manual-test.md` / `docs/zh-CN/manual-test.md`.
   - `compose.yaml` or `.env.example` change → add the exact changed lines in a `diff` block under `### Configuration Changes` (`### 配置变更`) of `[Unreleased]` in both changelogs (see invariant 8).
4. **Writing Style**: Keep code, architecture, and user-facing docs simple, clear, and structured. Avoid unnecessary backend jargon in user-facing copy.

---

## 6. Documentation Index

- [README.md](README.md) ([简体中文](README.zh-CN.md)) — Overview, features, quick start, configuration, and operations.
- [docs/README.md](docs/README.md) ([简体中文](docs/zh-CN/README.md)) — Documentation hub and reading guide.
- [docs/spec.md](docs/spec.md) ([简体中文](docs/zh-CN/spec.md)) — Canonical engineering specification (`v2.0.0`).
- [docs/roadmap.md](docs/roadmap.md) ([简体中文](docs/zh-CN/roadmap.md)) — Implementation progress, verification metrics, and backlog tracker.
- [docs/manual-test.md](docs/manual-test.md) ([简体中文](docs/zh-CN/manual-test.md)) — VPS acceptance test checklist.
- [docs/plugin-sdk.md](docs/plugin-sdk.md) ([简体中文](docs/zh-CN/plugin-sdk.md)) — Compile-time plugin SDK guide and security model.
- [CHANGELOG.md](CHANGELOG.md) — Version history and upgrade notes (parsed by release CI).
