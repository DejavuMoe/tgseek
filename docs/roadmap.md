# Roadmap & Progress

English | [简体中文](zh-CN/roadmap.md)

> **Current baseline**: `v0.5.9` released on `master`, schema `v5` (`tgseek.sqlite`). Seven official channel plugins (`v2.0.0`), seven feature/playbook plugins (including `webhook-ingress` v1.0.0 & `github-watch` v2.1.0), and four curated `SKILL.md` skill packs are live in [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins) (`master`, `8114c73`).
>
> **Verification baseline**: `pnpm run build:ui` · `pnpm run typecheck` (0 errors) · `pnpm test` (804 tests across 60 files) · `pnpm run build` · `pnpm run accept:live` · `pnpm run release:check` · `plugins/`: `bun test` (271 pass / 0 fail) & `build-plugins.ts --check`.

---

## 1. v0.5.x Roadmap — Persistent, Autonomous & Pluggable Agent

Inspired by persistent agent architectures (long-horizon goals, two-layer filesystem + structured memory, self-authoring procedural skills, real execution sandboxes, and continuous reflection), `v0.5.x` evolves tgseek from a reactive, tightly-constrained bot into an **autonomous, self-learning, multi-modal personal & community agent** — while preserving zero-trust boundaries against untrusted users and prompt injection.

Delivery is split into **three independently releasable milestones**:

### Milestone `v0.5.0` — Native Channel Liberation & Usable Execution Workspace

Eliminates the "add one platform API → modify core → release core" bottleneck and turns the sandbox into a first-class, daily-usable execution environment.

- [x] **SDK v2.1: Two-Layer Channel Capabilities & Channel-Scoped Native Tools**
  - Expand the core cross-platform `ChannelPort` intersection: `sendMedia` (photo / audio / voice / video / animation / document), `react` (emoji reaction), `sendPoll` / `stopPoll`, and inbound rich attachments (voice, audio, video, PDF/code/text documents, GIF).
  - Add **`channelTools`** on `ChannelDriver` so channel plugins can directly register platform-native LLM tools bound to the live `instanceId` and its authenticated platform client — exposed only in chats of that platform, evolving via hot plugin upgrades with zero core changes.
  - Upgrade `FORMAT_RULES` and `src/format/` to expose all canonical rich-text capabilities (`<tg-time>`, `||spoiler||`, underline, expandable quotes, custom emoji where supported).
- [x] **Official Channel Plugins v2.0 (Telegram Benchmark + Full 7-Channel Alignment)**
  - **`channel-telegram` v2.0** (aligned with Bot API 9.3–10.5): full rich-media send/receive (`sendPhoto`, `sendVoice`, `sendAudio`, `sendVideo`, `sendAnimation`, `sendMediaGroup`, `sendSticker`, `sendLocation`, `sendDice`), interactive (`sendPoll`/`stopPoll`, `setMessageReaction`, `sendChecklist`), full moderation (`deleteMessages` batch up to 100, `banChatSenderChat`/`unbanChatSenderChat`, `setChatTitle`/`setChatDescription`/`setChatPhoto`, fine-grained `setChatPermissions`, `createChatInviteLink`/`revokeChatInviteLink`, `promoteChatMember`/`setChatAdministratorCustomTitle`, `getChatMemberCount`), Forum Topics CRUD (`createForumTopic`/`editForumTopic`/`closeForumTopic`/`reopenForumTopic`/`deleteForumTopic`), and `sendMessageDraft` `can_stop` / `MessageGenerationStopped` handling.
  - **All 6 other official channel plugins** (`channel-discord`, `channel-feishu`, `channel-slack`, `channel-wecom`, `channel-onebot`, `channel-weixin`): implement core `sendMedia` / `react` / `sendPoll` where supported + register each platform's high-frequency native tools (Discord threads/roles/embeds, Feishu cards/docs/media, WeCom/Slack/OneBot/WeChat media & native actions).
- [x] **Sandbox v2 — Tiered Workspace & Artifact Delivery**
  - **Tiered Freedom & RBAC (`code` capability)**:
    - Owners get full access to `<DATA_DIR>/sandbox/owner` across **DM, groups, scheduled jobs, and background tasks** (configurable freedom preset in Web Admin: Conservative / Standard / Unrestricted Owner).
    - Non-owner members explicitly granted the new **`code`** capability run inside **isolated per-scope/per-user workspaces** (`<DATA_DIR>/sandbox/scopes/<hash>`) with stricter rate limits, quotas, timeouts, restricted network policy, prompt-injection output framing, and hard isolation from owner files, `SKILL.md` skills, and global memory.
  - **Out-of-the-Box Tooling & Optional Host Mount**:
    - Wire `UV_CACHE_DIR`, `NPM_CONFIG_CACHE`, `XDG_CACHE_HOME` inside the sandbox so `uv run --with ... python`, `bun`, and `node` work smoothly under read-only rootfs.
    - Add `sandbox_edit_file` (targeted edits), configurable higher timeout ceiling (up to 600s), and **`send_media` / `send_file`** tools so the agent can deliver generated charts, PDFs, reports, and files directly back to the chat.
    - Support optional `compose.yaml` bind mount (e.g. `/workspace`) gated behind an explicit owner-only toggle in the Web Admin Console.
  - **Inbound Document & GIF Support**: fix `image/gif` handling in `src/llm/media.ts`; pass inbound PDFs/code/logs/CSVs into the model (when natively supported) or into the workspace for script analysis.

### Milestone `v0.5.1` — Persistent Memory v4 & Self-Evolution Loop

Transforms memory and skills from static storage into a living, self-improving system.

- [x] **Memory v4 — Hybrid Search + Dual-Track Filesystem Knowledge Base**
  - **SQLite FTS5 + Optional Embedding Hybrid Retrieval**: upgrade structured short memories (`memories` table) with SQLite FTS5 full-text search (BM25) plus optional `embedding` model slot for semantic recall.
  - **Markdown Knowledge Base (`<DATA_DIR>/memory/`)**: structured long-form Markdown notes (people profiles, project context, SOPs, lessons learned, reflection logs) readable, writable, and searchable by the agent via unified memory tools, with a dual view (structured table + Markdown editor) in the Web Admin Console.
- [x] **Two-Stage Self-Learning & Reflection Loop**
  - **Stage 1 — Post-Turn Lightweight Auto-Extract**: after substantive conversations or owner corrections, asynchronously extract durable facts, preferences, and decisions using a low-cost slot (`digest`/`guard`) so key context is never lost when the main model forgets `memory_write`.
  - **Stage 2 — Daily Deep Reflection**: nightly review of failed tool calls, repeated workflows, and owner corrections to update knowledge notes and propose or refine procedural skills.
- [x] **Self-Authoring Procedural Skills (`SKILL.md` Evolution)**
  - Add `skill_create` / `skill_update` tools for owner-authorized contexts so the agent can codify working workflows and lessons directly into `SKILL.md`.
  - **Configurable Approval Policy** (in Web Admin): choose between **autonomous learning** (auto-apply with full version history & one-click rollback in console) or **owner confirmation** (save as draft + send interactive approval buttons to the owner).

### Milestone `v0.5.2` — Proactive Goal Engine, Async Sub-Agents & Full Multimodal Slots

Gives tgseek long-horizon initiative, non-blocking deep work, and full audio/image I/O.

- [x] **Persistent Goals & Proactive Heartbeat** (Automation → Goals console, `GoalEngine`, schema `v5`)
  - **Natural-Language Goals + Visual Console Management**: create long-horizon goals in chat or Web Admin (objective, success criteria, check cadence / event triggers, dedicated state notes, progress log). On each wakeup, the agent evaluates state and decides whether to act, research, report progress, stay silent, or mark complete.
  - **Self-Scheduling (`schedule_followup`) & Event Triggers**: let the agent schedule one-shot or conditional follow-ups for itself and react to configurable event triggers (chat patterns, member events, webhooks, plugin events).
- [x] **Hybrid Async Background Sub-Agents (`spawn_background_task`)** (Automation → Background Tasks console)
  - Automatically (for heavy multi-step research/coding) or on explicit user request, offload long-running turns to a background worker: reply immediately with a task ID without blocking the chat queue, stream progress in Web Admin, allow cancellation, and push final results/artifacts back to the originating chat.
- [x] **Core Multimodal Model Slots (Zero Extra Plugin Config)** (verified by `test/e2e-v050.test.ts`)
  - Add optional **`stt`**, **`tts`**, **`image`**, and **`embedding`** slots directly under **Models** (reusing configured OpenAI/Gemini/compatible providers).
  - **Inbound Voice/Audio**: pass natively to audio-capable models or auto-transcribe via the `stt` slot.
  - **Outbound Image & Voice**: generate images via the `image` slot (or sandbox scripts), optionally self-inspect generated visuals with vision before sending, and send voice replies/briefings via the `tts` slot.

---

### Milestone `v0.5.4` — Runtime Self-Awareness, Memory Alignment & Configurable Budgets

Eliminates state/memory drift between the core runtime and the model's self-perception so the agent always knows its exact live capabilities, never gets misled by stale memories or ambiguous tool descriptions, and has enough tool-calling headroom for proactive multi-step work.

- [x] **Unified Live Runtime Snapshot (`buildRuntimeSnapshot`)**
  - Compute one authoritative, code-generated runtime snapshot per turn and inject it consistently across **foreground chat (DM & groups)**, **background sub-agents (`BackgroundTaskManager`)**, and **persistent goal wakeups (`GoalEngine`)**.
  - Include caller-accurate live facts (never secrets or host IPs/URLs):
    - **Sandbox**: whether enabled for this caller/scope, exact network status (`owner: direct network allowed` vs `member: offline/allowed`), command timeout ceiling, and external `/workspace` mount status.
    - **Execution budgets**: foreground vs background tool-iteration caps and whether `spawn_background_task` is available.
    - **Active capabilities & context index**: configured multimodal slots (`stt`/`tts`/`image`/`embedding`), active plugins/playbooks, active goals & running background tasks in this scope (titles + IDs), and top-level Knowledge Base file index (`global/*.md` + current scope).
- [x] **Memory Hygiene & Truth-Hierarchy Enforcement**
  - Declare an explicit precedence hierarchy in system prompts: **Live Runtime Snapshot > Current Tool Outputs > Latest Messages > Long-Term Memory / L1 Summary**.
  - Update `AutoExtractService` and `memory_save` guidance so transient system capabilities/limits (e.g. "sandbox has no network", "no pin tool", "no webhook") are never persisted into long-term memories.
  - Align ambiguous tool descriptions (e.g. `sandbox_exec` explicitly states owner direct network vs member default-offline) with the live snapshot.
- [x] **Configurable Foreground & Background Tool-Iteration Limits + Soft Handoff**
  - Add runtime settings `chatMaxIterations` (default **`15`**, range `1–50`, recommended presets `8` / `15` / `30` / `50`) and `bgMaxIterations` (default **`50`**, range `5–100`), hot-configurable in **System & Security → General** and via owner chat tools.
  - Add a soft budget warning before the final foreground round so the model can seamlessly hand off unfinished multi-step research to `spawn_background_task` instead of abruptly stopping.

---

## 2. Long-Term Backlog

- [ ] **Additional official channel plugins** — DingTalk (钉钉), Matrix, and LINE in `DejavuMoe/tgseek-plugins`.
- [ ] **Marketplace `template` packages** — standalone playbook template packages (manifest `kind` reserved in `schemaVersion: 2`).
- [ ] **Remote plugins over MCP** — roadmap-only until requested.

---

## 3. Shipped (v0.4.0 – v0.5.9)

Architectural details live in [spec.md](spec.md) and [plugin-sdk.md](plugin-sdk.md); full release notes live in [CHANGELOG.md](../CHANGELOG.md).

| Release | Highlights |
| --- | --- |
| **`v0.4.0`** | Platform-agnostic Cordis v4 core on `debian:13-slim` (non-root `10001`, 3 runtime deps, 5 env vars); fresh SQLite WAL schema `v1`; `<DATA_DIR>/.secret_key` + forced first-boot setup (Argon2id + RFC 6238 TOTP + `--reset-admin`); dynamic ESM plugin engine (`<sha256>.mjs`, `Bun.plugin` host singletons, 6 permission domains & approval); multi-instance `ChannelManager` + unified `/webhooks/channel/<id>` & `/ws/channel/<id>` ingress; 3-layer persona, `SKILL.md` skills, full MCP (`streamable-http`/`sse`/`stdio`), hot `ProxyRouter`, redacted SSE logs, playground; 7-section Svelte 5 Web Admin Console; 5 official channel plugins + 6 v2 feature/playbook plugins in `tgseek-plugins`. |
| **`v0.4.1`** | `DriverInfo.secretKinds` exposed from plugin manifests; credentials-first channel drawer with automatic Vault `kind` pre-fill, custom kind input, and mismatch warnings; create-disabled → release secrets → start ordering; Web Admin UI polish (template picker cards, fit-content segmented controls, wider button/switch spacing, accent swatches moved to **System & Security → General**). |
| **`v0.4.2`** | Proxied WebSocket facade (`ctx.ws.connect`) wired to `ProxyRouter` across all 5 WS channel plugins; persistent TOTP replay protection (`admin.totp_last_step`); opt-in owner-only assistant sandbox (`sandbox_exec` / file tools in `<DATA_DIR>/sandbox`, `git`/`curl`/`jq` in image); marketplace `SKILL.md` skill packs (SHA-256 verified, 4 official skills); official **WeCom (企业微信)** channel plugin (`channel-wecom`); opt-in live-platform acceptance script (`scripts/live-accept.ts`). |
| **`v0.4.3`** | `ChannelDirectory.getUserProfile` (`channel-telegram` v1.1.0 avatar + bio lookup), `mod_inspect_user` visual moderation tool, and per-chat opt-in join visual anti-spam (`profileCheckEnabled`); generic `awaiting_qr` inline SVG QR code binding UI with 2.5s auto-polling; official **Personal WeChat ClawBot** channel plugin (`channel-weixin`, Tencent iLink Bot API). |
| **`v0.4.4`** | Web Admin fallback model configuration (`PUT /api/llm/fallback`, `FallbackDrawer.svelte`); General tab first under System & Security; section header, two-column card and RBAC matrix alignment fixes; content-hashed asset URLs (`?v=<hash>`) with `Cache-Control: no-cache` and skill install fallback. |
| **`v0.4.5`** | Cross-platform message pinning (`ChannelModeration.pin`/`unpin`/`unpinAll`, `ctx.turn.replyToMessageId`, `mod_pin_message` group moderation tool) and `channel-telegram` v1.2.0 `unpinAllChatMessages` support. |
| **`v0.5.0`** | SDK v2.1 (`sendMedia`, `react`, `sendPoll`/`stopPoll`, `InboundAttachment`, `ChannelAdapter.tools` / `defineChannelTool` with multi-instance routing, core `chat_react` & `chat_send_poll`); all 7 official channel plugins upgraded to `v2.0.0` (including `channel-telegram` v2.0 Bot API 9.3–10.5 & 10 `tg_*` native tools); Sandbox v2 (`off`/`owner_dm`/`owner_anywhere`, `code` capability & isolated per-member workspaces with Linux Landlock ABI 1–6 launcher, cache env fixes, `sandbox_edit_file`, media artifact delivery via `sandbox_send_file`, optional `/workspace` mount); inbound GIFs & document excerpts / `.inbox/` staging; upgraded `FORMAT_RULES` and Web Admin Console (`code` RBAC column & Sandbox v2 panel). |
| **`v0.5.1`** | Persistent Memory v4 (schema `v2` SQLite FTS5 trigram + `memory_embeddings` RRF hybrid recall, `<DATA_DIR>/memory/` Markdown KB with `kb_list`/`kb_read`/`kb_write`/`kb_search` & Web Admin dual view); self-authoring `SKILL.md` (schema `v3` `skill_revisions` + `skill_drafts`, owner-only `skill_create`/`skill_update`, `learningMode` `auto`/`confirm` dual approval with interactive buttons & rollback UI); two-stage self-learning (schema `v4` `agent_traces`, post-turn `AutoExtractService`, daily deep `ReflectionService` writing `global/LESSONS.md` & proposing skills, `POST /api/agent/reflect`, `GET /api/agent/traces`). |
| **`v0.5.2`** | Core optional multimodal model slots (`stt`, `tts`, `image`, `embedding` reusing configured providers & `ProxyRouter`, inbound voice auto-transcription, `media_generate_image` & `media_generate_speech` tools, Memory v4 embedding indexing & recall, Models UI); Persistent Goals engine (schema `v5` `goals` & `goal_runs`, 30s heartbeat, `goal_manage` & `schedule_followup` tools, keyword/member-join/webhookTag event triggers, Automation → Goals UI); Hybrid async background sub-agents (`BackgroundTaskManager`, `spawn_background_task` / `manage_background_task`, Automation → Background Tasks live monitor); real-process `test/e2e-v050.test.ts` acceptance test. |
| **`v0.5.3`** | Feature plugin inbound webhooks (`/webhooks/plugin/<pluginId>[/<sub-path>]`), `api.goals.emitWebhook(tag, context)` (`GoalEngine.onWebhook`), and `api.notify.sendMarkdown(scopeKey, markdown)` gated by `permissions.automation` (`webhook`, `notify`, minimum risk `standard`); official **`webhook-ingress`** plugin (`v1.0.0`, Bearer / HMAC-SHA256 auth, dedup, smart Uptime Kuma / Alertmanager / Changedetection / JSON formatting, direct chat notify + goal wakeups, owner-only `webhook_*` tools). |
| **`v0.5.4`** | Unified live runtime snapshot (`buildRuntimeSnapshot`) shared across foreground DM/groups, background sub-agents and persistent goal wakeups with explicit truth hierarchy above long-term memory/summaries; memory hygiene in `AutoExtractService` / `memory_save` and clarified `sandbox_exec` network wording; configurable `chatMaxIterations` (default `15`, `1–50`) and `bgMaxIterations` (default `50`, `5–100`) in **System & Security → General** and via owner-only `sys_runtime_config` chat tool, plus soft handoff hint before the final foreground round. |
| **`v0.5.5`** | Per-slot output token defaults (`16384` for `chat`/`digest`/`planner`, `120s` timeout) with `SlotDrawer` placeholder fallback and honest `finish=length` truncation reporting; full Web Admin long-content layout & overflow fix across all 7 sections (`.clamp-1/2/3`, `.table-wrap`, `.cell-*` utilities, live `BackgroundTaskDrawer`, fixed catalog/KB/drawer/card overflows). |
| **`v0.5.6`** | Immediate model cooldown recovery: auto-clear provider cooldown on passing probe or slot assignment, `POST /api/llm/cooldowns/clear` + **Clear cooldown** button in **Models → Fallback chain**, `sys_fallback_manage(action="clear_cooldown")` and `sys_runtime_config(clearCooldown=true)` (DM & groups), plus clearer "Selected backup" / "当前备用" label. |
| **`v0.5.7`** | Fixed `.table td.cell-nowrap` text overlap regression and added CI-gated headless Chromium Playwright UI E2E (`pnpm run test:ui-e2e`, 27 screen + 21 table checks at 1440×900 & 820×900); standardized `LogTerminal` spacing and typed `key=value` syntax highlighting; widened Telegram `<pre>` table width threshold to 52; `github-watch` v2.1.0 skips feature-disabled repos without false coverage-gap warnings or blocking baselines and compacts the Star table. |
| **`v0.5.8`** | Mobile-first Web Admin top bar + slide-over navigation drawer (`<= 860px`, zero nav scrollbar), phone (`<= 640px`) responsive stacking and extreme long-text overflow hardening across all 7 sections, plus `390×844` mobile emulation & clipped-control checks in `pnpm run test:ui-e2e`. |
| **`v0.5.9`** | Console-wide Web Admin audit: unsaved-edit guards on drawers, editors, navigation and page unload; field-level validation errors; localized API error codes (`INVALID_INPUT` + `field`, `INTERNAL`); changed-fields-only saves; enum names, cron text with time zone and English plural forms; toast, focus, forced-colors and live-log polish; a masked provider base URL no longer overwrites the stored one. |

> **Pre-v0.4 history (`v0.1.0` – `v0.3.3`)**: Telegram-only single-binary architecture with an incompatible schema and `.env` layout (no migration path to v0.4.x). See [CHANGELOG.md](../CHANGELOG.md) for historical notes.

---

## 4. Release Checklist

Before pushing any `vX.Y.Z` tag:

- [ ] Push any pending `DejavuMoe/tgseek-plugins` changes to `master` first, then update the `plugins` submodule pointer in `tgseek`.
- [ ] Bump `package.json` `version` (and `TGSEEK_VERSION` in `.env.example` / `README*.md` if applicable).
- [ ] Move `[Unreleased]` into `## [vX.Y.Z] - YYYY-MM-DD` in both `CHANGELOG.md` and `docs/zh-CN/CHANGELOG.md`, including exact `### Configuration Changes` / `### 配置变更` diffs for `compose.yaml` and `.env.example`.
- [ ] Update the baseline in `docs/roadmap.md` and `docs/zh-CN/roadmap.md`.
- [ ] Run `pnpm run build:ui`, `pnpm run typecheck`, `pnpm test`, `pnpm run build`, `pnpm run release:check`, and `bash scripts/smoke.sh` (on Linux/WSL).
- [ ] Push annotated tag `vX.Y.Z`; verify CI publishes the GHCR multi-arch image and GitHub Release archive.
