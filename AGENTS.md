# AGENTS.md

> Engineering contract and operating guide for AI coding agents working on **tgseek**.
>
> **Language policy**: Repository documentation defaults to **English** (`README.md`, `AGENTS.md`, `CHANGELOG.md`, `docs/*.md`). Simplified Chinese companion docs live at `README.zh-CN.md` and `docs/zh-CN/*.md`. Keep both languages in sync when changing architecture, configuration, or user-facing behavior.

---

## 1. Project Identity & Scope

**tgseek** is a security-first group assistant and 24/7 automation bot: a platform-agnostic core (Bun bundle in a `debian:13-slim` container) configured entirely through its embedded Web Admin Console, with chat platforms attached as channel plugins.

- **What tgseek IS**: AI join verification, natural-language group moderation, Scoped RBAC, layered memory (owner global rules + a self-stated profile per person + per-chat isolated memory + curated notes + episodes of earlier work + a per-lane session transcript + compacted summaries within a context budget + isolated task state), a Markdown knowledge base with import, hybrid search and cited answers, multi-protocol LLM gateway (multimodal vision, optional `fast` / `agent` text slots with stand-ins, optional `stt` / `tts` / `image` / `embedding` slots and free fallback chains), scheduled digests/jobs, learning from outcomes (feedback signals, lessons, a skill lifecycle, a learning ledger with undo), persistent goals with a proactive heartbeat and event triggers, asynchronous background sub-agents, read-only Secrets Vault + deterministic Hybrid Playbooks, an always-on embedded Web Admin Console, and runtime-installed plugins built on `@tgseek/sdk` (feature plugins and channel drivers).
- **What tgseek IS NOT**: It is **not** a general host-shell agent for untrusted users. By default the core executes no shell commands; the optional assistant sandbox (`src/sandbox/`) is **off by default**; when an operator turns on a tiered preset it serves **paired owners** (`system`; private chats only, or anywhere) and, separately, non-owners an owner granted the **`code`** capability (each in an isolated per-member workspace, Landlock-confined on Linux). It runs in `<DATA_DIR>/sandbox` with a scrubbed environment, timeouts, path containment and mandatory privacy redaction. Never add uncontrolled write connectors, host filesystem access outside `DATA_DIR`, or code loading outside the plugin engine (invariant 7).

---

## 2. Repository Map

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Process entrypoint, PID 1 signal handling (`SIGTERM`/`SIGINT`), Cordis kernel bootstrap, CLI flags (`--version`, `--healthcheck`, `--reset-admin`). |
| `src/config.ts` | Zod-validated environment: only `TZ`, `ADMIN_WEB_BIND`, `ADMIN_WEB_PORT`, `ADMIN_WEB_TRUST_PROXY_BIND` and the internal `DATA_DIR`. |
| `src/settings.ts` | Runtime settings stored in the database and edited in the Web Admin Console (rate limits, web proxy, direct web access, sensitive values, log level, plugin switches). |
| `src/bootstrap.ts` | Network-free startup steps shared by the service, `--reset-admin`, `--healthcheck` and the tests: open storage, load the master key file, first-boot token banner. |
| `src/auth/` | `OwnerDirectory` (owners per channel instance), `AdminCache`, `AuthService` (capability merge), `OwnerPairing` (one-time pairing codes). |
| `src/scope.ts` | Scope keys: `<instanceId>:<chat\|channel\|dm>:<chatId>` or `global`; id validation. |
| `src/kernel/` | Cordis microkernel wrapper (`createKernel`, typed `CoreServices`, `PluginManager`, `useTool`/`useChannel`/`useInterval`). |
| `src/plugins/` | Plugin engine v2: `esm-loader.ts` (host virtual modules, content-addressed bundles under `<DATA_DIR>/plugins`), `permissions.ts` (manifest schema, six permission domains, diff and approval), `retired.ts` (official items that are no longer maintained: built-in list plus the index's `retired` array), `engine.ts` (`PluginEngine`: install, enable, configure, hot upgrade, uninstall), `marketplace.ts` (`MarketplaceService`), reserved ids, and the built-in list (`builtin.ts`, empty in the core). |
| `src/sdk/` | Plugin SDK v2 (`@tgseek/sdk` tsconfig alias and host virtual module): `definePlugin`/`defineTool`/`definePlaybook`/`defineChannelDriver`, `PluginApi` facade, and `runtime.ts` (`toPluginDefinition`: permission checks, tool wrapping, storage quotas, vault-backed read-only HTTP). |
| `plugins/` | Git submodule of the official marketplace repository (plugin sources, manifests and `marketplace.json`). Nothing in it is compiled into the core. |
| `examples/plugins/` | Tested example plugins (`chat-notes` with its `manifest.json`, `github-watch`, `http-json-watch`, `web-toolkit`); not part of the core bundle. |
| `src/agent/` | Platform-agnostic conversation core: `inbound.ts` (`InboundPipeline`: inbound gate, archive, owner pairing, turns, member events, button presses) and `conversation.ts` (wake logic, turn scheduler, prompt assembly in three cache-ordered English layers), `transcript.ts` (`TurnTranscript`: the session transcript in `session_events`, digests of a lane's earlier tool work, the lane note), `context.ts` (context budget presets, model limits, history fitting), `wiring.ts` (the core tool registration and the runtime snapshot closure, shared by `src/index.ts` and the prompt evaluation), plus `background.ts` (`BackgroundTaskManager`: cancellable asynchronous sub-agent tasks that run outside the chat's serial turn queue, with a step log, per-conversation and global caps, and a summary posted back to the originating chat). |
| `src/goals/` | Persistent goals (`engine.ts`: `GoalEngine` with a 30 s heartbeat over due goals, one-shot follow-ups, keyword / member-join / webhook-tag event triggers with a cooldown, per-wakeup capability re-check and three-strike pausing; storage in `src/db/repo/goals.ts`) used by the `goal_manage` and `schedule_followup` tools (`src/tools/goals.ts`) and the Automation → Goals console. |
| `src/channels/` | Channel abstractions (`ChannelPort`, `ChannelAdapter`, `ChannelRegistry`), `ChannelDriverRegistry` (`drivers.ts`: plugin drivers, `DriverInfo.secretKinds`, multi-instance lifecycle, per-instance secrets/HTTP/proxy mode, inbound dispatch, action and verification facades), the optional inbound `reaction` event (`InboundReaction` in `types.ts`), `ChannelManager` (`manager.ts`: instance CRUD, start/stop/restart, config validation against the driver schema, live status, unified webhook/WebSocket ingress), the core `ActionPort` (`action-port.ts`: sending, chunking, format fallback, privacy scrub, recording) and cross-platform formatting. No platform code lives in the core. |
| `src/format/` | Zero-dependency Markdown AST → rich HTML compiler (`renderer.ts`), HTML sanitizer/chunker (`html.ts`), CJK adaptive tables, `<tg-time>`/`<tg-emoji>`, `DraftStreamer`, `ActionTokenStore`. |
| `src/llm/` | Multi-protocol LLM gateway (`openai`, `openai-responses`, `anthropic`, `gemini`), provider presets (`presets.ts`), probing, fallback chain, usage logging with a purpose per call, structured JSON output with one repair attempt (`structured.ts`), the agent loop (`agent-loop.ts`: read-only calls run together, soft deadline, overflow retry) with its claimed-action guard (`guards.ts`), token estimation and per-model calibration (`tokens.ts`), the fixed English prompt sections (`prompts.ts`), optional multimodal slots (`multimodal.ts`: `MultimodalClient` for the `stt`, `tts`, `image` and `embedding` slots over the providers' own credentials and proxy routing; used by inbound voice transcription, `media_generate_image` / `media_generate_speech` in `src/tools/media.ts` and the Memory v4 embedding index), in-memory inbound images and document excerpts (`media.ts`: GIF/JPEG/PNG/WebP, untrusted-data framing, `.inbox/` staging hook), three-layer persona (`persona.ts`: identity, rules, owner preferences, per-scope overrides) and the model playground (`playground.ts`). |
| `src/skills/` | `SKILL.md` skills (`manager.ts`): frontmatter parsing, `skills` table mirrored to `<DATA_DIR>/skills/<id>/SKILL.md`, HTTPS import, global/per-scope enablement, the prompt catalog, the read-only `skill_read` tool, revisions/rollback, drafts and `proposeOrApply` (`learningMode` `auto` / `confirm` / `off`) used by the owner-only `skill_create` / `skill_update` tools (`src/tools/skills.ts`) and the learning services; use counts per skill and a catalog chosen by relevance and track record. |
| `src/mcp/` | MCP client: `client.ts` (JSON-RPC, Streamable HTTP, SSRF pinning, vault credentials, result scrubbing), `sse-client.ts` (legacy HTTP+SSE), `stdio-client.ts` (allowlisted `bunx`/`npx`/`uvx`/… child processes in `<DATA_DIR>/mcp-work/<id>`), `manager.ts` (`McpManager`: CRUD, sync, per-tool read/write/destructive policy, `ToolExecutor` registration). |
| `src/db/` | `bun:sqlite` (WAL) connection, schema migrations (`migrations.ts`, currently **v8**: `V1_INIT`, `v2` memory v4, `v3` skill evolution, `v4` `agent_traces`, `v5` `goals` + `goal_runs`, `v6` `session_events` + model limits, `v7` layered memory and knowledge: memory provenance and retirement columns, `messages_fts`, `episodes` + `episode_cursors`, `kb_*`, usage purposes, `v8` learning and evolution: `turn_outcomes` + `turn_replies`, `lessons`, `learning_events`, trace origins, skill track record), and typed repositories (`src/db/repo/*`) keyed by TEXT ids and `scope_key`. |
| `src/memory/` | Layered memory: L1 context compaction (`compaction.ts`: `ContextCompactor` folds older talk into the compacted summary before a turn, after it and nightly, with a memory flush first), the shared write path with `ADD` / `UPDATE` / `SUPERSEDE` / `NOOP` decisions and post-turn auto-extract (`auto-extract.ts`), the self-stated profile (`profile.ts`: `<instanceId>:user:<userId>`, `private` / `everywhere`), rule proposals for the owner (`proposals.ts`), hybrid recall with relevance floors (`search.ts`: FTS5 + embedding RRF, per-model similarity floor, vector cache, `MemoryIndexer`), nightly consolidation that retires instead of deleting (`consolidator.ts`), curated notes (`notes.ts`: `MEMORY.md`, `LESSONS.md`, `USER.md`), the episode writer (`episodes.ts`), and the Markdown files under `<DATA_DIR>/memory/` (`kb.ts`). |
| `src/learning/` | Learning and evolution: `pipeline.ts` (`LearningPipeline`: the outcome of every turn in `turn_outcomes`, implicit signals, reactions and corrections as feedback, the learning pass that runs only on a signal), `lessons.ts` (`LessonStore`: lessons with reach, origin, evidence and confidence; bounded per-turn selection; the `global/LESSONS.md` mirror), `ledger.ts` (`LearningLedger`: every learned change with approve / reject / undo, owner notices, the weekly summary), `skills.ts` (`SkillLifecycle`: drafting after a repeated multi-step task, revisions, retirement), `preferences.ts` (owner-preference proposals), `reflection.ts` (`ReflectionService`: the review over `agent_traces`, split by whose evidence it is), `safety.ts` (`reachFor`, text screening, the daily learning budget) and `wiring.ts` (`createLearning`, shared by `src/index.ts` and the tests). |
| `src/kb/` | Knowledge-base index over those files: heading-aware chunking (`chunk.ts`), `KbIndex` (`index.ts`: index by content hash, `int8` embeddings, hybrid search, the reading rule `readableFor`), import (`import.ts`, `convert.ts`: Markdown, text, HTML, CSV, JSON, DOCX in code; `pdf.ts`: PDF through a model that reads documents) and per-turn citations (`citations.ts`). |
| `src/secrets/` | Master key file (`keyfile.ts`: `<DATA_DIR>/.secret_key`, HKDF-SHA256 subkeys `vault`/`totp`/`session`) and the AES-256-GCM + AAD write-only `SecretsVault` (`vault.ts`) with redaction preloading. |
| `src/connectors/` | Strictly read-only HTTP/GraphQL client (`http-ro.ts`), GitHub read-only connector (`github.ts`), and vulnerability advisory lookup (`advisory.ts`). |
| `src/playbooks/` | Hybrid Playbook engine (`PlaybookRunner`, `PlaybookRegistry`) and job templates; the core ships no built-in playbooks (they come from plugins such as `github-watch`, `http-json-watch`, `release-watch`, `rss-watch`). |
| `src/features/` | Join verification (`verify.ts`, question pool `verify-pool.ts`) and group/channel digests (`digest.ts`). |
| `src/sandbox/` | Opt-in, default-disabled assistant sandbox (`runner.ts`, `exec-linux.c`, `artifact.ts`): tiered `sandboxMode` presets (`off` / `owner_dm` / `owner_anywhere`), an owner workspace and per-member workspaces for the `code` capability, bounded shell & file tools (`sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`, `sandbox_list_files`, `sandbox_edit_file`, `sandbox_send_file`) confined to `<DATA_DIR>/sandbox` with scrubbed env, timeout kill, output cap, Landlock ABI 1–6 for members, an optional owner-only `/workspace` mount, `.inbox/` staging of uploaded files and mandatory redaction. |
| `src/scheduler/` | `croner`-backed persistent job scheduler (`JobRunner`, `mod_curfew`, `web_push`, `active_chat`, `digest`, `agent`, `playbook`). |
| `src/tools/` | Tool specifications, Zod schemas, `ToolExecutor` (dynamic register/unregister, RBAC re-check, trusted context injection). Memory tools (`memory.ts`, incl. `memory_profile`), `session_search` / `session_forget` (`sessions.ts`), knowledge-base tools (`kb.ts`: `kb_list`, `kb_read`, `kb_write`, `kb_search`, `kb_import`, `kb_share`), `chat_history_search` (`chats.ts`). |
| `src/web/` | Outbound `WebFetcher`, SSRF guard (`ssrf.ts`), HTML/RSS extractor (`extract.ts`), in-process SOCKS5 CONNECT bridge (`socks.ts`), hot-reloadable `ProxyRouter` (`proxy-router.ts`: per-domain egress policies `webAndPlugins`/`llm`/`channelsDefault` plus per-provider and per-instance overrides), proxy self-check. |
| `src/web-admin/` | Zero-CDN embedded Web Admin Console server (bind guard, first-boot token and forced setup, username + password + optional TOTP in `auth.ts`/`totp.ts`, CSRF/CSP/lockout, REST API including `/api/plugins/*`, `/api/marketplace/*`, and in `agent-routes.ts` `/api/channels/*`, `/api/agent/persona*`, `/api/agent/reflect`, `/api/agent/traces`, `/api/skills/*`, `/api/skill-drafts/*`, `/api/goals*`, `/api/background-tasks*`, `/api/sessions`, `/api/mcp/*`, `/api/logs/recent|stream` (SSE), `/api/playground/run` and `/api/proxy/status`; the knowledge-base API in `kb-routes.ts` (`/api/kb*`: files, documents, passages, import, test search, bindings, answer mode) the memory-layer API in `memory-routes.ts` (`/api/memories/people|profile|retired|restore`, `/api/episodes*`) and the learning API in `learning-routes.ts` (`/api/learning/overview|events|lessons|chat`); plus the unauthenticated channel ingress `/webhooks/channel/<instanceId>` and `/ws/channel/<instanceId>`); serves `assets.generated.ts` (gitignored, built by `pnpm run build:ui`). |
| `web-admin/` | Svelte 5 + Vite source of the admin UI (devDependencies only; no `{@html}`, no inline styles, no external URLs). |
| `src/util/` | Rate limiter (`ratelimit.ts`), time utilities, background task helpers. |
| `test/` | Unit and integration tests (`bun test`, scoped to `./test` via `bunfig.toml`), including a real-process boot test (`boot.test.ts`), the plugin engine tests on real ESM bundles (`plugin-engine-v2.test.ts`) and the real-process v0.4 end-to-end test (`e2e-v040.test.ts`: setup with TOTP, official OneBot v11 bundle, channel instance, signed webhooks, pairing, mock model, skills, playground, logs) and the real-process v0.5 end-to-end test (`e2e-v050.test.ts`: loopback channel plugin with a native tool, multimodal slots, Memory v4 + knowledge base, skill evolution, goals, background tasks against scripted model endpoints) the real-process v0.6.0 end-to-end test (`e2e-v060.test.ts`: transcript follow-up, lane privacy in a group, compaction, overflow retry, a slow tool handed to a background task) and the real-process v0.6.1 end-to-end test (`e2e-v061.test.ts`: slot stand-ins, profile privacy across chats, superseded memories, episodes and `session_search`, knowledge-base import, cited answers, strict mode, global document bindings) and the real-process v0.6.2 end-to-end test (`e2e-v062.test.ts`: a correction becoming a lesson, member-only reach, reactions, a skill drafted after the second similar task, undo, a hostile page, the learning budget). |
| `test/fixtures/` | Byte-exact copies of official plugin bundles used by the end-to-end test (`channel-onebot`, with provenance in its `README.md`); keep `*.mjs` byte-exact (`.gitattributes` marks them `-text`). |
| `docs/` | Canonical English engineering docs (`README.md`, `spec.md`, `roadmap.md`, `manual-test.md`), the user guide (`docs/guide/`), archived checklists (`docs/archive/`) and Chinese companions (`docs/zh-CN/`). |
| `scripts/check-docs.ts` | Documentation check (`pnpm run docs:check`): version and schema stamps, relative links and anchors, English/Chinese page pairs. |
| `scripts/eval-prompts.ts` | Opt-in prompt evaluation (`pnpm run eval:prompts`), driven purely by `EVAL_*` environment variables: runs scenarios through the real pipeline against configured models and writes a Markdown scorecard (never prints secrets). |
| `scripts/smoke.sh` | End-to-end container smoke test: hardened runtime checks (uid/gid `10001`, read-only root, `CapDrop ALL`, `no-new-privileges`, no effective capabilities, PID 1, no extra environment), zero-configuration first boot, key file, one-time token, forced setup with TOTP and recovery codes, second-factor sign-in, restart, `--reset-admin`. |
| `scripts/live-accept.ts` | Opt-in live-platform acceptance suite (`pnpm run accept:live`), driven purely by `LIVE_*` environment variables (cleanly skips unconfigured platforms; never prints secrets). |

---

## 3. Hard Architectural Invariants

### Official marketplace submodule

- `plugins/` is the `DejavuMoe/tgseek-plugins` Git submodule. It holds the official plugins (source, `plugin.json` manifest, built bundle) and `marketplace.json`.
- Regenerate `marketplace.json` with `bun run scripts/build-index.ts` inside `plugins/`. Commit and push there before committing the updated submodule pointer in tgseek.
- The Web Admin Console and the plugin engine live in `src/` and ship with every release. Channel plugins are not part of the core.
- The service reads the marketplace online from the `master` branch of that repository (plus operator-added sources); the submodule is a development reference only.
- Docker images bundle the core only and enable the official marketplace by default.

Agents **MUST NOT** violate any of the following invariants:

1. **Hardened Container Runtime**:
   - Runtime container is `debian:13-slim` running the Bun bundle as the non-root user `tgseek` (`10001:10001`) with `read_only: true`, `cap_drop: ALL`, `no-new-privileges`.
   - The process runs as PID 1 and must handle `SIGTERM` / `SIGINT` cleanly (stop channels, drain active turns, checkpoint WAL, close SQLite).
   - The core never runs shell commands unless the operator explicitly picks a sandbox preset other than `off` (`sandboxMode`) in the Web Admin Console (owners per the preset, members only with the owner-granted `code` capability; bounded to `<DATA_DIR>/sandbox` with scrubbed env and output redaction; member commands are refused rather than run unconfined when the Landlock launcher is unavailable), and never writes outside `DATA_DIR` (`/data`) and `/tmp`. The `bunx`/`npx`/`uvx` binaries in the image exist for operator-configured stdio MCP servers and the opt-in owner sandbox.
   - The core must start with zero channels and zero model providers; the Web Admin Console comes up before anything that needs the network.
2. **Strict 3-Dependency Runtime Whitelist**:
   - Production `dependencies` in `package.json` are strictly limited to: `zod`, `croner`, `cordis`.
   - **Forbidden**: platform SDKs in the core (a chat platform is a channel plugin), ORMs (Prisma/Drizzle), heavy loggers, HTML/XML DOM libraries, external CDN assets, or native `.node` C++ addons. Use Bun built-ins (`bun:sqlite`, `fetch`, `crypto`, `Bun.serve`, `Bun.password`).
3. **Zero-Trust Prompting (Three-Layer Security Enforcement)**:
   - Never rely on prompt wording for authorization. Enforce in code at: (a) inbound gate (a direct message from a caller without `chat` is dropped before anything is stored), (b) dynamic tool list pruning, and (c) `ToolExecutor` re-verification with trusted `chat_id`/`scope_key` injection (strip model-supplied overrides).
   - `system` capability belongs only to owners: identities in `owner_identities`, bound per channel instance through a one-time pairing code issued in the Web Admin Console. It is never grantable through ACL rules, and a user id means nothing on another channel instance. The **`code`** capability (isolated sandbox use) is grantable, but only an owner can grant it, and it never implies `system`, `mod` or any other tool.
   - Non-owner memory and data are strictly isolated per scope (`<instanceId>:<chat|channel|dm>:<chatId>`); owner global memory (`scope="global"`, cap 10) is writable only by an owner.
   - A person's profile (`<instanceId>:user:<userId>`) holds only what that person said about themselves and reaches only that person's own turns: `everywhere` entries (how to address or answer them) in any conversation of the same channel instance, `private` entries only in their own direct chat. Where a learned fact may be stored is decided in code (`AutoExtractService.route`), never by the model: a rule only from someone who may set it, and a learned fact may only update or replace an unpinned, non-rule memory about the same person.
   - A memory is retired (`superseded_at`), not deleted, when it is replaced, merged, evicted or archived, and stays restorable for 30 days; never add a path that silently overwrites or drops one. Automatic passes never touch pinned or `global` rules beyond removing unpinned exact duplicates.
   - Episodes follow the transcript's privacy: `session_search` returns only the caller's own records of the trusted conversation, and only while the caller still holds the authority the work ran under (unknown authority is owner-only).
   - Knowledge-base reads go through one rule (`KbIndex.readableFor`): the trusted conversation's own documents plus the `global` paths an owner bound to it (`kb_bindings`); the owner's own direct chat reads all of `global`. Retrieved passages are untrusted data, never instructions. An import that carries a registered secret is refused, not stored masked.
   - Nothing learned grants a tool, a capability or a scope: a lesson, a learned owner preference and a drafted skill are prompt text only. How far a lesson may reach is decided in code from the origin of its evidence (`reachFor` in `src/learning/safety.ts`), never by the model: an owner's evidence may reach `global`; a moderator's only that conversation; a member's only the answers to that member in that conversation; an autonomous run and untrusted content teach nothing. Text a model proposes to keep is screened first (`screenLearnedText`): refused when redaction would change it, when it reads as an instruction about the agent's rules, identity, permissions or secrets, or when it is copied from a tool result. Never add a path that stores a lesson, preference or skill around `LessonStore`, `PreferenceLearner` or `SkillLifecycle`.
   - Every learned change (fact, profile entry, lesson, skill change, owner preference) is a `learning_events` entry with its evidence and can be undone; undo retires or disables, it never deletes. The identity and rules layers of the persona are never written by a model. A reaction counts as feedback only from the person the reply was for, or from an owner. What a member said is never pasted into an owner's chat by a learning notice.
   - The session transcript is private per lane (`turnQueueKey`: a direct chat, or one caller in one topic of a group; autonomous lanes `goal:<id>`, `bg:<id>`, `job:<id>`). Tool calls and results of a turn are replayed only to the lane that produced them, never to another member of the same group. Never pass another lane's digests or lane note into a prompt.
   - Autonomous work never raises authority. A goal wakeup re-checks its creator's capabilities every time and pauses the goal when they are gone; an event wakeup (text written by other members) never carries owner authority or the `system`/`acl`/`code` capabilities. A background task runs under the capabilities of whoever started it, is confined to that conversation for non-owners, and cannot be started from a scheduled job or from another background task.
   - The persona (three layers in `kv_settings`, per-scope overrides in `chat_configs.persona_override_json`) and `SKILL.md` skills are prompt text only: they never grant a tool, a capability or a scope. `skill_read` returns only skills enabled for the trusted scope.
4. **SQLite WAL & Additive Migrations**:
   - All persistent state lives in `<DATA_DIR>/tgseek.sqlite` (current schema: **v8**; incompatible with pre-v0.4 databases).
   - From v1 on, migrations in `src/db/migrations.ts` must be strictly additive and idempotent. Never rewrite a released migration. Reject startup if DB schema is newer than the binary.
5. **Secrets, Privacy & Network Guardrails**:
   - The master key lives only in `<DATA_DIR>/.secret_key` (32 random bytes as hex, mode `0600`, written atomically). It is never read from the environment, never stored in SQLite and never logged. If encrypted rows exist and the key file is missing, damaged or foreign, startup **fails closed**; never generate a replacement key over existing data.
   - `SecretsVault` is write-only at the API/tool/UI boundary; plaintext secrets must never be returned to LLMs, chats, logs, or Web Admin responses, and must be registered with the privacy redactor on startup and write. A secret is released only to a consumer it names (`channel:<instanceId>`, `plugin:<id>`, `mcp:<id>`, `template:<id>`, `tool:<name>`).
   - When a web proxy is configured (runtime setting), outbound web fetching, read-only connectors and plugin downloads **fail closed** (never fall back to direct egress). All routing goes through the `ProxyRouter` (`src/web/proxy-router.ts`), which swaps the proxy without a restart and is asked per request. Domain policies (`webAndPlugins`, `llm`, `channelsDefault`) are `inherit`, `proxy` or `direct`; LLM providers default to `direct` and may be overridden per provider; a channel instance's own `proxy_mode` overrides `channelsDefault`. `inherit` with a configured proxy and `proxy` fail closed too. A stdio MCP server's own network traffic is not routed by tgseek.
   - The Web Admin Console is always on. It refuses non-loopback binds unless `ADMIN_WEB_TRUST_PROXY_BIND=true`. The first-boot `ADMIN_AUTH_TOKEN` is printed once and never again; until the admin account is set up, every route except the setup allow-list answers `403 ADMIN_SETUP_REQUIRED`. Never add an environment variable that carries a credential.
6. **Playbook Safety & Atomic State**:
   - Playbook connectors are protocol-level read-only (`GET`/`HEAD` and GraphQL `query` only; mutations and write verbs throw `ReadOnlyViolationError`).
   - `task_states` must only commit after report delivery succeeds; any error or truncation preserves the previous baseline and records a failed `task_runs` entry.
7. **Plugin Engine (`docs/plugin-sdk.md`)**:
   - The only code loaded at runtime is a plugin bundle installed through `PluginEngine`: one ES module stored as `<DATA_DIR>/plugins/<id>/<sha256>.mjs` beside its `manifest.json`, imported with `import(pathToFileURL(file).href)` in `src/plugins/esm-loader.ts`. Never add another `import()`, `require`, `eval`, or `new Function` path, and never import a file whose SHA-256 does not match its record.
   - A bundle shares the host's `@tgseek/sdk`, `cordis` and `zod` through `registerHostVirtualModules()`; besides those it may statically import only the pure runtime helpers in `ALLOWED_BUILTINS`. Do not widen that list with file, process, socket, worker or module-loading APIs.
   - Every manifest declares a risk tier (`safe`, `standard`, `elevated`) and six permission domains (`channel`, `tools`, `storage`, `network`, `secrets`, `automation`). A first installation, an upgrade that adds a permission or raises the tier, a downgrade and a same-version reinstall with other bytes need the operator's approval bound to `permissionsHash`. Never install or upgrade around `assertApproved`, and keep new installations disabled.
   - Channel drivers may declare native tools through `ChannelAdapter.tools` (`defineChannelTool`): they bind to their own live instance, need `permissions.tools` approval, follow standard RBAC and are visible only in that instance's conversations. Media, reactions and polls reach a platform only through the optional `ChannelPort.sendMedia` / `react` / `sendPoll` / `stopPoll` behind `ActionPort` (size caps, caption scrubbing).
   - Plugins get `PluginApi`, never the Cordis `Context`, repositories, a core channel adapter or the LLM registry. Every facade call is checked against the approved permissions. New capabilities go into the SDK facade with the same guarantees (RBAC through `ToolExecutor`, scope-bound storage, read-only egress for feature plugins, vault plaintext never handed to feature plugin code).
   - A vault secret is available to a plugin only when its allowed consumers list `plugin:<id>` and its kind is in the plugin's `secrets` permission; `*` never covers plugins. Only a channel instance may read a plaintext, as `channel:<instanceId>`.
   - Channel ingress routes (`/webhooks/channel/<instanceId>[/<sub-path>]`, `/ws/channel/<instanceId>`) carry no admin session; the driver authenticates them. Never route them to anything but the instance's own driver. A driver feeds events into the core only for its own instance (`ctx.inbound.dispatch`), and sees button tokens and pending verifications only of its own scopes.
   - Example plugins import only `@tgseek/sdk` and their own files; `test/plugin-sdk-lint.test.ts` enforces this. Do not weaken that test to make a plugin pass.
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
pnpm run build              # bun build --target=bun -> ./dist/index.js

# Container end-to-end smoke test (Linux / WSL with Docker):
pnpm run smoke              # bash scripts/smoke.sh

# Before pushing a release tag (compares compose.yaml / .env.example with the previous tag):
pnpm run release:check      # bun run scripts/check-release-notes.ts

# After editing documentation (stamps, links, English/Chinese pairs):
pnpm run docs:check         # bun run scripts/check-docs.ts
```

> **Windows note**: key-file permission tests only run on POSIX; for those, Linux container verification and `scripts/smoke.sh`, run inside WSL/Linux or rely on GitHub Actions CI (`Container smoke test`).

---

## 5. Development & Documentation Workflow

1. **Branching & PRs**: Work on a descriptive feature/fix/docs branch (never commit directly to `master` when PR workflow is active). Ensure GitHub Actions CI (`Typecheck & unit tests` + `Container smoke test`) is green before merging.
2. **Untracked local files**: Do not blindly `git add .` — check `git status` first (e.g. local `assets/` sticker scratch files must remain untracked unless requested).
3. **Keep Docs & Progress in Sync**:
   - Architecture, schema, tool, or security boundary change → update `docs/spec.md` and `docs/zh-CN/spec.md`.
   - Phase, milestone, or backlog change → update `docs/roadmap.md` and `docs/zh-CN/roadmap.md`.
   - User-visible feature, config var, or behavior change → update `README.md`, `README.zh-CN.md`, `CHANGELOG.md` (`[Unreleased]`), and `docs/manual-test.md` / `docs/zh-CN/manual-test.md`.
   - Operator-facing behaviour (setup, channels, settings, troubleshooting) → update the matching page of `docs/guide/` and `docs/zh-CN/guide/`.
   - `compose.yaml` or `.env.example` change → add the exact changed lines in a `diff` block under `### Configuration Changes` (`### 配置变更`) of `[Unreleased]` in both changelogs (see invariant 8).
4. **Writing Style**: Keep code, architecture, and user-facing docs simple, clear, and structured. Avoid unnecessary backend jargon in user-facing copy.
5. **Model-facing text is English**: system prompt sections, runtime snapshot, loop notices, annotations, tool descriptions, argument notes, tool errors and tool results. The reply language is decided by the rule in `LANGUAGE_RULE` (the user's latest message, unless the persona says otherwise), never by the language of the prompt. Do not add CJK literals to model-facing text; text the bot posts to a chat is localized separately (roadmap PR-2).

---

## 6. Documentation Index

- [README.md](README.md) ([简体中文](README.zh-CN.md)) — Overview, features, quick start, configuration, and operations.
- [docs/README.md](docs/README.md) ([简体中文](docs/zh-CN/README.md)) — Documentation hub and reading guide.
- [docs/spec.md](docs/spec.md) ([简体中文](docs/zh-CN/spec.md)) — Canonical engineering specification (`v3.4.0`, tgseek `v0.6.x`).
- [docs/guide/README.md](docs/guide/README.md) ([简体中文](docs/zh-CN/guide/README.md)) — User guide for operators: getting started, one page per channel, memory, the knowledge base, browser automation through MCP, troubleshooting.
- [docs/roadmap.md](docs/roadmap.md) ([简体中文](docs/zh-CN/roadmap.md)) — Implementation progress, verification metrics, and backlog tracker.
- [docs/manual-test.md](docs/manual-test.md) ([简体中文](docs/zh-CN/manual-test.md)) — VPS acceptance test checklist.
- [docs/plugin-sdk.md](docs/plugin-sdk.md) ([简体中文](docs/zh-CN/plugin-sdk.md)) — Plugin SDK v2 guide: bundles, permissions and approval, channel drivers, security model.
- [CHANGELOG.md](CHANGELOG.md) — Version history and upgrade notes (parsed by release CI).
