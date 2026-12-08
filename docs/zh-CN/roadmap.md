# 路线图与进度追踪

[English](../roadmap.md) | 简体中文

> **当前基线**：`master` 分支 · 已发布 `v0.3.2`（Phase 1–6、零内置可插拔 Cordis 核心、通用凭据库 v12、离群会话清理、顶层权限页与零原生控件管理后台）· 数据库 Schema `v12`
>
> **验证基线**：`pnpm run build:ui` · `pnpm run typecheck`（0 错误）· `pnpm test`（573 通过 / 0 失败，34 个测试文件）· `pnpm run release:check` · `pnpm run build`（单二进制编译通过）· GitHub Actions CI（`Typecheck & unit tests` + `Container smoke test` Distroless 冒烟测试全绿）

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
- [ ] **基于 MCP 的远程插件**（*已规划，暂不实现*）：连接主人配置的远程 MCP 服务器（Streamable HTTP 客户端），不往二进制里加载任何代码。远程工具通过 `ToolExecutor` 注册，由主人为每个服务器指定能力和作用域，工具裁剪与执行前二次鉴权照常生效；工具输出一律视为不可信数据；服务器凭据来自保险箱（授权名 `mcp:<server>`）；出站遵守 SSRF 与 `WEB_PROXY` 失败即关闭规则；默认关闭，在管理后台管理。能写入的远程工具需要逐个工具显式开启。
- [ ] **更多聊天软件插件**：基于 `src/channels/`、`src/agent/conversation.ts` 与 Cordis 微内核接入 Discord、飞书等通道插件。
- [ ] **更多只读巡检 Playbook**：基于 `PlaybookRunner` 扩展发版监控、服务状态页监控或 TLS 证书到期巡检。
- [ ] **Web 管理后台英文界面切换**：为内嵌控制台增加中英文切换（当前为中文界面）。
