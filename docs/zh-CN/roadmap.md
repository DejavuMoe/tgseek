# 路线图与进度

[English](../roadmap.md) | 简体中文

> **当前基线**：`v0.4.0` 分支——里程碑 M0–M6 已全部完成，完成 [发布清单](#4-发布清单) 后即可打 `v0.4.0` 标签。最新已发布版本：`v0.3.3`。数据库结构 `v1`（全新；不迁移 v0.3.x 数据库）。
>
> **验证基线（M6）**：`pnpm run build:ui` · `pnpm run typecheck`（0 错误）· `pnpm test`（Linux：619 通过 / 0 失败，43 个文件；Windows：616 通过 / 3 跳过 / 0 失败）· `pnpm run build` · `pnpm run release:check` 与 `check-release-notes.ts Unreleased` · `bash scripts/smoke.sh`（在 Debian WSL2 + Docker Desktop 上 `SMOKE OK`）。

---

## 1. v0.4.0 里程碑

v0.4.0 与 v0.3.x 完全不兼容：不沿用任何配置、数据库或平台代码。核心与平台无关，每个聊天平台都是运行时安装的通道插件。架构见 [spec.md](spec.md)。

| 里程碑 | 范围 | 所在仓库 | 状态 |
| --- | --- | --- | --- |
| **M0-A** | `debian:13-slim` Bun 运行时镜像（非 root `10001`，带 `bun`/`node`/`uv` 以运行 stdio MCP），精简环境变量与 `compose.yaml` | 核心 | **完成** |
| **M0-B** | 官方插件市场仓库：TypeScript ESM 构建与索引流水线、`schemaVersion: 2`、MIT 许可证、`master` 分支 | `tgseek-plugins` | **完成** |
| **M1** | 与平台无关的核心、主密钥文件、结构 `v1`、首次启动令牌、强制设置、密码 + TOTP、所有者配对 | 核心 | **完成** |
| **M2** | 动态 ESM 插件引擎、宿主虚拟模块、SDK v2、六个权限域与批准、插件市场 v2 | 核心 | **完成** |
| **M3** | 多实例通道管理、统一入口、三层人设、技能、MCP（HTTP / SSE / stdio）、出站路由、实时日志、试验场 | 核心 | **完成** |
| **M4** | 官方通道插件（Telegram、Discord、飞书 / Lark、Slack、OneBot v11）与 schemaVersion 2 功能插件 | `tgseek-plugins` | **完成** |
| **M5** | Web 管理后台重新设计：七个分区、抽屉、主题、中英文、带二维码的设置向导 | 核心 | **完成** |
| **M6** | 端到端与容器验证、CI 适配运行时打包产物、中英文文档重写 | 核心 | **完成** |

### M0–M1——运行时镜像与核心

- [x] `debian:13-slim` 镜像以 PID 1 运行 `bun run /app/dist/index.js`，用户 `tgseek`（`10001:10001`），根文件系统只读、`cap_drop: ALL`、`no-new-privileges`；不用 `--compile` 也支持多架构
- [x] 五个环境变量；Web 管理后台始终开启；其余全部是运行时设置
- [x] 主密钥文件 `<DATA_DIR>/.secret_key`（`0600`、HKDF 子密钥、失败即关闭）
- [x] `tgseek.sqlite` 中的全新结构 `v1`，TEXT ID 与作用域键
- [x] 一次性令牌横幅、`403 ADMIN_SETUP_REQUIRED`、用户名 + 密码、TOTP 与恢复码、`--reset-admin`、`GET /api/healthz`
- [x] 按通道实例配对所有者；平台代码移出核心（移除 `grammy`）

### M2——插件引擎

- [x] 按内容寻址的插件包 `<DATA_DIR>/plugins/<id>/<sha256>.mjs`，每次启动重新校验 SHA-256
- [x] `Bun.plugin` 虚拟模块共享 `@tgseek/sdk`、`cordis`、`zod`；导入筛查
- [x] SDK v2（`definePlugin`、`defineTool`、`definePlaybook`、`defineChannelDriver`），`PluginApi` 按已批准的权限检查
- [x] 六个权限域、`diffPermissions`、绑定 `permissionsHash` 的批准；新装插件默认禁用；带回滚的热升级
- [x] 插件市场 v2（官方 `master` 索引、自定义来源、HTTPS 地址、手动上传）

### M3——通道、智能体与出站

- [x] `ChannelManager`（增删改查、生命周期、schema 校验、实时状态），`/webhooks/channel/<id>` 与 `/ws/channel/<id>`
- [x] 三层人设及按会话覆盖；`SKILL.md` 技能与 `skill_read`
- [x] MCP `streamable-http`、`sse`、`stdio`，每个工具都有启用 / 写入 / 破坏性开关
- [x] `ProxyRouter`：`webAndPlugins` / `llm` / `channelsDefault` 策略，失败即关闭
- [x] 实时日志（`/api/logs/recent`、SSE `/api/logs/stream`）、模型试验场、代理状态

### M4——官方插件（`DejavuMoe/tgseek-plugins`）

- [x] `channel-telegram`（长轮询 / Webhook、草稿流式）、`channel-discord`（Gateway / Interactions）、`channel-feishu`（长连接 / Webhook、CardKit）、`channel-slack`（Socket Mode / Events）、`channel-onebot`（正向 WS / 反向 WS / HTTP POST）
- [x] 功能插件 `chat-notes`、`web-toolkit`、`github-watch`、`http-json-watch`、`release-watch`、`rss-watch`
- [x] 如实的协议替代方案：QQ 用数字回复，Slack 与飞书用隐藏 / 撤回实现禁言，WebSocket 接入方式拒绝 `proxy` 模式

### M5——Web 管理后台

- [x] 七个分区的概览加抽屉布局、主题与强调色、中英文
- [x] 带内联 SVG 二维码的设置向导、通道与所有者配对、人设、技能、RBAC 矩阵、插件市场与 MCP、自动化、保险箱、出站、试验场、实时日志终端

### M6——验证与文档

- [x] `test/e2e-v040.test.ts`：真实进程、两步验证设置、上传并批准官方 OneBot v11 插件包、通道实例、签名 Webhook、`/pair`、模拟模型的回复出现在会话中、技能、试验场、不含凭据的最近日志、`SIGTERM`
- [x] `scripts/smoke.sh`：TOTP 绑定与第二因素登录、运行时加固检查（`ReadonlyRootfs`、`CapDrop`、`CapEff = 0`、`NoNewPrivs`、uid / gid `10001`、PID 1、没有额外环境变量）
- [x] 仅限 POSIX 的 MCP stdio 用例加了平台判断，`pnpm test` 在 Windows 和 Linux 上都是 0 失败
- [x] CI：测试任务增加打包检查；发布归档从编译二进制改为带生产 `node_modules` 的运行时打包产物
- [x] README、规范、路线图、上线测试、变更记录和 AGENTS 按 v0.4.0 以中英文重写

---

## 2. 验证指标（M6）

| 检查 | Windows 11（规范源码树） | Debian WSL2（构建镜像目录） |
| --- | --- | --- |
| `pnpm run build:ui` | 通过 | 通过 |
| `pnpm run typecheck` | 0 错误 | 0 错误 |
| `pnpm test` | 616 通过、3 跳过（仅限 POSIX）、0 失败，43 个文件 | 619 通过、0 失败，43 个文件 |
| `pnpm run build` | `dist/index.js` | `dist/index.js`（2.4 MB + map） |
| `pnpm run release:check` | 通过（`v0.3.3`）；`Unreleased` 小节对照 `v0.3.3` 通过 | —（需要 `.git`） |
| `bash scripts/smoke.sh` | —（需要 Linux 上的 Docker） | `SMOKE OK`，优雅停机不到 1 秒 |

---

## 3. v0.4.0 已知限制

- WebSocket 通道接入方式（Discord Gateway、Slack Socket Mode、飞书长连接、OneBot 正向 WebSocket）不能经过 Web 代理：`proxy` 模式下拒绝启动，其他模式直连。
- 端到端测试用模拟实现驱动 OneBot v11 插件；其他平台由插件仓库的测试覆盖，尚未做真实平台的验收运行。
- 重启前已接受的 TOTP 步长，重启后还能再被接受一次（重放保护保存在内存中）。

---

## 4. 发布清单

适用于 `v0.4.0`（以及之后的每个标签）：

- [ ] 推送 `DejavuMoe/tgseek-plugins` 的 `master`（M0-B + M4），让官方市场索引和插件包上线；然后把本仓库的 `plugins` 子模块指针更新到该提交。
- [ ] 把 `package.json` 的 `version` 设为 `0.4.0`。官方插件声明 `minCoreVersion: 0.4.0`；版本仍为 `v0.3.3` 的核心会以 `CORE_TOO_OLD` 拒绝它们（端到端测试只在核心版本较旧时放宽这一要求）。
- [ ] 把两份变更记录中的 `[Unreleased]` 改为 `## [v0.4.0] - YYYY-MM-DD`；**配置变更**保留 `compose.yaml` 与 `.env.example` 的每一行改动。
- [ ] 更新本路线图的基线。
- [ ] 运行 `pnpm run build:ui`、`pnpm run typecheck`、`pnpm test`、`pnpm run build`、`pnpm run release:check` 和 `bash scripts/smoke.sh`。
- [ ] 在 VPS 上至少接入一个真实通道，完成 [manual-test.md](manual-test.md)。
- [ ] 推送 `v0.4.0` 标签；CI 核对标签与版本号和发布说明，发布镜像以及附带打包产物归档的 GitHub Release。

---

## 5. v0.4.1 待办

- [ ] **SDK 中可走代理的 WebSocket 门面**，让 WebSocket 接入方式像 HTTP 一样遵循 `proxy` / `inherit`。
- [ ] **真实平台验收套件**：针对 Telegram、Discord、飞书、Slack 和 OneBot 测试账号的脚本化检查。
- [ ] **跨重启持久化的 TOTP 重放窗口**。
- [ ] **更多通道**（如 Matrix、LINE、企业微信、钉钉），以插件形式提供。
- [ ] 插件市场中的 **`template` 与 `skill` 包**（清单类型已保留）。
- [ ] **基于 MCP 的远程插件**（在有需求之前只列在路线图中）。

---

## 6. 历史（v0.1.0 – v0.3.3）

| 阶段 | 范围 | 版本 |
| --- | --- | --- |
| Phase 1–3 | Telegram 机器人：RBAC、AI 入群验证、群管理、记忆、摘要、网页抓取、调度器、备用链、隐私防护 | `v0.1.0` – `v0.2.0` |
| Phase 4–6 | Cordis 微内核、富文本格式、视觉、凭据保险箱、只读 Playbook、分层记忆 v3、内嵌后台 | `v0.2.1` |
| 模板与 SDK | 任务模板、后台改版、编译期插件 SDK | `v0.3.0` |
| 市场与 MCP | 声明式 JSON 插件、插件市场子模块、Streamable HTTP MCP、沙箱 sidecar、图片视觉 | `v0.3.1` – `v0.3.3` |

各版本细节见 [变更记录](CHANGELOG.md)。
