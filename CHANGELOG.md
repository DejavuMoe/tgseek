# Changelog

English | [简体中文](docs/zh-CN/CHANGELOG.md)

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/) using `vX.Y.Z` tags.

## [Unreleased]

## [v0.6.38] - 2026-12-20

Marketplace retirement guidance and cached plugin update hints are complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Fixed

- **Select menus in fixed drawers and dialogs.** `<Select>` dropdowns mounted within scrollable or clipped containers, such as Knowledge Base → Sync sources → Add a sync source, no longer close immediately on click because `anchorShows()` walked past the fixed containing block into background containers. `web-admin/src/lib/float.ts` now accounts for `clip-path` and rejects non-finite coordinates.

### Added

- **Retired marketplace entries.** `GET /api/marketplace` now returns merged retired entries from `RetirementRegistry.list()`. Marketplace Store search surfaces retired-item notices with one-click replacement jumps, such as `release-watch` / `rss-watch` → `feed-watch`.
- **Cached plugin update hints.** `MarketplaceService.cachedPluginUpdates()` detects plugin updates without network access. The dismissible `plugin_updates` health hint is available across `/api/onboarding`, `/api/overview`, `/api/health-hints`, `sys_status`, `context_inspect` and the Dashboard, with a direct link to Extensions → Installed.

### Testing

- The slow `argon2id` Web Admin KB CRUD integration test has an explicit 15 s timeout in `test/memory-v4.test.ts`.
- Added unit and three-viewport E2E regressions in `test/v38-1-marketplace-hints.test.ts`, `test/v38-2-store-retired-hint-ui.test.ts` and `scripts/ui-e2e.ts`.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.37
+TGSEEK_VERSION=v0.6.38
```
- SQLite schema: stays `v16`.
- `@tgseek/sdk`: stays `2.8.0`.

## [v0.6.37] - 2026-12-20

Web Admin Console accessibility, modal focus, asynchronous race hardening and deterministic TOTP replay-test timing are complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Web Admin Console Accessibility & Modal Focus

- **Hold-to-delete confirmation fallback.** `HoldButton` (`web-admin/src/components/HoldButton.svelte`, `lib/hold.ts`) adds a bare-click confirmation dialog fallback through `confirmAction({ danger: true })` for screen readers, voice control and switch access across all 18 hold-to-delete controls, while press-and-hold behavior remains unchanged for pointer and keyboard holds.
- **Mobile navigation drawer focus isolation.** `web-admin/src/App.svelte` marks the background workbench, top bar and skip link `inert` while the drawer is open, applies modal dialog semantics and restores focus cleanly on close.
- **Drawer focus trap coverage.** `Drawer` (`web-admin/src/components/Drawer.svelte`) extends its focus-trap selector with `summary`, `select` and `[contenteditable='true']`.
- **Sandbox Files responsive details.** `SandboxFilesPanel` adds `title` tooltips to truncated file and folder names and wraps its toolbar at `1180px` so intermediate desktop widths do not cramp controls.

### Web Admin Console Async Race & State Hardening

- **MCP mutation locks.** `McpTab` unifies server-level and per-tool mutation locks with `locked(id)` across sync, edit, delete, enable, `askTools` and per-tool write/destructive switches, preventing slow responses from overwriting security policies.
- **Exclusive destructive actions.** `Models` (`deleteProvider`, `deleteModel`) and `VaultTab` (`prune`, `removeSecret`) acquire `exclusive()` in-flight guards before opening `confirmAction` and release cleanly in `finally` on decline, success or error, preventing duplicate confirmations and false 404 toasts.
- **Memory category and page state.** `MemoryPanel` tracks `loadedCategory` to eliminate stale rows during category switches and reloads up to the current loaded page count, capped at the backend maximum of 200, after mutations.
- **Latest async state.** `ConsolidationCard` guards `loadStats` with `latest()` and cancels it on unmount, while `PluginDetailDrawer` isolates its conversation-list load counter from concurrent runtime updates.

### CI Reliability

- **Deterministic TOTP replay tests.** `AdminAuth` (`src/web-admin/auth.ts`) accepts an optional injectable clock (`now`, defaulting to `Date.now`) so TOTP replay-protection tests in `test/admin-auth.test.ts` do not flake across 30-second wall-clock step boundaries.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.36
+TGSEEK_VERSION=v0.6.37
```
## [v0.6.36] - 2026-12-20

Direct HTTP egress pinning and fail-closed handling for corrupt runtime settings are complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Fixed

- **Direct HTTP Connector IP Pinning (`INFRA-01`).** `ReadOnlyHttpClient` (`src/connectors/http-ro.ts`) pins resolved public IPv4/IPv6 addresses on every direct request and redirect hop, preserving the `Host` header and sharing bracket-stripped TLS `serverName` handling with `WebFetcher` in `src/web/fetch.ts`. Pinning defaults to enabled for real network fetches (`pin = opts.pin ?? opts.fetchImpl === undefined`), while `socks5h://` remote DNS and proxy routes remain intact.
- **Fail-Closed Corrupt Runtime Settings (`INFRA-03`).** `RuntimeSettings` (`src/settings.ts`) logs an error and fails closed across all four proxy routing domains (`webAndPlugins`, `sandbox`, `llm`, `channelsDefault` set to `"proxy"`, with `webProxy: null` and `webDirectAccess: "none"`) when an existing persisted `runtime_settings` row fails JSON or schema parsing. Fresh-install defaults remain unchanged when the key is absent, and valid updates recover cleanly.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.35
+TGSEEK_VERSION=v0.6.36
```

## [v0.6.35] - 2026-12-20

Sandbox extraction, artifact privacy, authorization, memory and knowledge-base hardening are complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Fixed

- **Sandbox Security Hardening.** The pure-JS fallback Debian archive extractor (`src/sandbox/tgseek-pkg.ts` and its embedded copy) now fails closed unconditionally on duplicate paths, directory-on-symlink collisions, and hardlinks targeting symlinks. Regular files are opened exclusively with `O_CREAT | O_EXCL | O_NOFOLLOW`, and all setuid, setgid and sticky bits are stripped with `& 0o777`.
- **Binary artifact privacy.** `sandbox_send_file` (`src/sandbox/runner.ts`, `src/tools/sandbox.ts` and `PrivacyGuard`) resolves the target destination before reading and applies a fail-closed byte-level secret scan in UTF-8, UTF-16LE and UTF-16BE to binary artifacts. Destination-aware server-detail protection allows server details only when the destination itself is the owner's own direct chat, while registered secrets and configured sensitive literals are always blocked.
- **Authorization, Memory & Knowledge-Base Hardening.** `AdminCache` (`src/auth/index.ts`) caps stale administrator fallback during platform listing outages to a bounded 15-minute grace period, marks `fetchFailed: true` without advancing `fetchedAt`, and fails closed thereafter so demoted administrators cannot retain stale `chat_admin` grants indefinitely. `memory_save` (`src/tools/memory.ts`) enforces `canManage(ctx)` for every `category: "rule"` save, including unpinned current-scope rules, matching `auto-extract.ts` and the `AGENTS.md` invariant while leaving ordinary members' unpinned `fact` and `preference` saves and direct-chat self-management unchanged. `KbSyncService.rollbackCreatedDocs` (`src/kb/sync.ts`) isolates file-removal and `kb_source_docs` cleanup catches so a missing file never skips removing its stale tracking row.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.34
+TGSEEK_VERSION=v0.6.35
```

## [v0.6.34] - 2026-12-20

Core security and reliability hardening is complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Fixed

- **Core Security & Reliability Hardening.** `TurnTranscript.scrubArguments` omits non-empty malformed JSON tool arguments as `[malformed tool arguments omitted]` and scrubs both object keys and nested string values, preventing JSON-escaped registered secrets from persisting into `session_events`.
- **Per-query embedding cancellation.** `MemoryRecall` (`src/memory/search.ts`) and `KbIndex` (`src/kb/index.ts`) propagate a per-call `AbortSignal`, combined with the shutdown signal, into `MultimodalClient` (`src/llm/multimodal.ts`) so timed-out upstream HTTP requests are cancelled while the 60 s query-embedding memo hit path is preserved.
- **Stdio transport teardown.** `McpStdioClient` (`src/mcp/stdio-client.ts`) awaits and catches asynchronous `child.stdin.flush()` rejections across client writes and server-request replies, routing dead-pipe failures cleanly through transport teardown instead of emitting unhandled rejections.
- **Knowledge-base sync rollback.** `KbSyncService` (`src/kb/sync.ts`) aborts in-flight pulls when a source is edited or removed and fences stale commits, rolling back newly created KB files and their `kb_source_docs` rows so subsequent pulls re-import cleanly with zero orphan files or skipped documents.
- **Group-rule bounded state.** `GroupRuleEngine` (`src/features/group-rules.ts`) bounds `calledAdmins` and `raids` maps with expiry pruning and oldest-entry eviction, and retries failed scheduled notice deletions with age-scaled backoff until deletion succeeds or the give-up age expires.
- **Official Plugins Submodule (`bb827e2`).** Completed full adversarial audit hardening across the remaining six official plugins: `channel-discord` `2.2.4`, `channel-slack` `2.2.5`, `channel-feishu` `2.2.4`, `channel-onebot` `2.1.2`, `channel-wecom` `2.1.1`, and `http-json-watch` `2.0.3`. The changes propagate `inbound.dispatch` with retry-safe dedup rollback, enforce webhook timestamp freshness and post-auth/post-ready replay guards, use distinct OneBot notice replay keys, bound media and typing deadlines, add bounded TTL/LRU caches with Discord REST guild fallback, handle SDK 2.8.0 `title`/`performer` fields on OneBot and WeCom, and abort on duplicate IDs in `http-json-watch`.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.33
+TGSEEK_VERSION=v0.6.34
```

## [v0.6.33] - 2026-12-20

CI Chromium resilience, richer sandbox audit metadata, Sandbox Files UX polish, and official plugin reliability hardening are complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Changed

- **Richer sandbox administrator audit metadata.** `src/sandbox/files.ts` and `GET /api/sandbox/files/audit` now expose path-free `phase`, `movedCount`, `destination`, and `cleanMode` metadata. Records written before `v0.6.33` remain backward-compatible.
- **Sandbox Files console polish.** Removed the read-only subtitle flash while the owner workspace loads, collapsed paired start/end audit records by `opId` while keeping crash-interrupted pending rows visible, and added directional move and cleanup labels (`Move to temp`, `Keep permanently`, `Empty tmp/`, and `Clean expired`) with moved item counts.
- **Headless Chromium CI resilience.** Hardened installation against transient 403 responses from the Ubuntu third-party Microsoft apt mirror with a bounded retry.
- **Official plugins.** Updated the `plugins/` submodule to `1136291`, covering 12 audited reliability and hardening issues across `channel-telegram` `2.9.1` (await webhook handling before 200 acknowledgement, strict JPEG thumbnail validation at <=200 KiB and <=320x320, `sendDocument` forum-topic fallback, and bounded file-download timeouts), `channel-weixin` `2.1.2` (advance the cursor only after batch handling succeeds, with bounded upload and typing timeouts), `webhook-ingress` `1.0.5` (reject non-POST/GET methods with 405), `feed-watch` `1.0.4` (CDATA-aware entry parsing and deterministic fallback ID hashing), `kb-sync` `1.0.3` (commit the rotating-window cursor only on complete runs), `edge-tts` `1.0.1` (fast-fail on WebSocket protocol error frames), and strict v1 manifest validation in `scripts/schema.ts`.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.32
+TGSEEK_VERSION=v0.6.33
```

## [v0.6.32] - 2026-12-20

Operational health diagnostics, sandbox audit visibility, and dashboard health hints are complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Added

- **Operational health diagnostics.** Added `sandbox_tmp_unmanaged`, deduplicated `slot_provider_disabled`, and `media_slot_failing` when at least two recent non-transient failures have a 100% failure rate. Diagnostics expose zero raw provider text and are wired through `healthHints`, `/api/overview`, `/api/onboarding`, `sys_status`, and dismissal handling with `dismissedHints`.
- **Dashboard health-hint cards.** Added localized cards for all three diagnostics, including slot lists that handle empty values safely and direct actions to Sandbox Files (`#/system/sandbox?part=files`) and Models.
- **Sandbox Management Log.** Added a collapsible `管理记录` panel in **System → Sandbox → Files** backed by the redacted `GET /api/sandbox/files/audit` API.

### Fixed

- **Default batch probes.** Regression verification confirms that expensive Gemini TTS models are skipped unless `includeExpensive` is explicitly requested.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image.

```diff
-TGSEEK_VERSION=v0.6.31
+TGSEEK_VERSION=v0.6.32
```

## [v0.6.31] - 2026-12-20

Unified Self-Hosted Kubai Icons (`kubai-icons-static@0.28.2`, MIT) & Tactile Hover Micro-Animations, plus Gemini TTS Live Testability, Multi-Turn Image Tags & Task Cancel Truth, are complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Changed

- **Unified Self-Hosted Kubai Icons & Tactile Hover Micro-Animations.** Replaced all 66 Web Admin Console icon slots with 65 self-hosted MIT-licensed `svg-line/` icons from `icons.kubai.design` (`web-admin/src/lib/icons/kubai/` plus reproducible `web-admin/scripts/gen-icons.ts --check`). Icons render through static allowlisted Svelte branches (`path`, `rect`, `circle`, `g`, `mask`) with `$props.id()` per-instance mask ID scoping, zero `{@html}`, zero inline `.style`, zero external CDN requests, and full Light/Dark/forced-colors contrast through `currentColor`. Added semantic CSS hover and keyboard-focus micro-animations (spin, tilt, nudge, wiggle, lift, pop) gated by `@media (prefers-reduced-motion: no-preference)` and `@media (hover: hover)`, respecting `:disabled` controls and continuous `.spin` loaders.
- **Gemini TTS Live Testability, Multi-Turn Image Tags & Task Cancel Truth.** Enabled `modelTestMode("tts", "gemini") = "live"` across the backend (`src/llm/model-catalog.ts`) and Console (`capabilities.ts`), removing obsolete `Not wired` tags and `SlotDrawer` warnings now that native Gemini TTS is wired. Surfaced default `Multi-turn edit` (`多轮改图`) capability tags on `gemini-3-pro-image` and `gemini-nano-banana-3`. Gated Cancel buttons in `BackgroundTasksTab` and `BackgroundTaskDrawer` strictly on `task.cancellable !== false`.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image.

```diff
-TGSEEK_VERSION=v0.6.30
+TGSEEK_VERSION=v0.6.31
```

## [v0.6.30] - 2026-12-20

Deep Security & Reliability Hardening (`v0.6.24`–`v0.6.29` 3-Domain Audit Fixes) is complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Fixed

- **Media Jobs & Decisions.** Wrapped both the status edit and fallback delete in `MediaJobManager`'s `finally` block so channel cleanup failures never mask a successful delivery or provoke duplicate paid retries. Added `hasLive` and `cancelById`, wired to `POST /api/background-tasks/:id/cancel`, which returns HTTP 200 for live media jobs and HTTP 409 for already-finished ones. Rejected duplicate or incomplete answer names in native OpenAI Decisions responses.
- **OpenAI Files & Plugin Media Safety.** Assigned unique filenames (`tgseek-vid-<uuid>.mp4`) with bounded best-effort orphan recovery (`GET /files` → `DELETE`) when an upload acknowledgment is lost or malformed. Marked timed-out plugin media operations non-retryable and tracked them in-flight until settled to prevent stacked duplicate paid requests.
- **DM Topic Isolation.** Aligned `MessagesRepo.searchText` (`chat_history_search`) with `contextThread` so main-DM searches never return messages from separate DM topics while preserving group main-thread and explicit-topic searches.
- **Provider Probes, Sandbox Reset & Temp Pruning.** Propagated `AbortSignal` into `LlmRegistry.probe` so timed-out or disconnected batch probes abort upstream requests. Fenced `recordModelProbe` writes against concurrent provider edits. Mapped busy `POST /api/sandbox/reset` refusals cleanly to HTTP 409 instead of 500. Distinguished busy `pruneTemporary` skips so the scheduler retries only temporary cleanup once idle without re-running daily housekeeping.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image.

```diff
-TGSEEK_VERSION=v0.6.29
+TGSEEK_VERSION=v0.6.30
```

## [v0.6.29] - 2026-12-20

Native Gemini TTS, OpenAI image editing, Lyria 3.5 image inputs, task and sandbox audit APIs, and lesson ranking are complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Added

- **Native Gemini TTS.** `MultimodalClient` now supports Google Gemini TTS through `generateContent` with `responseModalities: ["AUDIO"]`, prebuilt voice mapping, pure-TypeScript RIFF/WAVE header wrapping for `audio/L16` PCM, containerized audio magic-byte validation, and character-based usage metering.
- **OpenAI image editing.** Native OpenAI `/v1/images/edits` multipart requests are used when reference images are supplied to `gpt-image-1` or `gpt-image-2`, while pure text-to-image requests continue to use `/v1/images/generations`. Outbound prompt, lyrics and speech credentials are consistently redacted across all native OpenAI and Gemini media paths.
- **Lyria 3.5 image inputs.** `media_generate_music` can opt in to attached reference images for `lyria-3.5` and `lyria-3-*`. It refuses cleanly before fetching when the model is `lyria-4` or when no images are attached.
- **Tasks API projections.** `GET /api/tasks` and `GET /api/background-tasks` now expose narrow redacted task projections, including `kind: "background"` and active or recent `media_job` rows from `durable_tasks` with `steps: []`.
- **Sandbox administrator audit API.** Authenticated read-only `GET /api/sandbox/files/audit` returns bounded, `O_NOFOLLOW`-guarded allowlisted entries from `.sandbox-admin-audit.jsonl` without exposing raw paths or file contents.
- **Lesson ranking.** `LessonStore` applies a bounded ranking penalty to lessons whose net feedback is negative, when `correctedCount > praisedCount`.
- **Official plugins.** At `4d43f25`, `channel-slack 2.2.4` adds `assistant.threads.setStatus` instance and per-thread backoff, clears status after reply or edit, and documents the `assistant:write` scope. `channel-feishu 2.2.3` aligns Chinese audio and video wording.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image.

```diff
-TGSEEK_VERSION=v0.6.28
+TGSEEK_VERSION=v0.6.29
```
## [v0.6.28] - 2026-12-20

The sandbox file manager overhaul is complete. Schema `v16` stays unchanged, and `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`.

### Added

- **Managed temporary files.** The owner's `tmp/` folder is now distinct from the persistent workspace. Existing files in a legacy `owner/tmp/` remain unmanaged until explicitly adopted. Managed entries use `ctimeMs` when applying the retention window, so unpacked or moved files receive a full fresh window. Snapshot restore and workspace reset safely invalidate managed state.
- **Temporary-file retention.** The new `sandboxTmpRetentionDays` setting accepts `0..365`, defaults to `7`, and disables automatic pruning at `0`. Daily housekeeping prunes in bounded chunks even above 5,000 entries, and owner-only assistant guidance explains the distinction.
- **Guarded file management APIs.** Owner-only `POST /api/sandbox/files/{delete,move,clean-temp,adopt-tmp}` endpoints enforce path containment, `O_NOFOLLOW` symlink safety, Linux `renameat2(RENAME_NOREPLACE)` no-clobber moves, ETag optimistic concurrency, foreground/background/snapshot lock exclusion, and rotated mode-`0600` administrator audit JSONL outside the command-writable workspace.
- **Sandbox Files console.** The Web Admin Console now has a `tmp/` status bar with enable, adopt, open, clean-expired and dry-run preview actions with file and folder counts. Temp, Saved and System badges show expiry countdowns. Multi-select supports guarded batch move and confirmation-protected batch delete while preserving surviving previews after expired cleanup. The dotfiles control is one interactive `aria-pressed` toggle with accurate counts, and `sandboxTmpRetentionDays` is available in settings.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image. For pinned deployments, update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.27
+TGSEEK_VERSION=v0.6.28
```

## [v0.6.27] - 2026-12-20

The live multimodal fixes, console polish and core hygiene pass are complete. Schema `v16` stays unchanged, `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.8.0`, and the official `plugins/` pointer moves to `3a1e548` with `feed-watch` replacing the retired `release-watch` and `rss-watch` entries.

### Fixed

- **Native multimodal requests.** Lyria `3.5` and `4` Interactions requests omit the invalid `audio/mpeg` response format. Lyria 3.x is guarded to single-turn generation, while Lyria 4 keeps edit compatibility. Gemini Omni video requests use `16:9` or `9:16`, lowercase `4k`, and bounded durations of 3–15 seconds or 3–10 seconds for frame interpolation. Known HTTP 400 and 422 failures map to privacy-safe diagnostics without exposing prompts, credentials or raw provider errors, with guarded fallbacks for unsupported routes.
- **Provider probing and model tests.** Sub-endpoint probes are scoped to `openai`, `openai-responses`, `anthropic` or `gemini`. Manual `endpointCaps` pins are separate from TTL-based runtime and probe observations in `detectedEndpointCaps`, and **Reset** returns pins to Auto. A unified model `testMode` hides `Test` buttons for non-probable `music`, `video`, `realtime`, `moderation` and unwired Gemini TTS models, while batch probes preserve each item's `unsupported_kind` result.
- **Console layout.** Every `Select` popover uses the browser top layer with `popover="manual"` and a constructable `CSSStyleSheet` that remains compatible with the strict CSP. `BarChart` tooltips clamp to the viewport across drawers and cards.
- **Verification pool.** `VerifyPoolCard` no longer calls `.trim()` on a numeric edit value. Target and rotation deltas are shown accurately, and live refill polling stays bounded.
- **Official plugins and channels.** `media_job` is localized in background tasks. `release-watch` and `rss-watch` are retired in core `BUILTIN_RETIREMENTS` and the official plugins submodule, with `feed-watch` as the replacement. The official Discord and Slack plugins are `2.2.3`, Feishu is `2.2.2`, and all support SDK `2.8.0`.
- **Core hygiene.** DM topic lanes now stay isolated and `/new` advances the main-thread watermark correctly. `/usage` breaks down slots and counts unpriced media calls. Secret scrubbing handles zero-width characters across streaming chunks and media labels. Skill reactivation has grace-period coverage, and the bilingual roadmap is refreshed.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image. For pinned deployments, update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.26
+TGSEEK_VERSION=v0.6.27
```

## [v0.6.26] - 2026-12-19

Phase 3 completes the provider management and multimodal roadmap. Schema `v16` stays unchanged. The official `plugins/` pointer moves from `a0c0bd9` to `d1562ab`, shipping `channel-telegram` 2.9.0.

### Added

- **Channel SDK.** `@tgseek/sdk@2.8.0` and `create-tgseek-plugin@2.8.0` add optional `OutboundMedia` fields `title`, `performer` and `thumbnail` and optional `ChannelPort.sendChatAction`. `ActionPort` scrubs both labels, checks for a JPEG or PNG thumbnail up to 200 KiB and sends activity indicators on a best-effort basis, falling back to `sendTyping` on older drivers.
- **Lyria 4.** `media_generate_music` requests 30–300 s tracks through the `v1beta` Interactions API. When unavailable, `generateContent` can replay cached audio with its `thoughtSignature`. Supply only instrumental WAV or MP3 references. The core checks the file type and measures 3–300 s from the bytes, rejecting unreadable durations. Telegram uses `sendAudio` and displays returned lyrics in a collapsible reply.
- **Gemini Omni 1.2.** `media_generate_video` uses Interactions for 3–15 s clips with up to six reference images, including optional first and last frames for interpolation. Output is capped at 48 MiB and delivered through `sendVideo` on Telegram.
- **Console and access (4A).** Under Models, assign independent Gemini `music` and `video` slots with separate backups and default timeouts of 300 s and 240 s. Neither offers a live test because that would generate media. Only owners have access by default. Each group can opt members in separately with `allowMemberMusic` and `allowMemberVideo`. Daily quotas apply per member and kind across groups on an instance.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image. For pinned deployments, update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.25
+TGSEEK_VERSION=v0.6.26
```

## [v0.6.25] - 2026-12-19

Phase 2 adds media sessions and provider capabilities. Back up `tgseek.sqlite` before the first start. A single additive migration moves schema `v15` to `v16`. The SDK stays at `2.7.0` and `plugins/` at `a0c0bd9`.

### Added

- **Provider routes and model tests.** The Models page can probe sub-endpoints with `POST /api/providers/:id/probe-endpoints` without a billable generation or upload. `providers.endpoint_caps_json` records route availability. Missing routes (404, 405 or 501) allow fallback. Changing the URL or protocol clears old flags. The model drawer saves overrides in `provider_models.capabilities_json` and shows the last live test from `last_probed_at` and `last_probe_ok`.
- **Audio and video input.** Compatible Gemini and OpenAI Responses models can read audio and video directly. Saved audio and video switches override detection. Under decision 3A, `openaiVideoReadMode` defaults to `"auto"`. It tries the Files API and hosted `video_read`, then a short sandbox FFmpeg preview if upload is unavailable. Every confirmed upload gets a cleanup attempt even on cancellation or failure. After three failed deletion attempts the service logs a warning.
- **Image editing.** Reply to a Nano Banana 3 image to edit it again. Only its creator in the same conversation can reuse the `media_sessions` record. Gemini supports the Interactions API and preserves `Part.thought_signature` for text and image replay. A missing or disabled Interactions route falls back to `generateContent`. Request the original (`send_original`) for lossless document delivery (`sendDocument` on Telegram).
- **Media jobs.** `MediaJobManager` locks each person's active job by conversation and media kind, enforces global concurrency and daily limits, and provides a cancel button. Restart interrupts unfinished jobs without replay. The console's media settings control video mode, concurrency and daily image, music and video limits.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image. For pinned deployments, update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.24
+TGSEEK_VERSION=v0.6.25
```

## [v0.6.24] - 2026-12-19

Phase 1 of provider management keeps schema `v15` and SDK `2.7.0`. Existing installations need no migration.

### Added

- **Model discovery and management.** The catalog distinguishes ten model kinds, groups dated snapshots and follows Gemini and Anthropic pagination. Discovery now covers up to five pages and 2,000 models, up from 200. `UpstreamPicker` lets you search, filter by kind, collapse snapshots, import a selection and review saved models missing from the listing before removing them. `ModelDrawer` lets you override detected capabilities.
- **Batch health checks (decision 2A).** Only chat, embedding and decision models receive live requests by default. Media checks use the listing unless you opt into supported billable tests. Models in use by a slot or its backups survive batch removal.
- **OpenAI Decisions API.** The optional `decision` slot routes first-post spam review, profile inspection, self-service promise checks and memory write decisions through `DecisionClient` (`POST /v1/decisions`). It respects per-model protocol and base URL overrides. An unavailable endpoint can fall back to structured output. A live probe reports the endpoint failure directly.
- **Official marketplace.** The `plugins/` revision advances from `d772740` to `a0c0bd9`, adding `edge-tts` 1.0.0 and updating `channel-weixin` to 2.1.1 to preserve the cursor across idle polls.

### Fixed

- Calls can override the slot temperature, including with zero, where the model permits sampling. Speech synthesis forwards valid `speed` values to `audio/speech`.

### Configuration Changes

- `compose.yaml` has no changes.
- `.env.example` pins the new image. For pinned deployments, update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.23
+TGSEEK_VERSION=v0.6.24
```

## [v0.6.23] - 2026-12-19

Four batches, each with an independent review and regression tests: member network by destination (V23-1), named skills in scheduled jobs and goals with pending approvals in the console (V23-2), `@tgseek/sdk` `2.7.0` with guarded WebSockets for media providers (V23-3) and the console controls for all of it (V23-4). No migration: the schema stays `v15`.

### Added

- **Member network by destination** (`sandboxCodeAllowedHosts`, V23-1). While **Allow member commands to use the network** is off, members' sandbox commands may reach only the hosts you list, such as `pypi.org, *.pythonhosted.org` (at most 100; `*.` matches subdomains only; IP addresses and internal names are refused). A member command then goes through a forwarder of its own that checks every connection against the list before anything else happens; on a direct route it resolves the name itself, refuses a private address and connects to the address it checked. It needs Linux with Landlock ABI 4 or later to pin the command's connections to that forwarder: on an older kernel, with an empty list, or when a required proxy is missing or broken, member commands stay offline with a notice. Through a proxy, the proxy resolves names, so avoid wildcards such as `*.nip.io`. Set it under **System → Sandbox**, beside the member network switch.
- **Named skills in scheduled jobs and goals** (DU-13, V23-2). An agent job (`job_manage` `skills`, stored in `params_json`) and a goal (`goal_manage` `skills`, stored in `settings_json`) may name up to five skills, which each run reads first with `skill_read`. They are checked where the work runs when it is saved and again before every run: a skill that is gone or disabled there fails the run before any model call (`missing_dependency` for a job). Only the job's creator or an owner may add `skill_read` to a job; a skill grants nothing.
- **Pending approvals in the console** (V23-2, V23-4). `GET /api/approvals` lists the requests that wait for **Approve** in a chat (kind, conversation, requester, a redacted summary, time left; never a button token or the arguments), and `POST /api/approvals/<id>/cancel` closes one without running it and revokes both buttons. Open requests are rebuilt from their persisted buttons after a restart. **Automation → Approvals** shows them with **Cancel**, and the jobs tab says when something waits. The service hands its live approval gate to the console.
- **Guarded WebSockets for media providers** (`@tgseek/sdk` `2.7.0`, V23-3). A `tts`, `stt` or `image` provider gets `ctx.ws.connect(url, { headers?, protocols? })` for streaming APIs: `wss:` only, to hosts in `permissions.network`, no internal names or private IP literals, routed by the live `webAndPlugins` policy (refused while a required proxy is missing or broken). A plugin holds at most four such sockets; they close when the request ends or the plugin stops, even if the provider tampers with its socket object. Every other feature-plugin egress stays read-only HTTP. `createTestHost` takes a `wsConnect` option to stub the socket. A plugin that uses `ctx.ws` sets `tgseek.minCoreVersion` to `0.6.23`.
- **MCP confinement in the server view** (V23-3). `GET /api/mcp/servers` reports `confinement` (`{ confined, network }`) for a connected stdio server.
- **Console controls** (V23-4):
  - **Extensions → MCP**: an **Ask before running** switch per tool (`askTools`) with an **Asks first** badge, a note that unattended runs cannot call such a tool and a confirmation before a destructive tool is set to ask; stdio servers show **Landlock** or **Unconfined** with the network route (never the forwarder's port).
  - **Member moderation requests** (`allowModRequests`) in the conversation drawer and on the group self-service card.

### Changed

- **Effective permissions** say "not granted" instead of "unbounded" for a limited moderator whose list leaves out `mod_restrict` or `mod_delete_batch`.
- **System → Sandbox** writes a part chosen by hand to the address, so the same `?part=` link opens it again.
- **Approval follow-ups** (V22-2 review): cancelling a request revokes both buttons in one transaction, and a member request whose delete removed nothing is reported as failed in the reader's language.

### Configuration Changes

- `compose.yaml` has no changes. The schema stays `v15` (no migration). `@tgseek/sdk` and `create-tgseek-plugin` advance `2.6.0` → `2.7.0`; the `plugins/` revision stays at `d772740`.
- The new runtime setting `sandboxCodeAllowedHosts` (empty by default) is set in the console, not in an environment variable.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.22
+TGSEEK_VERSION=v0.6.23
```

## [v0.6.22] - 2026-12-19

Five batches, each with an independent review and regression tests: the optional first-post spam review (schema `v15`), stdio MCP servers confined in the Linux sandbox launcher (DU-82), the approval gate with MCP `askTools` and member requests to moderators (AD-6), tool truth for the core group (DU-113) and the console workbench. `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.6.0`.

### Added

- **First-post spam review** (schema `v15`, `spam_review_messages`). Each group can review the first three posts of every member without a wake word: **Off** (default), **Log only**, **Delete** or **Delete and ban**, set in **Agent → Permissions** next to the group's access. Existing history counts, and deleting a reviewed post or restarting does not reset the count. The `guard` model (the `chat` model when unset) reviews under the normal budgets, without tools; only clear advertising at a confidence of 0.95 or more is acted on. A review whose pictures the model could not see, a post that was edited or whose group settings changed meanwhile, and a sender the platform does not confirm as an ordinary member (never an owner, an admin or a bot) are skipped; automatic actions need a driver with public profile lookup, and a ban follows only a successful deletion. Fixed group rules still run first.
- **Approval gate** (`ApprovalService`, the first part of the `v0.7` approvals). An action that waits for a person is posted as a card with **Approve** and **Decline** buttons: paired, persisted action tokens that last 15 minutes and survive a restart. Pressing either revokes both, a request being decided never runs twice, and the approver's live capabilities are checked again before anything runs. Where the platform has no buttons there is no card and nothing runs. Once decided, the card says who decided and the redacted outcome.
- **MCP `askTools`**: a server's tools on this list are offered, but every call posts an approval card and runs once only after an operator approves it (an owner; a group's moderators too for a server that grants `mod` in that group; never an ordinary member). Scheduled jobs, goals and background tasks get an unattended refusal. Set through `POST|PATCH /api/mcp/servers` (`askTools`); no migration.
- **Members can ask the moderators** (AD-6, `mod_request`). In a group where a moderator switched on `allowModRequests` (`mod_config_chat`, off by default), a member who may talk to the bot can ask to pin or unpin a message, delete up to five messages, or mute a member for 1 to 60 minutes; three requests per member every 10 minutes. The target is checked when asked and when approved (never an owner, admin or the bot). The action runs as the approving moderator within their own live limits and is recorded in `moderation_actions` with approver and requester; a delete that removed none or only some messages is recorded as failed with the count. Switching the option off closes pending cards.
- **Console workbench** (V22-3):
  - **Agent → Permissions** has four views (access, verification, group rules, effective permissions). **Effective permissions** shows what one person may do in a conversation and which rule each capability comes from (`GET /api/chats/<scopeKey>/effective-permissions`).
  - **Memory & chats**: **Why didn't the bot reply?** (`GET /api/chats/<scopeKey>/diagnose`: channel, membership, access, wake mode, model and cooldown, budget, group rules, last inbound message) and a recall test per conversation and for the global scope (`GET /api/chats/<scopeKey>/recall`, redacted, use counts untouched). Left conversations without memories are hidden behind a counted toggle.
  - **Models**: the plugin that serves the `tts`, `stt` or `image` slot is chosen in the slot's row (`GET /api/providers` lists `pluginMediaProviders`; saved as `mediaPlugins`).
  - **Skills** show use counts, last use and a badge for a waiting draft; a **Learning** ledger entry shows its origin, tools, error classes, conflicts, signals and confidence; **Persona** shows a live preview of the assembled prompt with character and token estimates and keeps its save bar in view.
  - Plugins show runtime figures and a badge for a newer version, a channel-only driver has no conversation switches, channel settings fields have names in both languages, **Sandbox** follows `?part=` links, the log terminal has three heights and folding filters, and tables and tab rows behave better on narrow screens.

### Changed

- **Stdio MCP servers run in the Linux sandbox launcher** (DU-82). On Linux with a launcher that confirms Landlock, a stdio server runs through `exec-linux --exec` (its argv without a shell, standard input kept), may write only in `<DATA_DIR>/mcp-work/<id>`, reads and runs the toolbox without writing it and cannot reach the key file, the database, plugins or sandbox workspaces; the seccomp filter, no core dumps, the subreaper and supervisor apply, with 128 processes, 1 GiB of memory, no CPU-time limit and nice 10. Its network follows the server's proxy mode: direct, a loopback forwarder to the proxy (also `socks5h://`; the child never sees the proxy or its credentials), or offline when a required proxy is missing or broken. Only a confined server may start `python3` or `uvx` from the toolbox. The launcher is located and probed in one place (`src/sandbox/launcher.ts`) for the sandbox and MCP. Without the launcher or Landlock a server runs unconfined, as before.
- **Corrections of a reply that claims a core tool is missing** (DU-113). A reply that says `web_search`, memory, `kb_search`, chat history or `context_inspect` is missing while the caller is offered it is sent back once with a line naming only those tools; nothing is granted or attached. A tool of that kind, or of its deferred sibling group, that already ran in the turn silences both checks, and the groups a denial names come from the reply's own denial sentences, not from words of the request.

### Fixed

- **Sandbox shell commands always read `/dev/null`** (DU-82 review): a shell command gets end of input even when the launcher was started with a pipe.
- **`context_inspect` lists the plugins actually switched on** in the conversation (the live `enabledPluginsFor`, not only the scope table).
- **Media slots served by a plugin follow the conversation**: a plugin media call needs a trusted conversation (the operator's probe aside), and whether a slot is configured (`MultimodalClient.configured(slot, scopeKey)`) ignores a plugin switched off there, in the tools, the runtime snapshot and inbound voice alike.
- **A failed background task never reports an empty message.**

### Configuration Changes

- `compose.yaml` has no changes. `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.6.0`, and the `plugins/` revision stays at `d772740`.
- **Schema `v14` → `v15`** (`spam_review_messages`), an additive migration run at start. Back up `./data` (at least `tgseek.sqlite` and `.secret_key`) before upgrading: `v0.6.21` cannot open a `v15` database.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.21
+TGSEEK_VERSION=v0.6.22
```

## [v0.6.21] - 2026-12-19

Four audited batches (W2-1 to W2-4), each with an independent review and regression tests, together with `@tgseek/sdk` and `create-tgseek-plugin` `2.6.0` and updated official channel plugins.

### Added

- **`context_inspect`: the assistant looks at its own situation** (W2-1). One read-only tool reports the trusted conversation (chat type, language, who may talk, whether self-service and group rules are on), the caller and what they hold, the tools offered or withheld here (an owner in a group also sees the tools that work only in their direct chat), and the runtime: model, search, skills, the plugins switched on here, the sandbox and the optional model slots (a non-owner sees only whether a slot works). The `system` block (version, channel states, model slots, cooldowns, health hint count) is for an owner's own direct chat, like `sys_status`. Everything comes from the trusted context, never from model output.
- **Speech, transcription and image backends from plugins** (DU-31, W2-4). With `@tgseek/sdk` `2.6.0` a plugin may register a `tts`, `stt` or `image` backend (`api.ttsProvider`, `api.sttProvider`, `api.imageProvider`, each behind its own permission `provider:tts` / `provider:stt` / `provider:image`, tier `standard`). The operator picks the plugin that serves each slot with the new runtime setting `mediaPlugins` (`{ tts, stt, image }`, each a plugin id or `null`, all `null` by default). The core masks registered secrets in what goes in, checks the size, format and MIME type of what comes back, bounds the call to 60 s and records usage as `plugin:<id>`. An official Edge TTS plugin is planned next.
- **`@tgseek/sdk` and `create-tgseek-plugin` `2.6.0`** (W2-4), with all six templates updated:
  - `RESERVED_TOOL_PREFIXES` (`sys_`, `mod_`, `acl_`, `sandbox_`, `self_`, `memory_`, `kb_`, `skill_`, `job_`, `goal_`, `session_`, `chat_`, `context_`, `media_`) and `isValidPluginToolName`: a plugin tool, or a channel driver's native tool, can no longer take a name of a core tool family. The manifest rules, `api.tool`, native tools and the mock host refuse it.
  - `PluginLlmError` (a `PluginToolError`) for every failed plugin model call other than the plugin's own budget, with a typed `errorClass`, `retryable` and `status`; its message is built from those alone, never from the provider's text. `PluginBudgetError` is unchanged.
  - `OutboundOptions.draftId` (OP-49): the first message of a finalized streamed answer names the draft it finalizes, so a driver adopts exactly that preview. `ChannelCapabilities` takes the optional flags `supportsStreamingDrafts`, `supportsReactions` and `supportsPolls`.
  - Plugins built with `2.5.x` keep working unchanged. A plugin that uses the new media providers needs core `0.6.21`.
- **`job_finish` for automated runs** (W2-2). A scheduled agent job, a goal wakeup and a background task can end with the `job_finish` tool (`done`, `skip` or `fail`, with a reason or a summary) instead of the `[SKIP]` / `[FAIL]` markers. A `fail` always marks the run failed, even when the reply looks normal; a `skip` posts nothing, and a skip after the run's own tools already posted is still recorded as done by its tools; a `done` never replaces a required tool (a run that did not call it still fails). The tool exists only in automated runs: a chat turn never offers it and a job cannot be given it. Runs that do not call it work as before.
- **Member sandbox quotas in the console's runtime settings** (W2-2). `sandboxCodeDiskMiB` (disk quota of one member workspace, 10–1024 MiB, default 50; also the largest file one member command may write) and `sandboxCodeExecPerMin` (commands one member may start within any 60 seconds, 1–120, default 12) replace the fixed 50 MiB and six commands a minute. Owners are never throttled.

### Changed

- **Member command rate** (W2-2). The default is now 12 commands a minute per member (it was six); set `sandboxCodeExecPerMin` to 6 to keep the old value.
- **Lessons notice a changed environment** (W2-3): nightly care retires a general or tool lesson that says a capability is missing ("web search is not available", "the sandbox is off", "`kb_import` is not available") once the service reports it (a search backend that can answer, the sandbox switched on, the tool registered), as `env-changed`, with undo; the operator's own lessons are never touched, and a lesson put back by a person is not judged again.
- **A lesson that says the opposite of a live one** (W2-3): a correction or request supersedes the lesson of the same reach it contradicts ("always use X" against "never use X"), recorded in one ledger entry whose undo restores the old lesson and retires the new one; in `confirm` mode the pending entry names the lessons it contradicts (`conflictsWith`) and retires them when approved. Lessons learned from how the work went supersede only a lesson they are at least as confident as. The operator's lessons are never superseded.
- **Evidence in the learning ledger** (W2-3): `GET /api/learning/events` adds `origin`, `toolNames`, `errorClasses`, `conflictsWith`, `signalCount` and `confidence` to each entry's `evidence`, taken from the entry and its linked traces, tool records and turn outcome: names, statuses and counts only, never a member's words.
- **`web_fetch_clean` reads JSON pages losslessly** (W2-1). A JSON or `+json` page is indented before paging without being parsed back, so 64-bit ids, `-0`, `1e400` and repeated keys reach the model as the server sent them; text that is cut off or does not parse stays as received, and binary types stay refused.
- **Live channel state on the overview** (W2-1). The overview carries each channel's live state and no longer counts a reconnecting channel as running. A stored status keeps `since`, the start of a run of reports with the same state, so a driver that reports again on every retry no longer hides a channel that stays broken: a reconnecting channel becomes a health problem once it has been reconnecting past the grace period, and only when this process runs its driver. `sys_status`, the onboarding hints and `context_inspect` count the same way.

### Fixed

- **Shared model settings** (W2-1, R3 follow-ups): the console's model list and the knowledge-base index key use one rule for the provider in effect, and an optional media slot reports why it cannot serve (`unconfigured`, `provider_disabled`, `cooling`, `unsupported_kind`) as a code.
- **Tests** (W2-1): message ids of the test helper start at 100000, so they can no longer meet the fake channel's own ids (the CI flake at id 500).
- **No core dumps from sandbox commands** (W2-2). The Linux launcher sets the core file size to 0 (soft and hard) for every command, owners' and members', so a crashing runtime can no longer leave multi-GiB `core` files in `<DATA_DIR>/sandbox`.
- **A file sent into the sandbox cannot be led out of the workspace** (W2-2, W0-1 follow-up). Saving an upload to `.inbox/` and writing a workspace file now open each directory without following a link and create the file through that directory's descriptor (checked through `/proc/self/fd` on Linux), so a command that swaps `.inbox` or a parent directory for a link at the same moment makes the save fail instead of writing outside the workspace.
- **Review polish** (W2-3, follow-ups of W0-2, R1 and R2): lessons shown to a model stay under 12,000 characters in all (reviews, learning passes, turns); the vector sweep keeps its backoff across periodic ticks during a provider outage; a compaction summary cut off by the output limit at the smallest input is refused with a `compaction_truncated_at_floor` warning instead of being folded in; reading the source of one of the service's own modules (`gateway`, `model-catalog`, `executor` and the like) is no longer taken for reading a third-party library.
- **Official plugins** (`plugins/` `ab9ab08` → `d772740`). Update them from **Plugins → Installed**:
  - **`channel-weixin` `2.1.0`**: fixes live polling, which failed every `getupdates` call with "missing iLink success receipt" because Tencent's iLink omits zero-valued `ret` / `errcode` (proto3); a reply is now an error only when one of them is present and not zero, while unreadable, empty and malformed replies are still refused. It also reaches parity with the official iLink client `2.4.10`: 64-bit message ids kept exact, `scaned_but_redirect` and `baseurl` switching to validated regional hosts, `longpolling_timeout_ms` driving the next poll, the `iLink-App-Id` / `iLink-App-ClientVersion` headers, quoted messages (`ref_msg`) as `replyTo` (a malformed quote is dropped, never the message), direct CDN addresses, best-effort `notifystart` / `notifystop`, and `isRunning()` false while waiting for the QR code, reconnecting or expired. **Its network permission becomes `*.weixin.qq.com`**, so the update asks for approval again.
  - **`channel-discord` `2.2.2`, `channel-slack` `2.2.2` and `channel-feishu` `2.2.1`**: a streamed preview is adopted as the final message only when its draft id matches `OutboundOptions.draftId` (OP-49), whatever the final text looks like; with an older core the text-prefix guard stays, so their `minCoreVersion` is unchanged.

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14`, `@tgseek/sdk` and `create-tgseek-plugin` move to `2.6.0`, and the `plugins/` revision moves from `ab9ab08` to `d772740`. New runtime settings `sandboxCodeDiskMiB`, `sandboxCodeExecPerMin` and `mediaPlugins`, edited in the console; their defaults need no action (the member command rate rises from six to 12 a minute).
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.20
+TGSEEK_VERSION=v0.6.21
```

## [v0.6.20] - 2026-12-19

Twelve audited quality, learning, autonomous-safety, operations and console batches (W0-1 to W0-4, W1-1 to W1-4, R1 to R4), each with an independent review and regression tests.

### Added

- **Sandbox workbench in the console** (R4): **System & Security → Sandbox** (`#/system/sandbox`) has a summary bar (mode, kernel isolation and network, toolbox use, running jobs) and five views: **Settings & limits**, **Records & jobs** (kind, status and origin filters, search, a details drawer with the full command, output and changed files), **Workspace files** (breadcrumb, search, dotfiles hidden by default, sorting, 30 entries per page, preview drawer), **Toolbox** (usage bar, kind filter, search, automatically installed dependencies hidden by default) and **Snapshots**. An unsaved settings draft stays while the other views are open. **System & Security → General** keeps appearance, general settings and daily budgets.
- **More health hints** (W1-4, R3): the dashboard, onboarding and `sys_status` also report `model_cooling` (a primary slot's model cooling down for more than 30 minutes), `stale_override`, `slot_kind_mismatch`, `plugin_hooks_degraded`, `vault_consumers_issue` and failed jobs that were paused (`jobs_attention.pausedFailed`). A channel instance has the new state `reconnecting`, and an enabled instance that is reconnecting or failed without reported problems gets a redacted `channel_problem` hint.
- **Prompt and tool truth** (W1-2): the prompt names the platform and its formatting (plain-text guidance where the platform has no rich text) and the chat's model override; the runtime snapshot carries the search status, enabled plugins, active goals by owner, whether the sandbox is busy and the conversation's knowledge-base paths. A feature that is switched off or not configured is reported apart from a permission refusal, and tool errors carry structured metadata.
- **`plugin_scope` for another conversation** (W1-2): an owner in their own direct chat may inspect and switch plugins for a group on the same channel instance (by scope key, `@username`, title or chat id); a moderator still manages only their own conversation.
- **Clearer console** (W0-4): the knowledge base says why no embedding model serves the index; model slots show a cooling badge and the backup serving now; the vault tells a refused grant from a missing consumer; learning entries carry worded reasons and caller names.

### Changed

- **Model Playground page removed from the console** (R4): the sidebar entry, the System tab and the command-palette entry are gone, and the old `#/system/playground` address opens **General**. `POST /api/playground/run` stays as a backend route for scripts, the prompt evaluation and the end-to-end tests.
- **Least-privilege agent jobs** (W1-1): an agent job created without an explicit `tools` list leaves out the high-privilege `OPT_IN_JOB_TOOLS` (`mod_*`, `tg_manage_*`, `tg_ban_*`, `tg_set_chat_permissions`, `sandbox_exec`, `sandbox_job_start`, `skill_create`, `skill_update`, `kb_share`, `memory_delete`, `goal_manage`, `schedule_followup`, `spawn_background_task`) and reports them as omitted; a creator who holds them names them in `tools` or `requires`. Existing jobs keep their frozen tools.
- **Event wakeups of goals** (W1-1): an event wakeup withholds `system`, `acl`, `code`, `mod`, `task` and limited `mod` tools; it keeps only `goal_manage` scoped to the current goal (`get`, `update_state`, `complete`) when the creator holds `task` or `system`. `goal_manage` itself needs `task` or `system`.
- **`[FAIL]` protocol** (W1-1): agent jobs, goals and background tasks mark a failed run with `[FAIL]` (or `[失败]`) on the first line, or the second after a short header; quoted, bulleted, fenced and mid-body mentions do not count. A skipped run keeps the job's failure count and last error.
- **Sandbox file tools while a command runs** (W0-1): `sandbox_read_file`, `sandbox_list_files` and `sandbox_send_file` may run beside a foreground command in an owner workspace on Linux; every descriptor they open is verified afterwards through `/proc/self/fd`. Member workspaces and other hosts keep the exclusive lock.
- **What a command changed** (R1): `.local`, `.pw`, `.tmp`, `.config`, `.npm`, `.bun`, `.cargo` and `.rustup` join the folders left out of the comparison, so browser and toolchain caches no longer push a workspace past the entry limit.
- **Lessons** (W0-2): a lesson reaches a turn only when it matches by words, meaning or a named tool (operator-written lessons keep a bounded place); a correction, `/retry` or rephrase penalizes only the lessons it overlaps; a lesson is retired after at least three corrections and more than twice as many corrections as praise; an additive tool-schema change keeps proven tool lessons; the tool lesson cap is 20.
- **Console layout** (R4): a split view fills the window above the log dock, sessions list 15 per page, all 17 sidebar links fit at 824 px, lessons of every scope are in one searchable list with 30 per page.

### Fixed

- **Sandbox** (W0-1): shell failures (non-zero exit, signals) reach the model instead of looking successful; the proxy environment is kept clean; under confirmed Landlock the protected-path command check no longer blocks harmless mentions. `sandbox_exec` documents POSIX `/bin/sh`, `.inbox/` and `$TGSEEK_SKILLS_DIR`.
- **Gateway, moderation and SSRF** (W0-3): multimodal slots refuse a model of the wrong kind with a localized error; moderation fails closed with distinct messages when the admin list cannot be read; a dotless host name (`intranet`, `router`) is refused as internal before any lookup, also behind a `socks5h` proxy, and `.localdomain`, `.corp`, `.intranet` and `metadata.google.internal` are blocked; the JSON fallback reads only top-level balanced objects; unsaved `/model` overrides are honoured.
- **Learning and memory** (W0-2, W1-3, R2): members cannot poison tool lessons, a provider failure backs off the vector queue without wiping it, reflection sees up to 200 lessons; episodes skip trivial chit-chat and deduplicate recurring job output; persona rules are deduplicated more precisely; automatic extraction keeps runtime switches, one-off errands and past events out of memory, gives short-lived events a two-day expiry and routes group rules through the ledger; text naming internal files, the key file or the database is refused; a retired lesson cannot return for seven days; autonomous skill drafting follows the autonomous-learning switch and its pending cap and fails closed without a transcript; repeated tool errors are deduplicated by summary in traces.
- **Memory maintenance** (R1): the nightly consolidation works in batches of 25 with structured output, halves a batch that is cut off and reports why a chat was not tidied; compaction recovers an oversized segment by halving its input.
- **Vault and access** (W0-4, W1-4): `POST /api/secrets/<name>/prune` takes an optional `refused` list (at most 100 names) and removes a named consumer only when approved local state confirms it never gets that kind of secret, never from the marketplace cache; `POST /api/secrets` refuses a newly added refused consumer. An ACL grant refuses an obvious user id of another platform.
- **Plugins and channels** (W1-4, R3): plugin model calls count CJK tokens and sanitize their error class; memory-bridge refusals are worded apart; history readers carry `replyToUserId`; the plugin runtime view lists subscribed events and channel-driver tools; a channel's last inbound time survives a restart; ghost cooldowns are filtered and only live memories are counted on the dashboard; knowledge-base coverage falls back to the index model while the embedding slot cools.
- **Guards** (W1-2): the claimed-action guard knows a persona's own name and more Chinese verbs, skips third-party reports and scans both ends of long replies; the denial correction still fires after an unrelated write; a job that hits the iteration limit is told to answer `[FAIL]`; limited moderators are checked with `accessFor()` on buttons and plugin commands.

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14`, `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.5.1`, and the `plugins/` revision stays `ab9ab08`. No new runtime setting.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.19
+TGSEEK_VERSION=v0.6.20
```

## [v0.6.19] - 2026-12-19

### Fixed

- **Formatting, connectors, advisories and the key file** (FP-03 to FP-04, FP-09 to FP-14, FP-22 to FP-25):
  - The first-boot key file is published atomically and never overwrites one that already exists: it is linked into place (`linkSync`), with an `O_CREAT | O_EXCL` fallback on file systems without hard links, a bounded retry for a concurrent reader and an `fsync` of the directory on POSIX.
  - Advisory lookups check the whole deduplicated CVE list against CISA KEV, so `inKev` stays accurate when NVD caps or fails; CVEs found through GHSA are merged into the NVD and KEV checks, and the shared KEV download no longer follows one caller's cancellation.
  - `http-ro` applies its request timeout and the caller's `AbortSignal` to every DNS and SSRF lookup hop; `github.ts` decodes truncated Base64 UTF-8 without trailing replacement characters.
  - HTML chunking stays strictly within `maxLen` with balanced tags and intact entities and surrogate pairs, and degrades an oversized tag pair cleanly. `completeMarkdown` scans code spans and fences before checking for a partial tag. Short tables keep the address of a link. A late `"stopped"` never overrides a local `abort()` in `DraftStreamer`. `ActionTokenStore` validates and stores a token before caching it and enforces `maxTokens`, preferring tokens it can recover from the database. `spokenText` removes raw `<pre>` blocks.
- **Playbooks, the SDK build tool and the scaffold templates** (FP-01 to FP-02, FP-05 to FP-08, FP-15 to FP-21, FP-26 to FP-28):
  - `PlaybookRunner` falls back to the summary when the Markdown report is blank and needs a real delivery id before it commits (a dry-run preview is unchanged). Array and scalar JSON states round-trip faithfully. Cancellation is checked before every stage and delivery. A new state is checked for JSON serializability and round-trip stability before the report is sent: optional keys that are `undefined` in a plain object are allowed, lossy or non-JSON values are refused. Raw parameters are parsed once (no double Zod `.transform()`) and unknown keys are stripped. The **Run again** button reports `runNow() === false`.
  - **Behaviour change**: resetting the state of a playbook job while it runs answers `409 RUN_BUSY`, and a run that was reset meanwhile no longer brings its old state back.
  - `tgseek-plugin dev` refuses an `--outdir` inside the watched `src` directory (use another directory or `--once`). An upload's receipt must carry `plugin.id` and `sha256`, and the 262,144-byte manifest cap is checked before an existing bundle is replaced.
  - `create-tgseek-plugin` refuses a reserved host id (`isValidPluginId`) before writing a file. Templates: `kb-importer` names each document by its readable path plus a hash of its full address, so addresses that sanitize to the same name no longer collide, and a duplicate path marks the run incomplete; `tool` evicts by UTF-8 bytes within the host's limits; `observer-llm` recounts from a snapshot and serializes per chat; `channel-driver` answers `400` for a missing or invalid `sender.id`; `command-event` escapes the greeting with a replacer function.
- **Scheduler, goals and repositories** (SD-01 to SD-04, SD-07 to SD-17, SD-25, SD-30):
  - Marking, running and closing a one-time job happens in one SQLite transaction, so a crash never replays it; the mark is scoped to the run that set it (`runStartedFor`), so a replacement schedule saved meanwhile is kept, and a cron job changed to a one-time job during its run is reconciled. A curfew `lockChat` that lands after the job was paused is undone at once. A repair keeps the cap of eight required tools and fingerprints the instruction it applied, so undo works. `web_push` checks the live scope before it records an item as seen, moving a playbook job resets its `task_states` in the same transaction, and a local timestamp must have seconds `:00` to `:59`.
  - A goal's `eventTrigger` edit no longer moves its timed wake, a pending one-shot retry survives a pause and resume, daylight-saving folds and gaps are scanned accurately, webhook goals are paged and filtered past the first 500 rows, and a goal update is written together with its `goal_runs` row.
  - Repositories: a delayed message that arrives after a deleted summary anchor is clamped (SD-16), lexical knowledge-base search is no longer capped at 200 bindings (SD-17), and the learning ledger pages by resolution with a `(resolved_at, id)` cursor (SD-25).
- **Sandbox, launcher and toolbox** (SD-05 to SD-06, SD-18 to SD-24, SD-26 to SD-29, SD-31 to SD-32):
  - `exec-linux.c` keeps a permanent write error of the output relay (`ENOSPC`, `EIO`) without dropping supervision or the launcher's setup diagnostics, and allows mode and timestamp changes on a live file literally named `"* (deleted)"` after verifying its inode from the root, while still refusing a descriptor that is really unlinked.
  - `tgseek-pkg` and `ToolboxManager` lock the toolbox across processes (stale PIDs are cleaned up outside Linux too), replay the staged rollback journal only inside the Landlock-confined sandbox, never from the service, filter virtual-provider versions, promote an already installed automatic dependency even when the archive has a newer version, and unlink an npm `bin/*` entry only after checking its target.
  - A snapshot restore recovers after a crash; a job generation guard keeps a foreground command's changes from being attributed to a job; skill scripts live in refcounted, immutable directories per revision; group job listings are filtered in SQL past 100 jobs install-wide; a duplicate `.inbox/` upload is detected before the quota check; upload file names are limited to 255 UTF-8 bytes; AVIF files are recognized; MIME lookups are safe against prototype keys.
- **Packages**: `@tgseek/sdk` and `create-tgseek-plugin` move to `2.5.1` (the build tool and template fixes above; no change to the SDK contract). Plugins built with `2.5.0` keep working unchanged.

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14` and the `plugins/` revision stays `ab9ab08`. No new runtime setting.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.18
+TGSEEK_VERSION=v0.6.19
```

## [v0.6.18] - 2026-12-19

### Fixed

- **Core concurrency and channel lifecycle** (CV-01 to CV-07, OP-41):
  - `tgseek-pkg` downloads through an error-aware pipeline: a failure to open, write, drain or finish the file returns a `PkgError` at once, the partial file is removed after it is closed, and no error is left uncaught (CV-01).
  - A channel instance's start callbacks are invalidated when it is stopped or replaced, so a late callback never fires after `stop()` or touches `lastInboundAt` (CV-02). A status a driver reported while starting (such as `awaiting_qr` with its QR code) is kept instead of being overwritten with `registered` (CV-04). An adapter refused by validation or registration after it was built is stopped exactly once and its routes are rolled back (CV-05).
  - A goal reads its live row again after the asynchronous capability check, so a goal cancelled or deleted meanwhile never comes back as `paused`; editing its text or active hours during a timed run still advances `nextWakeAt`, because only `status`, `nextWakeAt`, `cadenceMin` and `eventTrigger` count as a scheduling change (CV-03).
  - The semantic backfill tracks the ids it is embedding, so an entry is never embedded or saved twice while a change during the run still triggers another pass (CV-06), and its 5,000-entry queue cap holds for every insertion inside the page loop (CV-07).
  - `composeChannelAdapter` forwards a driver's optional `setCommands`, so Telegram's command menu is published and cleared again (OP-41).
  - Five unused internal declarations are removed (`HEALTH_HINT_CODES`, `SECRET_CONSUMER_KINDS`, `PlaybookRegistry.unregister`, `ConsolidationRunsRepo.list` and `pruneOlderThan`).
- **Tools, records and memory**:
  - `sys_inspect_chats` bounds list titles and entries, and a detail's configuration and messages, by structure, so its answer is always valid JSON under 32,000 characters; an oversized `config` is compacted before messages, memories and access rules are trimmed.
  - A tool record cut to its size limit stays a valid `ToolAudit`: truncation is staged on UTF-8 bytes and keeps `calls` even with more than 400 MCP tools, a legacy truncated row is repaired when read, and a corrupt `audit_json` reads as `null` instead of failing the page; the console's tool-record view tolerates missing fields.
  - An automatic extraction whose `UPDATE` or `SUPERSEDE` target changed or disappeared saves the fact as a new memory instead of dropping it (MK-03 follow-up).
  - A sync source that is being removed answers `409` with its own code `KB_SOURCE_REMOVING` (MK-08 follow-up).
  - The English workspace-snapshot cap message is shorter.
- **Daily use**:
  - `/retry` within five minutes counts as a sign that the earlier answer missed, without the rephrase test, and a skill named by the original `/skill` request is checked again when the turn starts: one switched off while the request waited is dropped with a notice.
  - A member's sandbox command that leaves the workspace over its disk quota is recorded in `sandbox_runs` with `limit/disk` and its real exit code.
  - A one-time job that was paused during a run cut off by a restart is closed as interrupted at startup: switching it on again answers `closed_missed`, and only its creator's **Run again** repeats it.
  - The notice of an interrupted one-time job that was moved to another conversation, given to someone else or deleted carries no **Run again** button and explains why.
- **Tests**: behavioural and integration tests bring the targeted core modules to 95–100 % coverage (among them `harden`, `keyfile`, `wiring`, the tool audit and `tool-audits` at 100 %, `system` 99.82 %, `socks` 99.66 %, `job-runner` 99.45 %, `routes` 98.44 %, `inbound` 97.73 %, `runner` 97.56 %, `agent-routes` 95.95 %, `index` 95.24 %), and two flaky waits in `web-admin-du80` and `plugin-hardening` are made deterministic.
- **Official plugins** (`plugins/` `f63f1e9` → `ab9ab08`; 58 defects across all 14 plugins, OP-01 to OP-59, 518 plugin tests). Update them from **Plugins → Installed**:
  - `kb-sync` `1.0.2`: a sitemap, GitHub tree or Notion listing that cannot be read completely fails the run instead of pruning local documents; paths keyed by query hash stay stable and rotate per run; Notion `429` honours `Retry-After` within a deadline margin.
  - `webhook-ingress` `1.0.4`: retries are tracked per action with a pending lease of two minutes, history is bounded in UTF-8 bytes, the HMAC is verified over the raw bytes (a BOM included), several entries are deduplicated and an edit clears the receipt.
  - `http-json-watch` `2.0.2` hashes values by type; `github-watch` `2.1.2` normalizes case and confirms only on evidence.
  - `feed-watch` `1.0.3`, `release-watch` `2.0.2` and `rss-watch` `2.0.2`: releases are paginated across pages with a boundary cache keyed by the baseline anchor (kept only on skipped runs), full GUIDs are hashed with a deduplicated upgrade from older states, and comparisons look at the latest 500 entries. **Upgrade note**: RSS and Atom documents are now validated strictly as XML (a `DOCTYPE` and Unicode combining marks are accepted); a feed that is not well-formed fails its run instead of being read partly.
  - Channel drivers `channel-discord` `2.2.1`, `channel-feishu` `2.2.0`, `channel-onebot` `2.1.1`, `channel-slack` `2.2.1`, `channel-telegram` `2.8.1`, `channel-wecom` `2.1.0`, `channel-weixin` `2.0.2`: responses are read with streaming byte limits, start-up is abort-safe, reconnects back off per stable session, and a direct-chat preview is adopted the same way across links, tables and truncation.
  - Discord uses native timed mutes, orders roles correctly when unmuting, flags voice per message and recovers its gateway. Feishu falls back on an explicit rejection, returns `ChannelToolResult`, watches for missed pongs and handles `429` and token refresh. Slack keys messages by `(channel, ts)`, matches exact `<@ID>` mentions and honours mute expiry. Telegram falls back from a photo explicitly, keeps a contiguous update offset with poison-pill recovery, returns `ChannelToolResult` from native tools and scopes `draftUnsupported`. WeCom cleans up its socket, pins drafts, returns `ChannelToolResult`, validates `errcode 0` in app mode and can send documents. Weixin bounds and expires its reply contexts (migrating 2.0.1 state), checks response envelopes strictly and can send documents.
  - **Upgrade notes**: `channel-onebot` scopes its reverse WebSocket to one connection generation, keeps a bounded persistent route cache and **refuses a destination that is neither a joined group nor a friend** instead of sending it as a private message; it treats a non-zero `group_all_shut` (NapCat `-1`) as muted and checks HTTP status codes. `channel-feishu` `2.2.0` and `channel-wecom` `2.1.0` need core `v0.6.13` or newer.

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14`, `@tgseek/sdk` and `create-tgseek-plugin` stay at `2.5.0`, and the `plugins/` revision moves from `f63f1e9` to `ab9ab08`. No new runtime setting.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.17
+TGSEEK_VERSION=v0.6.18
```

## [v0.6.17] - 2026-12-19

### Fixed

- **Memory and knowledge base** (MK-01 to MK-12):
  - The nightly `MEMORY.md` refresh reads the file again instead of trusting a cached copy, so an edit made meanwhile is kept (MK-01). A global rule or a rule proposal is checked against the live row before it is saved and waits when the rule was edited during the model call (MK-02); an automatic extraction can no longer replace a memory that changed after it was read (MK-03).
  - Two identical facts saved by a plugin at the same time take one slot (MK-04). Retention and eviction count a memory's latest edit, not only its creation or last use (MK-05), and expired vectors no longer take ranks from live results in search by meaning (MK-06).
  - Knowledge-base files whose names normalize to the same path no longer take over an existing document or leave stale hashes behind (MK-07); removing a sync source waits for a run in progress and refuses a new one until it is gone (MK-08).
  - An import is embedded and announced once, with the caller and its provenance (MK-09); a single very long code line is split into bounded fenced passages (MK-10); a JSON table with a missing field never picks up an inherited method name (MK-11); citations numbered `[K100]` and above count toward the six-source limit (MK-12).
- **Features and web** (MK-13 to MK-18):
  - The join-verification sweep claims an expired prompt atomically, so a kick that is still running cannot expire the replacement prompt (MK-13). Quiz options that only differ after truncation are kept distinct on the buttons themselves (MK-14).
  - Channel digests count posts without a sender when the bot's own identity is not known (MK-15).
  - JSON is always decoded as UTF-8 as RFC 8259 requires, while HTML without a `Content-Type` charset still honors its own `<meta charset>` (MK-16). A clipped article reports `truncated` correctly, the ellipsis included in its budget (MK-17). A plugin search cancelled before it starts is never dispatched and spends nothing of the chat's allowance (MK-18).
- **Model gateway and tasks**:
  - An Anthropic request that carries no tools turns earlier tool calls and results into plain text instead of failing when a dynamic catalogue changed between turns.
  - An embedding provider is remembered as not supporting batches only when every single-item fallback succeeded.
  - Updating a stored task with a new payload and a pending delivery keeps both.
  - The claimed-action guard no longer reads "the microphone is now muted" (or a speaker, device or volume) as a muted member.
  - An unknown workspace-snapshot error code is caught at compile time in the console API.
- **Web Admin Console** (35 visual audit findings):
  - **Dashboard**: hint badges keep their natural width, **Dismiss** and the action share aligned columns, and a card whose hints are all dismissed is a plain header.
  - **Models**: the catalog date and its buttons sit in the section header; resting keys and cooling backups wrap as whole units, and cooldown counts are localized.
  - **Web search**: the reason reads as sentences, the model provider's own search is one row per provider with a segmented switch, and **Retry** sits in the notice.
  - **Toolbox** and **Workspace snapshots**: matching **Refresh** and **Rescan** header buttons, a two-part usage line with a GiB tier, stacked rows on a phone and shorter hints.
  - **Group rules**: both warnings share one card body and the failure notice links to the rule log.
  - **Conversation** and **Goal** drawers: clearer reasoning-effort copy, an amber counter from 90% of the notes limit and a visible border on an invalid field.
  - **Automation**: every job row has two tiers of actions, the schedule stays on one line and the destination is clamped to two lines.
  - **Sign-in and setup**: the card keeps its margins on a phone and the reset command never breaks.
  - Sizes and relative times keep the number and its unit together.

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14`, `@tgseek/sdk` stays at `2.5.0` and the `plugins/` revision stays `f63f1e9`. No new runtime setting.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.16
+TGSEEK_VERSION=v0.6.17
```

## [v0.6.16] - 2026-12-19

### Added

- **Workspace snapshots in the console** (DU-50): **System & Security → General → Assistant sandbox** has a **Workspace snapshots** panel beside **Toolbox** that lists the owner workspace snapshots with their size, file count and note, and the space they share with the toolbox cap. It creates a snapshot, asks before overwriting one of the same name (also when another client created it meanwhile), asks before a restore, and deletes with a held button. Behind it, `GET`/`POST /api/sandbox/snapshots`, `POST /api/sandbox/snapshots/<name>/restore` and `DELETE /api/sandbox/snapshots/<name>` (admin session, CSRF and the setup gate) answer with localized errors and `SNAPSHOT_*` codes (`400`, `404`, `409`; `503` without a sandbox).

### Fixed

- **MCP transports** (LM-04, LM-19 to LM-24, LM-27):
  - A legacy SSE session whose event stream ends during discovery is marked dead and reconnected once instead of hanging (LM-04).
  - When a stdio server's output ends unexpectedly, pending requests fail at once and a still-running child is stopped (LM-19).
  - A request the server sends over HTTP or legacy SSE is never taken for the response to one of ours with the same id (LM-20).
  - SSE events are framed independently of how they arrive in chunks, and an event ended by a bare `\r` is delivered at once (LM-21, LM-23).
  - Message, line and stderr limits count UTF-8 bytes and never cut a character in half (LM-22).
  - A synced knowledge-base resource is skipped as unchanged only when its title and metadata match too (LM-24); the 5 MiB limit on a binary resource is computed exactly from its base64 padding (LM-27).
- **Model gateway and fallback** (LM-01, LM-05 to LM-12, LM-17, LM-18, LM-26):
  - A fresh listing drops models that were explicitly disqualified from automatic fallback, while a transient failure or a budget stop keeps the last completed discovery (LM-01).
  - Changing automatic fallback while a discovery runs applies the latest choice with one trailing discovery (LM-05, LM-06).
  - A provider's explicit `Retry-After` keeps the model out until it expires, also while backups exist and across a restart (LM-07); a model marked without tool support can still be probed for it (LM-08).
  - A malformed provider reply raises a typed error and falls back, while a Gemini gateway that answers with a JSON array instead of a stream still works (LM-09); an image that overflows the context is recognized before the error body is scrubbed (LM-10).
  - Gemini thought signatures stay with the target that issued them when a call moves to another model (LM-11); the check whether a turn's models see images follows the slot's stand-ins and backups (LM-12).
  - Media calls (`stt`, `tts`, `image`, `embedding`) record the failure class of an HTTP error, and a caller's cancellation and their own timeout separately (LM-17); the local day used by budgets is correct on days whose midnight is repeated or skipped by a DST change (LM-18).
  - A refusal of one JSON schema no longer marks the model as refusing every schema (LM-26).
- **Streaming and the agent loop** (LM-02, LM-03, LM-13 to LM-16, LM-22, LM-23, LM-25, LM-28 to LM-31):
  - Anthropic `max_tokens`, Gemini `MAX_TOKENS` and OpenAI Responses `max_output_tokens` all read as a length stop for PDF conversion, structured output, the agent loop and consolidation (LM-02).
  - A cancellation or hard deadline is checked before every tool batch, the first included, and every call skipped by the soft deadline is answered before the wrap-up (LM-03).
  - Anthropic `message_stop` and Responses `response.completed` end the stream at once (LM-13); OpenAI tool-call fragments without an index are matched safely, and corrupt tool arguments in a stream are rejected (LM-14, LM-15); usage is kept when a stream is interrupted (LM-16).
  - Streams count line limits in UTF-8 bytes and handle a bare `\r` at once (LM-22, LM-23).
  - The claimed-action guard recognizes contractions written with a typographic apostrophe (“I’ve banned”) and no longer takes a muted microphone or other device for a muted member (LM-25).
  - The playground's final round keeps the tool definitions with `toolChoice: "none"` so a text answer is reserved (LM-28); every end of the loop (normal, iteration limit, deadline) goes through one path that sets the length flag and applies the member-action guard (LM-29); Anthropic prompt tokens (fresh, cache read and cache write) are counted once in the loop and the playground (LM-30); withdrawing the last tool during a turn clears both the tools and the tool choice (LM-31).

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14`, `@tgseek/sdk` stays at `2.5.0` and the `plugins/` revision stays `f63f1e9`. No new runtime setting.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.15
+TGSEEK_VERSION=v0.6.16
```

## [v0.6.15] - 2026-12-19

### Fixed

- **Turns, replies and recovery** (AL-01 to AL-07):
  - An answer delivered just before `/new` no longer reaches the prompts after the cut (AL-01).
  - A context-overflow retry keeps the messages accepted with `whileBusy: "steer"` exactly once, without dropping or repeating them (AL-02).
  - A direct-chat draft no longer loses text that arrived while an earlier frame was still being sent (AL-03).
  - A group placeholder that cannot be deleted gets a localized notice when the answer is empty or discarded by a budget stop, instead of staying on "Thinking" (AL-04).
  - When a reply is only partly delivered, the failed turn keeps the ids of every message that arrived, including the edited placeholder, so reactions still count (AL-05).
  - A finished background task saves its result before sending it. If the service stops in between, the result is posted after the restart without running the task again, and no **Run again** button is offered for finished work. The message may arrive twice (AL-06).
  - A **Run again** press saves an attempt marker before it starts anything; on start, a press that provably launched nothing is released, so the button works again (AL-07).
- **Learning safety** (AL-08 to AL-27):
  - Retries and feedback in a direct chat stay with their own topic and never cross a `/new` cut (AL-08).
  - With learning switched off for a conversation, no skill is drafted, no episode is used as evidence of a similar task, and reactions and corrections no longer change lessons or skills (AL-09).
  - A written correction replaces a reaction that says the same thing instead of counting twice (AL-10); a late reaction only scores the skill revision the answer actually read (AL-11).
  - A member's learning pass sees only what that member wrote, never tool arguments or results (AL-12). Every learned skill body (drafts, revisions, reflection and autonomous proposals) is screened as a whole for text copied from tool results (AL-13).
  - Autonomous authorship is checked again after the search by meaning (AL-14); reflection no longer drops the seventh and later groups across passes (AL-15); the daily learning budget is checked before every learning model call, JSON repair retries included (AL-16).
  - Approving or undoing a lesson that changed since fails with a clear message instead of overwriting a newer edit; feedback since then is kept, and older ledger entries can still be undone (AL-17). Filling the lesson cap never retires a lesson the operator wrote (AL-18). The `LESSONS.md` mirror records its hash only after the write succeeds (AL-19).
  - Tool lessons carry the tool's schema version and are refused when it changed (AL-20); duplicate checks look at every pending proposal, not only the first 200 (AL-21); expiring pending entries processes every page and leaves no skill draft behind (AL-22).
  - A `create` skill draft needs a free id, and an `update` draft is refused with a localized message when the skill changed or was deleted after drafting (AL-23). Pending update drafts from before this release are refused the same way; draft them again. Undoing a skill change is bound to the version it changed (AL-24).
  - Two concurrent skill drafts respect the daily cap of two and the similarity check (AL-25); a script counts as run only when the command ran it unconditionally (AL-26); the weekly summary counts entries by when they were applied or undone (AL-27).

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14`, `@tgseek/sdk` stays at `2.5.0` and the `plugins/` revision stays `f63f1e9`. No new runtime setting.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.14
+TGSEEK_VERSION=v0.6.15
```

## [v0.6.14] - 2026-12-19

### Added

- **Refresh the model catalogue on demand** (DU-34). **Models → Refresh catalog** downloads current prices and capabilities from `models.dev` through the guarded web fetcher (public-address check, 16 MiB cap, the `webAndPlugins` egress policy) and keeps them over the bundled catalogue across restarts. **Reset** returns to the bundled catalogue. What you saved for a model still comes first.
- **Embedding batches** (DU-37). OpenAI-compatible and Gemini embedding models receive up to 16 texts and 24,000 characters per request, grouped by the conversation and person they are charged to. A provider that refuses batches gets single texts, and tgseek remembers that until the next restart. Because the budget is checked per request, one request can pass a daily budget by at most one batch.
- **Owner workspace snapshots** (DU-50). The owner-only `sandbox_snapshot` tool lists, creates, restores and deletes up to 10 named copies of the owner workspace in `<DATA_DIR>/sandbox/snapshots/`. Snapshots count against the toolbox cap, and no shell command can read or change them.
- **A guide page for voice, images and search by meaning** (`docs/guide/multimodal.md`, both languages): the `stt`, `tts`, `image` and `embedding` slots, voice replies, `media_generate_image` and `media_generate_speech`, speech prices per million characters and embedding batches. All six missing operator guide pages are now written.

### Changed

- `@tgseek/sdk` and `create-tgseek-plugin` move to `2.5.0`, with all six templates updated. The SDK exports `PluginHttpError` (a `PluginToolError`), `BUTTONS_PER_ROW` (8) and `STORAGE_KEY_CHARS` (200); a plugin that imports them needs core `0.6.14`. The `plugins/` revision is `f63f1e9` (tests only; no plugin changes version).
- **Plugins stop in two phases.** When a plugin or channel instance stops, HTTP, model calls, sending, conversation reads and new registrations are refused at once and HTTP in flight is aborted with `PluginHttpError`. `onDispose()` callbacks and a channel adapter's `stop()` then run concurrently, with the plugin-wide storage, the instance's storage and the log still available for a final flush. Once they settle every handle closes for good. `@tgseek/sdk/testing` behaves the same way.
- **Stored settings keep what you entered.** The settings of a plugin and of a channel instance are checked against the schema but saved and returned without the schema's defaults, so a default that changes in a later version reaches existing installations.
- **The 24-hour dashboard view** shows every hour of the window, including partial and empty hours.

### Fixed

- **Retained plugin handles can no longer act after a stop.** Storage, HTTP, registrations and channel services stay bound to the mount that created them, across disable, reload, a failed setup and a channel restart (DU-80).
- **Plugin engine** (DU-80): starting plugins no longer races console edits, a settings edit during startup no longer switches off a plugin waiting to start, event queues of a stopped plugin are retired, and a channel adapter that arrives late is discarded. When an upgrade cannot be saved and the previous version cannot be confirmed as restored, the new bundle is kept and the console reports `409 PLUGIN_ROLLBACK_FAILED` instead of a clean rollback.
- **Console backend** (DU-80, WA-01 to WA-20): a model-list refresh no longer recreates deleted providers or overwrites concurrent edits; deleting a provider lists every slot and backup that uses it; text limits count UTF-8 bytes and full CJK summaries and persona layers fit; owner ids with special characters can be removed; removing a goal's heartbeat clears its pending wakeup; session, job-review and goal lists page correctly past old items; daily keys handle DST; knowledge-base syncs and job reviews no longer time out early; slow log readers cannot pile up memory; rejected settings writes leave the privacy set unchanged; moderation-log queries refuse invalid limits and cursors.
- **Claude adaptive thinking**: a request with a reasoning effort no longer sends a temperature, which Anthropic refuses together with thinking.
- **Console**: disabling or deleting a provider also names the slots that use it as a backup, goal notes count UTF-8 bytes, job reviews page through long lists and the setup page keeps the username you entered.

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14`. No new runtime setting; the refreshed catalogue is stored in the database (`model_catalog_overlay`) and can be removed with **Reset**.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.13
+TGSEEK_VERSION=v0.6.14
```

## [v0.6.13] - 2026-12-19

### Added

- `sandbox_read_file` resumes growing files with `since_last` and restarts with `cursor_reset`. Cursors are isolated by caller and conversation. Reads hold back potentially unfinished secrets at the end of a file.
- Models shows seven-day prompt cache rates and cooldown reasons. Health hints flag low cache rates and repeated group rule failures. The service remembers dismissals and the console can restore them.
- Group rules show the bot's moderation capabilities, membership status and recent failures. Conversation settings now expose the reasoning effort used by `/think`.

### Changed

- `@tgseek/sdk` and `create-tgseek-plugin` move to `2.4.0` with all six templates updated. The `plugins/` revision is `f624e4d`. Upgrade the core to `0.6.13` before installing the updated Discord, OneBot, Slack or Telegram drivers.
- Search diagnostics explain why `auto` switched to a provider's native search.

### Fixed

- Native channel tools report sends through `ChannelToolResult`. Scheduled jobs skip duplicate text replies and stop further tool calls when delivery to the destination is uncertain.
- The link lock checks hidden targets in `InboundMessage.links`. OneBot reports ordinary anonymous members as `anonymous_member` so rules can remove offending messages without acting on a user account.
- The toolbox discovers private library directories of unpacked Debian packages so subsequent commands can load those shared libraries.

### Configuration Changes

- `compose.yaml` has no changes. Schema stays at `v14`. The console adds the runtime setting `nativeSearchProviders` for per-provider `auto`, `on` or `off`. The default `{}` keeps automatic selection.
- `.env.example` pins the new image. For pinned deployments update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.12
+TGSEEK_VERSION=v0.6.13
```

## [v0.6.12] - 2026-12-19

### Changed

- **A flatter Web Admin Console.** All seven sections share the 12-step light and dark palettes of Radix UI Colors v3.0.0, three type sizes (12, 14 and 20 px), fixed control heights and concentric corners. Real `0.5px` borders replace shadow rings. With reduced motion enabled, panels open without sliding and the hold-to-confirm and undo timers stay visible.
- **Shorter English and Simplified Chinese labels.** Spacing and localized punctuation replace middle-dot separators. Tests check the design rules across the console and all 3,536 keys in each language for missing or unused translations.
- **Job history shows the verdict first.** When a run records an outcome and supporting facts, you can read them without expanding the tool record.
- **Client state is easier to test.** Seventeen TypeScript modules handle state transitions without Svelte runes. Six new test files cover workflows and shared utilities.

### Fixed

- **Unsaved edits survive cancelled navigation.** Browser Back and Forward and in-app navigation now check for unsaved changes. Reopening a view starts it with the current selection.
- **Late responses no longer overwrite newer data.** Polls and refreshes ignore stale results, and a change invalidates reads already in flight so the next GET sees the update.
- **A new session starts cleanly.** Signing out or receiving a 401 clears pending dialogs, cached responses and undo actions. Responses from the previous session cannot update the new one.
- **Undo reflects what can still be cancelled.** Flushing pending deletions retires the undo action as each deletion starts and prevents a second submission.
- **The log terminal follows service restarts.** It reconciles recent and streamed lines when sequence numbers restart.

### Configuration Changes

- `compose.yaml` has no changes. Schema `v14`, both npm packages at `2.3.1` and the `plugins/` revision `c8ae2bc` are unchanged.
- `.env.example` pins the new image. If you pin a tag, update `TGSEEK_VERSION` in `.env` before pulling the image and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.11
+TGSEEK_VERSION=v0.6.12
```

## [v0.6.11] - 2026-12-19

### Added

- **Official plugins in Simplified Chinese.** All 14 official plugins now carry a Chinese name and description, and the console and the marketplace show them when the console is set to Chinese. Every official plugin has a new version, and each one now needs tgseek `0.6.9` or newer; upgrade them under **Plugins** as usual.
- **Switching a job on says what happened.** Turning a scheduled job on (the `job_manage` tool or the console's toggle) now tells whether it ran at once, was closed because its one-time run was missed, was scheduled, or nothing changed.

### Changed

- **Editing a scheduled job saves in one step.** The console's edit drawer sends one request; every field is checked before anything is written, so a refused field leaves the whole job as it was.
- **Run now waits for a running job.** Starting a job that is already running is refused (`409 RUN_BUSY` in the console, an error for the tool) instead of starting a second run.
- **A failure notice in a group never quotes the provider.** It is worded from why the run ended, never from a model provider's own error text.
- **A clearer refusal for jobs of former owners.** A job made by someone who is no longer an owner, but still posting somewhere else, now says how to make it editable again: point its destination back where it runs.
- **`/new` in a direct chat with topics starts over in that topic only.** Other topics keep their context, and each topic replays only the tool work done in it. A `/new` sent before this release still covers the whole direct chat.
- **`/retry` keeps the skill.** A request made with `/skill` is done again with the same skill when it is still switched on there; otherwise it runs without it, and you are told so.
- **Old skill drafts are cleaned up.** Drafts that were approved or rejected are removed 90 days later in the daily housekeeping; drafts still waiting for a decision stay.
- **`@tgseek/sdk` and `create-tgseek-plugin` `2.3.1`.** No change to the plugin API; the scaffold fix below.

### Fixed

- **Scheduled jobs and goals keep what was decided while they ran.** A one-time job given a new time or schedule during its run keeps it; a run that fails no longer pauses a schedule that replaced its own; a running one-time job can no longer be moved to another conversation; a paused job that a restart interrupted stays closed when moved, unless it gets a new time. A goal cancelled, paused, rescheduled or deleted while its report was being sent keeps that decision.
- **Job limits hold under concurrent changes.** The overall cap, the per-conversation cap and "one curfew or proactive topic job per group" are checked right before every create, change, resume, move and console toggle is written, and a change and the switch that comes with it are one write.
- **Repairing and undoing a job is all or nothing.** A suggested fix is refused when the job changed after it was reviewed, and the fix (or its undo) is written together with the record needed to undo it.
- **Web push no longer mixes up feeds.** An entry is remembered under its feed's link, so two feeds that use the same entry id no longer hide each other's posts; entries already seen before the upgrade are not posted again.
- **Knowledge-base sync keeps documents safe.** A sync that returned a malformed entry no longer removes documents it did not see; a synced file deleted by hand comes back on the next sync even when the source did not change; and a document that could not be removed is kept on the list and tried again (removing a source fails instead of forgetting it).
- **Reminders wait for their channel.** A reminder due while its channel is registered but not connected (for example a OneBot instance waiting for its reverse WebSocket) now waits instead of failing, and such reminders no longer hold up reminders of other channels. Restart recovery notices wait the same way.
- **Memories about the person speaking are no longer archived as unused.** They are shown on every turn without being searched for, so they used to look unused; showing them now keeps them current without ranking them higher.
- **Sandbox output and file pages hide nested secrets at a cut.** When one protected value contains another and a cut or page edge goes through it, the check now runs on the text before masking, so no half of a value leaks; the owner's direct chat still sees the server's own details. A member's command that leaves their workspace over its quota is now always recorded in the sandbox history.
- **Long plain messages no longer split an emoji in half** at a message boundary.
- **`/retry` after a message that said only "resend"** now repeats that message instead of asking you to send it again.
- **Channel-native tools follow the conversation's instance.** With two instances of the same channel plugin, the model now sees the description and arguments of the instance the conversation is on.
- **Plugin events while a plugin starts.** An event that reaches a plugin still starting waits for its set-up within the handler's time limit; events for a plugin that failed or stopped are counted as dropped in its runtime view, and handles kept from a stopped plugin can no longer read history or memory.
- **`create-tgseek-plugin` handles any display name.** Quotes, backslashes, `$&` and `*/` in the name now produce a valid project in all six templates; control characters are refused.
- **Official channel plugins** (plugin repository): OneBot reports itself running only once its socket is connected (`channel-onebot` `2.0.3`); a reply to the bot's own message wakes it on Feishu (`channel-feishu` `2.1.3`); Discord and Slack send the last frame of a streamed preview (`channel-discord` `2.1.5`, `channel-slack` `2.1.3`); Telegram retries a draft that failed on formatting as plain text at once (`channel-telegram` `2.7.1`).

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example` pins the new image. If your deployment pins a tag, update `TGSEEK_VERSION` in `.env` before pulling and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.10
+TGSEEK_VERSION=v0.6.11
```

## [v0.6.10] - 2026-12-17

### Added

- **A scheduled job can run in one place and post in another.** An agent job now keeps where it runs (its tools, files, memory and permissions) apart from where its result goes. An owner can run a job in their own private chat, with the sandbox and its files, and have it post to a channel of the same platform account: `job_manage` `runIn` / `target`, or **Automation → Scheduled jobs → Edit**. Moving only the destination no longer touches the job's tools; moving where it runs never adds tools on its own and reports what it dropped. Every run checks both places again (a destination the bot left, a channel it may no longer post in, an owner who is no longer one).
- **Tools a job must use.** A job can name the tools every run has to call successfully (at most 8, with an argument such as a file path when it matters). A run without them stops before any model call with the reason and what to change; a run that skipped one, or saw it fail, counts as failed, whatever the model said. Text-only jobs need nothing new.
- **Check a job before it fails.** `job_manage check`, and **Check** in the console, read a job and say what is wrong (a creator who lost permission, a destination that is gone, a tool it needs but cannot use, a file it mentions but cannot read, a failed or uncertain last run). Suggestions read from the instruction are marked as such. Where a safe fix exists the console shows the change before it applies it, and **Undo** puts the job back.
- **A private note when a run fails.** The job's creator hears, in their own private chat, of the first failure of a streak and of every run whose result may or may not have arrived, with the reason and what the run already did. An owner may send these notes elsewhere or switch them off; they never go to a channel and are not repeated.
- **Why a turn had the tools it had.** Every reply, job run, goal wakeup and background task keeps a short record of the tools it was offered, which ones were held back and why, which ones it called and how they ended, the model it used and whether a backup model dropped the tools. The console shows it in **Session records** and in a job's history; it holds names and counts only and is kept 14 days.
- **Reading a long file in pages.** `sandbox_read_file` takes `offset`, `length` or `tail` and tells where the next page starts, so a file larger than one reply (a collection log, a long note) is read in full instead of cut off. Pages end after a whole line, and an edge that would cut a protected value moves so the value is read whole and masked: nothing of the file is skipped.

### Changed

- **A job's run says how it really ended.** History now tells apart: posted, done by its own tools (for example published by `channel_publish`, then nothing more to say), nothing to post, a tool it needs missing, a required step not done or failed, the model saying it could not do the work, a model without tool support, a model or provider failure, a timeout, a destination that could not be reached, a post that failed and a post that may have arrived. A reply that only said it failed is no longer counted as a success, and a run is never posted twice: after an uncertain run, **Run now** asks first.
- **A model that cannot take tools is no longer chosen silently for work that needs them.** When a request carries tools, the backups that accept tools are tried first; a job with required tools that still ends up on a model without them stops instead of answering without its tools.
- **The bot no longer claims it lacks a tool it has.** A reply that says a tool or ability is missing, while the person does have a tool of that kind here, is sent back to the model once with the right tools attached. It never adds a tool the person may not use, never switches on the sandbox and costs nothing in ordinary turns. Tools the conversation used recently stay attached while its history still mentions them.
- **Only a job's creator or an owner changes what it does.** Anyone else who may manage jobs in that conversation may still pause, resume or delete it, but no longer edit its instruction, schedule, tools or parameters (any kind of job) or start an agent job by hand: a job runs with its creator's permissions. A job runs in a private chat only when it is its creator's own, and someone else listing a job no longer sees where it posts, its last error or the files it must read.
- **Storage upgrades to schema `v14`** (additive, on first start): where an agent job posts and where its failures are told, the tools it requires, why each run ended and what it did, and the tool records of turns and runs. Existing jobs keep running and posting where they did; nothing is moved, widened or declared for them.

### Fixed

- **A scheduled job moved to a channel kept the tools it needs.** Changing a job's destination used to rebuild its tool list for the new place, so a job moved from a private chat to a channel lost its sandbox and file tools and then reported the missing file as its result.
- **A long sandbox file is no longer cut off at 6 000 characters.** A read now returns up to 16 KiB per page and says where the rest starts.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example` pins the new image. If your deployment pins a tag, update `TGSEEK_VERSION` in `.env` before pulling and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.9
+TGSEEK_VERSION=v0.6.10
```

## [v0.6.9] - 2026-12-16

### Added

- **Group rules that need no model** (**Agent & RBAC → RBAC & verification**, per group, all off by default): flood control (too many messages in a few seconds mutes the member for a while, optionally removing the flood), locks for members who are not admins (links, forwards, stickers, media, commands for other bots), a blocklist of words, a welcome message that can remove itself, the bot's own notices removed after a while, `@admin` to call the admins, and a raid switch that mutes everyone who joins during a burst of joins. On Telegram (`channel-telegram` `2.7.0`) also: service messages removed, a message sent as a channel other than the group's linked channel removed (or that channel banned), and the linked channel's posts unpinned in this group. Code decides every rule from the message: no model reads a message for a rule and none can change one, only the console does. Owners, admins, anonymous admins and bots are never acted on, and when the bot cannot tell whether someone is an admin it does nothing. Everything a rule did is listed below the rules as the **Rule log** (kept 30 days), and a moderator can ask the bot about it (`mod_rule_log`).
- **Channel drivers can report service messages and channel posts** (`@tgseek/sdk` `2.3.0`): a `{ type: "service" }` event, `InboundMessage.automaticForward`, `InboundSender.linkedChannel` and `moderation.banSenderChat`, used by the group rules.
- **Channel posts no longer stay pinned in the discussion group** (`channel-telegram` `2.6.0`): the instance field `unpinChannelPosts` unpins the posts of a linked channel that Telegram pins in its discussion group by itself. The plugin does it on its own: no model call, no scheduled job.
- **Where a reply's time went.** Session replay (**Memory & chats → Session records**) shows how long each turn took and how long each tool ran. A reply that runs out of time writes one log line (`chat turn ran out of time`) with the limit, the time of every model call (the one that never answered is marked) and of every tool.

- **The bot can look at a Telegram sticker set** (`channel-telegram` `2.5.0`): `tg_sticker` has a `view` action that shows the model the pictures of a set, a few at a time; an animated sticker is shown as a still. It needs a chat model that sees images.
- **Plugin names and descriptions in the console's language** (`@tgseek/sdk` `2.3.0`): `definePlugin` and the manifest may carry `names` and `descriptions` per language beside the English ones; **Extensions**, the marketplace, the install drawer and **Channels** show the one of the console's language. A plugin that declares them needs tgseek `0.6.9` or newer (the build sets `minCoreVersion`); after going back to an older core, such a plugin shows as broken until it is reinstalled in a version without them. The official plugins get their Chinese texts in a later plugin release.
- **A plugin tool can show the model images** (`@tgseek/sdk` `2.3.0`): `ctx.images.attach(bytes)` beside the tool's result. At most 4 images per call, each at most 4 MiB, JPEG, PNG, WebP or GIF by content; never stored.

- **The chat model's own search on OpenAI-compatible providers.** A model reached through Chat Completions can now search by itself: DeepSeek (`deepseek_web_search`), OpenAI search models (`web_search_options`), OpenRouter (the web plugin), Zhipu GLM (its `web_search` tool) and models that always search (Perplexity Sonar and the like). **System & Security → Web search → Check** tries these ways in turn with one real search each and keeps the one that returns sources. Qwen's compatible mode is not covered: it returns no sources.

### Changed

- **One way to switch views in the console.** Filters and views inside a page (jobs, goals, learning, lessons, sync sources, marketplace categories, the memory views) are all pill tabs with a count where there is one, and a choice of a value stays a segmented control. The job and goal tables no longer shift their columns when you change the filter, and the empty states of **Installed** and **Channels** use the same quiet button as the rest.
- **Models have a kind, and speech has its own price.** Every model is a chat, embedding, speech-to-text, text-to-speech or image model, read from its name or set under **Models → Edit**. A slot offers only models of its kind and refuses another, in the console and when the owner asks the bot; a slot that already holds a model of another kind is marked. A model whose kind its name does not tell is still accepted. A speech model can be priced per million characters, and its cost is then what it read aloud, instead of an estimate from token prices. The provider and model forms notice an endpoint path pasted at the end of an address (`/audio/speech`, `/chat/completions` and the like) and offer to cut it.
- **Learning settings where learning is reviewed.** What the bot may learn, its daily learning budget, work records and the knowledge-base lookup moved from **System & Security → General** to **Agent & RBAC → Learning → Settings**; **Change learning modes** opens them there. **Models** shows the usage table below the fallback card at full width, so model names are no longer cut. Plugin and job wording is plainer: a plugin is "started", "not started" or "stopping", and a job's history shows the "last result" the next run compares with instead of a "state baseline".
- **A secret's consumers stay tidy.** **System & Security → Vault** marks a consumer that no longer exists (an uninstalled plugin, a deleted channel, a removed tool, MCP server or template) as **gone**, and **Clean up** removes those grants in one step after asking; nothing is removed on its own, and the value and the other consumers stay as they are. A plugin or channel that reads only certain secret kinds is marked **wrong kind** when the secret is another kind, and the secret form says so while you choose. Who may read a secret does not change.
- **Usage you can act on.** The dashboard lists why model calls failed, by model and purpose, with the reason of each failure (timeout, rate limit, refused, too long, bad request, key or credit, provider error, network, budget and others) and the last one; only the reason is kept, never the provider's text. The usage chart's days and "today" are the service's local days, the same as the daily budget's. Every model call of the core now records what it was for; "Other" is shown as "Not recorded (older calls)". The weekly lesson figures of the dashboard and of **Learning** now come from the same place, and spending of the global scope and of a person's profile is named as such instead of being shown as a conversation.
- **Lessons look after themselves.** Each night the bot puts away the lessons it learned that stopped helping: one no turn used for 30 days, one corrected at least twice and more often than praised, one about a tool that is gone or whose arguments changed, and, above 60 general lessons, the least used. A lesson that says nearly the same as one in use strengthens or rewrites that one instead of being added beside it; one that says the opposite of a pinned rule or the persona, or that tells the bot to read its own source code to answer about itself, is not kept. Your own lessons are never touched. Everything put away is listed under **Learning** with **Undo** and counted in the weekly summary, without a message of its own.
- **Global rules make room by themselves.** When the owner asks for an eleventh global rule, the bot merges it into the closest existing rule (or merges the two closest ones to make room) instead of refusing, says what the merged rule reads, and lists the merge under **Learning** with **Undo**. A rule the persona already says is not stored twice, and the console marks a global rule that repeats the persona.
- **What a scheduled job costs, and its own history.** Every job now keeps a line of history for each run (time, outcome, error, the tokens and cost of its model calls), not only template jobs; **Automation** shows each job's tokens and cost over the last 7 days, and a model without a price is shown as unpriced instead of free. An agent job's name and instruction can be edited, and any job deleted, in the console; the job keeps running with its creator's permissions. A scheduled run writes a work record only when it failed or found something different from its previous run, so an hourly check no longer fills **Work records** with repeats.
- **Ended jobs and goals leave the list.** A one-time job that ran is shown as **Ended** instead of paused, and so is a completed or cancelled goal; both move out of the default list of **Automation** into **Ended**, and into **Archived** 7 days later. Nothing is deleted or run again.
- **The question library where the owner is.** An owner can ask about the join-verification questions in a group too (`sys_verify_questions`: counts and times only, never a question or an answer), and **RBAC & verification** in the console shows the library per language with **Generate** and **Rotate**. In a group, an owner's turn is told which of their tools work only in their direct chat, so the bot says "ask me in our direct chat" instead of reading source files or starting a background task to get around it.
- **Tables read better in a chat.** A table too wide for a grid, with three or more columns and long cells, now shows each row as a card with every value on its own line under its column's name, instead of one long line of values separated by bars. A table the model wrote without its delimiter row (`| --- | --- |`) is recognised as a table instead of being sent as lines of text with bars.
- **Speech and knowledge-base work count against the daily budgets.** Speech output adds the text it read (as estimated tokens) to the budgets of the conversation and the person it was for; before, it was checked against them but added nothing. A PDF a member imports with `kb_import`, and the indexing of what a member has just written or imported, count against that member as well as the conversation. A conversation whose budget is used up no longer holds up the indexing of other conversations' documents.
- **A tab row wider than a phone's screen** fades on the side that has more tabs and keeps the selected tab in view.
- **Storage upgrades to schema `v13`** (additive, on first start): columns for the scheduled job a model call ran for, why a call failed, a model's kind and speech price, the tool a lesson was learned against and a group's rules, and two tables for the rules' records and the bot's messages to remove later. Back up the data directory before upgrading, as always.

### Fixed

- **One conversation can no longer fill the knowledge base for everyone.** A conversation's knowledge base may hold at most a fifth of the passage limit (10 000 by default); the global one counts against the limit alone, and **Memory & chats → Knowledge** shows a conversation's own use of its share. A new version of a document that does not fit no longer empties the old one: the indexed version stays searchable and the document says why the new one was not indexed. The global knowledge base's vectors are now held in memory once, instead of once for every conversation that searches them.
- **A stranger can no longer lock you out of the console.** Wrong sign-ins used to lock the address they came from, so behind a reverse proxy anyone could lock the operator out. A browser you signed in with before is now counted on its own; other browsers are counted by address and, when many addresses guess together, paused together, but never a browser you signed in with. Wrong passwords while changing the password or turning off the second factor count against that session only. **System & Security → Account → Console address** can list the domain names the console answers to; any other name is refused, which stops a hostile page from reaching the console through DNS rebinding. An IP address and `localhost` always work. The memory page no longer counts rules as waiting for the nightly review.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example` pins the new image. If your deployment pins a tag, update `TGSEEK_VERSION` in `.env` before pulling and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.8
+TGSEEK_VERSION=v0.6.9
```

## [v0.6.8] - 2026-12-16

### Added

- **A voice for speech output.** The speech (`tts`) slot has a **Voice** field (runtime setting `ttsVoice`). Blank keeps `alloy`; a service with voices of its own needs one of its names, for example `zh-CN-XiaoxiaoNeural` for an Edge speech service.
- **Check the chat model's own search.** When search is set to **Automatic**, no search service is set up and the chat model sits behind a gateway, **System & Security → Web search** offers **Check**: one real search through the chat model. If sources come back, the model is recorded as having search of its own and **Automatic** uses it from then on; a refusal is reported and nothing is kept.

### Changed

- **A reply that runs out of time continues in the background.** When a reply reaches its time limit and the person who asked may start background tasks (an owner, or someone with `task` or `code`), the request continues as a background task and the chat is told so, instead of the time-out notice. Everyone else still gets the time-out notice.
- **Speech output works with services that know only MP3 or their own voices.** A voice or format the service refuses is retried with the operator's voice and with MP3, and the voice message is sent in the format that came back.
- **Testing a model in a provider's list tests what the model is for.** A speech, transcription, embedding or image model is tested with a request of its own kind instead of a chat request.
- **A pasted endpoint is accepted as a provider address.** An address that ends in an endpoint (`…/v1/audio/speech`, `…/v1/chat/completions` and the like) is used as its base, and a repeated version segment (`/v1/v1/…`) is no longer sent.
- **Console layout.** Session replay and work records are listed per conversation and are readable (replay cards no longer collapse to empty lines; long notes fold); every scrolling area and disclosure uses the console's own style instead of the browser's; rows of actions, form sections, labels and empty states are aligned the same way on every page; a held delete button keeps its width.

### Fixed

- **Session replay was empty.** The replay showed blank lines instead of the recorded turns.
- **Speech output through an Edge-compatible service failed** (wrong address after pasting the endpoint, a fixed `alloy` voice and Opus format the service does not know).

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example` pins the new image. If your deployment pins a tag, update `TGSEEK_VERSION` in `.env` before pulling and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.7
+TGSEEK_VERSION=v0.6.8
```

## [v0.6.7] - 2026-12-15

### Added

- **Voice replies.** Per conversation (**Conversation → Voice replies**, or ask the bot in a group you moderate), the bot sends its answer once more as a voice message: never (default), when the request was a voice message, or always. It uses the speech model of the `tts` slot on platforms that can send voice messages. The text answer is always sent and stays what the bot remembers; an answer too long to speak, or a failing speech model, leaves the text alone.
- **A message can join the answer that is being written.** Per conversation (**Conversation → A new message while an answer is being written**, or ask the bot in a group you moderate), a message you send while the bot still works on your previous one either waits for its own turn, as before, or is handed to the answer in progress at its next step as your own addition ("also check last year"). Only the sender's own answer takes it, never someone else's; a message with a picture, a file or a voice note still waits; one that comes too late is answered next, in order.
- **`/skill` asks for a skill by name.** `/skill` lists the skills enabled in the conversation; `/skill <id> <request>` has the bot read that skill first and follow it for the request. A skill that is not enabled there is not used.
- **`/model` picks the model of your direct chat.** For an owner in their own direct chat, `/model` shows the model the chat answers with and a numbered list of the models set up under Models (the `chat` model, its backups, the `agent` and `fast` models); `/model <number>` or `/model <provider>/<model>` chooses one of them and `/model default` goes back. Nothing outside the list can be chosen, no model is called, and budgets apply as before.
- **`/think` sets the reasoning effort of your direct chat.** For an owner in their own direct chat, `/think` shows the reasoning effort the chat asks its model for (its own choice, else the `chat` slot's setting, else none set and the model decides); `/think off`, `/think low`, `/think medium` or `/think high` sets it and `/think default` goes back to the slot's setting. It applies to that chat's answers only, whichever model answers them (a backup included), and is sent only to a model that takes a reasoning effort; summaries, learning, digests, goals and background tasks keep their slot's setting. It is stored in the conversation's settings next to its model, so the schema does not change. No model is called here; a higher effort can use more tokens, which count against the same budgets.
- **`/retry` does your last request again.** The bot runs the request it last worked on for you in that conversation once more, as a new answer, with what you may use now. The earlier answer stays in the chat.
- **`/new` starts over.** In a direct chat the bot no longer carries the earlier talk into its answers; in a group it starts over with the work it did for you, and the group's conversation stays as it is for everyone. Nothing is deleted: messages stay searchable, and memory and what the bot learned are kept (`/forget me` deletes).
- **Self-service requests need no wake word.** In a group that lets members mute themselves, leave, delete their own messages or set reminders, a message that opens with the request (*"mute me for 5 minutes"*, *"kick me"*, *"delete my last message"*, *"remind me in 10 minutes"*, and the usual Chinese wordings) is answered without a mention or a wake word. The phrases are a fixed list, checked without a model: a request for a mute, for leaving or for deleting has to be the whole message, and a forwarded message, one addressed to someone else or a negated one (*"don't mute me"*) does not count. This also works with **Only when called**. Limits and who may be acted on are unchanged.

- **`/stop` and `/usage`.** `/stop` ends the answer the bot is writing for you and keeps what it wrote so far; it reaches only your own answer, never one meant for someone else. `/usage`, for an owner in their direct chat, shows the model calls, tokens and cost of the last 24 hours with the five busiest models.
- **Join-verification questions are kept in a library.** Generated questions accumulate (up to 200) and are reused at random instead of being thrown away after one use; a question retires after 25 uses. In the owner's direct chat, `sys_verify_questions` shows the library, generates a number of new questions or rotates a number of old ones out.
- **An owner can send a workspace file to a channel**, and owner files may be up to 50 MiB (members: unchanged). `sandbox_send_file` takes a `channel` the bot may post to.
- **A file view of the sandbox in the console** (**System & Security → General → Assistant sandbox**): browse the owner workspace or everything under the sandbox, preview text and images, download a file. Read only.
- **Stickers on Telegram** (`channel-telegram` `2.4.0`): the bot can list a sticker set and send a sticker from it by number or emoji (`tg_sticker`), and a received sticker names its set.
- **A command right after a mention is a command.** On a platform whose channel plugin reports it, `@Bot /stop` (any slash command right after a mention of the bot) is answered as the command, which a group that reaches the bot only by mention needs. For plugin authors: the channel contract's inbound message has an optional `textAfterMention` (`@tgseek/sdk` 2.2.1), set by the driver only from what the platform marks as a mention of the bot account at the very start of the message; the core takes nothing but a slash command from it. The official plugins report it from `channel-telegram` `2.4.2`, `channel-discord` `2.1.4`, `channel-slack` `2.1.2`, `channel-feishu` `2.1.2` and `channel-onebot` `2.0.2` on: update them in **Extensions**. With an older plugin version nothing changes on that platform. WeCom needs no update: its plugin already removes the mention a group message begins with. An older core ignores the field.

- **A command's record lists the files it changed.** The record of every `sandbox_exec` command (sandbox activity in the console and `sandbox_history`) now lists the files the command created or changed in the caller's workspace: path, size in bytes and whether the file is new or changed. The workspace is listed before and after the command (names, sizes and times only, never contents; `node_modules`, `.git`, `.venv`, `__pycache__`, `.cache` and `.jobs` left out); a file the command deleted is not listed, a workspace of more than 10,000 files and folders is not compared, nor is the owner workspace while a long-running job writes into it, and a record lists at most 50 files. The console shows a folded **Files changed** list under the record and `sandbox_history` returns it under the same reading rule as the rest of the record. Long-running jobs, files sent and older records have no list, and the result the model gets from `sandbox_exec` is unchanged.
- **A goal can have active hours.** A goal may be given a daily window, for example 09:00 to 18:00 (`HH:MM`, in the service's time zone `TZ`; the window may run past midnight). Outside it a timed wakeup (heartbeat or follow-up) that falls due does not run: the goal's next wake time moves to when the window opens. An event (a keyword, a member joining, a webhook tag) outside the window does not wake the goal and is not kept for later. **Run now** in the console is not limited. The window grants nothing and changes no permission. Set it with `active_hours` in `goal_manage` (`null` removes it) or with the two time fields in **Automation → Goals**; the console API takes `settings: { activeHours }` on `POST /api/goals` and `PATCH /api/goals/<id>`. A scheduled job needs no new field: its cron expression already says at which hours it runs (for example `0 9-18 * * *`), in the service's time zone. The window is stored in the goal's settings column, so the schema does not change.
- **Storage upgrades to schema `v12`** (additive, on first start): two columns, the list above on sandbox records and a settings column on goals (it holds a goal's active hours).

### Changed

- **A stdio MCP server no longer uses a Python from the sandbox toolbox.** v0.6.6 let a server with the `python3` command find one an owner had installed into the toolbox. Sandbox commands can write to the toolbox, and an MCP server runs beside the service without the sandbox's confinement, so a file placed there could have run with the service's own access. A stdio server now starts only programs of the image. **If you use a `python3` MCP server, change its command to `uvx <package>`**, which brings its own Python.
- **Delete is held, not confirmed.** In the console, deleting a goal, a skill, a channel, a note of earlier work, an MCP server, a marketplace source or a knowledge-base binding no longer opens a confirmation dialog and no longer ends in a toast. The button fills while it is held (pointer, Space or Enter, a little under a second) and acts when it is full; a click alone does nothing and the button says **Hold to confirm**. The outcome is shown where it happened: the button reads **Deleted** and the row goes, or the error is written beside the button. Actions whose confirmation explains a consequence (deleting a provider, a secret or a document, revoking access, discarding edits) keep their dialog.
- **The log terminal folds recurring warnings and errors.** A warning or error that recurs (same level, module and message) is one line at its latest occurrence, with a count and the time of the first one; opening the line shows the latest entry. **Fold repeats** switches it off. Copy and download still carry every entry.
- **The console menu is in three groups.** After the Dashboard, the menu lists **Conversations** (RBAC & verification, Memory & chats, Learning), **Assistant** (Persona, Models, Skills, Automation, Extensions, MCP servers, Channels) and **System** (General, Account, Credential vault, Network egress, Web search, Playground). Each link opens a page or one of its tabs directly; every address stays the same, and the pages keep their tabs.
- **More command names are reserved for the core.** A plugin can no longer declare the commands `learned`, `new`, `retry`, `skill`, `model`, `think` (reserved ahead of a planned command) and `usage` (`RESERVED_COMMANDS`, `@tgseek/sdk` 2.2.1). A plugin that declares one is refused when it is installed or loaded, with the manifest error, until its author renames the command; before this the core's command simply won. None of the official plugins is affected.

### Fixed

- **A lesson that is waiting for your answer is asked only once.** While a proposed lesson waited for confirmation, the same lesson could be proposed again and you were asked twice. A repeat by the same person now joins the waiting proposal. Proposals by different people, or ones confirmed in different places (your chat, the console), stay separate.
- **A long line in an imported document can no longer stall the knowledge base.** A few patterns used while converting HTML and DOCX and while splitting Markdown took time that grew with the square of a line's length, so one crafted line of spaces or `#` characters could hold the service for minutes. They are now single passes.
- **A saved memory is one line of the prompt.** Line breaks inside a stored fact are flattened before it is shown to the model, so a fact cannot look like a heading or a second entry.
- **A channel's status no longer shows a credential.** What a channel plugin reports about itself (for example the text of a failed request) is masked before it is stored and shown in the console, and the masking now recognises a Telegram bot token inside a request address.
- **"Allow private network" on an MCP server no longer bypasses the proxy for a public address.** Only a destination that really is on a private network is reached directly; a public one is checked and routed like any other server, and fails closed when the proxy is required.
- **A tool you approved as destructive stays destructive.** An MCP server that stopped marking such a tool as destructive could have had it offered without the dangerous-tools switch or outside the owner's direct chat. The approval now decides, not the server's current claim.
- **The nightly tidy-up no longer lets the model reword or merge rules.** Rules were merged only with other rules, but the merged sentence was written by the model, which had also read what members said in the same batch. Rules are now left out of the model's pass altogether: it does not see them and cannot reword or retire one. Rules with the same text are still joined by the pass that uses no model, and when a rule and an ordinary fact have the same words that pass now keeps the rule (it could keep the fact and drop the rule).
- **A one-time job that had run before is still caught up after a restart.** A job that was recurring, or had an earlier time, and was then given a one-time run kept its old last-run time; when the service was down at the new time, the job was closed after the restart without running and without a note. Whether a one-time run happened is now read against its own time: within six hours it runs once, later it is closed as missed.
- **A curfew whose unlock fails keeps trying, and one group has one lock record.** When the platform refuses to lift a curfew's mute (for example the bot is no longer an administrator), the bot tries again after 1, 5 and 15 minutes and then every hour, instead of waiting for the next night, and the bot's owners get one message in their direct chat the first time it fails. A curfew that still holds its group muted can no longer be deleted, moved to another group or given other times, because that would lose the permissions to restore. Two curfews on one group no longer lock it twice: the group gets back what it had before the first lock.
- **A one-time job cut off by a restart can be run again by its creator.** It is still never run again on its own, since that could repeat what it had already done (a second post, a second follow-up). After the restart its conversation gets the same one notice as an interrupted background task, with a **Run again** button for the person who created the job (a job made in the console has no button). Pressing it checks that person's permissions again: they must still hold `chat` and `task` there, or still be an owner. The job then runs once, and its run checks the creator's permissions like every run. A second press does nothing. No schema change.
- **A sandbox command you stopped is in the record.** A command ended by `/stop`, by the end of a turn's time or by a cancelled background task was missing from the sandbox activity and from `sandbox_history`. It is now listed as cancelled, with what it printed until then.
- **Old sandbox job logs are removed.** The log of a long-running job (`.jobs/<id>.log` in the owner's workspace) stayed for good; it is now removed in the daily housekeeping once the job's record is gone, 30 days after the job ended.
- **What the bot learned about how to answer you is no longer forgotten after half a year.** An entry of your profile such as "answer me in Chinese" was archived as unused after 180 days although every answer followed it.
- **A skill you chose to keep is not proposed for disabling again every night.** In learning mode `confirm`, declining the proposal now holds until the skill is used or changed again.
- **Undoing an approved lesson no longer removes an earlier lesson with the same text.**
- **Taking a thumbs-down back and giving it again counts once** against a skill, not every time.
- **The nightly memory tidy-up never rewrites a rule from an ordinary fact and never turns a fact into a rule.**
- **Sandbox output cut at the output limit never shows half of a protected value.** When a command printed a protected value many times and its output passed the limit, the piece of a value the cut went through could reach the model and the record. The same holds for a file read up to a size limit.
- **A sandbox job's record no longer shows part of its output twice, and never half of a protected value.** The stored start and end of a log could overlap, and in a log that repeats a long protected value many times, a piece of it could be left at the edge of what was read.
- **The answer to "Run again" is posted in the topic** the interrupted task's notice was posted in, not in the group's main topic.
- **A UTF-16 text file from the sandbox is sent as a file**, not as audio.
- **A recurring job cut short by a restart is not counted as failed**, so restarts no longer move it towards its automatic pause.
- **A digest of a very busy period covers its recent end.** With more than 5,000 messages in the window, the digest read the oldest ones and left out the latest.
- **A web push with several links no longer repeats old entries.** New entries of a busy feed pushed a quiet feed's entries out of the job's memory, and they were then pushed again as new.
- **A goal resumed after three failures gets three tries again.** One more failure paused it at once; failed runs started by hand or by an event no longer count towards the pause. Resuming is listed among the goal's runs.
- **A reminder that is due while its channel is restarting waits** and is posted when the channel is back, instead of being marked as failed.
- **An embedding model that is rate-limited rests as long as its provider asked** (`Retry-After`, `Retry-After-Ms`) instead of a fixed minute, so search by meaning is not tried again too early and refused again.
- **A channel's set-up hint survives a restart of the instance.** What a driver reports while it starts (its account, a problem such as Telegram's group privacy mode) is no longer replaced by a bare "running" when the instance is saved, restarted or its plugin upgraded, so the dashboard hint stays.
- **A model without a price is not shown as free.** `/usage` and the dashboard's usage tables say "no price" for a model whose calls could not be priced, and `/usage` names the tokens its cost leaves out.
- **"Nothing to send" is understood however the model writes it.** A scheduled job, a web push or a goal run that ends with `[SKIP]` in backticks, in bold, in lower case or with a full stop no longer posts the marker to the chat.
- **An embedding failure says why, and a transient one is tried again.** A failing `embedding` model is logged once a minute with the provider's status, and a timeout or a `5xx` answer is retried once before the word search takes over.
- **Keep listening counts follow-ups exactly.** The three follow-ups a member may send without calling the bot are now counted per member from the messages as they arrive, so a slow answer, several answers arriving close together or someone else being answered in between can no longer hand out more. Another bot, a member posting as a channel and a slash command close the window like any other message; so does changing the group's mode. A command for another bot (`/help@other_bot`) no longer wakes this one.
- **A message a channel delivers twice is answered once.**
- **A model over its quota is left alone until the quota resets.** A refusal that says how long to wait (`Retry-After`, the more exact `Retry-After-Ms`, or "resets in 2h 18m" in the error text) now rests the model that long instead of a fixed 10 minutes, so a five-hour limit no longer costs one refused request every ten minutes. Backups rest the same way as the primary, and a request no longer goes back to a model whose provider named a later time while another model can answer.
- **A backup the provider account may not use is no longer tried again and again.** A model refused with "trains on request data" rests for six hours, automatic discovery drops it instead of keeping it as the previous choice, and a primary refused this way now fails over.
- **Compaction before a turn finishes.** The turn still waits at most 20 seconds, but the summary call is no longer cut off at that point: it finishes in the background and the next turn uses it. Before, a slow summary model was aborted and started again on every turn.
- **`web_fetch_clean` reads JSON endpoints** (`application/json`, `+json`) as text. Feeds and read-only connectors still accept only their own types.
- **`chat_history_query` says which argument to use.** A group or channel passed as `sender` now tells an owner to pass it as `chat`; the error for an unknown person says what `sender` takes.
- **Console:** the "initial setup complete" reminder on the Overview can be dismissed for good (**Don't show again**); a page with many checkboxes (**Permission matrix**) no longer scrolls into an empty area below the live log; the "pending" figure on the memory page says that one chat needs 15 entries for the daily deep merge.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example` pins the new image. If your deployment pins a tag, update `TGSEEK_VERSION` in `.env` before pulling and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.6
+TGSEEK_VERSION=v0.6.7
```

## [v0.6.6] - 2026-12-13

### Added

- **The assistant sandbox works like an ordinary machine.** Inside the workspace, the owner's toolbox and the owner's `/workspace` mount, `chmod +x`, `touch`, `cp -p` and unpacking archives work (set-user-id and set-group-id bits are dropped, a change of owner is still refused, and the service's own files stay out of reach). Programs may start sessions and process groups; whatever a command started, detached ones included, ends with it. Programs can read their own process information, the CPU and memory figures, `/dev/stdout`, `/dev/fd` and process substitution; owners also get shared memory (`/dev/shm`) and, where the service process could be made non-dumpable, `/proc`.
- **A shared toolbox** at `<DATA_DIR>/sandbox/toolbox`: what an owner installs there (`bin/`, `lib/`, fonts, `uv` tools, global `npm` packages, browsers for Playwright) is found by name in later commands, also by members, who can use it but not change it. Installers run without asking questions.
- **The toolbox keeps what was installed, and the owner can add Debian packages without root.** `tgseek-pkg install <package>` (also `list`, `info`, `remove`, `autoremove`) resolves a package with its dependencies from the archives in `/etc/apt/sources.list*`, checks the archive signature and every file's SHA-256 (a bad or missing signature is refused, never skipped), and unpacks into the toolbox: no maintainer script runs, no set-user-id bit is kept, and it says right away what may not work without root (`ldconfig`, `update-alternatives`, systemd units, `/etc` configuration, absolute paths). `uv tool install`, `uv python install`, `npm install -g` and browser downloads also land in the toolbox now and stay across restarts.
- **The assistant knows what is installed.** A manifest (`manifest.json` in the toolbox) records each tool's name, version, source, size, last use and the command that installs it again; a scan adds what was installed by hand. The live runtime state lists up to 15 of the most recently used tools with the use against the cap, and tells owners how to install more.
- **A size cap and a Toolbox panel.** **System & Security → General → Assistant sandbox** gets **Toolbox size cap (GiB)** (`sandboxToolboxMaxGiB`, 10 by default) and a **Toolbox** panel: use against the cap, every tool with size, last use and the command that installs it again, a rescan and **Remove**. An installation that would pass the cap is refused with the largest and the least recently used tools; nothing is ever removed automatically.
- **`python3` for stdio MCP servers.** The image has no Python. A server that uses the allowed `python3` command now finds one an owner installed into the toolbox (`uv python install`, `tgseek-pkg install python3`); without it the server says how to install it, and the server form warns before you save.
- **Sandbox environment variables.** Under **System & Security → General → Assistant sandbox** you can give every sandbox command variables such as a package mirror. Names tgseek manages (`PATH`, `HOME`, the proxy variables, `LD_*`, `TGSEEK_*`) and values that carry a registered secret are refused.
- **The sandbox uses the web proxy.** A new routing choice, **System & Security → Network → Assistant sandbox** (`inherit` by default), sends the network access of sandbox commands through the configured proxy. A command only sees a local forwarding address; the proxy's address and credentials never enter the sandbox. On Linux 6.7 and later the kernel lets a command connect to nothing else; the console says when the kernel cannot enforce it. When the route requires a proxy that is missing or broken, the command runs without network and is told why.
- **Resource limits per command**: processes and threads, CPU time and private memory, set separately for owners (512, 1200 s, 2048 MiB) and members (64, 60 s, 512 MiB) under **Assistant sandbox**. A command that passes a limit is stopped and its result says which limit (`limitExceeded`: `memory`, `cpu`, `procs`, `fsize`). Sandbox commands also run at a lower priority than the service.
- **Earlier work comes to mind.** When a message resembles work you did before in the same conversation, the turn carries up to two one-line notes (date, title, how it ended) and a hint that `session_search` has the details. Only your own work, only in that conversation, and only while you still hold the authority it ran under. Off with the work-records mode `off`.
- **Search by meaning for work records and lessons.** With an `embedding` slot, `session_search`, the notes above and the lessons a turn carries also find text that says it in other words. Without one, or when it is slow or fails, the word search answers as before.
- **A record per lesson.** Each lesson counts how often it was carried, how often the turn that carried it was corrected or praised, and when it was last used. **Learning → Lessons** shows it, with a warning on a lesson that is corrected more often than praised.
- **Goals, scheduled jobs and background tasks can teach.** Their runs now write outcomes (with the kind of run and its creator) and count the skills they read. A lesson from such a run is judged by its creator's role as it is at that moment, and every proposal waits for approval whatever the learning mode: an owner's in the owner's chat, a moderator's or a member's only under **Learning** in the console. A run started by other members' text teaches nothing. New setting **Learn from automated runs** (`autonomousLearningEnabled`, default on).
- **Storage upgrades to schema `v11`** (additive): tables for sandbox records, stored tasks and the vectors above, a place for skill files, and the new run and lesson columns.
- **`/learned` shows what the bot learned here.** Anyone the bot serves can send it to see, in that conversation, how the bot answers them, what it noted about them and the profile entries shown there; an owner also sees what was learned for the whole conversation, and in their own direct chat the lessons that hold everywhere. It is read only, runs no model, never shows another member's items or another conversation's, and points to `/forget me`; undoing a single item stays with the owner.
- **Skills can carry scripts.** A skill may hold up to 10 script files (64 KiB each, 256 KiB together) beside its `SKILL.md`: add them under **Agent & RBAC → Skills**, or let an owner's `skill_create` / `skill_update` add, replace or delete them. Revisions, rollback and drafts cover the files, and a file that carries a stored secret is refused. In every chat where the skill is on, a sandbox command finds the scripts read-only at `$TGSEEK_SKILLS_DIR/<skill id>/<path>`: nobody can change, `chmod` or delete them from the sandbox, other chats do not see them, and they run with the limits of whoever runs them and grant nothing. `skill_read` lists them. When the work a skill draft comes from wrote a script and ran it successfully, the draft carries that script (screened like learned text). Skills bundled with plugins stay text only.
- **Long-running sandbox jobs.** An owner can have the assistant start a command that runs for up to an hour beside ordinary commands (`sandbox_job_start`, with `sandbox_job_tail`, `sandbox_job_list` and `sandbox_job_stop`): a large download, a build, a local service other commands use. At most two run at a time, confined exactly like a sandbox command, with the output in `.jobs/<id>.log` of the owner workspace; when a job ends, its conversation gets a notice with how it ended and the last lines. Only from an owner's live turn or the owner's own background task, never from a goal, a scheduled job or work an event started.
- **Sandbox records.** Every sandbox command, long-running job and file sent is recorded: when, who, in which conversation, in a live turn or autonomous work, the command, how it ended, how long it took, and the first and last 4 KiB of its output, redacted. Records are kept 30 days. **System & Security → General** gets a **Sandbox activity** panel beside the toolbox, with filters, the output of each run and the running jobs with a **Stop** button. The assistant reads them with `sandbox_history`: an owner in their own direct chat may ask about any run; everywhere else everyone, owners and a group's moderators included, sees only their own runs in that conversation.
- **Background tasks survive a restart as a record.** Every background task and sandbox job is stored with its steps. One that was running when the service stopped is marked interrupted (never resumed), and its conversation gets one notice with a **Run again** button that only whoever started it can press; their permissions are checked again first. **Automation → Background tasks** shows the history, interrupted tasks included.
- **Guide pages for the sandbox and for automation.** New pages [Assistant sandbox and toolbox](docs/guide/sandbox.md) and [Automation](docs/guide/automation.md), in English and Simplified Chinese. The [learning page](docs/guide/learning.md) now covers learning from automated runs, the record of each lesson and skills with script files.
- **An opt-in real-tool acceptance run for the toolbox.** `scripts/toolbox-accept.sh` (needs the internet, not part of CI) starts from an empty toolbox inside the hardened container, installs and uses ffmpeg, a Python with native packages and headless Chromium, recreates the container with no network and uses them again. Its findings are recorded in `docs/roadmap.md` (TB-5).

### Changed

- The default time limit of an owner's sandbox command is 120 s (it was 30 s). An installation that has saved its runtime settings before keeps the stored value; raise it under **System & Security → General → Assistant sandbox** to use the new default.
- The service makes its own process non-dumpable when it starts, so sandbox commands cannot read its memory, environment or open files through `/proc`.
- **Reflection reads what happened.** Besides one line per record, the review now reads the episodes and a bounded excerpt of the transcript of the lanes behind its records, only through turns whose recorded origin is the group's (owner, the moderators of that conversation, or that one member). Nothing else is read, every part is cut to a fixed size, and without episodes or a transcript the review works as before.
- **Character budget for injected memories.** Chat and goal memory lines are capped at 6,000 characters in priority order (global rules, local pins, visible profile, caller facts, recall), skipping whole lines that do not fit and crediting only shown recall hits.

### Fixed

- **Early reflection counts only eligible learning signals.** Traces that cannot teach (untrusted/event runs, plugin reports, or single-member one-off signals) no longer trigger an early reflection pass with nothing to read.

### Configuration Changes

- `compose.yaml` gains optional container-wide limits as commented-out lines. Nothing changes unless you uncomment them; the sandbox's own per-command limits apply either way.

```diff
+    # Optional container-wide limits. The assistant sandbox limits each command
+    # itself (Web Admin: System & Security -> General); these also cap the service.
+    # mem_limit: 4g
+    # memswap_limit: 4g
+    # pids_limit: 1024
+    # cpus: "2.0"
```

- `.env.example` pins the new image. If your deployment pins a tag, update `TGSEEK_VERSION` in `.env` before pulling and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.5
+TGSEEK_VERSION=v0.6.6
```

## [v0.6.5] - 2026-12-12

### Added

- **Models and costs.** Choose a model per conversation, edit capabilities and prices, set reasoning effort and order backups per slot. Keys rotate on 401 or 429 and cooldowns survive restarts. The dashboard estimates costs by model, conversation and purpose. Set global, conversation and member daily limits in the [model guide](docs/guide/models.md).
- **Self-service and delegation.** Leaving a group, deleting one's own recent messages and public reminders have separate group switches. Limit `mod` by tool, mute duration and message age. `/help` and `/me` report available actions. Owners can respond privately to disabled self-service categories without receiving member text. Saving rules, personas and skills can flag missing switches.
- **MCP.** Tool list changes can trigger a refresh. Opt in per server to sync read-only resources into the knowledge base.

- **Members can ask to be muted themselves.** A group can let every member who may talk to the bot have it mute them for a while (a "mute me" game, a break someone asks for) without giving anyone moderator rights. It is off by default: set a limit under **Agent & RBAC → Memory & chats → Conversation → Members muting themselves** (up to 10 minutes, 1 hour or 1 day), or ask the bot as a moderator (*"let members mute themselves here, 10 minutes at most"*). The new tool `self_mute` has no target: it mutes the person who asked and nobody else, a longer request is shortened to the group's limit, owners and group admins are never muted, and lifting a mute still takes a moderator. See [Who may talk to the bot](docs/guide/access.md#members-muting-themselves).

### Changed

- Storage upgrades to schema `v10`. Existing grants retain their meaning. Back up the data directory before upgrading. Anthropic input tokens now include the full prompt, including cache reads and writes. Earlier totals are unchanged.
- More than 24 available tools trigger on-demand schema loading. Stable prompt prefixes support caching. Capable models can receive native structured output requests and PDFs. Media slots support backups.

- **A request the speaker may not make is declined as that.** When someone asks for an action they have no permission for in that conversation, the bot now says so in one sentence instead of giving another reason (that a tool is missing or away for the moment), also while it plays a persona or a game.

### Fixed

- Provider edits restore each masked key individually and reject stale or unmatched masks.

- **`@tgseek/sdk` and `create-tgseek-plugin` are on npm.** Version `2.2.0` of both was published on 2026-12-11, with provenance, so `bun create tgseek-plugin my-plugin` works. The release CI of `v0.6.4` could not publish them: it handed the package files to `npm publish` in a form npm reads as a GitHub repository. The workflow is fixed, and a maintainer can start it by hand to publish a version npm does not have yet.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example` pins the new image. If your deployment pins a tag, update `TGSEEK_VERSION` in `.env` before pulling and recreating the container.

```diff
-TGSEEK_VERSION=v0.6.4
+TGSEEK_VERSION=v0.6.5
```

## [v0.6.4] - 2026-12-11

Plugin SDK 2.2 ([roadmap](docs/roadmap.md), milestone `v0.6.4`): plugins can do real work, you decide where each one runs, and anyone can write one without the tgseek source.

### Added

- **`@tgseek/sdk` and `create-tgseek-plugin`.** The SDK is an npm package: type declarations, the `define*` helpers, a mock host for tests (`@tgseek/sdk/testing`) and the `tgseek-plugin` tool. `bun create tgseek-plugin my-plugin` starts a project from one of six templates (tool, tool with memory and a bundled skill, command and event, observer with model calls, knowledge importer, channel driver), each with tests. `tgseek-plugin build` writes the bundle and its manifest from `definePlugin`, so the two cannot disagree. Both packages are published by this repository's release CI with npm provenance, and no registry token is stored for it; they were first published on 2026-12-11, a few hours after this release (see the upgrade notes). See [Writing a plugin](docs/guide/writing-plugins.md).
- **What a plugin can do.** Slash commands (`api.command`), reading messages, joins, leaves and reactions (`api.on`), buttons under its messages, model calls on the `fast` slot within a daily token budget per plugin (`api.llm`, 200 000 tokens unless you set another number), recent history (`api.history`), the facts of a conversation (`api.memory`; a save is listed in the learning log and can be undone), bundled skills (`api.skill`), a web search backend and knowledge-base importers (`api.provide`). Every ability is a permission entry you approve.
- **A switch per conversation.** **Extensions → Installed → Runtime** shows where a plugin runs. A plugin that reads conversations is off everywhere until you switch it on in a conversation; every other plugin is on everywhere and can be switched off in single ones. A group moderator can ask the bot to do the same for their own group.
- **Slash commands on every platform.** `/help` lists what you may use in the conversation, `/me` shows your role and what the bot remembers about you, `/forget me` deletes it. Plugin commands appear next to them, and Telegram shows the list in its command menu (`channel-telegram` `2.3.0`). A command runs no model.
- **Sync sources for the knowledge base.** A plugin's importer pulls documents on a schedule (15 minutes to 7 days) into a folder of the knowledge base you choose; a document that is gone from the source is removed only after a run that read the whole source. The new official plugin [`kb-sync`](docs/guide/kb-sync.md) brings web pages or a sitemap, the documentation folder of a GitHub repository, and Notion pages.
- **`feed-watch`.** One official plugin for RSS / Atom feeds and GitHub releases, replacing `rss-watch` and `release-watch`; see [Feed watch](docs/guide/feed-watch.md).
- **Deprecated marketplace items.** An item can be marked as replaced by another. It keeps working; the console shows a badge and a link to the replacement.
- **Development mode** for plugin authors (off by default, with a banner while it is on): `tgseek-plugin dev` uploads each new build of an installed plugin with a token from the console. It is accepted only while the build asks for exactly the permissions you approved.
- **Generated reference.** `docs/reference/` lists the core tools, the runtime settings, the plugin permissions with limits and error codes, and the declarations of the SDK. `pnpm run docs:gen` writes it from the code and `pnpm run docs:check` fails when it is stale.
- **User guide**: [Plugins](docs/guide/plugins.md), [Writing a plugin](docs/guide/writing-plugins.md), [Knowledge sync](docs/guide/kb-sync.md) and [Feed watch](docs/guide/feed-watch.md).
- **Command palette.** Press `Ctrl K` (`⌘K` on a Mac), or `/` outside a text field, or the search box at the top of the sidebar (the search icon in the top bar on a narrow screen), to reach every page, tab and console action (appearance, language, the live log, sign out) by typing. It matches labels in both console languages and the route (`agent/memory`), ignores case, spaces and punctuation, accepts letters typed in order, and lists the last five commands while the box is empty. When nothing matches it says so and offers common places. `Ctrl` + `` ` `` opens and closes the live log from anywhere.
- **Undo instead of a confirmation** for deleting a memory or a rule (**Agent & RBAC → Memory**) and an entry of a person's profile: the entry disappears at once and the notice offers **Undo** for six seconds (with a countdown line that stops while the pointer or focus rests on it). The delete is sent when the window ends, when the console signs out, or when the page is closed. Retiring a lesson happens at once and **Undo** restores it. Deleting a whole profile, secrets, channels, providers and other changes that cannot be taken back still ask first.

### Changed

- **The Plugin SDK guide is rewritten** against the code, with a cookbook; the examples in `examples/plugins/` are replaced by the scaffold templates, which are built and tested with the core.
- **Risk tiers cover the new abilities.** Reading every message of a conversation makes a plugin `elevated`; commands, model calls, history, memory and the other new entries make it `standard`.
- **`api.http.getText` returns the response headers and accepts a vault secret** (`auth`), like `getJson`. An answer over the byte cap throws `ConnectorTooLargeError`.
- **Pages open with their data.** The Dashboard, Channels and Models pages show the last answers at once when opened again, and resting the pointer on their navigation link fetches them ahead; the page refreshes behind them as before. A request the same page or a prefetch already started is shared instead of sent twice.
- **Back and Forward return to where you were**: the browser's Back button restores the scroll position of the screen, also once a slow list has loaded. A link, a tab or a command still opens a screen at the top.
- **Motion with a direction.** A page enters from the side of the navigation it sits on, and a side sheet slides back out to the edge it came from when closed. Every animation is dropped when the system asks for reduced motion.
- **Fewer flashes.** Loading placeholders appear only when an answer takes longer than 300 ms.
- **Keyboard.** Tab strips use a roving tab index: `Tab` reaches the selected tab, `←` / `→` / `Home` / `End` move between tabs.
- **Touch and small targets.** Small icon buttons, switches, check boxes and pins take a larger hit area; on touch screens controls are 40 px high and small targets reach 44 px. Scrolling to the end of a sheet, menu or the log no longer scrolls the page behind it.
- **Optimistic pins.** Pinning a memory changes at once and changes back if the service refuses.
- **Empty search results** offer **Clear filters** (memories, marketplace, learning ledger); an empty memory list offers to add the first one.
- **Type and colour.** Headings break into balanced lines and running text avoids a lone last word; accent tints are mixed in OKLCH so every accent colour fades evenly; menu items follow the corner radius of their menu.

### Fixed

- Approving a learned fact that a memory already states by then no longer binds the entry to that memory, so undoing the entry cannot retire it.
- The daily budgets (learning, and a plugin's model budget) start at the real local midnight on the days the clocks change.
- Negative token counts reported by a provider no longer lower the usage a budget counts.

### API

- Plugins: `GET /api/plugins/<id>/runtime`, `PUT /api/plugins/<id>/scopes` (`{ scopeKey, enabled: true | false | null }`), `PUT /api/plugins/<id>/llm-budget` (`{ tokens: number | null }`). `GET /api/plugins` and `GET /api/marketplace` report `deprecated: { replacedBy }`.
- Sync sources: `GET|POST /api/kb-sources`, `PATCH|DELETE /api/kb-sources/<id>` (`?documents=1` also removes what the source delivered), `POST /api/kb-sources/<id>/run`.
- Development mode: `GET /api/plugin-dev`, `POST|DELETE /api/plugin-dev/token`, and `POST /api/dev/plugins/upload` (authenticated by the development token, served only while the mode is on).
- Runtime settings: `pluginDevMode` (default `false`); `search.backend` accepts `plugin` with `search.plugin` naming the plugin.
- New tool `plugin_scope` (`mod`): shows and changes which plugins are on in the conversation it is called in.
- Manifest: new `storage` entries `chat-history` and `memory`; new `automation` entries `observe:message`, `event:member`, `event:reaction`, `llm`, `provider:search`, `provider:kb-import`, `skills`, `learning-signal` and `command:<name>`. A plugin built with SDK `2.2` declares `minCoreVersion` `0.6.4`.

### Upgrade notes

- **`@tgseek/sdk` and `create-tgseek-plugin` reached npm a few hours after this release.** Version `2.2.0` of both was published on 2026-12-11; `bun create tgseek-plugin` works from then on. The service and the official plugins do not need the packages. `scripts/check-sdk-pack.sh` shows how to build both from a checkout of this repository instead.
- **Database schema `v9`**, applied on start: `plugin_scopes`, `kb_sources`, `kb_source_docs` and one column of `installed_plugins`. The step only adds. Back up `./data` first, as before any upgrade; an older image refuses a `v9` database.
- **Installed plugins keep working and stay on everywhere**: none of the plugins released before this version reads conversations. Update `channel-telegram` to `2.3.0` for the command menu.
- **`rss-watch` and `release-watch` are deprecated.** They keep running. To move to `feed-watch`, create the jobs again from its templates; a moved job starts with a fresh baseline ([steps](docs/guide/feed-watch.md#moving-from-rss-watch-and-release-watch)).
- **`/help`, `/me` and `/forget` are now commands of the bot** in every conversation it answers in. A message that starts with one of them is answered by the command and is not passed to the model.
- **A plugin's learning signal teaches nothing.** The roadmap outlined that such a report could lower a lesson's confidence or start the learning pass. It is stored as evidence you can read with the turn, and has no automatic effect.

### Testing

- `test/e2e-v064.test.ts` runs the real process with two plugins scaffolded from the templates and built with the SDK tool: the approval, a plugin that is on nowhere until a conversation is switched on, `/help` and a plugin command, observed messages, one metered model call that carries no tools and nothing of another group, the budget stop, a memory save that stays in its conversation and is undone, a bundled skill, and the development upload with its refusals.
- `test/sdk-package.test.ts` builds both npm packages into an empty project, scaffolds every template there and runs its type check, tests and build without the core repository.
- `test/official-plugins.test.ts` installs the built `kb-sync` and `feed-watch` bundles of the `plugins/` submodule into the real host and runs them against a local web server: a sitemap import, pages confirmed unchanged with a `304`, an update, a removal, and a feed report. It is skipped where the submodule is not checked out.
- `test/plugin-hardening.test.ts` pins what an independent review of the plugin runtime found: a tool keeps the name it was approved under, a redirect cannot leave the permitted hosts, a credential does not come back escaped or cut in half, a reply cannot be sent to another conversation, a kept storage handle and queued work follow the switch, a handler that never ends cannot keep a plugin from stopping, and a scheduled job is skipped where its plugin is off.
- Unit and integration tests for conversation switches, events, the command router, the `plugin_scope` tool, development uploads, deprecated items, sync sources, the model gateway for plugins, the runtime API and the providers.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.3
+TGSEEK_VERSION=v0.6.4
```

  The image tag only. Copy the line into your `.env` to run this version.

## [v0.6.3] - 2026-12-10

Streaming, Search & Onboarding ([roadmap](docs/roadmap.md), milestone `v0.6.3`): answers appear while they are written, the bot keeps listening to a member after answering them, it can search the web with cited sources, new installations are guided to the point where members can talk to the bot, and what the bot says on its own comes in the language of the chat. There is no database migration (the schema stays `v8`); of the configuration files only the image tag in `.env.example` changes.

### Added

- **Answers stream.** In a private chat the answer appears as a draft that grows while the model writes (at most every 250 ms). In a group the "thinking" message is edited instead (at most every 1.5 seconds, and only after 80 or more new characters). A platform that can do neither keeps the typing indicator and sends the finished reply. Unfinished Markdown is closed before each frame, a preview stays below the platform's message limit, and the final reply replaces the draft (if it cannot replace the group message, it is sent as a new message and the old one is deleted). A preview leaves out an unfinished last word and any ending that may be the beginning of a protected value (a registered secret, a configured sensitive value, an address written with separators); it appears once the following text shows it was not that value. While tools run, the preview shows one short status line ("Searching the web…", "Reading a page…", "Checking memory…"); it comes from a fixed label on each tool, never from the tool's arguments. Streaming works with the `openai`, `openai-responses`, `anthropic` and `gemini` protocols. A model or gateway that refuses a streaming request is asked again in one piece, and the refusal is remembered for 7 days.
- **Stopping an answer.** When a reader stops a draft on the platform (the stop button, from `channel-telegram` `2.2.0`), generation ends and what was written so far is sent as the reply, unless that text claims a completed action although no tool ran (then it is not kept as the reply). It is stored in the conversation, the turn is recorded as stopped, and no error notice follows.
- **The bot keeps listening after it answered.** New engagement mode `followup`, now the default in groups: after the bot answered a member, that member's next messages in the same conversation and thread get an answer without a mention for 3 minutes (30 to 900 seconds). The window closes when another member speaks, when the member replies to or mentions someone else, or after three follow-ups in a row without an address (only addressing the bot starts a new count; answers that arrive late do not). Media without text does not count. `strict` keeps the earlier behaviour (mention, reply to the bot, wake keyword, random remark). The rules are fixed in code; no model decides. Set it per conversation in the console (**Agent & RBAC → Memory & chats →** pick the conversation **→ Conversation**) or with `mod_config_chat`. A random remark now runs with no tools at all, and an unasked turn (random remark or follow-up) fails silently: no rate-limit notice, no queue reaction, no error notice.
- **Web search.** The new tool `web_search` (query, optional freshness, site and count) searches through a service you run or pay for: SearXNG, Brave Search or Tavily, or through the chat model's own search where its provider offers one (Anthropic, OpenAI Responses, Gemini). Set it up in **System & Security → Web search**: mode (`off` by default, `auto`, `native`, `backend`), the service, its address, the API key (a vault secret released to `tool:web_search`), results per search and who may search (everyone who may talk to the bot, or owners only). The tool is hidden while search is off or cannot run. It is limited to 10 searches per minute per chat, the query is scrubbed of private data and cut to 400 characters, and results are numbered and handed to the model as untrusted data. Services are reached under the web egress rule, so with a proxy configured they fail closed. The page shows what a search would use right now, and **Test search** runs one real search without counting against any chat. The switch for a SearXNG on a private network covers only an address that really is private; a public address gets the normal public-address check and proxy policy. A `site` filter that names a protected value is dropped, **Test search** masks secrets in every result field, and set-up problems reported by a channel are masked like log lines.
- **Cited sources.** An answer that relied on a search or a fetched page ends with the sources actually used, as a numbered list of links, and marks the statements with `[n]`. Platforms that show plain text now get a link as `title (https://…)` instead of losing its address.
- **Reading a page, better.** `web_fetch_clean` pulls the main content of a page (article, then main area, then the densest text; menus and link lists are dropped), returns it in pages (`offset`, `maxChars`, with `totalChars` and `nextOffset`) and keeps a ten-minute cache per address and per route (a page fetched directly is not handed out when a proxy is in use, and the other way round). Everyone who may talk to the bot can use it, under the same direct-access and proxy rules as before. Because it is open to everyone with Chat, the fetcher now connects to the address that passed the public-address check (the name is resolved once per hop; the request carries the page's own host name in the `Host` header and the TLS handshake), so a name that resolves differently a moment later cannot lead to a private address. With a proxy that resolves names itself (`socks5h`) nothing changes. PDF links and pages that need JavaScript are still not supported.
- **Who may talk to the bot: one choice per group.** Owners only, group admins, or everyone. It sets only the **Chat** permission of the **Group admins** and **Everyone** roles; other permissions and per-person rules stay. A rule that gives group admins **Chat** for every conversation (scope `global`) opens every group to its admins; the per-group choice cannot take that away, and the console shows what authorization honours. It is offered in three places:
  - A member without **Chat** who mentions or replies to the bot in a group gets one short notice per group every six hours ("not enabled for members here yet"), and the owners get a private message with three buttons: everyone, group admins only, keep it closed. A button makes exactly the same change as the console's choice, so "keep it closed" really takes **Chat** away from both roles, and it is remembered so the owners are not asked again. Nothing the member wrote is passed on to the owner. Direct messages from strangers are still dropped before anything is stored.
  - The notice that the bot was added to a group carries the same buttons while the group is not open yet, and is now also sent when an owner added the bot.
  - The **Dashboard** checklist has two new steps: **Decide who may talk to the bot** (per group, saved at once) and **Send a test message** to every owner's private chat.
- **Health hints.** The **Dashboard** card **Worth a look** (and `sys_status`, as `hints`) points out: the bot is in groups, none is open to members or admins and at least one of them is still undecided (a group an owner chose to keep closed does not count), a chat model is set but nothing is assigned to Digest, web search is off or cannot run, and a channel reports a set-up problem. Channel plugins report problems through `reportStatus({ problems })`; `channel-telegram` `2.2.0` reports `group_privacy` when group privacy mode stops the bot from reading group messages.
- **Notices in the language of the chat.** Everything the bot posts on its own (pairing, errors, status lines, rate limits, goal headers, verification, access and learning notices) and the error messages the console shows exist in Simplified Chinese and English. A conversation gets its own notice language or the default (**System & Security → General → Default notice language**, `defaultLocale`, `zh-CN` unless the first-run setup was done in English). The console sends its own language with every request, so API errors come back in it. Join-verification questions are generated in the chat's language. The language of answers is still decided by the person's message and the persona. Model-facing text stays English.

### Changed

- **Groups default to `followup`.** A group where the bot answered a member now hears that member's next messages. Set a conversation to `strict` to get the earlier behaviour.
- **A member who mentions the bot in a closed group is told** (once every six hours) instead of being ignored in silence; owners are asked what to do.
- **`web_fetch_clean` needs the Chat capability** (it was Tasks) and is hidden from a caller the direct-access rule would refuse.
- **The slot time-out is the longest silence between chunks** of a streamed answer; a turn keeps its one overall time limit.
- **Fallback while streaming.** Before the first text arrives the chain fails over as before. After that there is no silent switch to another model: the preview is reset and replaced by the result of the retry or by an error notice.
- **The "model unavailable" and "timed out" notices and the other fixed texts** are no longer always Chinese: they follow the conversation's notice language.
- **Web links on plain-text platforms** keep their address (see Cited sources).
- **Web search by the model's own provider** is made as a side request of the tool, not inside the chat turn, so one tool, one permission check, one rate limit and one untrusted-data frame cover every provider. Usage is recorded under the new purpose `search`.

### API

- Onboarding: `GET /api/onboarding` (`access`, `hints`, `testMessage`), `PUT /api/onboarding/access` (`scopeKey`, `access`: `owner`, `chat_admin` or `everyone`), `POST /api/onboarding/test-message` (`409 NO_OWNER` without a paired owner).
- Search: `GET /api/search/status` (`mode`, `provider`, `problem?`; problem codes `no_backend`, `no_address`, `no_key`, `no_vault`, `no_chat_model`, `no_native_search`, `native_unknown`, `nothing_available`), `POST /api/search/test` (`{ query }`).
- Conversation: `GET|PUT /api/chats/<scopeKey>/conversation` (`engagement`, `followupWindowSec`, `locale`, `streaming`).
- Settings: `search` (`mode`, `backend`, `baseUrl`, `allowPrivateNetwork`, `secret`, `maxResults`, `access`), `defaultLocale`. The console sends `X-Tgseek-Locale` with every call.
- Tools: new `web_search`; `web_fetch_clean` gains `offset` and `maxChars`; `mod_config_chat` gains `engagement`, `followupWindowSec`, `locale` and `streaming`; `sys_status` returns `hints`.
- Channel drivers (`@tgseek/sdk`): `sendDraft` may resolve `"stopped"` besides `true` and `false` (older cores read it as shown, older plugins keep returning `true`); `reportStatus({ problems: [{ code, message }] })`; a channel that shows plain text gets link addresses appended by the core.
- Usage purpose `search`.

### Upgrade notes

- **No database migration.** The schema stays `v8`. The only configuration change is the image tag in `.env.example`.
- **Answers stream by default.** A conversation can turn it off (**Conversation → How answers appear**); the "thinking" message still shows.
- **Groups use `followup`.** If members now get answers they did not ask for, set the conversation to `strict`, or shorten the window.
- **Web search is off until you set it up.** The **Dashboard** reminds you. The key of Brave or Tavily goes into the credential vault first and must be released to `tool:web_search`. A SearXNG instance needs `json` under `search.formats` in its `settings.yml`, and on a private network the switch **SearXNG is on a private network**.
- **`web_fetch_clean` is open to everyone who may talk to the bot**, subject to **Who may fetch directly without a proxy** and the proxy rules.
- **Check who may talk in your groups.** A group the bot is already in that nobody opened still answers only owners; the **Dashboard** now shows it, and members who mention the bot there trigger the notice to the owners.
- **For the stop button and the group-privacy hint on Telegram,** update `channel-telegram` to `2.2.0` in **Extensions**; with an older version streaming works and the stop button just does not end generation.

### Testing

- `test/e2e-v063.test.ts` runs the real process with a loopback channel (drafts, edits, buttons), a scripted streaming model and a scripted SearXNG: hints and the test message, several draft frames in a private chat, the notice in a closed group with the owner's buttons (the same notice in English for an English chat, a stranger's direct message dropped), edits of the placeholder in a group, a follow-up answered without a mention and ended by another member, strict mode, a group question answered from a web search with numbered sources and a status line, stopping a draft and keeping the partial reply, a model that refuses streaming, streaming switched off for one chat, no secret in any request, a clean shutdown.
- Unit and integration tests for the streaming gateway, partial Markdown, the reply stream, engagement, web search, onboarding, the dictionaries (same keys in both languages, every key used) and the notices, plus additions to the inbound, web, task and format tests. A lint test forbids Chinese literals in `src/` outside `src/i18n/`.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.2
+TGSEEK_VERSION=v0.6.3
```

## [v0.6.2] - 2026-12-10

Learning & Evolution ([roadmap](docs/roadmap.md), milestone `v0.6.2`): the bot learns from how its answers land, uses what it learned in later turns, and shows every learned change with its evidence and an undo. The database moves to schema `v8` on first start (additive; see Upgrade notes).

### Added

- **The bot notices how a turn went.** Every turn gets an outcome: whether it worked, which tools ran and failed, whether the person corrected it in their next message, asked the same thing again, or reacted to the reply. A 👍 or 👎 on the bot's reply counts as feedback, but only from the person the reply was for, or from an owner. There are no feedback buttons and no commands to learn.
- **Lessons.** A correction ("no, use bullet points"), an explicit request ("remember to always check the staging log first") or a task that needed several tools is reviewed in the background, and what is worth keeping becomes a *lesson*: one sentence about how to work or how to answer someone. The few lessons that fit a message are added to the prompt of later turns. A lesson that keeps getting corrected loses confidence and is retired; a retired lesson can be restored for 90 days.
- **Who may teach what is fixed in code.** An owner's lessons can apply everywhere. A moderator's lessons apply to that conversation. A member can only teach the bot how to answer *them* in that conversation: it reaches no other member, no other chat and never the owner's global lessons. Goals, background tasks, scheduled jobs and anything read from a web page, a file or a tool teach nothing; a sentence copied from a tool result, or one that reads like an instruction about the bot's rules, permissions or secrets, is refused.
- **Skills that write and retire themselves.** When the owner asks for the same multi-step task a second time (five or more tool calls, no error, not corrected), the bot drafts a skill from the two runs and says so. A skill that was corrected proposes a revision of itself. A skill nobody used for 90 days, or that keeps failing, is switched off with a notice. Nothing is deleted. When there are more skills than fit the prompt, the ones relevant to the message and with the better track record are listed.
- **Owner preferences that evolve.** When the owner corrects the same thing twice, the bot proposes one line for the owner preferences of the persona and asks first. Identity and rules are never changed by the bot.
- **A ledger of everything learned, with undo.** **Agent & RBAC → Learning** lists every learned change (a fact, a profile entry, a lesson, a skill change, an owner preference) with where it came from and what it rests on, what waits for approval, and an **Undo** for each. Lessons can be added, edited, retired and restored there. Items that need confirmation are sent to the owner's chat at once with approve and discard buttons; once a week the owner gets a "what I learned" summary with an undo button per item.
- **Controls.** A mode per kind of learning (facts, lessons, owner preferences, skills: automatic, ask first, off), a switch per conversation (**Agent & RBAC → Memory & chats**), and a daily token budget for learning (`learningDailyTokens`, default 200 000). When the budget is used up, learning pauses until the next day and the owner is told once; replies are not affected.
- **Weekly figures.** The dashboard card **Learning this week** shows the last 7 days against the 7 before, and the share of corrected answers for eight weeks: turns, corrected and repeated requests, failed turns and tool errors, turns that used a lesson or a skill, what was learned, retired and undone, and the tokens learning used.
- **Reactions from four platforms.** The official `channel-telegram`, `channel-discord`, `channel-slack` and `channel-feishu` plugins (`v2.1.0`, core ≥ `0.6.2`) report reactions on the bot's replies. Telegram needs the bot to be an administrator in groups; Slack and Feishu need one more event subscription and permission (see the channel pages of the user guide); Discord needs nothing.

### Changed

- **Reflection reads evidence per source.** The daily review (and an early one, when a conversation ran into trouble and then fell quiet) looks at the owner's records, each conversation's moderators and each member separately, so one person's corrections never shape what is kept for another. It can rewrite, merge and retire lessons instead of only appending to a file.
- **`LESSONS.md` mirrors the lessons.** `global/LESSONS.md` now lists the global lessons and is rewritten when they change; editing the file adds or retires lessons. Its tail is no longer pasted into prompts: lessons are picked per message.
- **The per-turn memory call also notices corrections and praise** of the previous answer, for every caller. The heavier review runs only when there is something to learn from (a correction, a success after a failure, three or more tool calls, a request to remember), so most turns cost nothing extra.
- **Setting renamed.** *Extract memories after conversations* (`autoExtractEnabled`) became **Facts and profiles**: automatic, ask first, or off (`factLearningMode`). An installation that had it switched off stays off.
- The skill learning mode (`learningMode`) gains `off`: the bot then proposes no skill by itself; a skill the owner asks for explicitly is still drafted for approval.

### API

- Learning: `GET /api/learning/overview`, `GET /api/learning/events` (filters `status`, `kind`, `scope`, `before`, `limit`), `POST /api/learning/events/<id>/approve|reject|undo` (`409` when the entry is not in a state for it), `GET|POST /api/learning/lessons`, `PUT|DELETE /api/learning/lessons/<id>`, `POST /api/learning/lessons/<id>/restore`, `GET|PUT /api/learning/chat?scope=`.
- Settings: `factLearningMode`, `lessonLearningMode`, `preferenceLearningMode`, `learningDailyTokens`, `learningWeeklySummary`; `learningMode` accepts `off`. `autoExtractEnabled` is still accepted and mapped.
- `POST /api/agent/reflect` reports `lessonsUpdated`, `lessonsRetired`, `pending`, `preferences` and `groups` as well.
- Channel drivers (`@tgseek/sdk`): the optional inbound event `{ type: "reaction", reaction: InboundReaction }` and the limits `MAX_REACTIONS_PER_EVENT`, `MAX_REACTION_CHARS`.
- Usage purposes: `learning` (the review after a turn, reflection, skill drafting, episode summaries) next to `extract`.

### Upgrade notes

- **Schema `v8`** is applied on first start and is additive; a database opened by this version cannot be opened by an older one, so back up `<DATA_DIR>` first if you may need to go back.
- **Existing `LESSONS.md` lines become lessons.** On first start the bullet lines of `global/LESSONS.md` are taken over as global lessons (the file gets its new layout the next time a lesson changes). Check **Agent & RBAC → Learning → Lessons** afterwards and retire what no longer applies.
- **To receive reactions**, update the four channel plugins to `v2.1.0` in **Extensions**, then follow the platform steps in the user guide (Telegram: make the bot a group administrator; Slack: scope `reactions:read` and the `reaction_added` / `reaction_removed` events, then reinstall the app; Feishu: the two reaction events and a new app version). Without them everything else still works; the bot then learns from corrections in text only.
- Learning adds background model calls only on a signal and stays within `learningDailyTokens`. Set a mode to **Ask first** or **Off** under **System & Security → General → Self-learning & evolution** if you prefer to approve changes.

### Testing

- `test/e2e-v062.test.ts` runs the real process against scripted models: an owner's correction becomes a lesson and reaches the next similar turn; a member's correction changes only the answers to that member in that group; reactions count only from the person the reply was for or an owner; a skill is drafted after the second similar five-step task, with its evidence, and not after the first; undo and restore; an instruction in a fetched page does not become a lesson; learning stops at its budget while replies go on.
- Unit tests for the learning modules (origin and reach, text screening, the ledger, lessons, the pipeline, the skill lifecycle, owner preferences, reflection, the API) and the `v7` → `v8` migration.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.1
+TGSEEK_VERSION=v0.6.2
```

## [v0.6.1] - 2026-12-10

Layered Memory & Knowledge ([roadmap](docs/roadmap.md), milestone `v0.6.1`): the bot keeps what it learns in layers with clear owners, forgets nothing silently, can look up its own earlier work, and answers from documents with their sources. The database moves to schema `v7` on first start (additive; see Upgrade notes).

### Added

- **A profile per person.** What someone says about themselves is kept for that person: how to address and answer them (name, language, tone, length) follows them into every group on the same channel, everything else stays in their own direct chat. Nobody else's turn ever receives it. People can ask the bot what it knows about them and to forget it (`memory_profile`); the console lists profiles under **Agent → Memory → People**.
- **Nothing is forgotten silently.** A memory that is replaced by a newer fact, merged, pushed out at the cap or archived after half a year without use is *retired*: it leaves recall but stays restorable for 30 days (**Agent & RBAC → Memory & chats → Retired (n)**, **Restore**). When a new fact is close to existing ones, a model decides whether to add it, fold it into an existing memory, replace the old one or skip it, within limits the code enforces: never a pinned memory, never a rule unless the speaker may set rules, never a memory about somebody else.
- **Recall that knows when to stay quiet.** Memories are added to a prompt only when they are about the message: shared words must pass a floor, and with an embedding model the similarity must pass a floor measured for that model on your own data. An unrelated question gets no memories instead of the five most recent. Every memory shows where it came from and how often it was used.
- **Standing notes.** Each conversation gets a short `MEMORY.md` written from its memories and refreshed nightly when they change; a note you write yourself is never overwritten. The owner's `USER.md` and the latest lessons in `LESSONS.md` are read on every turn where they apply.
- **Episodes: the bot can look up its own earlier work.** When a conversation goes quiet for half an hour (or after 12 turns) a record is written: what was asked, which tools ran, the result and how it ended. `session_search` finds them later ("what did you find when you checked the server last week?") and can show the steps. A person sees only their own records; an owner can clear a conversation's records and anyone can delete their own (`session_forget`). **Agent & RBAC → Memory & chats → Sessions → Work records** lists them, with **Record now**. Setting `episodeMode`: `summary` (default: one cheap model call per stretch that did real work), `outline` (no model) or `off`.
- **History search for every member.** `chat_history_search` finds earlier messages of the conversation by keyword and returns snippets with links. Listing by time or person and exporting stay with moderators and owners.
- **Knowledge base with import, search and sources.**
  - Import Markdown, text, HTML, CSV, JSON, DOCX and PDF files (up to 8 MiB) or a web page, in the console (**Agent → Memory → Knowledge**) or by sending the bot a file or link (`kb_import`, moderators and owners in a group, anyone in their own direct chat). Everything is stored as Markdown you can read and edit. A PDF is transcribed by a model that reads PDF files; without one the import says so.
  - Documents are split into passages and searched by words and, with an embedding model, by meaning. Questions get the relevant passages automatically (`kbAutoRetrieve`), and answers cite them: the reply ends with the list of sources.
  - **Strict mode** per conversation: answer only from the knowledge base and say so when it is not covered, for FAQ and support groups.
  - **Sharing.** The owner can make a document or folder of the global knowledge base readable in chosen conversations (`kb_share`, or the console); it stays read-only there.
  - The console shows each document's status, its passages, how much is embedded, a reindex button and a test box that shows what a question would retrieve, with scores.
- **Two optional model slots.** `fast` for cheap background work (memory extraction and decisions, episode summaries) and `agent` for background tasks and goals. Left empty, they are answered by `digest` → `guard` → `chat` and `planner` → `chat`, so one model is still enough. Every slot except `chat` can be cleared. The dashboard shows model use by purpose (chat, memory extraction, compaction, learning, digests, goals, background tasks, jobs, imports).
- **Retired extensions are pointed out.** When an official plugin or skill you installed from the marketplace is no longer maintained, the Extensions page says so on its card (with what replaces it, if anything) and suggests uninstalling it. It keeps working until you do; it can no longer be installed from the marketplace. A plugin you uploaded yourself, or one from a source you added, is never marked.

- **Ordered fallback chain.** **Models → Fallback chain → Configure** in manual mode builds a chain of up to five models: add, remove and reorder them; requests try them from the top. Each model new to the chain is probed before the chain is saved, and if one fails nothing changes; reordering or removing needs no probe. The card lists the chain in order. Auto discovery, Off, the training-data policy and cooldowns work as before. `sys_fallback_manage` accepts `models` (an ordered list) beside the single `providerId` / `modelId`.
- **Egress latency test.** **System & Security → Network egress → Active egress → Test latency** measures the saved settings: one request through the proxy and, when some traffic may go direct, one direct request, to the fixed target `www.cloudflare.com`. It shows the round trip, the Cloudflare location, WARP, and a warning when the proxy leaves from the server's own address. An unusable proxy is reported as such; nothing is sent around it. With unsaved edits in the form the console says so instead of testing.

### Changed

- **Learning from conversations works with a single model.** Post-turn extraction now runs on the `fast` slot or its stand-in, so an installation with only a chat model learns too. This costs one small model call per answered turn (and a second one when similar memories exist). Turn it off with **System → General → Self-learning & evolution → Extract memories after conversations**, or assign a cheap model to `fast`.
- **A member can no longer set a group rule by saying it.** Rules are learned only from an owner, a moderator, or a person in their own direct chat. A rule the owner states in their own direct chat is proposed with **Pin** / **Discard** buttons and applies everywhere once pinned.
- **Nightly consolidation retires instead of deleting**, never merges memories about different people, and leaves the owner's global rules alone apart from removing exact unpinned duplicates.
- **Knowledge-base limits**: a document may be 1 MiB (was 128 KiB) and a conversation may hold 2 000 files (was 200); a note written by the bot with `kb_write` stays at 128 KiB. An installation indexes up to 50 000 passages (`kbMaxChunks`).
- **The model reads English** in memory extraction and maintenance, episodes, the daily reflection and digests as well; what they write is in the language of the chat.
- A text slot whose provider is switched off is answered by its stand-in, like an empty one.
- **"Done" is checked after a lookup too.** A reply that says the bot did something ("I've banned him") although the turn only looked things up is sent back to the model once, like a reply with no tool call at all. A reply that reports what the lookup found is left alone.
- The official marketplace no longer offers `chat-notes`, `web-toolkit` and the four skill packs (`code-review`, `daily-briefing`, `log-triage`, `tech-translator`); installed copies keep working and are marked **No longer maintained**.
- **Agent & RBAC → Memory & chats**: the view switcher stays on one line in both languages (Memories / Knowledge / Sessions, 结构化记忆 / 知识库 / 会话记录); the full name is in the tooltip.
- **Provider / model names and long ids stay on one line** in tables and cards (slots, usage, fallback card and cooldowns, dashboard, playground result, provider catalogs, permission subjects and chats, job templates, secrets, background task ids, MCP tools), shortened with an ellipsis and shown in full on hover, instead of breaking after the slash.

### Fixed

- The runtime snapshot listed global knowledge-base files that `kb_read` then refused; it now lists only what the conversation may read.
- Memories saved before an embedding model was assigned could wait up to ten minutes for their vectors; they are indexed as soon as the model appears.
- Two placeholders the model could see were still Chinese (an empty user message, images a non-vision model cannot view).
- **A late message could vanish from a long conversation.** A message delivered late with an older platform timestamp (a retried webhook, a slow relay) sorted before the point the conversation's summary had reached, so the bot neither saw it nor summarized it. Such a message is now placed right after that point: it is shown, and the next summary takes it in.
- **Confirmation dialogs closed on no answer.** Since v0.5.9 every confirmation in the Web Admin (deleting a goal, job, memory, secret, provider and the like, discarding unsaved edits, leaving a page with unsaved edits) stayed on screen after **Cancel** or the confirm button, although the choice itself was carried out. The dialog now closes on either answer.

### API

- Slots: `fast` and `agent` in `PUT /api/llm/slots/<slot>`; `DELETE /api/llm/slots/<slot>` for every slot except `chat`; `GET /api/providers` adds `serving` (the slot answering for each text slot).
- `GET /api/overview`: usage summaries add `byPurpose`.
- Memory: `GET /api/memories/people` (a person whose entries are all retired is listed too, with `entries: 0` and a `retired` count), `GET|DELETE /api/memories/profile?scope=`, `GET /api/memories/retired?scope=`, `POST /api/memories/restore`; memory rows add `source`, `confidence`, `useCount`, `lastUsedAt`, `visibility` and the retirement fields; `GET /api/memories/scopes` adds `retired` and no longer lists profiles.
- Episodes: `GET /api/episodes?scope=` (each record carries `callerName` when the bot knows the caller's name), `GET /api/episodes/scopes`, `POST /api/episodes/sweep`, `DELETE /api/episodes/<id>?scope=`, `DELETE /api/episodes?scope=[&callerId=]`.
- Knowledge base: `GET /api/kb/overview`, `GET /api/kb/documents?scope=`, `GET /api/kb/chunks?scope=&path=`, `POST /api/kb/reindex`, `POST /api/kb/import?scope=&filename=` (raw file body, up to 8 MiB), `POST /api/kb/import-url`, `POST /api/kb/search`, `GET|POST|DELETE /api/kb/bindings`, `GET|PUT /api/kb/chat?scope=`.
- `GET /api/plugins` and `GET /api/skills` items add `retired` (`null` or `{ reason, replacedBy? }`); installing a retired marketplace item answers `410` with `code: "ITEM_RETIRED"`.
- Settings: `episodeMode`, `kbAutoRetrieve`, `kbMaxChunks`.
- Tools: `memory_profile`, `session_search`, `session_forget`, `chat_history_search`, `kb_import`, `kb_share`; `kb_search` returns passages with citation marks.
- `PUT /api/llm/fallback` with `mode: "manual"` accepts `chain`, an ordered list of `{ providerId, modelId }` (1–5, no repeats); only models new to the manual chain are probed, and a failed probe answers `400` naming the model. The single `providerId` / `modelId` form still works.
- `POST /api/proxy/test` (empty body) measures the saved egress routes and returns `{ test: { testedAt, generation, proxy, direct, directDomains } }`. It takes no target and never returns the proxy address or password.

### Upgrade notes

- **Schema `v7`** is applied on first start and is additive; a database opened by this version cannot be opened by an older one, so back up `<DATA_DIR>` first if you may need to go back.
- **Model use in the background grows a little**: automatic memory (one small call per answered turn) and episode summaries (one per stretch of real work) now run even when only a chat model is configured. Both have switches in **System → General → Self-learning & evolution**, and both use the `fast` slot when you assign one.
- The knowledge-base index is built from the existing files on first start; with an embedding model assigned, their passages are embedded in the background.

### Testing

- `test/e2e-v061.test.ts` runs the real process against scripted models: slot stand-ins, a preference that follows a person into a group, a private fact that does not, a superseded fact, an empty recall, an episode found by its owner and hidden from others, Markdown and PDF import, a cited answer, strict mode and global document sharing.
- `pnpm run test:ui-e2e` walks the new views (people, retired memories, work records, knowledge-base import, search test, sharing, answer mode, the notice for extensions that are no longer maintained) at three widths, and checks that a confirmation dialog and a drawer discard prompt close on either answer, that the memory switcher stays on one row in both languages, the fallback chain card and drawer, and the latency test's unsaved-edit notice.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.6.0
+TGSEEK_VERSION=v0.6.1
```

## [v0.6.0] - 2026-12-10

Foundation milestone of the `v0.6` line ([roadmap](docs/roadmap.md)): the agent remembers what its tools returned, a turn carries a bounded amount of conversation, slow turns end properly, and the model reads English.

### Added

- **Session transcript.** Every turn is recorded with its tool calls and results (`session_events`, kept 30 days like messages). A follow-up such as "what was the second one again?" is answered from the earlier result instead of calling the tool again. Tool results are private to the caller's lane: another member of the same group never receives them, they are not replayed to someone who has lost the ownership or capability they were fetched with, and anonymous group admins (whom the platform does not tell apart) get no replay at all. Goal runs, background tasks and agent jobs record their own lanes. **Agent → Memory & chats → Sessions** shows the transcript read-only.
- **Context budget.** A turn carries a bounded amount of conversation: `compact` (about 8 000 tokens), `balanced` (24 000, default) or `generous` (64 000), never more than half of the chat model's context window. Set it in **System → General → Budgets & limits**, or per conversation from **Agent → Memory & chats**. Models gain a context window and an output limit, filled from the provider's model listing where available and editable in the model form; the token estimate calibrates itself per model from the counts providers report.
- **Compaction.** When the backlog outgrows the budget, older talk is folded into a structured summary (Topics, Decisions, Open, People) before the turn, in the background after a turn, and nightly for active conversations. Durable facts are saved to the conversation's memory before they are folded away. A request the provider refuses as too large is retried once on half the budget; inside a tool loop the gathered tool results are shortened and the call is retried once.
- **Reply time limit** (`chatTurnTimeoutSec`, 60–900 s, default 180, **System → General → Budgets & limits**). At 80 % a turn that is still using tools hands the rest of the work to a background task when the caller may start one, or wraps up with what it has. Running out of time answers with a timeout notice instead of "model unavailable".
- **Read-only tool calls of one model response run together** (up to four at a time), so look-ups no longer queue behind each other.
- **Feedback instead of silence.** A rate-limited caller is told once per window and a full queue answers with a reaction (where the platform has reactions).
- **Documentation.** A user guide (`docs/guide/`): getting started, one page per channel, browser automation through MCP, troubleshooting. `pnpm run docs:check` verifies version stamps, links and the pairing of English and Chinese pages.
- **Prompt evaluation** (`pnpm run eval:prompts`): an opt-in scorecard that runs reply-language, claimed-action, refusal and follow-up scenarios against real models configured with `EVAL_*` variables.

### Changed

- **The model reads English.** The system prompt, the runtime snapshot, loop notices, annotations and every tool description, argument note, error and result text are English; the model is told to reply in the language of the user's latest message unless the persona says otherwise. Notices the bot itself posts (errors, pairing, verification) and the prompts of digests, scheduled jobs, goals and memory maintenance are unchanged for now.
- **Prompt order for provider caches**: persona, format, security and ground rules first; then the environment, skills catalog and owner rules; then the runtime snapshot, summary and memories. The current time moved to the end of the final user turn.
- The rolling summary that was rewritten every 40 messages is replaced by compaction; existing summaries are kept and extended.
- Summaries, consolidation and digests fall back to the `chat` model when no `digest` model is set, and goals, agent jobs and playbook triage when no `planner` model is set, instead of failing.
- The claimed-action guard (a reply that says "done" although no tool ran) also recognises English and Japanese.
- `kb_write` in a group now needs `mod` (or ownership); members still write notes in their own direct chat.
- Starting a background task needs `task`, `code` or ownership; `chat` alone can still list and cancel tasks.
- `manage_background_task` shows a task's instruction and step log only to whoever started it and to an owner; other members of the conversation see its status, title and posted result.
- A tool call is no longer started after its turn has ended (time limit, shutdown or a cancelled preview), and calls left over when the time is nearly up are answered as not run.
- Free fallback models that train on requests are no longer picked unless allowed (`allowTraining` now defaults to off).
- On Linux the owner sandbox refuses to run without the Landlock launcher instead of falling back to an unconfined shell.
- MCP: a server's read-only hint no longer enables a tool by itself — new tools wait for approval unless the server is marked trusted (existing servers keep the read-only tools they had); dead stdio, SSE and HTTP sessions show as errors and reconnect with backoff.
- Agent jobs honour `chatMaxIterations`, correction traces honour `reflectionEnabled`, and the image fetcher's error now lists GIF.

### Upgrade notes

- The database moves to schema `v6` on first start (additive; the migration needs no action). A `v6` database cannot be opened by an older release.
- Operators who had turned on training models for the free fallback chain must turn the switch on again.
- New MCP tools that a server marks read-only are no longer offered automatically: approve them in **Extensions → MCP**, or mark the server trusted.
- A persona that relied on the Chinese system prompt for its tone still applies as written; to pin the reply language, say so in the persona ("Always reply in Chinese").
- Messages stored by earlier versions keep their Chinese forward tags; they are still read.

### API

- `GET /api/sessions` lists conversations with a transcript; `GET /api/sessions?scope=<scopeKey>&limit=&before=` pages through one conversation's turns.
- `GET|PUT /api/chats/<scopeKey>/context` reads and sets a conversation's context budget (`null` follows the global setting).
- `GET|PUT /api/settings` carry `contextBudget` and `chatTurnTimeoutSec`.
- Model rows of `GET /api/providers/<id>/models` carry `contextWindow`, `maxOutputTokens` and `tokenRatio`; `POST` accepts the first two.
- `PUT /api/mcp/servers/:id/tools/:tool` accepts `read`; MCP servers carry `trusted`.
- A chat purge also reports deleted `sessionEvents`.

### Testing

- `test/e2e-v060.test.ts`: the real process with a scripted model, covering the transcript follow-up, lane privacy in a group, compaction, the overflow retry and a slow tool handed to a background task.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.9
+TGSEEK_VERSION=v0.6.0
```

## [v0.5.9] - 2026-12-09

### Changed

- **Unsaved edits are never dropped silently in the Web Admin.** Drawers and inline editors (persona, knowledge base, rolling summaries, System settings, account) ask before `Escape`, the backdrop, the close button, another section or tab, sign-out or closing the page discards an edit; a drawer cannot be dismissed while it saves. Focus moves into a drawer or dialog, stays there on `Tab` and returns to the control that opened it; a destructive confirmation starts on **Cancel**.
- **Form errors where they happen.** A wrong value shows its message under the field (ids already taken or reserved, addresses, header names, `.md` paths, number ranges); plugin settings check whole numbers and limits instead of truncating, and invalid JSON can no longer be saved. Service errors appear in the interface language (wrong password or code, too many attempts, weak password, invalid field).
- **Edits send only what changed.** System settings save each form separately and send only changed fields, so a value changed in chat meanwhile is not overwritten; a goal edit no longer writes back redacted text.
- **Clearer status everywhere.** Enum values (risk tiers, protocols, log levels, secret kinds, job kinds) show as names; cron schedules read as text with the expression and the server time zone beside them; goal cadences say "every day"; delete buttons are red again; English texts use singular and plural forms. A failed load shows the error with **Retry** instead of an empty list.
- **Feedback and accessibility.** At most four toasts, repeated messages shown once, errors announced at once and kept longer, a close button, paused while hovered or focused, at the top on phones. A skip link, visible focus on every control, Windows high-contrast support, and form hints no longer read out as part of a field's name. The sidebar dot turns red while the service is unreachable and recovers on its own. Polling pauses while the tab is hidden.
- **Live log terminal.** Text in a line can be selected (the time opens the details); the paused counter stays right after the buffer rolls over; switching the level never mixes in lines of the old level; an expired session returns to sign-in; the size button shows a maximize / minimize icon.
- **Owner pairing.** The countdown reads m:ss, stops when the code expires and is not announced every second; manual binding submits with Enter.
- **Memory, skills and permissions.** Memory lists load more on demand and explain the pin limits (5 per chat, 10 global); adding an existing user to the permission matrix is refused instead of resetting their capabilities; the purge drawer counts jobs as the service does; skills say that the enabled scopes override the `scopes` frontmatter.
- **MCP and plugins.** A new MCP server is created before a secret is released to it, so a clashing id can never hand the secret to another server; the `code` capability can be granted; stdio servers no longer show credential and proxy settings that do not apply. Installed plugins show available upgrades; install, upgrade and downgrade messages say which one happened.

### Fixed

- Saving a model provider whose address contains its API key (masked as `…` in the console) no longer overwrites the stored address with the masked one.
- Models showed the average latency divided twice; the dashboard repeated a chart key across a daylight-saving change and counted disabled providers as configured.
- A masked proxy password (`***`) could be saved as the real password; the proxy status right after a save could show the previous endpoint.
- Channel start and stop followed the running state instead of the enabled flag, and start errors were not reported.
- Phone and tablet layouts: master/detail panes scroll with the page instead of inside a short box, recovery codes use one column, row actions wrap, and the sidebar's current-page marker is no longer clipped.

### API

- `GET /api/summaries?scope=<scopeKey>` lists the threads of one conversation.
- `GET /api/jobs` also returns `timeZone`, the zone cron schedules run in.
- Running a job whose template is unavailable answers `409` with `code: "TEMPLATE_UNAVAILABLE"`.
- A rejected request body answers `400` with `code: "INVALID_INPUT"` and `field` (the first problem's path); an unexpected failure answers `500` with `code: "INTERNAL"`.
- `GET /api/proxy/status` waits until a proxy change that is still being applied has finished.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.8
+TGSEEK_VERSION=v0.5.9
```

## [v0.5.8] - 2026-12-09

### Changed

- **Mobile navigation in the Web Admin.** At 860px and below the sidebar no longer collapses into a horizontally scrolling strip. A compact top bar shows the tgseek mark, the current section and a **Menu** button; the menu opens a slide-over drawer with all seven sections and the language and theme controls. It closes on navigation, backdrop tap, its close button or `Escape`.

### Fixed

- **Phone layouts and very long text in the Web Admin.** At 390px wide every section fits the screen: page and section headers, card footers, segmented filters and drawer footers wrap; tab strips scroll without a visible scrollbar; stats, key/value lists, forms and split panes stack; drawers become full-screen sheets; the log terminal toolbar wraps and log lines stack time, level and module above the message. Long unbroken model ids, URLs and CJK titles wrap or are shortened with an ellipsis instead of being cut off or widening the page; a long model id moves below its provider name.

### Testing

- `pnpm run test:ui-e2e` also runs at 390×844 (mobile emulation): it opens and closes the navigation drawer in every way, reaches all seven sections through it, opens the log terminal, and fails on hidden tab scrollbars and on any text or control clipped by its container. The fixture adds a 120-character model id, a CJK chat title without spaces and a long URL. Set `UI_E2E_SCREENSHOTS=<dir>` to save a screenshot of every checked screen.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.7
+TGSEEK_VERSION=v0.5.8
```

## [v0.5.7] - 2026-12-09

### Fixed

- Web Admin table cells reserve enough room for unwrapped text, including the model slot descriptions. Wide tables scroll inside their cards on narrow screens.
- **Live log terminal formatting & syntax highlighting.** Fixed missing whitespace between log messages and structured `key=value` fields in `LogTerminal`, added pill badges for log levels (`DEBUG`/`INFO`/`WARN`/`ERROR`), and color-coded keys and typed values (numbers, booleans, errors, strings).
- **Compact Telegram tables & `github-watch` v2.1.0.** Widened aligned monospace `<pre>` table rendering threshold from 42 to 52 display columns. Official `github-watch` v2.1.0 now strips redundant owner prefixes in the Star table and distinguishes disabled GitHub security features (`Dependabot alerts are disabled`, `no analysis found`, `Secret scanning is disabled`) from real token permission errors so unaffected repos no longer trigger false coverage-gap warnings or block baseline updates.

### Testing

- CI signs in to the real Web Admin in headless Chromium and checks all seven sections, their tabs, and the model slot and background task drawers at 1440×900 and 820×900.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.6
+TGSEEK_VERSION=v0.5.7
```

## [v0.5.6] - 2026-12-09

### Fixed

- **Immediate model cooldown recovery & clearer fallback status.** Passing a model probe (`sys_provider_test`, `POST /api/providers/:id/test`) or assigning a model slot (`sys_slot_assign`, `PUT /api/slots/:slot`) now automatically clears any active cooldown for that provider so healthy primary models take over immediately instead of waiting out the 10-minute cooldown. Added `POST /api/llm/cooldowns/clear`, a **Clear cooldown** button in **Models → Fallback chain** whenever any model is cooling down, `sys_fallback_manage(action="clear_cooldown")`, and `sys_runtime_config(clearCooldown=true)` (usable by owners in both DM and groups). Renamed the fallback card's misleading "In use" / "当前使用" label to "Selected backup" / "当前备用".

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.5
+TGSEEK_VERSION=v0.5.6
```

## [v0.5.5] - 2026-12-09

### Fixed

- **Per-slot output token defaults & honest `finish=length` truncation reporting.** Raised `SLOT_DEFAULTS` `maxTokens` for `chat`, `digest` and `planner` to `16384` (and `chat`/`planner` timeout to `120s`) to accommodate reasoning models whose thinking tokens share `max_tokens`. `SlotDrawer` now displays each slot's recommended `temperature`, `maxTokens` and `timeoutSec` as input placeholders and falls back to those recommendations when left blank. When a turn stops with `finishReason === "length"` and empty visible text, `runConversationTurn` now reports the truncation clearly instead of replying `✅ 已处理。` or staying silent.
- **Web Admin long-content layout.** Long summaries, errors, URLs, ids, hashes and titles no longer crush table columns or spill out of cards and drawers. Automation → Background tasks shows a two-line preview of the result, error or latest step in the row and moves the full brief, result, error and step log into a new **Details** drawer that keeps refreshing while the task runs. Tables across the console (jobs, goals, models, catalog, verification, owners, vault) keep status, time and action columns on one line and give the main column a readable minimum width; the model catalog no longer lets its action buttons overlap the neighbouring column; knowledge-base files no longer overlap in the file list; long badges, drawer titles, notices, form errors and picker values wrap inside their box. New shared utilities in `styles.css`: `.clamp-1/2/3`, `.break-anywhere`, `.pre-wrap`, `.text-block`, `.table-wrap`, `.cell-primary`, `.cell-nowrap`, `.cell-actions`, `.cell-text`.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.4
+TGSEEK_VERSION=v0.5.5
```

## [v0.5.4] - 2026-12-09

### Added

- **Unified live runtime snapshot (`buildRuntimeSnapshot`).** Foreground chat (both DM and groups), background sub-agents (`BackgroundTaskManager`), and persistent goal wakeups (`GoalEngine`) now share one code-computed runtime snapshot declaring live sandbox status (exact owner direct-network vs member offline/allowed state, timeout ceiling, `/workspace` mount), tool-iteration budgets, configured multimodal slots, active plugins/playbooks, current-scope active goals and running background tasks, and top-level Knowledge Base paths, with explicit precedence above long-term memory and rolling summaries.
- **Configurable foreground & background tool-iteration budgets + soft handoff.** Added runtime settings `chatMaxIterations` (default raised from `5` to `15`, range `1–50`, presets `8`/`15`/`30`/`50`) and `bgMaxIterations` (default `50`, range `5–100`, presets `30`/`50`/`80`/`100`), hot-configurable in **System & Security → General** and via the new owner-only `sys_runtime_config` chat tool (DM & groups). Background tasks now honor `bgMaxIterations`, and foreground turns inject a soft handoff hint before their final round so unfinished multi-step work can continue via `spawn_background_task`.

### Changed

- **Memory hygiene & tool description alignment.** `AutoExtractService` and `memory_save` now explicitly forbid persisting transient system capabilities/limits into long-term memories; `sandbox_exec`'s description now clearly distinguishes owner direct network access from member default-offline isolation.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.3
+TGSEEK_VERSION=v0.5.4
```

## [v0.5.3] - 2026-12-09

### Added

- **Feature plugin inbound webhooks, Goal emission, and proactive notifications (`@tgseek/sdk`).** Feature plugins can now declare `"webhook"` and/or `"notify"` in `permissions.automation` (raising minimum risk to `standard`), mount an unauthenticated ingress handler at `/webhooks/plugin/<pluginId>[/<sub-path>]` via `api.webhook(handler)` (1 MiB body limit; the plugin authenticates requests itself), wake persistent goals via `api.goals.emitWebhook(tag, context)` (`GoalEngine.onWebhook`), and push scrubbed rich-Markdown notifications via `api.notify.sendMarkdown(scopeKey, markdown)`.
- **Official `webhook-ingress` plugin (`v1.0.0`, `DejavuMoe/tgseek-plugins`).** Generic authenticated HTTP webhook receiver (`bearer` or `hmac-sha256`) supporting payload deduplication, smart formatting (Uptime Kuma, Alertmanager/Grafana, Changedetection, generic JSON/form/text), direct chat Markdown notifications, persistent goal wakeups, and owner-only management tools (`webhook_create`, `webhook_list`, `webhook_delete`, `webhook_recent`).

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.2
+TGSEEK_VERSION=v0.5.3
```

## [v0.5.2] - 2026-12-09

### Added

- **Optional multimodal model slots (5.2-A).** Four new optional slots, `stt`, `tts`, `image` and `embedding`, reuse the existing provider credentials, extra headers and proxy routing (OpenAI-compatible `/audio/transcriptions`, `/audio/speech`, `/images/generations`, `/embeddings`; Gemini `generateContent`, Imagen `predict` and `embedContent`). They are optional: nothing changes while a slot is unassigned.
  - *Inbound voice*: with an `stt` slot, voice notes and audio files (≤ 10 MiB, up to four per turn, also on the message a user replies to) are transcribed in memory and shown to the model as `[语音转写]` untrusted-data annotations; a voice-only message wakes the bot.
  - *Outbound media*: the new `media_generate_image` and `media_generate_speech` tools generate an image or a voice note and deliver it through `ActionPort.sendMedia`; they are offered only when the slot is configured and the channel can send that media.
  - *Memory v4 embeddings*: the `embedding` slot feeds the background embedding index (every 30 s) and the query side of hybrid recall; without it recall stays FTS5-only.
  - **Models** in the console can assign, test (`POST /api/llm/slots/<slot>/test`) and clear all four slots.
- **Persistent goals with a proactive heartbeat (5.2-B).** Schema `v5` adds `goals` and `goal_runs`. A 30 s heartbeat wakes due goals (heartbeat interval 5 min to 30 days, one-shot follow-ups, at most three runs at once, 20 active goals per conversation); event triggers wake a goal on chat keywords, a member joining or a webhook tag (5 min cooldown) without blocking normal chat. A wakeup gets the goal, its Markdown notes (`state_md`), recent runs and memory, may act, report, reschedule or stay silent (`[SKIP]`), and re-checks the creator's capabilities every time (event wakeups never carry owner authority). New tools `goal_manage` and `schedule_followup`; Web Admin API `GET|POST /api/goals`, `GET|PATCH|DELETE /api/goals/:id`, `POST /api/goals/:id/run`, `GET /api/goals/:id/runs`.
- **Hybrid asynchronous background sub-agents (5.2-C).** `BackgroundTaskManager` runs long work outside the chat's serial turn queue: the model offloads heavy research or coding itself, or on request ("run this in the background"), with `spawn_background_task` (answers at once with a task id) and `manage_background_task` (list, status, cancel). Each task has its own timeout (30–1 800 s, default 600 s), cancellation, a step log, a cap of two per conversation and four overall, runs under the caller's permissions, and posts its summary back to the originating chat. `GET /api/background-tasks` and `POST /api/background-tasks/:id/cancel` expose it.
- **Web Admin: Automation → Goals and Background Tasks.** **Automation** has three tabs. **Goals** lists every goal with status, conversation, wake-up rules, next wakeup and latest run, and offers create, inspect/edit (title, objective, success criteria, heartbeat, event triggers, status, notes), run now, pause/resume, delete and the run history. **Background Tasks** is a live monitor (auto-refresh while something runs) with status, elapsed time, step progress, result or error and a cancel button. Both are fully translated (zh-CN and en).
- **End-to-end acceptance test for the v0.5 line.** `test/e2e-v050.test.ts` boots the real process and drives a channel plugin with a native tool (offered and routed per instance), the four multimodal slots, Memory v4 with the knowledge base, skill evolution in `auto` and `confirm` mode, goals (chat tool, manual run, event trigger) and background tasks (finish and cancel) over HTTP against scripted model endpoints.

### Changed

- The database schema moves from `v4` to `v5` through one additive migration on first start; older binaries refuse the upgraded database.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.1
+TGSEEK_VERSION=v0.5.2
```

The new features are configured in the Web Admin Console (**Models** for the multimodal slots, **Automation** for goals and background tasks).

## [v0.5.1] - 2026-12-09

### Added

- **Memory v4: hybrid recall and a Markdown knowledge base (5.1-A).** Schema `v2` rebuilds the `memories_fts` trigram index (CJK-aware BM25 recall) and adds `memory_embeddings`; recall fuses FTS5 and cosine similarity with Reciprocal Rank Fusion whenever an embedding provider is available and silently stays FTS5-only otherwise. A filesystem knowledge base under `<DATA_DIR>/memory/` (`global/` for the owner, `scopes/<hash>/` per conversation; path containment, symlink refusal, redaction, ≤ 128 KiB per note, ≤ 200 notes) is reachable through the `kb_list`, `kb_read`, `kb_write` and `kb_search` tools (the global notes are writable by the owner only) and through **Agent → Memory**, which now has a structured-memory view and a Markdown knowledge-base browser/editor (`GET /api/kb`, `GET|PUT|DELETE /api/kb/file`).
- **Self-authoring `SKILL.md` with history and approval (5.1-C).** Schema `v3` adds `skill_revisions` (every content or scope change is snapshotted; one-click rollback in **Agent → Skills → History**, `GET /api/skills/:id/revisions`, `POST /api/skills/:id/rollback`) and `skill_drafts`. Owner-only `skill_create` and `skill_update` tools let the agent write skills. The new runtime setting `learningMode` decides how agent and reflection changes land: `auto` (default) applies them with a revision and a revert button sent to the owner; `confirm` keeps them as drafts with **Approve / Reject** buttons and a **Pending Drafts** list (`GET /api/skill-drafts`, `POST /api/skill-drafts/:id/approve|reject`). **System → General** gains a **Self-Learning & Evolution** card for `learningMode`, `autoExtractEnabled` and `reflectionEnabled`.
- **Two-stage self-learning (5.1-B).**
  - *Post-turn auto-extract*: after a completed turn with real user text (no random wake-ups, no greetings or messages under 12 characters), the `digest` slot (else `guard`) proposes durable facts and preferences as strict JSON in the background. New facts are deduplicated against the conversation's memories and stored in the caller's own scope (owner rules from the owner's DM go to `global`, unpinned); owner corrections are recorded as traces. Toggle: `autoExtractEnabled`.
  - *Daily deep reflection*: schema `v4` adds `agent_traces`, compact redacted records of tool failures, owner corrections and multi-step tool workflows (pruned after 30 days). After daily housekeeping (`reflectionEnabled`) or on demand (`POST /api/agent/reflect`), the `digest` slot (else `chat`) reviews the last 72 hours of traces with the owner's global rules, existing lessons and the skill catalog; new lessons are merged into `<DATA_DIR>/memory/global/LESSONS.md` (deduplicated, ≤ 32 KiB) and up to three skill proposals go through the `learningMode` approval flow. The owner gets a short DM summary when something changed. `GET /api/agent/traces` lists recent traces (≤ 100, redacted).

### Changed

- Daily housekeeping also prunes `agent_traces` older than 30 days and then starts the reflection pass. The database schema moves from `v1` to `v4` through three additive migrations on first start; older binaries refuse the upgraded database.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.5.0
+TGSEEK_VERSION=v0.5.1
```

The new behaviour is configured in the Web Admin Console (**System → General → Self-Learning & Evolution**); auto-extract and reflection only call a model when a `digest`, `guard` or `chat` slot is configured.

## [v0.5.0] - 2026-12-09

### Added

- **SDK v2.1: channel media, reactions, polls and attachments.** `ChannelPort` gains optional `sendMedia` (`photo`, `audio`, `voice`, `video`, `animation`, `document`, `sticker`), `react`, `sendPoll` and `stopPoll`; `InboundMessage.attachments` / `replyTo.attachments` (`InboundAttachment` with a lazy, memory-only `load()`) carry voice notes, audio, video, animations, documents and stickers. `ActionPort` adds size caps, caption scrubbing, recording and a clean `document` fallback; the core tools `chat_react` and `chat_send_poll` use them.
- **Channel-scoped native tools (`ChannelAdapter.tools`, `defineChannelTool`).** A channel driver can ship platform-native tools bound to its live instance. They are registered on start, removed on stop, need `permissions.tools` approval, follow standard RBAC and are visible only in conversations of that instance.
- **Official channel plugins v2.0.** All seven official channel plugins (`channel-telegram`, `channel-discord`, `channel-feishu`, `channel-slack`, `channel-wecom`, `channel-onebot`, `channel-weixin`) move to the SDK v2.1 abilities: native media, reactions, polls, inbound attachments and platform-native tools, as far as each platform allows. Upgrade them in **Extensions → Marketplace**.
- **Sandbox v2: tiered freedom, `code` RBAC and `/workspace` mount.** `sandboxMode` is `off` / `owner_dm` / `owner_anywhere`; the new grantable `code` capability (owners grant it) gives a non-owner their own isolated workspace with quotas (`sandboxCodeTimeoutSec`, `sandboxCodeMaxOutputBytes`, `sandboxCodeAllowNetwork`, 50 MiB disk, 6 commands per minute). Member commands run through the Linux Landlock launcher (ABI 1–6) and are refused where it is unavailable. Owners can reach an optional directory mounted at `/workspace` as `@workspace/…` (`sandboxMountEnabled`). New `sandbox_edit_file` tool; owner command timeout up to 600 s.
- **Media artifact delivery.** `sandbox_send_file` now delivers charts, images, GIFs, audio, video, PDFs and CSV reports through `ActionPort.sendMedia`, picking `photo` / `animation` / `audio` / `video` / `document` from the file's bytes (optional `kind` and `caption`), and falls back to a document when the channel has no native support.
- **Inbound GIFs and documents.** `image/gif` (`GIF87a` / `GIF89a`) is accepted for vision models. Text, code, log, CSV, JSON and Markdown documents (UTF-8, ≤ 128 KiB per turn, redacted) are shown to the model as untrusted-data excerpts, for the message and for the message it replies to. A caller who may use the sandbox also gets the file (≤ 4 MiB, PDFs included) saved as `.inbox/<sanitized name>` in their own workspace so scripts can process it.
- **Richer format rules.** `FORMAT_RULES` now teach `||spoiler||`, `<tg-time unix="…" format="…">` (plain text where unsupported), `:::details` folds, and the native `chat_react`, `chat_send_poll` and `sandbox_send_file` tools.
- **Web Admin.** The RBAC matrix has a **Code** column. **System → General** has a sandbox panel: freedom preset, owner timeout (5–600 s), member code quotas, the owner-only `/workspace` mount toggle and a workspace reset; `GET/PUT /api/settings` exposes and validates all of it.

### Changed

- `sandbox_send_file` is no longer limited to UTF-8 text: binary files are sent as they are (text is still redacted first). The owner's sandbox files now live in `<DATA_DIR>/sandbox/owner`; an existing workspace is moved there automatically on first use.

### Fixed

- The **System → General** sandbox section lost its form state and could not be saved; it is rebuilt around the new settings.

### Configuration Changes

- `compose.yaml`:

```diff
     volumes:
       - ./data:/data
+      # Optional owner workspace. Enable its owner-only mount toggle in Web Admin.
+      # - ./workspace:/workspace
```

- `.env.example`:

```diff
-TGSEEK_VERSION=v0.4.5
+TGSEEK_VERSION=v0.5.0
```

Operators who want the optional owner workspace mount uncomment the second line (and create the `./workspace` directory), then turn on **Mount the external workspace** under **System → General**. Without it nothing changes. The sandbox stays off until a preset other than **Off** is chosen.

## [v0.4.5] - 2026-12-09

### Added

- **Pin / unpin / unpin-all moderation (`ChannelModeration.pin|unpin|unpinAll`, `mod_pin_message`).** Exposes `pin`, `unpin`, and `unpinAll` on `ChannelModeration` and adds the `mod_pin_message` group moderation tool (`mod` capability; supports `action: "pin" | "unpin" | "unpin_all"`, defaults to the replied-to message id via `ctx.turn.replyToMessageId`). Works across Telegram, Discord, Feishu, Slack, and OneBot for `pin`/`unpin`, and adds `unpinAll` (`unpinAllChatMessages`) in `channel-telegram` `v1.2.0` (`plugins` submodule updated to `c7da78e`).

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.4.4
+TGSEEK_VERSION=v0.4.5
```

Operators upgrading from `v0.4.x` can bump `TGSEEK_VERSION=v0.4.5` in `.env`, run `docker compose pull && docker compose up -d`, and hot-upgrade `channel-telegram` to `1.2.0` in **Extensions → Marketplace** to enable `unpin_all`.

## [v0.4.4] - 2026-12-09

### Added

- **Web Admin fallback model configuration.** Added `PUT /api/llm/fallback` and `POST /api/llm/fallback/refresh` plus a **Configure** drawer (`FallbackDrawer.svelte`) on the **Models** page to switch between auto discovery, pinned manual fallback (probed before saving), and off, or trigger an immediate refresh from the console.

### Fixed

- **Web Admin layout & alignment.** Moved **General** to the first/default tab under **System & Security**, aligned section header action groups and paired two-column cards evenly, centered RBAC matrix column headers, and hid redundant visible checkbox labels inside RBAC matrix cells (keeping screen-reader labels).
- **Stale asset cache after upgrades & skill installation.** Added content-hashed `/app.js?v=<hash>` and `/app.css?v=<hash>` URLs with `Cache-Control: no-cache` on embedded console assets so browsers/proxies always load the new UI after an upgrade, and added a direct skill-install path inside `InstallConfirmDrawer.svelte`.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.4.3
+TGSEEK_VERSION=v0.4.4
```

Operators upgrading from `v0.4.x` can bump `TGSEEK_VERSION=v0.4.4` in `.env` and run `docker compose pull && docker compose up -d`.

## [v0.4.3] - 2026-12-08

### Added

- **User profile & avatar visual inspection (`ChannelDirectory.getUserProfile`, `mod_inspect_user`).** Channel drivers can now expose `getUserProfile(userId)` returning display name, username, bio, and a lazy in-memory avatar loader (`InboundImage`, never exposing raw token URLs). Moderators (`mod` capability in groups) can call `mod_inspect_user` by replying to a user or passing `user_id` to inspect ad/spam avatars and bios with the `guard` / `chat` vision model. Shipped in `channel-telegram` `v1.1.0` (`getChat` + `getUserProfilePhotos` + `getFile`).
- **Opt-in join visual anti-spam (`profileCheckEnabled`).** Per-chat toggle in **Agent & RBAC → RBAC & verification** (stored in `verify_config_json`, no migration, off by default). When enabled, newcomers (`member_join` / `join_request`) have their avatar and bio checked by the `guard` vision model; high-confidence ad accounts (`confidence >= 0.85`) are declined or kicked immediately, while errors or low-confidence results fail open to normal join verification.
- **Generic channel QR code binding UI (`awaiting_qr`).** Any channel driver can report `{ state: "awaiting_qr", qr, qrStatus }` via `ctx.reportStatus(...)`; the Web Admin Console automatically renders an inline SVG QR code (`Qr.svelte`) on the channel card and drawer and polls every 2.5 s until linked.
- **Official Personal WeChat ClawBot channel plugin (`channel-weixin`)** in `DejavuMoe/tgseek-plugins` (submodule updated to `a806542`): uses Tencent's official iLink Bot API (`ilinkai.weixin.qq.com`) with zero-config inline QR binding in the console, HTTP long polling (`getupdates`), `context_token` replies, typing indicators, and AES-128-ECB encrypted images.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.4.2
+TGSEEK_VERSION=v0.4.3
```

Operators upgrading from `v0.4.x` can bump `TGSEEK_VERSION=v0.4.3` in `.env`, run `docker compose pull && docker compose up -d`, and hot-upgrade `channel-telegram` to `1.1.0` (or install `channel-weixin`) in **Extensions → Marketplace**.

## [v0.4.2] - 2026-12-08

### Added

- **Proxied WebSocket facade in `@tgseek/sdk` (`ctx.ws.connect`).** Channel plugins can now open outbound WebSockets routed through `ProxyRouter` (`proxy`, `inherit`, `direct`) with `permissions.network` host checks and fail-closed proxy enforcement. All five WebSocket channel plugins in `DejavuMoe/tgseek-plugins` (`channel-discord`, `channel-slack`, `channel-feishu`, `channel-wecom`, `channel-onebot`) now prefer `ctx.ws` with backwards-compatible fallback.
- **Marketplace `SKILL.md` skill packs.** `MarketplaceService` and **Extensions → Marketplace** now support `kind: "skill"` items with SHA-256 verification and one-click install/update into `SkillManager` (installed disabled by default, preserving enabled state/scopes on update). Four curated official skills (`code-review`, `daily-briefing`, `log-triage`, `tech-translator`) are indexed in `DejavuMoe/tgseek-plugins`.
- **Opt-in owner-only assistant sandbox.** Adds default-disabled `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`, and `sandbox_list_files` tools restricted strictly to paired owners in private chats (`system` capability), confined to `<DATA_DIR>/sandbox` with scrubbed environment, 1–120 s timeout (`SIGTERM` → `SIGKILL`), combined output cap, path/symlink containment, mandatory privacy redaction, Web Admin controls (`System & Security → General`, `POST /api/sandbox/reset`), and `git`/`curl`/`jq` in the runtime image.
- **Live-platform acceptance script (`scripts/live-accept.ts` / `pnpm run accept:live`).** Opt-in probe driven by `LIVE_*` environment variables for Telegram, Discord, Feishu/Lark, Slack, OneBot v11, WeCom, and `/api/healthz`, skipping unconfigured platforms cleanly without leaking secrets.
- **Official WeCom (企业微信) channel plugin (`channel-wecom`)** in the official marketplace (`DejavuMoe/tgseek-plugins`, submodule updated to `9de43a5`): supports both the AI Bot WebSocket long connection (`mode: "aibot"`, zero public URL, streaming `aibot_respond_msg`, template card buttons, proactive `aibot_send_msg`, AES-256-CBC encrypted image download) and the classic Self-built App XML webhook + REST API (`mode: "app"`).

### Security

- **Persistent TOTP replay protection.** The last accepted 30-second TOTP step is now persisted in `kv_settings` (`admin.totp_last_step`), preventing code replay across process restarts (and cleared on TOTP disable or `--reset-admin`).

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.4.1
+TGSEEK_VERSION=v0.4.2
```

Operators upgrading from `v0.4.0` / `v0.4.1` can bump `TGSEEK_VERSION=v0.4.2` in `.env` and run `docker compose pull && docker compose up -d`. The assistant sandbox remains **disabled by default** until explicitly turned on in **System & Security → General**.

## [v0.4.1] - 2026-12-08

### Fixed

- **Channel instance secret binding & creation UX.** Exposed `secretKinds` on `DriverInfo` (`GET /api/channels` / `GET /api/channels/drivers`) from each channel plugin's `permissions.secrets`. The channel instance drawer now shows **Credentials (vault)** above **Instance settings**, pre-fills the expected Vault secret `kind` (e.g. `telegram_bot_token`) with custom-kind input and mismatch warnings in `SecretBinder`, and writes/releases secrets before starting a newly created instance or patching an existing one.
- **Web Admin UI polish.** Styled the task template picker (`.picker` / `.picker-item`) as cards, fixed `.segmented` controls to wrap their content with unified padding/gap/focus styling, increased spacing between adjacent buttons and switches, and moved the accent color swatches out of the sidebar footer into **System & Security → General**.

### Documentation

- Clarified channel instance Vault secret binding and required `kind` values in `README.md`, `README.zh-CN.md`, `docs/manual-test.md`, `docs/zh-CN/manual-test.md`, and the official marketplace (`plugins` submodule updated to `6cc6e07`).

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`:

```diff
-TGSEEK_VERSION=v0.4.0
+TGSEEK_VERSION=v0.4.1
```

Operators upgrading an existing v0.4.0 deployment can bump `TGSEEK_VERSION=v0.4.1` in `.env` and run `docker compose pull && docker compose up -d`.

## [v0.4.0] - 2026-12-08

### Added

- **Zero-configuration start.** The service boots with no channel and no model provider, and the Web Admin Console is always on. Everything that used to be an environment variable is configured in the console.
- **Master key file.** The first start creates `<DATA_DIR>/.secret_key` (32 random bytes as hex, mode `0600`, written atomically). The vault, TOTP secrets and session signing each use their own HKDF-SHA256 subkey. Later starts tighten loose permissions and warn. If encrypted data exists and the key file is missing, damaged or belongs to another install, the service refuses to start instead of creating a new key.
- **First-boot admin setup.** The first start prints a one-time `ADMIN_AUTH_TOKEN` banner (never again on restart). Signing in with it opens a setup-only session: every route except `/api/healthz`, `/api/auth/me`, `/api/auth/logout`, `/api/auth/totp/init` and `/api/auth/complete-setup` answers `403 ADMIN_SETUP_REQUIRED` until a username and password are set.
- **Username + password sign-in with optional TOTP.** A dependency-free RFC 6238 implementation with replay protection and eight one-time recovery codes; `POST /api/auth/password`, `/api/auth/totp/enable` and `/api/auth/totp/disable` manage the account afterwards.
- **`--reset-admin`.** Prints a new one-time token, signs every session out and forces the setup again. Channels, secrets and chat data are kept.
- **`GET /api/healthz`.** Unauthenticated liveness endpoint returning `{ ok, version, setupRequired }`; `--healthcheck` and the image `HEALTHCHECK` probe it.
- **Owner pairing.** Owners are bound per channel instance with a one-time pairing code issued in the console (10-minute lifetime, throttled per sender) instead of an `OWNER_TG_ID` variable.
- **Runtime settings in the console.** Rate limits, web proxy, direct web access, sensitive values, public IP detection, log level and the high-risk MCP tool switch. Rate limits, log level, sensitive values, the web proxy, direct access, egress policies and the high-risk MCP tool switch apply at once; public IP detection applies after a restart.
- A real-process boot test (`test/boot.test.ts`) and a rewritten container smoke test covering the first boot, key file, forced setup, restart and `--reset-admin`.
- **Runtime plugin engine.** Plugins are ES module bundles installed while the service runs, stored as `<DATA_DIR>/plugins/<id>/<sha256>.mjs` beside their `manifest.json`. They share the core's `@tgseek/sdk`, `cordis` and `zod`. Install, enable, disable, reconfigure, upgrade and uninstall need no rebuild and no restart; a new plugin is always installed switched off. An upgrade that fails to start restores the previous version.
- **Plugin SDK v2.** `definePlugin` (with `risk`, `category`, `permissions`, `configSchema`), `defineTool`, `definePlaybook` and `defineChannelDriver`. A channel driver plugin connects a chat platform; the operator creates any number of instances of it, each with its own id, settings, secrets and proxy mode (`inherit`, `direct`, `proxy`). See [docs/plugin-sdk.md](docs/plugin-sdk.md).
- **Permission review and approval.** Every plugin declares a risk tier (`safe`, `standard`, `elevated`) and six permission domains: `channel`, `tools`, `storage`, `network`, `secrets`, `automation`. The console shows them, and what an upgrade adds, before anything is installed. A first installation, an upgrade that adds a permission or raises the tier, and a downgrade need the operator's approval of exactly what was reviewed; other upgrades apply directly. Calls outside the approved permissions are refused.
- **SHA-256 verification.** A plugin file is checked against the expected SHA-256 before it is written and again at every start; a file that changed on disk is not loaded.
- **Marketplace v2.** The plugin store reads the official index online from the `master` branch of `DejavuMoe/tgseek-plugins`, plus sources the operator adds. Plugins can also be installed from two HTTPS URLs or by uploading `manifest.json` and the `.mjs` file. Downloads follow the web proxy and SSRF rules.
- **Plugin REST API.** `GET /api/plugins`, `POST /api/plugins/preview|install|upload`, `GET|POST /api/plugins/:id/upgrade`, `POST /api/plugins/:id/enable|disable|reload`, `PUT /api/plugins/:id/config`, `DELETE /api/plugins/:id`; `GET /api/marketplace`, `POST /api/marketplace/preview|install|sources`, `PATCH|DELETE /api/marketplace/sources/:id`.
- **Multi-instance channel manager.** Run any number of instances of every installed channel driver side by side. Instances are created, edited, started, stopped, restarted and removed in the console (`/api/channels`, `/api/channels/drivers`, `/api/channels/validate`, `/api/channels/:id`, `/api/channels/:id/status`, `/api/channels/:id/start|stop|restart`); settings are checked against the driver's schema before they are saved, and each instance shows its live state.
- **Unified channel ingress.** Platforms reach an instance at `/webhooks/channel/<instanceId>` (sub-paths included) and `/ws/channel/<instanceId>` (WebSocket, e.g. OneBot v11 reverse WS) on the console listener. These routes carry no admin session; the driver authenticates each request. A driver can feed events into the core only for its own instance and sees button tokens and pending join verifications of its own chats only.
- **Three-layer persona.** The persona is split into identity & style, operating rules and owner preferences, edited in the console (`GET|PUT /api/agent/persona`, `POST /api/agent/persona/reset`). Any conversation can override some of the layers (`/api/agent/persona/scopes/:scopeKey`). The owner can still change it in a private chat; "remember that I prefer …" adds a line to the owner preferences.
- **Skills (`SKILL.md`).** Add skills as Markdown files with a short frontmatter (`name`, `description`, optional `triggers` and `scopes`), by writing them in the console, importing them from an HTTPS link (they arrive switched off) or dropping them into `<DATA_DIR>/skills/<id>/SKILL.md`. Each skill is switched on globally or for chosen chats. The bot sees a short list of the skills that apply and reads one in full with the read-only `skill_read` tool when it is relevant. Skills never grant permissions. API: `/api/skills/*`.
- **MCP over stdio and legacy SSE.** Besides Streamable HTTP, MCP servers can run as local child processes (`bunx`, `npx`, `uvx`, `bun`, `node`, `uv`, `python3`; started without a shell in `<DATA_DIR>/mcp-work/<id>` with a minimal environment and vault secrets released to `mcp:<id>`) or use the older HTTP+SSE transport. Every tool has its own switches for enabled, write and destructive (`PUT /api/mcp/servers/:id/tools/:tool`).
- **Egress routing without restarts.** Saving the web proxy applies it at once. Each kind of traffic has its own policy (`inherit`, `proxy` or `direct`): web and plugins, model providers (default direct, with per-provider overrides) and channels (with per-instance overrides). Traffic that should use the proxy is refused, never sent directly, while the proxy is missing or broken. `GET /api/proxy/status` shows the current state without credentials.
- **Live logs.** The last 500 log lines (redacted) are available at `GET /api/logs/recent`, and `GET /api/logs/stream` streams new ones (Server-Sent Events) filtered by level and module.
- **Model playground.** `POST /api/playground/run` tries a model slot or a provider + model with the persona, the skills list and mock tools, and reports the answer, tool calls, token usage and latency. Nothing is sent to a chat.
- **Web Admin Console redesign (M5).** The console is rebuilt as a dashboard plus drawers over every v0.4.0 API, in seven sections: Dashboard, Channels, Models, Agent & RBAC, Extensions, Automation and System & Security. Still one self-contained, zero-CDN, CSP-clean bundle.
  - **Brand and look.** A neutral hub logo and favicon; light, dark or system theme and six accent colours (blue, emerald, violet, amber, rose, slate), switchable from the sidebar and the General settings and kept in the browser.
  - **English and Chinese.** One-click language toggle in the sidebar and on the sign-in and setup pages; every string is translated, and `test/web-admin-i18n.test.ts` fails the build when a key is missing in either language.
  - **Onboarding.** Sign-in with the one-time `ADMIN_AUTH_TOKEN`, then a setup wizard: username, password, an optional authenticator with an inline SVG QR code (a dependency-free encoder, `web-admin/src/lib/qr.ts`) and eight recovery codes.
  - **Dashboard.** First-run checklist, channel health, 24 h and 7 d usage, jobs and key figures, plus a collapsible live-log terminal on every page (level and module filters, search, pause, copy, download).
  - **Channels.** Instances grouped by platform, schema-driven settings, secret fields bound to vault credentials, per-instance proxy mode, webhook and WebSocket addresses, lifecycle buttons, and owner pairing (one-time code with a countdown), manual binding and revocation.
  - **Agent & RBAC.** Persona layers and per-chat overrides, skills (write, import, switch), memory and summaries, and a grant matrix for everyone, chat admins and chosen users, plus per-chat join verification.
  - **Extensions.** Plugin store, installed plugins (lifecycle state, permissions, configuration) and MCP servers with every transport and per-tool enabled, write and destructive switches.
  - **Automation.** Jobs with status filters, run now, dry run, history and baseline reset, and a template wizard that creates jobs from plugin templates.
  - **System & Security.** Account with password change and authenticator management, the write-only credential vault with consumer bindings for `channel:*`, `plugin:*`, `mcp:*`, `template:*` and `tool:*`, network egress (proxy, per-domain routing and a self-check), rate limits, log level and privacy redaction, and the model playground.
- `POST /api/owners` binds an owner by platform user id from the console (`{ instanceId, userId, displayName? }`), as an alternative to the pairing code.
- `PUT /api/chats/:scopeKey/verification` edits join verification (`enabled`, `timeoutSec` 10 to 3600) of one chat; `GET /api/chats` now reports `verifyEnabled` and `verifyTimeoutSec`.
- **Official channel plugins** in the marketplace (`DejavuMoe/tgseek-plugins`, `master`): `channel-telegram` (long polling or webhook, streamed drafts), `channel-discord` (Gateway or Interactions), `channel-feishu` (Feishu / Lark long connection or webhook, CardKit), `channel-slack` (Socket Mode or Events API) and `channel-onebot` (OneBot v11 forward WebSocket, reverse WebSocket or HTTP POST, for NapCat, Lagrange, LLOneBot and go-cqhttp). Where a platform lacks a feature the plugin says so and uses the closest equivalent: numbered answers for join verification on QQ, hiding or recalling messages instead of a mute on Slack and Feishu.
- **Feature plugins rebuilt for SDK v2:** `chat-notes`, `web-toolkit`, `github-watch`, `http-json-watch`, `release-watch` and `rss-watch`.
- **End-to-end test** (`test/e2e-v040.test.ts`): a real tgseek process from zero configuration through the token, setup with password and TOTP, a second-factor sign-in, upload and approval of the official OneBot v11 bundle (`test/fixtures/channel-onebot`), a channel instance, signed webhooks, owner pairing, a mock model reply delivered to the chat, skills, the playground, redacted recent logs and a clean `SIGTERM` shutdown.
- **Container smoke test** (`scripts/smoke.sh`) now enrols TOTP, checks password-only, wrong-code, recovery-code and TOTP sign-ins across a restart, and verifies the hardened runtime: uid / gid `10001`, read-only root, `CapDrop ALL`, `no-new-privileges`, no effective capabilities, PID 1 and no environment beyond the image's.

### Changed

- The container image is now `debian:13-slim` (multi-arch `linux/amd64` and `linux/arm64`) running the Bun runtime bundle (`bun run /app/dist/index.js`) instead of a compiled single binary in distroless. It ships `bun`/`bunx`, `node`/`npx` and `uv`/`uvx` so stdio MCP servers work out of the box, and runs as the non-root user `tgseek` (`uid`/`gid` `10001`).
- `pnpm run build` produces a Bun bundle in `./dist` (`bun build --target=bun`) instead of a compiled executable.
- **Release artifacts.** A GitHub Release attaches `tgseek-<tag>-bundle.tar.gz` (the runtime bundle with `package.json`, the lockfile, production `node_modules`, `README.md`, `LICENSE`, `NOTICE` and `.env.example`; run it with `bun run dist/index.js`) and `SHA256SUMS`, instead of per-platform compiled binaries. The CI test job also checks that the runtime bundle builds.
- The Web Admin Console port is published on `127.0.0.1:8787` by default in `compose.yaml`.
- **Environment.** The service reads only `TZ` (default `Asia/Shanghai`), `ADMIN_WEB_BIND` (`0.0.0.0`), `ADMIN_WEB_PORT` (`8787`), `ADMIN_WEB_TRUST_PROXY_BIND` (`true`) and the internal `DATA_DIR` (`/data`). All other variables are ignored.
- **Database.** A fresh schema `v1` in `<DATA_DIR>/tgseek.sqlite` replaces `bot.sqlite` (schema `v11`). Ids are TEXT, conversations are keyed by `scope_key` (`<instanceId>:<chat|channel|dm>:<chatId>` or `global`), and one user id means nothing on another channel instance.
- **Platform-agnostic core.** Conversation handling, moderation, verification, digests, jobs and tools talk to `ChannelPort` through the core `ActionPort`; a chat platform is a channel plugin. Runtime dependencies are down to `zod`, `croner` and `cordis`.
- **Secrets.** Vault secrets are released to named consumers (`channel:<instanceId>`, `plugin:<id>`, `mcp:<id>`, `template:<id>`, `tool:<name>`); the wildcard covers templates only.
- The join-verification question pool no longer calls the model while no guard model is configured; it serves local questions and starts using the model as soon as one is set.
- **Plugin risk tiers** are now `safe`, `standard` and `elevated`.
- **Default persona.** The default is a plain, direct assistant that answers in the user's language; the whale character, its random tones and its default wake keywords are gone. New groups have no wake keywords: the bot answers when it is mentioned or replied to, unless keywords are added.
- **Model providers connect directly by default.** Route them through the web proxy with the `llm` egress policy or per provider.
- Admin API requests with a body over 64 KiB (plugin uploads: about 8 MiB) answer `413`, and chunked request bodies answer `411`.
- The console's hash routes are now `#/dashboard`, `#/channels`, `#/models`, `#/agent`, `#/extensions`, `#/automation` and `#/system`; the old addresses (`#/status`, `#/plugins`, `#/permissions`, `#/memory`) redirect.

### Removed

- The optional `tgseek-sandbox` MCP sidecar (`sandbox/`), its Compose service and its `sandbox` network.
- The built-in Telegram adapter (`src/bot/`, the `channel-telegram` plugin) and the `grammy` / `@grammyjs/auto-retry` dependencies. Telegram is now the `channel-telegram` plugin from the marketplace.
- Compiled single-file release archives (`tgseek-<tag>-linux-<arch>.tar.gz`); use the container image or the bundle archive.
- All v0.3.x environment variables: `TG_BOT_TOKEN`, `OWNER_TG_ID`, `TG_API_ROOT`, `LLM_*`, `OPENCODE_GO_*`, `RATE_LIMIT_*`, `LOG_LEVEL`, `WEB_PROXY`, `WEB_DIRECT_ACCESS`, `SENSITIVE_VALUES`, `DETECT_PUBLIC_IP`, `SECRET_ENCRYPTION_KEY`, `ADMIN_WEB_ENABLED`, `ADMIN_AUTH_TOKEN`, `ADMIN_PASSWORD_HASH`.
- The `/data/.heartbeat` file, the sticker pack feature, and the Telegram mock upstream used by the old smoke test.
- Compile-time extension plugins (`src/plugins/extensions.ts`), declarative JSON plugins and standalone templates (`src/declarative/`), the `/api/templates/*` routes, `POST /api/plugins/import`, `GET /api/plugins/:id/export` and `POST /api/plugins/:id/toggle`. Plugins are now runtime bundles; task templates come from plugins.
- The `dangerous` plugin tier and the `shell-exec` example plugin.
- `GET|PUT /api/persona` (replaced by `/api/agent/persona`) and the M2 channel webhook paths `/hooks/<instanceId>` and `/hooks/<instanceId>/ws` (replaced by `/webhooks/channel/<instanceId>` and `/ws/channel/<instanceId>`).

### Breaking Changes

- v0.4.0 is a clean break: v0.3.x `.env` settings, `bot.sqlite` databases and plugins are not read or migrated. Start with an empty `./data` owned by `10001:10001`.
- No chat platform is built in. Install a channel plugin from the marketplace and create an instance before the bot can talk; `TG_BOT_TOKEN` and `OWNER_TG_ID` are gone, owners are paired per instance.
- Secrets are encrypted with `<DATA_DIR>/.secret_key`, not `SECRET_ENCRYPTION_KEY`; losing the key file makes the database unreadable.
- The Web Admin Console can no longer be switched off and requires its own account (username, password, optional TOTP); `ADMIN_AUTH_TOKEN` and `ADMIN_PASSWORD_HASH` are no longer read.
- Plugins are runtime ES module bundles with a permission manifest; compile-time extensions, declarative JSON plugins and the `dangerous` tier are gone. Official plugins require core `0.4.0` or later.
- The image runs `bun run /app/dist/index.js` on `debian:13-slim` as `10001:10001` (was `/app/tgseek` on distroless as `65532`); scripts that call `/app/tgseek` must change and `./data` must be owned by `10001:10001`.

### Fixed

- A failed model call in a direct chat now tells the person so. The failure notice was suppressed whenever a streaming preview had been started.

### Configuration Changes

- `compose.yaml`: the Web Admin port is published on host loopback by default; the commented `tgseek-sandbox` service and `sandbox` network are removed.
- `.env.example`: reduced to five settings (`TZ`, `ADMIN_WEB_BIND`, `ADMIN_WEB_PORT`, `ADMIN_WEB_TRUST_PROXY_BIND`, `TGSEEK_VERSION`); everything else is configured in the Web Admin Console.

```diff
-# tgseek environment template — see README.md for full documentation.
-# Required
-TG_BOT_TOKEN=
-OWNER_TG_ID=
-# First-boot LLM seed (choose Option A or Option B; editable at runtime afterwards)
-# Option A: generic (presets: opencode-go, openai, openai-responses, anthropic, gemini, openrouter, deepseek, xai, groq, ollama)
-LLM_PRESET=opencode-go
-LLM_API_KEY=
-LLM_DEFAULT_MODEL=
-# LLM_PROVIDER_ID=
-# LLM_PROTOCOL=openai
-# LLM_BASE_URL=
-# Option B: OpenCode Go shortcut (mutually exclusive with Option A)
-# OPENCODE_GO_API_KEY=
-# OPENCODE_GO_DEFAULT_MODEL=
-# OPENCODE_GO_PROTOCOL=openai
-# OPENCODE_GO_BASE_URL=
-# Runtime defaults (uncomment to override)
-# TZ=Asia/Shanghai
-# LOG_LEVEL=info
-# DATA_DIR=/data
-# TG_API_ROOT=https://api.telegram.org
-# RATE_LIMIT_CHAT_PER_MIN=20
-# RATE_LIMIT_USER_PER_MIN=8
-# Outbound web proxy & privacy (uncomment to override)
-# WEB_PROXY=socks5h://warpsocks:1080
-# WEB_DIRECT_ACCESS=owner
-# SENSITIVE_VALUES=
-# DETECT_PUBLIC_IP=true
-# Secrets Vault master key (optional; generate with: openssl rand -hex 32)
-# SECRET_ENCRYPTION_KEY=
-# Embedded Web Admin Console (optional; uncomment to enable in Docker, choose ONE auth method)
-# ADMIN_WEB_ENABLED=true
-# ADMIN_WEB_BIND=0.0.0.0
-# ADMIN_WEB_PORT=8787
-# ADMIN_WEB_TRUST_PROXY_BIND=true
-# Option 1: static token (e.g. openssl rand -hex 24)
-# ADMIN_AUTH_TOKEN=
-# Option 2: password hash (Bun.password.hash; mutually exclusive with ADMIN_AUTH_TOKEN)
-# ADMIN_PASSWORD_HASH=
-# Docker Compose image tag (defaults to latest)
-# TGSEEK_VERSION=v0.3.3
+# tgseek environment template. Everything else is configured in the Web Admin Console.
+TZ=Asia/Shanghai
+ADMIN_WEB_BIND=0.0.0.0
+ADMIN_WEB_PORT=8787
+ADMIN_WEB_TRUST_PROXY_BIND=true
+TGSEEK_VERSION=v0.4.0
```

```diff
+    # Web Admin Console, published on host loopback only. Behind a reverse proxy
+    # on the same host, point it at 127.0.0.1:8787. Never publish it on 0.0.0.0
+    # without a TLS-terminating, authenticated proxy in front.
+    ports:
+      - "127.0.0.1:8787:8787"
-    # Optional: Web Admin Console (loopback only; pair with ADMIN_WEB_* in .env)
-    # ports:
-    #   - "127.0.0.1:8787:8787"
-    # Optional: uncomment both entries when enabling tgseek-sandbox below
-    # networks:
-    #   - default
-    #   - sandbox
-  # Optional MCP sandbox. Set SANDBOX_AUTH_TOKEN in the Compose environment.
-  # tgseek-sandbox:
-  #   build:
-  #     context: .
-  #     dockerfile: sandbox/Dockerfile
-  #   restart: unless-stopped
-  #   init: true
-  #   environment:
-  #     SANDBOX_AUTH_TOKEN: ${SANDBOX_AUTH_TOKEN:?set SANDBOX_AUTH_TOKEN}
-  #   read_only: true
-  #   tmpfs:
-  #     - /tmp:size=64m
-  #   cap_drop: [ALL]
-  #   security_opt: [no-new-privileges:true]
-  #   mem_limit: 256m
-  #   cpus: 1.0
-  #   pids_limit: 64
-  #   networks:
-  #     - sandbox
-# networks:
-#   sandbox:
-#     internal: true
-  # Optional: Cloudflare WARP SOCKS5 proxy for outbound web fetches (set WEB_PROXY=socks5h://warpsocks:1080)
+  # Optional: Cloudflare WARP SOCKS5 proxy for outbound web fetches (set the web proxy to socks5h://warpsocks:1080 in the Web Admin Console)
```

### Upgrade Notes

- v0.4.0 does not migrate v0.3.x configuration or databases. Start from a fresh `./data` directory owned by `10001:10001` (`sudo chown -R 10001:10001 ./data`).
- Read the one-time `ADMIN_AUTH_TOKEN` from the first start's log (`docker compose logs tgseek`) and finish the admin setup in the console. If you miss it, run `docker compose exec tgseek bun run /app/dist/index.js --reset-admin`.
- Back up `./data/.secret_key` together with `./data/tgseek.sqlite`. The database cannot be read without its key file.
- Install a channel plugin (for example `channel-telegram`) from **Extensions → Marketplace**, create an instance under **Channels**, then pair your owner account with a one-time code.
- Installed plugins live in `./data/plugins`; include that directory in backups. Plugins built for v0.3.x (compile-time extensions and declarative JSON bundles) do not load: install v2 plugins from the plugin store or by upload.
- Remove v0.3.x variables from `.env`; they are ignored. Model providers, rate limits and the web proxy are set in the console.

## [v0.3.3] - 2026-12-08

### Added

- `web_fetch_clean` includes image URLs from public HTML pages and X/Twitter posts. The read-only `web_inspect_images` tool downloads up to four images per call and passes them to vision-capable models across all four protocols.
- Declarative JSON plugin & standalone template engine (`/data/plugins/`, `/data/templates/`) with built-in read-only kernel primitives (`http-json`, `rss-feed`, `github-security`, `github-releases`, `kv-notes`, `http-get-json`, `time-format`, `json-extract`).
- Remote JSON plugin marketplace enabled by default (`DejavuMoe/tgseek-plugins` official source + custom HTTPS sources), with SHA-256 verification, core version compatibility check, and Web Admin import/export/install/uninstall UI.
- Web Admin can connect to owner-configured Streamable HTTP MCP servers, with per-server capabilities and scopes, per-tool write opt-in, and explicit `mcp:<id>` Vault access. The optional `tgseek-sandbox` sidecar runs Python and Bash in isolated temporary directories (Landlock ABI 3+ isolation, stripped env, 15s timeout).

### Changed

- Telegram and web images share a limit of eight per conversation turn and 4 MB per image. Images stay in memory.
- The Web Admin Console has a redesigned whale mark and an embedded `/favicon.svg`. Requests to `/favicon.ico` redirect permanently to the SVG.
- The Secrets Vault consumer picker searches existing consumers (including marketplace and MCP suggestions) and accepts custom identifiers.
- Manual deep consolidation reviews scopes below the nightly threshold. The dashboard warning appears when an individual scope has at least 15 pending memories.
- Compile-time extension manifest moved from `plugins/index.ts` to `src/plugins/extensions.ts`, reserving `plugins/` for the official `DejavuMoe/tgseek-plugins` marketplace submodule.
- Web Admin replaces the native browser file input with a unified `FilePicker` dropzone and displays the complete 64-character SHA-256 fingerprint with one-click copy before marketplace installation.

### Fixed

- Web Admin status cards align their values with tabular numerals and move status dots next to the labels. Per-model usage shows the cache hit percentage alongside cached tokens.
- Model slot timeouts use whole seconds with a minimum of one second. Chat detail tabs keep their height when the content scrolls.
- Marketplace filters use the catalog categories. The vault suggests plugin-level grants for declarative tools, and Web Admin directs oversized JSON imports to the HTTPS URL option.

### Configuration Changes

- `compose.yaml`: added an optional MCP sidecar and private network. Enable the commented service and both network sections, supply `SANDBOX_AUTH_TOKEN` in the Compose environment, and bind the same token to the MCP server in the Vault.
- `.env.example`: only the commented image tag example now points to this release. No setting was added, removed or renamed.

```diff
-# TGSEEK_VERSION=v0.3.2
+# TGSEEK_VERSION=v0.3.3
```

```diff
+    # Optional: uncomment both entries when enabling tgseek-sandbox below
+    # networks:
+    #   - default
+    #   - sandbox

+  # Optional MCP sandbox. Set SANDBOX_AUTH_TOKEN in the Compose environment.
+  # tgseek-sandbox:
+  #   build:
+  #     context: .
+  #     dockerfile: sandbox/Dockerfile
+  #   restart: unless-stopped
+  #   init: true
+  #   environment:
+  #     SANDBOX_AUTH_TOKEN: ${SANDBOX_AUTH_TOKEN:?set SANDBOX_AUTH_TOKEN}
+  #   read_only: true
+  #   tmpfs:
+  #     - /tmp:size=64m
+  #   cap_drop: [ALL]
+  #   security_opt: [no-new-privileges:true]
+  #   mem_limit: 256m
+  #   cpus: 1.0
+  #   pids_limit: 64
+  #   networks:
+  #     - sandbox
+
+# networks:
+#   sandbox:
+#     internal: true
```
## [v0.3.2] - 2026-12-08

### Added

- **Expanded `examples/plugins/` catalog**: besides `chat-notes`, the repository now ships `github-watch`, `http-json-watch`, `web-toolkit` (safe JSON and timezone tools) and `shell-exec` (`risk: "dangerous"`, default disabled, loads only with `TGSEEK_ALLOW_DANGEROUS_PLUGINS=true`, owner DM + `system` capability only, audit logging, and Distroless detection that refuses to run where no shell exists).
- **Plugin risk tiers**: `definePlugin` accepts `risk: "safe" | "elevated" | "dangerous"`; the Plugins page shows a risk badge on every plugin.
- **Plugin lifecycle & hot reload**: seven lifecycle states (`registered` / `mounting` / `active` / `reloading` / `draining` / `disabled` / `error`), a per-plugin `generation` counter, and `POST /api/plugins/:id/reload`.
- **Generic Secrets Vault (schema v12)**: additive migration `v12` adds `secrets.policy_json` and the `consolidation_runs` table. Secrets can be any kind (`api_key`, `bearer_token`, `github_pat`, `header_token`, `basic_auth`, `webhook_secret`, `custom`) with `description`, `headerHint` and `bindings`. Consumers are scoped as `template:`, `plugin:` or `tool:`. Metadata can be updated without re-entering the plaintext. `GET /api/secrets/consumers` lists the possible consumers and carries up-to-date GitHub PAT guidance.
- **Departed-chat purge**: `POST /api/chats/:chatId/purge` atomically removes selected data (or everything) for chats the bot has left.
- **Manual memory consolidation**: `GET /api/memories/scopes`, `POST /api/memories/consolidate` and `GET /api/memories/consolidation/:runId`.
- **Permissions & Members API**: `GET /api/permissions`, `PUT /api/permissions/grant` (role presets `viewer` / `moderator` / `automation` / `admin` or custom capabilities, replaced atomically), `DELETE /api/permissions/revoke`, and an effective-capability preview that shows where each grant comes from.
- **Web Admin: unified UI without native browser controls**: custom `Select.svelte` and `Checkbox.svelte` replace every native `<select>`, checkbox and radio control (enforced by a static test); a new top-level 权限 (Permissions) page; a departed-chat purge drawer and a manual consolidation card; a generic Secrets Vault drawer with step-by-step GitHub PAT guidance; and an upgraded Plugins hub with risk badges, the seven lifecycle states and live hot reload.

### Changed

- **Zero bundled feature plugins**: `github-watch` and `http-json-watch` moved from `src/plugins/` to `examples/plugins/` and are now plain `@tgseek/sdk` extensions; `watch-provider.ts` was removed. The core ships only `channel-telegram` and `web-admin`.
- Database schema is now **v12** (additive; see above).

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`: only the commented image tag example now points to this release. No setting was added, removed or renamed.

```diff
-# TGSEEK_VERSION=v0.3.1
+# TGSEEK_VERSION=v0.3.2
```

### Upgrade Notes

- Additive database migration `v11` → `v12` runs automatically on startup (adds `secrets.policy_json` and `consolidation_runs`).
- Existing `github-security-watch` / `http-json-watch` jobs remain preserved (shown as `blocked` until their example plugin is compiled into `plugins/index.ts` and enabled).

## [v0.3.1] - 2026-12-08

### Changed

- **Pluggable Cordis watch providers**: removed the bundled `playbooks-builtin` plugin and `BUILTIN_PLAYBOOKS` so the core ships with zero hard-coded templates. `github-security-watch` (`github-watch`) and `http-json-watch` (`http-json-watch`) are now independent, hot-reloadable Cordis plugins with transparent startup compatibility for legacy `playbooks-builtin` settings, graceful in-flight draining on disable, blocked job status (`effectiveStatus: "blocked"`), and strict owner-only / read-only preview isolation for SDK extension playbooks.
- **GitHub patrol PAT & checks**: added explicit `checks` selection (`issues-prs`, `dependabot`, `code-scanning`, `secret-scanning`, `notifications`) and optional `secretName` for public-only patrols. Fine-grained PATs skip unsupported `/notifications` by default, classic PATs paginate notifications (`per_page=50`), rate-limit `403` halts fan-out, and missing permissions aggregate into one actionable diagnostic while preserving `task_states` baselines.
- **Web Admin: Plugins & Templates page**: a new top-level page lists every Cordis plugin grouped as core, bundled template providers and extensions, with live state (running / off / error), hot on/off switches, live contributions (tools, templates, background loops) and a config editor that also works while a plugin is off. Registered templates are listed under their plugin with *Create job*; when no template plugin is on, an empty state explains that the core ships no hard-coded templates. Plugin cards moved here from System, which now holds the Secrets Vault only.
- **Web Admin: Automation shows scheduled jobs only**: status badges follow `effectiveStatus` (scheduled / paused / blocked). A job whose template plugin is off shows "插件未启用" with a hint that it resumes when the plugin is back, and Run/Preview are disabled (409 responses are explained). *Edit params* reopens the template form in edit mode and saves through `PATCH /api/jobs/:id`, keeping the job's id, schedule, target and history.
- **Web Admin: template form**: fields with `choices` (GitHub patrol `checks`) render as labeled checkboxes (preserving explicit empty `[]`), and an optional credential can be left empty for public-only checks.
- **Web Admin: vault and memory**: the vault keeps and shows authorizations for templates or plugins that are currently off; memories show "已自动整理" / "合并自旧记忆" badges from nightly consolidation.
- **Multi-user summoning in groups**: members who @-mention the bot at the same time now get concurrent replies instead of waiting in one chat-wide line. Turns run in per-caller (and per-topic) lanes, one member's rapid messages stay in order, and a member flooding their own lane only drops their own excess turns, without spending the group's shared rate limit. Each group caller gets an opaque upstream session key (a short hash, never a raw Telegram user id), the "typing…" indicator is reference-counted per topic and only starts once a turn holds a global slot, and queued turns aborted by shutdown no longer send a placeholder.
- **More natural default persona and owner awareness**: the default persona avoids stock AI phrasing, owner global rules are sent as high-priority System Layer 1 instructions, and the bot knows in the owner's DM which management capabilities it has.
- **Natural Markdown replies**: `FORMAT_RULES` lets the model write plain Markdown (folded sections use `:::details 标题` … `:::`, so Markdown inside renders properly). Web Push and digest output may use Markdown too; Web Push links are checked against the feed allowlist after the Markdown is compiled, and digest `msg:` citations are resolved for both HTML and Markdown links.
- **Slimmer sticker prompt**: the sticker list in the prompt shrinks from 120 to 32 entries, labeled stickers first.

### Fixed

- Unlisted Markdown links (`[label](https://…)`) in Web Push output are now stripped exactly like unlisted HTML links.
- `Semaphore` no longer lets a newcomer steal a slot from a woken waiter, so the global turn limit is never exceeded.
- A sticker shorthand such as `<s125/>` is now stripped instead of leaking into the reply; tags inside tilde fences, double-backtick code spans and `href` attributes are left alone, code whitespace is preserved, and the tag patterns no longer backtrack on long whitespace runs.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`: only the commented image tag example now points to this release. No setting was added, removed or renamed.

```diff
-# TGSEEK_VERSION=v0.3.0
+# TGSEEK_VERSION=v0.3.1
```

### Upgrade Notes

- Drop-in upgrade from `v0.3.0` (database schema remains `v11`). Existing `playbooks-builtin` settings and scheduled `github-security-watch` / `http-json-watch` jobs carry over transparently.

## [v0.3.0] - 2026-12-08

### Added

- **Task templates**: Playbooks now declare template metadata (`setup`: default cron, required credentials, form fields). `job_manage action=templates` tells the model which templates exist, what they need and whether a credential is ready, so "enable the GitHub patrol" gets a concrete next step instead of "this task was never created".
- **Template API**: `GET /api/playbooks` now returns each template's fields, credential candidates and readiness; `POST /api/jobs` creates a playbook job from a template as the owner, with the same parameter, credential, cron-gap and job-cap checks as the chat tool.
- **Create jobs from templates in the Web Admin**: Automation → Task templates shows readiness and a "Create job" form (target chat, cron, generated fields, authorized credential picker), backed by `POST /api/jobs`.
- **Compile-time plugin SDK (Schema v11)**: Developers can add tools, task templates, background loops and per-chat storage as extension plugins compiled into the binary. Plugins live in `plugins/<id>/`, are listed in `plugins/index.ts`, import only `@tgseek/sdk`, and run under the same RBAC, scope isolation, read-only egress and write-only vault rules as built-in code. Additive migration `v11` adds `plugin_kv`. Guide: [docs/plugin-sdk.md](docs/plugin-sdk.md); tested example: `examples/plugins/chat-notes`.
- **Extension plugins in the Web Admin**: System → Extension plugins lists each plugin with its version, what it registered and why it failed to start, with an on/off switch and a JSON config editor. The vault drawer can authorize a credential for a plugin (`plugin:<id>`), and templates provided by plugins appear under Automation → Task templates with the plugin's name.

### Changed

- `job_manage create kind=playbook` binds the owner's only authorized credential automatically and uses the template's default schedule when none is given.
- The vault drawer suggests the credential kind required by the selected templates.
- Playbook parameter errors now read `参数无效：…` (was `playbookParams 无效：…`).
- Plugin changes in the Web Admin now explain failures: `400 配置无效：…` for a rejected config, `409 插件没有启动：…` when a plugin fails to start.
- **Web Admin visual redesign**: one design system (`web-admin/src/lib/styles.css`) and shared components (`PageHeader`, `Section`, `Stats`, `Badge`, `Field`, `Tabs`, `Setting`, `Notice`) replace per-page styling. Pages use an inset main panel, aligned stat grids, tables with right-aligned actions and fixed catalog columns, a split chat workspace, and single-column drawer forms; pinned memories list first. The usage chart tooltip is positioned with classes only, and `<svelte:element>` is no longer used, so the bundle ships no inline-style code under the strict CSP.
- Release notes now always list changes to `compose.yaml` and `.env.example` under **Configuration Changes**, with the exact changed lines; `pnpm run release:check` and the tag CI job verify this against the previous release.

### Fixed

- A built-in task template switched off under Automation → Task templates no longer disappears from the list, so it can be switched back on.

### Configuration Changes

- `compose.yaml`: No changes.
- `.env.example`: only the commented image tag example now points to this release. No setting was added, removed or renamed.

```diff
-# TGSEEK_VERSION=v0.2.2
+# TGSEEK_VERSION=v0.3.0
```

### Upgrade Notes

- Upgrading from `v0.2.2` runs additive migration `v11` automatically on startup (`schemaFrom: 10` → `schemaTo: 11`), adding `plugin_kv`. No `.env` or `compose.yaml` changes are required; to pin this release, set `TGSEEK_VERSION=v0.3.0`.
- Custom Docker builds must keep the new `COPY plugins ./plugins` step in the `Dockerfile`.

## [v0.2.2] - 2026-12-07

### Added

- **Multi-Model Provider Catalog & Per-Model Overrides (Schema v10)**: Added additive migration `v10` (`provider_models`), `sys_provider_models` (owner DM), and Web Admin endpoints (`GET/POST/DELETE /api/providers/:id/models`, `DELETE /api/providers/:id`) so multi-model gateways such as `opencode-go` and `openrouter` can pull upstream `/models`, define custom models, and override `protocol`, `baseUrl` (auto-matched for `opencode-go`), and `supportsVision` per model.
- **Rolling Summary Clear API (`DELETE /api/summaries`)**: Added one-click summary clearing in the Web Admin Console and API so polluted or outdated L1 summaries can be reset cleanly.
- **Group Thinking Placeholder**: Explicit group mentions/replies now send a temporary `<i>思考中…</i>` placeholder message and edit it in place with the final rich reply (with automatic fallback to `sendRichMessage` if editing fails, and automatic deletion on sticker-only/empty replies), complementing private-chat `sendRichMessageDraft`.
- **Sticker Library `delete` Action**: Added `action="delete"` to `sys_sticker_manage` (owner DM) to remove individual stickers or an entire pack from the local SQLite library.

### Changed

- **All bot texts are now Telegram rich messages**: `TelegramActionPort` sends every outgoing text with `sendRichMessage` (`rich_message.html` for formatted replies, `rich_message.blocks` paragraphs for plain text), edits with `editMessageText` + `rich_message`, and streams private-chat drafts with `sendRichMessageDraft`. Markup that Telegram rejects is re-sent as plain paragraph blocks. Photos, albums, stickers and documents keep their native media methods.

### Fixed

- **Embedded Web Admin Console Rebuilt in Svelte 5 & `\uXXXX` Encoding Bug**: Rebuilt the zero-CDN Web Admin Console as a Svelte 5 + Vite app (`web-admin/`, dev dependencies only) embedded into the binary by `pnpm run build:ui` (`scripts/build-web-admin.ts` → `src/web-admin/assets.generated.ts`). Five sections (Status, Models, Chats & Memory, Automation, System), a monochrome light/dark design, slide-over drawers, inline model tests, upstream model picker, per-chat memory/summary/ACL tabs, and unified jobs + playbook templates. Overview now also returns hourly 24h usage and per-model average latency. Eliminated `String.raw` template literals that caused `bun build --compile` to emit literal `\u767B\u5F55...` escapes in compiled binaries, backed by a regression test.
- **Instruction Following & Action-Hallucination Guard**: Added a deterministic guard in `runAgentLoop` (`looksLikeUnperformedActionClaim`) that intercepts responses claiming completed side-effecting actions when zero tools were called and forces a single corrective retry; tightened execution truthfulness prompts, `mod_kick_ban` (`revokeMessages`), and owner global memory (`scope: "global"`) guidance.
- **L1 Rolling Summary Hygiene**: Rewrote `ROLLING_SUMMARY_PROMPT` to strictly exclude bot internal configuration, permissions, and capabilities, rewrite concisely in place (no append bloat), and clip cleanly at sentence/line boundaries instead of mid-word truncation.
- **Sticker Pack Sync Pruning**: `syncStickerPack()` now automatically prunes local stickers from a pack that have been removed from Telegram's sticker set (reporting `removed` in the sync summary, preserving meanings/enabled flags of surviving stickers, and guarding against empty remote responses).

### Removed

- Link preview controls: rich messages have no link preview cards, so `channel_publish` no longer takes `linkPreview`, and RSS pushes, digests, playbook reports and verification prompts no longer set `link_preview_options`.

### Upgrade Notes

- Upgrading from `v0.2.1` runs additive migration `v10` automatically on startup (`schemaFrom: 9` → `schemaTo: 10`), adding `provider_models`. No `.env` changes are required.
- If a chat accumulated a stale L1 rolling summary under `v0.2.1`, you can clear it in one click under **Chats & Memory → Summary** in the Web Admin Console.

## [v0.2.1] - 2026-12-07

### Added

- **AI-Native Bilingual Documentation & Governance**:
  - Added canonical `AGENTS.md` (and `CLAUDE.md` pointer) defining repository map, hard architectural invariants, toolchain commands, and change workflow.
  - Restructured documentation to English default (`README.md`, `docs/README.md`, `docs/spec.md`, `docs/roadmap.md`, `docs/manual-test.md`, `CHANGELOG.md`) with synchronized Simplified Chinese companions (`README.zh-CN.md`, `docs/zh-CN/*`).
- **Tiered Memory v3, Owner Global Memory & Flexible Persona (Phase 6)**:
  - Added owner-only Global Memory (`scope="global"`, up to 10 pinned rules) manageable from both DMs and groups, injected across all chats while keeping per-chat memories strictly isolated.
  - Enabled `sys_persona_update` for the owner in both groups and DMs with an `append` mode; softened the default persona so renaming and self-reference updates work naturally while keeping tone variations active.
  - Added additive migrations `v8` (`chat_summaries`, `memories.supersedes_id`/`consolidated_at`) and `v9` (`plugin_configs`, `action_tokens`): L1 `RollingSummaryService` (incremental summary every 40 messages), L2 nightly `consolidateMemories` deduplication (never modifies pinned/global entries), persisted plugin toggles, and persisted action tokens.
- **Zero-CDN Embedded Web Admin Console (Phase 6)**:
  - Added `src/web-admin/` and the `web-admin` Cordis plugin, compiled into the single binary and disabled by default (`ADMIN_WEB_ENABLED=false`).
  - Dual network/security guardrails: defaults to `127.0.0.1:8787`, requires `ADMIN_WEB_TRUST_PROXY_BIND=true` for non-loopback binds, constant-time token/password auth, `HttpOnly + SameSite=Strict` cookies, CSRF checks, strict `script-src 'self'` CSP, and 5-failure/15m IP lockout.
  - Six management views: Overview & Usage, Plugins (hot start/stop), Models & Providers (masked keys), Chats & Memory (global memory, persona, L1 summaries), Jobs & Playbooks (L3 state & dry-run preview), and Write-Only Secrets Vault.
- **Cordis Plugin Microkernel & Decoupled Conversation Core (Phase 4)**:
  - Introduced `cordis` (pure ESM microkernel; runtime dependencies 4 → 5), `src/kernel/` (`createKernel`, typed `CoreServices`, `PluginManager`, `useTool`/`useChannel`/`useInterval`) with LIFO cleanup, dynamic `ToolExecutor.register`/`registerOn`, platform-agnostic `src/agent/conversation.ts`, and `src/plugins/channel-telegram.ts`.
- **Telegram Rich Formatting, Streaming Drafts & Scoped Actions (Phase 4)**:
  - Added `src/format/`: zero-dependency GFM-subset Markdown AST parser, CJK display-width 3-tier adaptive tables (auto-folding >20 rows with in-memory `.md` attachment), Telegram HTML compiler, `<tg-time>`/`<tg-emoji>` entity support, `DraftStreamer` (`sendMessageDraft` with 250ms throttle & `typing` fallback), and RBAC-verified `ActionTokenStore` (`act:*`).
- **4-Protocol Multimodal Vision (Phase 4)**:
  - Extended `LlmMessage` user content to `string | LlmContentPart[]` across `openai`, `openai-responses`, `anthropic`, and `gemini`; added `modelSupportsVision()` and in-memory `src/bot/media.ts` (≤2 images, ≤4 MB, JPEG/PNG/WebP magic-byte check, zero disk writes).
- **Write-Only Secrets Vault, Read-Only Connectors & Hybrid Playbooks (Phase 5)**:
  - Added migration `v7` (`secrets`, `task_states`, `task_runs`, `scheduled_jobs.playbook_id`), AES-256-GCM + AAD `SecretsVault` (`.env`-only `SECRET_ENCRYPTION_KEY`, redaction preload), and `sys_secret_manage`.
  - Added protocol-level read-only `ReadOnlyHttpClient` (blocking write verbs & GraphQL mutations), `GitHubReadOnlyClient` (full pagination, explicit `CoverageGap`), and `AdvisoryLookupClient` (GHSA, OSV, NVD, CISA KEV).
  - Added three-stage `PlaybookRunner` (collect → LLM triage → render/deliver → atomic state commit), `playbooks-builtin` plugin, `github-security-watch`, and `http-json-watch`, integrated into `job_manage` (`kind=playbook`) and `JobRunner` (15m timeout, 90-day `task_runs` retention).

### Upgrade Notes

- Back up `./data` before upgrading (stop `tgseek` first so SQLite WAL flushes cleanly), then pull and restart with `TGSEEK_VERSION=v0.2.1`.
- SQLite migrates automatically from `v6` to `v9` (strictly additive: `secrets`, `task_states`, `task_runs`, `scheduled_jobs.playbook_id`, `chat_summaries`, `memories.supersedes_id`/`consolidated_at`, `plugin_configs`, `action_tokens`). Rolling back to `v0.2.0` requires restoring your `./data` backup.
- **Optional Secrets Vault**: Set `SECRET_ENCRYPTION_KEY` (`openssl rand -hex 32`) in `.env` to enable encrypted Playbook credentials.
- **Optional Embedded Web Admin**: Off by default (`ADMIN_WEB_ENABLED=false`). To enable in Docker, publish `127.0.0.1:8787:8787` in `compose.yaml` and set `ADMIN_WEB_ENABLED=true`, `ADMIN_WEB_BIND=0.0.0.0`, `ADMIN_WEB_TRUST_PROXY_BIND=true`, and `ADMIN_AUTH_TOKEN` (or `ADMIN_PASSWORD_HASH`) in `.env`.

## [v0.2.0] - 2026-12-07

### Added

- **Multi-Provider Expansion & Protocol Upgrades**:
  - Added `openai-responses` protocol adapter (`src/llm/adapters/openai-responses.ts`) with tool calling, JSON mode, reasoning pass-through, and cached token accounting.
  - Added built-in provider preset catalog (`src/llm/presets.ts`: `opencode-go`, `openai`, `openai-responses`, `anthropic`, `gemini`, `openrouter`, `deepseek`, `xai`, `groq`, `ollama`) and generic cold-start env vars (`LLM_PRESET`, `LLM_PROVIDER_ID`, `LLM_PROTOCOL`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_DEFAULT_MODEL`, backwards compatible with `OPENCODE_GO_*`).
- **24/7 High Availability, Rate Limiting & Observability**:
  - Upgraded free fallback model to an ordered backup chain (up to 3 verified backups); updating a provider clears its cooldown immediately.
  - Added migration `v5` (`usage_events`, 30-day retention with daily `PRAGMA wal_checkpoint(PASSIVE)`), `sys_status` ops panel, `ChatRateLimiter` (`RATE_LIMIT_CHAT_PER_MIN=20`, `RATE_LIMIT_USER_PER_MIN=8`, owner exempt), and polling-bound healthcheck heartbeat.
- **Smart Memory v2 & Forum Topics**:
  - Added migration `v6` (`memories.category`/`pinned`/`expires_at`/`updated_at`, `messages.thread_id`), CJK bigram recall supplement, `memory_update` / `memory_list`, compact timestamps with ≥2h dividers, and per-topic Forum isolation.
- **Multi-Channel Abstraction Foundation**:
  - Added `src/channels/` (`ChannelPort`, `ChannelAdapter`, `ChannelRegistry`, `TelegramChannelPort`, cross-platform renderer) and extended `src/scope.ts`.

### Changed

- Free fallback failure alerts now list exact per-candidate rejection reasons.
- Startup `web access` log explicitly separates proxied vs direct traffic; smoke test verifies Telegram and LLM requests never traverse `WEB_PROXY`.

### Fixed

- Restricted `x-opencode-session` header to OpenCode Go endpoints only.
- Handled `max_completion_tokens` (and omitted unsupported `temperature`) for OpenAI reasoning models (`o1`/`o3`/`o4`/`gpt-5`).
- Preserved Anthropic `thinking` / `redacted_thinking` blocks across multi-turn tool loops.
- Retried `WEB_PROXY` startup self-check across ~2 minutes (5/10/15/30/60s) so `warpsocks` can finish WARP registration cleanly.
- Raised default `guard` slot budget from 1024 tokens / 20s to 4096 tokens / 60s to prevent reasoning-model truncation.
- Anchored conversation, active-chat, and `agent` prompts to current time and actual chat history.

### Upgrade Notes

- Back up `./data`, then run `TGSEEK_VERSION=v0.2.0 docker compose pull && TGSEEK_VERSION=v0.2.0 docker compose up -d`.
- SQLite migrates automatically from `v4` to `v6` (additive only); rolling back to `v0.1.x` requires restoring the `./data` backup.
- **Behavior change**: Chat rate limiting is enabled by default (`20`/min per group, `8`/min per user, owner exempt). Adjust `RATE_LIMIT_CHAT_PER_MIN` or set `0` to disable.
- Unmodified `guard` slots at `1024 / 20s` are automatically upgraded to `4096 / 60s`.

## [v0.1.1] - 2026-12-07

### Added

- Owner cross-chat dispatch, flexible target resolution (`@username`, `t.me/...`, `t.me/c/...`, chat title, `chat_id`), `forward_origin` archiving, `chat_lookup`, `chat_history_query`, in-memory `chat_history_export` (`.md`/`.txt`/`.json`), and in-place `job_manage` `update`.
- Automatic free fallback model discovery & failover (`sys_fallback_manage`).
- Fail-closed outbound `WEB_PROXY` (`socks5h://`, `socks5://`, `http(s)://`) with an in-process authenticated HTTP CONNECT bridge and commented `warpsocks` service in `compose.yaml`.
- Server privacy redactor (auto-detected public IPv4/IPv6 `/64`, interface IPs, `SENSITIVE_VALUES`, API keys) and `WEB_DIRECT_ACCESS=owner`.
- Migration `v4` (`chat_configs.username`, `is_member`) and `docs/manual-test.md`.

### Changed

- Refined default persona tone variations and removed repetitive sleep catchphrases and backend jargon.
- Renamed chat target parameters across `job_manage`, `digest_generate`, `channel_publish`, and `sys_inspect_chats` to accept flexible targets.

### Fixed

- Rejected invalid calendar dates (e.g., `2026-02-30`) for one-shot scheduled jobs.

### Upgrade Notes

- Back up `./data` before upgrading; SQLite migrates automatically from `v3` to `v4`.
- Without `WEB_PROXY`, direct outbound web fetches now default to `WEB_DIRECT_ACCESS=owner`.

## [v0.1.0] - 2026-12-07

Initial public release covering Phases 1–3:

- **Phase 1**: Dual-mode AI join verification, natural-language moderation, Scoped RBAC, multi-protocol LLM gateway, per-group isolated memory, silent message archiving, Telegram HTML gateway, persona & stickers.
- **Phase 2**: Group/channel digests (`digest_generate`), SSRF-guarded web/RSS fetch (`web_fetch_clean`), and channel publishing (`channel_publish`).
- **Phase 3**: Persistent `croner` scheduler (`digest`, `web_push`, `mod_curfew`, `active_chat`, `agent`) and migration `v3`.
- **Release Engineering**: Multi-arch Distroless images (`ghcr.io/dejavumoe/tgseek`), standalone binaries with `SHA256SUMS`, and `mise.toml` pinned toolchain.
