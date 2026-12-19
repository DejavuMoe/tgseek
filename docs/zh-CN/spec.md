# tgseek 工程规范 (spec.md)

[English](../spec.md) | 简体中文

* **规范版本**：`v3.6.0`——对应 tgseek `v0.6.x`，当前发布版 `v0.6.26`（见 [roadmap.md](roadmap.md)）
* **运行时**：Bun `1.4.5` 上的 TypeScript，以 `bun build --target=bun` 打包产物（`dist/index.js`）发布；`bun:sqlite`，WAL 模式
* **容器**：构建阶段 `jdxcode/mise:<version>-debian`（运行在 `$BUILDPLATFORM`）→ 运行阶段 `debian:13-slim`，用户 `tgseek`（`10001:10001`）
* **发布**：`ghcr.io/dejavumoe/tgseek`（`linux/amd64`、`linux/arm64`），每个 GitHub Release 附带运行时打包产物归档
* **官方插件**：[`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins)（`master` 分支，MIT），即 `plugins/` 子模块
* **许可证**：Apache License 2.0

本文是 tgseek `v0.6.x` 的权威工程说明。代理不得违反的工程约束另见 [AGENTS.md](../../AGENTS.md)；插件开发指南见 [plugin-sdk.md](plugin-sdk.md)，[reference/](../reference/README.md) 下的页面（核心工具、运行时设置、插件权限和 SDK 声明）由代码生成。

---

## 1. 概述与原则

### 1.1 定位

tgseek 是一个自托管的个人助理，会从使用中学习和进化；会话和记忆按人、按对话隔离。

一个自托管核心服务任意数量聊天平台上的群组、频道和私聊，平台以通道插件的形式在运行时接入。它提供 AI 入群验证、自然语言群管理、分域 RBAC、分层记忆（所有者规则、每个人的个人资料、每个会话的记忆、过往工作记录）、带来源回答的知识库、摘要与定时任务、技能、MCP 工具和确定性的只读 Playbook，全部在始终开启的内嵌 Web 管理后台中配置。

tgseek **不是**主机 Shell 或本地电脑控制代理。核心从不执行 Shell 命令，从不读写数据目录以外的主机文件，只通过插件引擎（§9）加载代码，也不提供不受控的写连接器。

### 1.2 原则

1. **最小攻击面。** 非 root 容器，根文件系统只读，去除全部 capabilities，开启 `no-new-privileges`；三个运行时依赖；没有原生扩展。
2. **零配置、后台优先。** 环境变量全空就是完整配置。核心以零通道、零模型服务商启动，Web 管理后台先于任何需要网络的组件就绪。
3. **零信任提示词。** 授权在代码中执行（入站关口、工具裁剪、执行器带可信上下文复核），从不依赖提示词措辞。人设和技能只是提示文本，不授予任何东西。
4. **与平台无关的核心。** 核心只与 `ChannelPort` 交互；每个平台都是通道驱动插件。用户 ID 只在它自己的通道实例上有意义。
5. **失败即关闭。** 有加密数据却缺主密钥、必须走代理的流量遇到代理不可用、包哈希不符、数据库结构比程序新：每一种情况都会中止操作，而不是悄悄降级。
6. **单一数据目录。** 全部状态都在 `DATA_DIR`（`/data`）下：`tgseek.sqlite`、`.secret_key`、`plugins/`、`skills/`、`mcp-work/`、`.cache/`。

---

## 2. 运行时、容器与进程

### 2.1 依赖

生产 `dependencies` 恰好是 `zod`（校验，经 `z.toJSONSchema()` 生成 JSON Schema）、`croner`（支持 IANA 时区的 cron）和 `cordis`（`4.0.0-rc`，插件微内核）。其余一律使用 Bun 内置能力：`bun:sqlite`、`fetch`、`crypto`、`Bun.serve`、`Bun.password`、`Bun.spawn`、`Bun.plugin`。禁止在核心中引入平台 SDK、ORM、DOM 库、重型日志库、CDN 资源和 `.node` 扩展。开发依赖用于构建后台（`svelte`、`vite`、`@sveltejs/vite-plugin-svelte`）和类型检查（`typescript`、`@types/bun`）。

### 2.2 镜像（`Dockerfile`）

- **构建阶段**（`jdxcode/mise:<version>-debian`，在构建机自身平台上运行）：按 `mise.toml` 安装 Bun 和 pnpm，构建后台（`pnpm run build:ui`），以 `bun build --target=bun --sourcemap --define __TGSEEK_REVISION__=<git sha>` 打包 `src/index.ts`，并安装生产 `node_modules`（纯 JavaScript，与架构无关）。
- **运行阶段**（`debian:13-slim`）：`ca-certificates`、`tzdata`，以及从官方镜像按目标架构复制的 `bun`（含 `bunx`）、`node` / `npm` / `npx`、`uv` / `uvx`，使运维人员配置的 stdio MCP 服务器开箱即用。`/app` 存放 `package.json`、`node_modules` 和 `dist/`；`/data` 是数据卷。用户 `tgseek`（`10001:10001`），`HOME=/data`，缓存位于 `/data/.cache`，`BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`。
- 不再使用 `--compile` 单二进制：运行时插件需要把 `@tgseek/sdk`、`cordis`、`zod` 解析到宿主自己的模块实例（§9.2），这要求打包产物与 `node_modules` 放在一起。
- 部署（`compose.yaml`）：`read_only: true`、`tmpfs: /tmp`、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、`stop_grace_period: 15s`，后台发布在 `127.0.0.1:8787`。

### 2.3 进程生命周期（`src/index.ts`、`src/bootstrap.ts`）

- `bun run /app/dist/index.js` 即 PID 1。启动顺序：解析环境变量 → 打开存储并迁移 → 读取或创建主密钥文件 → 首次启动令牌横幅 → 保险箱、技能和 MCP 配置 → 加载已安装插件并校验哈希（不联网）→ 启动 Web 管理后台监听 → 启动通道实例和已启用插件 → 调度器与后台服务 → `tgseek ready`（日志记录 `channels` 与 `providers` 数量）。
- `SIGTERM` / `SIGINT`：停止监听，停止所有通道实例，卸载插件（按 LIFO 撤销 Cordis 副作用），关闭 MCP 会话，停止调度器和后台服务，最多等待 10 秒让进行中的对话结束（超时则中止），停止代理桥，执行 WAL 检查点并关闭 SQLite，记录 `shutdown complete`，以 `0` 退出。

| 参数 | 行为 |
| --- | --- |
| `--version` | 打印 `vX.Y.Z (<revision>)`，不触碰任何文件。 |
| `--healthcheck` | `http://127.0.0.1:<ADMIN_WEB_PORT>/api/healthz` 返回 `ok` 时以 `0` 退出（监听地址是具体地址时改用该地址）。镜像 `HEALTHCHECK` 每 30 秒运行一次。 |
| `--reset-admin` | 用新的一次性令牌（只打印一次）替换管理员账户，吊销全部会话并强制重新设置。其他数据保留。正在运行的实例立即生效。 |

### 2.4 配置（`src/config.ts`、`src/settings.ts`）

- 进程只读取 `TZ`（`Asia/Shanghai`）、`ADMIN_WEB_BIND`（`0.0.0.0`）、`ADMIN_WEB_PORT`（`8787`）、`ADMIN_WEB_TRUST_PROXY_BIND`（`true`）和 `DATA_DIR`（`/data`，由镜像设置）。`.env.example` 另含供 `compose.yaml` 使用的 `TGSEEK_VERSION`。任何环境变量都不得携带凭据。
- 运行时设置保存在 `kv_settings`，在后台编辑：频率限制（默认每个会话每分钟 20 次触发、每个用户 8 次，所有者豁免）、Web 代理、直连访问（`owner` / `all` / `none`）、敏感值、公网 IP 探测、日志级别、高风险 MCP 工具开关、插件开发模式（`pluginDevMode`，默认关闭，§9.4）、出站路由策略（§8）、上下文预算预设（`contextBudget`：`compact`、`balanced` 或 `generous`，§6.8）、单次回复时限（`chatTurnTimeoutSec`，60–900 秒，默认 180，§6.9）、学习设置（§10.5：`factLearningMode`、`lessonLearningMode`、`preferenceLearningMode` 和技能方式 `learningMode`，各为 `auto`、`confirm` 或 `off`；`reflectionEnabled`；`learningDailyTokens`，默认 200 000，`0` 表示不限；`learningWeeklySummary`；以及 `episodeMode`：`summary`、`outline` 或 `off`，§10.4）和知识库设置（`kbAutoRetrieve`，默认开启；`kbMaxChunks`，1 000–500 000，默认 50 000，§10.4）。除公网 IP 探测在下次启动生效外，其余保存即生效。自 `v0.6.3` 起还有 `search`（联网搜索：`mode`、`backend`、`baseUrl`、`allowPrivateNetwork`、`secret`、`maxResults`、`access`，§10.9）和 `defaultLocale`（`zh-CN` 或 `en`，§6.11）。会话自己的 `engagement`、`followupWindowSec`、`locale` 和 `streaming` 保存在它的 `chat_configs` 行里（§6.6、§6.11）。

---

## 3. 模块地图

| 路径 | 职责 |
| --- | --- |
| `src/index.ts`、`src/bootstrap.ts` | 入口、命令行参数、PID 1 信号处理；与测试共用的不联网启动步骤。 |
| `src/config.ts`、`src/settings.ts` | 环境变量 schema；`kv_settings` 中的运行时设置。 |
| `src/kernel/` | Cordis 封装：`createKernel`、类型化 `CoreServices`、`PluginManager`、`useTool` / `useChannel` / `useInterval`。 |
| `src/plugins/` | 插件引擎：ESM 加载器与宿主虚拟模块、清单与权限、`PluginEngine`、`MarketplaceService`、保留 ID；插件在哪里打开（`scopes.ts`），事件、命令与自带技能（`hooks.ts`），门面可以向核心请求什么（`host.ts`）；`BUILTIN_PLUGINS` 为空。 |
| `src/sdk/` | `@tgseek/sdk`：公开契约（`contract/`，不导入核心代码，是 npm 包的来源）、宿主模块（`index.ts`）、`PluginApi` 门面（`runtime.ts`）和模拟宿主（`testing/`）。 |
| `packages/` | npm 包 `@tgseek/sdk`（声明、辅助函数、模拟宿主、`tgseek-plugin` 工具）和 `create-tgseek-plugin`（六个模板）；`pnpm run build:sdk`。 |
| `src/channels/` | `ChannelPort` / `ChannelAdapter` 类型、`ChannelRegistry`、`ChannelDriverRegistry`（插件驱动的实例）、`ChannelManager`、核心 `ActionPort`、按格式渲染。 |
| `src/agent/` | `InboundPipeline`（关口、归档、配对、唤醒、对话轮次、成员事件、按钮）、命令路由（`commands.ts`）、对话核心（提示词组装、工具循环、流式输出）、会话记录（`transcript.ts`）、上下文预算（`context.ts`）与 `BackgroundTaskManager`（`background.ts`，异步子代理任务）。 |
| `src/goals/` | `GoalEngine`：长期目标、30 秒心跳、自我跟进、事件触发与可选的活跃时段（存储在 `src/db/repo/goals.ts`）。 |
| `src/i18n/` | `zh-CN` 与 `en` 两套词典，覆盖核心在聊天里说的每一句话，以及控制台和工具结果显示的错误类信息；查找辅助函数（§6.11）。 |
| `src/agent/engagement.ts`、`reply-stream.ts`、`access-guide.ts` | 机器人在群里什么时候接话（`strict` / `followup`）、一轮对话进行中的回复投递（`ReplyStream`），以及群尚未开放时的提示和所有者按钮（§6.6）。 |
| `src/auth/chat-access.ts`、`src/features/health.ts` | “谁可以在群里和机器人对话”作为基于 `acl_rules` 的单一选择，以及概览和 `sys_status` 的健康提示（§7.1、§12）。 |
| `src/llm/adapters/sse.ts`、`src/format/partial.ts` | 手写的流式模型回答所用的 server-sent events 解析器，以及在预览帧之前补全未闭合代码块和行内标记的 `completeMarkdown()`（§10.1、§6.1）。 |
| `src/auth/`、`src/scope.ts` | 所有者目录、ACL 缓存与能力合并、所有者配对；作用域键。 |
| `src/llm/` | 协议适配器、预设、注册表与探测、备用链、用量、token 估算与校准（`tokens.ts`）、代理循环及其“声称已执行”检查（`agent-loop.ts`、`guards.ts`）、内存中的媒体、`MultimodalClient`（`multimodal.ts`，可选的 `stt` / `tts` / `image` / `music` / `video` / `embedding` 槽位）、人设、提示词、试验场。 |
| `src/skills/` | `SKILL.md` 管理、提示词目录（按相关性和过往表现选取）、`skill_read`、使用计数、版本历史、草稿与 `proposeOrApply`（智能体和学习产生的改动）；脚本文件（`files.ts`：上限、路径规则、拒绝密钥）镜像到 `<DATA_DIR>/skills/<id>/scripts/`。 |
| `src/mcp/` | MCP 客户端（Streamable HTTP、SSE、stdio）与 `McpManager`。 |
| `src/db/` | SQLite 连接、只增不改的迁移（`V1_INIT` … `v11`）、类型化仓库。 |
| `src/memory/` | 上下文压缩（`compaction.ts`：较早对话的压缩摘要）、夜间整理、混合召回（`search.ts`）、Markdown 知识库（`kb.ts`），以及事实写入路径和每轮提取（`auto-extract.ts`）。自 `v0.6.1` 起还有自述的个人资料（`profile.ts`）、精选笔记（`notes.ts`）、所有者的规则提议（`proposals.ts`）和工作记录写入器（`episodes.ts`）。 |
| `src/learning/` | 学习与进化（§10.5）：一轮结束后的流水线与结果信号（`pipeline.ts`）、经验（`lessons.ts`）、学习台账（`ledger.ts`）、技能生命周期（`skills.ts`）、所有者偏好（`preferences.ts`）、复盘（`reflection.ts`）及其记录周围的依据（`evidence.ts`）、来源规则、文本筛查与每日额度（`safety.ts`），以及与测试共用的接线（`wiring.ts`）。 |
| `src/kb/` | 基于 Markdown 文件的知识库索引：分块（`chunk.ts`）、`KbIndex`（`index.ts`：按内容哈希建索引、向量、混合搜索、读取规则）、导入与转换（`import.ts`、`convert.ts`、`pdf.ts`）、每轮对话的引用（`citations.ts`），以及由插件导入器供给的同步来源（`sync.ts`）。 |
| `src/secrets/` | 主密钥文件与 HKDF 子密钥；`SecretsVault`。 |
| `src/connectors/` | 只读 HTTP / GraphQL 客户端、GitHub 只读客户端、漏洞公告查询。 |
| `src/playbooks/` | `PlaybookRegistry`、`PlaybookRunner`、任务模板（Playbook 本身来自插件）。 |
| `src/features/` | 入群验证及其题库；摘要。 |
| `src/sandbox/` | 助手沙盒：`SandboxRunner`（分级预设、所有者与成员各自的工作区、`.inbox/` 暂存、Linux Landlock 启动器 `exec-linux.c`）与产物媒体类型识别。 |
| `src/scheduler/` | 持久化 `croner` 任务调度器与各类执行器。 |
| `src/tools/` | 工具定义与 `ToolExecutor`。 |
| `src/format/` | Markdown AST、渲染器、HTML 清洗与分块、CJK 表格、`DraftStreamer`、`ActionTokenStore`。 |
| `src/web/` | `WebFetcher`、SSRF 防护、内容提取、SOCKS5 桥、`ProxyRouter`、代理自检。 |
| `src/web/search/` | `web_search` 背后的搜索服务 `searxng.ts`、`brave.ts` 和 `tavily.ts`，由 `ProxyRouter` 选路（§10.9）。 |
| `src/web-admin/` | 后台服务、认证与 TOTP、REST 路由、通道入口、生成的前端资源。 |
| `web-admin/` | 后台的 Svelte 5 + Vite 源码。 |
| `plugins/` | 官方插件市场子模块；其中任何内容都不会编译进核心。 |
| `test/` | `bun test` 测试、真实进程启动与端到端测试、测试夹具（官方插件包，以及 `test/fixtures/plugins/` 下的源码插件）。 |
| `scripts/` | 后台构建、发布说明检查、生成的参考文档（`gen-reference.ts`）、文档检查（`check-docs.ts`）、提示词评测（`eval-prompts.ts`）、容器冒烟测试。 |

---

## 4. 数据模型（`src/db/`）

- 唯一数据库 `<DATA_DIR>/tgseek.sqlite`：`journal_mode = WAL`、`foreign_keys = ON`、`busy_timeout = 5000`。
- **结构 `v16`**（`LATEST_SCHEMA_VERSION = 16`）由十六个迁移组成：`v1` `V1_INIT`（下列基础表）、`v2` 记忆 v4（重建 `memories_fts` 三元组索引，新增 `memory_embeddings`）、`v3` 技能进化（`skill_revisions`、`skill_drafts`）、`v4` 自我学习记录（`agent_traces`，按 `created_at` 和 `(scope_key, created_at)` 建索引）、`v5` 长期目标（`goals`，按状态和 `next_wake_at` 建索引；`goal_runs`，每个目标的进展日志，每个目标保留 200 条；目标及其运行记录随会话一起删除）和 `v6` 会话记录与模型限额（`session_events`：一轮中的每个事件一行，按作用域、队列和轮次编号，随会话一起删除；`provider_models` 新增 `context_window`、`max_output_tokens` 和 `token_ratio`；`chat_configs` 新增 `agent_config_json`，保存该会话的 `contextBudget`、`kbAnswerMode`，以及自 `v0.6.2` 起的 `learning`）、`v7` 分层记忆与知识库、`v8` 学习与进化、`v9` 插件 SDK 2.2、`v10` 模型网关与权限委托、`v11` 工作电脑与回忆、`v12` 日常使用、`v13` 用量归属、`v14` 定时运行完整性、`v15` 发言广告审查和 `v16` 服务商能力与媒体会话（十者均见下）。`v1` 的基础表：`channel_instances`、`owner_identities`、`pairing_codes`、`admin_auth`、`admin_sessions`、`chat_configs`、`messages`、`chat_summaries`、`memories`（含 FTS5）、`consolidation_runs`、`acl_rules`、`known_users`、`pending_verifications`、`action_tokens`、`scheduled_jobs`、`task_states`、`task_runs`、`providers`、`provider_models`、`model_slots`、`usage_events`、`secrets`、`installed_plugins`、`plugin_kv`、`skills`、`mcp_servers`、`kv_settings`。
- **`v7`** 新增：`usage_events.purpose` 和 `scope_key`（一次模型调用的用途和发生的位置）；`memories` 上的来源与生命周期列 `source`、`confidence`、`use_count`、`last_used_at`、`superseded_at`、`superseded_by`、`superseded_reason` 和 `visibility`；`messages_fts`（已存消息的三元组索引，由触发器保持最新）；`episodes` 及 `episodes_fts` 和 `episode_cursors`（每个队列已读到哪里）；`kb_documents`、`kb_chunks` 及 `kb_chunks_fts`、`kb_embeddings`（`int8` 向量）和 `kb_bindings`。已退役的记忆保留其行，并设置 `superseded_at`。个人资料保存在 `memories` 中，使用只用于记忆的作用域 `<instanceId>:user:<userId>`。
- **`v8`** 新增：`turn_outcomes`（每个结束的对话轮次一行，以 `turn_id` 为键：作用域、队列、调用者、来源、状态、工具计数、它携带的经验和读取的技能，以及它得到的反馈）和 `turn_replies`（一轮回复在平台上的消息 ID，使表情回应能找到它所属的轮次）；`lessons` 及 `lessons_fts`（类型、作用域、主题、文本、来源、出处、依据、置信度、使用次数、退役相关列）；`learning_events`（台账：类型、操作、状态、来源、依据、改动前后的状态、由谁处理）；`agent_traces` 上的 `turn_id`、`caller_id` 和 `origin` 列；`skills` 上记录过往表现的 `use_count`、`last_used_at`、`recent_uses`、`recent_fails` 和 `tracked_since`。一个会话的结果、回复、经验和台账条目随会话一起删除。
- **`v9`** 新增：`plugin_scopes`（`plugin_id`、`scope_key`、`enabled`、`updated_by`、`updated_at`：一个会话对某个插件的单独选择；没有这一行时按插件的默认方式处理，§9.7）；`installed_plugins` 的列 `llm_daily_tokens`（`NULL` 表示按默认额度，§9.9）；`kb_sources`（一个同步来源：插件与导入器、名称、知识库、文件夹、来源设置、间隔、开关，以及最近一次运行的数字和错误码）和 `kb_source_docs`（一个来源交付了什么：导入器给出的路径、知识库里的文件、为它保存的全部内容的哈希，以及仅内容本身的 SHA-256，这个值会交还给导入器）。删除一个会话的数据时会删除它的 `plugin_scopes` 行。
- **`v10`** 为 `provider_models` 新增能力、元数据来源和每百万 Token 的价格，为 `providers` 增加 `api_keys_json`，为 `model_slots` 增加推理强度和有序备用链。会话模型与四项自助开关保存在已有的 `chat_configs.agent_config_json`。`usage_events` 按 `caller_key`、会话和用途记账，`cost_micro_usd` 为空表示未知。按服务本地日累计全局、会话和成员预算，已入库的用量立即使缓存失效。先按权限裁剪工具，超过 24 个时由 `tool_load` 按需附加分组定义。加载状态不代表授权。
- **`v11`**（`v0.6.6` 已发布）新增：`sandbox_runs`（每条沙盒命令、每个长任务和每个发出的文件一条记录，30 天后清理）和 `durable_tasks`（后台任务和沙盒长任务及其步骤，结束 30 天后清理）；`episode_embeddings` 和 `lesson_embeddings`（按模型保存的单位向量，用于混合回忆；经验文本变化时由触发器删除其向量）；`skills`、`skill_revisions` 和 `skill_drafts` 上的 `files_json`；`turn_outcomes` 上的 `run_kind`（`live`、`goal`、`job` 或 `bg`）、`creator_user_id`、`creator_origin` 和 `feedback_counted`（哪种反馈已计入经验）；`lessons` 上的计数 `corrected_count` 和 `praised_count`。自主运行以来源 `autonomous`（由其他成员写下的文字触发时为 `untrusted`）写入 `turn_outcomes`；两种来源都不会扩大经验的适用范围。
- **`v12`**（随 `v0.6.7` 发布）新增，一次只增不改的迁移，没有新表：`sandbox_runs` 上的 `changes_json`（沙盒命令创建或修改的文件，默认 `'{}'`）和 `goals` 上的 `settings_json`（默认 `'{}'`；存放目标的活跃时段，`{"activeHours":{"start":"09:00","end":"18:00"}}`）。
- **`v13`**（随 `v0.6.9` 发布）新增，一次只增不改的迁移：`usage_events` 上的 `job_id`（这次模型调用所属的定时任务，由任务运行时经 `src/util/attribution.ts` 的 `withJobAttribution` 填入，只是记账标签，不授予任何东西；运行结束时标签关闭，运行中启动的后台工作和共享队列的处理循环都与它脱离；其他调用和 `v13` 之前写入的行为空），以及 `(job_id, created_at)` 上的部分索引 `idx_usage_events_job`；还有 `lessons` 上的 `subject_version`（DU-97：工具经验学到时所针对工具参数结构的指纹；其他经验为空，`v13` 之前写入的行也为空，直到第一次夜间整理为它们补上）；以及 `usage_events` 上的 `error_class`（DU-99：失败调用的失败类别，取自 `src/llm/error-class.ts` 的 `USAGE_ERROR_CLASSES`（`timeout`、`rate-limit`、`refusal`、`too-long`、`bad-request`、`auth`、`not-found`、`server`、`network`、`unsuitable`、`budget`、`cancelled`、`other`），由状态码、错误种类和措辞判定；从不保存服务商的原文；成功的调用以及 `v13` 之前写入的失败为空，后台按 `other` 显示）；以及 `provider_models` 上的 `kind` 和 `price_per_mchars`（DU-98 / DU-91：模型的用途，取自 `MODEL_KINDS`（`chat`、`embedding`、`stt`、`tts`、`image`），为空时按名称判断；语音模型每百万字符的美元价格；`v13` 之前写入的行两者都为空）；以及群规则（DU-92）用到的 `chat_configs` 上的 `rules_json`（一个群的规则，控制台保存之前每行都是 `'{}'`）和两张表：`moderation_actions`（规则做过的事：作用域、规则、动作、对象的 ID 和名字、经过脱敏的简短说明和错误、结果 `done` / `failed` / `skipped`；按作用域和时间建索引，保留 30 天，随会话一起删除）和 `scheduled_deletions`（机器人要在某个时间删除的消息：作用域、消息 ID、到期时间；按到期时间建索引，提出两天后放弃，随会话一起删除）。
- **`v15`**（自 `v0.6.22` 起）新增 `spam_review_messages`，每群每人最多保留三个消息 ID，清理会话历史或删除会话时一并清除。
- **`v16`**（自 `v0.6.25` 起）新增 `providers.endpoint_caps_json` 和 `provider_models.capabilities_json`（默认均为 `{}`）、模型上可为空的 `last_probed_at` 和 `last_probe_ok`，以及 `media_sessions` 表。会话记录将已发送的消息与创建者、作用域、服务商、模型、上级会话、重放元数据和过期时间关联起来。回复提示和继续编辑均须匹配原作用域及创建者。
- **`v14`**（随 `v0.6.10` 发布）新增，一次只增不改的迁移：`scheduled_jobs` 上的 `delivery_scope_key`（智能体任务的结果发往哪里；为空时发到它运行的会话 `scope_key`，`scope_key` 仍表示任务在哪里运行：它的工具、记忆和工作区）、`failure_scope_key`（运行失败时通知到哪里；为空是创建者的私聊，`off` 只记在控制台）和 `requires_json`（每次运行都必须成功调用的工具，`[{tool, args?}]`，最多 8 个，默认 `'[]'`），以及部分索引 `idx_jobs_delivery`；`task_runs` 上的 `outcome`（这次运行为什么这样结束：`done`、`done_by_tools`、`skipped` 或 §12（定时运行的完整性）中的失败代码；旧行为空）、`turn_id`（这次运行的会话记录轮次和工具记录）和 `detail_json`（在哪里运行、发往哪里、投递和通知状态、必需工具是否完成、可能已经改动过东西的工具、调用次数；旧行为 `'{}'`），以及新状态 `uncertain`；还有表 `tool_audits`（每一轮对话或每次运行一条有上限的记录：为谁、在哪里，提供了、延后了、挂上了、调用了哪些工具，其余为什么缺失，一次纠正，一个结论；只有名称、代码和计数，从不保存参数、结果或正文；最多 16000 字符，保留 14 天）。已有任务照旧在原处运行、发到原处：不会被移动、扩大工具或替它声明依赖。
- 提供商接口遮盖已保存的密钥，通过临时的 `apiKeyRefs` 指定要保留的额外密钥。选择有歧义或引用过期时需要重新加载。
- `acl_rules.limits_json` 可限制 `mod` 的工具列表、禁言秒数和可删除消息的年龄。旧规则保持原有权限。显式指定 `subjectType` 可以区分名为 `everyone` 的用户和同名角色。限时删除以 `messages.sent_at` 记录的平台原始发送时间为准。缺失原始时间的消息（包括升级前的旧消息）不会提交给平台删除。
- `reminders` 按会话、成员和到期时间保存一次性提醒。发送前先将待发提醒标记为 `sending`，完成后记录为 `sent` 或 `failed`。投递结果不确定时不重发。提醒所属的通道实例已注册但没有运行时（例如等待反向 WebSocket 的 OneBot 实例），提醒保持待发，直到它运行起来（`ActionPort.isAvailable` 询问适配器的 `isRunning`）；发送程序按 `(due_at, id)` 分页读取到期提醒，等待某个通道的提醒不会挡住其他通道的提醒。群成员的自助工具只针对可信调用者。`access_report` 只接受四类固定值，`kv_settings.self_service_requests` 最多保留 300 条、30 天。实际启用需要所有者在所属实例的私聊确认，或通过有权限的设置入口完成。
- **所有 ID 都是 TEXT。** 会话以作用域键 `<instanceId>:<chat|channel|dm>:<chatId>` 标识；所有者全局记忆使用 `global`。用户按通道实例记录（`known_users`），所有者与 ACL 规则都绑定到实例。
- **迁移**自 `v1` 起只能增量且幂等；已发布的迁移永不改写。版本比程序新的数据库会被原样拒绝（v0.4 之前的数据库不兼容且不做迁移）。
- **保留期**：消息和会话事件 30 天，用量事件 30 天，`agent_traces` 30 天，已退役的记忆在退役后 30 天，任务运行记录 90 天，对话轮次的结果 90 天（其回复 ID 30 天），已退役的经验在退役后 90 天，台账条目 180 天（等待批准的条目 30 天后失效），已处理的技能草稿在批准或拒绝后 90 天（`SkillDraftsRepo.pruneResolved`；待处理的草稿保留）；工作记录没有时间限制，每个会话最多 2 000 条（每天 04:00 后清理，随后执行被动 WAL 检查点、学习相关的例行清理，并启动每日复盘）。

---

## 5. 凭据与管理员认证

### 5.1 主密钥文件（`src/secrets/keyfile.ts`）

- `<DATA_DIR>/.secret_key`：32 个随机字节的十六进制，首次启动时以 `0600` 权限通过临时文件加原子重命名创建。之后启动若发现权限过宽，会收紧回 `0600` 并记录警告。
- 通过 HKDF-SHA256 派生互相独立的子密钥 `vault`、`totp`、`session`。
- **失败即关闭**：存在加密行（保险箱凭据、管理员 TOTP 密钥）而密钥文件缺失、格式错误或与已存的密钥校验值不符时，启动以 `KeyfileError` 终止。绝不在已有数据上生成新密钥。密钥从不从环境变量读取、不存入 SQLite、不写入日志。

### 5.2 凭据保险箱（`src/secrets/vault.ts`）

- AES-256-GCM，以凭据名作为 AAD，使用 `vault` 子密钥。在所有边界上只写：接口、工具和后台只能看到元数据。
- 每条凭据都点名其使用方：`channel:<instanceId>`、`plugin:<id>`、`mcp:<id>`、`template:<id>`、`tool:<名称>`。通配符 `*` 只覆盖模板。可选的绑定把凭据限制到某个源站和请求头。
- 明文在启动时和每次写入时登记到隐私脱敏器。插件代码中只有通道实例（作为 `channel:<instanceId>`，经 `ctx.secrets.resolve()`）能拿到明文；功能插件只能让凭据被写入外发请求的请求头。
- **保持使用方列表整洁（自 `v0.6.9` 起）。** `GET /api/secrets` 为每条凭据标出 `missingConsumers`：所指对象已经不存在的使用方（已删除的通道实例、未安装的插件、核心和已安装插件都没有的工具、已不存在的 MCP 服务或模板；停用或加载失败的插件及其已批准的工具和模板仍算存在；`*` 永远不算失效；没有类型前缀的旧条目在保险库里匹配不到任何使用方，算作失效）。不会自动移除任何使用方：`POST /api/secrets/<name>/prune` 在执行时重新判断，只移除这些使用方，重新封存元数据，凭据的值、类型、说明、请求头提示和绑定保持不变（绑定只会收窄使用方能把凭据发往哪里；删掉最后一条绑定反而会解除其余使用方的限制）。`GET /api/secrets/consumers` 列出插件声明的凭据类型（`kinds`，插件的工具也带上，因为工具经插件的授权读取凭据），通道的类型由后台从其驱动取得；所选使用方声明了类型而凭据的类型不在其中时，后台给出提示，因为保险库不会把凭据交给它。释放规则不变。自 `v0.6.20` 起，`POST /api/secrets/<name>/prune` 还接受可选的 `refused` 列表（最多 100 个名字）：其中的使用方只有在本服务也认定它存在但永远拿不到这种凭据时才会被移除，判断只依据已批准的本地状态（已安装插件批准的权限、运行中插件的工具、通道实例已加载的驱动），从不依据插件市场缓存；`POST /api/secrets` 会拒绝新加入的这类使用方。两者都只会收回授权。

### 5.3 管理员认证（`src/web-admin/auth.ts`、`totp.ts`）

- **首次启动**：随机一次性令牌以哈希形式保存，并在 JSON 日志之外向标准输出打印一次横幅（`ADMIN_AUTH_TOKEN: <token>`）。重启不再打印。
- `POST /api/auth/login` 携带 `{ token }` 会打开 30 分钟的 `setup_only` 会话，只能访问 `/api/healthz`、`/api/auth/me`、`/api/auth/logout`、`/api/auth/totp/init` 和 `/api/auth/complete-setup`；其他路由一律返回 `403 { "error": "ADMIN_SETUP_REQUIRED", "code": "ADMIN_SETUP_REQUIRED" }`。
- `POST /api/auth/totp/init` 向当前会话提供 TOTP 密钥和 `otpauth://` URI（不落库）。`POST /api/auth/complete-setup` 接收 `username`、`password`（至少 10 个字符，经 `Bun.password` 以 Argon2id 哈希）以及可选的 `totpCode`（确认所提供的密钥）；它会销毁令牌、吊销所有设置会话，并返回 12 小时的 `admin` 会话；若启用了 TOTP，还返回八个恢复码。
- 此后登录使用用户名 + 密码；启用 TOTP 时还需 TOTP 验证码（`totp`）或恢复码（`recoveryCode`），否则返回 `401 TOTP_REQUIRED`。TOTP 遵循 RFC 6238（HMAC-SHA1、6 位、30 秒步长、允许前后一步），纯 TypeScript 实现；已接受的步长不能重放，重启后也一样（最后接受的步长保存在 `kv_settings` 的 `admin.totp_last_step`，更换或停用验证器以及 `--reset-admin` 时清除）；恢复码以哈希保存、只能用一次；TOTP 密钥用 `totp` 子密钥加密。
- `POST /api/auth/password`、`/api/auth/totp/enable`、`/api/auth/totp/disable` 管理账户。Cookie 为 `HttpOnly; SameSite=Strict`（HTTPS 下另加 `Secure`），并用 `session` 子密钥做 HMAC 签名；每个写请求都需要 `x-csrf-token`；15 分钟内登录失败五次，该浏览器锁定 15 分钟（`429`）：登录成功过或完成设置的浏览器带一个设备 Cookie（`tgseek_device`，`Path=/api/auth/login`，用 `session` 子密钥对其编号、签发时间和当前用户名、密码哈希做 HMAC，服务端 30 天后不再承认，因此改密码或 `--reset-admin` 会让所有设备 Cookie 失效；改密码的那个浏览器拿到一个新的），它的失败只记在这个 Cookie 上；其他浏览器按地址计数，这类浏览器在 15 分钟内从任何地址累计失败 20 次，会让它们全部暂停 15 分钟，但带有效 Cookie 的浏览器和设置令牌不受影响（正在校验的尝试也占这 20 个名额，所以同时发出的猜测不能全部通过）。所以在反向代理后面（所有人同一个地址），陌生人无法把管理员锁在外面。修改密码和停用两步验证的失败按会话计数。运行时设置 `adminHosts`（默认空）列出后台接受的主机名：其他 `Host` 在静态文件和 API 之前就得到 `421 HOST_NOT_ALLOWED`，用来防 DNS 重绑定；IP 地址和 `localhost` 总是放行，通道入口路由和 `/api/healthz`（反向代理可能用自己的上游名探测它）不检查。
- `GET /api/healthz` 无需会话：`{ ok: true, version, setupRequired }`。

---

## 6. 通道

### 6.1 抽象（`src/channels/`）

- 平台是注册在 `ChannelRegistry` 中、以**实例 ID** 为键的 `ChannelAdapter`。能力声明包括 `richFormat`（`html`、`markdown` 或 `plain`）、`maxMessageLength`，以及是否支持话题、编辑、删除、文件、输入状态、按钮和群管理。
- 核心 `ActionPort` 代表所有功能发送消息：按实例格式渲染 Markdown，按长度上限分块，平台拒绝标记时退回纯文本，在所有者私聊之外清除服务器信息，并记录发出的消息。缺少的能力表现为 `ChannelUnsupportedError`，绝不导致崩溃。

- **媒体与互动（SDK v2.1）。** `ChannelPort` 新增可选的 `sendMedia`（`photo`、`audio`、`voice`、`video`、`animation`、`document`、`sticker`）、`react`、`sendPoll` 和 `stopPoll`；`ActionPort.sendMedia` / `react` / `sendPoll` 负责大小上限（50 MiB）、说明文字脱敏、记录发送，并平滑降级（`document` 媒体改走 `sendDocument`，其余抛出 `ChannelUnsupportedError`）。`InboundMessage.attachments`（以及 `replyTo.attachments`）携带 `InboundAttachment` 元数据，字节通过只在内存中的懒加载 `load()` 获取。
- **表情回应（自 `v0.6.2` 起）。** 驱动可以把某条消息上的表情回应作为入站事件 `{ type: "reaction", reaction: InboundReaction }` 上报：会话、消息 ID、谁做的回应，以及新增（`added`）和移除（`removed`）的表情回应（可选的 `current` 是这个人的完整集合），以 emoji 或平台的短名称表示，最多 20 个，每个最多 64 个字符。这个事件是可选的，只有一个用途：对机器人自己回复的反馈（§10.5）。其他消息上的表情回应，核心什么都不保存。

- **草稿约定（自 `v0.6.3` 起）。** `ChannelPort.sendDraft` 和 `ChannelStreamPort.sendDraft` 返回 `Promise<boolean | "stopped">`。`"stopped"` 表示读者在平台上停止了草稿（Telegram 的 `can_stop`）；核心随即结束生成，并把已写出的部分作为回复发送（§6.6）。这个约定双向兼容：旧核心把 `"stopped"` 当作“已显示”，旧插件继续返回 `true`。`ActionPort.sendDraft(..., { markdown: true })` 会为平台编译不完整的 Markdown 回答；`completeMarkdown()`（`src/format/partial.ts`）先补全未闭合的代码块和行内标记。
- **精确的草稿（自 `v0.6.21` 起，SDK `2.6.0`，OP-49）。** 流式回复定稿时，`DraftStreamer.finish` 指明它的草稿，`ActionPort` 只在第一段带上 `OutboundOptions.draftId`，所以把预览变成最终消息的驱动会采用正是这份草稿，而不是去猜最新的一份；后面的分段从不带它，旧核心也从不设置它。`ChannelCapabilities` 还接受三个可选的、仅供参考的标志 `supportsStreamingDrafts`、`supportsReactions` 和 `supportsPolls`；核心仍按端口实际具备的方法决定。
- **设置问题。** 驱动可以通过 `reportStatus({ …, problems: [{ code, message }] })` 报告问题：`code` 用 lower_snake_case，`message` 是不超过 300 个字符的朴素英文，最多 5 条。健康提示（§12）会显示它们，消息像日志一样先被遮蔽。`channel-telegram` `2.2.0` 在 `getMe` 表明机器人读不到全部群消息时报告 `group_privacy`。
- **纯文本平台上的链接。** 对 `richFormat: "plain"`（OneBot、微信），网页链接写成 `标题 (https://…)`，地址因此得以保留。

### 6.2 通道管理器与驱动（`manager.ts`、`drivers.ts`）

- 通道插件通过 `api.channel(defineChannelDriver(...))` 注册驱动。该平台在 `channel_instances`（`id`、`plugin_id`、`platform`、`name`、`config_json`、`proxy_mode`、`enabled`、`status_json`）中的每一行都会经 `createInstance(ctx)` 成为一个适配器。
- `ChannelManager` 是创建、修改、启动、停止、重启和删除实例的唯一入口（最多 64 个）。设置先按驱动的 `instanceConfigSchema` 校验（`400 CHANNEL_CONFIG_INVALID`）；实例需要已注册的驱动（`409 CHANNEL_DRIVER_MISSING`）。`DriverInfo` 同时暴露插件 `permissions.secrets` 声明的 `secretKinds`，供后台自动预填保险箱类型并对不匹配凭据给出告警。视图附带实时 `state`（`running`、`registered`、`starting`、`stopped`、`disabled`、`unavailable`、`error`）、`running`、`driverAvailable`、`health`、`webhookPath` 和 `wsPath`。生命周期变更按实例串行执行。
- **实例上下文**：校验后的设置、实例存储、以 `channel:<instanceId>` 身份调用的 `secrets.resolve()`、只能访问插件 `network` 主机且不跟随重定向并应用实例代理模式的 `http.fetch()`、遵守同样主机与代理规则并失败即关闭的出站 `ws:`/`wss:` WebSocket `ws.connect()`、`inbound.dispatch(event)`（只接受本实例的事件；已停止的实例返回 `false`）、`actions.lookup(token)` 与 `verification.isPending(scopeKey, userId)`（只限本实例作用域）、`proxyMode`、`webhookPath`、`wsPath`、`reportStatus()`。

- **通道工具。** 驱动可以通过 `ChannelAdapter.tools`（`defineChannelTool`）返回绑定到该运行中实例的平台原生工具：实例启动时注册，停止时移除，必须列在 `permissions.tools` 中，且只在该实例自己的会话里可见；沿用标准 RBAC（`anyOf`、`scopes`、`ownerDmOnly`、超时、输出脱敏）。

### 6.3 统一入口（`src/web-admin/server.ts`）

- `GET|POST|PUT /webhooks/channel/<instanceId>[/<子路径>]` 交给该实例的 `handleWebhook(req)`；`GET /ws/channel/<instanceId>` 的 WebSocket 升级交给 `handleWebSocketUpgrade(req)`。没有管理员会话，也没有 CSRF 令牌：每个请求由驱动自行鉴权（secret token、HMAC 或 Ed25519 签名、access token）。已停止或未知的实例返回 `404`；对套接字路径的普通 `GET` 不算 Webhook。
- 限制：Webhook 请求体和 WebSocket 消息不超过 1 MiB（`413`），不带 `Content-Length` 的请求体（分块传输）被拒绝（`411`）。

### 6.4 官方通道插件

| 插件 | 接入方式 | 流式输出 | 按钮 | 代理行为 |
| --- | --- | --- | --- | --- |
| `channel-telegram` | 长轮询；带 `X-Telegram-Bot-Api-Secret-Token` 的 Webhook | 私聊中 `sendMessageDraft`（250 ms 节流），其他场景显示输入状态 | 内联键盘 | HTTP，遵循实例代理模式 |
| `channel-discord` | Gateway（心跳、恢复、intents）；Interactions 端点（Ed25519） | 编辑预览消息 | 组件 | Gateway 是 WebSocket（见下文） |
| `channel-feishu` | 长连接（protobuf 帧）；事件 Webhook（Verification Token、Encrypt Key、签名） | CardKit 流式卡片，退回编辑卡片 | 卡片按钮 | 长连接是 WebSocket |
| `channel-slack` | Socket Mode；Events / Interactivity 请求地址（HMAC-SHA256，5 分钟窗口） | `chat.update` | Block Kit | Socket Mode 是 WebSocket |
| `channel-onebot` | 正向 WebSocket；`/ws/channel/<id>` 反向 WebSocket（access token）；HTTP POST（HMAC-SHA1 `X-Signature`）配合 HTTP API | 无（QQ 不能编辑消息） | 数字回复（`1.`、`2.` …，回复数字即可，也可私聊回复） | 正向 WS 是 WebSocket；反向 WS 是入站连接 |
| `channel-wecom` | 智能机器人 WebSocket 长连接（`wss://openws.work.weixin.qq.com`）；自建应用加密 XML 回调 + REST（`qyapi.weixin.qq.com`） | `aibot_respond_msg` 流式帧（`aibot` 模式） | 模板卡片按钮（`aibot` 模式） | 智能机器人长连接是 WebSocket；`app` 模式走 HTTP |
| `channel-weixin` | 腾讯官方 iLink Bot HTTP 长轮询（`ilinkai.weixin.qq.com`），后台内联二维码扫码绑定 | 无 | 无 | HTTP，遵循实例代理模式 |

前五个插件实现了入群验证，并把群管理映射到各平台（Telegram 限制 / 封禁；Discord 超时或隔离角色、封禁；Slack 和飞书对被禁言成员隐藏或撤回消息，封禁 = 移出 + 再次加入时移除；QQ 默认软禁言，`verifyMuteMode: hard` 时使用 `set_group_ban`，封禁 = 移出 + 拒绝再次申请）。企业微信不提供机器人群管理接口，因此 `channel-wecom` 如实不声明群管理能力。

**WebSocket 出站。** 自 `v0.4.2` 起，SDK 提供可走代理的 WebSocket 门面 `ctx.ws.connect(url, options?)`。它只接受主机在 `permissions.network` 内的 `ws:` / `wss:` 地址，并像 `ctx.http.fetch` 一样通过 `ProxyRouter` 应用实例的代理模式：`proxy` 使用 Web 代理，代理缺失或损坏时直接失败；`inherit` 遵循 `channelsDefault` 策略；`direct` 直连。官方通道插件的所有 WebSocket 接入方式都使用它。

### 6.5 所有者与配对（`src/auth/pairing.ts`）

- 所有者是 `owner_identities` 中绑定到某个通道实例的行。后台签发一次性配对码（32 字母表中的 `XXXX-XXXX`，有效 10 分钟）；谁在私聊中发送它（可写成 `/pair XXXX-XXXX`），谁就成为该实例的所有者（`verified_via = pairing_code`）。同一发送者输错五次后，配对锁定 15 分钟。配对消息从不归档，也不会进入模型。
- `POST /api/owners` 可在后台按平台用户 ID 直接绑定（`verified_via = web_admin`）；`DELETE /api/owners/:instanceId/:userId` 解除绑定。

### 6.6 入站管线（`src/agent/inbound.ts`、`conversation.ts`）

每个通道事件都经过 `InboundPipeline`：私聊中的配对码 → **入站关口**（没有 `chat` 能力的人发来的私聊在任何存储之前被丢弃）→ 归档（群组与频道）→ 唤醒判断（私聊、提及、回复机器人、唤醒词）→ 频率限制 → 按队列的轮次调度 → 在预算内组装上下文（§6.8）→ 提示词组装（§6.10）→ 工具循环 → 经 `ActionPort` 回复（平台支持编辑或草稿时流式预览）→ 会话记录（§6.7）。成员事件驱动入群验证；按钮点击经 `ActionTokenStore` 解析并重新核对 RBAC；表情回应作为反馈交给学习流水线（§10.5）。一轮结束时，无论结果如何，管线都会记录它的结果。

**队列**（lane）是一轮对话的串行队列（`turnQueueKey`）：私聊是一个队列；群里每个话题和每个发言者各有一个队列，因此成员之间并行运行，而同一成员的消息保持顺序。自主工作有各自的队列：`goal:<id>`、`bg:<id>` 和 `job:<id>`。

**接话方式**（`engagement.ts`，会话的 `wake_config_json.engagement`）。`strict`：提到机器人、回复它、唤醒词、自助请求短语（见自助群管理）或随机插话。`followup`（默认，自 `v0.6.3` 起）：机器人在群里回答某位成员后，这位成员在同一会话、同一话题里的后续消息，在 `followupWindowSec`（默认 180，30–900）内不用提到机器人也会唤醒它。窗口在回答开始发出时打开（如果什么都没发出去就再关上）。它在以下情况关闭：超时；任何别人发言（别的成员、匿名管理员、别的机器人、以频道身份发言的成员，斜杠命令也算）；这位成员回复或提到了别人、转发了消息或向别的机器人发了命令；以及会话的接话方式被修改。成员的接话次数按成员、按话题计，依据消息到达的顺序，在任何等待之前记下：连续三次没有明确叫它；只有成员自己对机器人说的话（提到它、回复它、唤醒词）才会重新计数，回答从不改变计数，转发的内容或带有唤醒词的媒体占位文字不算，自助请求也不算。只有媒体没有文字的消息和斜杠命令从不算接话。在群里发给别的机器人的命令（`/name@other`）不会唤醒它。通道重复投递的同一条消息只处理一次。每个群、每个话题只有一个窗口，对应最后被回答的那位成员。`WakeReason` 的顺序是：提到、回复、关键词、`self`、`followup`、随机。只由规则决定，没有模型判断唤醒。随机插话完全不挂载工具。没有被叫到的轮次（`random`、`followup`、`self`）出错时保持沉默：没有队列已满的表情回应、没有限流提示、没有出错提示，空回答也不发送。

**开放对话引导**（`src/agent/access-guide.ts`）。没有 `chat` 的成员在群里提到或回复机器人时，那个群每六小时收到一条本地化的提示。该通道实例的所有者收到一条带三个按钮的私信：所有人、仅群管理员、保持关闭。按钮是绑定到这位所有者私聊的操作令牌（有效期 7 天）；管线会重新校验所有者身份，处理函数还会检查是同一个通道实例、聊天是已知的、机器人仍在群里。按钮调用 `setChatAccess`（§7.1），所以它做出的改动和控制台里的选择完全相同：“保持关闭”会取走两个角色的 `chat`，同时记录在 `kv_settings`（`access_guide_ignored`），所有者不会再被询问，成员提示仍会出现（有节流）。成员写的内容不会到达所有者。陌生人的私信仍然在入站关口处、在存储任何内容之前被丢弃：那里没有提示。“机器人被加入了某个群”的所有者通知在群尚未开放时带有同样的按钮，所有者自己拉机器人进群时也会发送。

**回复流**（`src/agent/reply-stream.ts`，`ReplyStream`）。私聊最快每 250 毫秒发一帧 `sendDraft`。群里在平台支持编辑时编辑“思考中”占位消息，最快每 1.5 秒一次，并且新增 80 个字符以上才更新（新的状态行不等更多文字就会显示，但仍不快于 1.5 秒）。两者都不支持的平台保持“正在输入”提示，只发送最终回复。预览的长度被限制在平台消息上限以下（上限减 300 个字符，默认 3 500），以保持为一条消息；最终回复会替换草稿，或被编辑进占位消息；如果无法替换群里的占位消息，就作为新消息发送，并删除占位消息。预览和被停止的部分回复不显示没写完的最后一个词，也不显示可能是受保护内容开头的结尾（已登记的机密、配置的敏感值、带分隔符的地址）；等后面的文字表明它不是那个值之后，这个结尾才会出现（`PrivacyGuard.settled`、`ActionPort.settle`）。工具运行时，预览显示一行本地化的状态，由正在运行的工具上固定的 `activity` 标签（`search`、`read`、`memory`、`kb`、`code`、`media`、`work`）决定，绝不取自工具的参数；没有标签的插件或 MCP 工具显示通用的“处理中”。继续听式的唤醒不显示“思考中”消息，有了文字才出现预览。`sendDraft` 返回 `"stopped"` 时，生成被中止，已写出的文字作为回复发送并记入会话记录（除非这段文字声称做完了某个操作、而这一轮没有运行任何工具，见 §6.9 的声称操作检查；那样就不会把它保留为回复），这一轮的结果是 `stopped`，不会跟着出错提示。会话可以关闭流式（`streaming: off`）：“思考中”的草稿或占位消息仍然显示，回答一次性送达。

**发送者自己的一轮进行中收到的消息**（DU-12，`src/agent/inbound.ts` 里的 `SteerBox`）。每个会话的 `whileBusy` 为 `queue`（默认：消息成为该对话线的下一轮）或 `steer`。选 `steer` 时，进行中的一轮在自己的对话线键（`turnQueueKey`）下保留一个收件箱，所以只有这条线的调用者能到达它：群里某个话题中的一个调用者，或一个私聊；平台分不清调用者的对话线（匿名管理员），以及不是因为对机器人说话而开始的一轮（`random`、`self`、`followup`）没有收件箱。消息在通过普通一轮要过的全部关卡（`chat`、对话线深度、频率限制、预算）之后才会交给收件箱，而且只限调用者自己对机器人说的纯文字（唤醒方式为 `dm`、`mention`、`reply` 或 `keyword`；跟进窗口里的一句话不算对请求的补充）：不是命令（`/retry`、`/skill`），不带图片、文件、语音或其他媒体，不是转发（那是别人的文字），不是回复别人的消息，和这一轮在同一个话题里（私聊不论话题都是一条对话线），不超过 4,000 个字符、每轮不超过五条、同时只有一条等待被取走，并且对话线里没有其他消息在等。智能体循环在每次调用模型前索取补充（`AgentLoopOptions.additions`）：每条只作为一条用户消息交进去一次，前面带一句固定的英文说明，像所有给模型的文字一样先脱敏，并给该消息加一个 👀 回应。顺序不变，也不丢消息：对话线里第一条需要等待的消息会关闭收件箱；收件箱关闭时（包括这一轮结束、被停止或失败时）还留着的消息，按到达顺序作为普通的一轮提交，各自重新检查权限；对话线里放不下的那条会得到队列已满的表情回应，和满了的对话线里的任何消息一样。在软期限被交给后台任务的一轮，会把已取走的补充作为请求的一部分一起交过去；`/retry` 只重复原来的请求。在更小上下文上重试时，第一次尝试已取走的补充会再交一次。补充不授予任何东西：这一轮沿用开始时得到的工具，`ToolExecutor` 对每次调用重新检查。

**语音回复**（DU-15，`src/agent/inbound.ts` 里的 `speakReply`）。每个会话的 `voiceReply` 为 `off`（默认）、`voice`（请求本身带语音或音频附件）或 `always`。文字回复送达之后，而且只针对有人要求的一轮（`dm`、`mention`、`reply`、`keyword`），在配置了 `tts` 槽位、端口能发送语音媒体时，把不含来源列表的回答缩减为可以朗读的部分（`src/format/spoken.ts` 里的 `spokenText`：不含剧透、折叠块、代码块和表格，因为语音不能说出文字里隐藏的内容；带原始 `<tg-spoiler>` 标签的回答不朗读），像所有给模型的文字一样脱敏，再在调用者的预算主体下合成语音（`MultimodalClient.synthesize`，Opus），该预算用完后即停止（语音合成不返回用量，所以它本身不计入：DU-87）；结果通过 `ActionPort.sendMedia` 作为对请求的回复发出。它不占对话线，限时 60 秒。文字仍是记录在案的回复（会话记录、历史、学习）；语音消息除了已发送消息的记录之外不保存任何内容。回答超过 4,096 个字符、这一轮已经通过 `media_generate_speech` 发过语音，或合成、发送失败（包括预算用完）时，不发语音：失败只记日志，不发任何提示。

### 6.7 会话记录（`src/agent/transcript.ts`、`src/db/repo/session-events.ts`）

- **存什么。** `TurnTranscript` 把每一轮写入 `session_events`：触发消息（`user`）、每次工具调用及其参数（`tool_call`）和结果（`tool_result`，带错误标志），以及回复（`assistant`），每条都有序号和 token 估算。内容在存储前经隐私防护和密钥脱敏处理，并按事件限制长度：先脱敏、后截断；工具参数里的字符串按解码后的原文脱敏，因此被 JSON 转义过的密钥也会被遮住。目标唤醒、后台任务和代理任务记录各自的队列。记录的保留时间与消息相同（30 天），并随会话一起删除。
- **回放。** 同一队列的下一轮，会在触发它的那条消息下面得到该队列此前各轮的工具工作摘要，最多回溯十二轮：最近三轮附带结果节选，更早的各压成一行，只写明用了哪些工具。摘要是用户消息内部的缩进文本，因此无法伪造消息头，也不需要各服务商专有的工具调用回放。
- **隐私。** 摘要只提供给它自己的队列。在群里，其他成员能看到公开消息，但永远看不到别人那一轮的工具结果；共享的只有机器人在聊天中说过的话。另有两条规则，保证队列不会说出调用者现在无权读到的内容。每一轮都连同它运行时的权限（是否所有者、拥有哪些能力）一起保存，只有调用者仍然拥有全部这些权限时才会回放；以所有者身份、或凭后来被收回的能力取得的结果不会再出现，队列备注同理。平台无法区分的调用者（匿名群管理员，都以群的身份发言）共用一个队列键：他们的各轮会被记录供后台查看，但从不回放。
- **队列备注。** 当触发工具工作的那条消息离开提示词（压缩，§6.8）时，它的摘要会并入该队列的备注：一个不超过 1 500 字符的 `compaction` 事件，写明用过的工具，只属于这个队列。
- **后台。** `GET /api/sessions` 列出有会话记录的会话；`GET /api/sessions?scope=<scopeKey>&limit=&before=` 分页查看其中一个会话的各轮（按各轮最后一个事件从新到旧，`before` 取上一页的 `nextBefore`；内容已脱敏）。**智能体与权限 → 记忆与会话 → 会话记录**以只读方式显示它们。

### 6.8 上下文预算与压缩（`src/agent/context.ts`、`src/memory/compaction.ts`、`src/llm/tokens.ts`）

- **预算。** 一轮对话携带的内容有上限：摘要、历史消息和该队列的摘要。预设为 `compact`（8 000 token）、`balanced`（24 000，默认）和 `generous`（64 000），可全局设置（`contextBudget`）或按会话设置（`PUT /api/chats/<scopeKey>/context`），且不超过聊天模型上下文窗口的一半。固定的提示词层和工具定义不计入预算。
- **模型限额。** `provider_models` 保存 `context_window` 和 `max_output_tokens`。后台会在服务商的模型列表带有这些字段时自动填入（`context_length`、`context_window`、`max_input_tokens`、`inputTokenLimit`、`limit.context`、`top_provider.context_length` 及对应的输出字段），运维人员也可以修改。没有保存窗口值时使用模型系列对照表；未知模型按 32 000 token 计。
- **Token 估算。** 没有分词器：每个中日韩字符算一个 token，其他字符每四个算一个，再乘以按模型的比例（`token_ratio`，0.5–2.5）修正；该比例用服务商在每轮第一次调用中报告的输入 token 数，以滑动平均方式学习。带图片的轮次不参与校准。
- **历史。** 摘要水位线之后的消息，在摘要、队列备注和队列摘要用剩的预算内从新到旧装入。最新的四条可以超出预算保留，但历史总量不超过预算的两倍；最新的一条始终保留。模型记录声明的窗口至少为 1 000 token，因此最小预算是 500。单条消息超过 4 000 字符会被截断，并写明附件（`[image]`、`[document: name]`）。
- **压缩。** `ContextCompactor` 取代了原来每 40 条消息重写一次的滚动摘要。一轮开始前，超过历史预算的积压会并入摘要（`overflow`；这一轮最多等 20 秒：超时则照常进行，提示词里写明 `[N earlier messages are not shown]`，压缩在后台完成，供下一轮使用；如果期间它读过的消息被编辑或删除，结果会被丢弃）；一轮结束后，积压超过预算 80% 时在后台并入（`soft`）；每日例行维护之后，刷新过去 24 小时内活跃的会话。一次压缩最多读取 12 000 token 或 300 条消息，并且不超过预算扣掉上一版摘要后剩下的量，因此不会交给小模型读不完的内容；摘要模型仍然拒绝过大的输入时，这一次会用一半的记录重试（最少 500 token）。连续最多四次，并把历史预算的一半留作原文消息。空消息和机器人自己的状态提示不进入输入；成员的消息绝不会被丢掉。摘要用 `digest` 槽位（没有设置时用 `chat` 槽位）整体重写：不超过 2 000 字符的纯文本，使用 `Topics`、`Decisions`、`Open`、`People` 四个标题，语言与会话一致，水位线保存在 `chat_summaries.last_msg_id`。它在存储前会先脱敏，从不记录助理能做什么、它的设置或它的任务。如果结果返回时摘要已被编辑或清除，或者该会话的历史已被清退，这个结果会被丢弃而不是写入。迟到的消息如果平台时间戳不晚于水位线（例如重试投递），存入时会紧跟在水位线之后（`MessagesRepo.upsert`）；在摘要生成期间存入的这类消息，会在保存摘要之前移到新水位线之后。这样的消息会被显示，并进入下一次摘要，不会落在摘要和历史之间。它在历史中的位置随之变为到达的时刻，而不是平台的时间。
- **记忆转存。** 消息被并入摘要之前，除非事实学习已关闭，`AutoExtractService.extractSegment` 会把其中的长期事实存入该会话自己的记忆（绝不存入 `global`，也不存规则）。
- **服务商拒绝过大的请求。** 尚未调用过工具的一轮，会以一半预算、强制压缩和单行摘要重建一次，并且只无条件保留触发消息；重试使用单次回复时限剩下的时间。在工具循环内，已收集的工具结果会被截成每条 2 000 字符（保留头尾）后重试一次。已经运行过工具的一轮绝不会重新开始。

### 6.9 对话的容错（`src/agent/inbound.ts`、`src/llm/agent-loop.ts`）

- **时限。** 一次回复最多用 `chatTurnTimeoutSec`（默认 180 秒）。到 80% 时不再开始新的工具轮：调用者可以启动后台任务时（所有者、`task` 或 `code`），其余工作以后台任务继续（§10.8），以原请求和已完成工作的摘要作为指令，模型会告诉用户；否则请模型用已有结果收尾。同一条模型响应里的工具调用分批运行：软时限过后，尚未开始的调用会被答复为“未运行”；这一轮结束后（超时、服务停止、预览被取消）不会再开始任何调用，因此写操作不会在所属的一轮结束之后执行。仍然超时的一轮，在调用者可以启动后台任务时同样转交（与软时限转交相同的权限检查，提示里给出任务编号）；否则回复超时提示，而不是服务商故障时的“模型不可用”提示。
- **只读工具并行运行。** 标记为 `readOnly` 的工具不改变任何东西；同一条模型响应里相邻的只读调用最多四个同时运行，结果保持调用的顺序。其余工具单独按顺序运行。
- **声称已执行。** 回复说某个操作已完成、而这一轮并没有运行过工具时，会退回给模型一次（`src/llm/guards.ts`：中文、英文和日文的匹配表）。如果这一轮只运行过只读工具，回复声称是机器人自己做了某事（“我已经把他封禁了”）时同样退回一次；只是转述读到的状态（“这个问题已关闭”）则放行。一旦运行过可能改动数据的工具，就以回复为准。
- **说自己缺工具（DU-113）。** 一条没有工具调用、却说缺少某个工具或某种能力的回复（`src/llm/guards.ts` 的 `looksLikeToolDenial`：中文、英文和日文说法），当调用者在这里确实有这一类工具时，会被退回一次：按请求和回复的主题选出工具组（`src/tools/groups.ts` 的 `groupsForTopic`：沙盒与文件、记忆、知识库、管理、设置、自动化、聊天记录和媒体的词；插件或 MCP 服务器的组按其 id），只在这个调用者在这一路里已被提供或可以加载的工具中选，绝不选别的。纠正会把这些延后的组挂到这一路上（与 `tool_load` 相同），并补一行英文说明列出这些工具；它不授予任何东西（执行器照旧检查每一次调用），从不打开沙盒，并且在这一轮已经用过这一类工具、软截止已过、没有剩余轮次或声称已执行的检查已经触发时都不会发生。所以最多多一次模型调用，而且只发生在否认工具的轮次里；普通的轮次没有额外开销。一轮开始时，这一路在它回放的会话记录里用过的工具组仍会挂着（`ToolExecutor.warm`），因此摘要里提到某个工具而它的结构定义却不在的情况不再出现。纠正会记入这一轮的工具记录。自 `v0.6.22` 起它也覆盖从不延迟加载的核心组：调用者明明能用 `web_search`、记忆、`kb_search`、聊天记录或 `context_inspect`，回答却说缺少它们时，会收到一行只点名这些可用工具的提示，不挂载任何东西。核心类别带有它延迟加载的同组工具组和工具（记忆、知识库、聊天记录），这一轮已经用过的同类工具会同时让核心检查和工具组纠正不再触发。否认所点名的工具组取自回答本身的否认句（或它声称缺少的核心类别）；只有笼统的否认才退回到请求的话题词。
- **工具记录（DU-112）。** 每一轮实时对话、每次定时运行、每次目标唤醒和每个后台任务都写一条 `tool_audits`（`src/tools/audit.ts`，`ToolAuditRecorder`）：发起方式、调用者的角色、在哪里运行、每次请求的模型与槽位（是否换了备用模型、工具是否被去掉）、提供了、延后了、挂上了和调用了哪些工具以及每次调用的状态（`ok`、`error`、`refused`、`skipped`）、调用者不能用的工具名及原因（`scope`、`owner_dm_only`、`permission`、`not_in_job`、`unavailable:<code>`；每种原因最多 60 个名称）、一次纠正，以及结论与依据。只有名称、代码和计数：没有参数、结果、回复正文或结构定义；最多 16 000 字符（裁的是列表，不是结论）；保留 14 天。控制台在会话的一轮和任务的一次运行中显示它。
- **提示。** 被限流的调用者每个窗口只被告知一次（平台支持时用表情回应，否则发一句短文本）；队列已满时用表情回应，而不是悄悄丢掉消息。
- **没人叫的轮次与被停止的草稿。** 没有人叫机器人的轮次（随机插话、继续听）出错时保持沉默（§6.6）。读者停止的草稿会以已写出的部分作为回复结束这一轮，而不是以错误结束（§6.6）。

### 6.10 提示词层（`src/llm/prompts.ts`、`src/agent/conversation.ts`）

核心写入聊天提示词的所有内容都是英文，并告诉模型用用户最新一条消息的语言回复，除非人设另有规定。各层的顺序保证服务商的前缀缓存持续命中：

1. **稳定层**——人设（§10.2）、输出格式、安全边界、基本规则（回复语言、有据可依、没有工具调用就不声称已执行）。对一个会话的所有调用者都相同。
2. **半稳定层**——环境（这一轮在哪里运行、机器人的身份、版本和模型、调用者、调用者能做什么，以及由此得出的工具指引）、技能目录、所有者的全局规则、所有者的笔记（`USER.md`，只在所有者自己的对话轮次中）、该会话的笔记（`MEMORY.md`）和调用者的个人资料（§10.4）。
3. **易变层**——实时运行快照、压缩摘要、为这条消息召回的记忆、为它挑选的经验（`## Lessons from earlier work`，§10.5），以及来自知识库的参考段落（会话使用严格模式时附带严格回答规则）。

历史消息紧随其后；当前时间、唤醒原因和回复标记收在最后一条用户消息里。工具描述和工具结果同样是英文。记忆提取与维护、工作记录、复盘和摘要的提示词自 `v0.6.1` 起是英文，输出使用聊天的语言。核心发到聊天里的提示，以及定时任务、目标和验证的提示词，仍然是中文，将随 `v0.6.2`–`v0.6.5` 迁移（路线图 PR-2、MG-10）。

**自我检查（自 `v0.6.21` 起，`src/tools/inspect.ts`）。** 只读工具 `context_inspect`（能力 `chat`；分区 `all`、`conversation`、`capabilities`、`tools`、`runtime`、`system`）让助手查看自己在可信会话中的处境：在哪里、谁在提问以及对方拥有什么、这里提供或扣下了哪些工具（所有者在群里还能看到只在其私聊中可用的工具），以及运行环境（模型、搜索、技能、这里开启的插件、沙盒、可选模型槽位；非所有者只能看到槽位是否可用，看不到模型或冷却）。所有内容都取自可信上下文和服务本身，从不取自模型输出，不含其他会话的任何内容，也不含密钥、地址或保险库的值。`system` 区块（版本、通道状态、模型槽位、冷却、健康提示数量）只在所有者自己的私聊中提供，与 `sys_status` 的范围相同。

### 6.11 本地化提示（`src/i18n/`）

- **词典。** `zh-CN` 和 `en` 包含核心发到聊天里的每一句话（配对、错误、状态提示、限流、目标标题、验证、开放对话和学习通知），以及控制台和工具结果显示的错误类信息。`test/i18n.test.ts` 检查两种语言的键一致、每个键都被用到；一个 lint 测试禁止在 `src/i18n/` 之外的 `src/` 里出现中日韩字面量（验证题库这类数据用显式的 `i18n-exempt:` 标记豁免）。
- **由读者决定语言。** 会话使用自己的 `locale`（`mod_config_chat`，或控制台的**会话设置**抽屉），否则用运行时设置 `defaultLocale`（默认 `zh-CN`；首次设置时选的控制台语言会保存下来）。控制台每次调用接口都带上自己的语言（`X-Tgseek-Locale`），接口错误因此以它的语言返回。入群验证题目用会话的语言生成。
- **不在其内的部分。** 给模型看的文字仍是英文（§6.10）。回答的语言由 `LANGUAGE_RULE` 决定（用户最新的消息，除非人设另有规定），不由 `locale` 决定。

---

## 7. 授权与隐私

### 7.1 分域 RBAC（`src/auth/`、`src/scope.ts`）

- **能力**：`chat`、`mod`、`acl`、`task`、`code`、`system`。`code` 允许非所有者使用隔离的沙盒工具（§7.3），只有所有者能授予。
- **作用域**：`global` 或作用域键（`<instanceId>:chat:<id>`、`<instanceId>:channel:<id>`、`<instanceId>:dm:<userId>`）。
- **主体**：某实例上的用户、角色 `chat_admin`（平台报告的该会话管理员）或 `everyone`。
- **`system`** 只属于所有者，永远不能通过 `acl_rules` 授予。
- **三道关口**：入站关口 → 按调用者能力与作用域裁剪工具列表 → `ToolExecutor` 复核，注入可信的 `chat_id` / `scope_key` 并剥离模型给出的覆盖值。群管理工具拒绝处置所有者、机器人和会话管理员。
- **记忆隔离**：非所有者的数据按作用域隔离；所有者全局记忆（`global`，最多 10 条置顶规则）只有所有者能写。个人资料（`<instanceId>:user:<userId>`）只保存这个人说过的关于自己的内容：标为 `everywhere` 的条目（怎么称呼、怎么回答他）会跟着他进入同一通道实例的群，`private` 条目只在他自己的私聊里使用，其他任何人的对话轮次都不会收到这两类。工作记录只由写下它的那个队列的调用者读取，只在它所属的会话里，并且只在调用者仍具有当时工作所用的权限时。知识库读取覆盖该会话自己的文档，加上所有者绑定到它的 `global` 路径。
- **谁可以在群里对话**（`src/auth/chat-access.ts`，自 `v0.6.3` 起）。基于 `acl_rules` 的单一选择：`owner`（仅所有者）、`chat_admin`（群管理员）或 `everyone`（所有人）。它只读写 `chat_admin` 和 `everyone` 两个角色的 `chat` 能力；其他能力和针对个人的规则不动，收窄时只移除 `chat`。它显示的内容跟随授权实际认可的结果：如果有一条规则让 `chat_admin` 在所有会话里都有 `chat` 能力（范围 `global`，在权限页面设置或用 `acl_grant`），每个群都会向它的管理员开放，按群的选择取消不了这一点，控制台此时即使选过 `owner`，也会为这样的群显示 `chat_admin`。控制台（`PUT /api/onboarding/access`）和开放对话引导的所有者按钮（§6.6）都用它；私聊的入站关口不变（不变量 3a）。
- **联网工具。** `web_search` 和 `web_fetch_clean` 需要 `chat`。`web_fetch_clean` 在 `v0.6.3` 之前是 `task`；`webDirectAccess` 和代理规则不变，对直连规则会拒绝的调用者，这个工具是隐藏的。搜索关闭、无法运行，或限定为仅所有者而调用者不是所有者时，`web_search` 是隐藏的（§10.9）。

### 7.2 隐私防护（`src/privacy.ts`、`src/web/ssrf.ts`）

- **脱敏**：服务器公网 IPv4 / IPv6（按 `/64`）、网卡地址和配置的敏感值，在所有者私聊之外的工具结果与消息中都会被脱敏，包括变形写法（`1[.]2[.]3[.]4`）。机器人令牌、API 密钥、密码和保险箱凭据在任何地方都会被脱敏，包括日志和后台。
- **SSRF 防护**覆盖网页抓取、图片检查、只读连接器、插件市场和技能下载：只允许 HTTP(S)，URL 中不得带凭据，每次重定向都检查被拦截的主机名和私有 / 链路本地 / 元数据地址（自 `v0.6.20` 起，不带点的主机名，如 `intranet` 或 `router`，在解析之前就按内部地址拒绝，因此自己解析主机名的 `socks5h` 代理也到不了它；`.localdomain`、`.corp`、`.intranet` 和 `metadata.google.internal` 也加入拦截名单），15 秒超时，连接固定（每一跳只解析一次名字，请求发往通过检查的那个地址，页面自己的主机名放在 `Host` 头和 TLS 握手里，所以稍后解析结果不同的名字到不了内网地址；使用自己解析名字的代理 `socks5h` 时没有可固定的地址），文本 2 MB、图片 4 MB 上限。
- **直连关口**：没有 Web 代理时，默认只有所有者可以触发直连网页抓取。

### 7.3 助手沙盒（`src/sandbox/`）

- **预设**（`sandboxMode`，在**系统 → 通用**里设置，立即生效）：`off`（默认）、`owner_dm`（所有者在私聊里）和 `owner_anywhere`（所有者在群聊和定时任务里也可用）。除 `off` 外的任何模式，也会给持有 `code` 的非所有者一个自己的工作区。`sandboxEnabled` 作为兼容标志保留。
- **工作区**：所有者使用 `<DATA_DIR>/sandbox/owner`；每个成员使用 `<DATA_DIR>/sandbox/scopes/<hash>`（作用域与用户的哈希）。路径限制会拒绝 `..`、绝对路径、指向工作区外的符号链接和硬链接，以及主密钥、数据库和插件、技能、记忆存储。
- **限制**：干净的环境变量、输出脱敏，所有者命令超时最多 600 秒（`sandboxTimeoutSec`，默认 120 秒）。成员命令（`sandboxCodeTimeoutSec` ≤ 60 秒、`sandboxCodeMaxOutputBytes` ≤ 64 KiB、除非开启 `sandboxCodeAllowNetwork` 否则禁用网络）只通过 Linux 启动器运行，工作区配额为 `sandboxCodeDiskMiB`（10–1024 MiB，默认 50），任意 60 秒内最多启动 `sandboxCodeExecPerMin` 条命令（1–120，默认 12；`v0.6.21` 之前是六条）；所有者从不限速；没有启动器时成员命令会被拒绝，绝不会不受限地运行。在 Linux 上，所有者的命令同样需要启动器：启动器缺失时沙盒拒绝运行，而不是退回到不受限的 Shell。
- **成员按目标联网**（`sandboxCodeAllowedHosts`，自 `v0.6.23` 起，无需迁移）。`sandboxCodeAllowNetwork` 关闭时，成员的命令只能访问列表里的主机：最多 100 个公网 DNS 名称，转为小写并去重，`*.example.org` 只匹配真正的子域名；保存设置时会拒绝 IP 字面量、内部主机名和最后一段为数字的名称。这样的命令有自己的回环转发器（`SandboxEgress.resolveMember`，与所有者的分开），`HTTP_PROXY` / `HTTPS_PROXY` 指向它，启动器把命令的 TCP 固定到这个端口，所以只有在 Landlock ABI 4 及以上确认能固定端口时（`proxyKernelEnforced`）列表才生效。转发器在询问上游之前用列表检查每个 `CONNECT` 和普通请求（不在列表里返回 `403`）。`sandbox` 路由走代理时，请求交给代理；上游代理自己解析主机名，所以子域名可以指向任意地址的通配写法（如 `*.nip.io`）不应放进列表。路由为 `direct` 时，转发器自己解析名称，拒绝解析到非公网地址的名称（`privateDestination`），连接到它检查过的地址，并在解析之后再检查一次列表和路由。任何条件不满足都会断网：列表为空、内核低于 ABI 4 或不能固定端口、必需的代理缺失或损坏时，命令离线运行并附带提示。开启 `sandboxCodeAllowNetwork` 会覆盖列表（经 `sandbox` 路由访问任何目标）。运行时快照列出最多 20 个主机，并说明列表是否生效。
- **启动器**（`src/sandbox/exec-linux.c`，安装为 `/usr/local/bin/tgseek-sandbox-exec`）：一个留在限制之外的监管进程，加上一个施加限制后运行 `/bin/sh -c` 的子进程。`--probe` 报告 Landlock ABI（1–7）、`/proc` 能否对所有者开放、代理端口是否由内核强制（ABI ≥ 4）以及信号是否被隔离（ABI ≥ 6）；`GET /api/sandbox/status` 和运行时快照会显示这些信息。
  - **Landlock**：系统目录和本会话的技能脚本（`--skills-dir`，从不作为可写根目录）可读可执行，`/var/lib/dpkg/status`（`tgseek-pkg` 需要的已装软件包清单）可读；`/dev/null`、`/dev/zero`、`/dev/full` 可读写；`/dev/urandom` 和 `/proc` 下的 CPU、内存、负载数据可读。所有者：自己的工作区、`/workspace` 挂载和工具箱可读写，`/dev/shm`（D17），只有确认服务进程不可转储时才开放整个 `/proc`（服务启动时调用 `prctl(PR_SET_DUMPABLE, 0)`，它的 `/proc/<pid>` 文件因此归 root 所有）。成员：自己的工作区可读写，工具箱可读可执行，只有 `/proc/self/maps`，没有 `/dev/shm`。从 ABI 6 起，抽象 Unix 套接字和信号被限制在沙盒内；更旧的内核上改由过滤器拒绝信号和 Unix 套接字。
  - **权限与时间戳**（P1）：`chmod`、`fchmod`、`fchmodat`、`fchmodat2`、`utimensat`、`utime`、`utimes` 和 `futimesat` 交给监管进程处理（seccomp `SECCOMP_RET_TRACE` 交给 `ptrace` 监管进程；不使用用户通知，因为有些主机上不可用）。它经 `/proc/<pid>` 解析目标，用 `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV)` 在调用者某个可写根目录（工作区、所有者挂载、所有者工具箱、所有者的 `/dev/shm`）之下重新打开，确认是同一个文件，去掉 set-user-id 和 set-group-id 位，执行修改并返回结果；其他情况返回 `EPERM`。修改属主仍然被拒绝。支持 x86_64 和 aarch64。
  - **进程**（P2）：允许 `setsid` 和 `setpgid`。监管进程是子进程收割者（subreaper），命令留下的所有进程都会成为它的子进程；命令结束、超时或被停止时，它先发 `SIGTERM`，再对剩下的所有后代发 `SIGKILL` 并回收，所以没有进程活得比命令久，也没有僵尸进程留给 PID 1。输出经过管道，所以 `/dev/stdout` 可用。
  - **资源上限**（P4、SB-6）：每条命令的上限，所有者为 `sandboxMaxProcs` / `sandboxMaxCpuSec` / `sandboxMaxMemMiB`（默认 512、1200 秒、2048 MiB），成员为 `sandboxCodeMaxProcs` / `sandboxCodeMaxCpuSec` / `sandboxCodeMaxMemMiB`（64、60 秒、512 MiB）。监管进程每 100 毫秒检查任务数、整棵进程树的 CPU 时间和私有内存（`RssAnon`）；`RLIMIT_CPU`、`RLIMIT_DATA`、成员的文件大小上限（即其工作区配额 `sandboxCodeDiskMiB`，默认 50 MiB）、core 文件大小上限为 0（软、硬限制，所有命令：不生成 core 文件）和更低的优先级（所有者 nice 10，成员 15）作为补充。成员工作区最多容纳 `sandboxCodeDiskMiB`，一个成员在任意 60 秒内最多启动 `sandboxCodeExecPerMin` 条命令（默认 12），按成员在同一渠道实例的所有会话中合计；所有者不限速。超过上限的命令被结束，`sandbox_exec` 返回 `limitExceeded`（`memory`、`cpu`、`procs`、`fsize`）和一条英文说明。监管进程把超限原因写在一行带有每条命令随机令牌的输出里，运行器会把这一行从输出中去掉。
  - **网络**（P3、SB-5）：`offline`（没有套接字）、`direct` 或 `proxy:<port>`，由 `sandbox` 路由域（§8）决定：走代理时，命令的 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 指向 `127.0.0.1` 上的转发器（`src/web/sandbox-proxy.ts`），启动器只允许 TCP 连接这个端口（ABI 4 起由 Landlock 强制，监管进程还会检查 connect），并拒绝 UDP。转发器把 `CONNECT` 和普通 `http://` 请求交给配置的代理并附上它的凭据；代理的地址和凭据不会进入沙盒，代理的拒绝只以一个不带细节的 `502` 告诉命令。路由要求代理而代理缺失或不可用时，命令在离线状态下运行，并会被告知。
- **工具箱与增量读取（TB-5、DU-116）。** `tgseek-pkg` 报告解包后发现的私有共享库目录。后续命令的 `LD_LIBRARY_PATH` 在主目录之后加入最多 64 个这样的目录。对增长中的文件重复调用 `sandbox_read_file` 并传 `since_last: true`，用 `cursor_reset: true` 从头重读。两者都不能与 `offset` 或 `tail` 合用。SQLite 按调用者和会话隔离游标，再按线程、任务或目标和文件区分。读取就推进游标，无需等待投递。文件末尾疑似尚未写完的敏感值会暂缓返回，游标留在它之前。
- **工作区快照（DU-50，`src/sandbox/snapshots.ts`）。** 只给所有者的 `sandbox_snapshot` 工具（`list`、`create`、`restore`、`delete`；`anyOf: system`，提供规则与长任务相同，即 `jobRefusal`：所有者的实时对话或所有者自己的后台任务，从不在目标唤醒、定时任务或由事件触发的工作里提供）在 `<DATA_DIR>/sandbox/snapshots/<name>` 下保存所有者工作区最多 10 份带名字的副本（`payload/`，加一个 `.meta.json`，记录大小、文件数和最多 200 个字符、经过脱敏的备注）。名字是 1–48 个小写字母、数字、点、下划线或连字符。快照不包含 `.jobs`、`.inbox` 和 `.cache`，拒绝链接和特殊文件，替换同名快照需要 `overwrite`。快照和工具箱一起计入工具箱上限（`sandboxToolboxMaxGiB`）：会超出上限的快照会被拒绝，工具箱报告的用量也包含快照。创建、覆盖和恢复都先暂存一份副本，再用重命名换入；中途重启会保留原来的快照或原来的文件，残留或无效的条目仍计入上限。快照操作进行时，所有者的命令和长任务会被拒绝，反之亦然。启动器的任何根目录都不包含 `snapshots/`，所以 Landlock 不允许任何 Shell 命令（包括所有者的）读取或修改它们。控制台接口（`v0.6.16`，会话、CSRF 和初始设置的限制与其他路由相同）：`GET /api/sandbox/snapshots`（快照列表、总大小、共享上限、10 个的数量上限，以及所有者工作区是否正忙）、`POST /api/sandbox/snapshots`（`name`、可选的 `note`、`overwrite`；返回 `201`）、`POST /api/sandbox/snapshots/<name>/restore` 和 `DELETE /api/sandbox/snapshots/<name>`。`SnapshotError` 会转换成带错误码的本地化消息（`SNAPSHOT_NOT_FOUND` 为 `404`；`SNAPSHOT_INVALID_NAME`、`SNAPSHOT_INVALID` 为 `400`；`SNAPSHOT_BUSY`、`SNAPSHOT_EXISTS`、`SNAPSHOT_LIMIT`、`SNAPSHOT_CAP`、`SNAPSHOT_CHANGED`、`SNAPSHOT_LINKS`、`SNAPSHOT_INCOMPLETE` 为 `409`）；没有沙盒运行器时这些路由返回 `503`。**快照**视图（**系统与安全 → 沙盒**，沙盒不是 `off` 时显示）用来创建快照，覆盖同名快照前会先确认（另一个客户端在此期间创建了同名快照时也会确认），恢复前会确认，删除需要长按按钮。
- **工具箱**（`<DATA_DIR>/sandbox/toolbox`，`SANDBOX_TOOLBOX_DIR`）：`bin`、`lib`、`usr/bin`、`usr/lib`、`etc/fonts`，位于 `PATH`、`LD_LIBRARY_PATH`、`FONTCONFIG_PATH` 和 `XDG_DATA_DIRS` 上；`uv`、`npm`、Playwright 和 Puppeteer 安装到这里。安装程序以非交互方式运行（`DEBIAN_FRONTEND`、`PIP_NO_INPUT`、`NPM_CONFIG_YES`、`CI`、`GIT_TERMINAL_PROMPT`）。只有所有者能写入（D8）。
  - **目录与环境**（TB-1，`src/sandbox/toolbox.ts`）：`bin/`、`usr/bin/`、`lib/`、`usr/lib/`、`usr/share/`、`etc/fonts/`、`uv/tools/`、`uv/python/`、`npm/`、`browsers/`、`deb/`，由 `ToolboxManager.ensure()` 在每条命令之前创建（权限 0755）。安装程序变量：`UV_TOOL_DIR`、`UV_TOOL_BIN_DIR`、`UV_PYTHON_INSTALL_DIR`、`UV_PYTHON_BIN_DIR`、`NPM_CONFIG_PREFIX`（指向工具箱，所以 `npm install -g` 会把链接放进 `bin/`）、`PYTHONUSERBASE`、`PLAYWRIGHT_BROWSERS_PATH`、`PUPPETEER_CACHE_DIR`。所有者的命令在这里可写（Landlock），成员的命令只能读和执行。
  - **`tgseek-pkg`**（TB-2，`src/sandbox/tgseek-pkg.ts`）：位于 `<toolbox>/bin/tgseek-pkg` 的辅助命令（一个用 `bun` 运行辅助程序源码的脚本；两者都在启动时写入，镜像里不增加任何程序）。子命令 `install`、`list`、`info`、`remove`、`autoremove`。它读取 `/etc/apt/sources.list*` 里的软件源配置（或 `TGSEEK_DEB_MIRROR`、`TGSEEK_DEB_SUITES`、`TGSEEK_DEB_COMPONENTS`），遵循 `HTTPS_PROXY`，签名校验失败即拒绝：用 `sqv` 或 `gpgv` 对照 Debian 档案钥匙环（`TGSEEK_DEB_KEYRING` 可替换）校验 `InRelease`（或 `Release` 加 `Release.gpg`）；`Packages` 索引和每个 `.deb` 都按已签名的 SHA-256 校验；缺少钥匙环、缺少校验程序、`Valid-Until` 已过期都是错误。它解析传递的 `Depends`（备选项、版本、`Provides`；镜像里 `dpkg` 已有的包不会再解开），在下载前以及解包过程中检查容量上限，用 `dpkg-deb`（或自带的 `ar` + tar 读取器）解到合并后的 `/usr` 布局里：不运行维护者脚本，不保留 setuid 和 setgid 位，不会穿过链接写到工具箱之外，不带文档（除非 `--with-docs`）。没有 root 时可能不能用的地方会当场说明（本应运行的脚本、`ldconfig`、`update-alternatives`、systemd 单元、`/etc` 下的配置、触发器、程序里的绝对路径）。软件包需要的每个依赖都会记在它名下，包括工具箱里已有的和同一条命令里先排队的，所以只要还有软件包需要，`autoremove` 就保留共享库；版本约束（`>=`、`>>`、`<=`、`<<`、`=`，先比较 epoch）会与工具箱里的软件包比较，版本过旧则替换；重装或升级会先把旧文件放到一边，新文件放置失败时再放回去。
  - **清单**（TB-3）：`<toolbox>/manifest.json` 为每个工具记录 `{ id, name, version, kind: deb | npm | uv | binary | browser | other, source, installCmd, paths, sizeBytes, installedAt, lastUsedAt }`，另有一份有上限的已移除工具历史（带安装命令）；`tgseek-pkg` 写入 Debian 条目（以及记录依赖状态的 `deb/installed.json`），`ToolboxManager.scan()` 补上 npm、uv、浏览器和零散的程序、大小和最近使用时间。运行时快照最多带 15 个工具（最近使用的在前，名称已脱敏，不含自动装上的依赖），并写明用量和上限。
  - **上限与控制台**（TB-4）：`sandboxToolboxMaxGiB`（0.5 到 500，默认 10），以 `TGSEEK_TOOLBOX_MAX_BYTES` 传给所有者的命令；会超过上限的安装被拒绝，并列出最大和最久没用的工具，系统绝不自动删除任何东西。`GET /api/sandbox/toolbox` 总是带着当前设置的上限，并在安装器改动了目录后重新扫描；所有者命令结束后，运行器会等这次扫描完成，再写超限提示。控制台接口：`GET /api/sandbox/toolbox`、`POST /api/sandbox/toolbox/scan`、`DELETE /api/sandbox/toolbox/<id>[?force=1]`（会话和 CSRF 与其他写操作相同；所有者命令正在运行或其他软件包依赖该工具时返回 `409`）。
  - **stdio MCP 服务器的 Python**（HY-4，DU-80 修改）：允许的命令只在服务进程的 `PATH` 上找，从不到工具箱里找，子进程也得不到工具箱的 `PATH` 和 `LD_LIBRARY_PATH`：工具箱可以被沙盒命令写入，而 MCP 子进程以服务用户身份运行、没有隔离。镜像里没有 `python3`，所以这样的服务器会启动失败并提示改用 `uvx`；`GET /api/mcp/transports` 把该命令列在 `stdioMissing` 里，控制台在保存服务器之前就会提醒。自 `v0.6.22`（DU-82）起，被启动器隔离的 stdio 服务器（§11）像成员的命令一样只读、可执行地使用工具箱，因此只有这样的服务器还能在工具箱里找到 `python3` 或 `uvx`；没有隔离的服务器仍按上面的规则。
- **技能脚本**（`src/sandbox/skill-scripts.ts`，SK-2，D11）：每条命令运行前，运行器把对可信会话启用的技能的脚本文件镜像到 `<DATA_DIR>/sandbox/skills/<作用域哈希>/<技能编号>/<路径>`（普通文件，权限 `0555`，目录 `0555`；集合变化时在旧副本旁重建，再用一次重命名换上），并把该目录作为 `--skills-dir` 和 `TGSEEK_SKILLS_DIR` 传入。启动器只授予读和执行，并拒绝与可写目录重叠的目录，因此所有者和成员都无法写入、chmod、重命名或删除脚本，监督进程也拒绝在那里修改权限。一个会话只看到自己的目录；没有启用的脚本时不设置该变量。脚本作为普通命令在调用者的限制内运行，不授予任何东西。
- **运营者变量**（`sandboxEnv`）：最多 50 个 `NAME=value`（值 ≤ 2048 个字符），加到每条命令的环境里；运行器管理的名称（`PATH`、`HOME`、`TMPDIR`、代理变量、`LD_*`、`TGSEEK_*`）会被拒绝，带有已登记密钥的值也会被拒绝。
- **可选的 `/workspace` 挂载**：开启 `sandboxMountEnabled` 并在 `compose.yaml` 里把目录挂载到 `/workspace` 后，所有者可以用 `@workspace/…` 访问；成员永远不能，与 `DATA_DIR` 重叠的挂载会被拒绝。
- **工具**：`sandbox_exec`、`sandbox_read_file`、`sandbox_write_file`、`sandbox_list_files`、`sandbox_edit_file`、`sandbox_send_file`。`sandbox_send_file`（≤ 10 MiB；来自所有者工作区时 ≤ 50 MiB）按文件内容选择 `photo`（PNG/JPEG/WebP）、`animation`（GIF）、`audio`、`video` 或 `document`（PDF、CSV、文本及其他文件），可选 `kind` 和 `caption`，会对文本文件和说明文字脱敏；通道无法原生显示该媒体时降级为文件发送。文件发到可信会话；只有所有者可以传 `channel` 把它改发到某个频道，解析方式与 `channel_publish` 相同（机器人必须是那里有发帖权限的管理员），文件名按所有者私聊之外的受众脱敏。自 `v0.6.20` 起，只读的文件工具（`sandbox_read_file`、`sandbox_list_files`、`sandbox_send_file`）可以在前台命令运行时并行使用，但仅限 Linux 上的所有者工作区：它们打开的每个文件或目录（`O_NOFOLLOW`）在打开后都经 `/proc/self/fd/<fd>` 核对，内核解析出的路径离开允许的根目录、已被删除或带有受保护的路径段（密钥文件、数据库、私有存储）时拒绝；读不到 `/proc/self/fd` 时一律拒绝。成员工作区和其他主机仍使用独占的工作区锁，`sandbox_write_file` / `sandbox_edit_file` 在命令运行时仍被拒绝。
- **长任务**（`SandboxJobManager`，`src/sandbox/jobs.ts`）：`sandbox_job_start`（`title`、`command`，可选 `cwd`、`timeoutSec` 10–3 600，默认 600）、`sandbox_job_tail`、`sandbox_job_list`、`sandbox_job_stop`。仅限所有者，并且只能来自所有者的实时对话或所有者自己的后台任务：目标唤醒、定时任务和由事件触发的工作既看不到也无法运行这四个工具中的任何一个（`jobRefusal`，构建工具列表时检查，执行时再检查一次）。查看输出、列表和停止在所有者自己的私聊里可作用于任何长任务，在别处只能作用于调用者自己在该会话里的长任务。长任务与 `sandbox_exec` 使用同一个启动器、工作区和限制（CPU 时间按时限放宽），与普通命令并行，同时最多两个；输出写入 `<所有者工作区>/.jobs/<id>.log`。结束时，发起它的会话会收到一条本地化通知，包含标题、结果、退出码、用时和最后几行输出。长任务不会跨重启存活，它的存储记录（连同步骤：启动以及如何结束）会被标记为被中断；关机时还在启动中的长任务也会被停止。**重新运行** 只会用原样的命令重复长任务，而原样命令只在脱敏不改变它时才会保存；否则通知里没有按钮。
- **记录**（`src/sandbox/records.ts`，表 `sandbox_runs`）：每次 `sandbox_exec`（类型 `command`）、长任务（`job`）和 `sandbox_send_file`（`artifact`）都会记录时间、调用者、会话、是实时对话还是自主运行（`live`、`goal`、`job`、`bg`）、命令（已脱敏，≤ 2 048 字符）、状态、退出码、用时以及输出开头和结尾各 4 KiB（存储前脱敏）。命令的记录还列出它在调用者自己的工作区里创建或修改的文件（`changes_json`，DU-51）：`SandboxRunner.exec` 在命令前后各列一次工作区（`src/sandbox/changes.ts` 的 `listWorkspace` / `workspaceChanges`：只取名称、大小和修改时间，从不读内容；只含普通文件，不跟随符号链接；跳过 `.jobs`、`node_modules`、`.git`、`.venv`、`__pycache__`、`.cache`、`.local`、`.pw`、`.tmp`、`.config`、`.npm`、`.bun`、`.cargo` 和 `.rustup`（`CHANGES_SKIPPED_DIRS`）），每个文件记为 `created` 或 `changed`，附相对路径和字节数。条目（文件和目录共用一个上限；自身大小超过 1 MiB 的目录不会被打开）超过 10 000 个的工作区不做比较，所有者工作区里有长任务在运行时也不做比较，记录会注明（`unknown`）；查看之后被替换的目录不会被列出；列表读过的目录合计超过 32 MiB 时也停止；成员配额检查把目录自身的大小计入 50 MiB，遇到过大的目录时不读取，直接按名字拒绝；文件名里的控制字符存为 `?`；`sandbox_history` 给模型看每条记录的前 8 个文件，路径截到 120 个字符；一条记录最多列 50 个文件，其余只计数（`more`）；被删除的文件不列；每个路径和输出一样先清除、脱敏，并在存储前截到 512 个字符。被调用者停止的命令也保留它的改动。长任务、发出的文件和 `v12` 之前的记录没有列表（`changes` 为空），工具箱和所有者的 `/workspace` 挂载不做比较，`sandbox_exec` 返回给模型的结果也不带这个列表。记录保留 30 天。`sandbox_history` 按同一条规则（D15）读取：所有者在自己的私聊里可读任何记录；在其他任何地方，每个调用者（所有者、管理员、拥有 `code` 的成员）都只能读自己在该会话里的记录，既读不到别人的，也读不到自己在其他会话里的；没有 ID 的调用者什么都读不到。输出超出预算的命令，记录的结尾仍是它真正的结尾：每个流的最后 8 KiB 单独保留，先脱敏再截到 4 KiB；长任务日志同样多读一段、先脱敏再截断。结果以不可信数据的框架返回，并按同一条规则以 `changedFiles` 带上这个列表。控制台通过 `GET /api/sandbox/runs` 和 `GET /api/sandbox/jobs` 读取，并用 `POST /api/sandbox/jobs/<id>/stop` 停止长任务（**系统与安全 → 沙盒 → 运行记录与作业**）。
- **文件查看**（`SandboxRunner.browse` / `peek` / `fetchFile`，`GET /api/sandbox/files[/preview|/download]?area=owner|all&path=`）：控制台对所有者工作区或整个沙盒目录的只读查看，需要管理员会话。它列出一个目录（最多 1 000 项），显示文本文件开头 256 KiB（已脱敏），并可下载文件（≤ 50 MiB；文本的脱敏方式与发到聊天时相同）。命令运行期间和沙盒关闭时都可用，不创建任何东西，没有写入或删除的路由，所有路径都经过 `resolveSandboxPath`：不会超出 `<DATA_DIR>/sandbox`，不会顺着链接出去，也读不到受保护的文件。
- **入站文件**：消息（或被回复消息）附带的文档由 `collectInboundDocuments`（`src/llm/media.ts`）处理：UTF-8 文本、代码、日志、CSV、JSON 和 Markdown（每轮 ≤ 128 KiB，已脱敏）会作为带“不可信数据”框架的摘录显示，每轮最多四个文件。可以使用沙盒的调用者还会得到一份保存在自己工作区 `.inbox/<净化后的文件名>` 的副本（≤ 4 MiB，PDF 等二进制文件也可），脚本可以直接处理；内容相同的文件会复用。

---

## 8. 出站路由（`src/web/proxy-router.ts`）

- `ProxyRouter` 持有 Web 代理（`socks5h://`、`socks5://` 经进程内带认证的 HTTP CONNECT 桥，或 `http(s)://`），运行时设置变化时无需重启即可替换；未变化且可用的代理保持不变，旧桥在替换后停止。
- **策略**（`proxyRouting`）：`webAndPlugins`（网页抓取、只读连接器、Playbook、插件市场与技能下载；默认 `inherit`）、`llm`（模型服务商；默认 `direct`，可按服务商覆盖）、`channelsDefault`（`proxy_mode = inherit` 的实例；默认 `inherit`，可按实例覆盖）、`sandbox`（沙盒命令的网络访问，经本机转发器；默认 `inherit`，见 §7.3）。`inherit` 在配置了代理时使用代理；`proxy` 要求必须有代理；`direct` 从不使用代理。
- 使用方按请求询问路由器。应走代理的请求在代理缺失或损坏时**直接失败**；代理损坏也会关闭直连网页访问。MCP HTTP 服务器在 `webAndPlugins` 范围内遵循自己的 `proxyMode`；被启动器隔离的 stdio MCP 服务器（§11，自 `v0.6.22` 起）像沙盒命令一样遵循它的 `proxyMode`：直连、经回环转发器（`proxy:<port>`，代理的地址和凭据留在服务里，包括 `socks5h://`），或在必需的代理缺失或损坏时离线；没有隔离的 stdio 服务器自身的网络流量不经 tgseek 路由。WebSocket 通道接入见 §6.4。
- `GET /api/proxy/status` 报告类型、端点（从不含凭据）、健康状态、代次和策略；后台自检会探测出站连通性。
- `POST /api/proxy/test`（需要管理员会话和 CSRF，请求体为空，带任何字段都会被拒绝）按已保存的路线测量，目标固定为 `https://www.cloudflare.com/cdn-cgi/trace`，每次探测 10 秒，同一时间只跑一次测试：经代理一次（没有代理为 `skipped`；代理无法使用为 `failed`、原因 `unavailable`，不经过也不绕过它发送任何请求），并且只有在已保存的策略让某类流量直连时，再直连一次。每次探测返回往返时间、Cloudflare 节点、WARP，以及是否从服务器自己的地址出去；错误文本经过脱敏，从不返回代理地址和密码。

---

## 9. 插件引擎（`src/plugins/`、`src/sdk/`）

### 9.1 插件包

已安装插件是 `<DATA_DIR>/plugins/<id>/<sha256>.mjs` 处的一个 ES 模块，旁边是它的 `manifest.json`（文件权限 `0600`，原子写入；包不超过 8 MiB，清单不超过 256 KiB）。文件名就是字节的 SHA-256，因此每个版本都有独立的模块身份。`esm-loader.ts` 用 `import(pathToFileURL(file).href)` 导入它——这是进程中唯一的运行时代码加载点。每次启动都会重新计算已存包的哈希；不符的标记为损坏，绝不导入。清单可以带 `names` 和 `descriptions`（`zh-CN`、`en`；DU-103）：插件视图、市场条目和通道驱动列表会传递它们，控制台显示当前语言的那一条；索引里格式不对的会被丢掉，但不会隐藏该条目。

### 9.2 宿主模块

`registerHostVirtualModules()` 用 `Bun.plugin()` 把 `@tgseek/sdk`、`cordis`、`zod` 注册为由宿主自身实例支撑的虚拟模块，使每个插件包共享核心的 `Context`、`z` 和 SDK 单例。`inspectBundle()` 在写入任何东西之前拒绝以下插件包：不是 UTF-8 JavaScript、使用动态 `import()` 或 `require`、导入了三个宿主模块和 `ALLOWED_BUILTINS` 中纯 Node 内置模块（`assert`、`async_hooks`、`buffer`、`crypto`、`events`、`path`、`querystring`、`stream`、`string_decoder`、`timers`、`url`、`util`、`zlib`）以外的任何东西。这是筛查而非沙箱：信任决定来自运维人员的批准。

### 9.3 清单与权限（`permissions.ts`）

- `schemaVersion: 2`、`id`、`kind`（`plugin`；`template` 和 `skill` 为保留值，返回 `422 UNSUPPORTED_KIND`）、`version`、`minCoreVersion`（核心较旧时返回 `409 CORE_TOO_OLD`）、`risk`（`safe` / `standard` / `elevated`）、`category`、`name`、`description`、`author`、`entry`、`permissions`，可选 `configSchema`。它与 `plugins/scripts/schema.ts` 保持一致。插件包的默认导出必须是 `id` 和 `version` 相同的 `definePlugin()`；代码声明了风险、分类和权限时也必须相同（`422 MANIFEST_MISMATCH`）。
- **六个权限域**：`channel`（平台 ID）、`tools`（工具名）、`storage`（`plugin`、`chat`、`chat-history`、`memory`）、`network`（主机、`*.host`、`*`）、`secrets`（保险箱凭据类型、`*`）、`automation`（`interval`、`webhook`、`notify`、`observe:message`、`event:member`、`event:reaction`、`llm`、`provider:search`、`provider:kb-import`、`skills`、`learning-signal`、`playbook:<id>`、`command:<name>`）。列表是规范化的（去重、排序、不超过 100 项）。有效风险取声明等级与权限隐含等级中较高者（`minimumRisk`：`secrets`、`channel` 或 `observe:message` → `elevated`；`network`、`chat-history`、`memory`、命令，以及除 `interval` 和 `playbook:<id>` 之外的每个自动化条目 → `standard`）。规则在 `src/sdk/contract/manifest.ts` 里，npm 包和宿主共用它；[reference/plugin-permissions.md](../reference/plugin-permissions.md) 列出每个条目及其等级、限制和错误码。
- **批准**：`diffPermissions(prev, next)` 报告新增的权限域、主机、凭据和工具以及风险升级；已被旧通配符覆盖的条目不算新增。首次安装、有效风险升高、任何新增条目、降级，以及同版本号不同字节的重装，都需要 `{ approved: true, permissionsHash }`，哈希是规范化风险与列表的 SHA-256。缺少批准时 `assertApproved` 返回 `APPROVAL_REQUIRED`，哈希不符时返回 `PERMISSIONS_CHANGED`；`approved: true` 却没有哈希返回 `400 APPROVAL_HASH_REQUIRED`。

### 9.4 `PluginEngine`（`engine.ts`）

`install`（总是禁用状态）、`enable`、`disable`、`configure`、`reload`、`uninstall`（可选清除 `plugin_kv`；插件仍拥有通道实例时拒绝），以及对已有 ID 的 `install` 即升级。同一插件的变更逐个执行。升级保留设置、数据和通道实例，替换运行中的模块，新版本启动失败时恢复旧版本，之后删除旧文件。状态：`installed_plugins`（`version`、`sha256`、`bundle_path`、`manifest_json`、`permissions_json`、`source_id`、`enabled`、`config_json`、`llm_daily_tokens`）。

**生命周期修正（DU-80，`v0.6.14`）。** 启动已启用的插件和控制台的修改走同一个按插件排队的队列，启动期间修改设置不会把还在等待首次挂载的插件关掉。已停止挂载的事件队列会被撤下，实例停止后才到的通道适配器会被丢弃。插件和通道实例保存的设置就是运维填写的内容：会按 schema 校验，但不会把默认值写回，因此以后改变的默认值也会作用到现有安装（API 返回保存的输入）。升级无法保存、又无法确认已恢复上一个版本时，新的插件文件会保留在磁盘上，调用返回 `409 PLUGIN_ROLLBACK_FAILED`，而不是报告回滚成功。

**开发模式**（`pluginDevMode`，默认关闭；开启期间控制台显示一条横幅）。`POST /api/dev/plugins/upload`（multipart 字段 `manifest` + `bundle`）不带管理员会话：它用 `Authorization: Bearer tgdev_…` 认证，这个令牌由控制台生成、只显示一次，并以 SHA-256 哈希保存（`GET /api/plugin-dev`、`POST|DELETE /api/plugin-dev/token`）。模式关闭时该路由返回 `403 DEV_MODE_OFF`，令牌不对时返回 `401 DEV_TOKEN_INVALID`。被接受的上传和其他安装一样经过 `PluginEngine.install`：同样的插件包检查和哈希都适用，并且只有在插件已安装、上传的 `permissionsHash` 等于已批准的哈希、版本没有倒退时，引擎才代为提供批准（`409 DEV_NOT_INSTALLED`、`409 APPROVAL_REQUIRED`、`409 DEV_DOWNGRADE`）。首次安装以及任何权限或风险等级的变化仍然要在控制台里审阅。

### 9.5 门面（`src/sdk/runtime.ts`）

`setup(api)` 只能拿到 `PluginApi`（`id`、`config`、`timeZone`、`log`、`tool`、`command`、`on`、`skill`、`provide`、`playbook`、`channel`、`webhook`、`every`、`onDispose`、`storage`、`http`、`secrets`、`conversations`、`notify`、`llm`、`history`、`memory`、`learning`、`goals`）；永远拿不到 Cordis `Context`、仓库、核心通道适配器或 LLM 注册表。声明在 `src/sdk/contract/`（[reference/plugin-api.md](../reference/plugin-api.md)）；门面向核心请求的一切都经过 `PluginHost` 内核服务（`src/plugins/host.ts`）。每次调用都对照已批准的权限检查（`PluginPermissionError`），每次注册都是 Cordis 副作用，在禁用、重载、升级或停机时撤销。

- **工具**：名称 `^[a-z][a-z0-9_]{2,47}$`，不得以核心工具族的前缀开头（SDK `2.6.0` 起的 `RESERVED_TOOL_PREFIXES`：`sys_`、`mod_`、`acl_`、`sandbox_`、`self_`、`memory_`、`kb_`、`skill_`、`job_`、`goal_`、`session_`、`chat_`、`context_`、`media_`；`isValidPluginToolName`；清单检查、`api.tool`、通道驱动的原生工具和模拟宿主都会拒绝），唯一，需要 `anyOf` 能力，默认作用域 `chat` / `dm`，超时 30 秒（最多 120 秒）；执行器的裁剪、复核、可信上下文和清洗照常生效。工具可以把图片和结果一起交给模型看（`ctx.images`，SDK 2.3.0）：每次调用最多 4 张，受这一轮 8 张的上限约束，每张最大 4 MiB，按内容只接受 JPEG、PNG、WebP 和 GIF；只在对话模型及其备用模型都能看图时提供，定时任务里不提供；只能在调用进行中附加；不保存，并和所有工具图片一样向模型标明是不可信的材料。
- **Playbook**（`^[a-z][a-z0-9-]{1,63}$`）、**循环**（`api.every()` 至少 60 秒，从不重叠）、**存储**（`plugin_kv`；`api.storage` 插件级，`ctx.storage` 绑定可信作用域；键不超过 200 字符，值不超过 64 KiB，每个插件 5 000 条）、**HTTP**（限于 `network` 主机的 `ReadOnlyHttpClient`；`auth: { secret }` 要求凭据使用方包含 `plugin:<id>` 且类型在 `secrets` 中，并且只把值写进请求头；`getText` 和 `getJson` 返回响应头，用凭据取回的响应体会去掉这个值，超过字节上限的响应抛出 `ConnectorTooLargeError`）。
- **两阶段撤销（DU-80，SDK `2.5.0`）。** 每个句柄都绑定在创建它的那次挂载（或通道实例）上。排空或停止时先关闭准入：`http`、`llm`、发送消息、读取会话、工具的 `ctx.storage` 和所有注册立即被拒绝，仍在进行的 HTTP 请求被中止，HTTP 抛出 `PluginHttpError`（属于 `PluginToolError`）。随后清理函数（`onDispose`、通道适配器的 `stop`）同时运行并一起等待结束；失败会记入日志。插件范围的 `api.storage`、通道实例的存储和 `log` 在所有清理函数结束前仍然可用，之后所有句柄永久关闭，所以跨过停用、重新加载、挂载失败或通道重启而保留下来的句柄不会再起作用。`@tgseek/sdk/testing` 也按同样的阶段运行。SDK `2.5.0` 还导出了 `BUTTONS_PER_ROW`（8）和 `STORAGE_KEY_CHARS`（200）。

### 9.6 插件市场（`marketplace.ts`）

- 来源是保存在 `kv_settings` 中的 HTTPS 索引地址（最多 20 个）。默认启用的官方来源是 `DejavuMoe/tgseek-plugins` `master` 分支上的 `marketplace.json`。索引（不超过 2 MiB、1 000 项，缓存 15 分钟）经只读客户端和 `webAndPlugins` 策略获取。
- 第二代条目包含清单字段以及 `manifestUrl` + `sha256` 和 `bundleUrl` + `bundleSha256`；旧条目列为 `legacy`，不可安装。清单和包在审阅前、安装时各按索引校验一次。
- **已退役条目**（`retired.ts`）。核心自带一份官方不再维护的条目清单，官方索引也可以用顶层的 `retired` 数组补充（`{ id, kind: "plugin" | "skill", reason: "discontinued" | "merged" | "builtin", replacedBy? }`，≤ 200 项）。已退役的条目不会列出，也不会作为升级提供，安装它会返回 `410 ITEM_RETIRED`。已安装的继续运行：`GET /api/plugins` 和 `GET /api/skills` 会用 `retired: { reason, replacedBy? }` 标记它，控制台建议卸载。只有来自官方来源的条目才会被标记（从 `official` 安装的插件；`sourceUrl` 为官方仓库 `skills/<id>/SKILL.md` 的技能），因此运维人员自己的同名条目（包括手动上传的构建）不受影响。
- **建议替换的条目。** 索引条目可以带 `deprecated: true` 和 `replacedBy`（应改装的 ID）。它仍然可以安装和运行；`GET /api/marketplace` 和 `GET /api/plugins` 报告 `deprecated: { replacedBy }`，控制台显示一个标记和指向替代项的链接。建议替换只是建议；退役才是停止维护。
- 也可以通过两个 HTTPS 地址安装（`POST /api/plugins/preview|install`），或手动上传（`POST /api/plugins/upload[?preview=1]`，multipart 字段 `manifest` + `bundle`，可选 `bundleSha256`、`approved`、`permissionsHash`）。
- REST：`GET /api/plugins`、`GET|DELETE /api/plugins/:id`、`GET|POST /api/plugins/:id/upgrade`、`POST /api/plugins/:id/enable|disable|reload`、`PUT /api/plugins/:id/config`、`GET /api/plugins/:id/runtime`（在哪里生效、注册了什么、事件计数、模型额度）、`PUT /api/plugins/:id/scopes`（`{ scopeKey, enabled: true | false | null }`；在机器人不认识的会话里打开时返回 `404 UNKNOWN_CHAT`）、`PUT /api/plugins/:id/llm-budget`（`{ tokens: number | null }`）；`GET /api/marketplace[?refresh=1]`、`POST /api/marketplace/sources`、`PATCH|DELETE /api/marketplace/sources/:id`、`POST /api/marketplace/preview|install`。错误格式为 `{ error, code }`，错误码稳定（`APPROVAL_REQUIRED`、`PERMISSIONS_CHANGED`、`BUNDLE_SHA256_MISMATCH`、`BUNDLE_FORBIDDEN_IMPORT`、`MANIFEST_MISMATCH`、`CORE_TOO_OLD`、`PLUGIN_START_FAILED`、`PLUGIN_HAS_CHANNELS` 等）。

### 9.7 插件在哪里运行（`scopes.ts`）

`PluginScopes.isEnabled(pluginId, scopeKey)` 是“插件能否在某个会话里起作用”的唯一答案。`plugin_scopes` 中的一行是这个会话的单独选择；没有这一行时按插件的默认方式处理：权限中含有 `observe:message`、`event:member`、`event:reaction`、`learning-signal`、`chat-history` 或 `memory` 时（`needsConversationOptIn`）默认**关闭**，否则默认**打开**。通道驱动插件始终打开：它就是平台本身。选择在控制台里做（`PUT /api/plugins/:id/scopes`，记录为由控制台做出），或者用工具 `plugin_scope`（`mod`；`list`、`enable`、`disable`、`default`，只作用于可信会话，记录调用者的 ID）。

凡是涉及会话的地方，门面都会检查它：工具和命令不提供也不运行，自带技能不列出，不投递事件，`api.notify` 返回 `false`，为某个会话发起的 `api.history`、`api.memory`、`api.learning.signal` 和模型调用抛出 `PluginScopeError` 或返回 `false`。检查在工作开始时做一次，执行时再做一次：在插件队列里等待的事件或模型调用会被丢弃，之前某次调用留下的会话存储句柄会抛出异常，按钮的 `ctx.edit` 返回 `false`。在门面之外，`PlaybookRunner` 会跳过这样的任务：它的 playbook 属于某个在任务所在会话里关闭的插件（不请求、不发消息、基线不变；`pluginEnabledIn`）；`SearchService` 也不会把来自这种会话的查询交给插件的搜索提供者。同步来源是运维人员自己的配置，不受这个开关约束。

### 9.8 事件、命令与按钮（`hooks.ts`、`src/agent/commands.ts`）

- **事件。** `InboundPipeline` 把以下内容交给 `PluginHooks`：存储之后的一条消息、加入（开启入群验证时在验证之后）或离开的成员、对已记录消息的一次表情回应，以及对插件按钮的一次点击。每个订阅了事件、并且在那个会话里打开的插件都会得到自己的一份副本（`structuredClone`），文本中已登记的密钥被遮盖，不含附件字节，放在它自己的队列里：一次只运行一个处理函数，每个 2 秒（`HOOK_TIMEOUT_MS`），最多 100 个等待中的事件（`HOOK_QUEUE_LIMIT`，最早的被丢弃）。无视中止信号的处理函数在超时后仍会继续运行：只要有 `HOOK_STUCK_LIMIT`（3）个这样的处理函数没有结束，插件之后的事件就会被丢弃；停止插件时最多等它的工作 `DRAIN_TIMEOUT_MS`（5 秒）。发送者的名字、文件名和表情回应字符串与文本一样会被遮盖。处理函数的上下文指向一个固定的、只读的会话：它的回复不能发往别处。处理函数不在对话轮次的路径上运行，不能阻塞、修改或删除任何东西；每个插件自启动以来的计数（已投递、失败、超时、丢弃）都会保留。
- **命令。** 消息以 `/name`（可带 `/name@bot`）开头、且会话提供同名命令时，`CommandRouter` 会回答它：核心自己的 `/help`、`/me`、`/learned`、`/forget`、`/new`、`/retry`、`/skill`、`/model`、`/think`、`/stop` 和 `/usage`，或在那里打开的插件的命令。`/skill <id> <请求>` 和 `/retry` 一样会引出一个回合：id 在代码里与可信会话启用的技能（`SkillManager.activeFor`）核对，请求作为调用者车道的普通回合运行，模型被告知先用 `skill_read` 读这个技能，而 `skill_read` 会再做自己的检查；技能仍只是提示文本，不授予任何权限。没有请求或技能没有在那里启用时，路由器回答已启用技能的列表，不调用模型。`/retry` 是唯一会引出一个回合的命令：`InboundPipeline.lastRequest` 从会话记录里读取调用者自己车道上最新一个回合的请求（`/new` 之前的不算，群里没有 id 的调用者没有，私聊里其他话题的不算；记录里标为“不只是文字”的请求——`meta.more`：图片、文件、语音、对别人消息的回复、超出记录长度的文字；也包括有这个标记之前留下的记录——不会运行，而是请对方重新发送，模型因此不会去猜记录里没有的内容），随后这个请求作为该车道的普通回合运行，同样经过队列、限速、预算和调用者当前持有的权限（`respond` 会重新检查）；模型会被告知这是重复的请求，回合按请求原文记录。通过 `/skill` 运行的请求会带着同一个技能重做（记录里请求的 `meta.skillId`），并重新对照本会话启用的技能检查；那个技能在这里已不再启用时，请求不带它运行，并告诉调用者。没有请求时由路由器回答没有。`/new`（`startFreshContext`，`src/agent/fresh-context.ts`）开始新的上下文而不删除任何内容：一条空的压缩事件覆盖调用者车道（`turnQueueKey`）至今的记录，之前的工具工作和车道备注不再回放；私聊里还会清空摘要并把水位线移到最新一条已存消息，之前的消息不再发送。带话题的私聊只向一个话题回放在该话题里记录的工具工作，切断也只覆盖发出 `/new` 的那个话题：切断记下自己的话题（`meta.threadId`），`latestCompaction` / `laneTurns` 只读该话题自己的事件；有这个标记之前写下的切断（没有 `meta.threadId`）仍覆盖整个私聊。群里只切断调用者自己的车道，不动群的历史和摘要，没有 id 的调用者在群里什么也不切；该车道里正在写的回答会先被停止，切断会等这个回合结束。仍在准备中的回合在请求模型前会重新读取车道（`refreshLane`），`laneTurns` 只返回切点之后的事件，跨过切点的回合不会回放之前的内容。`/stop` 结束调用者自己车道里正在写的回复（`InboundPipeline.stopTurn`，按 `turnQueueKey`：他的私聊，或他在群里某个话题中自己的那一轮；它不带参数，没有 id 的调用者在群里停不了任何回复）；生成被取消，已写出的部分保留为回复，与停止草稿相同。`/model`（`CommandRouter.model`）只在所有者自己的私聊里回答：单独使用时显示这个私聊当前使用的模型和一份带序号的列表，`/model <序号>` 或 `/model <提供方>/<模型>` 只能从这份列表中选择。列表由代码根据已配置的模型生成（`chat` 槽位的模型、它的 `fallbacks`，以及 `agent` 和 `fast` 槽位的模型，各出现一次，只含已启用的提供方），所以只能选运营者在“模型”页面里配置过的模型；`/model default`，或选择 `chat` 槽位自己的模型，会清除这个选择。它只写入该会话的 `modelOverride`（`sys_chat_model` 和控制台设置的同一个值），不调用模型也不做探测，因此预算和槽位的设置照常生效；与 `/usage` 一样，它不出现在平台的命令菜单里。`/think`（`CommandRouter.think`）只在所有者自己的私聊里回答：单独使用时显示这个私聊请求的思考强度（自己的选择，否则是 `chat` 槽位的 `reasoningEffort`，都没有则不指定，由模型自己决定），`/think off|low|medium|high` 设置它，`/think default` 清除它。它只写入该会话的 `ChatConfig.reasoningEffort`（保存在会话的 `agent_config_json` 里，所以数据库结构不变），不调用模型也不做探测；对话回合把它作为请求字段 `reasoningEffort`（`AgentLoopOptions.reasoningEffort`）传下去，它取代槽位的值，无论由哪个模型回答（包括备用模型），`LlmRegistry` 只把它发给能力里包含推理的模型。其他工作（摘要、学习、简报、目标、后台任务）仍用各自槽位的值，预算照常生效。它不出现在平台的命令菜单里。`/usage` 只在所有者自己的私聊里回答最近 24 小时的调用次数、Token 和费用（`usage_events`），并且不出现在平台的命令菜单里。`/pair` 更早处理，在入站关口之前。授权由代码完成：调用者的权限来自通道事件，插件命令声明 `anyOf`、`scopes` 和 `ownerDmOnly`，机器人不为其服务的调用者得不到回答。命令不调用模型，也不写入聊天历史；它的回复是一条提示。`/help` 列出调用者在那里可以用的命令，插件提供了读者的语言时就用那种语言。`/learned`（D19）只读，不会改动任何东西：它向调用者显示在这个会话里学到的关于他、为他而学的内容（怎样回答他的经验、这个会话里关于他的记录（这一切都先脱敏，再截断和转义）、可在那里显示的个人资料条目、他的工作记录条数）；所有者和在自己私聊里的任何人还能看到这个会话本身的经验（`chat` 与 `tool`），所有者在群里还能看到机器人自己在那里记下的、关于这个会话或关于所有者本人的内容（群里的回复所有人都能看到，所以绝不显示关于其他成员的记录），所有者在自己的私聊里还能看到全局经验。其他成员的经验、其他会话的内容以及在群里适用于所有地方的内容绝不出现；每一部分最多显示 8 条，每条最多 200 个字符，经过脱敏和转义，回复末尾指向 `/forget me`（撤销单独一条仍由所有者处理）。插件不能注册 `RESERVED_COMMANDS`（`pair`、`help`、`me`、`forget`、`start`、`stop`、`settings`，自 SDK 2.2.1 起还有 `learned`、`new`、`retry`、`skill`、`model`、`think`、`usage`）：清单检查会在安装和加载时拒绝，与核心命令同名的条目仍然不会取代核心自己的命令。提及之后的命令（`@Bot /stop`）从 `InboundMessage.textAfterMention` 读取，驱动根据平台自己对“消息最开头提及了机器人账号”的标记来设置它（SDK 2.2.1）：`commandTextOf`（`src/agent/inbound.ts`）只在 `mentionsSelf` 为真、消息不是转发、该字段以 `/` 开头且 `text` 以它结尾时才使用它，并且只从中取斜杠命令。核心从不自己从文本里解析提及。提供的命令列表变化时，核心调用每个实例可选的 `ChannelPort.setCommands`（Telegram 的命令菜单）。
- **按钮。** `PluginSendOptions.buttons` 变成绑定到插件和会话的操作令牌（`ActionTokenStore`）；一次点击只作为 `action` 事件投递给那个插件，处理函数有 10 秒，`ctx.edit` 改写按钮所在的消息。最多 8 行、每行 8 个按钮，数据最多 256 个字符。
- **发送。** `ctx.reply`、`ctx.replyMedia`、`api.notify.sendMarkdown` 和 `api.notify.sendMedia` 都经过 `ActionPort`（隐私清洗、分段、格式回退，最多 16 000 个字符）。在命令或按钮点击里回复不需要 `notify` 权限；其他发送都需要。

### 9.9 模型、历史、记忆、技能与信号（`host.ts`）

- **模型调用。** `PluginLlmGateway.generate` 不带工具地运行 `fast` 槽位（含它的替补模型）：最多 40 条消息、48 000 个字符，输入和回答中的密钥都被遮盖，用量以用途 `plugin:<id>` 记录。每个插件有每日 token 额度（输入加输出，按服务所在时区计）：`installed_plugins.llm_daily_tokens`，为 `NULL` 时是 200 000；`0` 表示不允许任何调用。超过额度的调用，或者输入（按四个字符一个 token 估算）超过剩余额度的调用，在发出任何请求之前就抛出 `PluginBudgetError`。同一个插件的调用一个接一个地执行；用量日志里没有记录的调用按这个估算计费，提供方返回的负数计数会被忽略。提供方的失败到达插件时是一个 `PluginLlmError`（属于 `PluginToolError`，SDK `2.6.0`），带有类型化的 `errorClass`（`rate-limit`、`timeout`、`server`、`auth`、`bad-request`、`budget`、`unavailable`、`other`）、`retryable`，提供方回了状态码时还有 `status`；它的消息只由这些内容组成，绝不含提供方的原文。插件自己的额度用完仍是 `PluginBudgetError`。LLM 注册表从不暴露。
- **历史。** `api.history.recent(scopeKey, n)` 返回插件已打开的某个会话最多 50 条已记录的消息，与观察者得到的只读视图相同。
- **记忆。** `api.memory.search` 在这个会话自己的记忆上运行混合召回。`api.memory.save` 经过 `AutoExtractService.writeFromPlugin`：共用的写入路径，带它的筛查，但不经过模型的决定：插件的事实要么作为新事实加入，要么因为重复而丢弃，从不改写或替换已有的记忆，达到上限时只在这个插件自己的事实里腾位置；来源类别 `untrusted`，来源 `plugin:<id>`，一条可以撤销的 `learning_events` 记录，并由 `factLearningMode` 决定直接保存还是等待批准。个人资料作用域、`global` 作用域，以及插件没有打开的任何会话都会被拒绝；插件永远不能写规则。
- **自带技能。** `api.skill` 在内存中注册一个技能（`SkillManager.registerPluginSkill`），在提示词目录里列为 `<pluginId>-<id>`，只在插件打开的地方能通过 `skill_read` 读取。插件停止时它就消失，不保存到 `skills`，并且只是提示词文本。
- **学习信号。** `api.learning.signal` 为那个会话的某一轮保存一条来源类别为 `untrusted` 的 `agent_traces` 记录。学习流程和反思只读取所有者、版主或成员说的话，所以信号只是给管理员的依据，永远不会变成经验、技能修改或记忆。路线图里的设想（降低经验的置信度、触发学习流程）没有实现：没有自动效果，比让插件能操纵的效果更安全。

### 9.10 提供者与同步来源（`src/web/search/`、`src/kb/sync.ts`）

- **搜索。** `api.provide("search", …)` 为每个插件注册一个后端。运维人员用 `search.backend = "plugin"` 和 `search.plugin = <pluginId>` 选择它；`SearchService` 清洗查询、应用每个会话的频率限制、给提供者 20 秒，并像对待其他后端一样把它的结果当作不可信数据。关闭了这个插件的会话不能通过它联网搜索。所选插件没有安装或没有运行时，状态提示会说明。
- **语音合成、语音转写与图片（DU-31，自 `v0.6.21` 起，SDK `2.6.0`，`src/llm/plugin-media.ts`）。** `api.ttsProvider`、`api.sttProvider` 和 `api.imageProvider`（也可用 `api.provide("tts" | "stt" | "image", …)`）为每个插件每种注册一个后端，各需自己的权限（`provider:tts`、`provider:stt`、`provider:image`，等级 `standard`），注册方式与搜索提供方相同：只读 HTTP、没有工具、遵守会话开关和插件的生命周期。运营者用运行时设置 `mediaPlugins`（`{ tts, stt, image }`，每项是插件 id 或 `null`）选择为 `tts`、`stt` 或 `image` 槽位服务的插件；`MultimodalClient` 随后把该槽位交给它，遮盖输入中已登记的密钥，检查返回内容的大小（≤ 16 MiB）、格式和 MIME 类型，把调用限制在 60 秒内，并以提供方 `plugin:<id>`、用途 `media` 记录用量。插件返回的内容不可信；关闭了这个插件的会话得不到它的回答。**媒体 WebSocket**（自 `v0.6.23` 起，SDK `2.7.0`）：媒体提供者的上下文还带有 `ws`（`PluginWebSocket`），这是功能插件除只读 HTTP 之外唯一的出站通道。`ws.connect` 只接受不带凭据、主机在 `permissions.network` 中的 `wss:` 地址，拒绝内部主机名和非公网 IP 字面量（在打开连接时检查，不固定 DNS 解析结果），丢弃逐跳、代理和 `sec-websocket-*` 请求头，并按实时的 `webAndPlugins` 路由走（经过代理；必需的代理缺失或损坏、或关闭直连访问时拒绝）。一个插件最多持有四个媒体连接；请求结束或被中止、插件停止时，宿主通过事先取得的 `WebSocket.prototype` 和 `EventTarget` 方法关闭它们，并且只认可可信的 `close` / `error` 事件，提供者在自己的连接上改写这些方法也占不住名额。功能插件的一般出站访问仍是只读 HTTP。
- **知识库导入器。** `api.provide("kb-importer", …)` 注册一个带 `sourceSchema` 的导入器。`KbSyncService` 保存**同步来源**（`kb_sources`，最多 50 个）：导入器、经过校验的设置、知识库（`global` 或某一个会话）、一个文件夹（`sources/<folder>/`），以及 15 分钟到 7 天的间隔（默认 6 小时）。一次运行（按计划，或 `POST /api/kb-sources/:id/run`）调用 `fetch`，限时 10 分钟，并带上上次运行交付内容的映射（路径 → 内容的 SHA-256），通过 `KbImporter` 最多导入 500 个文档（转换、密钥检查、分块、索引；未变的文档跳过），并且只有在导入器报告 `complete: true`、运行也没有被中途打断时，才删除已经不存在的文档。每次运行保存它的数字（`added`、`updated`、`unchanged`、`removed`、`skipped`、备注），失败时保存错误码。插件没有运行的来源保留它的文档，插件回来后继续。REST：`GET|POST /api/kb-sources`（列表带 `sources`、`importers` 和 `limits`）、`PATCH|DELETE /api/kb-sources/:id`（`?documents=1` 同时删除它交付的内容）、`POST /api/kb-sources/:id/run`。
- **核心自带的导入器：MCP 资源**（自 `v0.6.5` 起，`src/mcp/kb-importer.ts`）。`KbSyncService.registerCoreImporter` 以所有者编号 `core` 注册核心自己的导入器（这是保留的插件编号：`registerImporter` 会拒绝它，因此任何插件都无法占用）；控制台用 `pluginId: "core"` 创建这类来源。导入器 `core/mcp-resources` 的设置为 `{ server, uriPrefix?（≤ 512）, max（1–500，默认 100） }`。以下情况运行会失败并记下错误码：服务器不存在或已停用（`KB_MCP_SERVER`）、它的 `resources` 开关关闭（`KB_MCP_RESOURCES_OFF`）、没有连接（`KB_MCP_NOT_CONNECTED`）、没有声明支持资源（`KB_MCP_NO_RESOURCES`）、资源列表无法读取（`KB_MCP_LIST`）。它列出资源，只保留 URI 以 `uriPrefix` 开头、且 MIME 类型或名称属于转换器在代码中能处理的类型的资源（Markdown、文本及其他 `text/*`、HTML、CSV、JSON、DOCX；不含 PDF 和其他二进制类型），在本次运行的时限内逐个读取，把 URI 映射成安全的相对路径（取 `uriPrefix` 之后的部分，否则取主机和路径；每一段单独做百分号解码，去掉 `.`/`..`，最多六层，加上与类型相符的扩展名；带查询串、路径为空或重名时附加 URI 的短哈希），内容哈希与上次运行相同的资源报告为未变。文档归属于 `mcp:<serverId>`（`createdBy`；`sourceRef` 为 `mcp:<serverId> <uri>`），和其他导入一样经过 `KbImporter`（带有已保存密钥的资源会被拒绝），检索到的段落一律是不可信资料。一次运行最多在内存中保留 64 MiB 的新文档；只有资源列表读到末尾、匹配的资源不超过 `max` 且没有任何资源读取失败时，这次运行才算 `complete`。

---

## 10. 智能体：模型、人设、技能、记忆

### 10.1 模型网关（`src/llm/`）

- **槽位**：`chat`（对话与工具）、`guard`（验证题目）、`digest`（摘要）、`planner`（结构化推理与 Playbook 研判）、`fast`（低成本的后台工作：记忆提取与写入判断、工作记录摘要）和 `agent`（后台任务与目标），各自绑定服务商、模型、温度、最大 token 和超时，经两步探测（推理 + 工具调用）后切换。槽位的 `reasoningEffort` 是它的调用的默认值；会话可以带自己的值（`ChatConfig.reasoningEffort`，由 `/think` 设置），对话回合把它作为请求字段 `reasoningEffort` 发出，取代槽位的值。只有 `chat` 是必需的：对空槽位、或其服务商已关闭的槽位的请求，由第一个可用的替补按该槽位自己的设置处理（`SLOT_FALLBACKS`：`fast` → `digest` → `guard` → `chat`；`agent` → `planner` → `chat`；`digest` 和 `planner` → `chat`）。除 `chat` 外每个槽位都可以清除（`DELETE /api/llm/slots/<slot>`）；`GET /api/providers` 返回 `serving`，即每个文本槽位当前实际由哪个槽位应答。
- **决策槽位**（自 `v0.6.24` 起可选）。通过 `PUT /api/llm/slots/decision` 设置服务商、模型和超时。界面不提供采样或备用模型设置。运行时优先使用单个模型的协议和基础地址。对 `openai` 和 `openai-responses`，`DecisionClient` 向 OpenAI Decisions API（基础地址为 `/v1` 时请求 `POST /v1/decisions`）发送 `model`、`input` 和具名的 `questions`（`predicate`、`choice` 或 `score`），校验 `answers` 并分别计量新输入和缓存输入。首帖广告审查、资料检查、群自助承诺检查和记忆写入判断可使用该槽位。留空时沿用原有检查。收到 HTTP 404、405 或 501 时退回结构化输出，30 分钟内跳过该服务商的原生决策接口。判定结果格式错误时不再请求第二次判断。对允许调整采样的文本模型，单次调用可用 `temperature` 零值覆盖槽位默认值。
- **服务商子端点**。`POST /api/providers/<id>/probe-endpoints` 用 GET 检查 `models` 和 `files`，用空 POST 检查 `responses`、`decisions` 和 `interactions`。探测不指定模型、不发提示词、不上传文件。HTTP 404、405、501 表示端点不可用。认证和网络错误保留已保存的标记。更换服务商地址或协议时，先清空旧标记，再应用本次明确提供的值。模型的 `audioIn`、`videoIn` 布尔值优先于默认判断，清空即恢复自动识别。
- **媒体输入与编辑**。兼容的 Gemini 和 OpenAI Responses 模型支持原生音视频。OpenAI 的 `auto` 模式优先使用 Files 和服务端 `video_read`。适配器在 `finally` 中尝试删除每个已获得文件 ID 的上传文件，取消时也会执行。拿不到文件 ID 时可使用沙箱 FFmpeg 短预览。Gemini 可以凭 ID 延续 Interactions 会话，也能通过 `generateContent` 重放带签名的图片。模型或服务商的 `interactions` 为 false 时直接跳过 Interactions。原图不可用时，调用者可能需要重新附图。
- **音乐和视频（`v0.6.26`）**。Gemini 的 `music` 和 `video` 槽位默认超时分别为 300 秒和 240 秒，均不支持实测。`media_generate_music` 使用 Interactions 或带签名重放的 `generateContent`，`media_generate_video` 必须使用 Interactions。两者都要求槽位已配置且通道支持发送对应媒体。默认仅所有者可用。群里持有 `chat` 权限的成员还需开启对应的 `allowMemberMusic` 或 `allowMemberVideo` 开关。
- **媒体任务**。`MediaJobManager` 限制全局并发。每人在每个会话内可同时运行一个图片任务，在同一实例的所有会话中合计只能运行一个音乐或视频任务。每日限额按实例、用户、媒体类型和本地日期跨会话计算，零表示不限。创建者可以取消运行中的任务。重启会中断未完成任务，不会再次提交。
- **模型发现**。`GET /api/providers/<id>/models` 返回已保存模型、上游列表和缺失项 `removedSaved`。根据 Gemini 和 Anthropic 游标最多读取 5 页、2,000 个不同模型。达到任一上限时，删除前应向服务商核实缺失项。选择器按系列折叠日期快照，支持按十种类型筛选（`chat`、`decision`、`embedding`、`stt`、`tts`、`image`、`music`、`video`、`realtime`、`moderation`）。可在模型抽屉中手动覆盖类型和视觉、工具调用等能力。模型类型本身不会创建槽位。
- **批量操作**。在 `/api/providers/<id>/models` 下，`POST …/batch` 接收 `models`，`DELETE …/batch` 接收 `modelIds`，每次最多 200 项。删除时通过 `skippedInUse` 返回槽位引用的主模型和备用模型。`POST …/probe-batch` 每次接收最多 30 个不同的 `modelIds`，并发数为 3。默认只实测对话、嵌入和决策模型。决策探测发送一道判断题，不启用替补。设置 `includeExpensive: true` 后允许执行可能收费的图片、转写和语音合成测试。音乐和视频始终只查列表。实时和审核类型返回 `unsupported`。列表中存在模型无法证明它能正常工作。
- **结构化输出**（`structured.ts`）：`generateStructured` 要求返回 JSON 对象，用 zod 校验；答案无法解析时，带着校验错误再请求一次。记忆提取、写入判断、整理、工作记录摘要和复盘都使用它。
- **协议**：`openai`（Chat Completions，推理模型 token 预算）、`openai-responses`（推理回放、缓存 token）、`anthropic`（工具循环中保留 thinking 块）、`gemini`。**预设**：`opencode-go`、`openai`、`openai-responses`、`anthropic`、`gemini`、`openrouter`、`deepseek`、`xai`、`groq`、`ollama`。`provider_models` 保存按模型的协议、地址和视觉能力覆盖、模型的上下文窗口和输出上限，以及学到的 token 比例（§6.8）。
- **免费备用链**：启动时和每天扫描支持工具调用的免费模型，探测后保留最多三个备用；会用请求做训练的模型默认被排除，除非运维人员允许（`allowTraining`，默认关闭）；网络错误、超时和服务端错误会切换到备用。每个失败的模型（包括备用）各自冷却（`cooldownFor`）：供应商说了等多久就等多久（`Retry-After`，或错误文本里“resets in 2h 18m”这样的时间，再加 30 秒，最长 24 小时）；没说时，401/402/403/429 冷却 10 分钟，供应商账户不允许使用“会用请求数据训练”的模型时冷却 6 小时，其他情况 1 分钟；只是拒绝了某一次请求（400、413、422，或模型读不了的文档）不会让任何模型冷却。请求、“回答的模型能读什么”的判断和机器人的自述共用同一个顺序（`attemptOrder`）：能回答的模型按配置顺序先问；冷却不超过 10 分钟的作为最后手段，供应商给出了更晚时间的模型在此之前不再询问，除非已无其他模型可用。账户不允许使用的备用模型会在下一次自动发现时被移除，不再保留。手动模式下，运维人员可以设定一条最多 5 个模型的有序链路（控制台，或 `sys_fallback_manage` 的 `models`）；链路里新加入的模型先经过探测，探测失败则已保存的链路不变，请求按顺序依次尝试。
- **模型与搜索（DU-33、DU-35、DU-36）。** 冷却记录的 `reason` 解释模型被跳过的原因。模型页显示七天内缓存输入令牌占比。支持并报告缓存的启用模型在 `chat` 和 `agent` 槽位七天内至少调用 10 次、输入至少 100,000 个令牌且缓存占比低于 5% 时，可触发 `low_prompt_cache`。`nativeSearchProviders` 按供应商 ID 设置 `auto`、`on` 或 `off`。全局搜索模式为 `auto` 时，若改用原生搜索，`fallbackReason` 区分后端未配置和不可用。
- **刷新模型目录（DU-34）。** **模型 → 刷新目录**（`POST /api/models/catalog/refresh`）以所有者请求的身份通过 `WebFetcher.fetchJsonText` 下载 `https://models.dev/api.json`：和每次网页抓取一样做公网地址检查并固定地址，走 `webAndPlugins` 出口策略，上限 16 MiB。只读取一方供应商的列表（最多 2,000 行）；结果保存在 `kv_settings`（`model_catalog_overlay`，最多 256 KiB），启动时载入。优先级：运维为某个模型保存的设置，其次是最近一次刷新，最后是内置目录。同时发起的刷新共用一个请求；失败时返回 `503 CATALOG_REFRESH_FAILED`，日志只记录简短、脱敏的原因，损坏的覆盖数据不会阻止启动。`GET /api/models/catalog` 报告内置和刷新的日期与条数；**还原内置**（`DELETE`）删除覆盖数据，刷新进行中还原时以还原为准。
- **向量批量（DU-37）。** `MultimodalClient.embedBatch` 每个请求最多发送 16 段文字、24,000 个字符（OpenAI 兼容接口用 `input` 数组，Gemini 用 `batchEmbedContents`）；知识库以及记忆、工作记录和经验的索引器按记账的 `BudgetSubject` 给待处理文字分组，所以一个请求不会混合不同的记账对象。预算按请求检查，所以一个请求最多能让每日预算超出一批（16 段、24k 个字符）。被 400、404 或 422 拒绝的批量会改为一段一段重试，成功后记住这个模型只接受单段（`batchUnsupported`，只在内存里，最多 500 个模型）；413 或读不懂的响应会一段一段重试，但不记下来。逐段重试时，单独被拒绝的那一段会跳过；全部失败时模型进入休息。临时故障（连接中断、超时、5xx、408）在 400 毫秒后重试一次；401、403 和 429 让模型休息，不会逐段重发。
- **Anthropic 自适应思考。** 向 Claude 模型请求 `off` 以外的推理强度（`thinking: { type: "adaptive" }`）时，请求里不带 `temperature`，供应商不接受两者同时出现。
- **视觉**：聊天和网页图片（按魔数识别 JPEG、PNG、WebP，每张不超过 4 MB，每轮不超过 8 张）只在内存中保存，并跨四种协议传给支持视觉的模型。
- **可选的多模态槽位**（`multimodal.ts`，`MultimodalClient`）：`stt`、`tts`、`image`、`embedding` 复用同一批服务商（凭据、额外请求头和按服务商设置的代理模式），分配、探测（`POST /api/llm/slots/<slot>/test`）和清除的方式与文本槽位相同；未分配的槽位不改变任何行为。OpenAI 兼容服务商使用 `/audio/transcriptions`、`/audio/speech`、`/images/generations` 和 `/embeddings`；Gemini 使用 Interactions 或 `generateContent` 生成图片，用 `generateContent` 转写音频、Imagen `predict` 和 `embedContent`。使用方：入站语音转写（`stt`：音频 ≤ 10 MiB，每轮 ≤ 4 个文件，30 秒超时，以脱敏后的 `[voice transcript]` 注释交给模型，不落库）、`media_generate_image` 和 `media_generate_speech`（`image`、`tts`；只有槽位已配置、且通道的 `sendMedia` 支持该类型时才可见；生成文件 ≤ 16 MiB，通过 `ActionPort.sendMedia` 发送），以及记忆 v4 的索引与召回（`embedding`，见 10.4）。 **这些调用怎样计入每日预算**（DU-85、DU-87）：语音接口不返回用量，所以按朗读的文字估算输入 Token，记在对话和这段语音所服务的人名下（只有模型同时设置了输入和输出价格时才记费用；估算的是文字，不是音频）。设置了每百万字符价格（`price_per_mchars`）的语音模型，按朗读的字数乘以该价格计费，不再用 Token 价格（DU-91）。**模型类型**（DU-98）：模型的类型以运营者设置的为准（`provider_models.kind`），否则看名称（`mediaKindOf`），再否则为 `chat`；`modelCapabilities` 连同 `kindKnown` 一起返回，只是推定（未收录且名称看不出来）时为 false。每个槽位只接受一种类型（`slotKind`：四个可选槽位各是自己的类型，所有文本槽位为 `chat`），Gemini 协议的 `stt` 槽位还接受对话模型，因为它通过 `generateContent` 转写（`kindServes`）。`PUT /api/llm/slots/<slot>`（模型及其备用模型）、手动备用链路和固定的备用模型（`chat`）、会话的模型（`PUT /api/chats/<scopeKey>/conversation`）、`sys_slot_assign`、`sys_chat_model` 和 `sys_fallback_manage set` 在任何探测之前拒绝类型已知且不能用在该处的模型（`kindMismatch`；`400 MODEL_KIND`，用文字写出两种类型，或工具错误）；类型未知的模型照常接受，槽位、备用链路或会话已经在用的模型不再重新判断，所以引入类型之前的配置仍然可以修改其他设置。自动发现备用模型时，会跳过名称表明不是对话模型的免费模型（`rankCandidates`）。类型不授予任何东西，也不改变路由：它只决定模型可以分配到哪里。知识库的模型开销同样记入。`kb_import` 转换 PDF 时带上调用者，以及所有者实时对话的豁免；预算用完时报告为 `PDF_BUDGET`，而不是转换失败。文档的后台向量化计入所在对话，也计入刚刚通过 `kb_write` 或 `kb_import` 写入它的成员：工具从可信上下文传入调用者（`charge`），`KbIndex` 按文档在内存里保留调用者标识，最长六小时，且只对当时的向量模型有效；`budgetOwnersExempt` 开启时，所有者的实时对话不保留。之后任何别人的写入都会结束它，所以更换模型、重启、同步或在控制台编辑引起的重新向量化不会记到成员头上。遇到预算用完的对话或成员，会在五分钟内从向量化查询里排除（成员：仍记在他名下的文档），之后再问；全局预算用完则整轮停止。
- **文档**：用户消息可以带 PDF 文档片段（`LlmDocumentPart`），按协议分别以 `file`（Chat Completions）、`input_file`（Responses）、`document` 块（Anthropic）或 `inlineData`（Gemini）发送。`modelSupportsDocuments` 按模型系列判断；知识库导入是唯一的调用方（§10.4）。
- 每次调用记录用量事件（token、缓存、延迟、调用的 `purpose`——如 `chat`、`extract`、`compaction`、`consolidation`、`learning`、`digest` 或 `kb-import`——以及所属会话），供概览页和 `sys_status` 使用；概览页按槽位、用途和模型分组。每个模型请求和 agent loop 的类型都要求带 `purpose`（DU-99），所以 `other` 只留给没有类型检查的调用方和 `v7` 之前的行，后台显示为“未记录用途”。失败的调用还会记下 `error_class`；概览的 `usageFailures24h` / `usageFailures7d`（`UsageRepo.failures`）按模型和用途列出失败，带各类别的次数以及最近一次的类别和时间。`usageTrend` 为服务时区（即预算所用的日子）最近 30 天每天一个点，由 15 分钟的分段（`UsageRepo.trendSteps`）汇总而来，并附带 `timeZone`；`usageByChat` 用 `scopeKind` 标出 `global` 和个人资料键。`/api/learning/overview` 的本周经验数字（`lessons.added` / `lessons.retired`）就是其 `weeks` 最后一项的数字，按台账统计（撤销的变更哪里都不算）；只有 `lessons.live` 读自 `lessons`。
- **流式**（每个协议适配器的 `ProtocolAdapter.stream()`；事件由 `src/llm/adapters/sse.ts` 手写解析，不引入依赖）。`LlmClient.generate()` 接受可选的 `onDelta` 回调（`LlmDelta`：`text`、`reasoning`、`tool_call` 开始、`reset`）；JSON 模式、探测以及不带 `onDelta` 的调用仍走阻塞路径。在任何增量到达之前就拒绝流式请求的模型或网关（HTTP 400、404、405、415、422 或 501）会被改为整段请求，这个拒绝按 `provider/model` 记在 `kv_settings`（`llm_stream_refusals`）里，保留 7 天。槽位超时是流式回答里两段内容之间允许的最长沉默；一轮对话仍只有一个整体时限。备用链：第一段文字出现之前照常切换；之后不会悄悄换模型，预览会被重置（`reset` 增量），换成重试的结果或一条出错提示。单个超过 8 MiB 的流事件会被拒绝，即使它是一次性整块到达；在“提示过长”被拒后重试时，会先清掉预览。投递到聊天的方式见 §6.6。

### 10.2 人设（`src/llm/persona.ts`）

`kv_settings.agent_persona` 中的三层：`identity`、`rules` 和 `ownerPrefs`（每层不超过 8 000 字符；缺失的层使用默认值）。会话可以在 `chat_configs.persona_override_json` 中覆盖任意子集。默认是直接、诚实、简洁、用用户语言回答的助理：没有角色、没有随机语气、没有默认唤醒词。`sys_persona_update` 接收 `{ layer, text }`、`{ append }` 或 `{ reset: true }`。REST：`GET|PUT /api/agent/persona`、`POST /api/agent/persona/reset`、`GET /api/agent/persona/scopes`、`GET|PUT|DELETE /api/agent/persona/scopes/:scopeKey`。

### 10.3 技能（`src/skills/manager.ts`）

技能是带 frontmatter 的 `SKILL.md` 文件（必填 `name`、`description`；可选 `triggers`、`scopes`；不超过 64 KiB，最多 200 个）。`skills` 表中的行会原子镜像到 `<DATA_DIR>/skills/<id>/SKILL.md`；放进该目录的文件在启动时被收录并处于禁用状态。作用域可以是 `global`、作用域类型或完整作用域键。HTTPS 导入使用只读客户端，导入后为禁用状态。提示词中带有当前会话已启用技能的精简目录（不超过 1 500 字符）；模型用只读工具 `skill_read` 读取正文（需要 `chat` 能力，不超过 12 000 字符，只能读取对可信作用域启用的技能）。技能是说明，从来不是权限。REST（`POST` 和 `PUT` 接受 `files`）：`GET|POST /api/skills`、`POST /api/skills/import-url`、`GET|PUT|PATCH|DELETE /api/skills/:id`、`POST /api/skills/:id/enable|disable`。

**技能进化（结构 `v3`）。** 每次保存内容或范围都会在 `skill_revisions` 留存快照（每个技能最多 50 个；`GET /api/skills/:id/revisions`、`POST /api/skills/:id/rollback`）。仅所有者可用的 `skill_create` / `skill_update` 工具（`system`，只对所有者可见）和复盘引擎都通过 `SkillManager.proposeOrApply` 提交改动：先校验 frontmatter、编号、大小和范围，再按运行时设置 `learningMode` 处理——`auto` 立即应用（启用并记录版本；工具会发送撤销按钮），`confirm` 写入一条 `skill_drafts` 草稿交给所有者（**批准 / 拒绝**按钮，`GET /api/skill-drafts`、`POST /api/skill-drafts/:id/approve|reject`），`off` 拒绝智能体自己提出的改动（所有者明确调用的 `skill_create` / `skill_update` 仍按 `confirm` 处理）。每一次这样的改动都是一条台账条目（§10.5）。

**使用与选取（自 `v0.6.2` 起）。** 对话轮次中的每次 `skill_read` 都会连同这一轮的结果计入该技能（`use_count`、`last_used_at`，以及最近一段使用与失败的窗口；失败的一轮，或之后被纠正或被点踩的一轮，算作失败）。技能目录超出提示词预算时，按与消息的相关性和过往表现选取条目，而不是按顺序。`skill_read` 会在技能正文下方返回该技能自己的经验（§10.5）。

**脚本文件（结构 `v11`，SK-1，D11）。** 一个技能最多可带 10 个文本文件（每个 64 KiB，合计 256 KiB），存于 `files_json`，镜像到 `<DATA_DIR>/skills/<id>/scripts/<路径>`（先暂存再换上，换的时候旧目录留在同级备份里；换上失败或数据库行写不进去时，恢复原来的 `SKILL.md` 和脚本，新目录完全就位后才删除备份）。路径是相对的 POSIX 路径，最多三段、128 个字符，每段为 `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`：不能有 `..`、`.`、隐藏名称、绝对路径、符号链接、忽略大小写后重复的路径，也不能把文件放在需要目录的位置。文件必须是不含 NUL 的 UTF-8 文本。带有已登记密钥、或脱敏会改变内容的文件被拒绝，绝不掩码后保存（`SKILL_FILE_SECRET`）。版本和草稿都对文件留快照；回滚同时恢复 `SKILL.md` 和文件；批准草稿同时安装两者。只有所有者能写：`skill_create` 接受 `files`，`skill_update` 把 `files` 当作改动（文本新增或替换某路径，`null` 删除它，未提及的路径不变）。`skill_read` 列出文件及其大小，对能用沙盒的调用者还给出 `$TGSEEK_SKILLS_DIR` 下固定的只读路径。插件自带的技能不带文件。

### 10.4 记忆（`src/memory/`、`src/kb/`、`src/tools/memory.ts`、`src/tools/sessions.ts`、`src/tools/kb.ts`）

| 层级 | 存储 | 行为 |
| --- | --- | --- |
| 工作上下文 | `messages`、`session_events`（30 天） | 每个会话和话题最近的对话轮次，带时间戳和间隔分隔线，以及该队列自己的会话记录（§6.7）。 |
| 压缩摘要 | `chat_summaries` | 积压超出上下文预算时并入较早的对话（§6.8），用 `digest` 槽位，没有则用 `chat`；可在后台清除。 |
| 所有者规则 | `memories`，作用域 `global` | 最多 10 条置顶规则，出现在每个提示词里；只有所有者能写。所有者在自己私聊里说出的规则先以未置顶状态到达，带**置顶** / **丢弃**按钮，置顶后才生效。所有者自己的保存（实时对话里的 `memory_save`，目标、定时任务和后台任务都不算）或按下**置顶**会超出上限时，`GlobalRuleWriter`（`rule-merge.ts`，DU-96）合并而不是拒绝：新规则并入与它最相近的一条已有规则（按词语重合度，不用索引）；如果它和哪条都不像，就把最相近的两条已有规则合成一条，新规则单独保留。会过期或针对某个人的规则从不参与合并。较早的规则放在前面，冲突时以较新的为准；合并后的文字由 `fast` 槽位写出，前提是不超过 300 个字符、脱敏后不变、并保留了每条规则的大部分词语，否则直接把两条原文拼在一起。同一时间只进行一次合并，模型回答后写入前会再检查一次原规则没有变化、上限没有超出。原规则被退役（`merged`），合并记为一条 `learning_events`（`fact` / `merge`）；撤销时退役合并后的规则、重新置顶原规则，并取消因合并腾出位置才置顶的那条规则的置顶；如果某条原规则已不在保留期内或会超出上限，撤销被拒绝且不做任何改动。与全局人设某一层里某句话几乎相同、且否定词一致的规则不会保存（`personaRepeat`），控制台也会标出已有的此类全局规则（`GET /api/memories?scope=global` 中的 `repeatsPersona`）。任何自动整理都不会合并置顶规则。 |
| 个人资料 | `memories`，作用域 `<instanceId>:user:<userId>` | 一个人说过的关于自己的内容（≤ 30 条）。`everywhere` 条目（怎么称呼、怎么回答他）跟着他进入同一通道实例的群；`private` 条目只在他自己的私聊里使用。只有这个人自己的对话轮次会收到（≤ 1 500 字符）。 |
| 会话记忆 | `memories` + FTS5 + `memory_embeddings` | 一个会话的事实、偏好、规则和事件，与其他会话相互隔离（≤ 2 000 条、≤ 5 条置顶，事件默认 30 天后过期）。每条消息都会召回。 |
| 精选笔记 | `<DATA_DIR>/memory/` | 每个会话一份 `MEMORY.md`（长期笔记，进入提示词的部分 ≤ 2 000 字符）、`global/LESSONS.md`（全局经验的可读、可编辑镜像，§10.5；不再作为文件注入）和 `global/USER.md`（所有者的笔记，只在所有者自己的对话轮次中使用）。 |
| 工作记录 | `episodes` + `episodes_fts` | 一个队列里每段完成的工作记一条：被要求做什么、做了什么、结果和怎样结束。用 `session_search` 查找。 |
| 知识库 | `<DATA_DIR>/memory/` + `kb_*` | 每个会话和 `global` 下的 Markdown 文档，按段落建索引，按词和语义搜索，回答中带引用。 |
| 任务状态 | `task_states` / `task_runs` | 每个任务的基线和审计记录，与聊天记忆隔离。 |

**来源与生命周期。** 每条记忆都带有 `source`（`tool`、`auto`、`reflection`、`admin`、`import`）、`confidence`（人或运维人员保存的为 1，提取出来的为 0.7）、`use_count` / `last_used_at`（召回把它放进提示词时计数）和 `visibility`（`scope`，或个人资料中的 `private` / `everywhere`）。记忆从不被悄悄覆盖或丢弃：它会被**退役**（`superseded_at`，`superseded_reason` 为 `superseded`、`merged`、`evicted`、`unused` 或 `forgotten`，由另一条记忆取代时还有 `superseded_by`），退出召回并失去向量，30 天内可以恢复（`GET /api/memories/retired?scope=`、`POST /api/memories/restore`；已有相同的有效记忆或个人资料已满时拒绝恢复），之后被清除。置顶的记忆只在明确要求时才会退役。

**写入路径**（`auto-extract.ts`）。工具（`memory_save`、`memory_update`、`memory_delete`，以及写个人自己资料的 `memory_profile`）在 RBAC 下写入调用者要求的内容。机器人自己学到的内容——对话后提取和压缩前转存（§10.5）——走同一条共享路径，由代码而不是模型决定事实可以去哪里：`rule` 只来自有权设置它的人（所有者、版主，或本人在自己的私聊里），写入 `global` 只来自所有者自己的私聊；个人资料只收调用者说过的关于自己的内容，在自己的私聊里什么都收，在群里只收怎么称呼、怎么回答他；其余都进入该会话。带有密钥或与有效记忆相同的候选会被丢弃。存在相似记忆时（召回找出的最近五条），`fast` 槽位对每个候选回答 `ADD`、`UPDATE`（已有记忆吸收新细节）、`SUPERSEDE`（新事实取代它，旧的退役）或 `NOOP`；随后代码再套用自己的限制：目标必须是展示过的记忆之一，未置顶，除非候选本身是规则否则不能是规则，关于同一个人，并且在同一个个人资料受众之内。没有模型或没有有效回答时直接添加，由夜间整理合并。达到上限时，退役置信度和使用次数最低（其次最旧）的未置顶记忆（`evicted`）。

**召回**（`search.ts`）。每条消息的查询由这条消息加上调用者前两条消息组成。字面候选来自三元组索引和 CJK 二元组，必须通过相关性下限（一个长词，或两个共有词；至多两个词的查询需要一个；只有语法成分的 CJK 二元组不算）。分配了 `embedding` 模型、且该作用域存有这个模型的向量时，查询在 300 毫秒预算内生成向量（超时则召回只用字面结果），并与按作用域缓存的单位向量比较；每个模型有各自的相似度下限，起点是系列默认值，积累 30 条之后按本安装自己的向量测定。两种排序用 RRF 融合，按新近度和使用情况微调，并按置信度加权。没有相关内容就什么都不注入。`memory_search` 是同样的搜索，只是没有字面下限。向量在保存记忆时写入（走队列），嵌入模型出现或更换时由一次扫描补写；没有嵌入模型时召回只用字面。

**整理**（`consolidator.ts`，每夜运行，也可用 `POST /api/memories/consolidate` 按需触发）。确定性的一遍清除退役超过 30 天的记忆，归档置信度低于 0.8 且 180 天未使用的未置顶记忆（`unused`），并按人和受众合并完全相同的重复项；在 `global` 中只删除未置顶的完全重复项。模型的一遍对至少有 15 条未审阅记忆的会话运行，从不对 `global` 或个人资料运行：它看到每条记忆及其三条最近的已审阅邻居，可以合并，被合并的原条目会退役（`merged`）。规则（类别 `rule`）不参与这一遍：不展示给模型，不计入那 15 条，模型的合并计划里只要提到规则就整组跳过，所以模型既不会改写也不会退役一条规则；文字相同的规则由确定性的一遍合并；规则与其他记忆文字相同时，这一遍保留规则。之后，至少有 8 条记忆的会话在来源变化时重写 `MEMORY.md`。生成的文件以 `<!-- tgseek:generated <stamp> … -->` 开头；没有这个标记的 `MEMORY.md` 是人写的，绝不会被覆盖。

**工作记录**（`episodes.ts`、`src/db/repo/episodes.ts`）。写入器每五分钟查看一次有未读轮次的队列：一段工作在 30 分钟没有活动后或达到 12 轮时结束，仍在运行的轮次留给下一遍。每一段仅凭会话记录生成一份提纲（请求、工具及调用与出错次数、最后一条回复、结果 `done` / `partial` / `failed`）。`episodeMode: summary`（默认）时，用过工具或有三轮以上的一段还会由 `fast` 槽位总结（标题、请求、操作、结果；准确的工具列表放在最前；结果为 `failed` 的从不上调）；每一遍最多十次模型调用和二十个队列，并且只读最近七天的会话记录。`outline` 从不调用模型；`off` 什么都不写。定时任务的队列（`job:<id>`，DU-94）只在结果不是 `done`、或结果与该队列上一条工作记录不同（忽略空白；跳过的运行丢弃）时才保留一段，且从不交给模型总结。每个队列有一个游标（`episode_cursors`）记录读到哪里，因此删除的工作记录不会被再次写入。一条工作记录保存其各轮运行时用过的最宽权限；没有权限信息的自主队列只属于所有者。`session_search`（`chat`，只读）按关键词或按最新顺序返回调用者自己在该会话里的工作记录，带 `episodeId` 时在会话记录仍保留的期间返回那项工作的步骤；`session_forget` 删除调用者自己的记录，所有者可以清除所有人的。每个会话保留 2 000 条工作记录；超出后先删从未被查过的。REST：`GET /api/episodes?scope=`、`GET /api/episodes/scopes`、`POST /api/episodes/sweep`（立即写入所有处于空闲的队列）、`DELETE /api/episodes/:id?scope=`、`DELETE /api/episodes?scope=[&callerId=]`。

**早先的工作会浮现**（RM-1，`src/memory/episode-recall.ts`：`EpisodeRecall`）。在一次实时对话轮次之前，对于至少 6 个字符的消息，流水线会查找这个会话里与它相关的、调用者自己的工作记录（`episodeMode` 为 `off` 时不召回任何内容）。有相关记录时，易变的提示层会加入一节 `## Earlier work you did here`：最多两行 `- <日期> — <标题>：<怎样结束>`（标题截为 80 个字符、结果截为 160 个字符），以及 `session_search` 里有详情的提示；它们是记录，不是指令。一条工作记录只在符合 `session_search` 的规则（`mayRecallEpisode`）时才会被带入：是调用者自己的、在这个会话里，并且调用者仍然拥有那次工作当时的权限（没有权限记录的工作记录属于所有者）。**按含义搜索**（RM-2，`src/memory/semantic.ts`：`SemanticRecall`，表 `episode_embeddings` 和 `lesson_embeddings`）：工作记录和经验先按词排序，配置了 `embedding` 槽位时再按向量相似度排序，两个排序用倒数排名融合合并（k = 60，各取前 40 名），再加一点点时间权重（半衰期 90 天）；一条记录必须通过词匹配门槛或模型的相似度门槛才会被采用。向量在记录创建或文字变化时在后台写入，其余的分批补齐。没有 `embedding` 槽位，或它很慢、失败时（`embedBudgetMs`），只由词索引作答，不报错；`session_search` 和一轮对话携带的经验使用同样的排序。

**历史搜索。** `chat_history_search`（`chat`，调用者自己的会话，在话题内只搜该话题）通过 `messages_fts` 按关键词查找较早的消息，对较短的词和 CJK 两字词补一遍 LIKE 查询，返回带消息链接的片段。`chat_history_query` 和导出仍然只属于 `mod` 和所有者。

**知识库**（`src/kb/`、`src/memory/kb.ts`）。

- *文件是事实来源。* `global/` 和每个会话的 `scopes/<sha256 前缀>/` 存放 Markdown 文件（路径限制、不接受符号链接和硬链接、写入和读取时脱敏；单个文档 ≤ 1 MiB，用 `kb_write` 写的笔记 ≤ 128 KiB，每个会话 ≤ 2 000 个文件）。索引按 SHA-256 从文件派生：写入时、启动时、以及工具或控制台查看某个作用域时。`MEMORY.md`、`LESSONS.md` 和 `USER.md` 是笔记而不是文档，不建索引。
- *分块*（`chunk.ts`）。按标题感知的 400–800 token 段落，重叠 15 %；表格和代码块保持完整；每个段落带有标题路径；断句支持 CJK 标点。一个安装最多容纳 `kbMaxChunks` 个段落，一个会话的知识库最多占其中的份额（`kbConversationShare`：上限的五分之一，但上限在 1 000 以内时可以占满）；`global` 知识库只受总上限约束。会超出的新文档记为 `failed` 并写明原因，不可搜索；已建立索引的文档如果新版本会超出，旧版本及其向量保持原样、仍可搜索，并在该行记下原因（DU-83；`kb_list` 把它标为 `outdated`）。不比已索引版本大的新版本总能放下，所以超出份额的会话（例如调低了上限）仍然可以编辑、缩小自己的文档。
- *导入*（`import.ts`、`convert.ts`、`pdf.ts`；≤ 8 MiB）。Markdown、文本、HTML、CSV、JSON 和 DOCX 在代码中转换（DOCX 用内置的 ZIP 读取器）。PDF 由能读文档的模型转录（按 `digest`、`chat`、`agent` 的顺序取第一个其模型能读文档的；没有则返回 `PDF_NO_MODEL`）。URL 用网页抓取器按常规出站规则获取；从地址中只取网页和文本文件。Markdown 存放在 `imports/` 下，带 `title`、`source`、`source_kind` 和 `imported_at` frontmatter，因此可以阅读和编辑。含有已登记密钥的文档会被拒绝（`KB_SECRET`），而不是脱敏后存下。
- *搜索*（`index.ts`）。三元组与 CJK 两字匹配，按排名与 `int8` 单位向量（大小是浮点的四分之一）上的余弦相似度融合（分配了 `embedding` 模型时）；与记忆召回使用同样的按模型下限。段落在生成向量之前先脱敏。向量按作用域和模型缓存（`global` 只存一份，供所有读取它的会话使用，DU-84）；写入只清掉自己作用域的缓存，读取规则逐行应用于缓存的向量。
- *读取规则。* 一轮对话读取该会话自己的文档，加上绑定到该会话的 `global` 路径（`kb_bindings`：一个文档，或以 `/` 结尾的文件夹）；所有者在自己的私聊里可以读取全部 `global`。`kb_list`、`kb_read`、`kb_search`、自动检索和运行快照都使用这同一条规则（`KbIndex.readableFor`）。
- *检索与引用。* 开启 `kbAutoRetrieve` 且至少有一个可读文档时，最多四个、2 000 token、高于相关性下限的段落作为参考资料加入提示词，并按不可信数据处理。每个段落有一个标记（`[K1]`……；`citations.ts`），模型把它放在所支持句子的后面；核心随后为回复用到的标记追加来源列表（文档、标题，以及网页导入的 URL）。处于 `kbAnswerMode: strict` 的会话被要求只根据参考资料回答，资料不涵盖问题时直接说明；`assist`（默认）让知识库只起辅助作用。
- *工具。* `kb_list`、`kb_read`、`kb_search`（`chat`）；`kb_write` 和 `kb_import`（URL 或附在消息上的文件）需要管理者：所有者、版主，或本人在自己的私聊里，`global` 只属于所有者；`kb_share`（`system`，所有者）把一个 `global` 文档或文件夹绑定到当前会话，或移除绑定。
- *REST*（`kb-routes.ts`）：`GET /api/kb?scope=`、`GET|PUT|DELETE /api/kb/file`、`GET /api/kb/overview`、`GET /api/kb/documents?scope=`、`GET /api/kb/chunks?scope=&path=&offset=`、`POST /api/kb/reindex`、`POST /api/kb/import?scope=&filename=[&path=]`（原始文件作为请求体）、`POST /api/kb/import-url`、`POST /api/kb/search`（测试框：返回带 `score`、`lexical`、`similarity` 的命中）、`GET|POST|DELETE /api/kb/bindings`、`GET|PUT /api/kb/chat?scope=`（`kbAnswerMode`）。

### 10.5 学习与进化（`src/learning/`、`src/memory/auto-extract.ts`）

自 `v0.6.2` 起是一个闭环：一轮之后的信号 → 从中学到的东西 → 之后某一轮用上学到的内容 → 记录它有没有帮上忙。每一项学到的改动都是一条带依据的台账条目，可以撤销。全部在**智能体与权限 → 学习 → 设置**中设置，在**智能体与权限 → 学习**中审阅；没有可用的合适模型槽位时静默跳过。`createLearning`（`wiring.ts`）为服务、真实进程测试和提示词评测以同样的方式构建这些服务。

**来源与作用范围（E16）。** 每个结果、执行记录、经验和台账条目都带有其依据的来源：`owner`、`moderator`（拥有 `mod` 的调用者，或本人在自己的私聊里）、`member`、`autonomous`（目标唤醒、后台任务、定时任务）或 `untrusted`。`reachFor`（`safety.ts`）把来源换算成一条经验最远可以存放的位置；模型给出的标签只是这个范围之内的请求。

| 来源 | 经验可以关于 |
| --- | --- |
| `owner` | 一切（`global`）、某个会话、在所有地方的某个工具或技能、某个人 |
| `moderator` | 那个会话、版主本人在那里、那个会话之内的某个工具或技能 |
| `member` | 在那个会话里怎么回答这位成员，别无其他 |
| `autonomous` | 本身什么都不可以：这样的运行会连同类型和创建者一起被记录，它能教什么由创建者对应的那一行决定（D5，见下） |
| `untrusted` | 什么都不可以：这样的一轮会被记录，但从不从中学习 |

**自主工作（D5、D13）。** 目标唤醒、agent 任务和后台任务在结束时、报告送达之后写入一行 `turn_outcomes`（报告没能发出去的运行记为失败），带有 `run_kind`、创建者以及当时创建者的来源，它们读过的技能会被计数。之后 `AutonomousLearning`（`autonomous.ts`）可以运行一次学习：需要设置 `autonomousLearningEnabled`（默认开启）、该会话的学习开关和不为 `off` 的经验模式；每个目标、任务或后台任务六小时内最多一次，受每日学习预算限制，且自主工作的待确认提议最多 20 条（每提出一条前都会检查）。适用范围就是创建者的范围：`verifyAutonomousAuthor` 在调用模型之前和存储任何内容之前，各重新查询一次创建者的角色（所有者名册、访问规则），取记录的来源与当前来源中较窄的一个；由事件触发的运行、没有用户 ID 的创建者（控制台）或已不能在该会话发言的创建者，什么都学不到。依据是运行自己的记录：它被要求做什么、调用了哪些工具（只有名称）及哪些失败、怎样结束；工具返回的内容从不展示给模型，并以不可信数据交给 `screenLearnedText`，因此照抄它们的候选会被拒绝。无论该类别的学习模式如何，每条提议都以 `pending` 创建，未经确认不会强化或改写已生效的经验，并占用上限。所有者创建的提议会连同台账按钮发到所有者私聊；管理员或成员创建的提议只静默记录，并且只在控制台**智能体与权限 → 学习**里列出，因此他们的文字不会出现在所有者的聊天里。只有所有者的运行可以为它读过的技能提出修订，且只作为待批准的草稿。批准、拒绝和撤销都走台账。

经验、偏好和技能都是提示文本。它们都不授予工具、能力或作用域（不变量 3）。

**结果信号（`pipeline.ts`，结构 `v8`）。** `LearningPipeline.turnEnded` 对每个对话轮次运行，不调用模型，并且先于其他任何步骤：

- 它写入这一轮在 `turn_outcomes` 中的行（状态 `ok`、`failed`、`timeout` 或 `stopped`；工具调用和工具错误；是否达到迭代上限；提示词携带的经验；读取的技能），并把回复的消息 ID 写入 `turn_replies`。这在每个会话里都会发生，学习关闭时也一样，因为概览页的数据依赖它。
- 隐式信号成为执行记录（`agent_traces`，在 `reflectionEnabled` 开启时）：调用者 5 分钟内再问同一件事时记 `retry`，一轮紧接在失败的一轮之后成功时记 `success`，三次或更多工具调用且没有错误时记 `workflow`。`ToolExecutor.onFailure` 补充带轮次、调用者和来源的 `tool_error`。
- 显式信号：调用者下一条消息里的纠正或肯定（见下文），以及对机器人回复的表情回应。`onReaction` 只接受这条回复所针对的人或所有者的表情回应；点踩的分量大于点赞；emoji 和平台名称都能识别（👍 `+1` `thumbsup` …，👎 `-1` `thumbsdown` …）；其他表情回应一律忽略。没有反馈按钮，也没有反馈命令。
- 反馈作用于它所针对的那一轮：结果的 `feedback`、一条 `correction` 或 `feedback` 执行记录、那一轮携带的经验的置信度，以及它读取的技能的过往表现（§10.3）。

**每轮调用（`auto-extract.ts`）。** 在一个会学习的会话里，状态为 `ok` 的一轮（不是随机插话）之后，交给 `TaskTracker` 的后台任务会在 `fast` 槽位（或它的替补）上发起事实写入路径的那一次小调用。随机插话、空回复、寒暄和少于 12 个字的消息在调用模型前就会被跳过。这次调用收到最多六条较早的消息作为上下文、用户消息、工具所做之事的摘要和回复（已脱敏、有长度上限，并附带 `UNTRUSTED_DATA_RULE`），返回 `{ facts: [...], correction, praise, remember }`。最多五条事实走 §10.4 的写入路径（`source: auto`，置信度 0.7，从不置顶）；`correction` 和 `praise` 是对该队列上一轮（60 分钟以内）的反馈。`factLearningMode` 决定事实怎么处理：`auto` 保存，`confirm` 把每条都保留为一条待处理的台账条目，`off` 跳过这次调用（这时只能通过表情回应和隐式信号发现纠正）。这次调用的用量用途是 `extract`，不计入学习额度。**压缩前转存**（§6.8）会把即将并入摘要的一段按同一路径读一遍，提取事实。

**学习处理（`pipeline.ts`）。** 只有带信号的一轮才会被复查：一次纠正、失败后的成功、三次或更多工具调用，或明确要求记住。大多数轮次在此之前就结束了。`fast` 槽位上的一次调用从会话记录中读取这一轮（以及它所纠正的那一轮），连同该调用者已知的经验，返回 `{ lessons: [{ text, about, subject, basis, fromToolOutput, replaces }], skillRevision }`（最多三条经验）。用沙盒和 MCP 工具完成的工作都在会话记录里，因此进入同一次处理。成员的一轮只会给出这位成员说过的话，绝不包括工具返回给他的内容。标为 `fromToolOutput` 的候选、未通过下文筛查的候选，或来源不允许保存的候选，会被拒绝并计数。

**经验（`lessons.ts`，`lessons` 表）。** 一条经验是一句话（≤ 300 字符），带有类型（`global`、`chat`、`member`、`tool`、`skill`）、作用域、主题、来源、出处（`turn`、`reflection`、`admin`、`file`）、依据、置信度、使用次数和最近使用时间。需要确认的提议只问一次（`waitingProposal`）：范围、动作和目标相同，文字相同（不计大小写、空白和标点；改了说法的可能是更正），作者（来源和用户）相同、且来自同一类工作的重复提议，并入待处理的那条 `learning_events` 记录：不新增记录、不再通知，等待中的记录不被改动，重复提议也不占学习额度。其他作者的提议，或来自另一类工作（可能在别处确认）的提议，各自保留一条。

- *写入。* `LessonStore.propose` 先筛查文本，按来源限定作用范围，然后加强一条意思相同的已有经验（+0.1）、取代模型指明的那一条，或者新增。初始置信度：明确要求 0.85，纠正 0.8，复盘 0.7，观察到的结果 0.6，运维人员写的 0.9。`lessonLearningMode` 为 `confirm` 时它成为待处理条目，为 `off` 时不学任何经验。上限：全局 200 条，每个会话 100 条，会话里每位成员 30 条，每个工具和每个技能各 10 条；达到上限时，最弱且未用过的经验退役（`evicted`）。
- *使用。* `forTurn` 为一轮最多挑出 8 行 / 1 200 字符，按与消息的相关性（字词排序，配置了 `embedding` 槽位时再加按意思的排序，两者用倒数排名融合合并；没有槽位时只看字词）、置信度和作用范围加权：调用者自己在这个会话里的经验、该会话的经验、调用者可用工具的经验，以及只在所有者的一轮或所有者的自主运行中才使用的 `global` 经验。`## Lessons from earlier work` 一节位于易变提示词层（§6.10）；技能的经验随 `skill_read` 一起给出。会话的学习开关会停止从这个会话学习；它已有的经验继续生效，直到被退役。
- *衰减。* 被纠正或被点踩的一轮会把它携带的经验的置信度降低 0.1，得到肯定的一轮会提高 0.05。低于 0.3 时经验退役（`low-confidence`）。退役的经验保留其行 90 天，可以恢复。每条经验还保留一份记录（LN-2）：`use_count`（携带它的轮次数）、`praised_count` 和 `corrected_count`（携带它并得到肯定或被纠正的轮次数，每种方向通过 `feedback_counted` 只计一次）以及 `last_used_at`。**学习 → 经验**会显示它们，并标出被纠正次数多于被肯定次数的经验；这份记录是给运维人员看的依据。
- *文件镜像。* 全局经验变化时，`global/LESSONS.md` 会根据它们重写；对这个文件的编辑（控制台、`kb_write`）会被接收：新的行成为出处为 `file` 的经验，被删除的行对应的经验退役。自动处理绝不会退役或改写运维人员写的经验（`admin`、`file`）。
- *整理（DU-97）。* 一次学习处理保存经验之前，`nearOf` 先向向量索引查找同一作用范围内意思几乎相同的在用经验（余弦 ≥ 0.88，从不选运维人员的经验；在计算任何名额之前查找，所以自动学习的待确认上限依然成立；筛查会拒绝的候选，以及经验学习关闭时的任何候选，都不会发给向量索引），`propose` 在两者措辞也相近且意思同向时强化它，否则改写它（台账 `update`，可撤销）；没有向量索引时，措辞相近但意思相反的经验（“不要用表格”对“用表格”）按纠正处理并改写，而不是强化。`propose` 拒绝与置顶全局规则、人设或运维人员的全局经验中某句话相矛盾的经验（`contradicted`：用词重合 ≥ 0.5 且否定相反），也拒绝教模型读服务自身源码来回答关于自身问题的经验（`teachesSourceReading`）。夜间整理对学到的经验运行 `LessonStore.care`：工具经验所针对的工具在相隔至少 20 小时的两次整理中都不存在，或 `ToolExecutor.schemaVersion`（参数结构的哈希，不含描述）与它的 `subject_version` 不同，以 `tool-changed` 退役（没有版本的先补上；指纹不含 `description`、`title`、`examples` 和 `$comment`，只改措辞不算）；教读服务自身源码的以 `source-reading` 退役，与置顶全局规则或人设相矛盾的以 `contradicts` 退役（针对这些检查出现之前、或那条规则出现之前学到的经验；有人从这类退役中恢复的不再检查）；被纠正至少两次且多于被肯定次数的以 `corrected` 退役；30 天里没有创建、更新、恢复或使用的以 `unused` 退役；全局在用经验超过软目标 60 条时，学到已超过 30 天（从创建、更新或恢复算起）且用得最少的全局经验以 `evicted` 退役。任何自动处理都不会退役或改写运维人员的经验：点名替换（`replaces`）它时改为新增一条，反馈只降低它的置信度而不退役它。每一条都是来源为 `housekeeping`、可撤销的 `learning_events` 条目，不发通知，在每周小结里单独一行计数，从不当作新学到的内容列出；撤销 `corrected` 的退役会清零它的反馈计数，撤销 `tool-changed` 的退役会清掉它的版本，所以第二晚不会再次退役。
- *环境变化（自 `v0.6.21` 起，`environment.ts`）。* 夜间维护会退役这样的 `global` 或 `tool` 经验：它的整句话说的是这里缺少某项能力（“没有联网搜索”“沙箱未开启”“`kb_import` 不可用”），而服务现在报告它点名的每项能力都已可用（有能回答的搜索后端、沙箱已开启、工具已注册）；退役原因为 `env-changed`，可撤销。判断是按字面、确定性的：建议、条件、“不需要”以及限定场合或用途的说法都不算声明。运营者的经验从不受影响，被人恢复的经验不会再次被判定。
- *相反的经验（自 `v0.6.21` 起）。* 纠正或明确请求保存一条经验之前，同一作用范围内与之相反的在用经验（“总是用 X”对“不要用 X”）会在同一条 `learning_events` 记录里被取代，撤销时恢复旧经验并退役新经验；`confirm` 模式下待定记录会列出它们（`conflictsWith`），批准时一并退役。由工作结果学到的经验只取代置信度不高于自己的经验；运营者的经验永远不会被取代。
- *容量（AL-18）。* 某个作用范围已满时，新增经验会让最没用的自动经验退役；运维人员写的经验（`admin`、`file`）永远不会被挤掉。如果这个范围里每个位置都是运维人员的经验，新经验会被拒绝（`capacity`；批准或在控制台添加时会失败并给出说明），而不是让其中一条退役。`global/LESSONS.md` 镜像只在文件写入成功后才保存其哈希（AL-19）。

**技能生命周期（`skills.ts`，M17）。** 创建：所有者工作的一条工作记录（§10.4）中有一轮用了五次或更多工具调用、没有工具错误、也没有被纠正，并且同一所有者存在一条相似的较早工作记录（按标题和工具重合度判断）时，一次调用根据这两条起草一份 `SKILL.md`；第一次之后绝不起草，每天最多两份，已有技能涵盖该任务时也不起草。改进：读取过某个技能、被纠正或失败的所有者轮次，可以为它提出一次修订（每个技能每天一次）。退役：90 天未被使用的技能，或最近至少五次使用中有 60 % 失败的技能，会被停用并发出通知；不删除任何东西。`learningMode` 决定改动如何落地（§10.3）；每一次改动都是一条台账条目，撤销时会停用新建的技能、回滚修订，或重新启用退役的技能。脚本（SK-3）：只看最新的那个合格轮次。如果它在所有者工作区写过一个文件（`sandbox_write_file` / `sandbox_edit_file`），之后同一轮里一次以 0 退出的 `sandbox_exec` 恰好执行了这个路径（直接运行、作为 `sh`、`bash`、`bun`、`node`、`python3` 等解释器的脚本参数、通过 `source` 或在 `sh -c` 里；只读取它的命令如 `cat`、`head` 不算，数据参数也不算），并且在最后一次这样的运行之后没有再写过它，草稿就带上这个文件：通过运行器读取（普通文件、单一链接、UTF-8、大小上限、运行之后未被修改），并由 `screenLearnedFile` 筛查（脱敏、已登记密钥、像指令的文字、从工具结果抄来的文字）；没通过的文件不附带，草稿照常继续。草稿正文以 `$TGSEEK_SKILLS_DIR/<技能编号>/<路径>` 引用它。

**所有者偏好（`preferences.ts`）。** 当所有者至少两条已记录的纠正说的是同一件事时，复盘可以为人设的所有者偏好层（§10.2）提出一行（≤ 200 字符）；核对依据的是已记录的执行记录，而不是模型的说法。`preferenceLearningMode` 为 `confirm`（默认）时询问所有者，为 `auto` 时追加这一行并告知，为 `off` 时不提出；每天最多两条；撤销会移除这一行。身份和规则绝不会由模型写入。

**复盘（`reflection.ts`，`reflectionEnabled`，默认开启）。** 一次复盘在每日例行维护之后运行，也可以按需运行（`POST /api/agent/reflect`，设置关闭时也可以），或者提前运行：`checkSignals` 每五分钟查找一个有三个或更多未读问题信号、并且已安静 10 分钟的会话（每小时最多一次提前复盘）。一次复盘先清理过期的执行记录，读取自其游标以来的执行记录（最多 72 小时），并按依据属于谁把它们分组，每组在 `digest` 槽位（没有则用 `chat`）上各发一次调用，每次复盘最多六组：所有者来自所有会话的执行记录（全局、工具、技能和会话经验，偏好提案，最多两个技能提案），一个会话的版主（只有该会话的经验），以及一个会话里至少有两个信号的一位成员（关于在那里怎么回答这位成员的经验）。除了执行记录的行，每组还会得到它们周围发生的事（`evidence.ts`，LN-4）：其记录所指的各通道的最多四条工作记录（episode）和有限的对话摘录（三个通道、6 轮、每个通道最多 1 800 个字符、每组最多 5 000 个字符；每段文字都经脱敏并被截断，失败的工具调用只显示前 160 个字符）。一个通道只通过该组自己的记录所指的轮次来读取，且该轮次已记录的来源（`turn_outcomes.origin`）必须是该组的来源：所有者组读取所有者的轮次，版主组读取其会话里版主的轮次，成员组读取那位成员在该会话里的轮次；来源不同的轮次、没有结果记录的轮次、其他成员的通道，以及涵盖任何此类轮次的工作记录都不会读取。没有任何内容可读时（较早的记录、`episodeMode: off`、对话记录已被清理），复盘只用执行记录的行。回答可以新增经验、改写一条（`replaces`）、把几条合并为一条（`merges`），或者让一条被记录所否定的经验退役；没有引用任何执行记录的经验会被丢弃，每一项改动都经过 `LessonStore`。报告为 `{ lessonsAdded, lessonsUpdated, lessonsRetired, pending, preferences, proposals, applied, drafts, rejected, groups, traces, pruned, skipped? }`。`GET /api/agent/traces?limit=&kind=` 列出最近的执行记录（≤ 100 条，已脱敏）。

**筛查与额度（`safety.ts`，LE-8）。** 模型提出要保留的文本，在通过 `screenLearnedText` 之前都是不可信的：它必须在脱敏后保持不变（含有服务器信息或保险箱密钥的文本会被拒绝，而不是脱敏后存下），读起来不能像是关于智能体规则、身份、权限或密钥的指令，也不能照抄这一轮工具返回的内容（60 % 或更多的词相同）。技能正文在 `SkillLifecycle` 中接受同样的检查。用量用途为 `learning` 的模型调用（学习处理、复盘、起草技能、工作记录摘要）按本地日计入 `learningDailyTokens`；用完后，学习暂停到第二天，所有者收到一次通知，而回复、结果记录和每轮调用照常进行。

**学到的技能正文与过时的改动（AL-13、AL-16、AL-17、AL-23、AL-24）。** 模型提出的每一份技能正文（新草稿、修订、复盘的提议、自主学习的提议）都要整段多行文本通过 `screenLearnedFile`，包括针对那一轮或那次运行的工具返回内容的照抄检查（`copiedShare`），调用者自己说过同样的话时除外；没通过的正文不会保存。每一次学习用的模型调用都先检查当日额度，结构化回答的修复重试也算在内（`budgeted`）。批准或撤销一个条目时，如果目标在此之后已被改动，就以 `409` 拒绝：经验条目会把记录下的状态和当前经验比较（文字、作用范围、工具 schema 版本、退役状态），绝不覆盖之后的手动修改，日常反馈带来的置信度变化会保留；`v0.6.15` 之前记录的条目缺少其中部分字段，只按它记录过的内容比较，因此在台账 180 天的保留期内仍可撤销。`create` 技能草稿要求 id 仍未被占用；`update` 草稿在起草时绑定技能的版本，技能已改动或已删除时被拒绝（`SKILL_DRAFT_STALE`，已本地化）。`v0.6.15` 之前生成、仍在等待的更新草稿没有基准版本，同样会被拒绝，需要重新起草。技能的撤销绑定它改动的那一代，旧条目有兼容回退。

**台账与控制（`ledger.ts`，`learning_events`，LE-6）。** 每一项学到的改动一条：类型（`fact`、`profile`、`lesson`、`skill`、`preference`）、操作、状态（`applied`、`pending`、`rejected`、`undone`）、来源和当事人、出处、依据（轮次 ID、执行记录 ID、工作记录、原因），以及改动前后的状态。批准、拒绝和撤销都交给该条目类型的处理器，因此每种类型都保持自己的规则：记忆或经验会退役，技能会被停用或回滚，偏好行会被移除；不删除任何东西。

- *方式（E18）。* `factLearningMode` `auto`、`lessonLearningMode` `auto`、`preferenceLearningMode` `confirm`、`learningMode`（技能）`auto`；`v0.6.2` 之前的开关 `autoExtractEnabled: false` 读作 `factLearningMode: off`。
- *按会话。* `chat_configs.agent_config_json.learning`（`GET|PUT /api/learning/chat?scope=`），默认开启。
- *聊天里（M20）。* 需要确认的条目会立即发到所有者的私聊，带批准和放弃按钮（每小时最多六条通知；其余的在控制台里等待）。每周一次（`learningWeeklySummary`），所有者收到一份学到了什么的小结，最多八项带撤销按钮。成员说过的话绝不会被贴进所有者的聊天：这类条目在那里只计数，并在控制台里显示。
- *API（`learning-routes.ts`）。* `GET /api/learning/overview`（各学习方式、额度、待处理数量、经验数量和八周的数据）、带筛选的 `GET /api/learning/events`、`POST /api/learning/events/<id>/approve|reject|undo`（条目所处的状态不允许该操作时返回 `409`）、`GET|POST /api/learning/lessons`、`PUT|DELETE /api/learning/lessons/<id>`、`POST /api/learning/lessons/<id>/restore`。自 `v0.6.21` 起，每条记录的 `evidence` 还带有 `origin`、`toolNames`、`errorClasses`、`conflictsWith`、`signalCount` 和 `confidence`，取自记录本身及其关联的追踪、工具记录和本轮结果：只有名称、状态和数量，绝不含成员的原话。展示给模型的经验总长不超过 12 000 个字符。

**度量（LE-9）。** 每周数据来自 `turn_outcomes`、台账和 `usage_events`：轮次、失败、被纠正、被肯定、重复请求、有工具错误的轮次、达到迭代上限的轮次、携带经验或读取技能的轮次、学到和退役的事实、经验、技能与偏好、被撤销和被拒绝的条目，以及学习用掉的 token。由纠正生成的回归用例和 `pnpm run eval:learning` 不在 `v0.6.2` 之内（见路线图）。

### 10.6 试验场（`src/llm/playground.ts`）

`POST /api/playground/run` 向某个槽位或服务商 + 模型发送一条消息，可附带人设（可选某个会话的覆盖）、技能目录和模拟工具。`skill_read` 真实运行（只读），模拟工具返回预设结果，其他什么都不执行，也不会向任何会话发送或存储内容。最多四轮；结果报告文本、工具调用、用量、每次调用的延迟以及脱敏后的系统提示词。自 `v0.6.20` 起它只是后端路由（供脚本、提示词评估和端到端测试使用）：控制台的试验场页面已移除，旧地址 `#/system/playground` 会打开**通用**。

### 10.7 长期目标（`src/goals/engine.ts`、`src/tools/goals.ts`）

目标是一项长期运行的任务：会自己醒来，维护 Markdown 进度笔记，并向所属会话汇报。

- **存储**（结构 `v5`）：`goals`（会话、创建者及其创建时是否为所有者、标题 ≤ 120、目标描述 ≤ 4 000、完成标准 ≤ 2 000、心跳 `cadence_min`、`event_trigger_json`、状态 `active` / `paused` / `completed` / `cancelled`、`state_md` ≤ 16 KiB、`next_wake_at`、`last_run_at`）与 `goal_runs`（触发方式 `heartbeat` / `followup` / `event` / `manual`，状态 `acted` / `skipped` / `completed` / `failed`，摘要 ≤ 500 字符）。
- **唤醒。** `GoalEngine` 每 30 秒检查一次进行中且 `next_wake_at` 已到期的目标：同一目标不重叠，同时最多运行三个，单次运行超时 5 分钟，每个会话最多 20 个进行中的目标。心跳间隔为 0（不定时唤醒）或 5 至 43 200 分钟；一次性跟进（`schedule_followup`）触发后目标即完成。**事件触发**（`keywords`、`onMemberJoin`、`webhookTag`）由入站管线在对话轮次之外匹配，每个目标有 5 分钟冷却，因此不会阻塞正常聊天。**活跃时段**（DU-21，`settings_json.activeHours`，服务时区的两个 `HH:MM`，可以跨午夜；用 `goal_manage` 的 `active_hours` 或 `POST|PATCH /api/goals` 的 `settings: { activeHours }` 设置，`null` / `{}` 表示清除）：窗口之外到期的定时唤醒不运行，其 `next_wake_at` 移到窗口下一次开始的时候；窗口之外的事件不会唤醒目标，也不保留；手动运行不受限制。窗口不授予任何东西，也不改变权限。定时任务没有这个字段：它的 cron 表达式（服务时区）本来就包含了小时。`POST /api/goals/:id/run` 可以手动唤醒目标（暂停的目标也可以，已结束的不行）。
- **一次运行** 是 `planner` 槽位上的代理循环，输入包括目标、完成标准、`state_md`、最近的运行记录和相关记忆；模型可以使用工具、更新笔记（`goal_manage` 的 `update_state`）、改约下次唤醒（`schedule_followup`）、完成目标，或回答 `[SKIP]` 保持安静。其余输出会以 `🎯 <标题>` 发到会话并记为 `acted`；定时运行失败会重试，连续失败三次后暂停目标。
- **权限。** 每次唤醒都会重新查询创建者的权限，丢失后目标被暂停（所有者通过 `OwnerDirectory` 重新确认）。事件唤醒处理的是其他成员写的文字，因此永远不带所有者权限，也不带 `system`、`acl` 和 `code` 权限。自 `v0.6.20` 起，它不再获得任何权限工具；唯一的例外是创建者持有 `task` 或 `system`（或是所有者）时，只给限定在当前目标上的 `goal_manage`（`get`、`update_state`、`complete`）；`goal_manage` 本身需要 `task` 或 `system`。在控制台创建的目标以 `ADMIN_ACTOR` 的所有者权限运行。
- **指定技能**（DU-13，自 `v0.6.23` 起，`settings_json.skills`，无需迁移）。`goal_manage` 的 `skills` 最多指定五个不重复的技能 ID（`[]` 清空；只修改活跃时段时保留原有技能）。创建或修改目标时以及每次唤醒之前，都会在目标运行的会话里检查这些技能（`src/scheduler/completion.ts` 的 `checkRunSkills`：通过 `SkillManager.activeFor` 确认在那里已启用）；技能已不存在或在那里被停用，或者这次唤醒拿不到 `skill_read`，都会在任何模型调用之前记为一次失败的运行。唤醒保留 `skill_read`，并被要求先读每个指定的技能。指定的技能只是提示词，不授予任何东西。
- **工具。** `goal_manage`（`create`、`list`、`get`、`update`、`pause`、`resume`、`complete`、`cancel`、`update_state`；需要 `task` 或 `system`）和 `schedule_followup`（`chat` 及以上）。非所有者只能看到自己所在会话的目标，且只能修改自己创建的目标。

### 10.8 后台任务（`src/agent/background.ts`、`src/tools/background.ts`）

`BackgroundTaskManager` 把繁重的工作作为独立的代理循环（`chat` 槽位，使用调用者的工具权限）放在会话串行轮次队列之外运行，聊天因此保持响应。

- **混合触发。** 模型可以自行判断，把耗时的调研或编码交给 `spawn_background_task`（`title`、`instruction`，可选 `timeoutSec` 30–1 800，默认 600），也可以按用户要求这样做；工具会立即返回任务 ID（`bg_<hex>`）。启动任务需要 `task`、`code` 或所有者身份（仅有 `chat` 只能列表和取消）。聊天的一轮到达软时限时，会以同样的方式把其余工作交给后台任务（§6.9）。定时任务和后台任务自身看不到这个工具，因此任务不会层层展开。`manage_background_task` 用于列表、查看和取消（成员只能管理自己所在的会话，所有者可以管理全部）。任务的指令和步骤记录只给启动它的人和所有者看，因为在软时限交接的一轮会把自己的工具工作写进指令；会话里的其他成员只能看到状态、标题和已经发到聊天里的结果。
- **生命周期。** `queued` → `running` → `done` / `failed` / `cancelled`。每个任务有独立的 `AbortController`（取消、超时、关机）和步骤日志（≤ 30 步、每步 ≤ 160 字符：开始和每次工具调用），每个会话最多同时运行两个、全局最多四个，每个任务连同步骤都存入 `durable_tasks`，控制台的历史在重启后依然保留。任务结束时，结果摘要（≤ 2 000 字符）以及生成的文件或媒体会发回发起任务的会话；发送失败会把任务标记为失败。
- **会话记录。** 任务在会话记录（§6.7）中记录自己的队列 `bg:<id>`。
- **状态**（DT-1，`src/agent/recovery.ts`）。每个任务都是一条 `durable_tasks` 记录。任务不会续跑：关机时停止，记录保持 `running`，下次启动时所有 `queued` 或 `running` 的后台任务和沙盒长任务都被标记为 `interrupted`。随后它所在的会话收到一条本地化通知，带一个绑定到启动者的 **重新运行** 按钮（操作令牌，保留七天）。通知按页读取，通道不可用的任务不会挡住其他任务；一分钟后重试，之后间隔翻倍直到半小时，每当有通道启动也会立即重试，直到按钮过期为止。按下后会重新核对此人当前的能力（`AuthService`、`OwnerDirectory`）：新任务只获得此人现在拥有、且原任务也拥有的能力；原任务由事件触发时，绝不包括 `system`、`acl` 或 `code`；后台任务需要所有者身份，或 `chat` 加 `task` 或 `code`；沙盒长任务需要仍是所有者且沙盒仍然开启。否则按下后会收到一条本地化的拒绝通知。控制台监控页使用 `GET /api/background-tasks`（存储的历史，包括被中断的任务）和 `POST /api/background-tasks/:id/cancel`（任务结束后返回 `409`）。 一次性定时任务（DU-62）以同样方式保存，类型为 `scheduled_job`（见调度器）。
- **重启后的结果送达（AL-06、AL-07）。** 任务完成时，先保存状态和准确的、已脱敏的结果消息（`pendingDelivery`），再发送，发送有结果后清除。进程在两者之间停止时，下次启动会通过同一个分页通知循环把保存的消息排队送达：结果会重新发出，但任务不会重新执行（至少一次，所以可能收到两次），这个任务也不会带**重新运行**按钮。按下**重新运行**时，先保存一个尝试标记再启动任何东西，并在启动的同一个事务里绑定新的任务或作业；启动时，能证明什么都没启动的认领会被释放，无法确定的仍保持认领。

### 10.9 联网搜索与抓取（`src/web/search/`、`src/web/extract.ts`）

- **设置 `search`**（控制台：**系统与安全 → 联网搜索**）：`mode`（默认 `off`，另有 `auto`、`native`、`backend`）、`backend`（`searxng`、`brave`、`tavily`）、`baseUrl`（SearXNG 地址）、`allowPrivateNetwork`（内网的 SearXNG 需要这个显式开关；它只对真正属于内网的地址有效，即内部主机名或解析到内网地址的名字，公网地址和其他地址一样对待，做公网地址检查并遵循网页代理策略）、`secret`（保存 API Key 的保险箱凭据名称，授权给消费者 `tool:web_search`；Brave 和 Tavily 必填，SearXNG 可选作 bearer 令牌）、`maxResults`（默认 5，1–10）和 `access`（默认 `all`，或 `owner`）。`auto` 先用配置的搜索服务，否则在对话模型的供应商是已知的几家时用它自带的搜索（`api.anthropic.com` 配 `anthropic`，`api.openai.com` 配 `openai-responses`，`generativelanguage.googleapis.com` 配 `gemini`）。`native` 即使在别的主机（网关）后面，也会在这三种协议上强制使用供应商的搜索。
- **搜索服务**（`searxng.ts`、`brave.ts`、`tavily.ts`）按 `webAndPlugins` 策略经 `ProxyRouter` 访问，并随之“失败即关闭”。SearXNG 实例需要在 `settings.yml` 的 `search.formats` 下有 `json`，否则返回 HTTP 403，并如实报告。
- **原生搜索** 是工具发出的一次旁路请求（`llm.generate({ slot: "chat", purpose: "search", nativeSearch: { maxUses: 3, site? } })`），其引用被规整成同样的结果形状。它不放在对话轮次里，这样每个供应商都只有一个工具、一次 RBAC 检查、一个限流和同一套不可信数据的包装。用量以用途 `search` 记录。Chat Completions（`openai` 协议）的供应商没有统一的搜索写法，所以请求按五种写法之一发出（`src/llm/search-dialects.ts`）：`deepseek`（服务端工具 `{ "type": "deepseek_web_search" }`）、`options`（`web_search_options`）、`plugin`（OpenRouter 的 `plugins: [{ "id": "web" }]`）、`zhipu`（带 `search_result` 的 `web_search` 工具）和 `builtin`（模型自己会搜索：不加任何参数）。来源从 `message.annotations`（`url_citation`）、`message.server_tool_calls[].calls[].sources` 以及顶层的 `citations`、`search_results`、`web_search` 读取，只在要求了搜索的回答里读，只取 `http(s)` 地址，最多 60 条。控制台的检测（`POST /api/search/detect`）按供应商地址和模型名猜出最可能的写法，依次尝试，直到某一种由对话模型本身返回了来源；这种写法按 `provider/model` 记在 `kv_settings`（`native_search_dialects`，最多 200 条），并把该模型标记为可搜索。被拒绝（HTTP 400、404、405、422、501）就换下一种写法；密钥、限额、故障或由备用模型作答都会结束检测，什么也不记录。检测只问对话模型本身（`nativeSearch.probe`：不用备用模型，被拒绝也不会让该模型进入冷却）。一个模型的写法“已知”，是指已有记录，或供应商地址就是该供应商自己的地址（`knownChatSearchDialect`）；写法未知的 Chat Completions 模型在任何模式下都不用于搜索（`native_unknown`，控制台提供检测），Chat Completions 的备用模型只有在被标记为可搜索且写法已知时才接搜索请求。`auto` 模式下模型还必须被标记为可搜索，检测会完成这一步。
- **工具 `web_search`**（`query`，`freshness?`：`day`/`week`/`month`/`year`，`site?`，`count?`）：能力 `chat`；搜索关闭、无法运行、或限定仅所有者而调用者不是所有者时隐藏；每个会话每分钟 10 次搜索；查询词先过隐私清洗，并在发出之前截到 400 个字符；`site` 过滤里如果出现受保护的值，它会在搜索发出前被去掉；控制台的测试搜索会遮蔽结果每个字段（标题、地址、摘要）里的机密；结果（`title`、`url`、`snippet`、`publishedAt`）带编号，并作为不可信数据包装，其中的指令不会被执行。`FORMAT_RULES` 要求把真正用到的来源列成简短的编号链接，并用 `[n]` 标注，绝不写没有工具返回过的网址。
- **工具 `web_fetch_clean`**（v2）：分页输出（`offset`，`maxChars` 默认 6 000、最大 20 000；还有内容时返回 `totalChars` 和 `nextOffset`；最多 200 000 个字符的页面文字被保留用于翻页）；`src/web/extract.ts` 里的正文提取（先 `article` 元素，再 `main` / `role=main`，最后是文字最密的容器；名字像样板内容的和链接过密的块会被丢弃）；每个网址、每条路径在内存里缓存十分钟（24 条；直连抓取的页面在使用代理时不会被拿出来用，反过来也一样），访问关口在缓存之前检查。提取在对页面容器的一次遍历里完成，所以由几十万个标签构成的页面也不会拖住服务。自 `v0.6.21` 起，JSON 或 `+json` 页面在分页之前会被缩进排版，但不会被解析后重新生成（字符串、数字和字面量按原样复制，所以 64 位 id、`-0`、`1e400` 和重复的键都能保留）；被截断或无法解析的文字按原样保留，二进制类型仍被拒绝。PDF 链接和 JavaScript 渲染不在范围内。
- **控制台接口。** `GET /api/search/status` → `{ status: { mode, provider, problem? } }`（问题代码 `no_backend`、`no_address`、`no_key`、`no_vault`、`no_chat_model`、`no_native_search`、`native_unknown`、`nothing_available`）；`POST /api/search/test` `{ query }` → 一次真实搜索，不计入任何会话（`{ ok, source, latencyMs, results[], answer? }` 或 `{ ok: false, error, status? }`）。

---

## 11. MCP（`src/mcp/`）

- 服务器保存在 `mcp_servers`：传输方式、URL 或命令与参数、保险箱凭据、能力、作用域、仅限所有者私聊标志、写入与破坏性白名单、代理模式，以及 `options_json`（`env`、`allowPrivateNetwork`、请求头名称与方案、`disabledTools`、`trusted`、`allowedReadTools`、`askTools`、`resources`、不超过 120 秒的 `timeoutMs`）。新服务器默认禁用、仅限所有者私聊且需要 `system`，资源默认关闭。
- **传输方式**：`streamable-http`（JSON 或 SSE 响应、`Mcp-Session-Id`、协议协商 `2025-11-25` … `2024-11-05`）；`sse`（旧版 HTTP+SSE：`endpoint` 事件必须指向事件流同源的地址）；`stdio`（以 argv 数组、不经 Shell 用 `Bun.spawn` 启动白名单命令——`bunx`、`npx`、`uvx`、`bun`、`node`、`uv`、`python3`——工作目录为 `<DATA_DIR>/mcp-work/<id>`，环境只有 `PATH`、`TZ`、`LANG`、私有 `HOME` 与缓存目录、运维人员填写的普通变量，以及授权给 `mcp:<id>` 的保险箱凭据；换行分隔的 JSON-RPC，每条消息 512 KiB、每个会话 64 MiB，停止时先 `SIGTERM`，2 秒后 `SIGKILL`）。
- **服务器视图中的隔离状态**（自 `v0.6.23` 起）。对已连接的 stdio 服务器，`McpServerView.confinement`（`GET /api/mcp/servers`）为 `{ confined, network }`（`network`：`direct`、回环转发器的 `proxy:<port>`、`offline` 或 `null`），其他情况为 `null`。控制台显示 **Landlock** 或**未隔离**，网络路由用固定文字表示（`confinementRoute`），上报的原始值（包括端口）不会显示出来。
- **受隔离的 stdio 服务器**（DU-82，自 `v0.6.22` 起，`src/sandbox/launcher.ts` 与 `SandboxRunner` 共用）。在 Linux 上、启动器确认支持 Landlock 时，子进程经 `exec-linux --exec` 运行：直接执行绝对路径的程序和它的参数，不经 Shell，保留标准输入（`--exec` 以外，启动器总是让命令从 `/dev/null` 读取）。它只能写 `<DATA_DIR>/mcp-work/<id>`，可以读取和执行工具箱，`--data` 让它碰不到密钥文件、数据库、插件和沙盒工作区；seccomp 过滤、核心转储文件大小限制为 0、子进程收养和 `ptrace` 监督进程照常生效，最多 128 个进程、1 GiB 私有内存、不限 CPU 时间（`--max-cpu 0`）、nice 10。`--net` 按服务器的代理模式决定（§8）。没有启动器或 Landlock，或在其他系统上，服务器像以前一样不受隔离地运行。
- **每次调用前询问**（`options_json` 中的 `askTools`，自 `v0.6.22` 起，无需迁移）。列表里的工具会被提供，并附说明：每次调用都要等待批准；调用会冻结参数、发出审批卡片（§12）并返回 `awaiting_approval`。批准者是运维方，而不只是能调用该工具的人：仅限所有者私聊、`system` 或破坏性的工具由所有者批准；在群里授予 `mod` 的服务器由该群管理员（或所有者）批准；其他情况都由所有者批准。批准时会再次检查服务器、工具策略和批准者是否仍然允许，然后执行一次调用并发出脱敏后的结果。`askTools` 里的破坏性工具仍需要高风险开关和仅限所有者私聊；无人值守的运行会得到 `MCP_UNATTENDED_REFUSAL`。通过 `POST|PATCH /api/mcp/servers`（`askTools`）设置；自 `v0.6.23` 起控制台为每个工具提供**运行前询问**开关，把破坏性工具设为询问前会先确认，同一台服务器的列表一次只保存一份。
- 工具只有在没有被关闭且已获批准时才会注册：服务器标为只读的工具，必须在只读列表（`allowedReadTools`）中，或来自运维人员标为 `trusted` 的服务器，因为服务器自己的标注只是声明，不是批准；其他工具必须在写入白名单中；破坏性工具还必须在破坏性白名单中、高风险开关已打开且服务器仅限所有者私聊。在有只读批准之前保存的服务器会保留它原有的只读工具。会话中断（stdio 退出、SSE 或 HTTP 失败）时显示为错误，其工具被撤下，并以 5 秒到 5 分钟的退避重新连接。响应有大小上限，并清除服务器自身的凭据；远端内容一律视为不可信。HTTP 传输使用经 SSRF 检查的地址和路由策略，除非明确允许私有网络。
- **通知**（自 `v0.6.5` 起）。服务器发来的带 `method`、不带 `id` 的消息会交给客户端：stdio 和旧版 SSE 上无论出现在哪里都会交付；Streamable HTTP 上交付 POST 响应事件流中的通知，以及独立 `GET` 事件流上的通知。只有当 `initialize` 结果声明 `capabilities.tools.listChanged: true` 时才打开这条流，它使用与 POST 相同的固定地址、代理路由、保险箱凭据、`Mcp-Session-Id` 和协议版本请求头；它是尽力而为的（`405`/`404` 或任何失败都表示没有这条流，绝不会结束会话），同一会话内不会重新打开，忽略服务器发来的请求，会话关闭时中止。只依据方法名行事；通知内容绝不会进入提示词、工具结果，也不会以高于 debug 的级别写入日志。客户端的 `initialize` 不声明任何能力（没有 roots、sampling 或 elicitation）。
- **`notifications/tools/list_changed`** 会在当前会话上重新列出工具，并按上面的开关注册：消失的工具被撤下，新工具只有在已获批准时才会提供（不是 `trusted` 的服务器新增的工具要等运维人员批准，和手动同步之后一样）。收到通知 1 秒后开始刷新，每个服务器每 10 秒最多刷新一次；期间收到的通知合并为一次随后的刷新。刷新失败时保留之前已注册的工具。
- **资源**（只读，自 `v0.6.5` 起）。`McpClient.listResources` 分页读取 `resources/list`（最多 500 条、20 页；被截断或含有格式错误条目的列表报告为不完整），`readResource` 调用 `resources/read`（文本原样返回，`blob` 做 base64 解码，每个资源合计最多 5 MiB，这个调用的单条消息最多 8 MiB），并且只对 `initialize` 结果声明了 `capabilities.resources` 的服务器使用。不使用 `resources/subscribe`，也不使用模板。资源只由知识库来源 **MCP 资源**（§9.10）读取，且只读取开启了 `resources` 的服务器；它们不会以其他方式进入工具或提示词。
- REST：`GET /api/mcp/transports`、`GET|POST /api/mcp/servers`、`GET|PATCH|DELETE /api/mcp/servers/:id`（请求体可以带 `resources`）、`POST /api/mcp/servers/:id/sync|test`、`PUT /api/mcp/servers/:id/tools/:tool`（`{ enabled?, read?, write?, destructive? }`）。

---

## 12. 功能

- **入群验证**（`src/features/verify.ts`、`verify-pool.ts`）：直接入群的成员被限制并在会话中出题；入群申请在私聊中出题，答对后批准。题目来自 `guard` 槽位写出的题库（`VerifyPool`；保存在 `kv_settings` 的 `verify_library` 下，每种语言一份）：一道题留在题库里，按随机顺序反复使用（不会出现在最近问过的十道题里），用满 25 次才会写一道新的来替换，所以题库写满之后不消耗 Token。每种语言默认保留 30 道；仅所有者可用的 `sys_verify_questions`（只在所有者本人发起的那一轮里可用，私聊和群里都行，定时任务、目标唤醒和后台任务里没有；只返回数量和时间，从不返回题目或答案；在群里要求出的题按所有者私聊计费）可以查看题库、追加题目（每种语言最多 200 道）或替换用得最多的题目；后台显示同样的数量，带**生成**和**轮换**（`/api/verification/pool`）。在群里，所有者那一轮的提示会用一行说明哪些工具只在私聊里可用，让模型直说，而不是想办法绕过去。没有配置 guard 模型或题库为空时使用参数化的本地题库。答错两次或超时（每个会话 10–3 600 秒）即移出或拒绝。待验证记录在重启后保留。
- **群管理**（`src/tools/mod.ts`）：`mod_restrict`（禁言 / 解除）、`mod_kick_ban`（移出、封禁、解封）、`mod_delete_batch`（目标最近 10 分钟的消息）、`mod_pass_verify`、`mod_config_chat`；锁群通过 `mod_curfew` 任务实现。支持按回复识别目标；从不处置所有者、机器人和会话管理员。
- **自助群管理**（`src/tools/self.ts` 里的 `self_mute`）：唯一不需要 `mod` 的群管理操作。群通过一个上限来开启（`chat_configs.agent_config_json` 里的 `selfMuteMaxSec`：0 为关闭，也是默认值；最大 86 400 秒），由版主通过 `mod_config_chat` 或控制台的**会话设置**抽屉设置。这个工具没有目标参数：它在可信的群里禁言本轮可信的说话者（`ToolContext.caller.id`），最短 30 秒，最长为群的上限（更长的请求会被缩短，结果里会说明）。只有持有 `chat` 的调用者在自己那条消息触发的回合里才能看到它：匿名管理员（没有 ID）、定时任务、目标唤醒和后台任务都看不到。所有者、群主和群管理员会被拒绝。它不能解除禁言。自助类工具一律遵守这条规则：目标是渠道事件给出的调用者，绝不是参数。成员不需要先呼叫机器人：群消息以固定的请求短语开头（`selfRequest`），并且该操作已在本群开启时，`decideWake` 返回 `self`，任何接话方式下都一样。文本先转成 Unicode 兼容形式并去掉不可见字符再比较，最长 80 个字符；不能含 `@`，消息也不能是转发、回复别人或提到别人的。禁言、退群、删除这三类请求必须是整条消息（动作、多久或多少条、客气话）；提醒带有自由文本，所以只固定开头（可选的时间，然后是“提醒我”，被提醒的是说话者本人）。匹配本身不调用模型；它是一份说法清单，清单之外的说法仍然需要 @ 或唤醒词。随后的一轮就是这位成员的普通一轮，带着他平常的工具，所以这句话是不是请求仍由模型判断。它在失败或无话可说时按跟进处理（不发提示，也没有“思考中”占位：有文字或工具进度可显示时才出现预览），迟到的回答也不会把这位成员期间用掉的跟进次数还回去。
- **审批门**（`src/agent/approvals.ts` 中的 `ApprovalService`，自 `v0.6.22` 起）。有些操作不会在被请求时直接执行：服务器 `askTools` 列表里的 MCP 工具调用（§11），以及成员转给管理员的请求（下面的 `mod_request`）。请求会以卡片形式发在会话里，带“批准”和“拒绝”两个按钮，即两个互相指向对方的持久化操作令牌（`approval:approve`、`approval:decline`，15 分钟，重启后仍在）：按下任一个都会同时撤销两个，正在决定的请求记在内存里，所以按两次也不会执行两次。谁能按会检查三次：令牌本身（它的会话和 `requiredCaps`，在 `InboundPipeline` 中）、按下者的实时权限，以及该请求类型对自身实时状态的检查。不能显示按钮的平台不会收到卡片，也不会执行任何操作。操作用请求时冻结的参数执行一次；随后卡片会被修改（不能编辑消息的平台改为回复）为谁做了决定和结果，经过脱敏和截断。发起请求的那一轮对话不会继续。无人值守的工作（定时任务、目标、后台任务、事件）从不发出请求：在那里调用 `askTools` 工具会以无人值守拒绝失败，也不会提供 `mod_request`。
- **待处理的请求**（自 `v0.6.23` 起）。重启后，`ApprovalService.listPending` 根据持久化的按钮重建未决请求，每项列为 `{ approvalId, kind, scopeKey, requesterId, requesterName, summary, createdAt, expiresAt }`，已脱敏、去掉标记（接口把名称截到 200 个字符、摘要截到 600 个字符）：从不包括按钮令牌或冻结的参数。`cancel` 关闭一个请求而不执行它，并在同一个事务里撤销两个按钮（正在被决定时返回 `false`）。控制台通过 `GET /api/approvals` 读取，通过 `POST /api/approvals/<id>/cancel` 关闭（以 `console` 的身份；ID 格式错误返回 `400`，不在列表里返回 `404`，正在被决定时返回 `409 APPROVAL_BUSY`，没有审批门时返回 `409 APPROVALS_UNAVAILABLE`）；服务把实时的 `ApprovalService` 接入控制台。
- **转给管理员的请求**（`src/tools/approvals.ts` 中的 `mod_request`，AD-6，自 `v0.6.22` 起）。在开启了此功能的群里（会话 Agent 设置中的 `allowModRequests`，默认关闭，由管理员用 `mod_config_chat` 开关），可以和机器人对话、但在那里没有 `mod` 的成员，可以在实时对话中、在支持按钮的平台上请求四种操作之一：置顶或取消置顶一条消息、删除最多五条消息，或禁言一名成员 60–3 600 秒（默认 600；不能是自己，禁言自己请用开放了的 `self_mute`）。每位成员在每个会话里 10 分钟内最多三次请求。请求时和批准时都会检查目标（`assertModeratable`：绝不能是所有者、管理员或机器人）。只有在那里拥有 `mod` 的人能批准，提出请求的成员本人除非是所有者否则不能批准；操作以批准者的身份通过 `mod_pin_message`、`mod_delete_batch` 或 `mod_restrict` 执行，受批准者自己实时的有限 `mod` 工具和上限约束。批准时会再次检查 `allowModRequests`，所以关闭它会让待处理的卡片失效。每个批准的操作都是一条写明批准者和请求者的 `moderation_actions` 记录；一条都没删掉或只删掉一部分的删除会记录并显示为失败，并带上数量。成员不会因此获得任何管理权限。
- **新成员发言广告审查**（`SpamReview`）。只有控制台能通过群的 `PUT /api/chats/<scopeKey>/verification` 设置 `verify_config_json` 中的 `spamReview`（默认 `off`，可选 `log`、`delete`、`ban`）。计入现有历史，执行固定群规则前每人最多登记三个消息 ID。固定规则优先。其余候选消息无需对话权限或唤醒，在后台用 `guard`（未配置时用 `chat`）审查，受日常预算约束，不提供工具。严格解析结果，置信度至少 0.95 才按选定模式处理。对象只能取自原事件，执行前检查成员身份、所有者豁免和配置修订号。自动处置要求通道支持资料查询。删帖成功后才能封禁。结果写入 `moderation_actions`，不保存正文和资料内容，不写规则或经验。
- **群规则**（`src/features/group-rules.ts` 里的 `GroupRuleEngine`，DU-92）：群对每条消息执行、不需要模型的规则。一个群的规则是 `chat_configs.rules_json` 里的一个对象，按字段读取（读不出来的字段视为关闭），每条规则默认关闭，只能由控制台写入（`GET` / `PUT /api/chats/<scopeKey>/rules`，严格校验，只限群）；没有工具能改，`mod_config_chat` 不认识它们，学到的东西也碰不到它们。规则包括：防刷屏（同一成员在 `seconds` 秒内发到第 `messages` 条：禁言 `muteMin` 分钟，可选删除这些消息），限制链接（检查正文和 `InboundMessage.links` 前 50 个目标，包括隐藏链接，DU-105）、转发、贴纸、图片视频文件和发给其他机器人的命令，敏感词（按 Unicode 兼容形式和小写比较；只含 ASCII 字母数字的词按整词匹配，其他内容出现在文本任何位置都算），欢迎语（`{name}` 和 `{group}` 作为文本转义后填入；有入群验证时在通过之后发送，防突袭期间不发，同一成员在同一个群十分钟内最多一次，可在 `deleteAfterMin` 分钟后删除），`noticeDeleteAfterSec`（规则自己的通知，以及发言太快和本群未开放的提示），`callAdmins`（成员发 `@admin` / `@admins` 时按 `AdminCache` 提到各位管理员，每个群 5 分钟最多一次），防突袭（`seconds` 秒内 `joins` 人入群：这些人和之后 `muteMin` 分钟内入群的人都被禁言到结束，正在答入群验证的新人除外，由验证继续限制，通过后两者一起解除；验证结束的新人按那一刻仍在持续的防突袭禁言到结束；剩余不到 30 秒的禁言不发送，因为 Telegram 会把这样的截止时间当作永久；计数不等待任何东西，只保存在内存里），以及驱动报告了相应内容时（SDK `2.3.0`）：删除选定种类的服务消息（`InboundService`，不保存，也不唤醒机器人），以既不是本群也不是关联频道的会话身份发的消息（`InboundSender.kind` 为 `chat` 且没有 `linkedChannel`：删除，或删除并通过 `moderation.banSenderChat` 封禁那个会话；只对实现了 `banSenderChat` 的驱动生效，这样的驱动也会报告 `linkedChannel`），以及取消置顶关联频道自动转发的帖子（`automaticForward`，`moderation.unpin`）。**处置谁**由代码决定：从不处置该实例的所有者、匿名管理员或机器人；平台确认的 `anonymous_member`（DU-107） 只删违规消息，不禁言或封禁，标识仅用于防刷屏分组。对普通账号，只有当实时的 `getMember` 状态表明某个成员既不是群主也不是管理员，或者没有这个状态而 `AdminCache.knownAdmin` 能列出管理员且他不在其中时，才处置他；两者都给不出答案时什么都不做，记录为 `skipped`。**在入站流程中的位置**：消息保存、观察者拿到副本之后，`inspect` 同步判断；对需要删除消息或禁言发送者的命中（内容限制、敏感词、防刷屏），`enforce` 最多等 2 秒确认发送者的身份（同一群同一成员的结果沿用 60 秒），确认是普通成员后，这条消息不唤醒机器人，并关闭该成员的跟进窗口。删除（随后从 `messages` 里去掉已删除的消息）、禁言和通知都在后台执行，所以逐条投递事件的通道不会被拖住；`@admin`、以会话身份发言和取消置顶也一样。每次处置都是一条 `moderation_actions` 记录（结果为 `done`、`failed` 或 `skipped`，脱敏后的说明最多 128 个字符，失败时还有脱敏后的错误，保留 30 天）；版主用 `mod_rule_log` 读取本群的记录（只读，作为不可信数据呈现，只限可信的当前会话），运营者在 **权限与入群验证 → 规则记录** 查看（`GET /api/chats/<scopeKey>/moderation`）。稍后删除（欢迎语、通知）是一条 `scheduled_deletions`，由任务执行器每 10 秒清扫一次；记录在尝试之后才删除，通道没有运行时推迟 60 秒，提出删除超过两天的记录直接放弃。规则不授予任何东西，也从不由模型决定；驱动没有 `moderation` 时控制台会说明，需要它的规则什么都不做。
- **摘要**（`src/features/digest.ts`）：按话题分组总结群组或频道某个时间窗口的消息，长窗口分块总结再合并；平台支持时附原消息链接。
- **网页阅读与搜索**（`src/web/`）：`web_fetch_clean`（公开网页的正文分页返回、链接和图片地址，RSS / Atom / RDF，X/Twitter 帖子）、`web_search`（§10.9）和 `web_inspect_images`（每次最多四张图片交给视觉模型）。
- **上手引导与健康提示**（`src/auth/chat-access.ts`、`src/agent/access-guide.ts`、`src/features/health.ts`）：概览清单有 **决定谁可以和机器人对话**（每个群一个选择；机器人所在的群都已选择时算完成）和 **发送一条测试消息**（发给每位所有者的私聊）两步；开放对话引导和“加入群”通知见 §6.6。健康提示显示在概览上，并以 `hints`（英文句子）出现在 `sys_status` 里：`access_closed`（机器人在群里、没有一个群对成员或管理员开放，并且其中至少有一个还没做出选择；所有者选择保持关闭的群不算）、digest_unset（设置了对话模型，但 `digest` 槽位没有模型）、`search_off`（搜索关闭，或开启但无法运行）和 channel_problem（某个驱动报告了设置问题，§6.1）。自 `v0.6.20` 起，`ChannelState` 新增 `reconnecting`（与 `awaiting_qr`、`error` 一样优先于 `running` 显示），已启用但正在重连或出错、又没有报告问题的实例会得到脱敏的 channel_problem 提示；提示还包括 `model_cooling`（主槽位的模型冷却超过 30 分钟；已过滤失效的冷却记录）、`stale_override`、`slot_kind_mismatch`、plugin_hooks_degraded、`vault_consumers_issue`，以及带 `pausedFailed` 的 `jobs_attention`。自 `v0.6.21` 起，保存的通道状态带有 `since`，即同一状态连续上报的起点，而 `at` 随每次上报更新；概览带上每个通道的实时状态，正在重连的通道不再算作运行中；只有本进程运行着它的驱动、且状态从 `since` 算起超过宽限期时，正在重连的通道才算问题。
- **健康提示与群权限（DU-42、DU-106）。** 服务端按提示 ID 在 SQLite 中保存关闭状态，控制台可恢复。群规则接口返回 `channel.moderation`、`botStatus`（管理员、成员、非成员或未知）和 `recentFailures`。24 小时内至少失败三次且最近一次仍失败时可触发 `rules_failing`。
- **调度器**（`src/scheduler/`）：持久化 `croner` 任务 `digest`、`web_push`、`mod_curfew`（权限快照与恢复）、`active_chat`（遵守静默时段）、`agent`（冻结的安全工具子集，绝不含 `job_manage`、`acl_*`、`sys_*`；自 `v0.6.20` 起，创建时没有明确给出 `tools` 的任务还会去掉 `src/tools/jobs.ts` 里的高权限 `OPT_IN_JOB_TOOLS`（`mod_*`、`tg_manage_*`、`tg_ban_*`、`tg_set_chat_permissions`、`sandbox_exec`、`sandbox_job_start`、`skill_create`、`skill_update`、`kb_share`、`memory_delete`、`goal_manage`、`schedule_followup`、`spawn_background_task`），持有这些权限的创建者只能在 `tools` 或 `requires` 里点名加入）和 `playbook`。非所有者在拥有 `task` 的作用域内最多五个任务；每次运行都重新核对创建者当前权限；连续失败五次（或遇到永久性错误）即暂停并通知所有者。
  - **宵禁锁记录**：每个群在任务状态里只有一份锁记录（`state.saved`，即锁定群时平台返回的内容），由一个宵禁持有；不做迁移。已被锁定的群，第二个宵禁绝不再锁一次（它的快照就是禁言后的状态），而是接管这份记录（`curfewStep`），无论哪个宵禁解除锁定，恢复的都是第一次锁定之前的权限。一个宵禁结束时，如果同一个群还有另一个已启用的宵禁正处在自己的时间段内，且它的创建者仍有权锁群，就把记录交给它而不是解除锁定（`curfewHeir`）。每次运行都在这个群的轮次内重新读取任务：等待期间被删除、暂停或移走的宵禁不会碰任何记录；`remove` / `update` 会先等正在进行的运行结束，再解除锁定。平台拒绝的解除会在 1、5、15 分钟后重试，之后每 60 分钟一次（`CURFEW_RETRY_DELAYS_MS`、`JobScheduler.retryUnlocks`，每分钟检查一次，启动时也检查一次，因此重启后能找到仍持有锁的已暂停宵禁）。该通道实例的所有者在同一把锁第一次失败时收到一条私聊通知（`jobs.curfew.unlockFailed`）；被拒绝的解除不计入自动暂停（一小时的故障不应让一个群失去每晚的宵禁），同一次锁定也不再发第二条通知。`JobScheduler.remove` 和 `update` 会再尝试解除一次，仍失败则拒绝（`CurfewLockedError`）删除仍锁着群的宵禁，或修改它的群和时间；仍可暂停，清除已离开的聊天不受影响。
  - **被重启打断的一次性任务**（DU-62；指有运行时间、没有 cron 表达式的任务，不含宵禁和冷场检查）：保持至多一次。运行前，任务状态里写入 `runStartedAt`，并保存一条类型为 `scheduled_job` 的 `durable_tasks` 记录（`sj-<jobId>-<start>`；负载只有 `{ jobId }`，另有创建者 ID 和其是否为所有者，不保存能力）。运行自行结束时，标记被移除，记录被关闭（`done`、`failed`，模板或聊天已消失时为 `cancelled`）。服务在运行中途停止时，任务照旧被关闭，记录保持打开；如果进程没有正常停止就退出，下次启动会发现这个标记，以错误“执行到一半时服务重启，没有再次执行”关闭任务，并且不运行它。已关闭的任务不带标记，所以仍可以改到新的时间；运行中被修改或移动的任务保留这次运行的标记。随后 `TaskRecovery` 在该任务所在的会话里发出与被打断的后台任务相同的通知，带一个绑定到创建者的**重新运行**按钮（在控制台里创建的任务没有按钮）。按下时重新核对创建者当前的权限（在那里拥有 `chat` 和 `task`，或仍是所有者；当时是所有者而现在不是的会被拒绝），然后调用 `JobScheduler.rerunOneShot`，仅当同一个已保存的任务已关闭且没有在运行时，才把它运行一次；该次运行像每次运行一样按任务类型检查创建者的能力，第二次按下不会有任何动作。不做迁移。
  - **定时运行的完整性**（DU-108 至 DU-114，数据库 `v14`）。*在哪里运行、发到哪里。* 智能体任务的 `scope_key` 是它**运行**的地方（它的工具、记忆和工作区，以及创建者在那里的权限；人设取发往的会话）；`delivery_scope_key` 是结果**发往**的地方（为空：原地）。创建任务时两者是同一处，除非给出 `runIn`；`job_manage update` 带 `target` 只改发往的地方，带 `runIn` 只改运行的地方（会重新规划工具并报告变化）。发往别处只限所有者，且只能在同一个通道实例内；任务只能在创建者本人的私聊里运行，不能在别人的私聊里（另一位所有者的也不行；设定时和每次运行前都会检查，服务已不认识运行的会话时任务暂停）。只有任务的创建者或所有者可以改变任务做什么，或手动启动智能体任务（`job_manage` 的 `update`、`run_now`）：任务以创建者的权限运行，所以那里其他可以管理任务的人只能暂停、恢复或删除它，并且只有在当前会话就是那个地方时，才能看到它在哪里运行、发往哪里、保存的错误、必需工具的参数和失败通知发往哪里。改发往的地方从不改变工具列表、工作区或记忆；改运行的地方也绝不会自动扩大工具：在那里不能用的工具会被去掉并报告，工具只有在创建者或所有者明确点名（`tools`）时才会加入。每次运行都会重新检查两处：创建者在运行处的权限（与以前一样），以及对发往的地方，创建者仍是该实例的所有者、会话已知、通道在运行、机器人仍在会话中、在频道中仍可发帖；权限没了、创建者已不再是所有者，或服务已不认识目标会话时会暂停任务（`JobPermanentError`）；通道没在运行、机器人已离开会话或在频道中不能发帖时，这次运行在调用任何模型之前失败（`delivery_unavailable`），并计入自动暂停。运行的提示词会写明两处，并告诉模型它的回复会原样发出。成员绝不会在所有者的工作区运行：沙盒工具跟随运行的地方，而不是发往的地方。*剩余限制：*运行时在运行处读到的内容可能出现在发往别处的结果里；这是创建者（所有者）的选择，控制台会同时显示两处。
  - *必需工具*（`requires_json`，最多 8 个 `{tool, args?}`）。由创建者声明（`job_manage` 的 `requires`、控制台），绝不靠推断：检查可以从指令的措辞（文件路径、网址）推测出一个依赖并标为推断，但不会据此授予或要求任何东西。创建、修改、迁移和每次运行都会检查每个必需工具在运行处是否可用；缺少时这次运行在调用任何模型之前就以 `missing_dependency` 结束，并给出原因（`missing`、`notInJob`、`scope`、`permission`、`sandbox`、`unavailable`）和该怎么改。只有参数相符且成功的调用才算完成了这项要求，模型怎么说不算数。纯文本任务什么也不用声明，行为与以前相同。
  - *指定技能*（DU-13，自 `v0.6.23` 起，`params_json.skills`，仅限智能体任务，无需迁移）。`job_manage` 的 `skills` 最多指定五个不重复的技能 ID（`[]` 清空）。创建、修改时以及每次运行之前，都会在任务运行的会话里检查它们（`checkRunSkills`）：技能已不存在或在那里被停用时，这次运行在任何模型调用之前以 `missing_dependency` 结束。指定技能需要任务冻结的工具列表里有 `skill_read`，只有创建者或所有者可以加上它。运行时会被要求先读每个指定的技能；技能不授予任何东西。
  - *运行怎样结束*（`task_runs.status` 为 `success` / `skipped` / `failed` / `uncertain`，以及 `outcome`、`detail_json`）。完成：`done`（回复已发出）、`done_by_tools`（它自己的工具已经发布或改动了东西，然后回答 `[SKIP]` 或什么也没说；或者它的某个工具已经在结果发往的地方发了一条文字消息：回复不会再发一次；工具在那里发的图片、文件或投票不算）、`skipped`（没有可发的，也没做什么）。未完成（`src/scheduler/completion.ts` 的 `RUN_FAILURE_CODES`）：`missing_dependency`、`required_step_missing`（某个必需工具从未被调用）、`required_step_failed`（调用了但失败）、`model_reported_failure`（回复以 `[FAIL]` 开头；后面的话脱敏并截到 300 字符后保存，只用于发给创建者的私下通知）、`model_unsuitable`（任务需要工具，但模型及其备用模型都不能接受工具）、`model_error`、`timeout`、`delivery_unavailable`、`delivery_failed`（发送前就被拒绝）和 `delivery_uncertain`（超时、连接中断或长消息只发出了一部分，无论是运行本身还是它的某个工具发往结果目标的：可能已经到达；状态 `uncertain`）。失败从不靠回复里的关键词判断；零次工具调用只有在任务声明了必需工具时才算失败；运行中出错后又恢复的工具调用不算失败。记录里保存运行和发往的地方、哪些要求已完成、失败之前可能已经改动过东西的工具，以及通知状态；结论的依据写进这次运行的工具记录。预算用尽仍按原来的方式结束运行。计数器、自动暂停和学习只把 `done`、`done_by_tools` 和 `skipped` 当作成功；什么都不会自动重试，不确定的运行绝不会再发一次；当上次运行的结果可能已经在目标里（`mayHavePosted`：不确定的运行，或某个工具已发往结果目标之后才失败的运行）时，**立即运行**（`run_now`、控制台）需要确认（`confirm`，`409 RUN_UNCERTAIN`）。在聊天里，这个确认是模型传的参数，所以依靠的是创建者在那一轮里的话，而不是代码。投递是每次运行最多一次，而不是恰好一次：超时的发送可能已经到达。
  - *`job_finish`*（`src/tools/job-finish.ts`）：智能体任务的运行、目标唤醒和后台任务把这个工具加到各自的运行器里（`withJobFinish`），绑定该次运行的 `RunCompletion`；它从不注册到 `ToolExecutor`（执行器保留了这个名字），所以对话回合看不到它，任务的 `tools` 也不能列出它。带原因的 `fail` 不论回复如何都记为 `model_reported_failure`，一旦记下就不会被改掉；`skip` 走 `[SKIP]` 的路径（什么都不发；运行自己的工具发过或改过东西时记为 `done_by_tools`）；`done` 发送回复，没有回复时发送它的 `summary`。必需工具、`toolsDropped` 和不确定的发送照旧先检查，所以 `done` 或 `skip` 绕不过它们；这次调用本身不算工具调用或副作用，也不满足任何必需工具。`detail_json.finish` 记下声明的结果。不调用时完全由标记决定，和以前一样。
  - **原生工具投递（BUG-11、DU-118b）。** SDK `2.4.0` 的 `ChannelToolResult` 把回执和模型数据分开。定时任务收到目标会话的文字发送成功回执后跳过最终回复。目标投递为 `uncertain` 时中止后续工具调用，避免重复发帖。
  - *失败通知*（`failure_scope_key`）。创建者会在连续失败的第一次和每次不确定的运行时收到私下通知：默认发到他自己在该实例上的私聊（所有者：机器人有这个私聊就发到那里，否则发到每位所有者的私聊；成员：只有机器人已经和他私聊过时才发）；控制台创建的任务通知每位所有者。所有者可以选择同一实例上某位所有者的私聊或一个群组，或选 `off`（只记在控制台）；频道或别人的私聊永远不会是通知目标，选定的地方没了就回到默认（清理那个会话时也会清掉这项设置）。不确定的运行之后的第一次失败同样会通知；成员的任务被暂停时，他会私下收到附原因的通知。模型说的话和改动过东西的工具只出现在私聊里。通知只发一次，从不重试，也不会通过另一条通知报告发送失败；导致任务暂停的那次运行不发这条通知（暂停通知已经说明）。摘要、`web_push` 和 `active_chat` 任务得到同样的通知；宵禁保留自己的通知。
  - *检查与修复*（`JobReviewer`，`src/scheduler/review.ts`）。`job_manage check`、`GET /api/jobs/review` 和 `GET /api/jobs/<id>/review` 读取任务并列出发现（权限已失去、发往的地方未知或不可用、工具缺失或被隐藏、推断出的输入无法读取、上次运行失败或不确定），推断出的发现都有标记。检查不改动任何东西。在修复安全的地方，它会提出一个方案：加上创建者在运行处可以使用的工具，或对所有者的任务，改到所有者私聊中运行而保持发往原处。方案会展示改动；`POST /api/jobs/<id>/repair` 只在带上检查时任务的指纹时才应用（任务之后改过则 `409`），把之前的形态保存在 `state.lastRepair`，任务仍保持修复后的样子时，`POST /api/jobs/<id>/undo-repair` 可以还原。仪表盘提示 `jobs_attention` 统计上次运行失败或不确定的任务。
- **Playbook 与模板**（`src/playbooks/`）：Playbook 来自插件（`definePlaybook`）。一次运行包括采集（只读连接器、完整分页、明确的覆盖缺口）→ 可选的 `planner` 只读工具研判 → 渲染投递 → 仅在投递成功后**原子提交** `task_states`；任何错误或截断都保留上一基线，并记录一条失败的 `task_runs`。已注册的 Playbook 是模板；任务通过 `job_manage` 或 `POST /api/jobs` 创建，两条路径共享参数、凭据和时间表校验。
- **只读连接器**（`src/connectors/`）：`ReadOnlyHttpClient`（只允许 `GET` / `HEAD` 和 GraphQL `query`，其他一律抛出 `ReadOnlyViolationError`）、`GitHubReadOnlyClient`、`AdvisoryLookupClient`（GHSA、OSV、NVD、CISA KEV）。
- **格式化**（`src/format/`；面向模型的 `FORMAT_RULES` 位于 `src/llm/prompts.ts`，会教模型使用 `||剧透||`、`<tg-time>` 和 `:::details`，并指向 `chat_react`、`chat_send_poll` 和 `sandbox_send_file`）：零依赖的 GFM 子集 Markdown AST，按通道格式编译；按 CJK 显示宽度排版的表格（宽度不超过 52 列时是对齐的网格；更宽时每行一张卡片，表格有三列以上且单元格较长时，每个值单独一行并带上列名；超过 20 行时摘要加附件；没写分隔行的表格，只要表头后面至少有两行、每行都是相同的三个以上单元格（每行都用竖线包住时两个即可），仍按表格处理）；用于流式预览的 `DraftStreamer`；`ActionTokenStore`（持久化的 `act:<id>` 令牌，每次点击都重新核对作用域、能力和用户）。

---

## 13. Web 管理后台（`src/web-admin/`、`web-admin/`）

- **始终开启。** 监听 `ADMIN_WEB_BIND:ADMIN_WEB_PORT`；非回环地址需要 `ADMIN_WEB_TRUST_PROXY_BIND=true`。严格 CSP（`script-src 'self'`），没有外部 URL；接口请求体不超过 64 KiB（保存技能的 `POST /api/skills` 和 `PUT|PATCH /api/skills/:id` 约 1.9 MiB：`SKILL.md` 及其文件，含 JSON 转义），插件上传约 8 MiB。
- **前端包。** `web-admin/`（Svelte 5 + Vite）由 `pnpm run build:ui` 构建为一个 HTML、一个样式表、一个脚本和网站图标，嵌入为 `src/web-admin/assets.generated.ts`（不纳入 Git）。不使用 `{@html}`、内联样式、外部 URL 或字符串加载代码；`test/web-admin.test.ts` 会扫描源码和产物。
- **分区**（哈希路由）：`#/dashboard`、`#/channels`、`#/models`、`#/agent[/persona|skills|memory|learning|rbac]`、`#/extensions[/market|installed|mcp]`、`#/automation[/jobs|goals|tasks]`、`#/system[/account|vault|network|general|search|sandbox]`。列表在抽屉中编辑；实时日志终端停靠在每个页面底部。
- **外观与语言。** `data-theme`（明亮、暗色、跟随系统）和 `data-accent`（六种强调色）保存在浏览器本地；中英文词典位于 `web-admin/src/lib/i18n/`，由 `test/web-admin-i18n.test.ts` 保证同步（英文复数写作 `"{n} item|{n} items"`）。
- **设计与客户端状态。** `web-admin/src/lib/styles.css` 把 Radix UI Colors v3.0.0 的 12 级明暗色阶映射到语义变量。字号限于 `12 / 14 / 20px`，细边框为 `0.5px`，相邻信息用间距或本地化标点分隔，不用中点。按 [WCAG 文字对比度](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) 计算，第 9 级实色配白字时，蓝色为 3.26:1、翡翠色（jade）为 3.15:1、紫色为 5.39:1、玫红色（crimson）为 3.85:1、红色为 3.91:1、草绿色为 3.03:1，只有紫色达到普通文字的 4.5:1 门槛。琥珀色配 `#21201c` 为 10.33:1。灰色主题用第 12 级底色配第 1 级文字，明暗模式分别为 15.98:1 和 16.25:1。`web-admin/src/lib/` 的 17 个纯 TypeScript 模块不使用 Svelte rune，负责会话、导航、轮询、撤销等状态转换，组件负责渲染和执行副作用。
- **错误与未保存的修改。** 请求内容不合法时返回 `400 { "error", "code": "INVALID_INPUT", "field" }`，`field` 是第一个问题字段的路径（以点分隔）；意外故障返回 `500` 并带 `"code": "INTERNAL"`。后台按界面语言显示已知错误码，字段错误显示在对应字段下方。抽屉或编辑器里有未保存的修改时，按 Escape、点击遮罩、切换分区或标签页、退出登录或关闭页面前都会先确认；保存过程中抽屉不能关闭。
- **表单中的凭据。** 表单从不读取凭据：凭据字段保存的是保险箱凭据名；保存时要么创建凭据（`POST /api/secrets`，带 `kind`、`value`、`allowedConsumers`），要么把使用方加到已有凭据上。
- **两步验证设置。** `otpauth://` URI 由零依赖编码器（`web-admin/src/lib/qr.ts`）绘制为内联 SVG 二维码。
- **权限与沙盒面板。** RBAC 矩阵（**智能体 → 权限**）在“对话、管理、任务、授权”旁新增“代码”列。**系统 → 通用**里有沙盒面板：自由度预设（`sandboxMode`）、最长 600 秒的所有者超时、成员配额（`sandboxCodeTimeoutSec`、`sandboxCodeMaxOutputBytes`、`sandboxCodeAllowNetwork`、`sandboxCodeAllowedHosts`）、仅所有者可用的 `/workspace` 挂载开关和工作区重置；`PUT /api/settings` 会校验每个字段。
- **自动化标签页。** **定时任务**（模板、试跑、历史：`GET /api/jobs` 按 `usage_events.job_id` 给出每个任务的 `spend7d`，`GET /api/jobs/:id/runs` 返回各类任务的 `task_runs` 和每次运行的 Token 与费用，`PATCH /api/jobs/:id` 接受 `params`，或 `title` 加上智能体任务的 `instruction`，`DELETE /api/jobs/:id` 删除任务并停止正在进行的运行；对智能体任务，`PATCH` 还接受 `{ deliveryScopeKey, failureScopeKey, requires }`（发往别处只限所有者创建的任务）；每个任务带 `lastRun` 和 `lastRepair`，每次运行带 `outcome`、`detail` 和工具记录（`audit`）；不确定的运行之后，`POST /api/jobs/:id/run` 需要 `confirm`；`GET /api/jobs/review`、`GET /api/jobs/:id/review`、`POST /api/jobs/:id/repair` 和 `POST /api/jobs/:id/undo-repair` 提供检查；任务仍按创建者的能力运行，在后台改过的指令在运行时算作创建者的请求：这类运行能学到什么仍按创建者判定，并一律待批）、**长期目标**（`GET|POST /api/goals`、`GET|PATCH|DELETE /api/goals/:id`、`POST /api/goals/:id/run`、`GET /api/goals/:id/runs`：创建、查看并编辑目标描述、完成标准、心跳、事件触发、状态和 `state_md` 笔记，立即运行、暂停与恢复、删除、运行记录；有目标运行时自动轮询）和 **后台任务**（`GET /api/background-tasks`、`POST /api/background-tasks/:id/cancel`：状态、已用时、步骤列表、结果或错误、取消；有任务排队或运行时每隔几秒轮询）。在这里创建的目标以 `ADMIN_ACTOR` 的所有者权限运行。
- **上下文与会话记录。** **系统与安全 → 通用 → 预算与时限**中有上下文预算预设和单次回复时限；会话自己的预设在**智能体与权限 → 记忆与会话**中设置（`GET|PUT /api/chats/<scopeKey>/context` → `{ scopeKey, contextBudget, effective, budgetTokens }`，`null` 表示跟随全局设置）。模型表单可编辑 `contextWindow` 和 `maxOutputTokens`（`POST /api/providers/<id>/models`；列表会为上游模型返回这两项，并为没有这两项的已保存模型回填），并显示学到的 `tokenRatio`。会话记录视图读取 `GET /api/sessions`（§6.7）；每一轮都带它的工具记录（`toolAudit`，§6.9）。
- **备用链路与出口测试。** **模型 → 备用链路**编辑模式；手动模式下 `PUT /api/llm/fallback` 接受 `chain`：1–5 个不重复、供应商已启用的 `{ providerId, modelId }` 有序列表（单个 `providerId` / `modelId` 的写法仍然可用）；手动链路里新加入的模型会被探测，探测失败返回 `400` 并指出是哪个模型。**系统与安全 → 网络出口 → 当前出口 → 测试延迟**针对已保存的设置调用 `POST /api/proxy/test`（§8）；表单有未保存的修改时，控制台会提示而不进行测试。
- **记忆、人物资料与知识库。** **智能体与权限 → 记忆与会话**有三个视图（**结构化记忆**、**知识库**、**会话记录**）。它显示一个会话的记忆及其来源和使用情况、带**恢复**的已退役记忆（**已归档 n**）、**人物资料**（`GET /api/memories/people`、`GET|DELETE /api/memories/profile?scope=<instanceId>:user:<userId>[&id=]`）、带**立即记录**的过往工作记录（**会话记录 → 工作记录**），以及知识库：带状态的文档、段落预览、向量覆盖率、重建索引、上传与网页导入、带分数的**检索测试**标签页、`global` 文档的**共享给会话**，以及会话的**回答方式**（§10.4）。`GET /api/memories/scopes` 列出会话和 `global`；个人资料列在“人物资料”之下，一个人的条目全部退役时也仍然列出。概览页按用途显示模型用量。**扩展**会把已退役的插件和技能标为**不再维护**（§9.6）。上传到 `/api/kb/import` 的文件可达 8 MiB。
- **学习。** **智能体与权限 → 学习**（`#/agent/learning`，API 见 §10.5）：**学习概况**（等待批准的内容、今天的学习额度、在用的经验，以及各学习方式和指向其设置的链接）、**学习记录**（按状态和类型筛选的条目，带来源、依据、改动前后的状态，以及**批准** / **放弃** / **撤销**）和**经验**（按作用域：在用和已退役，添加、编辑、退役、恢复）。**智能体与权限 → 学习 → 设置**包含四种学习方式、每日学习额度、每日反思和每周小结；会话自己的开关是**记忆与会话**下该会话那一行的**学习**按钮。概览页的**本周学习**卡片绘出 `GET /api/learning/overview` 的每周数据。
- **上手引导、搜索与会话设置**（自 `v0.6.3` 起）。`GET /api/onboarding` → `{ access[], hints[], testMessage: { sentAt, owners } }`；`PUT /api/onboarding/access` `{ scopeKey, access }`（`owner`、`chat_admin`、`everyone`）；`POST /api/onboarding/test-message` → `{ sent, failed[], sentAt }`（没有所有者时返回 `409 NO_OWNER`）。**系统与安全 → 联网搜索** 页面用 `GET /api/search/status` 和 `POST /api/search/test`（§10.9），配合设置 `search`。会话的**会话设置**抽屉（**智能体与权限 → 记忆与会话**）用 `GET|PUT /api/chats/<scopeKey>/conversation`（`engagement`、`followupWindowSec`、`locale`、`streaming`、`whileBusy`、`voiceReply`、`modelOverride`、`reasoningEffort`）。思考强度选择器和 `/think` 共用会话设置，`null` 恢复槽位默认值。**系统与安全 → 通用** 里有默认提示语言（`defaultLocale`）。控制台的每次调用都带 `X-Tgseek-Locale`（§6.11）。
- **运行中的插件**（自 `v0.6.4` 起）。**扩展 → 已安装**为每个插件打开一个**运行情况**抽屉：在哪里生效（默认方式、每个会话的单独选择及做出选择的人、**恢复默认**）、它带来了什么（命令及谁可以用、自带技能、导入器、搜索、事件计数）和模型额度。建议替换的条目在两个标签页里都带一个标记和指向替代项的链接。**开发模式**面板里有开关、上传地址和令牌（只显示一次），模式开启期间每个页面都保留一条横幅。**智能体与权限 → 记忆与会话 → 知识库 → 同步来源**管理同步来源，表单按导入器的结构生成；**系统与安全 → 联网搜索**提供**插件**作为后端。
- **后端加固（DU-80，WA-01 至 WA-20）。** 刷新模型列表时不会重新建出已删除的供应商行，也不会覆盖这期间的修改；供应商的地址或协议变了，旧的响应会被忽略。写入按当前记录检查：请求进行中发生的卸载或清除不会留下作用范围的决定或过时的行。删除供应商时会列出所有引用它的槽位和备用模型。文字上限按 UTF-8 字节计算；摘要和人设接口接受更大的请求体（完整的中日韩文字），其他接口仍是 64 KiB，两条插件上传路径对清单使用同一个上限。所有者 ID 只解码一次。去掉目标的心跳时，会通过共享的目标引擎清除待执行的唤醒。会话列表按最后一个事件分页；任务检查和目标列表可以翻过旧的已停用或已完成条目。按天统计的键在夏令时切换的两天各算一次；24 小时视图包含不完整的小时和空的小时（`windowStart`、`windowEnd`）。知识库同步自己掌握时限，任务检查有更长的空闲超时。慢速的日志读取者只排空有上限的队列，并释放自己的位置。被拒绝的设置写入不会改变当前的隐私集合，敏感值从六个字符起不区分大小写匹配。群管理记录的查询会拒绝无效的条数和游标。
- **控制台工作台**（自 `v0.6.22` 起，V22-3）。三个只读接口都需要管理员会话，只回答开关、状态、名称和数量：`GET /api/chats/<scopeKey>/diagnose`（机器人在一个会话里为什么可能不说话：通道状态、成员身份、访问、唤醒方式、对话模型与冷却、预算、群规则、最后一条入站消息）、`GET /api/chats/<scopeKey>/effective-permissions?userId=`（某个人在那里实际能做什么，以及每项能力来自哪条规则，基于权限检查和平台实时的成员状态）和 `GET /api/chats/<scopeKey>/recall?q=`（在该会话和全局记忆上做字面召回，经过脱敏，不改变使用次数）。`GET /api/providers` 还列出 `pluginMediaProviders`（`tts`、`stt`、`image`），**模型** 页在媒体槽位那一行选择的插件通过 `PUT /api/settings { mediaPlugins }` 保存；技能视图带有 `useCount` 和 `lastUsedAt`。**Agent → 权限** 有四个视图（访问、验证、群规则、实际权限；`?part=`）；**记忆** 默认把已退出且没有记忆的会话折叠在一个带计数的开关后面，并加入回复诊断和召回测试；**人设** 显示拼装后的提示词以及字符数和估算的 token 数；学习台账的条目会显示它的证据。
- **控制台控件**（自 `v0.6.23` 起，V23-4）。**扩展 → MCP** 为每个工具提供**运行前询问**开关（`askTools`），带“先询问”标记和“无人值守的运行不能调用这类工具”的说明；stdio 服务器带 **Landlock** / **未隔离**标记和网络路由（§11）。**自动化 → 审批**列出未决请求（类型、会话、请求者、脱敏摘要、剩余时间），可以**取消**（§12）；有请求等待时，定时任务页会提示。会话抽屉和群自助卡片提供**成员管理请求**开关（`GET|PUT /api/chats/<scopeKey>/conversation` 的 `allowModRequests`，仅限群）。**系统 → 沙盒**在成员联网开关旁编辑 `sandboxCodeAllowedHosts`，列表不生效或内核缺少 Landlock ABI 4 时给出提示；新增主机前要确认。对受限管理员，名单里没有 `mod_restrict` 或 `mod_delete_batch` 时，有效权限显示“未授予”；手动切换的沙盒分页会原地写入地址。
- **其他接口**：概览、服务商与模型、槽位（`/api/llm/slots/<slot>`，多模态槽位另有 `…/test`）、会话与入群验证、ACL 与权限检查、记忆与摘要（`GET /api/summaries?scope=<scopeKey>` 只列出一个会话的各个话题）、任务与模板（`GET /api/jobs` 同时返回 cron 计划所用的 `timeZone`；运行模板已不可用的任务时返回 `409` 和 `code: "TEMPLATE_UNAVAILABLE"`）、凭据、设置、所有者与配对码（`POST /api/owners/pairing-code`）。

### 日志（`src/logger.ts`）

标准输出为 JSON 行。每一行在脱敏凭据和服务器地址后，同时进入 500 条的环形缓冲区。`GET /api/logs/recent` 和 `GET /api/logs/stream`（Server-Sent Events，`backlog` 回放，10 秒心跳，最多 8 个流）可按最低 `level` 和 `mod`（精确或 `prefix*`）过滤。

---

## 14. 验证与发布工程

- **单元与集成测试**（`bun test`，`test/`）：仓库与迁移、认证与 TOTP、保险箱与密钥文件（POSIX 权限用例在 Windows 上跳过）、RBAC 与工具、入站管线、通道管理器与驱动、基于真实 ESM 包的插件引擎、插件市场、示例插件的 SDK 检查、MCP 传输（`SIGTERM` 宽限用例仅限 POSIX）、代理路由器、后台源码与多语言、发布说明。
- **真实进程测试**：`test/boot.test.ts`（零配置首次启动、横幅只出现一次、强制设置、重启、`--reset-admin`、`--healthcheck`）和 `test/e2e-v040.test.ts`：空数据目录启动 → 令牌 → 密码 + TOTP 设置 → 用第二因素登录 → 上传并批准官方 OneBot v11 通道插件（`test/fixtures/channel-onebot`，与市场中的包逐字节一致）→ 保险箱凭据 → 指向模拟 OneBot HTTP API 的通道实例 → 向 `/webhooks/channel/<id>` 发送签名事件（错误签名被拒）→ `/pair` → 模拟的 OpenAI 兼容服务商 → 所有者消息在会话中得到回复 → 技能 → 试验场 → `/api/logs/recent` 中不含凭据 → `SIGTERM`。
- **`test/e2e-v050.test.ts`**（v0.5 系列）：同样是真实进程，用一个像普通插件包那样上传并批准的回环通道插件，加上一个为所有模型提供脚本化回答的 OpenAI 兼容服务。流程：强制设置 → 该插件驱动的三个实例（它的原生工具只在声明了它的实例的会话中提供并路由）→ 四个多模态槽位（分配、探测、清除）→ 记忆 v4（FTS5 召回、后台向量索引、向量辅助召回）与 Markdown 知识库（工具和 `/api/kb`）→ `auto` 与 `confirm` 模式的技能进化及草稿批准 → 长期目标（由代理创建、在控制台运行、被关键词唤醒、暂停与恢复、完成、删除）→ 后台任务（聊天中启动、完成并汇报、在控制台取消）→ 语音转写、`media_generate_image`、`media_generate_speech` → `SIGTERM`。
- **`test/e2e-v060.test.ts`**（v0.6.0 Foundation）：真实进程，带回环通道插件（群消息、一个查询工具和一个慢工具）和一个报告真实 token 数的脚本化模型。检查三个英文提示词层及其顺序 → 追问直接根据会话记录回答而不再调用工具，同一个群里的另一个成员永远收不到该工具结果 → 每个会话的上下文预算被限制在模型窗口的一半 → 二十条长消息的积压在这一轮之前由 `chat` 模型压缩（没有设置 `digest` 模型）→ 被拒绝为过大的请求以一半预算重试且没有失败提示 → 一个 50 秒的工具调用：这一轮在软时限收尾，后台任务完成请求 → `/api/sessions` 中的会话队列 → `SIGTERM`。
- **`test/e2e-v061.test.ts`**（v0.6.1 分层记忆与知识库）：槽位替补、跨聊天的个人资料隐私、被取代的记忆、工作记录与 `session_search`、知识库导入、带引用的回答、严格模式和全局文档绑定。
- **`test/e2e-v062.test.ts`**（v0.6.2 学习与进化）：真实进程，带回环通道插件（表情回应事件、一个分步工具，以及一个返回恶意指令的网页工具）和一个按系统提示词区分每轮调用、学习处理、技能起草和工作记录的脚本化模型。检查所有者的纠正变成一条带台账条目的 `global` 经验，并在易变层到达下一个相似的轮次 → 成员的纠正只存为关于这位成员、只在那个群里的经验，不出现在另一位成员的轮次、另一个群、所有者的聊天和 `global` 中 → 表情回应只算回复所针对的人或所有者的，并改变经验的置信度 → 第二次相似的五步任务之后起草出技能，两条工作记录作为依据，第一次之后没有起草调用 → 撤销会停用技能并让经验退役（第二次撤销返回 `409`），恢复把经验带回来 → 网页里的指令和照抄的句子都不能成为经验 → 学习在每日额度处暂停并发出一次通知，而回复和反馈照常进行 → 每周数据 → 任何提示词或日志里都没有密钥 → `SIGTERM`。
- **`test/e2e-v063.test.ts`**（v0.6.3 流式回答、联网搜索与上手引导）：真实进程，配一个回环通道（草稿、编辑、按钮）、一个脚本化的流式 OpenAI 兼容模型和一个脚本化的 SearXNG。它检查健康提示和测试消息 → 私聊里至少三帧草稿 → 未开放的群里的提示和所有者的按钮、陌生人的私信被丢弃、英文聊天里同样的提示是英文 → 群里至少两次占位消息的编辑 → 不提到机器人也得到回答、并被第三方打断的继续听 → 严格模式 → 群里的问题基于联网搜索作答，带编号来源和状态行 → 停止草稿后保留已写的部分 → 拒绝流式的模型 → 对单个聊天关闭流式 → 任何请求里都没有密钥 → 干净的 `SIGTERM`。
- **`v0.6.3` 的单元与集成测试**：`test/llm-stream.test.ts`、`test/partial-format.test.ts`、`test/reply-stream.test.ts`、`test/engagement.test.ts`、`test/web-search.test.ts`、`test/onboarding.test.ts`、`test/i18n.test.ts`、`test/i18n-notices.test.ts`，以及对 `test/inbound.test.ts`、`test/web.test.ts`、`test/tasks.test.ts` 和 `test/format.test.ts` 的补充。
- **`test/e2e-v064.test.ts`**（v0.6.4 插件 SDK 2.2）：真实进程，配两个由模板生成、用 `tgseek-plugin build` 构建的插件。它覆盖批准、在会话被打开之前在哪里都不生效的插件、`/help` 和一条插件命令、被观察的消息、一次不带工具也不含其他群文本的计量模型调用、额度用尽后的停止及其重置、一次留在自己会话里、来源为 `plugin:<id>` 并可撤销的记忆保存、只在插件打开的地方提供的自带技能、开发上传（关闭、令牌错误、被接受、权限增加、未安装、令牌已吊销），以及请求和日志中不出现任何密钥。
- **`test/e2e-v065.test.ts`**（v0.6.5 模型网关与权限委托）：在同一实例的两个群里，通过真实进程验证按群选模型、密钥轮换、提示词前缀复用和按需加载工具。成员可以创建自己的提醒。获得这项受限授权的成员只能删除最近 15 分钟内的消息，不能移出成员。系统会跳过发送时间未知的消息。成员额度用尽后，系统用会话语言提示并停止调用模型，享有豁免的所有者仍可提问。
- **`test/e2e-v066.test.ts`**（v0.6.6）在下一轮运行已保存的技能脚本，并检查谁能通过 `sandbox_history` 看到执行记录。只有原调用者会收到先前工作的提示。定时目标提出的经验要等所有者在私聊中确认后才会进入提示词。另一名成员用关键词触发独立目标时不会产生提案。后台任务运行途中重启服务，任务会标为已中断，原会话收到一条带有**重新运行**按钮的通知。`/learned` 无需调用模型即可显示调用者的只读摘要。**`test/boot.test.ts`** 还检查 v0.6.5 数据库从版本 10 升至 11 后原有记录保持不变，新增字段采用预期默认值。
- **`test/sdk-package.test.ts`**（配合 `test/sdk-workspace.ts`）：把 `@tgseek/sdk` 和 `create-tgseek-plugin` 构建到一个空的临时项目里，检查宿主和包导出相同的名称，在那里用每个模板生成项目并运行它的类型检查、测试和构建，再把生成的插件安装到一个真实的 `PluginEngine` 里。
- **`v0.6.4` 的单元与集成测试**：`test/plugin-scopes.test.ts`、`test/plugin-hooks.test.ts`、`test/commands.test.ts`、`test/plugin-scope-tool.test.ts`、`test/plugin-engine-dev.test.ts`、`test/marketplace-deprecated.test.ts`、`test/kb-sync.test.ts`、`test/plugin-llm-gateway.test.ts`、`test/plugin-routes.test.ts`、`test/plugin-providers.test.ts`，以及 `test/plugin-sdk.test.ts`、`test/plugin-sdk-lint.test.ts`、`test/connectors.test.ts`、`test/db.test.ts` 和 `test/web-admin.test.ts` 中的新增内容。
- **生成的参考文档**（`pnpm run docs:gen`，`scripts/gen-reference.ts`）：根据工具规格、设置结构、SDK 契约和插件引擎的报错位置写出 `docs/reference/`。
- **文档检查**（`pnpm run docs:check`，`scripts/check-docs.ts`，另有 `test/docs-check.test.ts`）：版本与结构标记、相对链接与锚点、中英文页面的配对，以及生成的参考文档与代码一致。
- **提示词评测**（`pnpm run eval:prompts`，`scripts/eval-prompts.ts`）：可选，由 `EVAL_*` 变量驱动，针对真实模型；场景覆盖回复语言、声称已执行、拒绝和会话记录追问，结果写成 Markdown 评分表。它的测试框架由 `test/eval-prompts.test.ts` 用脚本化模型覆盖。
- **容器冒烟测试**（`scripts/smoke.sh`，Linux + Docker）：构建镜像并在不带任何 `-e`、`--read-only`、`--cap-drop ALL`、`no-new-privileges` 条件下运行；检查 `uid`/`gid` 为 `10001`、`CapEff` 为零、`NoNewPrivs`、PID 1、`.secret_key` 权限 `0600`、横幅只出现一次、`403 ADMIN_SETUP_REQUIRED`、带 TOTP 的设置（验证码由镜像内的 Bun 计算）、用恢复码和 TOTP 验证码登录、CSRF、`/api/healthz`、`SIGTERM` 在 5 秒内以 `0` 退出、重启不再打印横幅且状态保留，以及 `--reset-admin`。
- **CI**（`.github/workflows/ci.yml`）：`test`（构建后台、类型检查、测试、打包；打标签时还核对标签与 `package.json` 版本并检查发布说明）、`smoke`、`image`（推送时构建多架构 GHCR 镜像）、`release`（打标签时生成运行时打包产物归档 `tgseek-vX.Y.Z-bundle.tar.gz`，含生产 `node_modules`、`README.md`、`LICENSE`、`NOTICE`、`.env.example`，外加 `SHA256SUMS`；发布说明从 `CHANGELOG.md` 提取）。
- **发布说明规则**：`CHANGELOG.md` 与 `docs/zh-CN/CHANGELOG.md` 的每个 `## [vX.Y.Z]` 都有 `### Configuration Changes` / `### 配置变更`，覆盖自上一个标签以来 `compose.yaml` 和 `.env.example` 的变化（"No changes" / "无变更"，或在 `diff` 代码块中列出每一行改动）。`pnpm run release:check`（版本号设定前用 `bun run scripts/check-release-notes.ts Unreleased`）负责检查；`test/release-notes.test.ts` 和打标签时的 CI 任务强制执行。
