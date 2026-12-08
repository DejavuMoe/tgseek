# Roadmap & Progress

English | [简体中文](zh-CN/roadmap.md)

> **Current baseline**: `v0.4.4` released on `master`, schema `v1` (`tgseek.sqlite`). Seven official channel plugins, six feature/playbook plugins, and four curated `SKILL.md` skill packs are live in [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins) (`master`).
>
> **Verification baseline**: `pnpm run build:ui` · `pnpm run typecheck` (0 errors) · `pnpm test` (677 tests across 48 files) · `pnpm run build` · `pnpm run accept:live` · `pnpm run release:check` · `plugins/`: `bun test` (196 pass / 0 fail) & `build-plugins.ts --check`.

---

## 1. v0.4.5+ Backlog

- [ ] **Additional official channel plugins** — DingTalk (钉钉), Matrix, and LINE in `DejavuMoe/tgseek-plugins`.
- [ ] **Marketplace `template` packages** — standalone playbook template packages (manifest `kind` reserved in `schemaVersion: 2`).
- [ ] **Remote plugins over MCP** — roadmap-only until requested.

---

## 2. Shipped (v0.4.0 – v0.4.4)

Architectural details live in [spec.md](spec.md) and [plugin-sdk.md](plugin-sdk.md); full release notes live in [CHANGELOG.md](../CHANGELOG.md).

| Release | Highlights |
| --- | --- |
| **`v0.4.0`** | Platform-agnostic Cordis v4 core on `debian:13-slim` (non-root `10001`, 3 runtime deps, 5 env vars); fresh SQLite WAL schema `v1`; `<DATA_DIR>/.secret_key` + forced first-boot setup (Argon2id + RFC 6238 TOTP + `--reset-admin`); dynamic ESM plugin engine (`<sha256>.mjs`, `Bun.plugin` host singletons, 6 permission domains & approval); multi-instance `ChannelManager` + unified `/webhooks/channel/<id>` & `/ws/channel/<id>` ingress; 3-layer persona, `SKILL.md` skills, full MCP (`streamable-http`/`sse`/`stdio`), hot `ProxyRouter`, redacted SSE logs, playground; 7-section Svelte 5 Web Admin Console; 5 official channel plugins + 6 v2 feature/playbook plugins in `tgseek-plugins`. |
| **`v0.4.1`** | `DriverInfo.secretKinds` exposed from plugin manifests; credentials-first channel drawer with automatic Vault `kind` pre-fill, custom kind input, and mismatch warnings; create-disabled → release secrets → start ordering; Web Admin UI polish (template picker cards, fit-content segmented controls, wider button/switch spacing, accent swatches moved to **System & Security → General**). |
| **`v0.4.2`** | Proxied WebSocket facade (`ctx.ws.connect`) wired to `ProxyRouter` across all 5 WS channel plugins; persistent TOTP replay protection (`admin.totp_last_step`); opt-in owner-only assistant sandbox (`sandbox_exec` / file tools in `<DATA_DIR>/sandbox`, `git`/`curl`/`jq` in image); marketplace `SKILL.md` skill packs (SHA-256 verified, 4 official skills); official **WeCom (企业微信)** channel plugin (`channel-wecom`); opt-in live-platform acceptance script (`scripts/live-accept.ts`). |
| **`v0.4.3`** | `ChannelDirectory.getUserProfile` (`channel-telegram` v1.1.0 avatar + bio lookup), `mod_inspect_user` visual moderation tool, and per-chat opt-in join visual anti-spam (`profileCheckEnabled`); generic `awaiting_qr` inline SVG QR code binding UI with 2.5s auto-polling; official **Personal WeChat ClawBot** channel plugin (`channel-weixin`, Tencent iLink Bot API). |
| **`v0.4.4`** | Web Admin fallback model configuration (`PUT /api/llm/fallback`, `FallbackDrawer.svelte`); General tab first under System & Security; section header, two-column card and RBAC matrix alignment fixes; content-hashed asset URLs (`?v=<hash>`) with `Cache-Control: no-cache` and skill install fallback. |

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
