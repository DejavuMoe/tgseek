# Roadmap & Progress

English | [简体中文](zh-CN/roadmap.md)

> **Current baseline**: `v0.4.1` released on `master`, schema `v1` (`tgseek.sqlite`). Six official channel plugins and six feature/playbook plugins are live in [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins) (`master`).
>
> **Verification baseline**: `pnpm run build:ui` · `pnpm run typecheck` (0 errors) · `pnpm test` (Linux: 619 pass / 0 fail; Windows: 616 pass / 3 POSIX skip / 0 fail, 43 files) · `pnpm run build` · `pnpm run release:check` · `bash scripts/smoke.sh` (`SMOKE OK`) · `plugins/`: `bun test` (160 pass / 0 fail) & `build-plugins.ts --check`.

---

## 1. v0.4.2 Roadmap

### High-priority (Core & Security)

- [ ] **Proxied WebSocket facade in `@tgseek/sdk`** — expose a `ProxyRouter`-backed WebSocket client on `ChannelInstanceContext` so WebSocket channel transports (Discord Gateway, Slack Socket Mode, Feishu long connection, WeCom AI Bot long connection, OneBot forward WS) honor `proxy` and `inherit` policies just like HTTP.
- [ ] **Persistent TOTP replay protection** — persist the last accepted 30-second TOTP step in SQLite so a code cannot be replayed once across a process restart.

### Ecosystem & Channels

- [ ] **Additional official channel plugins** — DingTalk (钉钉), Matrix, and LINE in `DejavuMoe/tgseek-plugins` (WeCom / 企业微信 shipped as `channel-wecom`).
- [ ] **Marketplace `skill` and `template` packages** — wire one-click install/update of community `SKILL.md` skill packs and standalone templates through the marketplace (manifest `kind` is already reserved in `schemaVersion: 2`).

### QA & Long-term

- [ ] **Live-platform acceptance suite** — opt-in scripted checks driven by environment credentials for real Telegram, Discord, Feishu, Slack, OneBot, and WeCom test accounts (complementing [manual-test.md](manual-test.md)).
- [ ] **Remote plugins over MCP** — roadmap-only until requested.

---

## 2. Known Limits (v0.4.1)

- **WebSocket egress**: WebSocket channel transports do not yet route through the web proxy; `proxy` mode fails closed (refuses to start), while `direct` and `inherit` connect directly. Use a webhook transport (or Telegram polling) when proxied egress is required.
- **TOTP replay across restart**: the replay window lives in memory, so a code accepted right before a restart could be accepted once more within the same 30 s step after restart.
- **Live-platform verification**: automated E2E tests exercise the real core + official OneBot v11 bundle; other channels are covered by unit/protocol suites in `tgseek-plugins` (160 tests) and manual VPS acceptance.

---

## 3. Shipped (v0.4.0 – v0.4.1)

Architectural details live in [spec.md](spec.md) and [plugin-sdk.md](plugin-sdk.md); full release notes live in [CHANGELOG.md](../CHANGELOG.md).

| Release | Highlights |
| --- | --- |
| **`v0.4.0`** | Platform-agnostic Cordis v4 core on `debian:13-slim` (non-root `10001`, 3 runtime deps, 5 env vars); fresh SQLite WAL schema `v1`; `<DATA_DIR>/.secret_key` + forced first-boot setup (Argon2id + RFC 6238 TOTP + `--reset-admin`); dynamic ESM plugin engine (`<sha256>.mjs`, `Bun.plugin` host singletons, 6 permission domains & approval); multi-instance `ChannelManager` + unified `/webhooks/channel/<id>` & `/ws/channel/<id>` ingress; 3-layer persona, `SKILL.md` skills, full MCP (`streamable-http`/`sse`/`stdio`), hot `ProxyRouter`, redacted SSE logs, playground; 7-section Svelte 5 Web Admin Console; 5 official channel plugins + 6 v2 feature/playbook plugins in `tgseek-plugins`. |
| **`v0.4.1`** | `DriverInfo.secretKinds` exposed from plugin manifests; credentials-first channel drawer with automatic Vault `kind` pre-fill, custom kind input, and mismatch warnings; create-disabled → release secrets → start ordering; Web Admin UI polish (template picker cards, fit-content segmented controls, wider button/switch spacing, accent swatches moved to **System & Security → General**). |
| **Marketplace (post-v0.4.1)** | Official **WeCom (企业微信)** channel plugin (`channel-wecom`: AI Bot WebSocket long connection with streaming/cards/proactive pushes/AES-256-CBC image decryption + Self-built App XML webhook/REST); removed legacy v1 `daily-rss-digest` template so all 12 marketplace items are v2 bundles. |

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
