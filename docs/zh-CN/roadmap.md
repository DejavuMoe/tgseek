# 路线图与进度

[English](../roadmap.md) | 简体中文

> **当前基线**：`master` 已发布 **`v0.4.4`**，数据库结构 `v1`（`tgseek.sqlite`）。官方插件市场 [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins)（`master`）已上线 7 个官方通道插件、6 个工具/任务插件与 4 个精选 `SKILL.md` 技能包。
>
> **验证基线**：`pnpm run build:ui` · `pnpm run typecheck`（0 错误）· `pnpm test`（48 文件 677 项测试）· `pnpm run build` · `pnpm run accept:live` · `pnpm run release:check` · `plugins/`：`bun test`（196 通过 / 0 失败）与 `build-plugins.ts --check`。

---

## 1. v0.4.5+ 待办

- [ ] **更多官方通道插件** — 在 `DejavuMoe/tgseek-plugins` 补充钉钉（DingTalk）、Matrix、LINE。
- [ ] **插件市场独立 `template` 包** — 独立任务模板包（清单 `kind` 已在 `schemaVersion: 2` 预留）。
- [ ] **基于 MCP 的远程插件** — 仅作远期路线图储备，有需求时再实施。

---

## 2. 已完成里程碑（v0.4.0 – v0.4.4）

详细架构见 [spec.md](spec.md) 与 [plugin-sdk.md](plugin-sdk.md)，完整变更记录见 [CHANGELOG.md](CHANGELOG.md)。

| 版本 | 核心交付 |
| --- | --- |
| **`v0.4.0`** | 基于 Cordis v4 的平台无关核心与 `debian:13-slim` 非 root（`10001`）镜像（3 个生产依赖、5 个环境变量）；全新 SQLite WAL 结构 `v1`；`<DATA_DIR>/.secret_key` 与强制首次设置（Argon2id + RFC 6238 TOTP + `--reset-admin`）；动态 ESM 插件引擎（`<sha256>.mjs`、`Bun.plugin` 宿主单例、六域权限审阅与热升级）；多实例 `ChannelManager` 与统一 `/webhooks/channel/<id>`、`/ws/channel/<id>` 入口；三层人设、`SKILL.md` 技能、全传输 MCP（`streamable-http`/`sse`/`stdio`）、热重载 `ProxyRouter`、脱敏 SSE 实时日志、模型试验场；七分区 Svelte 5 管理后台；官方市场 5 个通道插件 + 6 个 v2 工具/任务插件。 |
| **`v0.4.1`** | `DriverInfo.secretKinds` 暴露通道允许的凭据类型；通道抽屉将「凭据（保险箱）」提前至表单顶部，在线新建凭据自动预填对应 `kind`、支持自定义类型并对不匹配凭据告警；修正「先创建停用 → 写入/授权凭据 → 再启动」顺序；管理后台样式统一（任务模板卡片、紧贴内容的分段开关、增大按钮与开关间距、主题色切入 **系统与安全 → 通用**）。 |
| **`v0.4.2`** | `@tgseek/sdk` 可代理 WebSocket 门面（`ctx.ws.connect`，覆盖 5 个长连接通道）；跨重启持久化 TOTP 防重放（`admin.totp_last_step`）；默认关闭、仅所有者可用的助手沙盒（`sandbox_exec` 与工作区文件工具、镜像内置 `git`/`curl`/`jq`）；插件市场 `SKILL.md` 技能包（SHA-256 校验、首批 4 个官方精选技能）；企业微信官方通道（`channel-wecom`）；按环境变量触发的真实平台验收脚本（`scripts/live-accept.ts`）。 |
| **`v0.4.3`** | `ChannelDirectory.getUserProfile`（`channel-telegram` v1.1.0 头像与简介拉取）、`mod_inspect_user` 群管视觉审查工具与按群可选的入群头像/简介视觉反广告（`profileCheckEnabled`）；平台无关的通用 `awaiting_qr` 二维码绑定 UI（内联 SVG + 2.5s 自动轮询）；官方 **个人微信 ClawBot** 通道插件（`channel-weixin`，腾讯官方 iLink Bot API）。 |
| **`v0.4.4`** | 管理后台直接配置备用模型（`PUT /api/llm/fallback`、`FallbackDrawer.svelte`）；「通用」标签页置顶；分区标题、双列卡片与权限矩阵对齐修复；静态资源内容哈希（`?v=<hash>`）与 `Cache-Control: no-cache` 防旧缓存及技能安装兜底。 |

> **v0.4 之前历史（`v0.1.0` – `v0.3.3`）**：早期单 Telegram 平台架构，与 v0.4.x 的数据库及 `.env` 不兼容（无迁移路径），历史记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 4. 发版检查清单

每次推送 `vX.Y.Z` 标签前：

- [ ] 若改动了官方插件，先推送 `DejavuMoe/tgseek-plugins` 的 `master`，再更新本仓库 `plugins` 子模块指针。
- [ ] 更新 `package.json` 的 `version`（以及 `.env.example`、`README*.md` 中的 `TGSEEK_VERSION`）。
- [ ] 将中英文 `CHANGELOG.md` 的 `[Unreleased]` 归档为 `## [vX.Y.Z] - YYYY-MM-DD`，并在 `### Configuration Changes` / `### 配置变更` 中准确列出 `compose.yaml` 与 `.env.example` 的差异。
- [ ] 同步更新 `docs/roadmap.md` 与 `docs/zh-CN/roadmap.md` 的基线。
- [ ] 运行 `pnpm run build:ui`、`pnpm run typecheck`、`pnpm test`、`pnpm run build`、`pnpm run release:check`，以及 `bash scripts/smoke.sh`（Linux/WSL）。
- [ ] 推送注释标签 `vX.Y.Z`，确认 CI 成功发布多架构 GHCR 镜像与 GitHub Release 归档。
