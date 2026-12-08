# Roadmap & Progress Tracker

English | [简体中文](zh-CN/roadmap.md)

> **Current baseline**: branch `v0.4.0` — milestones M0–M6 complete, ready to tag `v0.4.0` once the [release checklist](#4-release-checklist) is done. Latest published release: `v0.3.3`. Database schema `v1` (fresh; v0.3.x databases are not migrated).
>
> **Verification baseline (M6)**: `pnpm run build:ui` · `pnpm run typecheck` (0 errors) · `pnpm test` (Linux: 619 pass / 0 fail, 43 files; Windows: 616 pass / 3 skip / 0 fail) · `pnpm run build` · `pnpm run release:check` and `check-release-notes.ts Unreleased` · `bash scripts/smoke.sh` (`SMOKE OK` on Debian WSL2 + Docker Desktop).

---

## 1. v0.4.0 Milestones

v0.4.0 is a clean break from v0.3.x: no configuration, database or platform code is carried over. The core is platform-agnostic and every chat platform is a runtime channel plugin. Architecture: [spec.md](spec.md).

| Milestone | Scope | Where | Status |
| --- | --- | --- | --- |
| **M0-A** | `debian:13-slim` Bun runtime image (non-root `10001`, `bun`/`node`/`uv` for stdio MCP), trimmed environment and `compose.yaml` | core | **Done** |
| **M0-B** | Official marketplace repository: TypeScript ESM build and index pipeline, `schemaVersion: 2`, MIT license, `master` branch | `tgseek-plugins` | **Done** |
| **M1** | Platform-agnostic core, master key file, schema `v1`, first-boot token, forced setup, password + TOTP, owner pairing | core | **Done** |
| **M2** | Dynamic ESM plugin engine, host virtual modules, SDK v2, six permission domains and approval, Marketplace v2 | core | **Done** |
| **M3** | Multi-instance channel manager, unified ingress, three-layer persona, skills, MCP (HTTP / SSE / stdio), egress routing, live logs, playground | core | **Done** |
| **M4** | Official channel plugins (Telegram, Discord, Feishu / Lark, Slack, OneBot v11) and schemaVersion 2 feature plugins | `tgseek-plugins` | **Done** |
| **M5** | Web Admin Console redesign: seven sections, drawers, themes, English / Chinese, setup wizard with QR code | core | **Done** |
| **M6** | End-to-end and container verification, CI aligned with the runtime bundle, bilingual documentation rewrite | core | **Done** |

### M0–M1 — Runtime image & core

- [x] `debian:13-slim` image running `bun run /app/dist/index.js` as PID 1, user `tgseek` (`10001:10001`), read-only root, `cap_drop: ALL`, `no-new-privileges`; multi-arch without `--compile`
- [x] Five-variable environment; Web Admin always on; everything else in runtime settings
- [x] Master key file `<DATA_DIR>/.secret_key` (`0600`, HKDF subkeys, fail closed)
- [x] Fresh schema `v1` in `tgseek.sqlite` with TEXT ids and scope keys
- [x] One-time token banner, `403 ADMIN_SETUP_REQUIRED`, username + password, TOTP and recovery codes, `--reset-admin`, `GET /api/healthz`
- [x] Owner pairing per channel instance; platform code removed from the core (`grammy` gone)

### M2 — Plugin engine

- [x] Content-addressed bundles in `<DATA_DIR>/plugins/<id>/<sha256>.mjs`, SHA-256 re-check at every start
- [x] `Bun.plugin` virtual modules sharing `@tgseek/sdk`, `cordis`, `zod`; import screening
- [x] SDK v2 (`definePlugin`, `defineTool`, `definePlaybook`, `defineChannelDriver`), `PluginApi` checked against approved permissions
- [x] Six permission domains, `diffPermissions`, approval bound to `permissionsHash`; installs start disabled; hot upgrade with rollback
- [x] Marketplace v2 (official `master` index, custom sources, HTTPS URLs, upload)

### M3 — Channels, agent & egress

- [x] `ChannelManager` (CRUD, lifecycle, schema validation, live status), `/webhooks/channel/<id>` and `/ws/channel/<id>`
- [x] Three-layer persona with per-chat overrides; `SKILL.md` skills with `skill_read`
- [x] MCP `streamable-http`, `sse`, `stdio` with per-tool enable / write / destructive switches
- [x] `ProxyRouter` with `webAndPlugins` / `llm` / `channelsDefault` policies, fail closed
- [x] Live logs (`/api/logs/recent`, SSE `/api/logs/stream`), model playground, proxy status

### M4 — Official plugins (`DejavuMoe/tgseek-plugins`)

- [x] `channel-telegram` (polling / webhook, drafts), `channel-discord` (Gateway / Interactions), `channel-feishu` (long connection / webhook, CardKit), `channel-slack` (Socket Mode / Events), `channel-onebot` (forward WS / reverse WS / HTTP POST)
- [x] Feature plugins `chat-notes`, `web-toolkit`, `github-watch`, `http-json-watch`, `release-watch`, `rss-watch`
- [x] Honest protocol fallbacks: numbered replies on QQ, hide / recall mutes on Slack and Feishu, WebSocket transports refuse `proxy` mode

### M5 — Web Admin Console

- [x] Dashboard + drawers in seven sections, themes and accents, English / Chinese
- [x] Setup wizard with inline SVG QR code, channels and owner pairing, persona, skills, RBAC matrix, marketplace and MCP, automation, vault, egress, playground, live-log terminal

### M6 — Verification & documentation

- [x] `test/e2e-v040.test.ts`: real process, 2FA setup, official OneBot v11 bundle uploaded and approved, channel instance, signed webhooks, `/pair`, mock model turn answered in the chat, skills, playground, recent logs without secrets, `SIGTERM`
- [x] `scripts/smoke.sh`: TOTP enrolment and second-factor sign-in, runtime hardening checks (`ReadonlyRootfs`, `CapDrop`, `CapEff = 0`, `NoNewPrivs`, uid / gid `10001`, PID 1, no extra environment)
- [x] POSIX-only MCP stdio tests guarded so `pnpm test` reports 0 failures on Windows and Linux
- [x] CI: bundle build check in the test job; release archive switched from compiled binaries to the runtime bundle with production `node_modules`
- [x] README, spec, roadmap, manual test, changelog and AGENTS rewritten for v0.4.0 in English and Chinese

---

## 2. Verification Metrics (M6)

| Check | Windows 11 (canonical tree) | Debian WSL2 (build mirror) |
| --- | --- | --- |
| `pnpm run build:ui` | OK | OK |
| `pnpm run typecheck` | 0 errors | 0 errors |
| `pnpm test` | 616 pass, 3 skip (POSIX-only), 0 fail, 43 files | 619 pass, 0 fail, 43 files |
| `pnpm run build` | `dist/index.js` | `dist/index.js` (2.4 MB + map) |
| `pnpm run release:check` | OK (`v0.3.3`); `Unreleased` section OK against `v0.3.3` | — (needs `.git`) |
| `bash scripts/smoke.sh` | — (needs Docker on Linux) | `SMOKE OK`, graceful stop < 1 s |

---

## 3. Known Limits Carried into v0.4.0

- WebSocket channel transports (Discord Gateway, Slack Socket Mode, Feishu long connection, OneBot forward WebSocket) cannot use the web proxy: `proxy` mode refuses to start them, other modes connect directly.
- The end-to-end test drives the OneBot v11 plugin against a mock implementation; other platforms are covered by the plugin repository's tests but not yet by a live-platform acceptance run.
- A TOTP step accepted before a restart can be accepted once more after it (replay protection is in memory).

---

## 4. Release Checklist

For `v0.4.0` (and every later tag):

- [ ] Push `DejavuMoe/tgseek-plugins` `master` (M0-B + M4) so the official marketplace index and bundles are online; then update the `plugins` submodule pointer in this repository to that commit.
- [ ] Set `package.json` `version` to `0.4.0`. Official plugins declare `minCoreVersion: 0.4.0`; a core reporting `v0.3.3` refuses them with `CORE_TOO_OLD` (the end-to-end test relaxes the requirement only while the core is older).
- [ ] Turn `[Unreleased]` of both changelogs into `## [v0.4.0] - YYYY-MM-DD`; keep **Configuration Changes** with every changed line of `compose.yaml` and `.env.example`.
- [ ] Update this roadmap's baseline.
- [ ] Run `pnpm run build:ui`, `pnpm run typecheck`, `pnpm test`, `pnpm run build`, `pnpm run release:check` and `bash scripts/smoke.sh`.
- [ ] Complete [manual-test.md](manual-test.md) on a VPS with at least one live channel.
- [ ] Push the `v0.4.0` tag; CI checks tag = version and the release notes, publishes images and the GitHub Release with the bundle archive.

---

## 5. v0.4.1 Backlog

- [ ] **Proxied WebSocket facade in the SDK**, so WebSocket transports follow `proxy` / `inherit` like HTTP.
- [ ] **Live-platform acceptance suite**: scripted checks against real Telegram, Discord, Feishu, Slack and OneBot test accounts.
- [ ] **Persistent TOTP replay window** across restarts.
- [ ] **Additional channels** (for example Matrix, LINE, WeCom, DingTalk) as plugins.
- [ ] **`template` and `skill` packages** in the marketplace (manifest kinds are reserved).
- [ ] **Remote plugins over MCP** (roadmap only until requested).

---

## 6. History (v0.1.0 – v0.3.3)

| Line | Scope | Release |
| --- | --- | --- |
| Phases 1–3 | Telegram bot: RBAC, AI join verification, moderation, memory, digests, web fetch, scheduler, fallback chain, privacy guard | `v0.1.0` – `v0.2.0` |
| Phases 4–6 | Cordis microkernel, rich formatting, vision, secrets vault, read-only playbooks, tiered memory v3, embedded console | `v0.2.1` |
| Templates & SDK | Task templates, console redesign, compile-time plugin SDK | `v0.3.0` |
| Marketplace & MCP | Declarative JSON plugins, marketplace submodule, Streamable HTTP MCP, sandbox sidecar, image vision | `v0.3.1` – `v0.3.3` |

Details of each release are in [CHANGELOG.md](../CHANGELOG.md).
