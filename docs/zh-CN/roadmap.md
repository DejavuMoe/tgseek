# 路线图与进度

[English](../roadmap.md) | 简体中文

> **当前基线**：`master` 已发布 **`v0.5.9`**，数据库结构 `v5`（`tgseek.sqlite`）。官方插件市场 [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins)（`master`，`8114c73`）已上线 7 个 `v2.0.0` 官方通道插件、7 个工具/任务插件（含 `webhook-ingress` v1.0.0 与 `github-watch` v2.1.0）与 4 个精选 `SKILL.md` 技能包。
>
> **验证基线**：`pnpm run build:ui` · `pnpm run typecheck`（0 错误）· `pnpm test`（60 文件 804 项测试）· `pnpm run build` · `pnpm run accept:live` · `pnpm run release:check` · `plugins/`：`bun test`（271 通过 / 0 失败）与 `build-plugins.ts --check`。

---

## 1. v0.5.x 路线图 — 持久自主、可插拔进化的智能体架构

对标现代持久智能体架构（长期目标、双层记忆、可自迭代过程技能、真正可用的执行工作区与持续反思闭环），`v0.5.x` 将 tgseek 从“被动响应 + 强约束”的机器人演进为**高自由度、强主动性、可自我学习与进化的多模态智能助手与群管核心**——同时对非授权用户与提示词注入保持严格隔离。

整体拆分为 **3 个清晰可验收、独立发版的里程碑**：

### 里程碑 `v0.5.0` — 通道原生能力解放与可用执行工作区

彻底解决“缺一个平台功能就要改核心发版”的过度解耦问题，并让代码与命令执行环境真正开箱即用。

- [x] **SDK v2.1：双层通道能力与通道级原生工具（Channel-Scoped Tools）**
  - 补齐核心跨平台公共交集：`sendMedia`（图片 / 语音 / 音频 / 视频 / 动图 / 文件）、`react`（表情回应）、`sendPoll` / `stopPoll`（投票），以及入站富媒体附件（语音、音频、视频、PDF/代码/文本文档、GIF）。
  - 在 `ChannelDriver` 上支持 **`channelTools`**，允许通道插件直接注册绑定到当前 `instanceId` 与已认证平台客户端的原生 LLM 工具——仅在对应平台会话中暴露，后续平台新 API 只需热更新插件即可生效，**零核心改动、零核心发版**。
  - 升级 `FORMAT_RULES` 与 `src/format/`，全面释放官方富文本格式能力（`<tg-time>` 本地时区时间、剧透 `||spoiler||`、下划线、折叠块、自定义表情等）。
- [x] **官方通道插件 v2.0（Telegram 全量标杆 + 全 7 通道对齐）**
  - **`channel-telegram` v2.0**（全面对齐最新 Bot API 9.3–10.5）：完整富媒体收发（`sendPhoto`、`sendVoice`、`sendAudio`、`sendVideo`、`sendAnimation`、`sendMediaGroup`、`sendSticker`、`sendLocation`、`sendDice`）、原生互动（`sendPoll`/`stopPoll`、`setMessageReaction`、`sendChecklist`）、完整群管（`deleteMessages` 批量删 100 条、`banChatSenderChat`/`unbanChatSenderChat` 封禁频道马甲广告、`setChatTitle`/`setChatDescription`/`setChatPhoto`、精细 `setChatPermissions`、`createChatInviteLink`/`revokeChatInviteLink`、`promoteChatMember`/`setChatAdministratorCustomTitle`、`getChatMemberCount`）、论坛话题 CRUD（`createForumTopic`/`editForumTopic`/`closeForumTopic`/`reopenForumTopic`/`deleteForumTopic`）以及 `sendMessageDraft` 的 `can_stop` / `MessageGenerationStopped` 中止支持。
  - **其余 6 个官方通道插件**（`channel-discord`、`channel-feishu`、`channel-slack`、`channel-wecom`、`channel-onebot`、`channel-weixin`）：同步补齐核心 `sendMedia` / `react` / `sendPoll` 并注册各自平台的高频原生工具（Discord Thread/Role/Embed、飞书富文本/文档/媒体、企微/Slack/OneBot/微信媒体与专属操作）。
- [x] **Sandbox v2 — 分层隔离工作区与产物回传闭环**
  - **分层自由度与独立 `code` 能力位**：
    - **主人**拥有最高权限，可在**私聊、群聊、定时任务与后台目标**全场景使用主工作区 `<DATA_DIR>/sandbox/owner`（后台提供清晰的自由度档位配置）。
    - 被主人显式授予 **`code`** 能力的**普通成员**，运行在**按会话/用户隔离的独立工作区**（`<DATA_DIR>/sandbox/scopes/<hash>`），受更严格的速率/配额/超时/网络限制与防提示词注入输出封装，物理隔离主人文件、`SKILL.md` 技能与全局记忆。
  - **开箱即用工具链与可选宿主目录挂载**：
    - 修复沙盒内 `UV_CACHE_DIR` / `NPM_CONFIG_CACHE` / `XDG_CACHE_HOME` 路径，使 `uv run --with ... python`、`bun`、`node` 在只读根容器下开箱即用。
    - 新增 `sandbox_edit_file`（局部精准编辑）、提高可调超时上限（最高 600s），并开放 **`send_media` / `send_file`** 工具，支持把沙盒生成的图表、PDF、报告、音频直接发回当前聊天。
    - 支持 `compose.yaml` 可选挂载外部宿主工作目录（如 `/workspace`），默认关闭，仅主人可在后台显式启用。
  - **入站文档与 GIF 支持**：修复 `src/llm/media.ts` 对 `image/gif` 的拦截；支持将入站 PDF / 代码 / 日志 / CSV 交给原生支持文档的模型或落入工作区供脚本分析。

### 里程碑 `v0.5.1` — 持久记忆 v4 与自我学习进化闭环

把记忆与技能从“静态只读存储”升级为“越用越聪明的双轨记忆与反思系统”。

- [x] **Memory v4 — 混合检索 + 双轨文件系统知识库**
  - **SQLite FTS5 + 可选 Embedding 混合检索**：结构化短条目记忆（`memories` 表）升级 SQLite FTS5 全文检索（BM25），配合可选 `embedding` 模型槽位实现语义召回。
  - **Markdown 知识库空间（`<DATA_DIR>/memory/`）**：存放长文项目上下文、人物画像、SOP、经验教训与反思日志；Agent 通过统一工具读写检索，Web 后台提供**双视图管理（结构化条目表 + Markdown 编辑器）**。
- [x] **双阶段自我学习与反思循环（Reflection Loop）**
  - **阶段一 · 对话后异步轻量提取（Auto-Extract）**：有实质信息或主人纠错的对话结束后，异步调用低成本模型（`digest`/`guard` 槽位）提取事实、偏好与决策，不再全指望主模型自己记得调用 `memory_write`。
  - **阶段二 · 每日夜间深度反思**：定期复盘失败的工具调用、高频重复任务与主人纠错记录，更新知识库笔记并自动提炼或修订过程技能。
- [x] **可自迭代的过程记忆（Self-Authoring `SKILL.md`）**
  - 向主人授权场景开放 `skill_create` / `skill_update`，Agent 可将验证过的好流程、踩坑经验直接沉淀或修订为 `SKILL.md`。
  - **可配置审批模式**（Web 后台切换）：支持**默认自主学习生效**（保留完整历史版本与一键回滚），也支持**主人确认制**（写入草稿并向主人发送确认按钮，一键批准后生效）。

### 里程碑 `v0.5.2` — 主动目标引擎、后台异步子代理与全模态释放

赋予 tgseek 长期自主推进能力、不阻塞聊天的后台深水区作业能力，以及完整的语音/图像多模态输入输出。

- [x] **持久目标引擎（Persistent Goals）与主动心跳**（自动化 → 目标控制台、`GoalEngine`、数据库 `v5`）
  - **自然语言创建 + 后台可视化管理**：聊天里一句话即可建立长期目标（目标描述、完成标准、心跳周期 / 事件触发条件、独立状态笔记与进度日志）；每次唤醒由 Agent 自主判断继续调研、执行动作、汇报进展、静默跳过或标记完成，后台可随时暂停、编辑与查看轨迹。
  - **自主跟进（`schedule_followup`）与事件触发**：Agent 可在任意对话或任务中给自己设定一次性或条件跟进提醒，并响应可配置的事件触发器（群内特定话题模式、新成员、Webhook、插件事件）。
- [x] **智能自动 + 显式混合的后台异步长任务（Background Sub-Agent）**（自动化 → 后台任务控制台）
  - 当 Agent 判定任务耗时较长（深度调研、编写/调试代码、批量分析）或用户明确要求后台执行时，通过 `spawn_background_task` 转入后台异步运行：主会话立刻返回任务 ID 不阻塞队列，后台可看实时进度、支持随时取消，完成后自动将结果与产物推送回原聊天。
- [x] **核心多模态模型槽位（零额外插件配置）**（由 `test/e2e-v050.test.ts` 验证）
  - 直接在核心 **模型分工（Model Slots）** 中新增可选的 **`stt`**、**`tts`**、**`image`**、**`embedding`** 槽位，无缝复用已配置的 OpenAI / Gemini / 兼容供应商。
  - **全模态入站（语音/音频）**：原生支持音频的模型直传音频，或经 `stt` 槽位自动转写后交给 Agent。
  - **全模态出站（生图/语音播报）**：支持经 `image` 槽位生图或沙盒脚本画图（发送前可由视觉模型自检），以及经 `tts` 槽位主动播报或语音回复。

---

### 里程碑 `v0.5.4` — 运行时自省、记忆对齐与可配置执行预算

彻底消除“代码里的真实状态”与“模型认知 / 历史记忆”之间的割裂，让智能体在任意场景都能准确掌握自身实时能力，不再被过时记忆或歧义工具描述误导，同时放宽并开放工具调用预算以释放主动性。

- [x] **统一的实时运行时快照（`buildRuntimeSnapshot`）**
  - 抽取单一权威的运行时快照生成器，在每次唤醒前由代码实时计算，并**统一注入前台对话（私聊与群聊）、后台子代理（`BackgroundTaskManager`）与长期目标唤醒（`GoalEngine`）**。
  - 注入按当前调用者精确计算的事实（严禁泄露密钥、宿主 IP/域名）：
    - **沙盒真实状态**：对当前发言者/会话是否可用、**精确网络权限（主人默认直连联网 vs 非主人成员默认断网/已放通）**、单次命令超时上限、外部 `/workspace` 挂载状态。
    - **执行预算**：当前前台/后台工具调用轮次上限，以及是否可调用 `spawn_background_task`。
    - **就绪能力与轻量索引**：已配置的多模态槽位（`stt`/`tts`/`image`/`embedding`）、已启用的插件/Playbook、当前会话活跃的长期目标与运行中的后台任务（仅标题与 ID），以及知识库顶层目录索引（`global/*.md` 与当前会话文件）。
- [x] **记忆卫生（Memory Hygiene）与事实优先级对齐**
  - 在系统提示词中明确事实权威层级：**实时运行时快照 > 当前工具返回 > 最新消息 > 长期记忆 / 历史滚动摘要**。
  - 约束 `AutoExtractService` 与 `memory_save` 提示：禁止将“机器人自身版本、工具列表、沙盒开关、网络/权限限制”等易变系统状态写入长期记忆，防止升级或改配置后旧记忆污染当前认知。
  - 修正歧义工具描述（如 `sandbox_exec` 明确区分“主人默认允许直连联网、仅非主人成员默认禁用网络”），与运行时快照 100% 自洽。
- [x] **可配置的前台 / 后台工具调用轮次限制 + 软交棒提醒**
  - 新增运行时配置项：`chatMaxIterations`（前台默认从 `5` 提升至 **`15`**，范围 `1–50`，提供 `8` / `15` / `30` / `50` 推荐档位）与 `bgMaxIterations`（后台默认从 `30` 提升至 **`50`**，范围 `5–100`），支持在 **系统与安全 → 通用** 后台页面与所有者对话工具中热修改。
  - 在前台工具循环到达最后一轮前注入软预算提醒，引导模型主动将未完成的多步调研无缝交棒给 `spawn_background_task`，而非硬撞上限后中断。

---

## 2. 远期待办（Backlog）

- [ ] **更多官方通道插件** — 在 `DejavuMoe/tgseek-plugins` 补充钉钉（DingTalk）、Matrix、LINE。
- [ ] **插件市场独立 `template` 包** — 独立任务模板包（清单 `kind` 已在 `schemaVersion: 2` 预留）。
- [ ] **基于 MCP 的远程插件** — 仅作远期路线图储备，有需求时再实施。

---

## 3. 已完成里程碑（v0.4.0 – v0.5.9）

详细架构见 [spec.md](spec.md) 与 [plugin-sdk.md](plugin-sdk.md)，完整变更记录见 [CHANGELOG.md](CHANGELOG.md)。

| 版本 | 核心交付 |
| --- | --- |
| **`v0.4.0`** | 基于 Cordis v4 的平台无关核心与 `debian:13-slim` 非 root（`10001`）镜像（3 个生产依赖、5 个环境变量）；全新 SQLite WAL 结构 `v1`；`<DATA_DIR>/.secret_key` 与强制首次设置（Argon2id + RFC 6238 TOTP + `--reset-admin`）；动态 ESM 插件引擎（`<sha256>.mjs`、`Bun.plugin` 宿主单例、六域权限审阅与热升级）；多实例 `ChannelManager` 与统一 `/webhooks/channel/<id>`、`/ws/channel/<id>` 入口；三层人设、`SKILL.md` 技能、全传输 MCP（`streamable-http`/`sse`/`stdio`）、热重载 `ProxyRouter`、脱敏 SSE 实时日志、模型试验场；七分区 Svelte 5 管理后台；官方市场 5 个通道插件 + 6 个 v2 工具/任务插件。 |
| **`v0.4.1`** | `DriverInfo.secretKinds` 暴露通道允许的凭据类型；通道抽屉将「凭据（保险箱）」提前至表单顶部，在线新建凭据自动预填对应 `kind`、支持自定义类型并对不匹配凭据告警；修正「先创建停用 → 写入/授权凭据 → 再启动」顺序；管理后台样式统一（任务模板卡片、紧贴内容的分段开关、增大按钮与开关间距、主题色切入 **系统与安全 → 通用**）。 |
| **`v0.4.2`** | `@tgseek/sdk` 可代理 WebSocket 门面（`ctx.ws.connect`，覆盖 5 个长连接通道）；跨重启持久化 TOTP 防重放（`admin.totp_last_step`）；默认关闭、仅所有者可用的助手沙盒（`sandbox_exec` 与工作区文件工具、镜像内置 `git`/`curl`/`jq`）；插件市场 `SKILL.md` 技能包（SHA-256 校验、首批 4 个官方精选技能）；企业微信官方通道（`channel-wecom`）；按环境变量触发的真实平台验收脚本（`scripts/live-accept.ts`）。 |
| **`v0.4.3`** | `ChannelDirectory.getUserProfile`（`channel-telegram` v1.1.0 头像与简介拉取）、`mod_inspect_user` 群管视觉审查工具与按群可选的入群头像/简介视觉反广告（`profileCheckEnabled`）；平台无关的通用 `awaiting_qr` 二维码绑定 UI（内联 SVG + 2.5s 自动轮询）；官方 **个人微信 ClawBot** 通道插件（`channel-weixin`，腾讯官方 iLink Bot API）。 |
| **`v0.4.4`** | 管理后台直接配置备用模型（`PUT /api/llm/fallback`、`FallbackDrawer.svelte`）；「通用」标签页置顶；分区标题、双列卡片与权限矩阵对齐修复；静态资源内容哈希（`?v=<hash>`）与 `Cache-Control: no-cache` 防旧缓存及技能安装兜底。 |
| **`v0.4.5`** | 跨平台消息置顶/取消置顶能力（`ChannelModeration.pin`/`unpin`/`unpinAll`、`ctx.turn.replyToMessageId`、`mod_pin_message` 群管工具）与 `channel-telegram` v1.2.0 `unpinAllChatMessages` 支持。 |
| **`v0.5.0`** | SDK v2.1（`sendMedia`/`react`/`sendPoll`/`stopPoll`、`InboundAttachment`、`ChannelAdapter.tools`/`defineChannelTool` 多实例原生工具路由、核心 `chat_react`/`chat_send_poll`）；全部 7 个官方通道插件升级 `v2.0.0`（含 `channel-telegram` v2.0 全量 Bot API 9.3–10.5 与 10 个 `tg_*` 原生工具）；Sandbox v2（分级自由度、`code` 权限隔离工作区与 Linux Landlock ABI 1–6 启动器、缓存路径修复、`sandbox_edit_file`、`sandbox_send_file` 富媒体回传、可选 `/workspace` 挂载）；入站 GIF/文档摘录与 `.inbox/` 暂存；新版 `FORMAT_RULES` 与管理后台 `code` 权限列及沙盒配置面板。 |
| **`v0.5.1`** | 持久记忆 v4（数据库 `v2` FTS5 三元组索引 + `memory_embeddings` RRF 混合召回、`<DATA_DIR>/memory/` Markdown 知识库与 `kb_list`/`kb_read`/`kb_write`/`kb_search` 工具及后台双视图）；可自迭代 `SKILL.md`（数据库 `v3` `skill_revisions` + `skill_drafts`、仅主人可用的 `skill_create`/`skill_update`、`learningMode` `auto`/`confirm` 双模式审批按钮与版本回滚 UI）；两阶段自我学习（数据库 `v4` `agent_traces`、对话后异步 `AutoExtractService`、每日深度 `ReflectionService` 写 `global/LESSONS.md` 并提交技能提案、`POST /api/agent/reflect`、`GET /api/agent/traces`）。 |
| **`v0.5.2`** | 核心可选多模态模型槽位（`stt`/`tts`/`image`/`embedding` 复用现有供应商与 `ProxyRouter`、入站语音自动转写、`media_generate_image`/`media_generate_speech` 工具、记忆 v4 向量索引与召回、模型分工配置 UI）；持久目标引擎（数据库 `v5` `goals`/`goal_runs`、30 秒主动心跳、`goal_manage`/`schedule_followup` 工具、关键词/入群/Webhook 事件触发、自动化 → 长期目标面板）；混合式异步后台子代理（`BackgroundTaskManager`、`spawn_background_task`/`manage_background_task`、自动化 → 后台任务实时监控）；真实进程 `test/e2e-v050.test.ts` 端到端验收测试。 |
| **`v0.5.3`** | 功能插件入站 Webhook（`/webhooks/plugin/<pluginId>[/<sub-path>]`）、`api.goals.emitWebhook(tag, context)`（对接 `GoalEngine.onWebhook`）与 `api.notify.sendMarkdown(scopeKey, markdown)`（受 `permissions.automation` `webhook`/`notify` 权限管控，最低风险 `standard`）；官方 **`webhook-ingress`** 插件（`v1.0.0`，Bearer / HMAC-SHA256 鉴权、去重、Uptime Kuma / Alertmanager / Changedetection / 通用 JSON 智能格式化、直推群通知 + 唤醒目标、所有者专属 `webhook_*` 管理工具）。 |
| **`v0.5.4`** | 统一实时运行时快照（`buildRuntimeSnapshot`）覆盖前台私聊/群聊、后台子代理与长期目标唤醒，明确权威性高于长期记忆与历史摘要；`AutoExtractService`/`memory_save` 记忆卫生与 `sandbox_exec` 主人联网描述对齐；可配置 `chatMaxIterations`（默认 `15`，`1–50`）与 `bgMaxIterations`（默认 `50`，`5–100`），支持 **系统与安全 → 通用** 后台页面及所有者 `sys_runtime_config` 对话工具热调，并增加前台末轮软交棒提醒。 |
| **`v0.5.5`** | 按用途优化默认最大输出 Token（`chat`/`digest`/`planner` 默认 `16384`、超时 `120s`）、`SlotDrawer` 占位符推荐值与清空自动回落、诚实上报 `finish=length` 截断；全站 7 大分区 Web 管理后台长内容排版与溢出系统性修复（`.clamp-1/2/3`、`.table-wrap`、`.cell-*` 通用类、实时 `BackgroundTaskDrawer` 详情抽屉、模型目录/知识库/抽屉/卡片溢出修复）。 |
| **`v0.5.6`** | 模型冷却立即解除与备用链路体验修复：探针通过或分配槽位后自动清冷却，新增 `POST /api/llm/cooldowns/clear`、**模型 → 备用链路** 解除冷却按钮、`sys_fallback_manage(action="clear_cooldown")` 与 `sys_runtime_config(clearCooldown=true)`（私聊与群聊均可用），并修正「当前使用」为「当前备用」。 |
| **`v0.5.7`** | 修复 `.table td.cell-nowrap` 文字重叠回归并接入 CI 门禁的无头 Chromium Playwright UI E2E（`pnpm run test:ui-e2e`，1440×900 与 820×900 双视口全路由几何检测）；标准化 `LogTerminal` 间距与级别/字段彩色高亮；放宽 Telegram `<pre>` 表格宽度阈值至 52；`github-watch` v2.1.0 区分仓库未开启安全功能与真实权限错误（不再产生误报覆盖缺口或阻断基线）并精简 Star 表格。 |
| **`v0.5.8`** | Web 管理后台移动端吸顶顶栏 + 滑出式侧边导航抽屉（`<= 860px`，零导航滚动条）、手机端（`<= 640px`）全站响应式堆叠与极端超长文本溢出加固，并将 `390×844` 手机端仿真与控件裁切检测纳入 `pnpm run test:ui-e2e` CI 门禁。 |
| **`v0.5.9`** | Web 管理后台全站审核：抽屉、编辑器、切换导航与关闭页面时确认未保存的修改；字段级校验错误；接口错误码本地化（`INVALID_INPUT` + `field`、`INTERNAL`）；只提交改动过的字段；枚举显示为名称、cron 文字说明附时区、英文单复数；提示消息、焦点、高对比度与实时日志细节打磨；修复打码的服务商地址覆盖原地址的问题。 |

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
