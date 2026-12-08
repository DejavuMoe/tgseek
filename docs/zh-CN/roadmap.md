# 路线图与进度

[English](../roadmap.md) | 简体中文

> **当前基线**：`master` 已发布 **`v0.4.1`**，数据库结构 `v1`（`tgseek.sqlite`）。官方插件市场 [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins)（`master`）已上线 6 个官方通道插件与 6 个工具/任务插件（全部为 v2 包）。
>
> **验证基线**：`pnpm run build:ui` · `pnpm run typecheck`（0 错误）· `pnpm test`（Linux：619 通过 / 0 失败；Windows：616 通过 / 3 跳过 / 0 失败，43 个文件）· `pnpm run build` · `pnpm run release:check` · `bash scripts/smoke.sh`（`SMOKE OK`）· `plugins/`：`bun test`（160 通过 / 0 失败）与 `build-plugins.ts --check`。

---

## 1. v0.4.2 路线图（核心与插件已实施，待发版）

### 高优先级（核心与安全）

- [x] **SDK 可走代理的 WebSocket 门面** — `ctx.ws.connect(url, opts)` 接入 `ProxyRouter`（校验 `permissions.network` 并失败即关闭）；5 个长连接通道插件已优先接入 `ctx.ws` 并向下兼容旧版核心。
- [x] **跨重启持久化的 TOTP 防重放窗口** — 最近接受的 30 秒 TOTP 步长持久化到 `kv_settings`（`admin.totp_last_step`），重启后仍拒绝重放。
- [x] **可选仅所有者助手沙盒** — 默认关闭的 `sandbox_exec` / `sandbox_read_file` / `sandbox_write_file` / `sandbox_list_files`（限定于 `<DATA_DIR>/sandbox`，最小环境变量、超时强杀、输出截断与隐私脱敏，后台开关与 `Dockerfile` 内置 `git`/`curl`/`jq`）。

### 生态与通道扩展

- [x] **插件市场支持 `skill` 技能包** — 支持 `kind: "skill"` 索引、SHA-256 校验与一键安装/更新到 `SkillManager`（默认关闭），并在官方市场新增 4 个精选技能（`code-review`、`daily-briefing`、`log-triage`、`tech-translator`）。
- [ ] **更多官方通道插件** — 在 `DejavuMoe/tgseek-plugins` 补充钉钉（DingTalk）、Matrix、LINE（企业微信 `channel-wecom` 已上线）。

### 质量保障与远期储备

- [x] **真实平台验收测试套件** — 新增按环境变量触发的 `scripts/live-accept.ts`（`pnpm run accept:live`），覆盖 Telegram、Discord、飞书、Slack、OneBot、企业微信与 `/api/healthz`。
- [ ] **基于 MCP 的远程插件** — 仅作远期路线图储备，有需求时再实施。

---

## 2. 当前已知限制（v0.4.1）

- **WebSocket 出站代理**：WebSocket 通道接入方式暂不经由 Web 代理；`proxy` 模式下拒绝启动（失败即关闭），`direct` 与 `inherit` 模式直连。需要代理出站时请改用 Webhook 接入方式（Telegram 长轮询与所有 HTTP 请求均遵循代理）。
- **重启后的 TOTP 重放保护**：重放窗口当前保存在内存中，重启前刚刚使用过的验证码在重启后同一 30 秒步长内仍可能被接受一次。
- **真实平台验收**：自动化端到端测试覆盖真实核心进程 + 官方 OneBot v11 插件包；其余通道由 `tgseek-plugins` 的协议单测（160 项）与 VPS 手动验收覆盖。

---

## 3. 已完成里程碑（v0.4.0 – v0.4.1）

详细架构见 [spec.md](spec.md) 与 [plugin-sdk.md](plugin-sdk.md)，完整变更记录见 [CHANGELOG.md](CHANGELOG.md)。

| 版本 | 核心交付 |
| --- | --- |
| **`v0.4.0`** | 基于 Cordis v4 的平台无关核心与 `debian:13-slim` 非 root（`10001`）镜像（3 个生产依赖、5 个环境变量）；全新 SQLite WAL 结构 `v1`；`<DATA_DIR>/.secret_key` 与强制首次设置（Argon2id + RFC 6238 TOTP + `--reset-admin`）；动态 ESM 插件引擎（`<sha256>.mjs`、`Bun.plugin` 宿主单例、六域权限审阅与热升级）；多实例 `ChannelManager` 与统一 `/webhooks/channel/<id>`、`/ws/channel/<id>` 入口；三层人设、`SKILL.md` 技能、全传输 MCP（`streamable-http`/`sse`/`stdio`）、热重载 `ProxyRouter`、脱敏 SSE 实时日志、模型试验场；七分区 Svelte 5 管理后台；官方市场 5 个通道插件 + 6 个 v2 工具/任务插件。 |
| **`v0.4.1`** | `DriverInfo.secretKinds` 暴露通道允许的凭据类型；通道抽屉将「凭据（保险箱）」提前至表单顶部，在线新建凭据自动预填对应 `kind`、支持自定义类型并对不匹配凭据告警；修正「先创建停用 → 写入/授权凭据 → 再启动」顺序；管理后台样式统一（任务模板卡片、紧贴内容的分段开关、增大按钮与开关间距、主题色切入 **系统与安全 → 通用**）。 |
| **插件市场（v0.4.1 后）** | 上线官方 **企业微信（`channel-wecom`）** 通道插件（支持智能机器人 WebSocket 长连接流式/卡片/主动推送/AES-256-CBC 图片解密，以及自建应用加密 XML 回调 + REST）；清理旧版 v1 `daily-rss-digest` 模板，市场全部 12 项均为 v2 包。 |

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
