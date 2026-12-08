# 路线图与进度追踪

[English](../roadmap.md) | 简体中文

> **当前基线**：`master` 分支 · 已发布 `v0.3.3`（Phase 1–6、声明式 JSON 插件引擎与官方商店子模块、Streamable HTTP MCP 客户端与可选 Landlock/seccomp 隔离沙箱、跨四协议网页/推文读图、全新鲸鱼标志与零原生控件管理后台）· 数据库 Schema `v12`
>
> **验证基线**：`pnpm run build:ui` · `pnpm run typecheck`（0 错误）· `pnpm test`（602 通过 / 0 失败，36 个测试文件）· `pnpm run release:check` · `pnpm run build`（单二进制编译通过）· GitHub Actions CI（`Typecheck & unit tests` + `Container smoke test` Distroless 冒烟测试全绿）

---

## 1. 阶段总览

| 阶段 | 核心范围 | Schema | 状态 | 参考 |
| --- | --- | --- | --- | --- |
| **Phase 1** | Distroless 容器化、SQLite WAL、多协议模型网关、分域权限（Scoped RBAC）、AI 题池入群验证、自然语言群管、单群隔离记忆、HTML 发送层、本鲸人设与贴纸 | `v1`–`v2` | **已发布（`v0.1.0`）** | [spec.md](spec.md) |
| **Phase 2** | 群聊/频道摘要、SSRF 防护网页/RSS 抓取、频道发帖、按名解析会话、聊天记录查询与导出 | `v2`, `v4` | **已发布（`v0.1.0`–`v0.1.1`）** | [spec.md](spec.md) |
| **Phase 3** | 持久化 `croner` 调度器（`digest` / `web_push` / `mod_curfew` / `active_chat` / `agent`）、免费保底模型链、出站 SOCKS5 代理、服务器隐私脱敏、用量观测、记忆 v2、论坛话题隔离 | `v3`, `v5`–`v6` | **已发布（`v0.1.0`–`v0.2.0`）** | [spec.md](spec.md) |
| **Phase 4** | Cordis 插件微内核（`cordis`）、平台无关对话核心、Markdown AST → Telegram HTML 编译器、CJK 三档自适应表格、`<tg-time>`/`<tg-emoji>`、流式草稿、受控交互按钮、四协议多模态视觉 | `v6` | **已发布（`v0.2.1`）** | PR #1 (`5f4ab1d`) |
| **Phase 5** | 只写不回显 AES-256-GCM 凭据保险箱（密钥仅放 `.env`）、Per-Task 原子状态（`task_states`/`task_runs`）、协议级只读 HTTP/GraphQL/GitHub/漏洞库连接器、三段式 Hybrid Playbook（`github-security-watch`、`http-json-watch`） | `v7` | **已发布（`v0.2.1`）** | PR #2 (`c48fb0b`) |
| **Phase 6** | 四层分层记忆 v3（仅主人可管的全局记忆 `scope="global"`、L1 滚动对话摘要、L2 每日自动整理去重）、主人群内/私聊人设热改、交互令牌持久化、零外部 CDN 内嵌 Web 管理后台（`web-admin` 插件，6 个视图） | `v8`–`v9` | **已发布（`v0.2.1`）** | PR #3 (`592456b`) |
| **模板与控制台** | Playbook 作为任务模板（就绪状态、凭据绑定、默认时间）及模板接口；基于统一设计系统重做的管理后台 | `v10` | **已发布（`v0.3.0`）** | PR #5 (`734212d`)、PR #6 (`07e32e1`) |
| **插件 SDK** | 编译期扩展插件（`@tgseek/sdk`）：工具、任务模板、后台循环和按会话隔离的存储，受核心 RBAC、只读出站和只写凭据保险箱约束；管理后台可管理 | `v11` | **已发布（`v0.3.0`）** | PR #7 (`a5cc589`)、[plugin-sdk.md](plugin-sdk.md) |

---

## 2. 里程碑明细

### Phase 1–3（已随 `v0.1.0` – `v0.2.0` 发布）
- [x] Distroless Debian 13 非 Root 多架构镜像（`linux/amd64`、`linux/arm64`）、PID 1 优雅停机与 `--healthcheck`
- [x] 多协议模型网关（`openai`、`openai-responses`、`anthropic`、`gemini`）、10 套内置预设、两步连通性探针、3 级免费保底模型链
- [x] 三道硬防线权限控制（入站门控 / 工具裁剪 / 执行器复核）与 Scoped RBAC
- [x] 双模式 AI 入群验证（容量 5 题池 + 本地兜底）与自然语言群管
- [x] 群聊/频道摘要、SSRF 防护网页抓取、`WEB_PROXY` 故障即停 SOCKS5 桥（`warpsocks`）、服务器隐私脱敏、聊天记录查询与内存导出
- [x] `croner` 持久化定时任务（`digest` / `web_push` / `mod_curfew` / `active_chat` / `agent`）
- [x] 调用用量表（`usage_events`、`sys_status`）、滑动窗口限流、记忆 v2（分类/置顶/有效期/中文双字召回）与论坛话题隔离

### Phase 4 — 插件微内核、富格式与多模态视觉（PR #1 · `5f4ab1d`）
- [x] `cordis` 插件微内核（`src/kernel/*`、`PluginManager`、`useTool`/`useChannel`/`useInterval`）与 LIFO 零泄漏清理
- [x] `ToolExecutor.register` / `registerOn` 动态工具注册与平台无关的 `src/agent/conversation.ts`、`src/plugins/channel-telegram.ts`
- [x] 零依赖 Markdown AST → Telegram HTML 编译器（`src/format/*`）、CJK 三档自适应表格、`<tg-time>` 与 `<tg-emoji>`
- [x] `DraftStreamer`（`sendMessageDraft` 250ms 节流与 `typing` 降级）与 RBAC 复验 `ActionTokenStore`（`act:*`）
- [x] 四协议多模态视觉输入（`LlmContentPart[]`）、`modelSupportsVision()` 与 Telegram 和网页内存拉图（单轮最多 8 张、单张 4 MB、魔数校验）

### Phase 5 — 凭据保险箱与 Hybrid Playbook（PR #2 · `c48fb0b`）
- [x] 迁移 `v7`（`secrets`、`task_states`、`task_runs`、`scheduled_jobs.playbook_id`）
- [x] `SecretsVault`（AES-256-GCM + AAD、`.env` 独占 `SECRET_ENCRYPTION_KEY`、启动与写入预载脱敏）与 `sys_secret_manage`
- [x] 协议级只读连接器（`ReadOnlyHttpClient`、`GitHubReadOnlyClient`、`AdvisoryLookupClient` 支持 GHSA/OSV/NVD/CISA KEV），全分页与显式 `CoverageGap`
- [x] 三段式 `PlaybookRunner`（确定性采集 → 受控 LLM 研判 → 确定性渲染投递 → 原子提交）与 `playbooks-builtin` 插件
- [x] 内置 `github-security-watch` 与 `http-json-watch`，接入 `job_manage`（`kind=playbook`）与 `JobRunner`

### Phase 6 — 四层分层记忆 v3 与内嵌 Web 管理后台（PR #3 · `592456b`）
- [x] 仅主人可管理的全局记忆（`scope="global"`，上限 10 条置顶），跨所有群和私聊生效
- [x] `sys_persona_update` 放开给主人在群里和私聊使用并支持 `append`；柔和化默认人设，改名后语气变化正常生效
- [x] 迁移 `v8`（`chat_summaries`、`memories.supersedes_id`/`consolidated_at`）与 `v9`（`plugin_configs`、`action_tokens`）
- [x] L1 `RollingSummaryService`（每满 40 条自动滚入）与 L2 每日 `consolidateMemories` 自动整理去重
- [x] 交互令牌持久化与零外部 CDN 内嵌 `web-admin` 插件（回环/反代护栏、登录/CSRF/CSP/5次锁定、6 个管理视图）

### 任务模板与管理后台重设计（PR #5 · `734212d`、PR #6 · `07e32e1`）
- [x] Playbook 模板元数据（`setup`：默认时间、所需凭据、表单字段），`describeTemplate` 就绪状态，`job_manage action=templates`，自动绑定凭据
- [x] 模板接口（`GET /api/playbooks`、`POST /api/jobs`）与管理后台「创建任务」表单
- [x] 管理后台重设计：统一设计系统与共用组件；打包产物不含内联样式代码，符合严格 CSP

### 编译期插件 SDK（PR #7 · `a5cc589`）
- [x] 迁移 `v11`（`plugin_kv`）与 `PluginKvRepo`
- [x] `@tgseek/sdk`（`src/sdk/`）：`definePlugin`、`defineTool`、`definePlaybook`，以及 `PluginApi` 门面（工具、Playbook、`every`、存储、带保险箱 `auth` 的只读 HTTP）
- [x] 扩展插件以 `kind: "extension"` 经 `PluginManager` 挂载（默认关闭、后进先出撤销、`status()` 显示注册内容），在 `src/plugins/extensions.ts` 登记；扩展插件失败不会让机器人停止
- [x] 保险箱授权名 `plugin:<id>`（`resolveForPlugin`；`*` 不包括插件）
- [x] 护栏：工具名称/能力/作用域/超时规则、存储配额、`test/plugin-sdk-lint.test.ts` 的导入与 API 限制
- [x] 管理后台：系统 → 扩展插件（状态、注册内容、JSON 配置），保险箱可授权给插件，插件提供的模板出现在自动化里
- [x] 有测试的示例 `examples/plugins/chat-notes` 与中英文指南 [plugin-sdk.md](plugin-sdk.md)

### v0.4.0 重构 — 里程碑 M1：核心与管理员认证（开发中）

与 v0.3.x 完全不兼容（不沿用配置、数据库结构和 Telegram 代码）。见 [spec.md §0](spec.md#0-v040-核心里程碑-m1m2)。

- [x] 环境变量精简为五个（`TZ`、`ADMIN_WEB_BIND`、`ADMIN_WEB_PORT`、`ADMIN_WEB_TRUST_PROXY_BIND`、内部使用的 `DATA_DIR`）；Web 管理后台始终开启；运行设置在后台里修改
- [x] 移除 `grammy` / `@grammyjs/auto-retry`；删除 `src/bot/` 和 `channel-telegram` 插件；新增与平台无关的 `ActionPort` 和 `InboundPipeline`
- [x] 自动生成主密钥文件 `<DATA_DIR>/.secret_key`（`0600`、HKDF-SHA256 子密钥、已有加密数据而密钥缺失时拒绝启动）
- [x] 全新的 `v1` 结构，保存在 `tgseek.sqlite`（ID 为 TEXT，`scope_key` = `<instanceId>:<chat|channel|dm>:<chatId>`），配套类型化仓库
- [x] 首次启动的一次性令牌、强制设置（`403 ADMIN_SETUP_REQUIRED`）、用户名 + 密码、纯 TypeScript 的 TOTP 与恢复码、`--reset-admin`、`GET /api/healthz`
- [x] 用一次性配对码按通道实例绑定主人
- [x] 单元与集成测试、真实进程启动测试，以及覆盖零配置首次启动的容器冒烟测试
- [ ] 后续里程碑：通道插件（首先是 Telegram）和创建通道实例的后台页面；改写 `spec.md`、`manual-test.md` 中仍属于 v0.3 时代的章节

### v0.4.0 重构 — 里程碑 M2：插件引擎、SDK v2 与插件商店 v2（开发中）

取代编译期扩展插件和声明式 JSON 插件。见 [spec.md §0.7](spec.md#07-插件引擎里程碑-m2srcpluginssrcsdksrcchannelsdriversts) 和 [plugin-sdk.md](plugin-sdk.md)。

- [x] 动态 ESM 加载器：为 `@tgseek/sdk`、`cordis`、`zod` 提供宿主虚拟模块；内容寻址的插件文件 `<DATA_DIR>/plugins/<id>/<sha256>.mjs` 与 `manifest.json`；导入筛查
- [x] `PluginEngine`：安装（一律停用）、启用、停用、配置、重载、带回滚的热升级、卸载；每次启动重新校验 SHA-256
- [x] SDK v2：`definePlugin`（`risk`、`category`、`permissions`、`configSchema`）、`defineTool`、`definePlaybook`、`defineChannelDriver`；`PluginApi` 的每次调用都对照已批准的权限检查
- [x] 通道驱动：`ChannelDriverRegistry`、多实例生命周期、每个实例独立的凭据、HTTP 和代理模式，以及 Webhook 与 WebSocket 路由（M3 起改为 `/webhooks/channel/<instanceId>` 和 `/ws/channel/<instanceId>`）
- [x] 六个权限域、`diffPermissions`，以及安装和扩大权限的升级所需的、绑定 `permissionsHash` 的审批
- [x] 插件商店 v2：在线读取官方索引、自定义市场源、通过两个 HTTPS 直链或上传安装；`/api/marketplace/*` 与 `/api/plugins/*`
- [x] 管理后台：权限审阅、审批、手动安装；移除 `src/declarative/*`、`/api/templates/*` 和 `dangerous` 等级
- [x] `test/plugin-engine-v2.test.ts` 使用真实的插件文件（宿主单例、工具与驱动的生命周期、1.0.0 → 1.1.0 热升级、审批关卡、SHA-256 不一致、索引解析）
- [ ] 在 `DejavuMoe/tgseek-plugins` 的 `master` 分支发布第 2 代条目（在此之前官方源没有可安装的插件）
- [ ] 通道实例的后台页面（目前只有 REST）；`template` 和 `skill` 类型的包；英文后台

### v0.4.0 重构 — 里程碑 M3：多通道、人设、技能、MCP 与出站路由（开发中）

见 [spec.md §0.8](spec.md#08-通道人设技能mcp-与出站路由里程碑-m3)。

- [x] `ChannelManager`：多实例增删改查、启动/停止/重启、按驱动结构校验设置、实时状态；`/api/channels/*`
- [x] 实例上下文门面：`inbound.dispatch`、`actions.lookup`、`verification.isPending`（只限本实例）、`webhookPath`、`wsPath`
- [x] 统一入口 `/webhooks/channel/<instanceId>[/<子路径>]` 和 `/ws/channel/<instanceId>`；移除 `/hooks/*`
- [x] 三层人设（`identity`、`rules`、`ownerPrefs`）与按会话覆盖；移除「本鲸」人设、随机语气和默认唤醒词；`/api/agent/persona*`
- [x] `SKILL.md` 技能：frontmatter、`<DATA_DIR>/skills` 文件镜像、HTTPS 导入、全局/按会话开关、提示词目录与 `skill_read`；`/api/skills/*`
- [x] MCP 传输 `streamable-http`、`sse` 和 `stdio`（命令白名单、独立工作目录、最小环境变量、保险箱环境变量、大小上限、SIGTERM → SIGKILL）；按工具的读/写/破坏性开关
- [x] 可热更新的 `ProxyRouter`：`webAndPlugins` / `llm` / `channelsDefault` 三类策略，可按供应商 / 实例覆盖，接入网页抓取、只读连接器、LLM 适配器、插件商店、MCP 和通道
- [x] 实时日志环形缓冲区（500 条），`GET /api/logs/recent` 与 SSE `GET /api/logs/stream`；`POST /api/playground/run`；`GET /api/proxy/status`
- [x] 测试：`channel-manager`、`skills`、`mcp-transports`（真实 stdio 子进程、旧版 SSE）、`proxy-router`，以及人设、技能、日志、试运行和 MCP 工具开关的后台接口测试
- [x] 技能、MCP 传输、出站策略、实时日志和试验场的后台界面（M5 完成）

### v0.4.0 重构 — 里程碑 M5：Web 管理后台重新设计（开发中）

见 [spec.md §0.9](spec.md#09-web-管理后台重新设计里程碑-m5)。

- [x] 「仪表盘 + 抽屉」控制台，分为 7 个区域（概览、通道、模型、智能体与权限、扩展、自动化、系统与安全），使用哈希路由，并从旧地址跳转
- [x] 中性的枢纽图形标志和网站图标；浅色/深色/跟随系统与 6 种强调色；中英文一键切换
- [x] 登录与设置向导，内联 SVG 二维码（`web-admin/src/lib/qr.ts`）和恢复码
- [x] 通道：按结构生成的设置、保险箱凭据绑定、每个实例的代理、生命周期、主人配对、手动绑定和撤销
- [x] 智能体与权限：人设分层、技能、记忆与摘要、授权矩阵、每个会话的入群验证
- [x] 扩展：商店、已安装插件、带逐工具开关的 MCP 服务；自动化：任务、试跑、运行记录和模板向导
- [x] 系统与安全：账户与验证器、带使用方授权的保险箱、出站路由与自检、限流、日志级别、隐私打码、试验场；每个页面都有实时日志终端
- [x] `POST /api/owners` 与 `PUT /api/chats/:scopeKey/verification`
- [x] 测试：两个接口的后台测试、`web-admin-i18n`（每个 `t()` 词条在两种语言里都存在）、`web-admin-qr`（二维码编码器）

### 文档与 AI-Native 工程规范
- [x] 根目录统一 `AGENTS.md` + `CLAUDE.md` 索引
- [x] 中英文双语文档结构（默认英文在根目录与 `docs/`，简体中文在 `README.zh-CN.md` 与 `docs/zh-CN/`）
- [x] 结构化路线图与覆盖 Phase 1–6 及插件 SDK 的 VPS 验收测试清单
- [x] 更新日志规则：每个版本都要列出 `compose.yaml` 和 `.env.example` 的变更（具体 diff 或「无变更」），由 `pnpm run release:check`、`test/release-notes.test.ts` 和打标签时的 CI 检查

---

## 3. 下一次正式发版前检查清单

在更新 `package.json` 版本号并推送正式标签前：

- [ ] 与维护者确认目标版本号
- [ ] 在 VPS 上按 [上线测试清单](manual-test.md) 验收本次发版涉及的部分
- [ ] 将中英文变更记录的 `[Unreleased]` 整理为 `## [vX.Y.Z] - YYYY-MM-DD`：新增 / 变更 / 修复、**配置变更**（`compose.yaml` 与 `.env.example`：写「无变更」，或把每一行变更放进 `diff` 代码块）、升级说明（数据库有迁移时写明 `schemaFrom` → `schemaTo`）
- [ ] 更新 `package.json` 的 `version`、`.env.example` 和 README 里的 `TGSEEK_VERSION` 示例，以及路线图基线
- [ ] 运行 `pnpm run release:check`，再推送对应的 `vX.Y.Z` 标签；CI 会对照上一个标签复查更新日志，通过后才发布镜像和 GitHub Release

---

## 4. 后续演进待办（Post-Blueprint Backlog）

Phase 1–6 主线完成后的候选增强项（暂未排期）：

- [x] **多模型目录与按模型覆盖协议/视觉能力开关（Schema v10）**：新增 `provider_models` 表、`sys_provider_models` 工具与 Web 管理后台模型目录，支持在同一供应商（如 `opencode-go`、`openrouter`）下定义多个模型，并可按模型单独覆盖接口协议、Base URL 与 `supportsVision`。
- [x] **MCP 远程工具**（未发布）：由主人配置 Streamable HTTP 服务，按作用域注册工具，写工具逐个启用，支持保险箱消费者和可选隔离沙箱。
- [ ] **更多聊天软件插件**：基于 `src/channels/`、`src/agent/conversation.ts` 与 Cordis 微内核接入 Discord、飞书等通道插件。
- [ ] **更多只读巡检 Playbook**：基于 `PlaybookRunner` 扩展发版监控、服务状态页监控或 TLS 证书到期巡检。
- [ ] **Web 管理后台英文界面切换**：为内嵌控制台增加中英文切换（当前为中文界面）。
