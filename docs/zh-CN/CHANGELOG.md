# 变更记录

[English](../../CHANGELOG.md) | 简体中文

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)，统一写作 `vX.Y.Z`。

## [Unreleased]

## [v0.6.38] - 2026-12-20

市场下架指引和缓存插件更新提示已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 修复

- **固定抽屉和对话框中的 Select 菜单。** 挂载在可滚动或被裁剪容器内的 `<Select>` 下拉菜单，例如知识库 → 同步来源 → 添加同步来源，不会再因为 `anchorShows()` 越过固定定位包含块进入背景容器而在点击时立即关闭。`web-admin/src/lib/float.ts` 现在会处理 `clip-path` 并拒绝非有限坐标。

### 新增

- **市场下架条目。** `GET /api/marketplace` 现在会返回 `RetirementRegistry.list()` 合并后的下架条目。市场商店搜索会显示下架提示，并提供一键跳转到替代插件，例如 `release-watch` / `rss-watch` → `feed-watch`。
- **缓存插件更新提示。** `MarketplaceService.cachedPluginUpdates()` 无需联网即可检测插件更新。可关闭的 `plugin_updates` 健康提示已覆盖 `/api/onboarding`、`/api/overview`、`/api/health-hints`、`sys_status`、`context_inspect` 和控制台首页，并直接链接到扩展 → 已安装。

### 测试

- Web 管理控制台知识库 CRUD 集成测试中的慢速 `argon2id` 测试已在 `test/memory-v4.test.ts` 设置明确的 15 秒超时。
- 在 `test/v38-1-marketplace-hints.test.ts`、`test/v38-2-store-retired-hint-ui.test.ts` 和 `scripts/ui-e2e.ts` 中增加了单元测试及三个视口的 E2E 回归测试。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.37
+TGSEEK_VERSION=v0.6.38
```
- SQLite 数据库结构：保持 `v16`。
- `@tgseek/sdk`：保持 `2.8.0`。

## [v0.6.37] - 2026-12-20

Web 管理控制台的无障碍支持、模态框焦点、异步竞态加固和确定性的 TOTP 重放测试计时已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### Web 管理控制台无障碍与模态框焦点

- **长按删除的确认回退。** `HoldButton`（`web-admin/src/components/HoldButton.svelte`、`lib/hold.ts`）通过 `confirmAction({ danger: true })` 为所有 18 个长按删除控件增加单击确认对话框回退，支持屏幕阅读器、语音控制和开关访问，同时保持指针和键盘长按行为不变。
- **移动端导航抽屉焦点隔离。** `web-admin/src/App.svelte` 在抽屉打开时将背景工作区、顶栏和跳过链接标记为 `inert`，应用模态对话框语义，并在关闭时干净地恢复焦点。
- **抽屉焦点陷阱覆盖。** `Drawer`（`web-admin/src/components/Drawer.svelte`）将 `summary`、`select` 和 `[contenteditable='true']` 加入焦点陷阱选择器。
- **沙盒文件响应式细节。** `SandboxFilesPanel` 为被截断的文件名和文件夹名增加 `title` 工具提示，并在 `1180px` 处让工具栏换行，避免中等桌面宽度下控件拥挤。

### Web 管理控制台异步竞态与状态加固

- **MCP 变更锁。** `McpTab` 使用 `locked(id)` 统一服务器级和工具级变更锁，覆盖同步、编辑、删除、启用、`askTools` 以及每个工具的写入/破坏性开关，避免慢响应覆盖安全策略。
- **独占式破坏性操作。** `Models`（`deleteProvider`、`deleteModel`）和 `VaultTab`（`prune`、`removeSecret`）在打开 `confirmAction` 之前获取 `exclusive()` 进行中的操作锁，并在拒绝、成功或错误时于 `finally` 中干净释放，避免重复确认和虚假的 404 提示。
- **记忆分类与分页状态。** `MemoryPanel` 跟踪 `loadedCategory`，消除分类切换时的过期行，并在变更后重新加载至当前已加载页数，最多不超过后端上限 200。
- **最新异步状态。** `ConsolidationCard` 使用 `latest()` 保护 `loadStats` 并在卸载时取消，`PluginDetailDrawer` 则将会话列表加载计数器与并发运行时更新隔离。

### CI 可靠性

- **确定性的 TOTP 重放测试。** `AdminAuth`（`src/web-admin/auth.ts`）接受可选的可注入时钟（默认使用 `Date.now`），使 `test/admin-auth.test.ts` 中的 TOTP 重放保护测试不会在 30 秒墙上时钟步长边界处产生随机失败。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.36
+TGSEEK_VERSION=v0.6.37
```
## [v0.6.36] - 2026-12-20

**直接 HTTP 出口 IP 固定以及损坏运行时设置的失败关闭处理**已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 修复

- **直接 HTTP 连接器 IP 固定（`INFRA-01`）。** `ReadOnlyHttpClient`（`src/connectors/http-ro.ts`）在每次直连请求和重定向跳转中固定解析出的公共 IPv4/IPv6 地址，保留 `Host` 请求头，并与 `src/web/fetch.ts` 中的 `WebFetcher` 共享去除方括号的 TLS `serverName` 处理。真实网络请求默认启用固定（`pin = opts.pin ?? opts.fetchImpl === undefined`），同时保持 `socks5h://` 远程 DNS 和代理路由不变。
- **损坏运行时设置失败关闭（`INFRA-03`）。** 当已有持久化 `runtime_settings` 行无法通过 JSON 或 schema 解析时，`RuntimeSettings`（`src/settings.ts`）记录错误，并在四个代理路由域中失败关闭（`webAndPlugins`、`sandbox`、`llm`、`channelsDefault` 均设为 `"proxy"`，`webProxy: null`、`webDirectAccess: "none"`），避免静默回退到直连服务器出口。缺少该键的全新安装仍使用原有默认值，合法更新后可以正常恢复。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.35
+TGSEEK_VERSION=v0.6.36
```

## [v0.6.35] - 2026-12-20

**沙盒提取、工件隐私、授权、记忆与知识库加固**已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 修复

- **沙盒安全加固。** 纯 JavaScript 回退 Debian 归档提取器（`src/sandbox/tgseek-pkg.ts` 及其嵌入副本）现在会对重复路径、目录与符号链接冲突，以及指向符号链接的硬链接无条件安全失败。普通文件只以 `O_CREAT | O_EXCL | O_NOFOLLOW` 独占方式打开，并通过 `& 0o777` 清除所有 setuid、setgid 和 sticky 位。
- **二进制工件隐私。** `sandbox_send_file`（`src/sandbox/runner.ts`、`src/tools/sandbox.ts` 和 `PrivacyGuard`）会先解析目标位置再读取文件，并对二进制工件按字节执行 UTF-8、UTF-16LE 和 UTF-16BE 的失败关闭式密钥扫描。按目标位置保护服务器详情，只有目标本身是 owner 自己的私聊时才允许服务器详情，同时始终阻止已注册密钥和配置的敏感字面量。
- **授权、记忆与知识库加固。** `AdminCache`（`src/auth/index.ts`）将平台列表服务中断时的管理员过期回退限制在有界的 15 分钟宽限期内，标记 `fetchFailed: true` 但不推进 `fetchedAt`，之后安全失败，避免已被撤销管理员资格的人无限期保留过期的 `chat_admin` 授权。`memory_save`（`src/tools/memory.ts`）对所有 `category: "rule"` 保存强制执行 `canManage(ctx)`，包括未固定的当前作用域规则，与 `auto-extract.ts` 和 `AGENTS.md` 不变量保持一致，同时保留普通成员未固定 `fact` / `preference` 保存及私聊自我管理。`KbSyncService.rollbackCreatedDocs`（`src/kb/sync.ts`）分别捕获文件删除和 `kb_source_docs` 清理错误，因此文件缺失时也不会跳过移除过期的跟踪行。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.34
+TGSEEK_VERSION=v0.6.35
```

## [v0.6.34] - 2026-12-20

**核心安全与可靠性加固**已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 修复

- **核心安全与可靠性加固。** `TurnTranscript.scrubArguments` 将非空的格式错误 JSON 工具参数省略为 `[malformed tool arguments omitted]`，并同时脱敏对象键和嵌套字符串值，防止 JSON 转义的已注册密钥持久化到 `session_events`。
- **按查询取消嵌入请求。** `MemoryRecall`（`src/memory/search.ts`）和 `KbIndex`（`src/kb/index.ts`）传递每次调用的 `AbortSignal`，并与关闭信号合并后传给 `MultimodalClient`（`src/llm/multimodal.ts`），从而取消超时的上游 HTTP 请求，同时保留 60 秒查询嵌入记忆命中路径。
- **stdio 传输清理。** `McpStdioClient`（`src/mcp/stdio-client.ts`）在客户端写入和服务端请求回复中等待并捕获异步 `child.stdin.flush()` 拒绝，将断管失败干净地导向传输清理，避免产生未处理拒绝。
- **知识库同步回滚。** `KbSyncService`（`src/kb/sync.ts`）在源被编辑或删除时中止进行中的拉取，并为过期提交设置栅栏，回滚新建的知识库文件及其 `kb_source_docs` 行，使后续拉取可以重新导入，不留下孤儿文件或跳过文档。
- **群组规则状态有界化。** `GroupRuleEngine`（`src/features/group-rules.ts`）为 `calledAdmins` 和 `raids` 映射增加过期清理和最旧条目淘汰，并以随年龄增长的退避重试失败的定时通知删除，直到删除成功或达到放弃时限。
- **官方插件子模块（`bb827e2`）。** 完成剩余 6 个官方插件的完整对抗性审计加固：`channel-discord` `2.2.4`、`channel-slack` `2.2.5`、`channel-feishu` `2.2.4`、`channel-onebot` `2.1.2`、`channel-wecom` `2.1.1`、`http-json-watch` `2.0.3`。改动包括传递 `inbound.dispatch` 并支持可安全重试的去重回滚、webhook 时间戳新鲜度及认证后/就绪后重放保护、独立的 OneBot 通知重放键、有界媒体和 typing 超时、带 Discord REST guild 回退的有界 TTL/LRU 缓存、OneBot 与 WeCom 对 SDK 2.8.0 `title`/`performer` 字段的处理，以及 `http-json-watch` 的重复 ID 中止。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.33
+TGSEEK_VERSION=v0.6.34
```

## [v0.6.33] - 2026-12-20

**CI Chromium 稳定性、更加丰富的沙盒审计元数据、沙盒文件控制台体验和官方插件可靠性加固**已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 变更

- **更加丰富的沙盒管理员审计元数据。** `src/sandbox/files.ts` 和 `GET /api/sandbox/files/audit` 现在提供不含路径的 `phase`、`movedCount`、`destination` 和 `cleanMode` 元数据。`v0.6.33` 之前写入的记录保持向后兼容。
- **沙盒文件控制台体验。** owner 工作区加载时不再闪现只读副标题，按 `opId` 折叠成对的开始和结束审计记录，同时保留崩溃中断的待处理行，并加入带移动项目数量的方向性移动和清理标签（`Move to temp`、`Keep permanently`、`Empty tmp/` 和 `Clean expired`）。
- **无头 Chromium CI 稳定性。** 针对 Ubuntu 第三方 Microsoft apt 镜像的瞬时 403 响应增加有界重试，强化安装流程。
- **官方插件。** `plugins/` 子模块更新到 `1136291`，覆盖 12 个经过审计的可靠性和加固问题，包括 `channel-telegram` `2.9.1`（等待 webhook 处理完成后再返回 200、严格校验不超过 200 KiB 且不超过 320x320 的 JPEG 缩略图、`sendDocument` 论坛话题回退和有界文件下载超时）、`channel-weixin` `2.1.2`（仅在批次处理成功后推进游标、有界上传和打字超时）、`webhook-ingress` `1.0.5`（非 POST/GET 方法返回 405）、`feed-watch` `1.0.4`（支持 CDATA 的条目解析和确定性的回退 ID 哈希）、`kb-sync` `1.0.3`（仅在完整运行后提交滚动窗口游标）、`edge-tts` `1.0.1`（遇到 WebSocket 协议错误帧时快速失败），以及 `scripts/schema.ts` 中严格的 v1 manifest 校验。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.32
+TGSEEK_VERSION=v0.6.33
```

## [v0.6.32] - 2026-12-20

**运行健康诊断、沙盒审计可见性和控制台健康提示**已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 新增

- **运行健康诊断。** 新增 `sandbox_tmp_unmanaged`、去重后的 `slot_provider_disabled`，以及在最近至少两次非瞬态失败且失败率为 100% 时产生的 `media_slot_failing`。这些诊断不暴露服务商原始文本，并接入 `healthHints`、`/api/overview`、`/api/onboarding`、`sys_status` 和带 `dismissedHints` 的忽略处理。
- **控制台健康提示卡片。** 为三个诊断增加本地化卡片，槽位列表为空时安全显示，并提供直达沙盒文件（`#/system/sandbox?part=files`）和模型页面的操作链接。
- **沙盒管理记录。** 在**系统 → 沙盒 → 文件**中加入可折叠的**管理记录**面板，使用脱敏的 `GET /api/sandbox/files/audit` API。

### 修复

- **默认批量探测。** 回归验证确认，除非明确请求 `includeExpensive`，默认批量探测会跳过昂贵的 Gemini TTS 模型。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新的镜像版本。

```diff
-TGSEEK_VERSION=v0.6.31
+TGSEEK_VERSION=v0.6.32
```

## [v0.6.31] - 2026-12-20

**统一自托管 Kubai 图标（`kubai-icons-static@0.28.2`，MIT）与触感悬停微动效**，以及**Gemini TTS 实时测试、多轮改图标签与任务取消状态真实反映**已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 变更

- **统一自托管 Kubai 图标与触感悬停微动效。** 将 Web 管理控制台的 66 个图标槽位全部替换为来自 `icons.kubai.design` 的 65 个自托管 MIT 许可 `svg-line/` 图标（`web-admin/src/lib/icons/kubai/`，并提供可复现的 `web-admin/scripts/gen-icons.ts --check`）。图标通过静态允许列表的 Svelte 分支（`path`、`rect`、`circle`、`g`、`mask`）渲染，每个实例使用 `$props.id()` 隔离 mask ID，不使用 `{@html}`、内联 `.style` 或外部 CDN 请求，并通过 `currentColor` 支持浅色、深色和强制颜色模式下的完整对比度。新增语义化 CSS 悬停和键盘焦点微动效（旋转、倾斜、轻推、摆动、抬升、弹出），仅在 `@media (prefers-reduced-motion: no-preference)` 和 `@media (hover: hover)` 下启用，同时尊重 `:disabled` 控件和持续旋转的 `.spin` 加载器。
- **Gemini TTS 实时测试、多轮改图标签与任务取消状态真实反映。** 在后端（`src/llm/model-catalog.ts`）和控制台（`capabilities.ts`）启用 `modelTestMode("tts", "gemini") = "live"`，原生 Gemini TTS 已接通，因此移除过时的 `Not wired` 标签和 `SlotDrawer` 警告。为 `gemini-3-pro-image` 和 `gemini-nano-banana-3` 显示默认的 `Multi-turn edit`（`多轮改图`）能力标签。`BackgroundTasksTab` 和 `BackgroundTaskDrawer` 仅在 `task.cancellable !== false` 时显示取消按钮。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新的镜像版本。

```diff
-TGSEEK_VERSION=v0.6.30
+TGSEEK_VERSION=v0.6.31
```

## [v0.6.30] - 2026-12-20

**深度安全与可靠性加固（`v0.6.24`–`v0.6.29` 三域审计修复）**已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 修复

- **媒体任务与 Decisions。** 将状态编辑和回退删除都放入 `MediaJobManager` 的 `finally` 块，避免通道清理失败遮盖成功交付或触发重复的付费重试。新增 `hasLive` 和 `cancelById`，接入 `POST /api/background-tasks/:id/cancel`，活动媒体任务返回 HTTP 200，已完成任务返回 HTTP 409。拒绝原生 OpenAI Decisions 响应中重复或不完整的答案名称。
- **OpenAI 文件与插件媒体安全。** 使用唯一文件名（`tgseek-vid-<uuid>.mp4`），当上传确认丢失或格式错误时，通过有界的尽力孤儿恢复（`GET /files` → `DELETE`）清理。将超时的插件媒体操作标记为不可重试，并在结算前保持 in-flight 状态，避免叠加重复的付费请求。
- **私聊话题隔离。** 让 `MessagesRepo.searchText`（`chat_history_search`）与 `contextThread` 保持一致，使私聊主话题搜索不会返回其他私聊话题的消息，同时保留群组主话题和显式话题搜索。
- **服务商探测、沙箱重置与临时文件清理。** 将 `AbortSignal` 传入 `LlmRegistry.probe`，让超时或断开的批量探测中止上游请求。对 `recordModelProbe` 写入增加并发服务商编辑保护。将繁忙时的 `POST /api/sandbox/reset` 拒绝从 500 正确映射为 HTTP 409。区分 `pruneTemporary` 的繁忙跳过，让调度器在空闲后只重试临时清理，不重复运行每日维护。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新的镜像版本。

```diff
-TGSEEK_VERSION=v0.6.29
+TGSEEK_VERSION=v0.6.30
```

## [v0.6.29] - 2026-12-20

原生 Gemini TTS、OpenAI 图像编辑、Lyria 3.5 图像输入、任务与沙箱审计 API，以及经验排序已经完成。数据库结构保持 `v16` 不变，`@tgseek/sdk` 和 `create-tgseek-plugin` 保持 `2.8.0`。

### 新增

- **原生 Gemini TTS。** `MultimodalClient` 通过 `generateContent` 和 `responseModalities: ["AUDIO"]` 支持 Google Gemini TTS，加入预置音色映射、纯 TypeScript 的 `audio/L16` PCM RIFF/WAVE 头封装、容器化音频魔数校验，以及按字符计量用量。
- **OpenAI 图像编辑。** 为 `gpt-image-1` 或 `gpt-image-2` 提供参考图时，原生 OpenAI 请求使用 `/v1/images/edits` multipart；纯文字生成图像继续使用 `/v1/images/generations`。所有原生 OpenAI 和 Gemini 媒体路径统一脱敏外发的提示词、歌词和语音凭据。
- **Lyria 3.5 图像输入。** `media_generate_music` 可以选择使用附加的参考图，支持 `lyria-3.5` 和 `lyria-3-*`。模型为 `lyria-4` 或没有附加图像时，会在获取图像前干净地拒绝。
- **任务 API 投影。** `GET /api/tasks` 和 `GET /api/background-tasks` 现在提供窄化且脱敏的任务投影，包括 `kind: "background"`，以及来自 `durable_tasks` 的活动或近期 `media_job` 行，且 `steps: []`。
- **沙箱管理员审计 API。** 经过认证的只读 `GET /api/sandbox/files/audit` 从 `.sandbox-admin-audit.jsonl` 返回有界、受 `O_NOFOLLOW` 保护的允许列表条目，不暴露原始路径或文件内容。
- **经验排序。** 当经验的净反馈为负，即 `correctedCount > praisedCount` 时，`LessonStore` 会对其排序应用有界惩罚。
- **官方插件。** 在 `4d43f25` 中，`channel-slack 2.2.4` 增加 `assistant.threads.setStatus`，支持实例级和线程级退避，在回复或编辑后清除状态，并补充 `assistant:write` 权限说明。`channel-feishu 2.2.3` 统一中文音频和视频措辞。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新的镜像版本。

```diff
-TGSEEK_VERSION=v0.6.28
+TGSEEK_VERSION=v0.6.29
```
## [v0.6.28] - 2026-12-20

沙盒文件管理器改造已完成。数据库结构沿用 `v16`，`@tgseek/sdk` 和 `create-tgseek-plugin` 仍为 `2.8.0`。

### 新增

- **受管理的临时文件。** 所有者工作区中的 `tmp/` 现在与持久工作区分开。旧版已有的 `owner/tmp/` 文件在明确采用之前仍保持未管理状态。管理条目计算保留期限时使用 `ctimeMs`，因此解包或移动后的文件会获得完整的新保留期。恢复快照和重置工作区都会安全地使管理状态失效。
- **临时文件保留。** 新设置 `sandboxTmpRetentionDays` 的范围是 `0..365`，默认值为 `7`，设为 `0` 时关闭自动清理。每日 housekeeping 会分块处理，即使条目超过 5,000 个也保持有界，并为仅所有者可用的助手提示提供说明。
- **受保护的文件管理 API。** 仅所有者可用的 `POST /api/sandbox/files/{delete,move,clean-temp,adopt-tmp}` 会执行路径 containment、`O_NOFOLLOW` 符号链接安全检查、Linux `renameat2(RENAME_NOREPLACE)` 防覆盖移动、ETag 乐观并发控制、前台/后台/快照锁排他，以及写在命令可写工作区之外的轮换式 `0600` 管理员审计 JSONL。
- **沙盒文件控制台。** Web 管理控制台新增 `tmp/` 状态栏，提供启用、采用、打开、清理过期文件和 dry-run 预览，显示文件与文件夹数量。Temp、Saved 和 System 徽章显示过期倒计时。多选支持受保护的批量移动和需确认的批量删除，过期清理后保留仍存在的文件预览。点文件控制改为一个交互式 `aria-pressed` 开关并显示准确计数，设置中也可调整 `sandboxTmpRetentionDays`。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新镜像。固定版本部署请先更新 `.env` 里的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.27
+TGSEEK_VERSION=v0.6.28
```

## [v0.6.27] - 2026-12-20

实时多模态修复、控制台细节和核心整治已完成。数据库结构沿用 `v16`，`@tgseek/sdk` 和 `create-tgseek-plugin` 仍为 `2.8.0`，官方 `plugins/` 指针更新到 `3a1e548`，并用 `feed-watch` 替代已退役的 `release-watch` 和 `rss-watch`。

### 修复

- **原生多模态请求**。Lyria `3.5` 和 `4` 的 Interactions 请求不再发送无效的 `audio/mpeg` 响应格式。Lyria 3.x 限制为单轮生成，Lyria 4 保留编辑兼容性。Gemini Omni 视频请求使用 `16:9` 或 `9:16`、小写 `4k`，时长分别限制为 3–15 秒，以及首尾帧插值的 3–10 秒。已知的 HTTP 400 和 422 失败会映射为安全诊断，不暴露提示词、凭据或服务商原始错误，并为不支持的端点保留安全回退。
- **服务商探测与模型实测**。子端点探测按 `openai`、`openai-responses`、`anthropic` 或 `gemini` 协议隔离。手动的 `endpointCaps` 固定值与 TTL 运行时及探测结果 `detectedEndpointCaps` 分开保存，**重置**会把固定值恢复为自动。一套统一的模型 `testMode` 会隐藏不可实测的 `music`、`video`、`realtime`、`moderation` 和未接通 Gemini TTS 模型的**实测**按钮，批量探测保留每项的 `unsupported_kind` 结果。
- **控制台布局**。所有 `Select` 弹层都使用浏览器顶层、`popover="manual"` 和符合严格 CSP 的可构造 `CSSStyleSheet`。`BarChart` 工具提示在所有抽屉和卡片中限制在视口内。
- **验证题库**。`VerifyPoolCard` 编辑数字时不再对数值调用 `.trim()`。目标数量和轮换数量的增量反馈准确显示，实时补题轮询有明确上限。
- **官方插件与渠道**。后台任务新增本地化的 `media_job` 徽章。核心 `BUILTIN_RETIREMENTS` 和官方插件子模块都退役 `release-watch` 与 `rss-watch`，由 `feed-watch` 替代。官方 Discord 与 Slack 插件为 `2.2.3`，飞书为 `2.2.2`，均支持 SDK `2.8.0`。
- **核心整治**。私聊话题 lane 彼此隔离，`/new` 正确推进主线程水位线。`/usage` 按槽位拆分，并统计没有价格的媒体调用。流式分片和媒体标签中的密钥脱敏都能处理零宽字符。技能重新启用增加宽限期覆盖，双语路线图已刷新。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新镜像。固定版本部署请先更新 `.env` 里的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.26
+TGSEEK_VERSION=v0.6.27
```

## [v0.6.26] - 2026-12-19

第三阶段完成了服务商管理与新一代多模态路线图。数据库结构沿用 `v16`，无需迁移。官方 `plugins/` 从 `a0c0bd9` 更新到 `d1562ab`，包含 `channel-telegram` 2.9.0。

### 新增

- **通道 SDK**。`@tgseek/sdk@2.8.0` 和 `create-tgseek-plugin@2.8.0` 为 `OutboundMedia` 增加可选字段 `title`、`performer`、`thumbnail`，并新增可选方法 `ChannelPort.sendChatAction`。`ActionPort` 对标题和表演者脱敏，校验缩略图为不超过 200 KiB 的 JPEG 或 PNG，尽力发送活动状态。旧驱动没有该方法时回退到 `sendTyping`。
- **Lyria 4**。`media_generate_music` 通过 `v1beta` Interactions API 请求生成 30–300 秒的音乐。端点不可用时，`generateContent` 可用 `thoughtSignature` 重放缓存音频。参考音频仅限纯器乐 WAV 或 MP3。核心从文件字节校验格式、测量时长，无法测量或不在 3–300 秒范围内则拒绝。Telegram 用 `sendAudio` 发送音乐，以可折叠的回复显示返回的歌词。
- **Gemini Omni 1.2**。`media_generate_video` 通过 Interactions 生成 3–15 秒的视频，最多使用六张参考图，可指定首尾帧进行插值。输出上限为 48 MiB，Telegram 通过 `sendVideo` 发送。
- **控制台与权限（4A）**。模型页可为 `music` 和 `video` 分别配置 Gemini 模型和备用模型，默认超时为 300 秒和 240 秒。实测会触发生成，因此两个槽位都不提供实测按钮。默认仅所有者可用，各群可通过 `allowMemberMusic` 和 `allowMemberVideo` 分别向成员开放。每日配额在同一实例内按成员和类型跨群计算。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新镜像。固定版本部署请先更新 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.25
+TGSEEK_VERSION=v0.6.26
```

## [v0.6.25] - 2026-12-19

第二阶段新增媒体会话与服务商能力管理。首次启动前请备份 `tgseek.sqlite`。一次追加式迁移将数据库结构从 `v15` 升至 `v16`。SDK 保持 `2.7.0`，`plugins/` 保持 `a0c0bd9`。

### 新增

- **服务商子端点与模型实测**。模型页通过 `POST /api/providers/:id/probe-endpoints` 探测子端点，不触发计费生成，也不上传文件。`providers.endpoint_caps_json` 记录端点能力。端点缺失（404、405 或 501）时可回退，更换地址或协议时清除旧标记。模型抽屉将手动指定的能力保存到 `provider_models.capabilities_json`，并通过 `last_probed_at` 和 `last_probe_ok` 显示上次实测时间和结果。
- **音视频输入**。兼容的 Gemini 和 OpenAI Responses 模型可直接读取音视频。手动设置的音视频开关优先于自动识别。按决策 3A，`openaiVideoReadMode` 默认为 `"auto"`，优先使用 Files API 和服务端 `video_read`，无法上传时可退回沙箱 FFmpeg 短预览。即使任务取消或失败，也会尝试清理已获得文件 ID 的上传文件。连续三次删除失败会记录警告。
- **多轮改图**。回复 Nano Banana 3 生成的图片即可继续编辑。只有创建者能在原对话里复用 `media_sessions` 记录。Gemini 支持 Interactions API，重放文本和图片时保留 `Part.thought_signature`。端点缺失或手动关闭时可退回 `generateContent`。要求发送原图（`send_original`）时以文档无损发送（Telegram 使用 `sendDocument`）。
- **媒体任务**。`MediaJobManager` 对同一会话内每位用户的同类任务加锁，限制全局并发和每日次数，并提供取消按钮。重启后未完成的任务标记为中断，不会重新执行。控制台的媒体设置可调整视频模式、并发数以及图片、音乐、视频的每日限额。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新镜像。固定版本部署请先更新 `.env` 里的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.24
+TGSEEK_VERSION=v0.6.25
```

## [v0.6.24] - 2026-12-19

服务商管理第一阶段完成。数据库结构仍为 `v15`，SDK 仍为 `2.7.0`，已有部署无需迁移。

### 新增

- **模型发现与管理**。模型目录区分十种类型，按模型系列归拢日期快照，支持 Gemini 和 Anthropic 分页。原来最多列出 200 个模型，现在最多读取 5 页、2,000 个模型。`UpstreamPicker` 支持搜索、按类型筛选、折叠快照和多选导入。移除前可以核对上游列表中缺失的已保存模型。`ModelDrawer` 支持手动覆盖识别出的能力。
- **批量健康检查（决策 2A）**。默认只对对话、嵌入和决策模型发出真实请求。媒体模型默认只查列表，需主动选择才会执行支持的付费测试。批量移除会保留槽位正在使用的主模型和备用模型。
- **OpenAI Decisions API**。可选的 `decision` 槽位通过 `DecisionClient`（`POST /v1/decisions`）处理首帖广告审查、资料检查、群自助承诺检查和记忆写入判断，遵循单个模型的协议和基础地址设置。端点不可用时可退回结构化输出。实测会直接报告端点失败。
- **官方市场**。`plugins/` 从 `d772740` 更新至 `a0c0bd9`，新增 `edge-tts` 1.0.0，`channel-weixin` 更新至 2.1.1，空闲轮询时保留游标。

### 修复

- 允许调整采样参数的模型可按次覆盖槽位温度，包括设为零。语音合成会把有效的 `speed` 值传给 `audio/speech`。

### 配置变更

- `compose.yaml` 无变更。
- `.env.example` 固定到新镜像。固定版本部署请先更新 `.env` 里的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.23
+TGSEEK_VERSION=v0.6.24
```

## [v0.6.23] - 2026-12-19

四个批次，每批都有独立复核和回归测试：成员按目的地联网（V23-1）、定时任务和目标里指定技能以及控制台中的待处理审批（V23-2）、带有媒体提供者受保护 WebSocket 的 `@tgseek/sdk` `2.7.0`（V23-3），以及这些功能的控制台控件（V23-4）。没有迁移：数据库结构仍为 `v15`。

### 新增

- **成员按目的地联网**（`sandboxCodeAllowedHosts`，V23-1）。**允许成员命令访问网络**关闭时，成员的沙盒命令只能访问你列出的主机，例如 `pypi.org, *.pythonhosted.org`（最多 100 个；`*.` 只匹配子域名；IP 地址和内部主机名会被拒绝）。此时成员命令经过一个单独的转发器，它在做任何事之前先用列表检查每个连接；直连路由下，它自己解析主机名，拒绝私有地址，并连接到它检查过的地址。需要 Linux 且 Landlock ABI 4 及以上，才能把命令的连接固定到这个转发器：内核更旧、列表为空、或者必需的代理缺失或损坏时，成员命令保持离线并附带提示。走代理时由代理解析主机名，所以避免使用 `*.nip.io` 这类通配写法。在**系统 → 沙盒**里成员联网开关旁设置。
- **定时任务和目标里指定技能**（DU-13，V23-2）。智能体任务（`job_manage` 的 `skills`，存在 `params_json` 里）和目标（`goal_manage` 的 `skills`，存在 `settings_json` 里）可以指定最多五个技能，每次运行先用 `skill_read` 读它们。保存时和每次运行前都会在工作运行的会话里核对：技能已不存在或在那里被停用时，运行在任何模型调用之前失败（任务为 `missing_dependency`）。只有任务的创建者或所有者能给任务加上 `skill_read`；技能不授予任何东西。
- **控制台中的待处理审批**（V23-2、V23-4）。`GET /api/approvals` 列出聊天里等待**批准**的请求（类型、会话、请求者、脱敏摘要、剩余时间；从不包括按钮令牌或参数），`POST /api/approvals/<id>/cancel` 关闭一个请求而不执行它，并撤销两个按钮。重启后，未决请求根据持久化的按钮重建。**自动化 → 审批**列出它们并提供**取消**，有请求等待时定时任务页会提示。服务把实时的审批门交给控制台。
- **媒体提供者受保护的 WebSocket**（`@tgseek/sdk` `2.7.0`，V23-3）。`tts`、`stt` 或 `image` 提供者可以用 `ctx.ws.connect(url, { headers?, protocols? })` 访问流式接口：只接受 `wss:`，主机须在 `permissions.network` 中，不接受内部主机名或私有 IP 字面量，按实时的 `webAndPlugins` 策略路由（必需的代理缺失或损坏时拒绝）。一个插件最多持有四个这样的连接；请求结束或插件停止时它们会被关闭，即使提供者篡改了自己的连接对象也一样。功能插件的其他出站访问仍然只有只读 HTTP。`createTestHost` 新增 `wsConnect` 选项用来模拟连接。使用 `ctx.ws` 的插件须把 `tgseek.minCoreVersion` 设为 `0.6.23`。
- **服务器视图中的 MCP 隔离状态**（V23-3）。`GET /api/mcp/servers` 为已连接的 stdio 服务器返回 `confinement`（`{ confined, network }`）。
- **控制台控件**（V23-4）：
  - **扩展 → MCP**：每个工具都有**运行前询问**开关（`askTools`），带“先询问”标记、“无人值守的运行不能调用这类工具”的说明，把破坏性工具设为询问前要先确认；stdio 服务器显示 **Landlock** 或**未隔离**以及网络路由（从不显示转发器的端口）。
  - 会话抽屉和群自助卡片里的**成员管理请求**（`allowModRequests`）。

### 变更

- 对受限管理员，名单里没有 `mod_restrict` 或 `mod_delete_batch` 时，**有效权限**显示“未授予”而不是“不限”。
- **系统 → 沙盒**会把手动选择的分页写入地址，同一个 `?part=` 链接可以再次打开它。
- **审批的后续修正**（V22-2 复核）：取消请求时在同一个事务里撤销两个按钮；成员请求的删除一条都没删掉时，以读者的语言报告为失败。

### 配置变更

- `compose.yaml` 无变更。数据库结构仍为 `v15`（没有迁移）。`@tgseek/sdk` 和 `create-tgseek-plugin` 从 `2.6.0` 升到 `2.7.0`；`plugins/` 的版本仍为 `d772740`。
- 新的运行时设置 `sandboxCodeAllowedHosts`（默认为空）在控制台里设置，不是环境变量。
- `.env.example` 固定到新镜像。固定版本部署请先更新 `.env` 里的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.22
+TGSEEK_VERSION=v0.6.23
```

## [v0.6.22] - 2026-12-19

五个批次，每批都有独立复核和回归测试：可选的首帖广告审查（数据库结构 `v15`）、在 Linux 沙盒启动器中隔离的 stdio MCP 服务器（DU-82）、审批门以及 MCP `askTools` 和成员转给管理员的请求（AD-6）、核心工具组的工具真实信息（DU-113），以及控制台工作台。`@tgseek/sdk` 和 `create-tgseek-plugin` 仍为 `2.6.0`。

### 新增

- **新成员发言广告审查**（数据库结构 `v15`，`spam_review_messages`）。每个群都可以在无需唤醒的情况下审查每位成员的前三条消息：**关闭**（默认）、**只记录**、**删除** 或 **删除并封禁**，在 **Agent → 权限** 中该群的访问设置旁边设置。已有的历史消息也会计入，删除已审查的消息或重启都不会重置名额。由 `guard` 模型（未设置时用 `chat` 模型）在正常预算内、不带工具地审查；只有置信度达到 0.95 或以上的明确广告才会被处理。模型看不到图片的审查、期间被编辑或群设置已改变的消息，以及平台不能确认是普通成员的发送者（绝不会是所有者、管理员或机器人）都会被跳过；自动处理需要支持公开资料查询的驱动，封禁只在删除成功之后进行。固定的群规则仍然先执行。
- **审批门**（`ApprovalService`，`v0.7` 审批功能的第一部分）。需要等人决定的操作会以卡片形式发出，带**批准**和**拒绝**按钮：成对的、持久化的操作令牌，15 分钟有效，重启后仍在。按下任一个都会同时撤销两个，正在决定的请求不会执行两次，执行任何操作之前都会重新核对批准者的实时权限。平台不支持按钮时不会有卡片，也不会执行任何操作。决定之后，卡片会写明谁做了决定以及脱敏后的结果。
- **MCP `askTools`**：服务器在这个列表里的工具会被提供，但每次调用都会发出一张审批卡片，只有运维方批准后才执行一次（所有者；在群里授予 `mod` 的服务器还包括该群管理员；绝不是普通成员）。定时任务、目标和后台任务会得到无人值守拒绝。通过 `POST|PATCH /api/mcp/servers`（`askTools`）设置；无需迁移。
- **成员可以请管理员处理**（AD-6，`mod_request`）。在管理员开启了 `allowModRequests`（`mod_config_chat`，默认关闭）的群里，可以和机器人对话的成员可以请求置顶或取消置顶一条消息、删除最多五条消息，或把一名成员禁言 1 到 60 分钟；每位成员每 10 分钟最多三次请求。请求时和批准时都会检查目标（绝不能是所有者、管理员或机器人）。操作以批准的管理员身份、在其自身的实时权限上限内执行，并带着批准者和请求者记入 `moderation_actions`；一条都没删掉或只删掉一部分的删除会记为失败并带上数量。关闭这个选项会让待处理的卡片失效。
- **控制台工作台**（V22-3）：
  - **Agent → 权限** 有四个视图（访问、验证、群规则、实际权限）。**实际权限** 显示某个人在一个会话里能做什么，以及每项能力来自哪条规则（`GET /api/chats/<scopeKey>/effective-permissions`）。
  - **记忆与会话**：**为什么机器人没有回复？**（`GET /api/chats/<scopeKey>/diagnose`：通道、成员身份、访问、唤醒方式、模型与冷却、预算、群规则、最后一条入站消息），以及针对每个会话和全局范围的召回测试（`GET /api/chats/<scopeKey>/recall`，经过脱敏，不改变使用次数）。已退出且没有记忆的会话折叠在一个带计数的开关后面。
  - **模型**：在 `tts`、`stt` 或 `image` 槽位那一行选择为它服务的插件（`GET /api/providers` 列出 `pluginMediaProviders`；保存为 `mediaPlugins`）。
  - **技能** 显示使用次数、最近一次使用以及待处理草稿的标记；**学习** 台账条目显示来源、工具、错误类别、冲突、信号和置信度；**人设** 实时预览拼装后的提示词，带字符数和 token 估算，保存栏始终可见。
  - 插件显示运行时数据和有新版本的标记，只做通道的驱动没有会话开关，通道设置字段有中英文名称，**沙盒** 会跟随 `?part=` 链接，日志终端有三档高度和可折叠的筛选，表格和标签行在窄屏上表现更好。

### 变更

- **stdio MCP 服务器在 Linux 沙盒启动器中运行**（DU-82）。在 Linux 上、启动器确认支持 Landlock 时，stdio 服务器经 `exec-linux --exec` 运行（直接执行它的参数列表，不经 Shell，保留标准输入），只能写 `<DATA_DIR>/mcp-work/<id>`，只读可执行地使用工具箱，碰不到密钥文件、数据库、插件和沙盒工作区；seccomp 过滤、不产生核心转储、子进程收养和监督进程照常生效，最多 128 个进程、1 GiB 内存、不限 CPU 时间、nice 10。它的网络按服务器的代理模式决定：直连、经回环转发器连到代理（也支持 `socks5h://`；子进程看不到代理及其凭据），或在必需的代理缺失或损坏时离线。只有受隔离的服务器才能从工具箱启动 `python3` 或 `uvx`。沙盒和 MCP 在同一处（`src/sandbox/launcher.ts`）查找并探测启动器。没有启动器或 Landlock 时，服务器像以前一样不受隔离地运行。
- **纠正声称缺少核心工具的回答**（DU-113）。调用者明明能用 `web_search`、记忆、`kb_search`、聊天记录或 `context_inspect`，回答却说缺少它们时，会被退回一次，并附一行只点名这些工具的提示；不授予、也不挂载任何东西。这一轮已经用过的同类工具（或其延迟加载的同组工具）会让两种检查都不再触发，否认所点名的工具组取自回答本身的否认句，而不是请求里的词。

### 修复

- **沙盒 Shell 命令总是从 `/dev/null` 读取标准输入**（DU-82 复核）：即使启动器是带着管道启动的，Shell 命令也会读到输入结束。
- **`context_inspect` 列出会话里实际开启的插件**（实时的 `enabledPluginsFor`，而不只是作用范围表）。
- **由插件提供的媒体槽位按会话判断**：插件的媒体调用需要可信会话（运维方的探测除外），判断槽位是否已配置（`MultimodalClient.configured(slot, scopeKey)`）时会忽略在该会话里关闭的插件，工具、运行时快照和入站语音都一样。
- **失败的后台任务不再报告空消息。**

### 配置变更

- `compose.yaml` 无变更。`@tgseek/sdk` 和 `create-tgseek-plugin` 仍为 `2.6.0`，`plugins/` 修订版仍为 `d772740`。
- **数据库结构 `v14` → `v15`**（`spam_review_messages`），启动时执行的增量迁移。升级前请备份 `./data`（至少 `tgseek.sqlite` 和 `.secret_key`）：`v0.6.21` 无法打开 `v15` 数据库。
- `.env.example` 固定到新镜像。固定版本部署请先更新 `.env` 里的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.21
+TGSEEK_VERSION=v0.6.22
```

## [v0.6.21] - 2026-12-19

四个经排查的批次（W2-1 至 W2-4），每批都有独立复核和回归测试，同时发布 `@tgseek/sdk` 和 `create-tgseek-plugin` `2.6.0`，并更新官方通道插件。

### 新增

- **`context_inspect`：助手查看自己的处境**（W2-1）。一个只读工具报告可信会话（会话类型、语言、谁可以对话、自助功能和群规则是否开启）、调用者及其拥有的权限、这里提供或扣下了哪些工具（所有者在群里还能看到只在其私聊中可用的工具），以及运行环境：模型、搜索、技能、这里开启的插件、沙盒和可选模型槽位（非所有者只能看到槽位是否可用）。`system` 区块（版本、通道状态、模型槽位、冷却、健康提示数量）与 `sys_status` 一样只在所有者自己的私聊中提供。所有内容都取自可信上下文，从不取自模型输出。
- **由插件提供语音合成、语音转写和图片后端**（DU-31，W2-4）。借助 `@tgseek/sdk` `2.6.0`，插件可以注册 `tts`、`stt` 或 `image` 后端（`api.ttsProvider`、`api.sttProvider`、`api.imageProvider`，各需自己的权限 `provider:tts` / `provider:stt` / `provider:image`，等级 `standard`）。运营者用新的运行时设置 `mediaPlugins`（`{ tts, stt, image }`，每项是插件 id 或 `null`，默认全为 `null`）为每个槽位选择服务的插件。核心会遮盖输入中已登记的密钥，检查返回内容的大小、格式和 MIME 类型，把调用限制在 60 秒内，并以 `plugin:<id>` 记录用量。下一步计划官方 Edge TTS 插件。
- **`@tgseek/sdk` 和 `create-tgseek-plugin` `2.6.0`**（W2-4），六个模板全部更新：
  - `RESERVED_TOOL_PREFIXES`（`sys_`、`mod_`、`acl_`、`sandbox_`、`self_`、`memory_`、`kb_`、`skill_`、`job_`、`goal_`、`session_`、`chat_`、`context_`、`media_`）和 `isValidPluginToolName`：插件工具或通道驱动的原生工具不能再使用核心工具族的名字。清单检查、`api.tool`、原生工具和模拟宿主都会拒绝。
  - `PluginLlmError`（属于 `PluginToolError`）：插件模型调用除插件自身额度外的每一种失败，带有类型化的 `errorClass`、`retryable` 和 `status`；消息只由这些内容组成，绝不含提供方的原文。`PluginBudgetError` 不变。
  - `OutboundOptions.draftId`（OP-49）：流式回答定稿时，第一条消息会指明它定稿的草稿，驱动因此采用正是那份预览。`ChannelCapabilities` 接受可选标志 `supportsStreamingDrafts`、`supportsReactions` 和 `supportsPolls`。
  - 用 `2.5.x` 构建的插件无需改动即可继续使用。使用新媒体提供方的插件需要核心 `0.6.21`。
- **自动运行的 `job_finish`**（W2-2）。定时智能体任务、目标唤醒和后台任务可以用 `job_finish` 工具（`done`、`skip` 或 `fail`，附原因或摘要）结束运行，代替 `[SKIP]` / `[FAIL]` 标记。`fail` 总会把运行记为失败，即使回复看起来正常；`skip` 什么都不发，若运行自己的工具已经发过，仍记为由工具完成；`done` 绝不能顶替必需工具（没调用必需工具的运行照样失败）。这个工具只存在于自动运行中：聊天回合从不提供，任务也不能被赋予它。不调用它的运行和以前一样。
- **控制台运行设置中的成员沙盒配额**（W2-2）。`sandboxCodeDiskMiB`（一个成员工作区的磁盘配额，10–1024 MiB，默认 50；也是一条成员命令能写出的最大文件）和 `sandboxCodeExecPerMin`（一个成员在任意 60 秒内能启动的命令数，1–120，默认 12）取代了固定的 50 MiB 和每分钟六条命令。所有者从不限速。

### 变更

- **成员命令频率**（W2-2）。默认改为每个成员每分钟 12 条命令（原来是六条）；如需旧值，请把 `sandboxCodeExecPerMin` 设为 6。
- **经验会注意环境变化**（W2-3）：夜间维护会把“没有联网搜索”“沙箱未开启”“`kb_import` 不可用”这类声明某项能力缺失的通用或工具经验，在服务报告该能力已可用（有可用的搜索后端、沙箱已开启、工具已注册）后以 `env-changed` 退役，可撤销；运营者自己写的经验不受影响，被人恢复的经验不会再次被判定。
- **与现有经验相反的新经验**（W2-3）：纠正或明确请求会取代同一范围内与之相反的经验（“总是用 X”对“不要用 X”），记入同一条台账记录，撤销时恢复旧经验并退役新经验；`confirm` 模式下待定记录会列出与之冲突的经验（`conflictsWith`），批准时一并退役。由工作结果学到的经验只会取代置信度不高于自己的经验。运营者的经验永远不会被取代。
- **学习台账的证据**（W2-3）：`GET /api/learning/events` 在每条记录的 `evidence` 中增加 `origin`、`toolNames`、`errorClasses`、`conflictsWith`、`signalCount` 和 `confidence`，取自记录本身及其关联的追踪、工具记录和本轮结果：只有名称、状态和数量，绝不含成员的原话。
- **`web_fetch_clean` 无损读取 JSON 页面**（W2-1）。JSON 或 `+json` 页面在分页前被缩进排版，但不会被解析后重新生成，所以 64 位 id、`-0`、`1e400` 和重复的键都按服务器发来的样子交给模型；被截断或无法解析的文字按原样保留，二进制类型仍被拒绝。
- **概览显示通道的实时状态**（W2-1）。概览带上每个通道的实时状态，正在重连的通道不再算作运行中。保存的状态带有 `since`，即同一状态连续上报的起点，所以每次重试都重新上报的驱动不会再掩盖一直坏着的通道：只有本进程运行着它的驱动、且重连超过宽限期时，正在重连的通道才算健康问题。`sys_status`、上手引导提示和 `context_inspect` 按同样的方式计算。

### 修复

- **共用的模型设置**（W2-1，R3 的后续）：控制台的模型列表和知识库索引键用同一条规则确定实际生效的服务商；可选媒体槽位无法服务时以代码报告原因（`unconfigured`、`provider_disabled`、`cooling`、`unsupported_kind`）。
- **测试**（W2-1）：测试辅助函数的消息 id 从 100000 开始，不会再和模拟通道自己的 id 撞上（CI 在 id 500 处的偶发失败）。
- **沙盒命令不再生成 core 文件**（W2-2）。Linux 启动器为每条命令（所有者和成员都一样）把 core 文件大小设为 0（软、硬限制都是），崩溃的运行时不会再在 `<DATA_DIR>/sandbox` 里留下数 GiB 的 `core` 文件。
- **发进沙盒的文件不会被引出工作区**（W2-2，W0-1 的后续）。把上传保存到 `.inbox/` 和写工作区文件时，现在逐级打开目录且不跟随链接，并通过该目录的描述符创建文件（Linux 上经 `/proc/self/fd` 核对），所以同时把 `.inbox` 或上级目录换成链接的命令只会让保存失败，而不会写到工作区之外。
- **复核小项**（W2-3，W0-2、R1 和 R2 的后续）：展示给模型的经验总长不超过 12,000 个字符（复核、学习环节、对话轮次）；向量扫描在服务商故障期间的周期性检查中保留退避；压缩摘要在最小输入下仍被输出上限截断时会被拒绝并记录 `compaction_truncated_at_floor` 警告，而不是被并入；阅读服务自身模块（`gateway`、`model-catalog`、`executor` 等）的源码不再被当成阅读第三方库。
- **官方插件**（`plugins/` 从 `ab9ab08` 到 `d772740`）。请在**插件 → 已安装**中更新：
  - **`channel-weixin` `2.1.0`**：修复实时轮询——腾讯 iLink 省略取值为零的 `ret` / `errcode`（proto3），导致每次 `getupdates` 都报“missing iLink success receipt”；现在只有其中之一存在且不为零时才算错误，无法读取、为空和格式错误的回复仍被拒绝。同时与官方 iLink 客户端 `2.4.10` 对齐：64 位消息 id 保持精确，`scaned_but_redirect` 和 `baseurl` 切换到经过校验的地区主机，`longpolling_timeout_ms` 决定下一次轮询，`iLink-App-Id` / `iLink-App-ClientVersion` 请求头，引用消息（`ref_msg`）成为 `replyTo`（格式错误的引用只会被丢弃，绝不丢消息），直接的 CDN 地址，尽力而为的 `notifystart` / `notifystop`，等待扫码、重连或过期时 `isRunning()` 为 false。**它的网络权限改为 `*.weixin.qq.com`**，所以更新时需要重新批准。
  - **`channel-discord` `2.2.2`、`channel-slack` `2.2.2` 和 `channel-feishu` `2.2.1`**：只有草稿 id 与 `OutboundOptions.draftId` 一致时，才把流式预览采用为最终消息（OP-49），不论最终文字是什么样；在旧核心上仍使用文字前缀判断，所以它们的 `minCoreVersion` 不变。

### 配置变更

- `compose.yaml` 无变更。数据库结构仍为 `v14`，`@tgseek/sdk` 和 `create-tgseek-plugin` 升到 `2.6.0`，`plugins/` 版本从 `ab9ab08` 到 `d772740`。新增运行时设置 `sandboxCodeDiskMiB`、`sandboxCodeExecPerMin` 和 `mediaPlugins`，在控制台中修改；默认值无需任何操作（成员命令频率从每分钟六条提高到 12 条）。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.20
+TGSEEK_VERSION=v0.6.21
```

## [v0.6.20] - 2026-12-19

十二个经排查的质量、学习、自主运行安全、运维和控制台批次（W0-1 至 W0-4、W1-1 至 W1-4、R1 至 R4），每批都有独立复核和回归测试。

### 新增

- **控制台的沙盒工作台**（R4）：**系统与安全 → 沙盒**（`#/system/sandbox`）有一条概要栏（模式、内核隔离与网络、工具箱用量、运行中的作业）和五个视图：**配置与限额**、**运行记录与作业**（按类型、状态和来源筛选、搜索、带完整命令、输出和改动文件的详情抽屉）、**工作区文件**（路径导航、搜索、默认隐藏点文件、排序、每页 30 项、预览抽屉）、**工具箱**（用量条、类型筛选、搜索、默认隐藏自动安装的依赖）和**快照**。切到其他视图时，未保存的配置草稿仍然保留。**系统与安全 → 通用**保留外观、通用设置和每日预算。
- **更多健康提示**（W1-4、R3）：概览、上手引导和 `sys_status` 还会报告 `model_cooling`（主槽位的模型冷却超过 30 分钟）、`stale_override`、`slot_kind_mismatch`、`plugin_hooks_degraded`、`vault_consumers_issue`，以及失败后被暂停的任务（`jobs_attention.pausedFailed`）。通道实例新增 `reconnecting` 状态；已启用但正在重连或出错、又没有报告问题的实例会得到脱敏的 `channel_problem` 提示。
- **提示词与工具的真实信息**（W1-2）：提示词写明平台及其格式（平台没有富文本时给出纯文本指引）和会话的模型覆盖；运行时快照带上搜索状态、已启用的插件、按所有者分的活动目标、沙盒是否忙碌，以及会话的知识库路径。功能被关闭或未配置时，会和权限拒绝分开报告；工具错误带结构化元数据。
- **`plugin_scope` 可作用于其他会话**（W1-2）：所有者在自己的私聊里可以查看并开关同一通道实例上某个群的插件（按 scope key、`@username`、标题或 chat id）；管理员仍只能管理自己的会话。
- **更清楚的控制台**（W0-4）：知识库会说明为什么没有嵌入模型为索引服务；模型槽位显示冷却标记和当前顶替的备用模型；保险箱区分被拒绝的授权和不存在的使用方；学习条目带文字说明的原因和调用者名字。

### 变更

- **控制台移除模型试验场页面**（R4）：侧边栏入口、系统标签页和命令面板入口都已移除，旧地址 `#/system/playground` 会打开**通用**。`POST /api/playground/run` 作为后端路由保留，供脚本、提示词评估和端到端测试使用。
- **最小权限的智能体任务**（W1-1）：创建时没有明确给出 `tools` 的智能体任务会去掉高权限的 `OPT_IN_JOB_TOOLS`（`mod_*`、`tg_manage_*`、`tg_ban_*`、`tg_set_chat_permissions`、`sandbox_exec`、`sandbox_job_start`、`skill_create`、`skill_update`、`kb_share`、`memory_delete`、`goal_manage`、`schedule_followup`、`spawn_background_task`）并报告被省略的工具；持有这些权限的创建者需要在 `tools` 或 `requires` 里点名。已有任务保留冻结的工具。
- **目标的事件唤醒**（W1-1）：事件唤醒不带 `system`、`acl`、`code`、`mod`、`task` 和受限 `mod` 工具；创建者持有 `task` 或 `system` 时，只保留限定在当前目标上的 `goal_manage`（`get`、`update_state`、`complete`）。`goal_manage` 本身需要 `task` 或 `system`。
- **`[FAIL]` 约定**（W1-1）：智能体任务、目标和后台任务在第一行（或简短标题后的第二行）写 `[FAIL]`（或 `[失败]`）表示运行失败；引号、列表、代码块和正文中间的提及不算。跳过的运行保留任务的失败次数和最近错误。
- **命令运行时的沙盒文件工具**（W0-1）：在 Linux 上的所有者工作区里，`sandbox_read_file`、`sandbox_list_files` 和 `sandbox_send_file` 可以与前台命令并行；它们打开的每个描述符都会在打开后经 `/proc/self/fd` 核对。成员工作区和其他主机仍使用独占锁。
- **一条命令改了什么**（R1）：`.local`、`.pw`、`.tmp`、`.config`、`.npm`、`.bun`、`.cargo` 和 `.rustup` 加入不做比较的文件夹，浏览器和工具链缓存不会再让工作区超过条目上限。
- **经验**（W0-2）：经验只有在词语、语义或点名的工具匹配时才进入一轮对话（运营者写的经验保留有限的位置）；纠正、`/retry` 或换个说法只惩罚与之重叠的经验；经验至少被纠正三次、且纠正次数超过肯定次数两倍时才退役；工具结构只增不减的变化会保留已证明有用的工具经验；工具经验上限为 20。
- **控制台布局**（R4）：分栏视图占满日志停靠栏上方的窗口，会话列表每页 15 条，824 px 高度下 17 个侧边栏链接都能放下，所有范围的经验在一个可搜索的列表里，每页 30 条。

### 修复

- **沙盒**（W0-1）：Shell 失败（非零退出、信号）会如实交给模型，不再看起来成功；代理环境变量保持干净；在确认 Landlock 生效时，受保护路径的命令检查不再拦截无害的提及。`sandbox_exec` 说明了 POSIX `/bin/sh`、`.inbox/` 和 `$TGSEEK_SKILLS_DIR`。
- **网关、管理与 SSRF**（W0-3）：多模态槽位拒绝类型不对的模型并给出本地化错误；读不到管理员列表时，管理操作以不同的提示一律拒绝；不带点的主机名（`intranet`、`router`）在解析之前就按内部地址拒绝，经 `socks5h` 代理时也一样，并拦截 `.localdomain`、`.corp`、`.intranet` 和 `metadata.google.internal`；JSON 回退只读取顶层配平的对象；未保存的 `/model` 覆盖会被遵守。
- **学习与记忆**（W0-2、W1-3、R2）：成员无法污染工具经验；服务商出错时向量队列退避而不清空；反思最多能看到 200 条经验；情节跳过无关紧要的闲聊，并对重复的定时输出去重；人设规则去重更精确；自动提取不再把运行时开关、一次性差事和过去的事件存进记忆，短期事件默认两天后过期，群规则要经过台账确认；提到内部文件、密钥文件或数据库的文字会被拒绝；退役的经验七天内不会再回来；自主草拟技能遵守自主学习开关和待定上限，缺少会话记录时一律不草拟；追踪里重复的工具错误按摘要去重。
- **记忆维护**（R1）：夜间整理以 25 条为一批并使用结构化输出，被截断的批次减半重试，并报告某个会话为什么没有整理；压缩时把过大的片段输入减半来恢复。
- **保险箱与权限**（W0-4、W1-4）：`POST /api/secrets/<name>/prune` 接受可选的 `refused` 列表（最多 100 个名字），只有已批准的本地状态确认某个被点名的使用方永远拿不到这种凭据时才移除它，从不依据插件市场缓存；`POST /api/secrets` 拒绝新加入的被拒绝使用方。ACL 授权会拒绝明显属于其他平台的用户 ID。
- **插件与通道**（W1-4、R3）：插件的模型调用按 CJK 计算 token，错误类别经过清理；记忆桥的拒绝原因分开说明；历史读取带上 `replyToUserId`；插件运行时视图列出订阅的事件和通道驱动的工具；通道最近收到消息的时间在重启后保留；概览过滤失效的冷却记录，只统计有效的记忆；嵌入槽位冷却时，知识库覆盖率改用索引的模型。
- **检查**（W1-2）：“声称已执行”检查认识人设自己的名字和更多中文动词，跳过第三方的转述，并检查长回复的首尾两端；无关的写操作之后仍会触发拒绝纠正；任务达到迭代上限时会被要求回答 `[FAIL]`；按钮和插件命令用 `accessFor()` 检查受限管理员。

### 配置变更

- `compose.yaml` 无变更。数据库结构仍为 `v14`，`@tgseek/sdk` 和 `create-tgseek-plugin` 仍为 `2.5.1`，`plugins/` 版本仍为 `ab9ab08`。没有新的运行时设置。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.19
+TGSEEK_VERSION=v0.6.20
```

## [v0.6.19] - 2026-12-19

### 修复

- **格式化、连接器、漏洞公告与密钥文件**（FP-03 至 FP-04、FP-09 至 FP-14、FP-22 至 FP-25）：
  - 首次启动生成的密钥文件以原子方式发布，绝不覆盖已存在的文件：通过硬链接（`linkSync`）放到位，不支持硬链接的文件系统改用 `O_CREAT | O_EXCL`；并发读取有限次重试，POSIX 上对目录执行 `fsync`。
  - 漏洞公告查询用去重后的完整 CVE 列表对照 CISA KEV，NVD 截断或出错时 `inKev` 仍然准确；通过 GHSA 发现的 CVE 也并入 NVD 和 KEV 的检查，共享的 KEV 下载不再随某个调用方的取消而中止。
  - `http-ro` 在每一跳 DNS 与 SSRF 查询上都执行请求超时和调用方的 `AbortSignal`；`github.ts` 解码被截断的 Base64 UTF-8 时不再在末尾留下替换字符。
  - HTML 分块严格不超过 `maxLen`，标签保持配对，实体和代理对保持完整，过大的标签对会干净地降级。`completeMarkdown` 先扫描行内代码和代码块，再检查残缺的标签。短表格保留链接地址。`DraftStreamer` 中迟到的 `"stopped"` 不会覆盖本地的 `abort()`。`ActionTokenStore` 先校验并保存令牌再放入缓存，并执行 `maxTokens`，优先保留能从数据库恢复的令牌。`spokenText` 会去掉原始的 `<pre>` 块。
- **Playbook、SDK 构建工具与脚手架模板**（FP-01 至 FP-02、FP-05 至 FP-08、FP-15 至 FP-21、FP-26 至 FP-28）：
  - Markdown 报告为空时 `PlaybookRunner` 改用摘要，并且必须拿到真实的投递 id 才提交（试运行预览不变）。数组和标量形式的 JSON 状态能如实往返。每个阶段和每次投递前都检查取消。发送报告前先检查新状态能否序列化为 JSON、往返后是否保持不变：普通对象里值为 `undefined` 的可选键可以通过，有损或非 JSON 的值会被拒绝。原始参数只解析一次（不再重复执行 Zod `.transform()`），未知键会被去掉。**重新运行**按钮会如实报告 `runNow() === false`。
  - **行为变化**：Playbook 任务运行期间重置其状态会得到 `409 RUN_BUSY`，期间被重置的运行也不会再把旧状态写回去。
  - `tgseek-plugin dev` 拒绝位于被监视的 `src` 目录内的 `--outdir`（请换一个目录或使用 `--once`）。上传回执必须带 `plugin.id` 和 `sha256`，替换已有的包之前会先检查 262,144 字节的清单上限。
  - `create-tgseek-plugin` 在写入任何文件之前拒绝宿主保留的 id（`isValidPluginId`）。模板：`kb-importer` 用可读路径加完整地址的哈希为文档命名，清理后同名的地址不再冲突，重复的路径会把本次运行标记为不完整；`tool` 在宿主限制内按 UTF-8 字节淘汰；`observer-llm` 基于快照重新计数，并按会话串行处理；`channel-driver` 在 `sender.id` 缺失或无效时返回 `400`；`command-event` 用替换函数转义问候语。
- **调度器、目标与数据仓库**（SD-01 至 SD-04、SD-07 至 SD-17、SD-25、SD-30）：
  - 一次性任务的标记、运行和关闭在同一个 SQLite 事务里完成，崩溃后不会重放；标记只属于设置它的那次运行（`runStartedFor`），期间保存的新计划会被保留；运行期间从 cron 改为一次性的任务会被正确协调。任务暂停后才到达的宵禁 `lockChat` 会被立即撤销。修复仍遵守最多八个必需工具的上限，并为所应用的指令记录指纹，撤销才能生效。`web_push` 先检查实时范围再记为已读，移动 Playbook 任务时在同一事务中重置其 `task_states`，本地时间戳的秒数必须在 `:00` 到 `:59` 之间。
  - 修改目标的 `eventTrigger` 不再推移它的定时唤醒，待处理的一次性重试在暂停和恢复后仍然保留，夏令时的重叠和跳空都能准确扫描，webhook 目标在前 500 行之后也能分页和筛选，目标的更新与 `goal_runs` 记录在同一事务中写入。
  - 数据仓库：在已删除的摘要锚点之后才到达的延迟消息会被钳制（SD-16），知识库词法搜索不再受 200 个绑定的限制（SD-17），学习记录按处理时间分页时使用 `(resolved_at, id)` 游标（SD-25）。
- **沙箱、启动器与工具箱**（SD-05 至 SD-06、SD-18 至 SD-24、SD-26 至 SD-29、SD-31 至 SD-32）：
  - `exec-linux.c` 会保留输出转发中永久性的写入错误（`ENOSPC`、`EIO`），不会因此丢掉监管或启动器的初始化诊断；对名字恰好是 `"* (deleted)"` 的现存文件，从根目录核对 inode 后允许修改权限和时间戳，真正已删除的描述符仍被拒绝。
  - `tgseek-pkg` 和 `ToolboxManager` 跨进程锁定工具箱（非 Linux 上也会清理过期的 PID），暂存的回滚日志只在受 Landlock 约束的沙箱内重放，绝不在服务进程中重放；按虚拟包提供者筛选版本；即使归档中有更新的版本，也会把已安装的自动依赖提升为显式安装；删除 npm 的 `bin/*` 链接前先核对其目标。
  - 快照恢复在崩溃后可以继续；任务代次保护防止把前台命令的改动算到任务头上；技能脚本按版本存放在带引用计数的只读目录中；全局超过 100 个任务时，群组的任务列表在 SQL 中筛选；重复的 `.inbox/` 上传在配额检查之前就被识别；上传文件名限制为 255 个 UTF-8 字节；能识别 AVIF 文件；MIME 查询不受原型键影响。
- **npm 包**：`@tgseek/sdk` 和 `create-tgseek-plugin` 升级至 `2.5.1`（即上面的构建工具与模板修复；SDK 契约没有变化）。用 `2.5.0` 构建的插件无需改动。

### 配置变更

- `compose.yaml` 无变更。数据库结构仍为 `v14`，`plugins/` 版本仍为 `ab9ab08`。没有新的运行时设置。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.18
+TGSEEK_VERSION=v0.6.19
```

## [v0.6.18] - 2026-12-19

### 修复

- **核心并发与通道生命周期**（CV-01 至 CV-07、OP-41）：
  - `tgseek-pkg` 的下载改用能感知错误的管道：打开、写入、排空或收尾失败时立即返回 `PkgError`，关闭后删除写了一半的文件，不再留下未捕获的错误（CV-01）。
  - 通道实例停止或被替换时，其启动回调随之作废，迟到的回调不会在 `stop()` 之后触发，也不会改动 `lastInboundAt`（CV-02）。驱动在启动期间上报的状态（例如带二维码的 `awaiting_qr`）会被保留，不再被 `registered` 覆盖（CV-04）。构建后在校验或注册阶段被拒绝的适配器只会被 `stop()` 一次，其路由会完整回滚（CV-05）。
  - 目标在异步权限检查之后重新读取最新记录，期间被取消或删除的目标不会再变回 `paused`；计时运行期间修改文字或活跃时段仍会推进 `nextWakeAt`，因为只有 `status`、`nextWakeAt`、`cadenceMin` 和 `eventTrigger` 算作调度变化（CV-03）。
  - 语义回填会记录正在生成向量的 id，同一条目不会被重复嵌入或保存，而运行期间发生的变更仍会触发下一轮（CV-06）；5,000 条的队列上限在分页循环里的每次插入时都会检查（CV-07）。
  - `composeChannelAdapter` 会转发驱动可选的 `setCommands`，Telegram 的命令菜单又能正常发布和清除（OP-41）。
  - 移除五个未使用的内部声明（`HEALTH_HINT_CODES`、`SECRET_CONSUMER_KINDS`、`PlaybookRegistry.unregister`、`ConsolidationRunsRepo.list` 和 `pruneOlderThan`）。
- **工具、记录与记忆**：
  - `sys_inspect_chats` 按结构限制列表的标题和条目、详情的配置和消息，输出始终是 32,000 字符以内的合法 JSON；过大的 `config` 会先被压缩，再裁剪消息、记忆和访问规则。
  - 超过大小上限被截断的工具记录仍是合法的 `ToolAudit`：按 UTF-8 字节分阶段截断，即使有 400 多个 MCP 工具也保留 `calls`；旧的截断记录在读取时修复，损坏的 `audit_json` 读作 `null`，不再让页面出错；控制台的工具记录视图能容忍缺失字段。
  - 自动提取的 `UPDATE` 或 `SUPERSEDE` 目标已变化或消失时，这条事实会作为新记忆保存，不再被丢掉（MK-03 后续）。
  - 正在移除的同步源返回 `409` 和专用代码 `KB_SOURCE_REMOVING`（MK-08 后续）。
  - 英文的工作区快照上限提示更简短。
- **日常使用**：
  - 五分钟内的 `/retry` 算作“之前的回答没答好”的信号，不再要求换种说法；原 `/skill` 请求指定的技能会在回合开始时再次检查，请求排队期间被关闭的技能会被去掉并发出通知。
  - 成员的沙箱命令让工作区超出磁盘配额时，会记入 `sandbox_runs`，带 `limit/disk` 和真实的退出码。
  - 运行中被暂停、又被重启打断的一次性任务会在启动时按“被打断”关闭：再次启用会得到 `closed_missed`，只有创建者的**重新运行**能再跑一次。
  - 被移到其他会话、换了创建者或已删除的一次性任务，其中断通知不再带**重新运行**按钮，并说明原因。
- **测试**：行为与集成测试让目标核心模块的覆盖率达到 95–100 %（其中 `harden`、`keyfile`、`wiring`、工具审计和 `tool-audits` 为 100 %，`system` 99.82 %，`socks` 99.66 %，`job-runner` 99.45 %，`routes` 98.44 %，`inbound` 97.73 %，`runner` 97.56 %，`agent-routes` 95.95 %，`index` 95.24 %），`web-admin-du80` 和 `plugin-hardening` 里两处不稳定的等待改为确定性同步。
- **官方插件**（`plugins/` 从 `f63f1e9` 到 `ab9ab08`；全部 14 个插件共修复 58 个缺陷，OP-01 至 OP-59，插件测试 518 个）。请在**插件 → 已安装**中更新：
  - `kb-sync` `1.0.2`：sitemap、GitHub 目录树或 Notion 列表读不完整时整次运行失败，不会误删本地文档；按查询哈希命名的路径保持稳定并按运行轮换；Notion 的 `429` 在截止余量内遵守 `Retry-After`。
  - `webhook-ingress` `1.0.4`：按动作记录重试并带两分钟的待处理租约，历史按 UTF-8 字节限长，HMAC 在原始字节上校验（包括 BOM），多条目去重，编辑会清除回执。
  - `http-json-watch` `2.0.2` 按类型对值做哈希；`github-watch` `2.1.2` 统一大小写，只凭证据确认。
  - `feed-watch` `1.0.3`、`release-watch` `2.0.2` 和 `rss-watch` `2.0.2`：发布列表跨页翻取，翻页边界缓存按基线锚点区分且只在跳过的运行中保留；完整 GUID 参与哈希，旧状态升级时去重；比较范围为最近 500 条。**升级说明**：RSS 和 Atom 文档改为严格按 XML 校验（接受 `DOCTYPE` 和 Unicode 组合字符），格式不正确的订阅源会让本次运行失败，而不是只读取一部分。
  - 通道驱动 `channel-discord` `2.2.1`、`channel-feishu` `2.2.0`、`channel-onebot` `2.1.1`、`channel-slack` `2.2.1`、`channel-telegram` `2.8.1`、`channel-wecom` `2.1.0`、`channel-weixin` `2.0.2`：响应按流式字节上限读取，启动可安全中止，重连按稳定会话退避，私聊预览在链接、表格和截断情况下的采用方式一致。
  - Discord 使用原生的定时禁言，解除禁言时按正确顺序处理角色，按消息标记语音并能恢复网关。飞书在明确被拒绝时回退，返回 `ChannelToolResult`，监测漏掉的 pong，并处理 `429` 和令牌刷新。Slack 以 `(channel, ts)` 标识消息，精确匹配 `<@ID>` 提及，并遵守禁言到期时间。Telegram 显式地从图片回退，保持连续的更新偏移并能从毒消息恢复，原生工具返回 `ChannelToolResult`，`draftUnsupported` 按范围生效。企业微信会清理套接字，固定草稿，返回 `ChannelToolResult`，在应用模式下校验 `errcode 0`，并能发送文档。微信对回复上下文限量并设过期（迁移 2.0.1 的状态），严格检查响应封装，并能发送文档。
  - **升级说明**：`channel-onebot` 的反向 WebSocket 只认当前这一代连接，路由缓存持久且有上限；对既不是已加入的群、也不是好友的目标**直接拒绝**，不再当作私聊发送；非零的 `group_all_shut`（NapCat 为 `-1`）视为全员禁言，并检查 HTTP 状态码。`channel-feishu` `2.2.0` 和 `channel-wecom` `2.1.0` 需要核心 `v0.6.13` 或更新版本。

### 配置变更

- `compose.yaml` 无变更。数据库结构仍为 `v14`，`@tgseek/sdk` 和 `create-tgseek-plugin` 仍为 `2.5.0`，`plugins/` 版本从 `f63f1e9` 更新到 `ab9ab08`。没有新的运行时设置。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.17
+TGSEEK_VERSION=v0.6.18
```

## [v0.6.17] - 2026-12-19

### 修复

- **记忆与知识库**（MK-01 至 MK-12）：
  - 夜间刷新 `MEMORY.md` 时重新读取文件，而不是相信缓存的副本，期间做的修改会被保留（MK-01）。全局规则或规则提议在保存前会与数据库中的当前内容核对，规则在模型调用期间被修改时会暂缓合并（MK-02）；自动提取不再能替换读取之后又被修改的记忆（MK-03）。
  - 插件同时保存两条相同的事实只占一个名额（MK-04）。保留和淘汰会考虑记忆最近一次修改的时间，而不只是创建或最近使用的时间（MK-05）；在按语义搜索中，过期的向量不再占用有效结果的排名（MK-06）。
  - 文件名规范化后指向同一路径的知识库文件，不会再抢走已有的文档或留下过期的哈希（MK-07）；删除同步来源时会等待进行中的同步结束，并在删除完成前拒绝新的同步（MK-08）。
  - 一次导入只生成一次向量、只通知一次，并带上调用者和来源（MK-09）；单独一行很长的代码会被切成有长度上限的代码块段落（MK-10）；JSON 表格缺少字段时不会再取到继承来的方法名（MK-11）；编号为 `[K100]` 及以上的引用也计入六个来源的上限（MK-12）。
- **功能与网页**（MK-13 至 MK-18）：
  - 入群验证的定时检查以原子方式领取过期的验证，仍在执行的踢出不会让新发出的验证过期（MK-13）。截断后才相同的测验选项，在按钮上也保持不同（MK-14）。
  - 不知道机器人自身身份时，频道摘要也会计入没有发送者的帖子（MK-15）。
  - JSON 始终按 RFC 8259 的要求以 UTF-8 解码，而没有 `Content-Type` 字符集的 HTML 仍按其自身的 `<meta charset>` 解码（MK-16）。被截断的文章会正确报告 `truncated`，省略号也计入长度预算（MK-17）。在开始前就被取消的插件搜索不会发出，也不占用该聊天的次数（MK-18）。
- **模型网关与任务**：
  - 不带工具的 Anthropic 请求会把之前的工具调用和结果转成纯文本，而不是在两轮之间动态工具目录发生变化时失败。
  - 只有在每个单条回退请求都成功时，才会记下嵌入服务商不支持批量请求。
  - 用新的内容更新已保存的任务并同时设置待发送结果时，两者都会保留。
  - 声称已执行操作的检查不再把“麦克风已静音”（或扬声器、设备、音量）误认为禁言了成员。
  - 控制台接口在编译时就能发现未处理的工作区快照错误码。
- **Web 管理控制台**（35 项视觉审查问题）：
  - **仪表盘**：提示徽标保持自然宽度，**忽略**按钮与操作按钮按列对齐，所有提示都被忽略的卡片只显示标题。
  - **模型**：目录日期和按钮移到分区标题中；冷却中的密钥和备用模型整体换行，冷却计数已本地化。
  - **网页搜索**：原因说明按完整句子显示，模型服务商自带的搜索每个服务商一行并使用分段开关，**重试**按钮放在提示里。
  - **工具箱**和**工作区快照**：标题中的**刷新**和**重新扫描**按钮样式一致，用量分两部分显示并增加 GiB 单位，手机上各行纵向排列，提示更简短。
  - **群规则**：两条警告放在同一个卡片正文里，失败提示链接到规则日志。
  - **对话**和**目标**抽屉：推理强度的说明更清楚，备注达到上限的 90% 时计数变为琥珀色，无效字段有明显的边框。
  - **自动化**：每个任务行的操作分为两层，计划时间保持在一行，发送位置最多显示两行。
  - **登录与初始设置**：卡片在手机上保留边距，重置命令不会被断开。
  - 大小和相对时间中的数字与单位不会被拆到两行。

### 配置变更

- `compose.yaml` 无变更。数据库结构仍为 `v14`，`@tgseek/sdk` 仍为 `2.5.0`，`plugins/` 版本仍为 `f63f1e9`。没有新的运行时设置。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.16
+TGSEEK_VERSION=v0.6.17
```

## [v0.6.16] - 2026-12-19

### 新增

- **控制台里的工作区快照**（DU-50）：**系统与安全 → 通用 → 助手沙盒**在**工具箱**旁边新增**工作区快照**面板，列出所有者工作区的快照及其大小、文件数和备注，以及它们与工具箱共享的容量上限。面板可以创建快照，覆盖同名快照前会先确认（另一个客户端在此期间创建了同名快照时也会确认），恢复前会确认，删除需要长按按钮。背后的接口 `GET`/`POST /api/sandbox/snapshots`、`POST /api/sandbox/snapshots/<name>/restore` 和 `DELETE /api/sandbox/snapshots/<name>`（管理员会话、CSRF 与初始设置限制）返回本地化的错误和 `SNAPSHOT_*` 错误码（`400`、`404`、`409`；没有沙盒时为 `503`）。

### 修复

- **MCP 传输**（LM-04、LM-19 至 LM-24、LM-27）：
  - 旧版 SSE 会话的事件流在发现工具期间结束时，会被标记为失效并重连一次，不再卡住（LM-04）。
  - stdio 服务器的输出意外结束时，未完成的请求立即失败，仍在运行的子进程会被停止（LM-19）。
  - 服务器通过 HTTP 或旧版 SSE 发来的请求，不会再被当成我方同 ID 请求的响应（LM-20）。
  - SSE 事件的切分不再取决于数据块怎样到达，以单独的 `\r` 结尾的事件会立即送出（LM-21、LM-23）。
  - 消息、行和 stderr 的上限按 UTF-8 字节计算，不会把一个字符切成两半（LM-22）。
  - 同步到知识库的资源只有在标题和元数据也相同时才会被当作未变而跳过（LM-24）；二进制资源的 5 MiB 上限按 base64 填充精确计算（LM-27）。
- **模型网关与回退**（LM-01、LM-05 至 LM-12、LM-17、LM-18、LM-26）：
  - 新的模型列表会去掉被明确排除在自动回退之外的模型；临时失败或预算停止时保留上一次完整的发现结果（LM-01）。
  - 发现过程中修改自动回退设置时，以最后一次选择为准，并在结束后再补一次发现（LM-05、LM-06）。
  - 服务商明确给出的 `Retry-After` 在到期前一直让该模型退出，有备用模型时和重启后也是如此（LM-07）；被标记为不支持工具的模型仍可以再次探测（LM-08）。
  - 服务商返回格式错误的回复时抛出带类型的错误并回退，而用 JSON 数组代替流式回复的 Gemini 网关仍然可用（LM-09）；超出上下文的图片会在清理错误正文之前被识别出来（LM-10）。
  - 调用切换到另一个模型时，Gemini 的思考签名只留在签发它的目标上（LM-11）；判断一个回合的模型能否看图时，会按照槽位的替补和备用模型来检查（LM-12）。
  - 媒体调用（`stt`、`tts`、`image`、`embedding`）会记录 HTTP 错误的失败类别，并分别记录调用方的取消和自身的超时（LM-17）；在夏令时导致午夜重复或被跳过的日子里，预算使用的本地日期也正确（LM-18）。
  - 模型拒绝某一个 JSON Schema，不再被记成拒绝所有 Schema（LM-26）。
- **流式输出与智能体循环**（LM-02、LM-03、LM-13 至 LM-16、LM-22、LM-23、LM-25、LM-28 至 LM-31）：
  - Anthropic 的 `max_tokens`、Gemini 的 `MAX_TOKENS` 和 OpenAI Responses 的 `max_output_tokens`，在 PDF 转换、结构化输出、智能体循环和整理记忆中都按长度截断处理（LM-02）。
  - 每一批工具调用之前（包括第一批）都会检查取消和硬截止时间，因软截止时间而跳过的每个调用都会在收尾前得到回应（LM-03）。
  - Anthropic 的 `message_stop` 和 Responses 的 `response.completed` 会立即结束流（LM-13）；没有序号的 OpenAI 工具调用片段会被安全地对应，流中损坏的工具参数会被拒绝（LM-14、LM-15）；流被中断时保留用量（LM-16）。
  - 流的行上限按 UTF-8 字节计算，单独的 `\r` 会立即处理（LM-22、LM-23）。
  - 声称已执行操作的检查能识别用印刷体撇号书写的英文缩写（“I’ve banned”），也不再把麦克风等设备静音误认为禁言了成员（LM-25）。
  - 模型试验场的最后一轮保留工具定义并设置 `toolChoice: "none"`，以确保得到文字回答（LM-28）；循环的每种结束方式（正常结束、达到轮数上限、截止时间）都走同一条路径，设置长度标记并执行成员操作检查（LM-29）；Anthropic 的提示词用量（新输入、缓存读取和缓存写入）在循环和试验场中只计一次（LM-30）；回合中撤下最后一个工具时，工具和工具选择会一起清除（LM-31）。

### 配置变更

- `compose.yaml` 无变更。数据库结构仍为 `v14`，`@tgseek/sdk` 仍为 `2.5.0`，`plugins/` 版本仍为 `f63f1e9`。没有新的运行时设置。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.15
+TGSEEK_VERSION=v0.6.16
```

## [v0.6.15] - 2026-12-19

### 修复

- **回合、回复与恢复**（AL-01 至 AL-07）：
  - 在 `/new` 之前刚送达的回答不会再进入截断之后的提示词（AL-01）。
  - 上下文超长重试时，以 `whileBusy: "steer"` 接收的消息恰好保留一次，不丢失也不重复（AL-02）。
  - 私聊草稿不再丢失前一帧仍在发送时到达的文字（AL-03）。
  - 无法删除的群聊占位消息在回答为空或因额度停止被丢弃时，会显示一条本地化提示，而不是一直停在“思考中”（AL-04）。
  - 回复只送达一部分时，失败的回合会保留所有已送达消息的 id（包括被编辑的占位消息），表情回应仍然有效（AL-05）。
  - 后台任务完成后先保存结果再发送。如果服务在两者之间停止，重启后会发出结果，但不会重新执行任务，已完成的工作也不会再提供**重新运行**按钮。这条消息可能收到两次（AL-06）。
  - 按下**重新运行**时，先保存尝试标记再启动任何东西；启动时，能证明什么都没启动的按压会被释放，按钮可以再次使用（AL-07）。
- **学习安全**（AL-08 至 AL-27）：
  - 私聊中的重试和反馈只属于它自己的话题，不会跨过 `/new` 截断（AL-08）。
  - 会话关闭学习后，不会起草技能，不会把工作记录当作相似任务的依据，表情回应和纠正也不再改动经验或技能（AL-09）。
  - 文字纠正会取代意思相同的表情回应，不会重复计数（AL-10）；迟到的表情回应只计入回答实际读取的那个技能版本（AL-11）。
  - 成员的学习处理只看到这位成员自己写的内容，看不到工具参数或结果（AL-12）。每一份学到的技能正文（草稿、修订、复盘和自主学习的提议）都会整段检查是否照抄了工具结果（AL-13）。
  - 按语义查找之后会再次核对自主学习的作者（AL-14）；复盘在多次处理之间不再漏掉第七个及以后的分组（AL-15）；每一次学习用的模型调用之前都会检查当日学习额度，JSON 修复重试也算在内（AL-16）。
  - 批准或撤销一条之后已被改动的经验时，会给出明确说明并失败，而不是覆盖更新的修改；在此之后的反馈会保留，较早的台账条目仍可撤销（AL-17）。经验数量达到上限时，绝不会让运维人员写的经验退役（AL-18）。`LESSONS.md` 镜像只在写入成功后才记录哈希（AL-19）。
  - 工具经验带有工具的 schema 版本，版本变化后会被拒绝（AL-20）；重复检查会查看所有待处理的提议，而不只是前 200 条（AL-21）；过期的待处理条目会逐页处理完，不会留下技能草稿（AL-22）。
  - `create` 技能草稿要求 id 未被占用；`update` 草稿在起草之后技能被改动或删除时，会以本地化的说明被拒绝（AL-23）。本版本之前生成、仍在等待的更新草稿同样会被拒绝，需要重新起草。技能改动的撤销绑定它改动的那个版本（AL-24）。
  - 同时起草的两份技能草稿遵守每天两份的上限和相似度检查（AL-25）；只有命令无条件执行了脚本时，才算运行过它（AL-26）；每周总结按条目被应用或撤销的时间统计（AL-27）。

### 配置变更

- `compose.yaml` 无变更。数据库结构仍为 `v14`，`@tgseek/sdk` 仍为 `2.5.0`，`plugins/` 版本仍为 `f63f1e9`。没有新的运行时设置。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.14
+TGSEEK_VERSION=v0.6.15
```

## [v0.6.14] - 2026-12-19

### 新增

- **按需刷新模型目录**（DU-34）。**模型 → 刷新目录**通过受保护的网页抓取（公网地址检查、上限 16 MiB、`webAndPlugins` 出口策略）从 `models.dev` 下载最新的价格和能力，叠加在内置目录之上，重启后仍然有效。**还原内置**回到内置目录。你为某个模型保存的设置仍然优先。
- **向量批量**（DU-37）。OpenAI 兼容和 Gemini 的向量模型每个请求最多接收 16 段文字、24,000 个字符，按记账的会话和个人分组。拒绝批量的服务商会改为逐段发送，tgseek 会记住这一点直到下次重启。预算按请求检查，一个请求最多能让每日预算超出一批。
- **所有者工作区快照**（DU-50）。只给所有者的 `sandbox_snapshot` 工具可以在 `<DATA_DIR>/sandbox/snapshots/` 下列出、创建、恢复和删除所有者工作区最多 10 份命名副本。快照计入工具箱上限，任何 Shell 命令都无法读取或修改它们。
- **语音、图片与按语义搜索的指南页**（`docs/guide/multimodal.md`，两种语言）：`stt`、`tts`、`image` 和 `embedding` 槽位，语音回复，`media_generate_image` 和 `media_generate_speech`，按百万字符计价的语音，以及向量批量。缺少的六个运维指南页现已全部写好。

### 变更

- `@tgseek/sdk` 和 `create-tgseek-plugin` 升级至 `2.5.0`，六个模板同步更新。SDK 导出 `PluginHttpError`（属于 `PluginToolError`）、`BUTTONS_PER_ROW`（8）和 `STORAGE_KEY_CHARS`（200）；导入它们的插件需要核心 `0.6.14`。`plugins/` 更新至 `f63f1e9`（只有测试，没有插件改版本）。
- **插件分两个阶段停止。** 插件或通道实例停止时，HTTP、模型调用、发送消息、读取会话和新的注册立即被拒绝，进行中的 HTTP 请求被中止并抛出 `PluginHttpError`。随后 `onDispose()` 回调和通道适配器的 `stop()` 同时运行，插件范围的存储、实例的存储和日志仍可用于最后一次刷新。它们全部结束后，所有句柄永久关闭。`@tgseek/sdk/testing` 的行为相同。
- **保存的设置就是你填写的内容。** 插件和通道实例的设置会按 schema 校验，但保存和返回时不带 schema 的默认值，所以以后版本中改变的默认值也会作用到现有安装。
- **概览的 24 小时视图**显示窗口内的每个小时，包括不完整的小时和空的小时。

### 修复

- **保留下来的插件句柄在停止后不能再起作用。** 存储、HTTP、注册和通道服务都绑定在创建它们的那次挂载上，跨过停用、重新加载、挂载失败和通道重启都一样（DU-80）。
- **插件引擎**（DU-80）：启动插件不再和控制台的修改相互竞争，启动期间修改设置不会再关掉等待启动的插件，已停止插件的事件队列会被撤下，迟到的通道适配器会被丢弃。升级无法保存、又无法确认已恢复上一个版本时，新的插件文件会保留，控制台报告 `409 PLUGIN_ROLLBACK_FAILED`，而不是回滚成功。
- **控制台后端**（DU-80，WA-01 至 WA-20）：刷新模型列表不会再重新建出已删除的供应商或覆盖同时进行的修改；删除供应商时列出所有使用它的槽位和备用模型；文字上限按 UTF-8 字节计算，完整的中日韩文字摘要和人设层可以保存；带特殊字符的所有者 ID 可以删除；去掉目标的心跳会清除待执行的唤醒；会话、任务检查和目标列表能正确翻过旧条目；按天统计的键能处理夏令时；知识库同步和任务检查不会过早超时；慢速的日志读取者不会堆积内存；被拒绝的设置写入不会改变隐私集合；群管理记录的查询会拒绝无效的条数和游标。
- **Claude 自适应思考**：带推理强度的请求不再发送温度参数，Anthropic 不接受两者同时出现。
- **控制台**：停用或删除供应商时，也会列出把它用作备用模型的槽位，目标备注按 UTF-8 字节计算，任务检查可以翻阅长列表，设置向导会保留你填写的用户名。

### 配置变更

- `compose.yaml` 无变更，数据库结构仍为 `v14`。没有新的运行时设置；刷新得到的目录保存在数据库里（`model_catalog_overlay`），可以用**还原内置**删除。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.13
+TGSEEK_VERSION=v0.6.14
```

## [v0.6.13] - 2026-12-19

### 新增

- `sandbox_read_file` 支持用 `since_last` 续读增长中的文件，用 `cursor_reset` 重读。游标按调用者和会话隔离，文件末尾尚未写完的敏感值会暂缓返回。
- 模型页显示七天提示缓存占比和冷却原因。缓存占比过低或群规则反复执行失败时会显示健康提示。关闭状态保存在服务端，控制台可恢复。
- 群规则页显示机器人的管理能力、群内身份和近期失败。会话设置可调整与 `/think` 共用的思考强度。

### 变更

- `@tgseek/sdk` 和 `create-tgseek-plugin` 升级至 `2.4.0`，六个模板同步更新。`plugins/` 更新至 `f624e4d`。使用新版 Discord、OneBot、Slack 或 Telegram 驱动前，请先升级核心至 `0.6.13`。
- 搜索模式为 `auto` 时，诊断信息会解释为何改用供应商的原生搜索。

### 修复

- 原生通道工具通过 `ChannelToolResult` 报告发送结果。定时任务不再重复发送已投递的文字，目标投递结果不明时停止后续工具调用。
- 链接限制检查 `InboundMessage.links` 中的隐藏地址。OneBot 将匿名普通成员报告为 `anonymous_member`，群规则只能删除违规消息。
- 工具箱自动发现解包后 Debian 软件包的私有库目录，后续命令可直接加载这些共享库。

### 配置变更

- `compose.yaml` 无变更，数据库结构仍为 `v14`。控制台新增运行时设置 `nativeSearchProviders`，按供应商选择 `auto`、`on` 或 `off`。默认值 `{}` 保留自动策略。
- `.env.example` 更新镜像标签。固定版本的部署请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.12
+TGSEEK_VERSION=v0.6.13
```

## [v0.6.12] - 2026-12-19

### 变更

- **管理后台层次更简洁。** 七个分区统一使用 Radix UI Colors v3.0.0 的 12 级明暗色阶，字号限于 12、14 和 20 像素。控件高度固定，内外圆角同心，原来的阴影描边改为 `0.5px` 实线边框。开启减少动态效果后，面板直接展开，长按确认和撤销的倒计时仍然可见。
- **中英文文案更简短。** 相邻信息用间距或本地化标点分隔，去掉中点。自动化测试覆盖整个后台的设计规则，并检查两种语言各 3,536 个翻译键是否缺失或闲置。
- **任务历史先显示判定。** 运行记录有结论和依据时，无需展开工具记录就能看到。
- **客户端状态更容易测试。** 17 个 TypeScript 模块独立处理状态转换，不依赖 Svelte rune。新增 6 个测试文件，覆盖操作流程和共用工具函数。

### 修复

- **取消跳转后保留未保存的修改。** 浏览器前进、后退和后台内的页面切换都会检查未保存的编辑。重新打开视图时，页面按当前选择初始化。
- **迟到的响应不会覆盖新数据。** 轮询和刷新会忽略过期结果，修改数据后也会让尚未完成的读取失效，下一次 GET 能读到更新。
- **重新登录后不再沿用上次会话的状态。** 退出登录或收到 401 时会清理待确认的弹窗、缓存的响应和撤销操作。旧会话的响应无法更新新会话。
- **只能撤销尚未提交的删除。** 集中处理待删除项时，每项开始提交就会移除对应的撤销操作，避免重复提交。
- **服务重启后日志能继续衔接。** 序号从头开始时，日志终端会重新对齐近期记录和实时日志。

### 配置变更

- `compose.yaml` 无变更。数据库结构保持 `v14`，两个 npm 包保持 `2.3.1`，`plugins/` 子模块仍指向 `c8ae2bc`。
- `.env.example` 固定了新的镜像版本。如果你的部署固定了镜像标签，请先更新 `.env` 中的 `TGSEEK_VERSION`，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.11
+TGSEEK_VERSION=v0.6.12
```

## [v0.6.11] - 2026-12-19

### 新增

- **官方插件有了简体中文。** 14 个官方插件都有了中文名称和描述，控制台设为中文时，控制台和插件市场会显示它们。每个官方插件都发布了新版本，并且都需要 tgseek `0.6.9` 或更新；照常在**插件**里升级即可。
- **打开任务时说明发生了什么。** 打开一个定时任务（`job_manage` 工具或控制台的开关）时，现在会说明它是立即运行了、因错过一次性运行而关闭了、已经排好了，还是没有变化。

### 变更

- **编辑定时任务一步保存。** 控制台的编辑抽屉只发一次请求；写入之前先检查所有字段，某个字段被拒绝时整个任务保持原样。
- **“立即运行”会等正在运行的任务。** 对正在运行的任务再次启动会被拒绝（控制台返回 `409 RUN_BUSY`，工具返回错误），而不是再开一次运行。
- **群里的失败通知不再引用服务商的原文。** 通知按运行结束的原因措辞，绝不使用模型服务商自己的错误文本。
- **对前任所有者的任务给出更清楚的拒绝。** 创建者已不再是所有者、但任务仍发往别处时，现在会说明怎样让它重新可编辑：把发送目标改回它运行的地方。
- **带话题的私聊里，`/new` 只在当前话题重新开始。** 其他话题保留各自的上下文，每个话题只回放在该话题里做过的工具工作。这个版本之前发出的 `/new` 仍覆盖整个私聊。
- **`/retry` 保留技能。** 用 `/skill` 提出的请求，在该技能仍在这里启用时会带着同一个技能重做；否则不带它运行，并告诉你。
- **清理旧的技能草稿。** 已批准或已拒绝的草稿在 90 天后由每日例行清理删除；仍在等待决定的草稿保留。
- **`@tgseek/sdk` 和 `create-tgseek-plugin` `2.3.1`。** 插件 API 没有变化；包含下面的脚手架修复。

### 修复

- **定时任务和目标保留运行期间做出的决定。** 一次性任务在运行中被改了时间或计划，会保留新的计划；失败的运行不再暂停替换了它的计划；正在运行的一次性任务不能再被移到别的会话；被重启打断、已暂停的任务在移动后仍保持关闭，除非给它新的时间。目标在发送报告期间被取消、暂停、改期或删除时，保留这个决定。
- **任务限额在并发修改下依然成立。** 总上限、每个会话的上限和“每个群只有一个宵禁或主动话题任务”会在每次创建、修改、恢复、移动和控制台开关写入之前检查；一次修改和随之而来的开关是同一次写入。
- **修复和撤销任务要么全做，要么不做。** 任务在评审之后又被改过时，建议的修复会被拒绝；修复（或撤销）和撤销所需的记录一起写入。
- **网页推送不再混淆不同的订阅源。** 条目按所属订阅源的链接记住，两个使用相同条目 ID 的订阅源不再互相遮住对方的帖子；升级前已经看过的条目不会再发一次。
- **知识库同步保护好文档。** 返回了格式错误条目的同步不再删除它没看到的文档；手动删掉的同步文件，在下次同步时即使来源没有变化也会恢复；删除失败的文档会留在列表里并重试（删除来源时会失败，而不是把它忘掉）。
- **提醒会等待自己的通道。** 通道已注册但还没连接时到期的提醒（例如等待反向 WebSocket 的 OneBot 实例）现在会等待而不是失败，这样的提醒也不再挡住其他通道的提醒。重启后的恢复通知同样会等待。
- **关于当前发言者的记忆不再被当作未使用归档。** 它们每轮都会展示而无需检索，以前因此看起来像没被用过；现在展示时会保持为在用，但不会因此排得更靠前。
- **沙盒输出和文件分页在切口处遮住嵌套的密钥。** 一个受保护的值包含另一个、而切口或页边界正好穿过它时，检查现在在遮盖之前的原文上进行，不会漏出半个值；所有者私聊仍能看到服务器自己的信息。成员的命令让工作区超出配额时，现在也一定会记入沙盒历史。
- **较长的纯文本消息在分段处不再把表情符号切成两半。**
- **上一条消息只写了“resend”时，`/retry`** 现在会重做这条消息，而不是请你重新发送。
- **通道自带的工具跟随会话所在的实例。** 同一个通道插件有两个实例时，模型现在看到的是会话所在实例的工具描述和参数。
- **插件启动期间的事件。** 插件还在启动时收到的事件，会在处理时限内等待它完成准备；发给已失败或已停止插件的事件，在它的运行视图里计为丢弃；从已停止插件留下的句柄不能再读取历史或记忆。
- **`create-tgseek-plugin` 能处理任何显示名称。** 名称里的引号、反斜杠、`$&` 和 `*/` 在全部六个模板里都会生成有效的项目；控制字符会被拒绝。
- **官方通道插件**（插件仓库）：OneBot 只有在连接建立后才报告自己在运行（`channel-onebot` `2.0.3`）；在飞书上回复机器人自己的消息会唤醒它（`channel-feishu` `2.1.3`）；Discord 和 Slack 会发出流式预览的最后一帧（`channel-discord` `2.1.5`、`channel-slack` `2.1.3`）；Telegram 草稿因格式出错时，会立即改用纯文本重试（`channel-telegram` `2.7.1`）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example` 固定了新的镜像版本。如果你的部署固定了镜像标签，请先把 `.env` 里的 `TGSEEK_VERSION` 改掉，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.10
+TGSEEK_VERSION=v0.6.11
```

## [v0.6.10] - 2026-12-17

### 新增

- **定时任务可以在一处运行、发到另一处。** 智能体任务现在把运行的地方（它的工具、文件、记忆和权限）和结果发往的地方分开。所有者可以让任务在自己的私聊里运行，使用沙盒和其中的文件，再把结果发到同一个平台账号下的频道：`job_manage` 的 `runIn` / `target`，或**自动化 → 定时任务 → 编辑**。只改发往的地方不再影响任务的工具；改运行的地方也绝不会自动加工具，并会报告去掉了什么。每次运行都会重新检查两处（机器人已经离开的目标、不能再发帖的频道、已不再是所有者的人）。
- **任务必须使用的工具。** 任务可以列出每次运行都必须成功调用的工具（最多 8 个，必要时带一个参数，例如文件路径）。缺少这些工具时，运行会在调用任何模型之前停下，说明原因和该怎么改；跳过了某个必需工具、或调用它失败的运行算作失败，不管模型怎么说。纯文本任务不需要任何新设置。
- **在任务出错之前检查它。** `job_manage check` 和控制台中的**检查**会读取任务并说明问题（创建者失去了权限、目标已经没了、需要的工具不能用、提到的文件读不到、上次运行失败或结果不确定）。从指令推测出的建议会标为推测。有安全修复时，控制台会先展示改动再应用，**撤销**可以把任务还原。
- **运行失败时私下提醒。** 任务的创建者会在自己的私聊里收到提醒：连续失败的第一次，以及每次结果不确定（可能已发出也可能没有）的运行，附带原因和这次运行已经做过的事。所有者可以把提醒改发到别处或关闭；提醒绝不会发到频道，也不会重复发送。
- **一轮为什么有这些工具。** 每次回复、任务运行、目标唤醒和后台任务都会留下一条简短记录：提供了哪些工具、哪些被延后以及原因、调用了哪些以及结果、使用的模型，以及备用模型是否去掉了工具。控制台在**会话记录**和任务的运行历史中显示它；记录只含名称和计数，保留 14 天。
- **分页读取长文件。** `sandbox_read_file` 接受 `offset`、`length` 或 `tail`，并告诉下一页从哪里开始，所以比一次回复更长的文件（采集日志、长笔记）可以完整读完，而不是被截断。每页在整行之后结束；会把受保护的值切成两半的边界会移开，让这个值整体读出并被遮住，文件内容不会被跳过。

### 变更

- **任务的运行会如实说明它怎样结束。** 历史记录现在区分：已发出、由自己的工具完成（例如用 `channel_publish` 发布后无需再说什么）、没有可发的内容、缺少需要的工具、必需步骤没做或失败、模型说做不到、模型不支持工具、模型或服务商出错、超时、目标无法到达、发送失败，以及发送可能已经到达。只说自己失败了的回复不再算作成功，同一次运行也绝不会发两次：结果不确定之后，**立即运行**会先询问。
- **需要工具的工作不再悄悄交给不支持工具的模型。** 请求带工具时，先尝试支持工具的备用模型；声明了必需工具的任务如果最后仍落到不支持工具的模型上，会停下，而不是不带工具地作答。
- **机器人不再声称缺少它其实有的工具。** 回复说缺少某个工具或能力、而此人在这里确实有这一类工具时，这条回复会带着正确的工具被退回模型一次。它绝不会加入此人不能用的工具，从不打开沙盒，普通的轮次没有额外开销。会话最近用过的工具，在它的历史仍提到它们时会继续挂着。
- **只有任务的创建者或所有者能改变任务做什么。** 在那个会话里可以管理任务的其他人仍可暂停、恢复或删除它，但不能再改它的指令、时间、工具或参数（任何类型的任务），也不能手动启动智能体任务：任务以创建者的权限运行。任务只能在创建者本人的私聊里运行；别人列出任务时，不再看到它发往哪里、上次的错误或它必须读取的文件。
- **存储升级到结构 `v14`**（只增不改，首次启动时）：智能体任务发往哪里、失败通知发往哪里、它必需的工具、每次运行为什么结束以及做了什么，以及每一轮和每次运行的工具记录。已有任务照旧在原处运行、发到原处；不会被移动、扩大工具或替它声明依赖。

### 修复

- **移到频道的定时任务保留它需要的工具。** 以前改任务的目标会按新地方重建工具列表，于是从私聊移到频道的任务丢掉了沙盒和文件工具，然后把“文件读不到”当作结果发出去。
- **沙盒里的长文件不再在 6 000 字符处被截断。** 现在每页最多返回 16 KiB，并说明剩余部分从哪里开始。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example` 固定了新的镜像版本。如果你的部署固定了镜像标签，请先把 `.env` 里的 `TGSEEK_VERSION` 改掉，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.9
+TGSEEK_VERSION=v0.6.10
```

## [v0.6.9] - 2026-12-16

### 新增

- **不需要模型的群规则**（**智能体与权限 → 权限与入群验证**，按群设置，默认全部关闭）：防刷屏（几秒内发太多条就禁言一段时间，可选删除刷屏的消息）、对非管理员的内容限制（链接、转发、贴纸、图片视频和文件、给其他机器人的命令）、敏感词、可以自动删除的欢迎语、机器人自己的通知过一段时间删除、用 `@admin` 呼叫管理员，以及防突袭：短时间里很多人入群时，这段时间入群的人都先被禁言。在 Telegram 上（`channel-telegram` `2.7.0`）还可以：删除服务消息；删除以频道身份发的消息（不是本群关联频道的），或封禁那个频道；在本群取消置顶关联频道的帖子。每条规则都由代码根据消息判断：没有模型为规则读消息，也没有模型能改规则，只有控制台能改。所有者、管理员、匿名管理员和机器人永远不会被处置；机器人判断不了某人是不是管理员时什么都不做。规则做过的每件事都列在规则下方的**规则记录**里（保留 30 天），版主也可以问机器人（`mod_rule_log`）。
- **通道驱动可以报告服务消息和频道帖子**（`@tgseek/sdk` `2.3.0`）：`{ type: "service" }` 事件、`InboundMessage.automaticForward`、`InboundSender.linkedChannel` 和 `moderation.banSenderChat`，供群规则使用。
- **频道帖子不再一直置顶在讨论群里**（`channel-telegram` `2.6.0`）：实例字段 `unpinChannelPosts` 会把关联频道同步进讨论群、被 Telegram 自动置顶的帖子取消置顶。由插件自己完成，不调用模型，也不需要定时任务。
- **回复的时间花在哪。** 逐轮回放（**记忆与会话 → 会话记录**）显示每一轮的用时和每个工具的用时。超时的回复会写一条日志（`chat turn ran out of time`），列出时限、每次模型调用的用时（没有等到回答的那次会标出）和每个工具的用时。

- **机器人可以看 Telegram 贴纸包了**（`channel-telegram` `2.5.0`）：`tg_sticker` 新增 `view` 动作，把贴纸包里的图片分批交给模型看；动态贴纸显示为静态图。需要能看图的对话模型。
- **插件名称和描述使用后台的语言**（`@tgseek/sdk` `2.3.0`）：`definePlugin` 和清单可以在英文名称和描述之外按语言各带一份（`names`、`descriptions`）；**扩展**、插件市场、安装抽屉和**通道**显示后台当前语言的那一份。声明了这两个字段的插件需要 tgseek `0.6.9` 或更新版本（构建时会写入 `minCoreVersion`）；退回更早的核心后，这样的插件会显示为损坏，直到换装不带这两个字段的版本。官方插件的中文文本会在之后的插件版本里补上。
- **插件工具可以给模型看图片**（`@tgseek/sdk` `2.3.0`）：在工具结果之外用 `ctx.images.attach(bytes)` 附上图片。每次调用最多 4 张，每张最大 4 MiB，按内容只接受 JPEG、PNG、WebP 和 GIF；不保存。

- **OpenAI 兼容供应商的模型自带搜索。** 通过 Chat Completions 接入的模型现在也能用自己的搜索：DeepSeek（`deepseek_web_search`）、OpenAI 的搜索模型（`web_search_options`）、OpenRouter（web 插件）、智谱 GLM（它的 `web_search` 工具），以及总是自己搜索的模型（Perplexity Sonar 等）。**系统与安全 → 联网搜索 → 检测** 会依次用这些写法各做一次真实搜索，并记住能返回来源的那一种。通义千问的兼容模式不在其中：它不返回来源。

### 变更

- **后台切换视图的方式统一了。** 页面里的筛选和视图（任务、目标、学习、经验、同步来源、插件市场分类、记忆视图）都改成带数量的胶囊标签，选一个值的地方仍是分段控件。任务和目标表格切换筛选时列不再移动，“已安装”和“通道”的空状态也和其他页面一样使用次级按钮。
- **模型有了类型，语音有了自己的价格。** 每个模型都是对话、向量、语音转文字、文字转语音或图像生成模型之一，按名称判断，也可以在**模型 → 编辑**里设置。槽位只列出对应类型的模型并拒绝其他类型，在控制台里和所有者让机器人换模型时都一样；已经放着其他类型模型的槽位会标出来。名称看不出类型的模型仍然可以使用。语音合成模型可以按每百万字符定价，此时费用按朗读的字数计算，不再用 Token 价格估算。供应商和模型表单会发现地址末尾粘进来的接口路径（`/audio/speech`、`/chat/completions` 等）并提示去掉。
- **学习设置放到查看学习的地方。** 机器人可以学什么、每日学习额度、工作记录和知识库自动检索，从**系统与安全 → 通用**移到了**智能体与权限 → 学习 → 设置**；**修改学习方式**会直接打开那里。**模型**页的用量表放到备用链路卡片下方并占满整行，模型名不再被截断。插件和任务的用词更直白：插件显示为“已启动”“未启动”“停止中”，任务历史显示下次运行要比对的“上次结果”，不再叫“状态基线”。
- **凭据的使用方保持整洁。** **系统与安全 → 凭据保险箱**把已经不存在的使用方（已卸载的插件、已删除的通道、已移除的工具、MCP 服务或模板）标为**已不存在**，**清理**在确认后一次移除这些授权；不会自动移除任何东西，凭据的值和其他使用方保持不变。只读取特定凭据类型的插件或通道，在凭据是别的类型时标为**类型不符**，编辑凭据时表单也会提示。谁能读取凭据的规则不变。
- **能据以行动的用量。** 概览按模型和用途列出模型调用失败的原因（超时、限流、被拒绝、超出上下文、请求有误、密钥或额度、服务商出错、网络、预算等）和最近一次；只保存原因类别，从不保存服务商的原文。用量图的每一天和“今天”按服务的本地时间划分，与每日预算一致。核心的每次模型调用都会记下用途；“其他”改显示为“未记录用途（旧数据）”。概览和**学习**页的每周经验数字现在出自同一来源；全局和个人资料的花费按它们的名称显示，不再当作会话。
- **经验会自己整理。** 每晚，机器人会收起它学到但已不再有用的经验：30 天里没有一轮用到的、被纠正至少两次且多于被肯定次数的、所针对的工具已不存在或参数已变的，以及通用经验超过 60 条时用得最少的那些。和一条在用经验意思几乎相同的新经验，会加强或改写那一条，而不是再加一条；与置顶规则或人设意思相反的，或教机器人读自己的源码来回答关于自身问题的，不会保存。你自己写的经验从不被动。收起的每一条都列在**学习**里，带**撤销**，并计入每周小结，不单独发消息。
- **全局规则满了会自己腾位置。** 所有者要求加第 11 条全局规则时，机器人不再拒绝，而是把它并入最相近的一条（或把最相近的两条合并来腾出位置），告诉所有者合并后的文字，并在**学习**里列出这次合并，带**撤销**。人设里已经写了的规则不会重复保存，后台会标出与人设重复的全局规则。
- **定时任务花了多少，以及它自己的运行历史。** 每个任务的每次运行都留一行历史（时间、结果、错误、这次模型调用的 Token 和费用），不再只有模板任务才有；**自动化**显示每个任务最近 7 天的 Token 和费用，没有定价的模型显示为“未定价”而不是免费。智能体任务的名称和指令可以在后台编辑，任何任务都可以删除；任务仍按创建者的权限运行。定时运行只在失败、或结果和上一次不同时才写工作记录，每小时一次的检查不会再让**工作记录**塞满重复内容。
- **已结束的任务和目标移出列表。** 运行过的一次性任务显示为**已结束**而不是已暂停，已完成或已取消的目标也一样；两者都从**自动化**的默认列表移到**已结束**，7 天后移到**已归档**。不会删除，也不会再运行。
- **题库放到所有者够得着的地方。** 所有者在群里也能问入群验证题库（`sys_verify_questions`：只返回数量和时间，从不返回题目或答案）；后台**权限与入群验证**按语言显示题库，带**生成**和**轮换**。在群里，所有者那一轮会被告知哪些工具只在私聊里可用，机器人会说“到私聊里办”，不再去读源码或开后台任务绕过去。
- **聊天里的表格更好读。** 放不进网格的宽表格，如果有三列以上且单元格较长，现在每行显示为一张卡片，每个值单独一行并带上列名，不再是一长行用竖线隔开的值。模型没写分隔行（`| --- | --- |`）的表格也会被识别成表格，不再原样发成带竖线的文字。
- **语音和知识库的开销计入每日预算。** 语音输出会把朗读的文字（按估算的 Token）计入所在对话和收听者的预算；此前只检查预算，不累计用量。成员用 `kb_import` 导入的 PDF，以及为成员刚写入或导入的内容建立索引，除了计入对话，也计入这位成员。某个对话的预算用完后，不再拖住其他对话文档的索引。
- **手机上比屏幕宽的标签行**会在还有标签的一侧渐隐，并让选中的标签保持可见。
- **存储升级到结构 `v13`**（只增不改，首次启动时）：新增几列，分别记录模型调用所属的定时任务、调用失败的原因、模型的类型和语音价格、经验学到时针对的工具，以及群规则；另有两张表，保存规则的处置记录和机器人稍后要删除的消息。和往常一样，升级前请先备份数据目录。

### 修复

- **一个会话不能再占满整个知识库。** 一个会话的知识库最多占段落上限的五分之一（默认 10 000），全局知识库只受总上限约束；**记忆与会话 → 知识库**会显示一个会话用了自己份额的多少。放不下的新版本不再清空旧版本：已建立索引的版本仍可搜索，文档上会写明新版本为什么没有建立索引。全局知识库的向量现在在内存里只存一份，不再为每个搜索它的会话各存一份。
- **陌生人不能再把你锁在后台外面。** 以前登录失败会锁定来源地址，在反向代理后面任何人都能把管理员锁在外面。现在你登录过的浏览器单独计数；其他浏览器按地址计数，许多地址一起乱试时会被一起暂停，但从不影响你登录过的浏览器。修改密码或停用两步验证时输错密码，只记在当前会话上。**系统与安全 → 账户 → 后台地址**可以列出后台接受的域名，其他名字一律拒绝，防止恶意网页借 DNS 重绑定访问后台。用 IP 地址或 `localhost` 打开总是可以。记忆页不再把规则算作等待夜间复核。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example` 固定了新的镜像版本。如果你的部署固定了镜像标签，请先把 `.env` 里的 `TGSEEK_VERSION` 改掉，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.8
+TGSEEK_VERSION=v0.6.9
```

## [v0.6.8] - 2026-12-16

### 新增

- **语音输出可以选音色。** 文字转语音（`tts`）槽位新增**音色**一栏（运行时设置 `ttsVoice`）。留空仍用 `alloy`；自带音色的服务要填它自己的名字，例如 Edge 语音服务填 `zh-CN-XiaoxiaoNeural`。
- **检测对话模型的自带搜索。** 搜索方式为**自动**、没有配置搜索服务、对话模型又在网关后面时，**系统与安全 → 联网搜索**会给出**检测**：让对话模型真正搜索一次。返回了来源，就把该模型记为自带搜索，此后**自动**会使用它；供应商拒绝搜索工具时只报告结果，不做记录。

### 变更

- **超时的回复转到后台继续。** 一次回复到达时限时，如果提问的人可以启动后台任务（所有者，或有 `task` / `code` 权限的人），这个请求会转成后台任务继续，并在聊天里说明，不再只回超时提示。其他人仍然收到超时提示。
- **语音输出兼容只支持 MP3 或只认自家音色的服务。** 服务拒绝的音色或格式，会改用你设置的音色和 MP3 重试，语音消息按实际返回的格式发送。
- **在供应商的模型列表里测试模型，按模型的用途测试。** 语音、转写、向量和图像模型用各自类型的请求测试，不再发对话请求。
- **供应商地址可以直接粘贴完整接口地址。** 以接口结尾的地址（`…/v1/audio/speech`、`…/v1/chat/completions` 等）会按它的基础地址使用，也不再发出重复的版本段（`/v1/v1/…`）。
- **后台排版。** 逐轮回放和工作记录按会话列出，内容可读（回放卡片不再塌成空行，长记录可折叠）；所有滚动区域和折叠控件都用后台自己的样式，不再出现浏览器默认样式；各页的操作按钮、表单分节、标签和空状态统一对齐；按住删除的按钮宽度不再跳动。

### 修复

- **逐轮回放是空的。** 回放里只有空行，看不到已记录的各轮。
- **通过兼容 Edge 的语音服务输出语音失败**（粘贴接口地址后请求地址错误，以及该服务不认识的固定音色 `alloy` 和 Opus 格式）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example` 固定了新的镜像版本。如果你的部署固定了镜像标签，请先把 `.env` 里的 `TGSEEK_VERSION` 改掉，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.7
+TGSEEK_VERSION=v0.6.8
```

## [v0.6.7] - 2026-12-15

### 新增

- **语音回复。**每个会话可以设置（**会话设置 → 语音回复**，或在你管理的群里让机器人设置）让机器人把回答再用语音消息发一遍：从不（默认）、对方用语音提问时，或总是。它使用 `tts` 槽位的语音合成模型，需要平台能发送语音消息。文字回答总是照常发出，机器人记住的也是文字；回答太长不适合朗读，或语音合成模型出错时，只发文字。
- **新消息可以并入正在写的回答。**每个会话可以设置（**会话设置 → 回答进行中收到新消息**，或在你管理的群里让机器人设置）：机器人还在处理你上一条消息时，你再发来的消息要么像以前一样排队等自己的一轮，要么在下一步时作为你自己的补充交给正在进行的回答（“顺便查一下去年的”）。只有发送者自己的回答会接收它，绝不会进到给别人的回答里；带图片、文件或语音的消息仍然排队；来得太晚的消息按顺序排在后面回答。
- **`/skill` 按名字指定技能。**`/skill` 列出这个会话里启用的技能；`/skill <id> <请求>` 让机器人先读这个技能，再按它处理请求。没有在这个会话启用的技能不会被使用。
- **`/model` 选择你私聊使用的模型。**所有者在自己的私聊里发送 `/model`，会看到这个私聊当前使用的模型和一份带序号的列表，列表来自“模型”页面里的设置（`chat` 模型、它的备用模型、`agent` 和 `fast` 模型）；`/model <序号>` 或 `/model <提供方>/<模型>` 选择其中一个，`/model default` 恢复默认。列表之外的模型不能选，不会调用模型，预算照常生效。
- **`/think` 设置你私聊的思考强度。**所有者在自己的私聊里发送 `/think`，会看到这个私聊向模型请求的思考强度（自己的选择，否则是 `chat` 槽位的设置，都没有则不指定，由模型自己决定）；`/think off`、`/think low`、`/think medium` 或 `/think high` 设置它，`/think default` 恢复为槽位的设置。它只作用于这个私聊的回答，无论由哪个模型回答（包括备用模型），并且只发给支持思考强度的模型；摘要、学习、简报、目标和后台任务仍使用各自槽位的设置。它保存在会话的设置里，与会话使用的模型放在一起，所以数据库结构不变。这里不调用模型；更高的强度可能消耗更多 Token，这些 Token 计入同样的预算。
- **`/retry` 把你上一个请求重新做一遍。**机器人把它在这个会话里上一次为你处理的请求再执行一次，给出新的回答，按你现在的权限执行。之前的回答留在聊天里。
- **`/new` 从头开始。**私聊里，机器人不再把之前的对话带入回答；群里，它为你做过的事从头开始，群里的对话对所有人保持不变。不删除任何内容：消息仍可搜索，记忆和学到的经验保留（删除用 `/forget me`）。
- **自助请求不需要唤醒词。** 在允许成员禁言自己、把自己移出群、删除自己的消息或设置提醒的群里，以请求开头的消息（*“禁言我 5 分钟”*、*“踢我”*、*“删掉我刚才的消息”*、*“十分钟后提醒我喝水”*，以及对应的英文说法）不用 @ 也不用唤醒词就会得到处理。这些说法是一份固定的清单，对照时不调用模型：禁言、退群、删除这三类请求必须是整条消息，转发的消息、对别人说的消息和否定句（*“不要禁言我”*）不算。选了**只在被叫到时**也有效。上限以及谁可以被处置都没有变化。

- **`/stop` 和 `/usage`。** `/stop` 停止机器人正在给你写的回答，已写出的部分保留；它只能停止给你自己的回答，停不了给别人的。`/usage` 供所有者在自己的私聊里使用，显示最近 24 小时的模型调用次数、Token 和费用，以及调用最多的五个模型。
- **入群验证题目保存在题库里。** 生成的题目会累积（最多 200 道）并随机复用，不再用一次就丢；一道题用满 25 次后退役。在所有者的私聊里，`sys_verify_questions` 可以查看题库、生成若干道新题或轮换掉若干道旧题。
- **所有者可以把工作区文件发到频道**，所有者的文件上限提高到 50 MiB（成员不变）。`sandbox_send_file` 新增参数 `channel`，指向机器人可以发帖的频道。
- **控制台里的沙箱文件视图**（**系统与安全 → 常规 → 助手沙箱**）：浏览所有者工作区或沙箱下的全部内容，预览文本和图片，下载文件。只读。
- **Telegram 贴纸**（`channel-telegram` `2.4.0`）：机器人可以列出一个贴纸包，并按序号或表情发送其中的贴纸（`tg_sticker`）；收到的贴纸会带上它所属的贴纸包名。
- **提及之后紧跟的命令就是命令。**在通道插件上报了这一点的平台上，`@Bot /stop`（提及机器人之后紧跟的任何斜杠命令）会按命令回答，只能靠提及触达机器人的群需要这一点。对插件作者：通道契约的入站消息有一个可选的 `textAfterMention`（`@tgseek/sdk` 2.2.1），由驱动只根据平台标记的、位于消息最开头的对机器人账号的提及来设置；核心只从中取斜杠命令。官方插件从 `channel-telegram` `2.4.2`、`channel-discord` `2.1.4`、`channel-slack` `2.1.2`、`channel-feishu` `2.1.2` 和 `channel-onebot` `2.0.2` 起上报它：请在**扩展**中更新。插件版本较旧时，该平台上没有任何变化。企业微信不需要更新：它的插件本来就会去掉群消息开头的提及。较旧的核心会忽略这个字段。

- **命令的记录会列出它改动的文件。**每条 `sandbox_exec` 命令的记录（控制台的沙箱活动和 `sandbox_history`）现在列出该命令在调用者工作区里创建或修改的文件：路径、字节数，以及文件是新建还是被修改。命令前后各列一次工作区（只取名称、大小和时间，从不读内容；跳过 `node_modules`、`.git`、`.venv`、`__pycache__`、`.cache` 和 `.jobs`）；命令删除的文件不列，文件和文件夹合计超过 10 000 个的工作区不做比较，所有者工作区里有长任务在写入时也不做比较，一条记录最多列 50 个文件。控制台在记录下显示折叠的**改动的文件**列表，`sandbox_history` 按与记录其余部分相同的读取规则返回它。长任务、发出的文件和更早的记录没有列表，`sandbox_exec` 返回给模型的结果不变。
- **目标可以设置活跃时段。**可以给目标设一个每天的时间窗口，例如 09:00 到 18:00（`HH:MM`，使用服务的时区 `TZ`；窗口可以跨过午夜）。窗口之外，到期的定时唤醒（心跳或跟进）不会运行：目标的下次唤醒时间会移到窗口开始的时候。窗口之外的事件（关键词、成员加入、webhook 标签）不会唤醒目标，也不会留到以后。控制台里的**立即运行**不受限制。活跃时段不授予任何东西，也不改变任何权限。可以用 `goal_manage` 的 `active_hours` 设置（`null` 表示去掉），也可以在**自动化 → 长期目标**里填两个时间栏；控制台 API 在 `POST /api/goals` 和 `PATCH /api/goals/<id>` 上接受 `settings: { activeHours }`。定时任务不需要新字段：它的 cron 表达式本来就说明了在几点运行（例如 `0 9-18 * * *`），使用服务的时区。窗口存在目标的设置列里，所以数据库结构不变。
- **存储升级到结构 `v12`**（只增不改，首次启动时）：两个新列，一个是上述沙盒记录里的列表，一个是目标上的设置列（存放目标的活跃时段）。

### 变更

- **stdio MCP 服务不再使用沙盒工具箱里的 Python。**v0.6.6 让命令为 `python3` 的服务找到所有者装进工具箱的 Python。沙盒命令可以写工具箱，而 MCP 服务运行在服务进程旁边、不受沙盒限制，放在那里的文件就可能以服务自身的权限运行。现在 stdio 服务只启动镜像自带的程序。**如果你在用 `python3` 启动的 MCP 服务，请把命令改成 `uvx <包名>`**，它会自带 Python。
- **删除改为按住，不再弹确认框。**后台里删除目标、技能、通道、工作记录、MCP 服务、插件源或知识库共享时，不再弹出确认对话框，结束时也不再弹提示条。按钮在按住时逐渐填满（鼠标、触摸、空格或回车，不到一秒），填满才执行；只点一下什么也不会发生，按钮会提示**按住以确认**。结果就显示在原处：按钮变成**已删除**，这一行随后消失；失败时错误写在按钮旁边。确认框里要说明后果的操作（删除服务商、凭据或文档，撤销授权，放弃修改）仍保留对话框。
- **日志终端折叠重复的警告和错误。**重复出现的警告或错误（级别、模块和消息相同）合并成一行，放在最近一次出现的位置，显示次数和首次出现的时间；展开这一行看到的是最近一条。**折叠重复**按钮可以关掉。复制和下载仍包含每一条。
- **后台菜单分为三组。**概览之后，菜单依次是**对话**（权限与入群验证、记忆与会话、学习）、**助手**（人设、模型、技能、自动化、扩展、MCP 服务、通道）和**系统**（通用、账户、凭据保险箱、网络出口、联网搜索、试验场）。每个链接直接打开一个页面或它的某个标签页；所有地址不变，页面里的标签栏也保留。
- **更多命令名为核心保留。**插件不能再声明命令 `learned`、`new`、`retry`、`skill`、`model`、`think`（为计划中的命令预留）和 `usage`（`RESERVED_COMMANDS`，`@tgseek/sdk` 2.2.1）。声明了其中之一的插件在安装或加载时会被清单检查拒绝，直到作者给命令改名；此前同名时核心的命令直接胜出。官方插件均不受影响。

### 修复

- **等你答复的经验只问一次。**一条提议的经验还在等待确认时，同一条经验可能被再次提出，于是你会被问两次。现在同一个人的重复提议会并入等待中的那条。不同人的提议，或在不同地方确认的提议（你的私聊、后台），仍然各自保留。
- **导入文档里的超长行不会再卡住知识库。**转换 HTML、DOCX 和切分 Markdown 时用到的几个匹配规则，耗时随行长的平方增长，一行精心构造的空格或 `#` 就能让服务停顿几分钟。现在都改成了单次扫描。
- **一条记忆在提示词里只占一行。**存下来的事实里的换行会先被压平再交给模型，所以它不能伪装成标题或另一条记录。
- **通道状态不再显示凭据。**通道插件上报的自身状态（例如失败请求的文字）在保存和显示到后台之前会先脱敏，脱敏规则现在也能认出请求地址里的 Telegram 机器人令牌。
- **MCP 服务的“允许内网地址”不再让公网地址绕过代理。**只有确实位于内网的目标才直连；公网目标和其他服务一样接受检查并按代理策略走，代理必需而不可用时拒绝连接。
- **你批准为破坏性的工具始终按破坏性处理。**MCP 服务如果不再把这样的工具标为破坏性，它原本可能在没开危险工具开关、或在所有者私聊之外被提供。现在以你的批准为准，而不是服务当前的说法。
- **每夜整理不再让模型改写或合并规则。**此前规则只与规则合并，但合并后的句子由模型写出，而模型同时读到了同一批里成员说的话。现在规则完全不进入模型的那一遍：模型看不到规则，也不能改写或退役规则。文字相同的规则仍由不用模型的那一遍合并；规则和普通事实文字相同时，这一遍现在保留规则（此前可能保留事实、丢掉规则）。
- **以前运行过的一次性任务，重启后仍会补跑。**原本是周期任务、或者设过更早时间的任务，改成一次性执行后还保留旧的上次运行时间；如果到了新时间服务不在线，重启后任务会被直接关闭，既不执行也没有说明。现在按任务自己的时间判断这一次是否执行过：六小时内补跑一次，更晚则标为错过并关闭。
- **宵禁解除失败时会持续重试，且每个群只有一份锁记录。**平台拒绝解除宵禁禁言时（例如机器人不再是管理员），机器人会在 1、5、15 分钟后重试，之后每小时一次，不再等到下一个晚上；第一次失败时，该通道实例的所有者会在私聊里收到一条通知。仍在禁言群的宵禁不能再被删除、改到别的群或修改时间，否则会丢失要恢复的权限。同一个群的两个宵禁不再重复锁定：群会恢复成第一次锁定之前的权限。
- **被重启打断的一次性任务可以由其创建者重新运行。**它仍然不会自行重跑，因为那可能重复它已经做过的事（第二条消息、第二个跟进）。重启后，它所在的会话会收到与被打断的后台任务相同的一条通知，带一个给任务创建者的**重新运行**按钮（在控制台里创建的任务没有按钮）。按下时会重新检查此人的权限：他必须仍在那里拥有 `chat` 和 `task`，或者仍是所有者。之后任务只运行一次，运行时照常检查创建者的权限。第二次按下不会有任何动作。不涉及架构变更。
- **被你停止的沙箱命令会出现在记录里。**被 `/stop`、回合超时或取消的后台任务结束的命令，原先在沙箱活动和 `sandbox_history` 里查不到；现在记为已取消，并带有此前的输出。
- **旧的沙箱任务日志会被删除。**长任务的日志（所有者工作区里的 `.jobs/<id>.log`）原先一直保留；现在任务记录消失后（任务结束 30 天后），每日清理会把它删除。
- **机器人学到的“怎样回答你”不会在半年后被忘掉。**个人档案里像“用中文回答我”这样的条目，原先 180 天后会被当作未使用归档，尽管每次回答都在遵循它。
- **你决定保留的技能不会每晚都被再次提议停用。**学习模式为 `confirm` 时，拒绝提议后会一直有效，直到该技能再次被使用或修改。
- **撤销一条已批准的经验，不再连带移除文字相同的先前那条经验。**
- **取消点踩后再点一次只计一次**技能失败，不再每次都计。
- **夜间记忆整理不会用普通事实改写规则，也不会把事实变成规则。**
- **在输出上限处被截断的沙箱输出不会露出半个受保护的值。**命令多次打印受保护的值且输出超过上限时，被截断处切开的那一段原先可能进入模型和记录。按大小上限读取文件时同样如此。
- **沙箱任务的记录不再把一段输出显示两次，也不会留下半个受保护的值。**保存的开头和结尾可能重叠；日志里反复出现较长的受保护值时，读取范围的边缘可能残留其中一段。
- **“重新运行”的回执发到任务通知所在的话题**，而不是群的主话题。
- **沙箱里的 UTF-16 文本文件按文件发送**，不再被当作音频。
- **被重启打断的周期任务不再记为失败**，重启不会让它向自动暂停靠近一步。
- **非常活跃时段的摘要覆盖最近的消息。**窗口内超过 5000 条消息时，摘要原先读取最早的部分，漏掉最新的。
- **多链接的网页推送不再重复旧条目。**高频源的新条目会把低频源的条目挤出任务的记忆，之后又被当作新内容推送。
- **连续三次失败后恢复的目标重新获得三次机会。**原先再失败一次就立即暂停；手动或事件触发的失败运行不再计入暂停。恢复操作会列在目标的运行记录里。
- **提醒到期时通道正在重启，会等待**通道恢复后再发送，而不是标记为失败。
- **被限流的嵌入模型按服务商要求的时间休息**（`Retry-After`、`Retry-After-Ms`），不再固定一分钟，避免按语义搜索过早重试又被拒绝。
- **通道的设置提示在实例重启后仍然保留。** 驱动在启动时上报的内容（账号，或 Telegram 群隐私模式这类问题）不再在保存、重启实例或升级插件时被一个空的“运行中”覆盖，仪表盘上的提示不会消失。
- **没有价格的模型不再显示为免费。** `/usage` 和仪表盘的用量表格对无法计价的模型显示“没有价格”，`/usage` 还会说明费用里没有计入的 Token 数。
- **“没有可发送的”无论模型怎么写都能识别。** 定时任务、网页推送或目标运行以带反引号、加粗、小写或带句号的 `[SKIP]` 结束时，不再把这个标记发到聊天里。
- **嵌入调用失败时说明原因，临时故障会重试一次。** `embedding` 模型出错时每分钟记录一次，带上供应商返回的状态；超时或 `5xx` 会先重试一次，仍失败才回退到关键词搜索。
- **“回答后继续听”的次数现在算得准。** 成员不叫机器人就能接话的三次，改为按成员、按消息到达的顺序计数；回答慢、几个回答几乎同时到达，或中间有别人被回答，都不会再多给次数。别的机器人、以频道身份发言的成员和斜杠命令像其他消息一样会关闭窗口，修改群的接话方式也会。发给别的机器人的命令（`/help@other_bot`）不再唤醒本机器人。
- **通道重复投递的同一条消息只回答一次。**
- **超出限额的模型在限额重置前不再被打扰。** 拒绝里写了要等多久（`Retry-After`、更精确的 `Retry-After-Ms`，或错误文本里的“resets in 2h 18m”）时，模型就冷却这么久，而不是固定 10 分钟；五小时限额不再每十分钟白白撞一次。备用模型与主模型一样冷却；只要还有别的模型能回答，请求就不会回到供应商已给出更晚时间的模型上。
- **供应商账户不允许使用的备用模型不再被反复尝试。** 因“会用请求数据训练”被拒绝的模型冷却六小时，自动发现会移除它而不是当作上一次的选择保留；主模型遇到这种拒绝时也会切换到备用。
- **回合前的对话压缩能跑完。** 回合仍然最多等 20 秒，但摘要调用不再在那一刻被掐断：它在后台完成，下一轮直接使用。之前摘要模型一慢就被中止，每一轮都从头再来。
- **`web_fetch_clean` 可以读取 JSON 接口**（`application/json`、`+json`），按文本返回。订阅源和只读连接器仍然只接受各自的类型。
- **`chat_history_query` 会指出该用哪个参数。** 把群或频道填进 `sender` 时，所有者会被告知改填 `chat`；找不到人时的报错说明了 `sender` 接受什么。
- **控制台：**概览页的“初始设置已完成”提醒可以永久关闭（**不再显示**）；复选框很多的页面（**权限矩阵**）不再滚动到实时日志下方的大片空白；记忆页的“待整理”数字注明了单个会话满 15 条才会每日深度合并。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example` 固定了新的镜像版本。如果你的部署固定了镜像标签，请先把 `.env` 里的 `TGSEEK_VERSION` 改掉，再拉取镜像并重建容器。

```diff
-TGSEEK_VERSION=v0.6.6
+TGSEEK_VERSION=v0.6.7
```

## [v0.6.6] - 2026-12-13

### 新增

- **助手沙盒像一台普通的机器一样工作。** 在工作区、所有者的工具箱和所有者的 `/workspace` 挂载里，`chmod +x`、`touch`、`cp -p` 和解压归档都能正常工作（set-user-id 和 set-group-id 位会被去掉，修改属主仍被拒绝，服务自己的文件依然碰不到）。程序可以创建会话和进程组；命令启动的一切（包括脱离出去的进程）都随命令一起结束。程序可以读取自己的进程信息、CPU 和内存数据、`/dev/stdout`、`/dev/fd` 以及进程替换；所有者还能使用共享内存（`/dev/shm`），在服务进程能被设为不可转储时还能读 `/proc`。
- **共享工具箱** `<DATA_DIR>/sandbox/toolbox`：所有者装到这里的东西（`bin/`、`lib/`、字体、`uv` 工具、全局 `npm` 包、Playwright 的浏览器）在之后的命令里直接按名字找到，成员也能用，但不能修改。安装程序运行时不再提问。
- **工具箱会保留装过的东西，所有者可以不用 root 安装 Debian 软件包。** `tgseek-pkg install <软件包>`（还有 `list`、`info`、`remove`、`autoremove`）从 `/etc/apt/sources.list*` 里的软件源解析软件包及其依赖，校验档案签名和每个文件的 SHA-256（签名错误或缺失会被拒绝，绝不跳过），再解到工具箱里：不运行维护者脚本，不保留 set-user-id 位，并且当场说明没有 root 时可能不能用的地方（`ldconfig`、`update-alternatives`、systemd 单元、`/etc` 配置、绝对路径）。`uv tool install`、`uv python install`、`npm install -g` 和浏览器下载现在也都装进工具箱，重启后仍在。
- **助手知道装了什么。** 工具箱里的清单（`manifest.json`）记录每个工具的名称、版本、来源、大小、最近使用时间和重新安装它的命令；一次扫描会补上手工装的东西。实时运行状态里会列出最多 15 个最近使用的工具以及用量和上限，并告诉所有者怎样装更多。
- **容量上限和“工具箱”面板。** **系统与安全 → 通用 → 助手沙盒** 新增 **工具箱容量上限（GiB）**（`sandboxToolboxMaxGiB`，默认 10）和 **工具箱** 面板：用量与上限、每个工具的大小、最近使用时间和重新安装命令、重新扫描和 **移除**。会超过上限的安装被拒绝，并列出最大和最久没用的工具；系统绝不自动删除任何东西。
- **stdio MCP 服务器的 `python3`。** 镜像里没有 Python。使用允许清单里 `python3` 命令的服务器，现在会找到所有者装进工具箱的 Python（`uv python install`、`tgseek-pkg install python3`）；没有时服务器会说明怎样安装，服务器表单在保存前就会提醒。
- **沙盒环境变量。** 在**系统与安全 → 通用 → 助手沙盒**里可以给每条沙盒命令设置变量，例如软件源镜像。tgseek 管理的名称（`PATH`、`HOME`、代理变量、`LD_*`、`TGSEEK_*`）以及带有已登记密钥的值会被拒绝。
- **沙盒走 Web 代理。** 新的路由选项**系统与安全 → 网络出口 → 助手沙盒**（默认跟随全局）让沙盒命令的网络访问经过配置的代理。命令只能看到一个本机转发地址，代理的地址和凭据不会进入沙盒。在 Linux 6.7 及以上版本，内核让命令除此之外什么也连不上；内核做不到时控制台会说明。路由要求代理而代理缺失或不可用时，命令在没有网络的情况下运行，并会被告知原因。
- **每条命令的资源上限**：进程和线程数、CPU 时间、私有内存，在**助手沙盒**里为所有者（512、1200 秒、2048 MiB）和成员（64、60 秒、512 MiB）分别设置。超过上限的命令会被停止，结果里说明是哪一项（`limitExceeded`：`memory`、`cpu`、`procs`、`fsize`）。沙盒命令的优先级也低于服务本身。
- **想得起以前做过的事。** 当一条消息与你之前在同一会话里做过的事相似时，这一轮会带上至多两行记录（日期、标题、结果），并提示可以用 `session_search` 查看细节。只包含你自己的工作，只在那个会话里，并且仅当你仍拥有当时运行所用的权限。把工作记录模式设为 `off` 即可关闭。
- **按意思检索工作记录和经验。** 配置了 `embedding` 槽位后，`session_search`、上述记录和每轮带上的经验也能找到换了说法的文字。没有配置、响应慢或失败时，仍按字词检索。
- **每条经验有一份记录。** 每条经验会统计被带上的次数、带着它的那一轮被纠正或被表扬的次数，以及最近一次使用的时间。**学习 → 经验**里显示这些数字，被纠正多于被表扬的经验会有提示。
- **目标、定时任务和后台任务也能教东西。** 这些运行现在会写入结果（含运行类型和创建者），并统计它们读过的技能。这类运行产生的经验按创建者当下的角色判断，且无论学习模式如何，每条提议都要等待确认：所有者的在所有者私聊里确认，管理员或成员的只在控制台的**学习**里列出。由其他成员的文字触发的运行不会产生任何经验。新增设置**从自动运行中学习**（`autonomousLearningEnabled`，默认开启）。
- **存储升级到结构 `v11`**（只增不改）：沙盒记录、持久任务和上述向量的表，技能文件的存放位置，以及新的运行和经验列。
- **`/learned` 显示机器人在这里学到了什么。** 机器人为之服务的任何人都可以发送它，查看在这个会话里机器人怎样回答他、记下了关于他的什么，以及在那里显示的个人资料条目；所有者还能看到为整个会话学到的内容，在自己的私聊里还能看到适用于所有地方的经验。它只读，不调用模型，从不显示其他成员或其他会话的内容，并指向 `/forget me`；撤销单独一条仍由所有者处理。
- **技能可以带脚本。** 技能可以在 `SKILL.md` 旁带最多 10 个脚本文件（每个 64 KiB，合计 256 KiB）：在**智能体与权限 → 技能**里添加，或由所有者的 `skill_create` / `skill_update` 新增、替换或删除。修订、回滚和草稿都包含这些文件，带有已存密钥的文件会被拒绝。在启用该技能的每个会话里，沙盒命令可以在 `$TGSEEK_SKILLS_DIR/<技能编号>/<路径>` 只读地找到这些脚本：沙盒里谁都不能修改、`chmod` 或删除它们，其他会话看不到它们，它们按运行者自己的限制运行，不授予任何东西。`skill_read` 会列出它们。如果产生技能草稿的那次工作写过一个脚本并成功运行，草稿会带上这个脚本（像学到的文字一样经过筛查）。插件自带的技能仍然只有文字。
- **沙盒长任务。** 所有者可以让助手启动最长运行一小时的命令，与普通命令并行（`sandbox_job_start`，以及 `sandbox_job_tail`、`sandbox_job_list`、`sandbox_job_stop`）：下载大文件、构建、给其他命令使用的本地服务。同时最多两个，受与沙盒命令完全相同的限制，输出写到所有者工作区的 `.jobs/<id>.log`；任务结束时，发起它的会话会收到一条通知，说明结果并附上最后几行输出。只能在所有者的实时对话或所有者自己的后台任务里启动，目标、定时任务和由事件触发的工作都不行。
- **沙盒记录。** 每条沙盒命令、每个长任务和每个发出的文件都有记录：时间、是谁、在哪个会话、是实时对话还是自动任务、命令、结果、用时，以及输出开头和结尾各 4 KiB（已脱敏）。记录保留 30 天。**系统与安全 → 通用**里工具箱旁边新增 **沙箱活动** 面板：可以筛选、查看每次运行的输出，并对正在运行的长任务点 **停止**。助手通过 `sandbox_history` 读取记录：所有者在自己的私聊里可以查任何记录；在其他任何地方，所有人（包括所有者和群管理员）都只能看到自己在该会话里的记录。
- **后台任务在重启后留有记录。** 每个后台任务和沙盒长任务都连同步骤一起保存。服务停止时还在运行的任务会被标记为“被中断”（不会续跑），它所在的会话会收到一条通知，带 **重新运行** 按钮，只有启动它的人能按，按下后会先重新核对权限。**自动化 → 后台任务**显示历史，包括被中断的任务。
- **沙盒与自动化的指南页面。** 新增[助手沙盒与工具箱](guide/sandbox.md)和[自动化](guide/automation.md)两页（英文和简体中文）。[学习页面](guide/learning.md)现在涵盖从自动运行中学习、每条经验的记录和带脚本文件的技能。
- **工具箱的可选真实工具验收运行。** `scripts/toolbox-accept.sh`（需要联网，不属于 CI）在加固容器里从空的工具箱开始，安装并使用 ffmpeg、带原生代码包的 Python 和无头 Chromium，然后在没有网络的情况下重建容器并再次使用它们。运行发现记录在 `docs/roadmap.md`（TB-5）。

### 变更

- 所有者沙盒命令的默认时限改为 120 秒（原来 30 秒）。以前保存过运行时设置的安装会保留已存的值；想用新的默认值，请在**系统与安全 → 通用 → 助手沙盒**里调高。
- 服务启动时把自己的进程设为不可转储，沙盒命令无法通过 `/proc` 读取它的内存、环境变量和打开的文件。
- **复盘会读取实际发生的事。** 除了每条记录的一行，复盘现在还会读取其记录背后各通道的工作记录和有限的对话摘录，且只通过已记录来源属于该组的轮次读取（所有者、该会话的版主或那一位成员）。其他内容一概不读，每一部分都被截到固定大小；没有工作记录或对话记录时，复盘与以前一样。
- **注入记忆的字符预算。** 对话与目标注入的记忆行按优先级（全局规则、本地置顶、可见个人资料、调用者事实、语义召回）限制在 6,000 字符以内，放不下的整行跳过，且只为实际展示的召回条目计数。

### 修复

- **提前反思只统计能教东西的信号。** 不能产出经验的痕迹（不可信/事件运行、插件报告或单名成员的单次信号）不再触发读不到内容的提前反思。

### 配置变更

- `compose.yaml` 以注释行的形式新增可选的容器级资源上限。不取消注释就什么都不变；沙盒自己的每条命令上限照常生效。

```diff
+    # Optional container-wide limits. The assistant sandbox limits each command
+    # itself (Web Admin: System & Security -> General); these also cap the service.
+    # mem_limit: 4g
+    # memswap_limit: 4g
+    # pids_limit: 1024
+    # cpus: "2.0"
```

- `.env.example` 更新示例镜像标签。使用固定版本的部署请将 `.env` 中的 `TGSEEK_VERSION` 更新为 `v0.6.6`，再拉取并重新创建容器。

```diff
-TGSEEK_VERSION=v0.6.5
+TGSEEK_VERSION=v0.6.6
```

## [v0.6.5] - 2026-12-12

### 新增

- **模型和费用。** 可按会话选择模型，查看或修改模型能力和单价，按槽位设置推理强度和备用链。多把密钥可在 401 或 429 后轮换，重启保留冷却状态。概览按模型、会话和用途估算费用，可设置全局、会话和成员每日预算。见[模型指南](guide/models.md)。
- **群成员自助与权限委托。** 退群、删除自己的近期消息和群内公开提醒分别由群开关控制。权限矩阵可限制 `mod` 的工具、禁言时长和删除窗口。`/help` 与 `/me` 说明可用操作。所有者可在私聊处理关闭的自助类别，通知不带成员原话。保存规则、人设或技能时可提示缺少的开关。
- **MCP。** 支持工具列表变更通知。按服务显式开启后，可把只读资源作为知识库同步来源。

- **成员可以让机器人禁言自己。** 群可以允许每个能和机器人说话的成员让它把自己禁言一段时间（“禁言我”小游戏，或者有人想休息一下），不需要给任何人管理权限。默认关闭：在**智能体与权限 → 记忆与会话 → 会话设置 → 成员禁言自己**里设置上限（最长 10 分钟、1 小时或 1 天），或者以版主身份直接对机器人说（*“这个群允许成员禁言自己，最长 10 分钟”*）。新工具 `self_mute` 没有目标参数：只禁言提出请求的人，禁不到别人；超过群上限的时长会被缩短到上限；所有者和群管理员不会被禁言；解除禁言仍要由版主来做。见[谁可以和机器人说话](guide/access.md#成员禁言自己)。

### 变更

- 数据库自动升级到 `v10`。旧授权保持原有含义。升级前请备份数据目录。Anthropic 输入 Token 现在按全量记录，包含缓存读取与写入。旧统计没有回填。
- 超过 24 个可用工具时按组加载定义。稳定提示词前缀支持缓存。支持原生结构化输出、文档输入和多模态备用模型。

- **对方无权提出的请求，会被如实拒绝。** 有人要求做一件他在这个会话里没有权限做的事时，机器人现在用一句话说明这一点，不再找别的理由（工具不在、这会儿用不了），扮演人设或玩游戏时也一样。

### 修复

- 编辑供应商时逐项恢复掩码对应的密钥。无法匹配的掩码会被拒绝。

- **`@tgseek/sdk` 和 `create-tgseek-plugin` 已上架 npm。** 两个包的 `2.2.0` 已于 2026-12-11 发布，带来源证明，`bun create tgseek-plugin my-plugin` 可以用了。`v0.6.4` 的发版 CI 没能发布它们：它把包文件交给 `npm publish` 时用的写法被 npm 当成了 GitHub 仓库。工作流已修复，维护者也可以手动启动它，发布 npm 上还没有的版本。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example` 更新示例镜像标签。使用固定版本的部署请将 `.env` 中的 `TGSEEK_VERSION` 更新为 `v0.6.5`，再拉取并重新创建容器。

```diff
-TGSEEK_VERSION=v0.6.4
+TGSEEK_VERSION=v0.6.5
```

## [v0.6.4] - 2026-12-11

插件 SDK 2.2（[路线图](roadmap.md)，里程碑 `v0.6.4`）：插件能做真正有用的事，每个插件在哪里运行由你决定，任何人不需要 tgseek 源代码也能写插件。

### 新增

- **`@tgseek/sdk` 和 `create-tgseek-plugin`。** SDK 是一个 npm 包：类型声明、`define*` 辅助函数、测试用的模拟宿主（`@tgseek/sdk/testing`）和 `tgseek-plugin` 工具。`bun create tgseek-plugin my-plugin` 从六个模板之一创建项目（工具、带记忆和自带技能的工具、命令与事件、带模型调用的观察者、知识库导入器、通道驱动），每个模板都带测试。`tgseek-plugin build` 根据 `definePlugin` 写出插件包和它的清单，所以两者不会不一致。两个包都由本仓库的发版 CI 发布，带 npm 来源证明（provenance），并且不为此保存 registry 令牌；首次发布在 2026-12-11，本次发版几小时之后（见升级说明）。见[编写插件](guide/writing-plugins.md)。
- **插件能做什么。** 斜杠命令（`api.command`），读取消息、入群、退群和表情回应（`api.on`），在自己的消息下放按钮，在每个插件的每日 token 额度内调用 `fast` 槽位的模型（`api.llm`，除非你另设数字，否则是 200 000 个 token），最近的历史消息（`api.history`），一个会话的事实（`api.memory`；保存的内容列在学习记录里，可以撤销），自带技能（`api.skill`），联网搜索后端和知识库导入器（`api.provide`）。每一种能力都是一个由你批准的权限条目。
- **每个会话一个开关。** **扩展 → 已安装 → 运行情况**显示插件在哪里运行。读取会话内容的插件在所有地方都关闭，直到你在某个会话里打开它；其他插件在所有地方都打开，可以在个别会话里关闭。群的版主可以让机器人在自己的群里做同样的事。
- **每个平台都有斜杠命令。** `/help` 列出你在这个会话里可以用的命令，`/me` 显示你的角色和机器人记得关于你的什么，`/forget me` 删除这些内容。插件的命令出现在它们旁边，Telegram 在命令菜单里显示这个列表（`channel-telegram` `2.3.0`）。命令不调用模型。
- **知识库的同步来源。** 插件的导入器按计划（15 分钟到 7 天）把文档拉进你选择的知识库文件夹；来源里已经消失的文档，只在一次读完整个来源的运行之后才删除。新的官方插件 [`kb-sync`](guide/kb-sync.md) 可以同步网页或站点地图、GitHub 仓库的文档目录，以及 Notion 页面。
- **`feed-watch`。** 一个官方插件同时处理 RSS / Atom 订阅源和 GitHub 版本发布，取代 `rss-watch` 和 `release-watch`；见[订阅监控](guide/feed-watch.md)。
- **建议替换的市场条目。** 条目可以标记为已由另一个条目取代。它继续工作；控制台显示一个标记和指向替代项的链接。
- 面向插件作者的**开发模式**（默认关闭，开启时显示横幅）：`tgseek-plugin dev` 用控制台给出的令牌，把已安装插件的每个新构建上传上去。只有构建申请的权限与你批准的完全一致时才会被接受。
- **生成的参考文档。** `docs/reference/` 列出核心工具、运行时设置、插件权限及其限制和错误码，以及 SDK 的声明。`pnpm run docs:gen` 根据代码写出它们，文件过期时 `pnpm run docs:check` 失败。
- **用户指南**：[插件](guide/plugins.md)、[编写插件](guide/writing-plugins.md)、[知识同步](guide/kb-sync.md)和[订阅监控](guide/feed-watch.md)。
- **命令面板。** 按 `Ctrl K`（Mac 上为 `⌘K`），或在文本框之外按 `/`，或点击侧栏顶部的搜索框（窄屏时为顶栏的搜索图标），输入文字即可直达任意页面、标签页和后台操作（外观、语言、实时日志、退出）。它同时匹配两种界面语言的名称和路由（`agent/memory`），忽略大小写、空格和标点，也接受按顺序输入的字母；输入框为空时列出最近使用的五条命令。没有匹配时会明确说明并给出常用位置。在任何页面按 `Ctrl` + `` ` `` 都能打开或收起实时日志。
- **用撤销代替确认**：删除记忆或规则（**智能体与权限 → 记忆**）以及某人资料中的一条时，条目立即消失，提示中提供 6 秒的**撤销**（带倒计时线，指针或焦点停留时暂停）。删除请求在窗口结束、退出登录或关闭页面时才发出。让经验退役会立即生效，**撤销**会把它恢复。删除整份资料、凭据、通道、服务商等无法撤回的操作仍会先确认。

### 变更

- **重写了插件 SDK 指南**，对照代码编写，附实用示例；`examples/plugins/` 里的示例由脚手架模板取代，模板随核心一起构建和测试。
- **风险等级覆盖新能力。** 读取一个会话的每条消息会让插件成为 `elevated`；命令、模型调用、历史消息、记忆和其他新条目让它成为 `standard`。
- **`api.http.getText` 返回响应头，并接受保险箱凭据**（`auth`），与 `getJson` 一样。超过字节上限的响应抛出 `ConnectorTooLargeError`。
- **页面打开即有数据。** 再次打开概览、通道和模型页面时会立即显示上次的结果，指针停留在导航链接上时会提前拉取；页面随后照常刷新。同一页面或预取已发出的请求会被复用，不会重复发送。
- **后退和前进回到原处**：浏览器的后退会恢复该页面的滚动位置，较慢的列表加载完成后也会恢复。点击链接、标签页或命令仍从页面顶部打开。
- **有方向的动效。** 页面从它在导航中所处的方向进入；侧边抽屉关闭时滑回它出现的边缘。系统要求减少动态效果时所有动画都会关闭。
- **更少闪烁。** 加载占位只在请求超过 300 毫秒时才出现。
- **键盘操作。** 标签栏使用漫游焦点：`Tab` 只停在当前标签，`←` / `→` / `Home` / `End` 在标签之间移动。
- **触控与小目标。** 小图标按钮、开关、复选框和置顶按钮的点击区域更大；触屏上控件高 40 px，小目标的点击区域达到 44 px。滚动到抽屉、菜单或日志底部时不再带动后面的页面。
- **乐观置顶。** 置顶记忆会立即生效，服务拒绝时再恢复原状。
- **搜索无结果时**提供**清除筛选**（记忆、插件市场、学习记录）；记忆列表为空时可直接添加第一条。
- **字体与颜色。** 标题均衡换行，正文避免末行只剩一个字；主题色的浅色调在 OKLCH 中混合，各种主题色的淡化程度一致；菜单项的圆角与所在菜单同心。

### 修复

- 批准一条学到的事实时，如果已有记忆说了同样的话，这条记录不再绑定到那条记忆上，所以撤销这条记录不会让那条记忆退役。
- 每日额度（学习额度和插件的模型额度）在时钟调整的那几天也从真正的本地午夜开始计算。
- 提供方报告的负数 token 计数不再拉低额度统计的用量。

### 接口

- 插件：`GET /api/plugins/<id>/runtime`、`PUT /api/plugins/<id>/scopes`（`{ scopeKey, enabled: true | false | null }`）、`PUT /api/plugins/<id>/llm-budget`（`{ tokens: number | null }`）。`GET /api/plugins` 和 `GET /api/marketplace` 报告 `deprecated: { replacedBy }`。
- 同步来源：`GET|POST /api/kb-sources`、`PATCH|DELETE /api/kb-sources/<id>`（`?documents=1` 同时删除来源交付的内容）、`POST /api/kb-sources/<id>/run`。
- 开发模式：`GET /api/plugin-dev`、`POST|DELETE /api/plugin-dev/token`，以及 `POST /api/dev/plugins/upload`（用开发令牌认证，只在模式开启时提供）。
- 运行时设置：`pluginDevMode`（默认 `false`）；`search.backend` 接受 `plugin`，并用 `search.plugin` 指定插件。
- 新工具 `plugin_scope`（`mod`）：显示和修改在调用它的会话里打开了哪些插件。
- 清单：新的 `storage` 条目 `chat-history` 和 `memory`；新的 `automation` 条目 `observe:message`、`event:member`、`event:reaction`、`llm`、`provider:search`、`provider:kb-import`、`skills`、`learning-signal` 和 `command:<name>`。用 SDK `2.2` 构建的插件声明 `minCoreVersion` `0.6.4`。

### 升级说明

- **`@tgseek/sdk` 和 `create-tgseek-plugin` 在本次发版几小时后上架 npm。** 两个包的 `2.2.0` 已于 2026-12-11 发布；从那时起 `bun create tgseek-plugin` 可以使用。服务本身和官方插件都不需要这两个包。想改为从本仓库的源码构建，可以参考 `scripts/check-sdk-pack.sh`。
- **数据库结构 `v9`**，启动时应用：`plugin_scopes`、`kb_sources`、`kb_source_docs` 和 `installed_plugins` 的一列。这一步只做新增。和每次升级前一样，先备份 `./data`；旧镜像会拒绝 `v9` 数据库。
- **已安装的插件继续工作，并在所有地方保持打开**：这个版本之前发布的插件都不读取会话内容。要使用命令菜单，请把 `channel-telegram` 更新到 `2.3.0`。
- **`rss-watch` 和 `release-watch` 被标为建议替换。** 它们继续运行。要迁移到 `feed-watch`，用它的模板重新创建任务；迁移过来的任务从新的基线开始（[步骤](guide/feed-watch.md#从-rss-watch-和-release-watch-迁移)）。
- **`/help`、`/me` 和 `/forget` 现在是机器人的命令**，在它回答的每个会话里都有效。以其中之一开头的消息由命令回答，不会交给模型。
- **插件的学习信号什么都不教。** 路线图曾设想这样的报告可以降低一条经验的置信度，或启动学习流程。现在它被保存为可以和那一轮一起查看的依据，没有任何自动效果。

### 测试

- `test/e2e-v064.test.ts` 运行真实进程，配两个由模板生成、用 SDK 工具构建的插件：批准、在会话被打开之前在哪里都不生效的插件、`/help` 和一条插件命令、被观察的消息、一次不带工具也不含其他群任何内容的计量模型调用、额度用尽后的停止、一次留在自己会话里并被撤销的记忆保存、自带技能，以及开发上传和它的各种拒绝。
- `test/sdk-package.test.ts` 把两个 npm 包构建到一个空项目里，在那里用每个模板生成项目，并在没有核心仓库的情况下运行它的类型检查、测试和构建。
- `test/official-plugins.test.ts` 把 `plugins/` 子模块里已构建的 `kb-sync` 和 `feed-watch` 产物装进真实宿主，对着本地 Web 服务器运行：一次站点地图导入、用 `304` 确认未变的页面、一次更新、一次删除，以及一次订阅播报。子模块没有检出时跳过。
- `test/plugin-hardening.test.ts` 固定了对插件运行时做独立复核时发现的问题：工具保持它获批时的名字，重定向不能离开获准的主机，凭据不会以转义形式或半截形式返回，回复不能发到别的会话，保留下来的存储句柄和排队中的工作都跟随开关，永不结束的处理函数不能阻止插件停止，插件关闭的会话里它的定时任务会被跳过。
- 会话开关、事件、命令路由、`plugin_scope` 工具、开发上传、建议替换的条目、同步来源、插件的模型网关、运行时 API 和提供者的单元与集成测试。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.3
+TGSEEK_VERSION=v0.6.4
```

  只是镜像标签。要运行这个版本，把这一行同步到你的 `.env`。

## [v0.6.3] - 2026-12-10

流式回答、联网搜索与上手引导（[路线图](roadmap.md)，里程碑 `v0.6.3`）：回答一边生成一边显示，机器人回答某位成员后会继续听他说话，可以联网搜索并给出带来源的回答，新安装的实例会被引导到成员可以和机器人对话的状态，机器人自己发出的提示用聊天所用的语言。没有数据库迁移（结构仍是 `v8`）；配置文件里只有 `.env.example` 的镜像标签变了。

### 新增

- **回答流式显示。** 私聊里，回答以草稿的形式显示，模型写多少就长多少（最快每 250 毫秒一次）。群里改为编辑“思考中”那条消息（最快每 1.5 秒一次，并且新增 80 个字符以上才更新）。两种方式都做不到的平台保持“正在输入”提示，并发送写完的回复。每一帧之前会补全没写完的 Markdown，预览不会超过平台的消息长度上限，最终回复会替换掉草稿（如果无法替换群里的那条消息，就作为新消息发送并删除旧消息）。预览不显示没写完的最后一个词，也不显示可能是受保护内容开头的结尾（已登记的机密、配置的敏感值、带分隔符的地址）；等后面的文字表明它不是那个值之后才会出现。工具运行时，预览里显示一行简短的状态（“正在联网搜索…”“正在读取网页…”“正在查记忆…”）；它来自每个工具上固定的标签，绝不取自工具的参数。流式回答支持 `openai`、`openai-responses`、`anthropic` 和 `gemini` 四种协议。拒绝流式请求的模型或网关会被改为整段请求，这个拒绝会记住 7 天。
- **可以中途停止回答。** 读者在平台上停止草稿时（停止按钮，需要 `channel-telegram` `2.2.0`），生成随即结束，已写出的部分作为回复发送，除非这段文字声称做完了某个操作、而这一轮并没有运行任何工具（那样就不会把它保留为回复）。它会记入会话，这一轮记为“已停止”，不会再发出错提示。
- **机器人回答后会继续听。** 新增接话方式 `followup`，现在是群里的默认值：机器人回答某位成员后，3 分钟内（可设 30 到 900 秒）这位成员在同一会话、同一话题里的后续消息不用提到机器人也会得到回答。别的成员插话、这位成员回复或提到了别人，或者连续三次没有叫它就接话之后（只有叫机器人才会重新计数，迟到的回答不会），窗口关闭。只有媒体没有文字的消息不算。`strict` 保持原来的行为（提到、回复机器人、唤醒词、随机插话）。规则固定在代码里，不由模型判断。可以在控制台按会话设置（**智能体与权限 → 记忆与会话 →** 选择会话 **→ 会话设置**），也可以用 `mod_config_chat`。随机插话现在完全不挂载工具；没有被叫到而自己接话的轮次（随机插话、继续听）出错时保持沉默：没有限流提示、没有队列已满的表情回应、也没有出错提示。
- **联网搜索。** 新工具 `web_search`（查询词，可选时效、站点和条数）通过你自己部署或付费的服务搜索：SearXNG、Brave Search 或 Tavily；供应商提供搜索时（Anthropic、OpenAI Responses、Gemini），也可以用对话模型自带的搜索。在 **系统与安全 → 联网搜索** 里设置：方式（默认 `off`，另有 `auto`、`native`、`backend`）、搜索服务、地址、API Key（授权给 `tool:web_search` 的保险箱凭据）、每次返回的条数，以及谁可以搜索（所有能和机器人对话的人，或仅所有者）。搜索关闭或无法运行时，这个工具不会出现。每个会话每分钟最多 10 次搜索，查询词会先去除隐私信息并截到 400 个字符，结果带编号、作为不可信数据交给模型。搜索服务按网页出口规则访问，所以配置了代理时会“失败即关闭”。这个页面显示此刻一次搜索会用什么，**测试搜索**会真实搜索一次，不计入任何会话的次数。内网 SearXNG 的开关只对真正属于内网的地址有效；公网地址照常做公网地址检查并遵循代理策略。`site` 过滤里如果出现受保护的值，它会在搜索发出前被去掉；**测试搜索** 会遮蔽结果每个字段里的机密；通道报告的设置问题像日志一样被遮蔽。
- **带来源的回答。** 依据了搜索或抓取页面的回答，结尾会以编号链接列出真正用到的来源，并用 `[n]` 标注对应的陈述。只显示纯文本的平台现在会把链接写成 `标题 (https://…)`，不再丢失地址。
- **更好的网页读取。** `web_fetch_clean` 提取网页正文（先找文章，再找主体区域，最后找文字最密的容器；菜单和链接堆会被去掉），分页返回（`offset`、`maxChars`，带 `totalChars` 和 `nextOffset`），每个地址、每条路径缓存十分钟（直连抓取的页面在使用代理时不会被拿出来用，反过来也一样）。所有能和机器人对话的人都可以使用，直连与代理规则不变。因为现在对所有有“对话”权限的人开放，抓取器会连接通过了公网地址检查的那个地址（每一跳只解析一次名字；请求在 `Host` 头和 TLS 握手里带的是页面自己的主机名），所以稍后解析结果不同的名字也无法把请求引向内网地址。使用自己解析名字的代理（`socks5h`）时没有变化。PDF 链接和需要 JavaScript 渲染的页面仍然不支持。
- **谁可以和机器人对话：每个群一个选择。** 仅所有者、群管理员或所有人。它只设置 **群管理员** 和 **所有人** 两个角色的 **对话** 权限，其他权限和针对个人的规则保持不变。如果有一条规则让群管理员在所有会话里都有 **对话** 权限（范围为 `global`），每个群都会向它的管理员开放；按群的选择无法取消这一点，控制台显示的是授权实际认可的结果。有三处可以选择：
  - 没有 **对话** 权限的成员在群里提到或回复机器人时，那个群每六小时收到一条简短提示（“这里还没有对成员开放”），所有者则收到一条带三个按钮的私信：所有人、仅群管理员、保持关闭。按钮做出的改动和控制台里的选择完全相同，所以“保持关闭”会真的取走两个角色的 **对话** 权限，并且会被记住，所有者不会再被询问。成员写的内容不会转给所有者。陌生人的私信仍然在存储任何内容之前就被丢弃。
  - “机器人被加入了某个群”的通知，在这个群还没开放时带有同样的按钮；所有者自己把机器人拉进群时现在也会发这条通知。
  - **概览** 的清单多了两步：**决定谁可以和机器人对话**（每个群一个选择，点一下就保存）和给每位所有者的私聊 **发送一条测试消息**。
- **健康提示。** **概览** 的 **需要留意** 卡片（以及 `sys_status` 返回的 `hints`）会指出：机器人在群里、没有一个群对成员或管理员开放，并且其中至少有一个还没做出选择（所有者选择保持关闭的群不算）；设置了对话模型，却没有给“摘要”分配模型；联网搜索关闭或无法运行；某个通道报告了设置问题。通道插件通过 `reportStatus({ problems })` 报告问题；`channel-telegram` `2.2.0` 会在群隐私模式让机器人读不到群消息时报告 `group_privacy`。
- **提示语用聊天所用的语言。** 机器人自己发出的一切（配对、错误、状态提示、限流、目标标题、验证、开放对话和学习通知），以及控制台显示的错误信息，都有简体中文和英文两个版本。每个会话可以有自己的提示语言，否则用默认值（**系统与安全 → 通用 → 默认提示语言**，即 `defaultLocale`；首次设置时选了英文控制台则是英文，否则是 `zh-CN`）。控制台每次请求都会带上自己的语言，所以接口错误以控制台的语言返回。入群验证的题目用该聊天的语言生成。回答的语言仍由对方的消息和人设决定。给模型看的文字仍是英文。

### 变更

- **群默认使用 `followup`。** 机器人在某个群回答过一位成员后，会继续听这位成员接下来的消息。想要原来的行为，把会话设为 `strict`。
- **在未开放的群里提到机器人的成员会得到提示**（每六小时一次），而不是被悄悄忽略；所有者会被询问怎么处理。
- **`web_fetch_clean` 需要“对话”权限**（原来是“任务”），并且对直连规则会拒绝的调用者隐藏。
- **槽位超时变成流式回答里两段内容之间允许的最长沉默**；一轮对话仍只有一个整体时限。
- **流式时的备用模型。** 第一段文字出现之前，备用链照常切换。之后不会悄悄换成别的模型：预览会被清空，换成重试的结果或一条出错提示。
- **“模型不可用”“处理超时”等固定文字** 不再永远是中文：它们跟随会话的提示语言。
- **纯文本平台上的网页链接** 会保留地址（见“带来源的回答”）。
- **模型供应商自带的搜索** 由工具作为一次旁路请求发出，而不是放在对话轮次里，这样每个供应商都只有一个工具、一次权限检查、一个限流和同一套不可信数据的包装。用量以新的用途 `search` 记录。

### 接口

- 上手引导：`GET /api/onboarding`（`access`、`hints`、`testMessage`）、`PUT /api/onboarding/access`（`scopeKey`、`access`：`owner`、`chat_admin` 或 `everyone`）、`POST /api/onboarding/test-message`（没有已绑定的所有者时返回 `409 NO_OWNER`）。
- 搜索：`GET /api/search/status`（`mode`、`provider`、`problem?`；问题代码 `no_backend`、`no_address`、`no_key`、`no_vault`、`no_chat_model`、`no_native_search`、`native_unknown`、`nothing_available`）、`POST /api/search/test`（`{ query }`）。
- 会话：`GET|PUT /api/chats/<scopeKey>/conversation`（`engagement`、`followupWindowSec`、`locale`、`streaming`）。
- 设置：`search`（`mode`、`backend`、`baseUrl`、`allowPrivateNetwork`、`secret`、`maxResults`、`access`）、`defaultLocale`。控制台每次调用都带 `X-Tgseek-Locale`。
- 工具：新增 `web_search`；`web_fetch_clean` 新增 `offset` 和 `maxChars`；`mod_config_chat` 新增 `engagement`、`followupWindowSec`、`locale` 和 `streaming`；`sys_status` 返回 `hints`。
- 通道驱动（`@tgseek/sdk`）：`sendDraft` 除 `true` 和 `false` 之外还可以返回 `"stopped"`（旧核心把它当作“已显示”，旧插件仍返回 `true`）；`reportStatus({ problems: [{ code, message }] })`；只显示纯文本的通道，链接地址由核心附在文字后面。
- 用量用途 `search`。

### 升级说明

- **没有数据库迁移。** 结构仍是 `v8`。配置上唯一的变化是 `.env.example` 里的镜像标签。
- **回答默认流式显示。** 单个会话可以关闭（**会话设置 → 回答怎么显示**）；“思考中”的提示仍会显示。
- **群使用 `followup`。** 如果成员收到了他们没有要求的回答，把会话设为 `strict`，或者缩短窗口。
- **联网搜索在你设置之前是关闭的。** **概览** 会提醒你。Brave 或 Tavily 的 Key 要先存进凭据保险箱，并授权给 `tool:web_search`。SearXNG 实例需要在 `settings.yml` 的 `search.formats` 下加上 `json`，在内网时还要打开 **SearXNG 在内网** 开关。
- **所有能和机器人对话的人都可以用 `web_fetch_clean`**，仍受 **没有代理时谁可以直连抓取** 和代理规则约束。
- **检查你的群里谁可以说话。** 机器人已经在、但没人开放过的群仍然只回答所有者；**概览** 现在会显示这一点，成员在那里提到机器人会触发发给所有者的询问。
- **要在 Telegram 上使用停止按钮和群隐私提示，** 请在 **扩展** 里把 `channel-telegram` 更新到 `2.2.0`；用旧版本时，流式显示照常，只是停止按钮不会结束生成。

### 测试

- `test/e2e-v063.test.ts` 用真实进程配合一个回环通道（草稿、编辑、按钮）、一个脚本化的流式模型和一个脚本化的 SearXNG：健康提示和测试消息、私聊里的多帧草稿、未开放的群里的提示和所有者的按钮（英文聊天里同样的提示是英文，陌生人的私信被丢弃）、群里对占位消息的编辑、不提到机器人也得到回答并被另一位成员打断的继续听、严格模式、群里问题基于联网搜索作答并带编号来源和状态行、停止草稿后保留已写的部分、拒绝流式的模型、对单个聊天关闭流式、任何请求里都没有密钥、干净退出。
- 流式网关、不完整 Markdown、回复流、接话方式、联网搜索、上手引导、词典（两种语言的键相同、每个键都被用到）和提示文字的单元与集成测试，以及对入站、网页、任务和格式化测试的补充。一个 lint 测试禁止在 `src/i18n/` 之外的 `src/` 里出现中文字面量。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.2
+TGSEEK_VERSION=v0.6.3
```

## [v0.6.2] - 2026-12-10

学习与进化（[路线图](roadmap.md)，里程碑 `v0.6.2`）：机器人从回答的效果中学习，在之后的轮次里用上学到的东西，并列出每一项学到的改动及其依据，附带撤销。数据库在首次启动时升级到结构 `v8`（只增不改，见升级说明）。

### 新增

- **机器人会留意一轮对话的结果。** 每一轮都有一个结果：是否成功、运行了哪些工具、哪些失败了、这个人是否在下一条消息里纠正了它、是否又问了同样的问题，或者对回复点了表情回应。对机器人回复点 👍 或 👎 算作反馈，但只算这条回复所针对的人或所有者的。没有反馈按钮，也不需要学任何命令。
- **经验。** 一次纠正（“不对，用要点列出”）、一个明确的要求（“记住，总是先看预发布环境的日志”）或一个需要多个工具的任务会在后台被复查，值得保留的内容会变成一条*经验*：一句话，说明该怎么做事或该怎么回答某个人。适合某条消息的那几条经验会加入之后轮次的提示词。总是被纠正的经验会失去可信度并退役；退役的经验可以在 90 天内恢复。
- **谁能教什么由代码固定。** 所有者的经验可以适用于所有地方。版主的经验适用于那个会话。成员只能教机器人在那个会话里怎么回答*他自己*：它到不了其他成员、其他聊天，也永远进不了所有者的全局经验。目标、后台任务、定时任务，以及从网页、文件或工具读到的任何内容都教不了任何东西；照抄自工具结果的句子，或读起来像是关于机器人规则、权限或密钥的指令的句子，会被拒绝。
- **会自己编写和退役的技能。** 所有者第二次要求做同一个多步任务（五次或更多工具调用、没有出错、没有被纠正）时，机器人会根据这两次运行起草一个技能，并告诉所有者。被纠正过的技能会为自己提出修订。90 天没人用过、或总是失败的技能会被停用并发出通知。不会删除任何东西。技能多到提示词放不下时，列出的是与消息相关、过往表现更好的那些。
- **会演进的所有者偏好。** 所有者把同一件事纠正两次时，机器人会为人设的所有者偏好提出一行，并先征求同意。身份和规则绝不会被机器人修改。
- **学到的一切都有记录，可以撤销。** **智能体与权限 → 学习**列出每一项学到的改动（事实、个人资料条目、经验、技能改动、所有者偏好），附带它的来源和依据、哪些在等待批准，以及每一项的**撤销**。经验可以在那里添加、编辑、退役和恢复。需要确认的条目会立即发到所有者的聊天里，带批准和放弃按钮；所有者每周还会收到一份“我学到了什么”小结，每一项都带撤销按钮。
- **控制。** 每类学习各有一个方式（事实、经验、所有者偏好、技能：自动、先征求同意、关闭），每个会话一个开关（**智能体与权限 → 记忆与会话**），以及学习的每日 Token 额度（`learningDailyTokens`，默认 200 000）。额度用完后，学习暂停到第二天，并通知所有者一次；回复不受影响。
- **每周数据。** 概览页的**本周学习**卡片显示最近 7 天与前 7 天的对比，以及最近 8 周被纠正回答的比例：回答轮数、被纠正和重复的请求、失败的轮次和工具错误、用到经验或技能的轮次、学到、退役和撤销了什么，以及学习用掉的 Token。
- **来自四个平台的表情回应。** 官方 `channel-telegram`、`channel-discord`、`channel-slack` 和 `channel-feishu` 插件（`v2.1.0`，核心 ≥ `0.6.2`）会上报机器人回复上的表情回应。Telegram 需要机器人在群里是管理员；Slack 和飞书需要多订阅一个事件、多申请一项权限（见用户指南里的各通道页面）；Discord 不需要任何设置。

### 变更

- **复盘按来源分别读取依据。** 每日复盘（以及一次提前的复盘：某个会话出了问题、随后安静下来时）分别查看所有者的记录、每个会话的版主和每位成员，所以一个人的纠正绝不会影响为另一个人保留的内容。它可以改写、合并和退役经验，而不只是往文件里追加。
- **`LESSONS.md` 是经验的镜像。** `global/LESSONS.md` 现在列出全局经验，经验变化时会被重写；编辑这个文件会增加或退役经验。它的末尾不再被贴进提示词：经验按消息挑选。
- **每轮的记忆调用还会留意对上一个回答的纠正和肯定**，对每位调用者都是如此。较重的复查只在有东西可学时运行（一次纠正、失败后的成功、三次或更多工具调用、要求记住），所以大多数轮次不会多花任何调用。
- **设置改名。** *对话后自动提取记忆*（`autoExtractEnabled`）变成了**事实与个人资料**：自动、先征求同意或关闭（`factLearningMode`）。原先关闭了它的安装仍保持关闭。
- 技能的学习方式（`learningMode`）新增 `off`：机器人此时不会自己提出技能；所有者明确要求的技能仍会起草，等待批准。

### 接口

- 学习：`GET /api/learning/overview`、`GET /api/learning/events`（筛选条件 `status`、`kind`、`scope`、`before`、`limit`）、`POST /api/learning/events/<id>/approve|reject|undo`（条目所处的状态不允许该操作时返回 `409`）、`GET|POST /api/learning/lessons`、`PUT|DELETE /api/learning/lessons/<id>`、`POST /api/learning/lessons/<id>/restore`、`GET|PUT /api/learning/chat?scope=`。
- 设置：`factLearningMode`、`lessonLearningMode`、`preferenceLearningMode`、`learningDailyTokens`、`learningWeeklySummary`；`learningMode` 接受 `off`。`autoExtractEnabled` 仍被接受，并换算成新设置。
- `POST /api/agent/reflect` 还会报告 `lessonsUpdated`、`lessonsRetired`、`pending`、`preferences` 和 `groups`。
- 通道驱动（`@tgseek/sdk`）：可选的入站事件 `{ type: "reaction", reaction: InboundReaction }`，以及限制 `MAX_REACTIONS_PER_EVENT`、`MAX_REACTION_CHARS`。
- 用量用途：`learning`（一轮之后的复查、复盘、起草技能、工作记录摘要），与 `extract` 并列。

### 升级说明

- **结构 `v8`** 在首次启动时应用，只增不改；被这个版本打开过的数据库无法被旧版本打开，因此如果可能需要回退，请先备份 `<DATA_DIR>`。
- **已有的 `LESSONS.md` 行会变成经验。** 首次启动时，`global/LESSONS.md` 里的列表行会被接收为全局经验（下次有经验变化时，文件换成新的格式）。之后请查看**智能体与权限 → 学习 → 经验**，让不再适用的经验退役。
- **要接收表情回应**，请在**扩展**里把四个通道插件更新到 `v2.1.0`，然后按用户指南里的平台步骤操作（Telegram：把机器人设为群管理员；Slack：scope `reactions:read` 和 `reaction_added` / `reaction_removed` 事件，然后重新安装应用；飞书：两个表情回应事件，并发布新的应用版本）。不做这些，其他一切照常工作；机器人这时只从文字形式的纠正中学习。
- 学习只在有信号时增加后台模型调用，并且不超过 `learningDailyTokens`。如果你希望先批准再生效，可以在**系统与安全 → 通用 → 自主学习与进化**里把某一类设为**先征求同意**或**关闭**。

### 测试

- `test/e2e-v062.test.ts` 针对脚本化的模型运行真实进程：所有者的纠正变成经验，并到达下一个相似的轮次；成员的纠正只改变在那个群里对这位成员的回答；表情回应只算回复所针对的人或所有者的；第二次相似的五步任务之后起草出带依据的技能，第一次之后不会；撤销与恢复；抓取到的网页里的指令不会变成经验；学习在额度处停止，而回复照常进行。
- 学习模块（来源与作用范围、文本筛查、学习记录、经验、流水线、技能生命周期、所有者偏好、复盘、接口）以及 `v7` → `v8` 迁移的单元测试。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.1
+TGSEEK_VERSION=v0.6.2
```

## [v0.6.1] - 2026-12-10

分层记忆与知识库（[路线图](roadmap.md)，里程碑 `v0.6.1`）：机器人把学到的内容分层保存，每层都有明确的归属；不再悄悄忘掉任何东西；可以查找自己做过的工作；并根据文档回答、附上来源。数据库在首次启动时升级到结构 `v7`（只增不改，见升级说明）。

### 新增

- **每个人一份个人资料。** 一个人说过的关于自己的内容保存给这个人：怎么称呼、怎么回答他（名字、语言、语气、长度）会跟着他进入同一通道上的每个群，其余内容只留在他自己的私聊里。其他任何人的对话轮次都不会收到。用户可以问机器人它知道自己什么，并让它忘掉（`memory_profile`）；控制台在**智能体与权限 → 记忆与会话 → 人物资料**下列出个人资料。
- **不再悄悄忘掉任何东西。** 被更新的事实取代、被合并、在上限处被挤出，或半年没用过的记忆会被*归档*：它退出召回，但 30 天内仍可恢复（**智能体与权限 → 记忆与会话 → 已归档 n**，**恢复**）。新事实与已有记忆相近时，由模型决定是添加、并入已有记忆、取代旧记忆还是跳过，并且受代码强制的限制：绝不动置顶的记忆；除非说话的人有权设置规则，否则绝不动规则；绝不动关于别人的记忆。
- **知道什么时候该沉默的召回。** 只有与消息相关的记忆才会加入提示词：共有的词必须通过下限；有嵌入模型时，相似度必须通过按该模型在你自己的数据上测得的下限。不相关的问题得不到任何记忆，而不是最近的五条。每条记忆都显示它的来源和使用次数。
- **长期笔记。** 每个会话有一份简短的 `MEMORY.md`，由它的记忆写成，记忆变化时每夜刷新；你自己写的笔记绝不会被覆盖。所有者的 `USER.md` 和 `LESSONS.md` 里的最新经验，会在适用的每一轮读取。
- **工作记录：机器人可以查找自己做过的工作。** 会话安静半小时（或达到 12 轮）后写下一条记录：被要求做什么、运行了哪些工具、结果和怎样结束。`session_search` 之后可以找到它们（“上周你查服务器时发现了什么？”），并展示其中的步骤。一个人只能看到自己的记录；所有者可以清除一个会话的记录，任何人都可以删除自己的（`session_forget`）。**智能体与权限 → 记忆与会话 → 会话记录 → 工作记录**列出它们，带**立即记录**。设置 `episodeMode`：`summary`（默认：做过实际工作的每一段花一次低成本模型调用）、`outline`（不用模型）或 `off`。
- **每个成员都能搜索历史。** `chat_history_search` 按关键词查找会话里较早的消息，返回带链接的片段。按时间或按人列出以及导出仍然只属于版主和所有者。
- **带导入、搜索和来源的知识库。**
  - 导入 Markdown、文本、HTML、CSV、JSON、DOCX 和 PDF 文件（最大 8 MiB）或一个网页：在控制台（**智能体与权限 → 记忆与会话 → 知识库**）中，或直接把文件或链接发给机器人（`kb_import`，群里限版主和所有者，私聊里任何人都可以）。一切都以你可以阅读和编辑的 Markdown 保存。PDF 由能读 PDF 的模型转录；没有这样的模型时，导入会如实说明。
  - 文档被切成段落，按词搜索；有嵌入模型时还按语义搜索。提问时自动带上相关段落（`kbAutoRetrieve`），回答引用它们：回复末尾附上来源列表。
  - 每个会话的**严格模式**：只根据知识库回答，没有涵盖时如实说明，适合 FAQ 和支持群。
  - **共享。** 所有者可以让全局知识库中的一个文档或文件夹在选定的会话里可读（`kb_share`，或在控制台中）；在那里它保持只读。
  - 控制台显示每个文档的状态、它的段落、已生成向量的比例、重建索引按钮，以及**检索测试**标签页，显示一个问题会检索到什么，带分数。
- **两个可选的模型槽位。** `fast` 用于低成本的后台工作（记忆提取与判断、工作记录摘要），`agent` 用于后台任务和目标。留空时，它们分别由 `digest` → `guard` → `chat` 和 `planner` → `chat` 应答，所以一个模型仍然够用。除 `chat` 外每个槽位都可以清除。概览页按用途显示模型用量（对话、记忆提取、压缩、学习、摘要、目标、后台任务、定时任务、导入）。
- **指出不再维护的扩展。** 从市场安装的官方插件或技能不再维护时，扩展页面在它的卡片上说明（如有替代品，一并说明），并建议卸载。卸载之前它继续工作；但不能再从市场安装。自己上传的插件，或来自自行添加的来源的插件，不会被标记。

- **有顺序的备用链路。** **模型 → 备用链路 → 配置备用** 选“手动指定”时，可以排一条最多 5 个模型的链路：添加、移除、调整顺序，请求从第一个开始依次尝试。链路里新加入的模型在保存前先发探针请求，有一个失败就什么都不改；调整顺序或移除不需要探针。卡片按顺序列出整条链路。自动发现、关闭、训练数据策略和冷却与之前一样。`sys_fallback_manage` 除了单个 `providerId` / `modelId`，也接受有顺序的 `models` 列表。
- **出口延迟测试。** **系统与安全 → 网络出口 → 当前出口 → 测试延迟** 按已保存的设置测量：经代理请求一次；有流量允许直连时再直连请求一次，目标固定为 `www.cloudflare.com`。结果显示往返时间、Cloudflare 节点、WARP，代理仍从服务器自己的地址出去时给出警告。代理无法使用时如实报告，不会绕过代理发请求。表单有未保存的修改时，控制台会提示而不进行测试。

### 变更

- **只配置一个模型也能从对话中学习。** 对话后的提取现在运行在 `fast` 槽位或它的替补上，所以只有聊天模型的安装也能学习。这会在每个得到回复的轮次花一次小模型调用（存在相似记忆时再多一次）。可以在**系统与安全 → 通用 → 自主学习与进化 → 对话后自动提取记忆**里关闭，或给 `fast` 分配一个低成本模型。
- **成员不能再靠说一句话来设置群规则。** 规则只从所有者、版主，或本人在自己私聊里的发言中学习。所有者在自己私聊里说出的规则会以**置顶** / **丢弃**按钮的形式提议，置顶后在所有地方生效。
- **夜间整理改为归档而不是删除**，从不合并关于不同人的记忆，并且除了删除未置顶的完全重复项外，不动所有者的全局规则。
- **知识库限制**：单个文档可达 1 MiB（原为 128 KiB），一个会话可存 2 000 个文件（原为 200）；机器人用 `kb_write` 写的笔记仍为 128 KiB。一个安装最多索引 50 000 个段落（`kbMaxChunks`）。
- **模型读到的是英文**：记忆提取与维护、工作记录、每日复盘和摘要同样如此；它们写出的内容使用聊天的语言。
- 服务商已关闭的文本槽位，与空槽位一样由它的替补应答。
- **查询之后说“已完成”也会被核对。** 这一轮只做了查询，回复却说机器人做了某件事（“我已经把他封禁了”），会像完全没有调用工具的回复一样退回给模型一次。只是转述查询结果的回复不受影响。
- 官方市场不再提供 `chat-notes`、`web-toolkit` 和四个技能包（`code-review`、`daily-briefing`、`log-triage`、`tech-translator`）；已安装的副本继续工作，并被标为**不再维护**。
- **智能体与权限 → 记忆与会话**：视图切换在两种语言下都保持一行（结构化记忆 / 知识库 / 会话记录，Memories / Knowledge / Sessions），完整名称在悬停提示里。
- **供应商 / 模型名和长 ID 保持一行**：表格和卡片（模型分工、用量、备用链路卡片和冷却、概览、试验场结果、供应商模型目录、权限主体和会话、任务模板、凭据、后台任务 ID、MCP 工具）里用省略号截短，悬停显示全文，不再在斜杠后折行。

### 修复

- 运行快照曾列出 `kb_read` 随后拒绝读取的全局知识库文件；现在只列出该会话可以读取的内容。
- 在分配嵌入模型之前保存的记忆，可能要等最多十分钟才有向量；现在模型一出现就会建立索引。
- 模型能看到的两处占位文本仍是中文（空的用户消息、非视觉模型无法查看的图片）。
- **迟到的消息可能从长会话中消失。** 一条迟到且平台时间戳更早的消息（Webhook 重试、转发较慢）会排在会话摘要已经覆盖的位置之前，机器人既看不到它，也不会把它写进摘要。现在这类消息会紧跟在该位置之后：它会被显示，并进入下一次摘要。
- **确认对话框点了不关。** 从 v0.5.9 起，Web Admin 里的每个确认框（删除目标、任务、记忆、凭据、供应商等，放弃未保存的修改，带着未保存的修改离开页面）在点 **取消** 或确认按钮后仍停留在屏幕上，尽管选择本身已经执行。现在两种回答都会关闭对话框。

### 接口

- 槽位：`PUT /api/llm/slots/<slot>` 新增 `fast` 和 `agent`；除 `chat` 外每个槽位都可用 `DELETE /api/llm/slots/<slot>` 清除；`GET /api/providers` 新增 `serving`（每个文本槽位实际由哪个槽位应答）。
- `GET /api/overview`：用量汇总新增 `byPurpose`。
- 记忆：`GET /api/memories/people`（一个人的条目全部归档时也会列出，`entries` 为 0，并带 `retired` 数量）、`GET|DELETE /api/memories/profile?scope=`、`GET /api/memories/retired?scope=`、`POST /api/memories/restore`；记忆行新增 `source`、`confidence`、`useCount`、`lastUsedAt`、`visibility` 和退役相关字段；`GET /api/memories/scopes` 新增 `retired`，并且不再列出个人资料。
- 工作记录：`GET /api/episodes?scope=`（机器人知道发起人的名字时，每条记录带 `callerName`）、`GET /api/episodes/scopes`、`POST /api/episodes/sweep`、`DELETE /api/episodes/<id>?scope=`、`DELETE /api/episodes?scope=[&callerId=]`。
- 知识库：`GET /api/kb/overview`、`GET /api/kb/documents?scope=`、`GET /api/kb/chunks?scope=&path=`、`POST /api/kb/reindex`、`POST /api/kb/import?scope=&filename=`（原始文件作为请求体，最大 8 MiB）、`POST /api/kb/import-url`、`POST /api/kb/search`、`GET|POST|DELETE /api/kb/bindings`、`GET|PUT /api/kb/chat?scope=`。
- `GET /api/plugins` 和 `GET /api/skills` 的条目新增 `retired`（`null` 或 `{ reason, replacedBy? }`）；安装已退役的市场条目返回 `410` 和 `code: "ITEM_RETIRED"`。
- 设置：`episodeMode`、`kbAutoRetrieve`、`kbMaxChunks`。
- 工具：`memory_profile`、`session_search`、`session_forget`、`chat_history_search`、`kb_import`、`kb_share`；`kb_search` 返回带引用标记的段落。
- `PUT /api/llm/fallback` 在 `mode: "manual"` 时接受 `chain`：有顺序的 `{ providerId, modelId }` 列表（1–5 个，不可重复）；只有手动链路里新加入的模型会被探测，探针失败返回 `400` 并指出是哪个模型。单个 `providerId` / `modelId` 的写法仍然可用。
- `POST /api/proxy/test`（空请求体）测量已保存的出口路线，返回 `{ test: { testedAt, generation, proxy, direct, directDomains } }`。不接受目标地址，也从不返回代理地址或密码。

### 升级说明

- **结构 `v7`** 在首次启动时应用，只增不改；被这个版本打开过的数据库无法被旧版本打开，因此如果可能需要回退，请先备份 `<DATA_DIR>`。
- **后台的模型用量会略有增加**：自动记忆（每个得到回复的轮次一次小调用）和工作记录摘要（每段实际工作一次）现在即使只配置了聊天模型也会运行。两者在**系统与安全 → 通用 → 自主学习与进化**里都有开关，分配了 `fast` 槽位时都使用它。
- 知识库索引在首次启动时根据已有文件建立；分配了嵌入模型时，它们的段落会在后台生成向量。

### 测试

- `test/e2e-v061.test.ts` 针对脚本化的模型运行真实进程：槽位替补、跟着一个人进入群的偏好、不会跟进去的私密事实、被取代的事实、空召回、所有者能找到而其他人看不到的工作记录、Markdown 与 PDF 导入、带引用的回答、严格模式和全局文档共享。
- `pnpm run test:ui-e2e` 在三种宽度下走一遍新视图（人物资料、已归档的记忆、工作记录、知识库导入、检索测试、共享、回答方式、不再维护的扩展提示），并检查确认框和抽屉的放弃提示在两种回答下都会关闭、记忆视图切换在两种语言下保持一行、备用链路卡片和抽屉，以及延迟测试的未保存提示。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.0
+TGSEEK_VERSION=v0.6.1
```

## [v0.6.0] - 2026-12-10

`v0.6` 系列的 Foundation 里程碑（[路线图](roadmap.md)）：智能体记得工具返回过什么，一轮对话携带的内容有上限，慢的对话能正常收尾，模型读到的提示词是英文。

### 新增

- **会话记录。** 每一轮都连同工具调用和结果一起记录（`session_events`，与消息一样保留 30 天）。像“刚才第二个是什么来着？”这样的追问，会根据先前的结果回答，而不是再调用一次工具。工具结果只属于发起者所在的队列：同一个群里的其他成员永远收不到；取得结果时凭的所有者身份或能力被收回后，不再回放给本人；平台无法区分的匿名群管理员则完全不回放。目标运行、后台任务和代理任务各自记录自己的队列。**智能体与权限 → 记忆与会话 → 会话记录**以只读方式显示。
- **上下文预算。** 一轮对话携带的内容有上限：`compact`（约 8 000 token）、`balanced`（24 000，默认）或 `generous`（64 000），且不超过聊天模型上下文窗口的一半。在**系统与安全 → 通用 → 预算与时限**中设置，或在**智能体与权限 → 记忆与会话**中按会话设置。模型新增上下文窗口和输出上限，有的服务商会从模型列表自动填入，也可以在模型表单中编辑；token 估算会按模型根据服务商报告的数量自行校准。
- **压缩。** 积压超出预算时，较早的对话会被并入结构化摘要（Topics、Decisions、Open、People）：一轮开始前、一轮结束后在后台，以及每晚对活跃的会话进行。长期事实在被并入摘要之前会先存入该会话的记忆。被服务商拒绝为过大的请求会以一半预算重试一次；在工具循环内，已收集的工具结果会被缩短后重试一次。
- **单次回复时限**（`chatTurnTimeoutSec`，60–900 秒，默认 180，**系统与安全 → 通用 → 预算与时限**）。到 80% 时，仍在使用工具的一轮在调用者可以启动后台任务时把其余工作交给后台任务，否则用已有结果收尾。超时会回复超时提示，而不是“模型不可用”。
- **同一条模型响应里的只读工具调用并行运行**（最多四个同时），查询不再互相排队。
- **用反馈代替沉默。** 被限流的调用者每个窗口只被告知一次，队列已满时用表情回应（平台支持表情回应时）。
- **文档。** 用户指南（`docs/guide/`）：快速开始、每个通道一页、通过 MCP 做浏览器自动化、故障排查。`pnpm run docs:check` 校验版本标记、链接以及中英文页面的配对。
- **提示词评测**（`pnpm run eval:prompts`）：可选的评分表，针对用 `EVAL_*` 变量配置的真实模型，运行回复语言、声称已执行、拒绝和追问的场景。

### 变更

- **模型读到的是英文。** 系统提示词、运行快照、循环提示、注释，以及每个工具的描述、参数说明、错误和结果文本都是英文；模型被告知用用户最新一条消息的语言回复，除非人设另有规定。机器人自己发出的提示（错误、配对、验证），以及摘要、定时任务、目标和记忆维护的提示词暂时不变。
- **为服务商缓存调整的提示词顺序**：先是人设、格式、安全和基本规则；然后是环境、技能目录和所有者规则；最后是运行快照、摘要和记忆。当前时间移到了最后一条用户消息的末尾。
- 原来每 40 条消息重写一次的滚动摘要被压缩取代；现有的摘要会保留并继续扩展。
- 没有设置 `digest` 模型时，摘要、整理和日报改用 `chat` 模型；没有设置 `planner` 模型时，目标、代理任务和 Playbook 研判也改用它，而不是失败。
- “声称已执行”检查（回复说“完成了”而没有运行过工具）也能识别英文和日文。
- 在群里 `kb_write` 现在需要 `mod`（或所有者身份）；成员仍可在自己的私聊里写笔记。
- 启动后台任务需要 `task`、`code` 或所有者身份；仅有 `chat` 仍可列表和取消任务。
- `manage_background_task` 只向启动任务的人和所有者显示任务的指令和步骤记录；会话里的其他成员只能看到状态、标题和已发出的结果。
- 一轮结束之后（超时、服务停止或预览被取消）不再开始新的工具调用；时间快用完时尚未开始的调用会被答复为“未运行”。
- 会用请求做训练的免费备用模型不再被选用，除非允许（`allowTraining` 现在默认关闭）。
- 在 Linux 上，所有者沙盒没有 Landlock 启动器时拒绝运行，而不是退回到不受限的 Shell。
- MCP：服务器的只读标注不再单独启用工具——新工具需要等待批准，除非服务器被标为信任（现有服务器保留它原有的只读工具）；已断开的 stdio、SSE 和 HTTP 会话显示为错误，并以退避方式重连。
- 代理任务遵循 `chatMaxIterations`，纠错记录遵循 `reflectionEnabled`，图片抓取器的错误提示现在也列出 GIF。

### 升级说明

- 数据库在首次启动时升级到结构 `v6`（只增不改；迁移无需任何操作）。旧版本无法打开 `v6` 数据库。
- 曾为免费备用链开启训练模型的运维人员，需要重新打开该开关。
- 服务器标为只读的新 MCP 工具不再自动提供：请在**扩展 → MCP 服务**中批准它们，或把服务器标为信任。
- 依赖中文系统提示词来定下语气的人设仍按原文生效；要固定回复语言，请在人设里写明（“Always reply in Chinese”）。
- 早期版本存储的消息保留中文的转发标签；它们仍然可以被读取。

### 接口

- `GET /api/sessions` 列出有会话记录的会话；`GET /api/sessions?scope=<scopeKey>&limit=&before=` 分页查看其中一个会话的各轮。
- `GET|PUT /api/chats/<scopeKey>/context` 读取和设置会话的上下文预算（`null` 表示跟随全局设置）。
- `GET|PUT /api/settings` 携带 `contextBudget` 和 `chatTurnTimeoutSec`。
- `GET /api/providers/<id>/models` 的模型行携带 `contextWindow`、`maxOutputTokens` 和 `tokenRatio`；`POST` 接受前两项。
- `PUT /api/mcp/servers/:id/tools/:tool` 接受 `read`；MCP 服务器携带 `trusted`。
- 清理会话时还会报告被删除的 `sessionEvents`。

### 测试

- `test/e2e-v060.test.ts`：真实进程加脚本化模型，覆盖会话记录追问、群里的队列隐私、压缩、过大请求的重试，以及交给后台任务的慢工具。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.9
+TGSEEK_VERSION=v0.6.0
```

## [v0.5.9] - 2026-12-09

### 变更

- **Web 管理后台不会再悄悄丢掉未保存的修改。** 抽屉和页内编辑器（人设、知识库、滚动摘要、系统设置、账户）里有未保存的修改时，按 `Escape`、点击遮罩或关闭按钮、切换分区或标签页、退出登录、关闭页面前都会先确认；保存过程中抽屉不能关闭。打开抽屉或对话框后焦点进入其中，按 `Tab` 不会跑到背后的页面，关闭后回到打开它的按钮；危险操作的确认框默认停在**取消**上。
- **表单错误就近提示。** 填写有误的值会在对应字段下方显示原因（编号已被占用或为保留名、地址、请求头名称、`.md` 路径、数字范围）；插件设置会检查整数和上下限，不再悄悄截断，无效的 JSON 不能保存。服务端错误按界面语言显示（密码或验证码错误、尝试次数过多、密码太弱、字段无效）。
- **只提交改过的内容。** 系统设置的各张表单分别保存，并且只提交有变化的字段，期间在聊天里改过的值不会被覆盖；编辑长期目标不再把打码后的文本写回去。
- **状态显示更清楚。** 风险等级、协议、日志级别、凭据类型、任务类型等枚举值都显示为名称；cron 计划显示为文字，旁边附原始表达式和服务器时区；目标周期显示为"每天"这样的说法；删除按钮恢复为红色；英文界面区分单复数。加载失败时显示错误和**重试**，不再显示成空列表。
- **反馈与无障碍。** 提示消息最多同时显示四条，重复的消息只显示一次；错误消息立即播报、停留更久，可以手动关闭，鼠标悬停或聚焦时暂停计时，手机上显示在顶部。新增"跳到主要内容"链接，所有控件都有可见的焦点框，支持 Windows 高对比度模式，字段提示不再被读屏软件当成字段名称的一部分。服务无法连接时侧边栏的状态点变红，恢复后自动变回。页面在后台时暂停轮询。
- **实时日志终端。** 日志文字可以选中复制（点击时间展开详情）；缓冲区滚动后，暂停期间的新日志计数仍然准确；切换级别时不会混入旧级别的日志；会话过期后回到登录页；放大/缩小按钮改用对应的图标。
- **所有者配对。** 倒计时显示为"分:秒"，过期后停止，读屏软件不再每秒播报；按用户 ID 绑定可以按回车提交。
- **记忆、技能与权限。** 记忆列表可以继续加载更多，并说明置顶上限（每个会话 5 条、全局 10 条）；在权限矩阵里添加已存在的用户会被拒绝，不再把其权限重置；清理会话时的任务计数与服务端一致；技能页说明"启用范围"会覆盖 frontmatter 里的 `scopes`。
- **MCP 与插件。** 新建 MCP 服务时先创建服务、再授权凭据，编号冲突时凭据不会落到另一个服务上；可以授予 `code` 权限；stdio 服务不再显示不适用的凭据和代理设置。已安装插件会显示可用的升级；安装、升级、降级的完成提示分别措辞。

### 修复

- 模型服务商的地址里带有 API 密钥时（后台显示为 `…`），保存不会再用打码后的地址覆盖原地址。
- 模型页的平均延迟被除了两次；概览在夏令时切换时图表键重复，并把已停用的服务商算作已配置。
- 打码的代理密码（`***`）可能被当成真实密码保存；保存代理后立即查看状态可能显示旧的出口。
- 通道的启动和停止按钮依据运行状态而不是启用状态，启动失败也没有提示。
- 手机和平板布局：左右分栏改为随页面滚动，不再挤在一个矮的滚动框里；恢复码改为单列；行内操作按钮自动换行；侧边栏的当前页标记不再被裁切。

### 接口

- `GET /api/summaries?scope=<scopeKey>` 只列出一个会话的各个话题。
- `GET /api/jobs` 同时返回 `timeZone`，即 cron 计划所用的时区。
- 运行模板已不可用的任务时返回 `409` 和 `code: "TEMPLATE_UNAVAILABLE"`。
- 请求内容不合法时返回 `400`，带 `code: "INVALID_INPUT"` 和 `field`（第一个问题字段的路径）；意外故障返回 `500` 并带 `code: "INTERNAL"`。
- `GET /api/proxy/status` 会等正在生效的代理变更完成后再返回。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.8
+TGSEEK_VERSION=v0.5.9
```

## [v0.5.8] - 2026-12-09

### 变更

- **Web 管理后台移动端导航。** 宽度不超过 860px 时，侧边栏不再收成可横向滚动的长条，改为紧凑的顶部栏：左侧是 tgseek 标识，中间显示当前分区，右侧是**菜单**按钮。点击后从侧边滑出导航抽屉，包含全部七个分区以及语言和主题设置；切换分区、点击遮罩、点击关闭按钮或按 `Escape` 都会关闭抽屉。

### 修复

- **手机布局与超长文本。** 在 390px 宽度下各分区都能完整显示：页面和分区标题、卡片底栏、分段筛选与抽屉底栏会自动换行；标签栏可横向滑动且不显示滚动条；统计卡片、键值列表、表单和左右分栏改为纵向排列；抽屉改为全屏；日志终端工具栏自动换行，每条日志先显示时间、级别和模块，再显示消息。没有断点的长模型 ID、URL 和不含空格的中文标题会换行或以省略号截断，不再被裁切或撑宽页面；过长的模型 ID 会换到供应商名称下方。

### 测试

- `pnpm run test:ui-e2e` 新增 390×844（移动端模拟）检查：用各种方式打开和关闭导航抽屉，经抽屉进入全部七个分区，打开日志终端，并在标签栏出现滚动条或任何文字、控件被容器裁切时失败。测试数据新增 120 个字符的模型 ID、不含空格的中文会话标题和超长 URL。设置 `UI_E2E_SCREENSHOTS=<目录>` 可为每个检查的页面保存截图。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.7
+TGSEEK_VERSION=v0.5.8
```

## [v0.5.7] - 2026-12-09

### 修复

- Web 管理后台的表格会为模型分工说明等不换行的文字留足空间。窄窗口下，较宽的表格可在卡片内横向滚动。
- **实时日志格式标准化与语法高亮。** 修复 `LogTerminal` 中日志消息与结构化 `key=value` 字段紧贴无空格的问题，为日志级别（`DEBUG`/`INFO`/`WARN`/`ERROR`）增加配色徽章，并对字段键名与不同类型的值（数字、布尔、错误、字符串）进行清晰着色区分。
- **Telegram 表格紧凑排版与 `github-watch` v2.1.0。** 将 `<pre>` 等宽对齐表格的宽度阈值从 42 放宽至 52 列。官方 `github-watch` v2.1.0 在 Star 表格中去除重复的 `owner/` 前缀，并将仓库本身未开启安全功能（`Dependabot alerts are disabled`、`no analysis found`、`Secret scanning is disabled`）与真实凭据权限错误区分开，不再产生大量误报警告或阻断基线更新。

### 测试

- CI 使用无头 Chromium 登录真实的 Web 管理后台，在 1440×900 和 820×900 下检查七个分区、各标签页、模型分工抽屉及后台任务抽屉。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.6
+TGSEEK_VERSION=v0.5.7
```

## [v0.5.6] - 2026-12-09

### 修复

- **模型冷却立即解除与备用链路文案修正。** 探针通过（`sys_provider_test`、`POST /api/providers/:id/test`）或重新分配槽位（`sys_slot_assign`、`PUT /api/slots/:slot`）后自动清除该供应商的冷却记录，主模型恢复后不再白等 10 分钟。新增 `POST /api/llm/cooldowns/clear` 接口、**模型 → 备用链路** 卡片的 **解除冷却** 按钮、`sys_fallback_manage(action="clear_cooldown")`，以及 `sys_runtime_config(clearCooldown=true)`（主人在私聊和群聊均可一句话解除冷却切回主模型）。同时将备用链路卡片易误解的「当前使用」文案修正为「当前备用」。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.5
+TGSEEK_VERSION=v0.5.6
```

## [v0.5.5] - 2026-12-09

### 修复

- **按用途优化默认最大输出 Token，并修复 `finish=length` 误报 `✅ 已处理。`。** 将 `SLOT_DEFAULTS` 中 `chat`、`digest`、`planner` 槽位的默认 `maxTokens` 提升至 `16384`（`chat`/`planner` 默认超时提升至 `120s`），避免推理模型思考链占满 `4096` 导致截断。管理后台 `SlotDrawer` 现按用途在输入框中以占位符显示推荐默认值（温度 / 最大输出 Token / 超时秒数），清空直接保存即自动回落至对应用途推荐值。当模型最终回复因 `finishReason === "length"` 截断且正文为空时，前台不再误发 `✅ 已处理。` 或静默不回，而是明确提示被 Token 上限截断。
- **管理后台长内容排版。** 长摘要、错误信息、URL、ID、哈希与标题不再挤压表格列，也不再溢出卡片与抽屉。自动化 → 后台任务的表格行只显示结果、错误或最新步骤的两行预览，完整的任务说明、结果、错误和步骤记录移到新的 **详情** 抽屉中，任务运行期间抽屉内容会持续刷新。控制台各表格（定时任务、目标、模型与模型目录、入群验证、主人、密钥库）的状态、时间与操作列保持单行，主列保留可读的最小宽度；模型目录的操作按钮不再压到相邻列；知识库文件列表不再重叠；过长的徽章、抽屉标题、提示、表单错误与选择器内容会在框内换行。`styles.css` 新增通用类：`.clamp-1/2/3`、`.break-anywhere`、`.pre-wrap`、`.text-block`、`.table-wrap`、`.cell-primary`、`.cell-nowrap`、`.cell-actions`、`.cell-text`。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.4
+TGSEEK_VERSION=v0.5.5
```

## [v0.5.4] - 2026-12-09

### 新增

- **统一实时运行时快照（`buildRuntimeSnapshot`）。** 前台对话（私聊与群聊）、后台子代理（`BackgroundTaskManager`）与长期目标唤醒（`GoalEngine`）现共用同一份由代码实时计算的运行状态快照，明确告知当前调用者的真实沙盒权限（主人默认直连联网 vs 非主人成员默认断网/放通、超时上限、外部 `/workspace` 挂载）、工具调用轮次预算、已配置多模态槽位、已启用插件/Playbook、当前会话活跃目标与运行中后台任务及知识库目录索引，并显式声明其权威性高于长期记忆与历史摘要。
- **可配置的前台 / 后台工具调用轮次预算与软交棒提醒。** 新增运行时设置 `chatMaxIterations`（前台默认由 `5` 提升至 `15`，范围 `1–50`，推荐档位 `8`/`15`/`30`/`50`）和 `bgMaxIterations`（后台默认 `50`，范围 `5–100`，推荐档位 `30`/`50`/`80`/`100`），支持在 **系统与安全 → 通用** 后台页面与新增的所有者对话工具 `sys_runtime_config`（私聊与群聊均可用）中热调整。后台任务现严格按 `bgMaxIterations` 执行，前台对话在最后一轮工具调用前会注入软提醒，引导未完成的多步调研无缝交棒给 `spawn_background_task`。

### 变更

- **记忆卫生与工具描述自洽。** `AutoExtractService` 与 `memory_save` 明确禁止将机器人自身易变能力/限制写入长期记忆；修正 `sandbox_exec` 工具描述，清晰区分“主人沙盒默认允许直连联网”与“非主人成员默认禁用网络”。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.3
+TGSEEK_VERSION=v0.5.4
```

## [v0.5.3] - 2026-12-09

### 新增

- **功能插件入站 Webhook、长期目标触发与主动通知（`@tgseek/sdk`）。** 功能插件现在可以在 `permissions.automation` 中声明 `"webhook"` 和/或 `"notify"`（最低风险等级提升为 `standard`），通过 `api.webhook(handler)` 在 `/webhooks/plugin/<pluginId>[/<sub-path>]` 挂载入站路由（1 MiB 请求体上限，由插件自行鉴权），通过 `api.goals.emitWebhook(tag, context)` 唤醒监听该标签的长期目标（`GoalEngine.onWebhook`），并通过 `api.notify.sendMarkdown(scopeKey, markdown)` 推送脱敏后的富文本 Markdown 通知。
- **官方 `webhook-ingress` 插件（`v1.0.0`，`DejavuMoe/tgseek-plugins`）。** 通用鉴权入站 Webhook 接收器（支持 `bearer` 与 `hmac-sha256` 验签），内置去重、智能格式化（兼容 Uptime Kuma、Alertmanager/Grafana、Changedetection 及通用 JSON/表单/纯文本）、直接推送群/私聊 Markdown 通知、唤醒长期目标，以及所有者管理工具（`webhook_create`、`webhook_list`、`webhook_delete`、`webhook_recent`）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.2
+TGSEEK_VERSION=v0.5.3
```

## [v0.5.2] - 2026-12-09

### 新增

- **可选的多模态模型槽位（5.2-A）。** 新增 `stt`、`tts`、`image`、`embedding` 四个可选槽位，复用现有供应商的凭据、额外请求头和代理路由（OpenAI 兼容的 `/audio/transcriptions`、`/audio/speech`、`/images/generations`、`/embeddings`；Gemini 的 `generateContent`、Imagen `predict` 和 `embedContent`）。槽位为可选：未配置时行为完全不变。
  - *入站语音*：配置 `stt` 后，语音和音频文件（≤ 10 MiB，每轮最多四个，被回复的消息也算）会在内存中转写，以 `[语音转写]` 不可信资料的形式交给模型；只有语音的消息也会唤醒机器人。
  - *出站媒体*：新增 `media_generate_image` 和 `media_generate_speech` 工具，生成图片或语音消息并通过 `ActionPort.sendMedia` 发送；只有槽位已配置、且通道支持该类媒体时才会提供给模型。
  - *记忆 v4 向量*：`embedding` 槽位驱动后台向量索引（每 30 秒一次）和混合召回的查询端；未配置时召回仍只用 FTS5。
  - 控制台 **模型** 页可以分配、测试（`POST /api/llm/slots/<slot>/test`）和清除这四个槽位。
- **带主动心跳的长期目标（5.2-B）。** 数据库 `v5` 新增 `goals` 和 `goal_runs`。30 秒心跳唤醒到期的目标（心跳间隔 5 分钟至 30 天、一次性跟进，同时最多运行三个，每个会话最多 20 个进行中的目标）；事件触发会在聊天关键词、新成员加入或 Webhook 标签出现时唤醒目标（5 分钟冷却），不会阻塞正常聊天。每次唤醒会带上目标、Markdown 进度笔记（`state_md`）、最近的运行记录和记忆，机器人可以行动、汇报、改约下次唤醒或保持安静（`[SKIP]`），并且每次都会重新检查创建者的权限（事件唤醒不带所有者权限）。新增 `goal_manage` 和 `schedule_followup` 工具；Web 管理 API：`GET|POST /api/goals`、`GET|PATCH|DELETE /api/goals/:id`、`POST /api/goals/:id/run`、`GET /api/goals/:id/runs`。
- **混合式异步后台子代理（5.2-C）。** `BackgroundTaskManager` 在聊天的串行轮次队列之外运行耗时工作：模型可以自行把繁重的调研或编码交给后台，也可以按用户要求（“在后台运行”）执行，使用 `spawn_background_task`（立即回复任务 ID）和 `manage_background_task`（列表、状态、取消）。每个任务有独立超时（30–1 800 秒，默认 600 秒）、可取消、有步骤日志，每个会话最多两个、全局最多四个，按调用者的权限运行，完成后把摘要发回发起任务的会话。`GET /api/background-tasks` 和 `POST /api/background-tasks/:id/cancel` 提供管理接口。
- **Web 管理控制台：自动化 → 长期目标与后台任务。** **自动化** 页现在有三个标签。**长期目标** 列出每个目标的状态、所属会话、唤醒规则、下次唤醒和最近一次运行，支持创建、查看/编辑（标题、目标描述、完成标准、心跳、事件触发、状态、笔记）、立即运行、暂停/恢复、删除和运行记录。**后台任务** 是实时监控（有任务运行时自动刷新），显示状态、已用时、步骤进度、结果或错误，并提供取消按钮。两者都有完整的中英文界面。
- **v0.5 系列端到端验收测试。** `test/e2e-v050.test.ts` 启动真实进程，通过 HTTP 和脚本化的模型端点，覆盖带通道原生工具的通道插件（按实例提供、按实例路由）、四个多模态槽位、记忆 v4 与知识库、`auto` 与 `confirm` 两种模式的技能进化、长期目标（聊天工具、手动运行、事件触发）以及后台任务（完成与取消）。

### 变更

- 首次启动时数据库通过一个只增不改的迁移从 `v4` 升级到 `v5`；旧版本程序会拒绝打开升级后的数据库。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.1
+TGSEEK_VERSION=v0.5.2
```

新功能在 Web 管理控制台中配置（多模态槽位在 **模型**，长期目标和后台任务在 **自动化**）。

## [v0.5.1] - 2026-12-09

### 新增

- **记忆 v4：混合召回与 Markdown 知识库（5.1-A）。** 数据库 `v2` 重建 `memories_fts` 三元组索引（支持中日韩文本的 BM25 召回），并新增 `memory_embeddings`；有向量模型可用时，召回会用 RRF（倒数排名融合）合并 FTS5 与余弦相似度的结果，没有时自动只用 FTS5。`<DATA_DIR>/memory/` 下新增文件系统知识库（主人的 `global/` 和每个会话的 `scopes/<hash>/`；路径限制、拒绝符号链接、脱敏、单篇 ≤ 128 KiB、最多 200 篇），可通过 `kb_list`、`kb_read`、`kb_write`、`kb_search` 工具访问（全局笔记只有主人能写），也可以在**智能体 → 记忆**里管理：该页现在分为结构化记忆视图和 Markdown 知识库浏览/编辑器（`GET /api/kb`、`GET|PUT|DELETE /api/kb/file`）。
- **自主编写 `SKILL.md`，支持历史版本与审批（5.1-C）。** 数据库 `v3` 新增 `skill_revisions`（每次内容或范围变更都会留存快照；可在**智能体 → 技能 → 历史**一键回滚，`GET /api/skills/:id/revisions`、`POST /api/skills/:id/rollback`）和 `skill_drafts`。新增仅主人可用的 `skill_create` 与 `skill_update` 工具，让智能体自己写技能。新的运行时设置 `learningMode` 决定智能体和复盘产生的改动如何生效：`auto`（默认）立即应用、记录版本并给主人发送带撤销按钮的通知；`confirm` 先存为草稿，附带**批准 / 拒绝**按钮，并在**待审批草稿**列表中管理（`GET /api/skill-drafts`、`POST /api/skill-drafts/:id/approve|reject`）。**系统 → 通用**新增**自我学习与进化**卡片，用于设置 `learningMode`、`autoExtractEnabled` 和 `reflectionEnabled`。
- **两阶段自我学习（5.1-B）。**
  - *对话后自动提取*：一轮对话正常结束且用户发了实际内容时（不含随机插话、寒暄或少于 12 个字的消息），在后台用 `digest` 槽位（没有则用 `guard`）以严格 JSON 提取值得长期记住的事实和偏好。新事实会先和本会话已有记忆去重，再写入发言者自己的会话范围（主人在私聊里定下的规则写入 `global`，不置顶）；主人的纠正会记为执行记录。开关：`autoExtractEnabled`。
  - *每日深度复盘*：数据库 `v4` 新增 `agent_traces`，保存工具失败、主人纠正和多步工具流程的精简脱敏记录（30 天后清理）。每日例行维护之后（`reflectionEnabled`）或按需触发（`POST /api/agent/reflect`）时，`digest` 槽位（没有则用 `chat`）会结合主人的全局约定、已有经验和技能目录复盘最近 72 小时的记录：新经验去重后合并进 `<DATA_DIR>/memory/global/LESSONS.md`（≤ 32 KiB），最多三个技能提案按 `learningMode` 的审批流程处理。有改动时会私聊主人一条简短总结。`GET /api/agent/traces` 列出最近的执行记录（≤ 100 条，已脱敏）。

### 变更

- 每日例行维护还会清理 30 天前的 `agent_traces`，然后启动复盘。首次启动时数据库会通过三个只增不改的迁移从 `v1` 升级到 `v4`；旧版本程序会拒绝打开升级后的数据库。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.0
+TGSEEK_VERSION=v0.5.1
```

新功能在 Web 管理控制台（**系统 → 通用 → 自我学习与进化**）中配置；只有配置了 `digest`、`guard` 或 `chat` 槽位时，自动提取和复盘才会调用模型。

## [v0.5.0] - 2026-12-09

### 新增

- **SDK v2.1：通道媒体、表情回应、投票与附件。** `ChannelPort` 新增可选的 `sendMedia`（`photo`、`audio`、`voice`、`video`、`animation`、`document`、`sticker`）、`react`、`sendPoll` 和 `stopPoll`；`InboundMessage.attachments` / `replyTo.attachments`（带只在内存中懒加载 `load()` 的 `InboundAttachment`）承载语音、音频、视频、动图、文档和贴纸。`ActionPort` 增加大小上限、说明文字脱敏、发送记录和平滑的 `document` 降级；核心工具 `chat_react` 与 `chat_send_poll` 基于这些能力。
- **通道专属原生工具（`ChannelAdapter.tools`、`defineChannelTool`）。** 通道驱动可以提供绑定到其运行中实例的平台原生工具：实例启动时注册、停止时移除，需要 `permissions.tools` 审批，沿用标准 RBAC，且只在该实例的会话里可见。
- **官方通道插件 v2.0。** 七个官方通道插件（`channel-telegram`、`channel-discord`、`channel-feishu`、`channel-slack`、`channel-wecom`、`channel-onebot`、`channel-weixin`）全部升级到 SDK v2.1 能力：在各平台允许的范围内支持原生媒体、表情回应、投票、入站附件和平台原生工具。请在**扩展 → 插件市场**里升级。
- **沙盒 v2：分级自由度、`code` 权限与 `/workspace` 挂载。** `sandboxMode` 取值 `off` / `owner_dm` / `owner_anywhere`；新增可授予的 `code` 能力（由所有者授予），让非所有者拥有自己隔离的工作区和配额（`sandboxCodeTimeoutSec`、`sandboxCodeMaxOutputBytes`、`sandboxCodeAllowNetwork`、50 MiB 磁盘、每分钟 6 条命令）。成员命令通过 Linux Landlock 启动器（ABI 1–6）运行，启动器不可用时会被拒绝。所有者可以用 `@workspace/…` 访问挂载在 `/workspace` 的可选目录（`sandboxMountEnabled`）。新增 `sandbox_edit_file` 工具；所有者命令超时最长 600 秒。
- **媒体产物发送。** `sandbox_send_file` 现在通过 `ActionPort.sendMedia` 发送图表、图片、GIF、音频、视频、PDF 和 CSV 报告，按文件内容选择 `photo` / `animation` / `audio` / `video` / `document`（可选 `kind` 与 `caption`），通道没有原生支持时降级为文件发送。
- **入站 GIF 与文档。** 视觉模型现在接受 `image/gif`（`GIF87a` / `GIF89a`）。文本、代码、日志、CSV、JSON 和 Markdown 文档（UTF-8，每轮 ≤ 128 KiB，已脱敏）会作为不可信数据的摘录展示给模型，包括被回复消息里的文件。可以使用沙盒的调用者还会得到一份保存在自己工作区 `.inbox/<净化后的文件名>` 的副本（≤ 4 MiB，PDF 也可），脚本可以直接处理。
- **更丰富的格式规则。** `FORMAT_RULES` 现在会教模型使用 `||剧透||`、`<tg-time unix="…" format="…">`（平台不支持时显示为纯文本）、`:::details` 折叠块，以及原生的 `chat_react`、`chat_send_poll` 和 `sandbox_send_file` 工具。
- **Web 管理控制台。** RBAC 矩阵新增**代码**列。**系统 → 通用**新增沙盒面板：自由度预设、所有者超时（5–600 秒）、成员代码配额、仅所有者可用的 `/workspace` 挂载开关和工作区重置；`GET/PUT /api/settings` 暴露并校验全部字段。

### 变更

- `sandbox_send_file` 不再只限 UTF-8 文本：二进制文件会原样发送（文本仍会先脱敏）。所有者的沙盒文件现在位于 `<DATA_DIR>/sandbox/owner`，已有的工作区会在首次使用时自动迁移过去。

### 修复

- **系统 → 通用**里的沙盒部分丢失了表单状态而无法保存；现已围绕新的设置重建。

### 配置变更

- `compose.yaml`：

```diff
     volumes:
       - ./data:/data
+      # Optional owner workspace. Enable its owner-only mount toggle in Web Admin.
+      # - ./workspace:/workspace
```

- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.5
+TGSEEK_VERSION=v0.5.0
```

想使用可选的所有者工作区挂载的运维人员，取消注释第二行（并创建 `./workspace` 目录），然后在**系统 → 通用**里开启**挂载外部工作区**。不使用时无需任何操作。在选择“关闭”以外的预设之前，沙盒保持关闭。

## [v0.4.5] - 2026-12-09

### 新增

- **群消息置顶 / 取消置顶 / 一键解除全部置顶（`ChannelModeration.pin|unpin|unpinAll`、`mod_pin_message`）。** 在 `ChannelModeration` 契约中正式开放 `pin`、`unpin`、`unpinAll`，新增 `mod_pin_message` 群管工具（需要 `mod` 权限，支持 `action: "pin" | "unpin" | "unpin_all"`，回复消息时自动取 `ctx.turn.replyToMessageId`）。支持 Telegram / Discord / 飞书 / Slack / OneBot 的置顶与取消置顶，`channel-telegram` `v1.2.0` 同步新增 `unpinAll`（`unpinAllChatMessages`，`plugins` 子模块更新至 `c7da78e`）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.4
+TGSEEK_VERSION=v0.4.5
```

从 `v0.4.x` 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.5` 并执行 `docker compose pull && docker compose up -d`，随后在 **扩展 → 插件市场** 热升级 `channel-telegram` 至 `1.2.0` 即可使用「解除群组所有置顶」。

## [v0.4.4] - 2026-12-09

### 新增

- **管理后台直接配置备用模型。** 新增 `PUT /api/llm/fallback` 与 `POST /api/llm/fallback/refresh` 接口，并在 **模型 → 备用链路** 卡片增加「配置备用」抽屉（`FallbackDrawer.svelte`），支持在后台切换自动发现、手动指定模型（保存前先探测连通性）或关闭，以及一键立即探测。

### 修复

- **管理后台菜单与卡片对齐优化。** 将 **系统与安全** 下的「通用」移至第一个并设为默认标签页；对齐分区标题右侧操作组与双列并排卡片高度；居中权限矩阵表头，并隐藏矩阵单元格内冗余的复选框文字（保留无障碍标签）。
- **升级后旧前端缓存与技能安装兜底。** 为内嵌静态资源自动追加内容哈希 `/app.js?v=<hash>` 与 `/app.css?v=<hash>` 并附加 `Cache-Control: no-cache`，彻底避免升级后浏览器/反代命中旧前端；同时在 `InstallConfirmDrawer.svelte` 中对 `kind: "skill"` 增加直装分支兜底。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.3
+TGSEEK_VERSION=v0.4.4
```

从 `v0.4.x` 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.4` 并执行 `docker compose pull && docker compose up -d` 即可。

## [v0.4.3] - 2026-12-08

### 新增

- **用户头像/简介拉取与群管视觉审查（`ChannelDirectory.getUserProfile`、`mod_inspect_user`）。** 通道驱动现可实现 `getUserProfile(userId)` 返回昵称、用户名、简介与按需内存头像加载器（`InboundImage`，绝不暴露含 Bot Token 的链接）。具备 `mod` 权限的群管或主人可回复目标或传入 `user_id` 调用 `mod_inspect_user`，由视觉模型识别“点我加群 / 看我主页”等广告头像与简介。`channel-telegram` `v1.1.0` 已率先实现（`getChat` + `getUserProfilePhotos` + `getFile`）。
- **按群可选的入群视觉反广告（`profileCheckEnabled`）。** 在 **智能体与权限 → 权限与入群验证** 提供单群开关（存于 `verify_config_json`，无需数据库迁移，默认关闭）。开启后，新人入群或提交入群申请时自动用 `guard` 视觉模型检查头像与简介，高置信度广告号（`confidence >= 0.85`）直接拒签或踢出；报错或低置信度时自动放行进入常规验证。
- **平台无关的通用通道二维码绑定 UI（`awaiting_qr`）。** 任意通道驱动通过 `ctx.reportStatus({ state: "awaiting_qr", qr, qrStatus })` 上报状态后，管理后台通道卡片与抽屉自动渲染内联 SVG 二维码（`Qr.svelte`），并每 2.5 秒轮询状态直至绑定完成。
- **官方个人微信 ClawBot 通道插件（`channel-weixin`）**：发布至 `DejavuMoe/tgseek-plugins`（子模块更新至 `a806542`），基于腾讯官方 iLink Bot API（`ilinkai.weixin.qq.com`），支持后台免配置扫码绑定、HTTP 长轮询（`getupdates`）、`context_token` 回复、输入状态提示与 AES-128-ECB 加密图片。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.2
+TGSEEK_VERSION=v0.4.3
```

从 `v0.4.x` 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.3` 并执行 `docker compose pull && docker compose up -d`，随后在 **扩展 → 插件市场** 热升级 `channel-telegram` 至 `1.1.0`（或安装 `channel-weixin`）即可。

## [v0.4.2] - 2026-12-08

### 新增

- **`@tgseek/sdk` 可代理 WebSocket 门面（`ctx.ws.connect`）。** 通道插件现可通过 `ProxyRouter` 路由出站 WebSocket（遵循 `proxy`、`inherit`、`direct` 与 `permissions.network` 域名白名单，代理异常时失败即关闭）。`DejavuMoe/tgseek-plugins` 中全部 5 个长连接通道（`channel-discord`、`channel-slack`、`channel-feishu`、`channel-wecom`、`channel-onebot`）已优先接入 `ctx.ws` 并兼容旧版核心。
- **插件市场 `SKILL.md` 技能包一键安装。** `MarketplaceService` 与 **扩展 → 插件市场** 现支持 `kind: "skill"` 条目，带 SHA-256 校验与一键安装/更新至 `SkillManager`（新装默认关闭，更新保留原启用状态与作用域）。官方市场首批内置 4 个精选技能（`code-review`、`daily-briefing`、`log-triage`、`tech-translator`）。
- **可选仅所有者助手沙盒。** 新增默认关闭的 `sandbox_exec`、`sandbox_read_file`、`sandbox_write_file`、`sandbox_list_files` 工具，严格仅限已配对所有者在私聊调用（`system` 能力），限定于 `<DATA_DIR>/sandbox` 工作区，带最小环境变量、1–120 秒超时强杀、输出截断、路径/符号链接防护、强制隐私脱敏、管理后台配置开关（**系统与安全 → 通用**、`POST /api/sandbox/reset`）及运行时镜像内置 `git`/`curl`/`jq`。
- **真实平台验收脚本（`scripts/live-accept.ts` / `pnpm run accept:live`）。** 按需通过 `LIVE_*` 环境变量探测 Telegram、Discord、飞书 / Lark、Slack、OneBot v11、企业微信与 `/api/healthz`，未配置项自动跳过且绝不打印密钥。
- **企业微信官方通道插件（`channel-wecom`）**：发布至官方插件市场（`DejavuMoe/tgseek-plugins`，子模块更新至 `9de43a5`），同时支持智能机器人 WebSocket 长连接（`mode: "aibot"`，无需公网地址，支持 `aibot_respond_msg` 流式回复、模板卡片按钮、`aibot_send_msg` 主动推送与 AES-256-CBC 图片解密）以及自建应用加密 XML 回调 + REST API（`mode: "app"`）。

### 安全

- **跨重启持久化的 TOTP 防重放保护。** 最近接受的 30 秒 TOTP 步长现持久化至 `kv_settings`（`admin.totp_last_step`），进程重启后仍拒绝重放（关闭 TOTP 或执行 `--reset-admin` 时清除）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.1
+TGSEEK_VERSION=v0.4.2
```

从 `v0.4.0` / `v0.4.1` 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.2` 并执行 `docker compose pull && docker compose up -d` 即可。助手沙盒默认处于**关闭**状态，需在 **系统与安全 → 通用** 手动开启。

## [v0.4.1] - 2026-12-08

### 修复

- **通道实例凭据绑定与创建体验。** `DriverInfo`（`GET /api/channels` / `GET /api/channels/drivers`）现在从通道插件的 `permissions.secrets` 暴露 `secretKinds`。新建/编辑通道实例抽屉将「凭据（保险箱）」区域移至「实例设置」上方，`SecretBinder` 在线新建凭据时自动预填通道所需的保险箱类型（如 `telegram_bot_token`），支持自定义类型输入并对类型不匹配的已有凭据给出告警；同时修正保存顺序——新建并勾选「创建后立即启动」时先以停用状态创建实例、写入并授权凭据后再启动，编辑实例时先授权凭据再提交更新。
- **管理后台组件样式与布局统一。** 补齐「选择任务模板」（`.picker` / `.picker-item`）的卡片样式；修复 `.segmented` 分段开关宽度拉伸问题并统一悬停/聚焦/间距样式；增大相邻操作按钮与开关的间距避免粘黏；将主题色切换器从侧边栏左下角移入 **系统与安全 → 通用** 设置中。

### 文档

- 在 `README.md`、`README.zh-CN.md`、`docs/manual-test.md`、`docs/zh-CN/manual-test.md` 及官方插件市场仓库（`plugins` 子模块更新至 `6cc6e07`）中补充了通道实例凭据绑定与各平台所需保险箱 `kind` 说明。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.0
+TGSEEK_VERSION=v0.4.1
```

从 v0.4.0 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.1` 并执行 `docker compose pull && docker compose up -d` 即可。

## [v0.4.0] - 2026-12-08

### 新增

- **零配置启动。** 服务在没有任何通道和模型供应商的情况下也能启动，Web 管理后台始终开启。以前写在环境变量里的设置，现在都在后台里配置。
- **主密钥文件。** 首次启动生成 `<DATA_DIR>/.secret_key`（32 字节随机数的十六进制，权限 `0600`，原子写入）。保险箱、TOTP 密钥和会话签名各用一把 HKDF-SHA256 派生的子密钥。之后每次启动会收紧过宽的权限并告警。如果已有加密数据，而密钥文件缺失、损坏或来自别的实例，服务拒绝启动，不会生成新密钥。
- **首次启动的管理员设置。** 首次启动打印一次性的 `ADMIN_AUTH_TOKEN` 横幅（重启不再打印）。用它登录后只得到「仅限设置」的会话：在设置好用户名和密码之前，除 `/api/healthz`、`/api/auth/me`、`/api/auth/logout`、`/api/auth/totp/init`、`/api/auth/complete-setup` 外的所有接口都返回 `403 ADMIN_SETUP_REQUIRED`。
- **用户名 + 密码登录，可选 TOTP。** 零依赖的 RFC 6238 实现，带防重放和 8 个一次性恢复码；之后可通过 `POST /api/auth/password`、`/api/auth/totp/enable`、`/api/auth/totp/disable` 管理账户。
- **`--reset-admin`。** 打印新的一次性令牌，让所有会话下线，并要求重新完成设置；通道、凭据和聊天数据保留。
- **`GET /api/healthz`。** 无需登录的存活检查接口，返回 `{ ok, version, setupRequired }`；`--healthcheck` 和镜像的 `HEALTHCHECK` 都探测它。
- **主人配对。** 主人按通道实例绑定，使用后台签发的一次性配对码（10 分钟有效，按发送者限速），不再使用 `OWNER_TG_ID` 变量。
- **后台里的运行设置。** 限流、网页代理、直连权限、敏感值、公网 IP 检测、日志级别和高危 MCP 工具开关。限流、日志级别、敏感值、网页代理、直连权限、出站策略和高危 MCP 工具开关立即生效；公网 IP 检测在重启后生效。
- 新增真实进程启动测试（`test/boot.test.ts`），并重写容器冒烟测试，覆盖首次启动、密钥文件、强制设置、重启和 `--reset-admin`。
- **运行时插件引擎。** 插件是在服务运行中安装的 ES 模块文件，保存为 `<DATA_DIR>/plugins/<id>/<sha256>.mjs`，旁边是它的 `manifest.json`。插件与核心共用同一份 `@tgseek/sdk`、`cordis` 和 `zod`。安装、启用、停用、改配置、升级和卸载都不需要重新构建或重启；新安装的插件一律处于停用状态。升级后启动失败会恢复到上一个版本。
- **插件 SDK v2。** `definePlugin`（含 `risk`、`category`、`permissions`、`configSchema`）、`defineTool`、`definePlaybook` 和 `defineChannelDriver`。通道驱动插件负责接入一个聊天平台；管理员可以为它创建任意多个实例，每个实例有自己的 id、设置、凭据和代理模式（`inherit`、`direct`、`proxy`）。详见 [plugin-sdk.md](plugin-sdk.md)。
- **权限审阅与批准。** 每个插件声明一个风险等级（`safe`、`standard`、`elevated`）和六类权限：`channel`、`tools`、`storage`、`network`、`secrets`、`automation`。安装前后台会显示这些权限，以及升级新增的内容。首次安装、新增权限或提高等级的升级、降级，都需要管理员批准所审阅的内容；其他升级直接生效。超出已批准权限的调用会被拒绝。
- **SHA-256 校验。** 插件文件在写入前与预期的 SHA-256 核对，每次启动时再核对一次；磁盘上被改动过的文件不会被加载。
- **插件商店 v2。** 插件商店在线读取 `DejavuMoe/tgseek-plugins` 的 `master` 分支上的官方索引，以及管理员添加的市场源。也可以用两个 HTTPS 直链，或上传 `manifest.json` 和 `.mjs` 文件来安装。下载遵守网页代理和 SSRF 规则。
- **插件 REST API。** `GET /api/plugins`、`POST /api/plugins/preview|install|upload`、`GET|POST /api/plugins/:id/upgrade`、`POST /api/plugins/:id/enable|disable|reload`、`PUT /api/plugins/:id/config`、`DELETE /api/plugins/:id`；`GET /api/marketplace`、`POST /api/marketplace/preview|install|sources`、`PATCH|DELETE /api/marketplace/sources/:id`。
- **多实例通道管理。** 每个已安装的通道驱动都可以同时运行任意多个实例。实例在后台创建、修改、启动、停止、重启和删除（`/api/channels`、`/api/channels/drivers`、`/api/channels/validate`、`/api/channels/:id`、`/api/channels/:id/status`、`/api/channels/:id/start|stop|restart`）；设置在保存前按驱动的结构校验，每个实例都显示实时状态。
- **统一的通道入口。** 平台通过管理后台监听端口上的 `/webhooks/channel/<instanceId>`（包括子路径）和 `/ws/channel/<instanceId>`（WebSocket，例如 OneBot v11 反向 WS）访问实例。这些路由没有管理员会话，由驱动自行验证每个请求。驱动只能为自己的实例向核心送入事件，也只能看到自己聊天里的按钮令牌和待完成的入群验证。
- **三层人设。** 人设分为「身份与风格」「行为规则」「主人偏好」三层，在后台编辑（`GET|PUT /api/agent/persona`、`POST /api/agent/persona/reset`）。任意会话都可以覆盖其中几层（`/api/agent/persona/scopes/:scopeKey`）。主人仍可在私聊里修改；说「记住我喜欢……」会在主人偏好里加一行。
- **技能（`SKILL.md`）。** 技能是带简短 frontmatter（`name`、`description`，可选 `triggers`、`scopes`）的 Markdown 文件，可以在后台直接编写、从 HTTPS 链接导入（导入后默认关闭），或放进 `<DATA_DIR>/skills/<id>/SKILL.md`。每个技能可以全局开启，也可以只对选定的会话开启。机器人只看到适用技能的简短列表，需要时用只读工具 `skill_read` 读取全文。技能不会授予任何权限。接口：`/api/skills/*`。
- **stdio 与旧版 SSE 的 MCP。** 除 Streamable HTTP 外，MCP 服务还可以作为本地子进程运行（`bunx`、`npx`、`uvx`、`bun`、`node`、`uv`、`python3`；不经过 shell 启动，工作目录 `<DATA_DIR>/mcp-work/<id>`，只带最小环境变量和授权给 `mcp:<id>` 的保险箱密钥），或使用旧版 HTTP+SSE 传输。每个工具都有独立的启用、写入和破坏性开关（`PUT /api/mcp/servers/:id/tools/:tool`）。
- **无需重启的出站路由。** 保存网页代理后立即生效。每类流量有自己的策略（`inherit`、`proxy` 或 `direct`）：网页与插件、模型供应商（默认直连，可按供应商覆盖）、通道（可按实例覆盖）。代理缺失或故障时，本该走代理的流量会被拒绝，绝不改为直连。`GET /api/proxy/status` 显示当前状态，不含凭据。
- **实时日志。** `GET /api/logs/recent` 返回最近 500 行（已脱敏）日志，`GET /api/logs/stream` 以 Server-Sent Events 推送新日志，可按级别和模块过滤。
- **模型试运行。** `POST /api/playground/run` 用某个模型槽位或「供应商 + 模型」带上人设、技能列表和模拟工具试运行，返回回答、工具调用、token 用量和耗时。不会向任何聊天发送内容。
- **Web 管理后台重新设计（M5）。** 后台重做为「仪表盘 + 抽屉」，覆盖 v0.4.0 的全部接口，分为 7 个区域：概览、通道、模型、智能体与权限、扩展、自动化、系统与安全。仍是一个自包含、零 CDN、符合 CSP 的单文件包。
  - **品牌与外观。** 中性的枢纽图形标志和网站图标；浅色、深色或跟随系统，以及 6 种强调色（蓝、翡翠、紫、琥珀、玫红、石板），可在侧边栏和「通用」设置里切换，保存在浏览器里。
  - **中英文。** 侧边栏以及登录、设置页都有一键语言切换；所有文案都已翻译，任一语言缺少词条时 `test/web-admin-i18n.test.ts` 会让构建失败。
  - **首次引导。** 先用一次性的 `ADMIN_AUTH_TOKEN` 登录，再走设置向导：用户名、密码、可选的验证器（内联 SVG 二维码，无依赖的编码器 `web-admin/src/lib/qr.ts`）和 8 个恢复码。
  - **概览。** 首次运行清单、通道健康、24 小时与 7 天用量、任务和关键数字；每个页面底部都有可折叠的实时日志终端（级别与模块过滤、搜索、暂停、复制、下载）。
  - **通道。** 按平台分组的实例、按驱动结构生成的设置表单、把密钥字段绑定到保险箱凭据、每个实例的代理模式、Webhook 与 WebSocket 地址、生命周期按钮，以及主人配对（带倒计时的一次性配对码）、手动绑定和撤销。
  - **智能体与权限。** 人设分层与按会话覆盖、技能（编写、导入、开关）、记忆与摘要，以及面向所有人、群管理员和指定用户的授权矩阵，外加每个会话的入群验证设置。
  - **扩展。** 插件商店、已安装插件（生命周期状态、权限、设置）和各种传输方式的 MCP 服务，每个工具都有启用、写入、高危三个开关。
  - **自动化。** 带状态过滤的任务列表、立即运行、试跑、运行记录与基线重置，以及用插件模板创建任务的向导。
  - **系统与安全。** 账户（改密码、管理验证器）、只写的凭据保险箱（可授权给 `channel:*`、`plugin:*`、`mcp:*`、`template:*`、`tool:*`）、网络出口（代理、分域路由和自检）、限流、日志级别、隐私打码，以及模型试验场。
- `POST /api/owners` 在后台按平台用户 ID 直接绑定主人（`{ instanceId, userId, displayName? }`），可替代配对码。
- `PUT /api/chats/:scopeKey/verification` 修改某个会话的入群验证（`enabled`、`timeoutSec`，10 到 3600）；`GET /api/chats` 现在会返回 `verifyEnabled` 和 `verifyTimeoutSec`。
- **官方通道插件**上架插件市场（`DejavuMoe/tgseek-plugins`，`master`）：`channel-telegram`（长轮询或 Webhook，流式草稿）、`channel-discord`（Gateway 或 Interactions）、`channel-feishu`（飞书 / Lark 长连接或 Webhook，CardKit）、`channel-slack`（Socket Mode 或 Events API）和 `channel-onebot`（OneBot v11 正向 WebSocket、反向 WebSocket 或 HTTP POST，适配 NapCat、Lagrange、LLOneBot 和 go-cqhttp）。平台缺少某项功能时，插件会如实说明并使用最接近的替代方式：QQ 上入群验证用编号作答，Slack 和飞书用隐藏或撤回消息代替禁言。
- **按 SDK v2 重建的功能插件：** `chat-notes`、`web-toolkit`、`github-watch`、`http-json-watch`、`release-watch` 和 `rss-watch`。
- **端到端测试**（`test/e2e-v040.test.ts`）：一个真实的 tgseek 进程，从零配置开始，经过令牌、密码 + TOTP 设置、第二因素登录、上传并批准官方 OneBot v11 插件包（`test/fixtures/channel-onebot`）、通道实例、签名 Webhook、所有者配对、模拟模型的回复送达会话、技能、试验场、已脱敏的最近日志，直到 `SIGTERM` 干净退出。
- **容器冒烟测试**（`scripts/smoke.sh`）现在会绑定 TOTP，跨重启检查仅密码、错误验证码、恢复码和 TOTP 登录，并核对加固后的运行时：uid / gid `10001`、只读根文件系统、`CapDrop ALL`、`no-new-privileges`、无有效能力集、PID 1，以及没有镜像之外的环境变量。

### 变更

- 容器镜像改为 `debian:13-slim`（多架构 `linux/amd64`、`linux/arm64`），运行 Bun 运行时产物（`bun run /app/dist/index.js`），不再是 distroless 中的单文件编译二进制。镜像内置 `bun`/`bunx`、`node`/`npx` 与 `uv`/`uvx`，stdio MCP 服务器开箱即用；以非 root 用户 `tgseek`（`uid`/`gid` `10001`）运行。
- `pnpm run build` 在 `./dist` 生成 Bun 产物（`bun build --target=bun`），不再编译可执行文件。
- **发布产物。** GitHub Release 附带 `tgseek-<tag>-bundle.tar.gz`（运行时产物，含 `package.json`、锁文件、生产 `node_modules`、`README.md`、`LICENSE`、`NOTICE` 和 `.env.example`；用 `bun run dist/index.js` 运行）与 `SHA256SUMS`，不再提供按平台编译的二进制。CI 测试任务也会检查运行时产物能否构建。
- `compose.yaml` 默认在 `127.0.0.1:8787` 发布 Web 管理控制台端口。
- **环境变量。** 服务只读取 `TZ`（默认 `Asia/Shanghai`）、`ADMIN_WEB_BIND`（`0.0.0.0`）、`ADMIN_WEB_PORT`（`8787`）、`ADMIN_WEB_TRUST_PROXY_BIND`（`true`）和内部使用的 `DATA_DIR`（`/data`），其他变量一律忽略。
- **数据库。** 全新的 `v1` 结构保存在 `<DATA_DIR>/tgseek.sqlite`，取代 `bot.sqlite`（`v11`）。ID 均为 TEXT，会话以 `scope_key`（`<instanceId>:<chat|channel|dm>:<chatId>` 或 `global`）区分，同一个用户 ID 在另一个通道实例上不代表同一个人。
- **与平台无关的核心。** 对话、群管、入群验证、摘要、定时任务和工具都经由核心的 `ActionPort` 调用 `ChannelPort`；聊天平台以通道插件接入。运行时依赖减少为 `zod`、`croner`、`cordis`。
- **凭据。** 保险箱凭据只交给指名的使用方（`channel:<instanceId>`、`plugin:<id>`、`mcp:<id>`、`template:<id>`、`tool:<name>`）；通配符只覆盖模板。
- 没有配置 guard 模型时，入群验证题库不再调用模型，直接使用本地题目；配置好模型后立即开始使用。
- **插件风险等级**改为 `safe`、`standard` 和 `elevated`。
- **默认人设。** 默认是一个直接、朴素、用用户的语言回答的助手；「本鲸」角色、随机语气和默认唤醒词都已移除。新群没有唤醒词：除非添加了唤醒词，机器人只在被 @ 或被回复时回答。
- **模型供应商默认直连。** 如需经网页代理访问，可在 `llm` 出站策略里统一设置，或按供应商单独设置。
- 管理 API 的请求体超过 64 KiB（插件上传约为 8 MiB）时返回 `413`，分块传输的请求体返回 `411`。
- 后台的哈希路由改为 `#/dashboard`、`#/channels`、`#/models`、`#/agent`、`#/extensions`、`#/automation`、`#/system`；旧地址（`#/status`、`#/plugins`、`#/permissions`、`#/memory`）会自动跳转。

### 移除

- 可选的 `tgseek-sandbox` MCP 旁路容器（`sandbox/`）及其 Compose 服务和 `sandbox` 网络。
- 内置的 Telegram 适配层（`src/bot/`、`channel-telegram` 插件）以及 `grammy` / `@grammyjs/auto-retry` 依赖。Telegram 现在是插件市场中的 `channel-telegram` 插件。
- 单文件编译的发布归档（`tgseek-<tag>-linux-<arch>.tar.gz`）；请使用容器镜像或运行时产物归档。
- v0.3.x 的全部环境变量：`TG_BOT_TOKEN`、`OWNER_TG_ID`、`TG_API_ROOT`、`LLM_*`、`OPENCODE_GO_*`、`RATE_LIMIT_*`、`LOG_LEVEL`、`WEB_PROXY`、`WEB_DIRECT_ACCESS`、`SENSITIVE_VALUES`、`DETECT_PUBLIC_IP`、`SECRET_ENCRYPTION_KEY`、`ADMIN_WEB_ENABLED`、`ADMIN_AUTH_TOKEN`、`ADMIN_PASSWORD_HASH`。
- `/data/.heartbeat` 文件、贴纸包功能，以及旧冒烟测试使用的 Telegram 模拟上游。
- 编译期扩展插件（`src/plugins/extensions.ts`）、声明式 JSON 插件和独立模板（`src/declarative/`）、`/api/templates/*` 路由、`POST /api/plugins/import`、`GET /api/plugins/:id/export` 和 `POST /api/plugins/:id/toggle`。插件现在是运行时安装的文件，任务模板由插件提供。
- `dangerous` 插件等级和 `shell-exec` 示例插件。
- `GET|PUT /api/persona`（由 `/api/agent/persona` 取代），以及 M2 的通道 Webhook 路径 `/hooks/<instanceId>` 和 `/hooks/<instanceId>/ws`（由 `/webhooks/channel/<instanceId>` 和 `/ws/channel/<instanceId>` 取代）。

### 破坏性变更

- v0.4.0 与旧版完全不兼容：不读取也不迁移 v0.3.x 的 `.env` 设置、`bot.sqlite` 数据库和插件。请从属主为 `10001:10001` 的空 `./data` 开始。
- 核心不再内置任何聊天平台。必须先从插件市场安装通道插件并创建实例，机器人才能对话；`TG_BOT_TOKEN` 和 `OWNER_TG_ID` 已移除，所有者按实例配对。
- 凭据用 `<DATA_DIR>/.secret_key` 加密，不再使用 `SECRET_ENCRYPTION_KEY`；丢失密钥文件后数据库将无法读取。
- Web 管理后台不能再关闭，并使用独立账户（用户名、密码、可选 TOTP）；不再读取 `ADMIN_AUTH_TOKEN` 和 `ADMIN_PASSWORD_HASH`。
- 插件是带权限清单的运行时 ES 模块包；编译期扩展、声明式 JSON 插件和 `dangerous` 等级都已移除。官方插件要求核心版本不低于 `0.4.0`。
- 镜像在 `debian:13-slim` 上以 `10001:10001` 运行 `bun run /app/dist/index.js`（以前是 distroless 上以 `65532` 运行 `/app/tgseek`）；调用 `/app/tgseek` 的脚本需要修改，`./data` 的属主必须是 `10001:10001`。

### 修复

- 私聊中模型调用失败时会如实告知对方。此前只要开始过流式预览，失败提示就会被吞掉。

### 配置变更

- `compose.yaml`：默认在宿主机回环地址发布 Web 管理端口；移除已注释的 `tgseek-sandbox` 服务和 `sandbox` 网络。
- `.env.example`：精简为五项（`TZ`、`ADMIN_WEB_BIND`、`ADMIN_WEB_PORT`、`ADMIN_WEB_TRUST_PROXY_BIND`、`TGSEEK_VERSION`），其余设置均在 Web 管理控制台中配置。

```diff
-# tgseek environment template — see README.md for full documentation.
-# Required
-TG_BOT_TOKEN=
-OWNER_TG_ID=
-# First-boot LLM seed (choose Option A or Option B; editable at runtime afterwards)
-# Option A: generic (presets: opencode-go, openai, openai-responses, anthropic, gemini, openrouter, deepseek, xai, groq, ollama)
-LLM_PRESET=opencode-go
-LLM_API_KEY=
-LLM_DEFAULT_MODEL=
-# LLM_PROVIDER_ID=
-# LLM_PROTOCOL=openai
-# LLM_BASE_URL=
-# Option B: OpenCode Go shortcut (mutually exclusive with Option A)
-# OPENCODE_GO_API_KEY=
-# OPENCODE_GO_DEFAULT_MODEL=
-# OPENCODE_GO_PROTOCOL=openai
-# OPENCODE_GO_BASE_URL=
-# Runtime defaults (uncomment to override)
-# TZ=Asia/Shanghai
-# LOG_LEVEL=info
-# DATA_DIR=/data
-# TG_API_ROOT=https://api.telegram.org
-# RATE_LIMIT_CHAT_PER_MIN=20
-# RATE_LIMIT_USER_PER_MIN=8
-# Outbound web proxy & privacy (uncomment to override)
-# WEB_PROXY=socks5h://warpsocks:1080
-# WEB_DIRECT_ACCESS=owner
-# SENSITIVE_VALUES=
-# DETECT_PUBLIC_IP=true
-# Secrets Vault master key (optional; generate with: openssl rand -hex 32)
-# SECRET_ENCRYPTION_KEY=
-# Embedded Web Admin Console (optional; uncomment to enable in Docker, choose ONE auth method)
-# ADMIN_WEB_ENABLED=true
-# ADMIN_WEB_BIND=0.0.0.0
-# ADMIN_WEB_PORT=8787
-# ADMIN_WEB_TRUST_PROXY_BIND=true
-# Option 1: static token (e.g. openssl rand -hex 24)
-# ADMIN_AUTH_TOKEN=
-# Option 2: password hash (Bun.password.hash; mutually exclusive with ADMIN_AUTH_TOKEN)
-# ADMIN_PASSWORD_HASH=
-# Docker Compose image tag (defaults to latest)
-# TGSEEK_VERSION=v0.3.3
+# tgseek environment template. Everything else is configured in the Web Admin Console.
+TZ=Asia/Shanghai
+ADMIN_WEB_BIND=0.0.0.0
+ADMIN_WEB_PORT=8787
+ADMIN_WEB_TRUST_PROXY_BIND=true
+TGSEEK_VERSION=v0.4.0
```

```diff
+    # Web Admin Console, published on host loopback only. Behind a reverse proxy
+    # on the same host, point it at 127.0.0.1:8787. Never publish it on 0.0.0.0
+    # without a TLS-terminating, authenticated proxy in front.
+    ports:
+      - "127.0.0.1:8787:8787"
-    # Optional: Web Admin Console (loopback only; pair with ADMIN_WEB_* in .env)
-    # ports:
-    #   - "127.0.0.1:8787:8787"
-    # Optional: uncomment both entries when enabling tgseek-sandbox below
-    # networks:
-    #   - default
-    #   - sandbox
-  # Optional MCP sandbox. Set SANDBOX_AUTH_TOKEN in the Compose environment.
-  # tgseek-sandbox:
-  #   build:
-  #     context: .
-  #     dockerfile: sandbox/Dockerfile
-  #   restart: unless-stopped
-  #   init: true
-  #   environment:
-  #     SANDBOX_AUTH_TOKEN: ${SANDBOX_AUTH_TOKEN:?set SANDBOX_AUTH_TOKEN}
-  #   read_only: true
-  #   tmpfs:
-  #     - /tmp:size=64m
-  #   cap_drop: [ALL]
-  #   security_opt: [no-new-privileges:true]
-  #   mem_limit: 256m
-  #   cpus: 1.0
-  #   pids_limit: 64
-  #   networks:
-  #     - sandbox
-# networks:
-#   sandbox:
-#     internal: true
-  # Optional: Cloudflare WARP SOCKS5 proxy for outbound web fetches (set WEB_PROXY=socks5h://warpsocks:1080)
+  # Optional: Cloudflare WARP SOCKS5 proxy for outbound web fetches (set the web proxy to socks5h://warpsocks:1080 in the Web Admin Console)
```

### 升级说明

- v0.4.0 不迁移 v0.3.x 的配置或数据库。请使用全新的 `./data` 目录，并将其属主设为 `10001:10001`（`sudo chown -R 10001:10001 ./data`）。
- 从首次启动的日志（`docker compose logs tgseek`）里读取一次性的 `ADMIN_AUTH_TOKEN`，在后台完成管理员设置。错过了就运行 `docker compose exec tgseek bun run /app/dist/index.js --reset-admin`。
- 备份时把 `./data/.secret_key` 和 `./data/tgseek.sqlite` 一起备份：没有密钥文件，数据库无法读取。
- 在 **扩展 → 插件市场** 安装一个通道插件（例如 `channel-telegram`），在 **通道** 中创建实例，再用一次性配对码绑定你的所有者账号。
- 已安装的插件保存在 `./data/plugins`，备份时请包含这个目录。为 v0.3.x 编写的插件（编译期扩展和声明式 JSON 包）无法加载，请从插件商店或通过上传安装 v2 插件。
- 从 `.env` 中删除 v0.3.x 的变量，它们已不再生效。模型供应商、限流和网页代理都在后台里设置。

## [v0.3.3] - 2026-12-08

### 新增

- `web_fetch_clean` 返回公开 HTML 网页和 X/Twitter 帖子的图片链接。只读工具 `web_inspect_images` 每次最多下载四张图片，并通过四种协议传给支持视觉的模型。
- 纯数据驱动的 JSON 声明式插件与独立任务模板引擎（持久化于 `/data/plugins/` 与 `/data/templates/`），内置只读内核原语（`http-json`、`rss-feed`、`github-security`、`github-releases`、`kv-notes`、`http-get-json`、`time-format`、`json-extract`）。
- 默认启用远程 JSON 插件商店（内置 `DejavuMoe/tgseek-plugins` 官方源，支持自定义第三方 HTTPS 源），安装前校验 SHA-256 与核心版本兼容性，管理后台支持一键安装、升级、导入导出与数据卷卸载删除。
- Web Admin 支持连接由所有者配置的 Streamable HTTP MCP 服务。每个服务独立配置能力与作用域，写工具逐项启用，保险箱按 `mcp:<id>` 授权。可选 `tgseek-sandbox` 沙箱 sidecar 在 Landlock ABI 3+ 隔离的临时目录中运行 Python 和 Bash（剥离环境变量，15 秒硬超时）。

### 变更

- Telegram 与网页图片共用单轮八张、单张 4 MB 的上限，图片仅在内存中处理。
- 管理后台换上重新设计的鲸鱼标志，内嵌 `/favicon.svg`，并将 `/favicon.ico` 请求永久重定向到 SVG。
- 凭据保险箱可搜索已有使用方（含商店未安装插件与 MCP 服务提示），也可输入自定义标识。
- 手动深度合并可复核未达夜间整理阈值的会话。任一会话有至少 15 条待复核记忆时，后台显示警示。
- 编译期扩展清单迁至 `src/plugins/extensions.ts`，主仓 `plugins/` 目录预留给官方 `DejavuMoe/tgseek-plugins` 子模块。
- 管理后台用统一设计的 `FilePicker` 拖放选择器替换浏览器原生文件输入框，并在插件安装确认页完整展示 64 位 SHA-256 指纹与一键复制按钮。

### 修复

- 管理后台状态卡使用等宽数字对齐数值，把状态点移到标签旁。模型用量在缓存 Token 数旁显示命中率。
- 商店筛选与目录分类对齐，凭据保险箱为声明式工具提示插件级授权。JSON 导入请求超限时，管理后台提示使用 HTTPS 直链。
- 模型槽位超时按整秒输入，最少一秒。聊天详情内容滚动时，标签栏保持高度。

### 配置变更

- `compose.yaml`：新增可选 MCP sidecar 和私有网络。启用注释中的服务和两处网络配置，在 Compose 环境提供 `SANDBOX_AUTH_TOKEN`，并在保险箱为 MCP 服务绑定同一令牌。
- `.env.example`：只有注释里的镜像标签示例改为本版本，没有新增、删除或改名任何配置项。

```diff
-# TGSEEK_VERSION=v0.3.2
+# TGSEEK_VERSION=v0.3.3
```

```diff
+    # Optional: uncomment both entries when enabling tgseek-sandbox below
+    # networks:
+    #   - default
+    #   - sandbox

+  # Optional MCP sandbox. Set SANDBOX_AUTH_TOKEN in the Compose environment.
+  # tgseek-sandbox:
+  #   build:
+  #     context: .
+  #     dockerfile: sandbox/Dockerfile
+  #   restart: unless-stopped
+  #   init: true
+  #   environment:
+  #     SANDBOX_AUTH_TOKEN: ${SANDBOX_AUTH_TOKEN:?set SANDBOX_AUTH_TOKEN}
+  #   read_only: true
+  #   tmpfs:
+  #     - /tmp:size=64m
+  #   cap_drop: [ALL]
+  #   security_opt: [no-new-privileges:true]
+  #   mem_limit: 256m
+  #   cpus: 1.0
+  #   pids_limit: 64
+  #   networks:
+  #     - sandbox
+
+# networks:
+#   sandbox:
+#     internal: true
```
## [v0.3.2] - 2026-12-08

### 新增

- **扩充 `examples/plugins/` 示例目录**：除 `chat-notes` 外，仓库现在还提供 `github-watch`、`http-json-watch`、`web-toolkit`（安全的 JSON 与时区工具）和 `shell-exec`（`risk: "dangerous"`，默认关闭，只有设置 `TGSEEK_ALLOW_DANGEROUS_PLUGINS=true` 才会加载；仅限主人私聊 + `system` 权限；带审计日志；检测到 Distroless 无 shell 环境时拒绝运行）。
- **插件风险等级**：`definePlugin` 支持 `risk: "safe" | "elevated" | "dangerous"`；插件页为每个插件显示风险徽标。
- **插件生命周期与热重载**：七种生命周期状态（`registered` / `mounting` / `active` / `reloading` / `draining` / `disabled` / `error`）、每个插件的 `generation` 计数，以及 `POST /api/plugins/:id/reload`。
- **通用凭据保险箱（Schema v12）**：新增加法迁移 `v12`，增加 `secrets.policy_json` 字段和 `consolidation_runs` 表。凭据可以是任意类型（`api_key`、`bearer_token`、`github_pat`、`header_token`、`basic_auth`、`webhook_secret`、`custom`），并带有 `description`、`headerHint` 和 `bindings`。使用者按 `template:`、`plugin:`、`tool:` 划定范围。只改元数据时无需重新输入明文。`GET /api/secrets/consumers` 列出可授权的使用者，并附带最新的 GitHub PAT 指引。
- **已退群聊天清理**：`POST /api/chats/:chatId/purge` 对机器人已离开的聊天原子地清理所选数据（或全部数据）。
- **手动整理记忆**：`GET /api/memories/scopes`、`POST /api/memories/consolidate` 和 `GET /api/memories/consolidation/:runId`。
- **权限与成员 API**：`GET /api/permissions`、`PUT /api/permissions/grant`（角色预设 `viewer` / `moderator` / `automation` / `admin` 或自定义能力，原子替换）、`DELETE /api/permissions/revoke`，以及显示每项授权来源的有效权限预览。
- **管理后台：统一界面，不再使用浏览器原生控件**：自定义 `Select.svelte` 和 `Checkbox.svelte` 取代所有原生 `<select>`、复选框和单选框（由静态测试强制）；新增顶级「权限」页面；已退群清理抽屉和手动整理卡片；带 GitHub PAT 分步指引的通用凭据保险箱抽屉；升级后的插件中心，带风险徽标、七种生命周期状态和实时热重载。

### 变更

- **核心不再内置功能插件**：`github-watch` 和 `http-json-watch` 从 `src/plugins/` 移到 `examples/plugins/`，成为普通的 `@tgseek/sdk` 扩展；移除 `watch-provider.ts`。核心只内置 `channel-telegram` 和 `web-admin`。
- 数据库 Schema 升级到 **v12**（仅加法迁移，见上）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：只有注释里的镜像标签示例改为本版本，没有新增、删除或改名任何配置项。

```diff
-# TGSEEK_VERSION=v0.3.1
+# TGSEEK_VERSION=v0.3.2
```

### 升级说明

- 启动时自动执行加法数据库迁移 `v11` → `v12`（新增 `secrets.policy_json` 与 `consolidation_runs` 表）。
- 原有 `github-security-watch` / `http-json-watch` 定时任务、历史记录与基线均完整保留；在对应示例插件重新编入 `plugins/index.ts` 并启用前，任务会安全处于 `blocked` 状态。

## [v0.3.1] - 2026-12-08

### 变更

- **可插拔 Cordis 监控插件**：移除聚合插件 `playbooks-builtin` 与 `BUILTIN_PLAYBOOKS`，核心启动默认零硬编码模板。`github-security-watch`（`github-watch`）与 `http-json-watch`（`http-json-watch`）拆为独立可热重载的 Cordis 插件，透明兼容旧 `playbooks-builtin` 配置；停用时排空在途运行并将依赖任务标为 `blocked`（不计失败、重新启用自动恢复）；同时隔离 SDK 扩展模板回调（凭据强制 `byOwner` 校验、预览使用只读存储）。
- **GitHub 巡检 PAT 与检查项**：新增 `checks` 检查项多选（`issues-prs`、`dependabot`、`code-scanning`、`secret-scanning`、`notifications`）并将 `secretName` 改为可选（纯公开仓库巡检无需 PAT）。细粒度 PAT 默认跳过不支持的通知接口防止自动暂停，经典 PAT 通知按 `per_page=50` 完整分页，403 限流立即停止扇出，权限不足聚合为单条可执行诊断并保护 `task_states` 基线。
- **管理后台新增「插件与模板」页**：顶级导航新页面按核心插件、内置分发插件和扩展插件分组列出所有 Cordis 插件，显示实时状态（运行中 / 已停用 / 错误）、热启停开关、实时注册内容（工具、任务模板、后台循环），以及插件停用时也能使用的配置编辑。已注册的模板按提供它的插件分组，可直接「创建任务」；没有启用任何模板插件时，空状态会说明核心不内置硬编码模板。插件卡片从「系统」移到这里，「系统」只保留凭据保险箱。
- **管理后台「自动化」只管定时任务**：状态标记按 `effectiveStatus` 显示（已调度 / 已暂停 / 已阻塞）。模板插件停用时任务显示「插件未启用」，并提示插件重新启用后自动恢复调度；此时运行和试跑不可用（409 会给出说明）。「编辑参数」以编辑模式打开模板表单，通过 `PATCH /api/jobs/:id` 保存，任务 ID、计划、发送目标和运行记录保持不变。
- **管理后台模板表单**：带 `choices` 的字段（GitHub 巡检的 `checks`）显示为带中文说明的多选框（清空时显式保存 `[]`）；可选凭据可以留空，只巡检公开数据。
- **管理后台凭据与记忆**：凭据保险箱会保留并标出当前已停用的模板或插件的授权；记忆列表显示每晚整理产生的「已自动整理」/「合并自旧记忆」标记。
- **群里多人同时召唤**：多位成员同时 @ 机器人时并发回复，不再在整个群里排成一队。对话按「发言人（和话题）」分车道：同一成员连发的消息仍按顺序处理，刷屏的成员只会丢弃自己多出来的消息，也不会耗尽整个群共用的限流额度。群里每位发言人使用不透明的上游会话 key（短哈希，不含 Telegram 用户 ID 原文）；「正在输入…」按话题引用计数，并且只在对话拿到全局并发名额后才开始；停机时被中止的排队对话不再发送占位消息。
- **更自然的默认人设与主人感知**：默认人设避开套路化的 AI 腔，主人的全局规则作为最高优先级的 System 第 1 层指令发送，机器人在主人私聊里清楚自己拥有哪些管理能力。
- **自然的 Markdown 回复**：`FORMAT_RULES` 让模型直接写 Markdown（折叠内容用 `:::details 标题` … `:::`，折叠块里的 Markdown 也能正常渲染）。Web 推送和摘要也可以使用 Markdown；Web 推送的链接在 Markdown 编译之后再按订阅源白名单检查，摘要里的 `msg:` 引用同时支持 HTML 链接和 Markdown 链接。
- **精简贴纸提示词**：提示词里的贴纸列表从 120 个缩减为 32 个，已标注的贴纸优先。

### 修复

- Web 推送输出中未在白名单里的 Markdown 链接（`[文字](https://…)`）现在和未在白名单里的 HTML 链接一样被去掉。
- `Semaphore` 不再让新来的任务抢走已被唤醒的等待者的名额，全局并发上限不会被突破。
- `<s125/>` 这类贴纸简写现在会被去掉，不再泄露到回复里；波浪线围栏、双反引号行内代码和 `href` 属性里的标签保持原样，代码里的空白不被改动，标签匹配也不再因超长空白产生回溯。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：只有注释里的镜像标签示例改为本版本，没有新增、删除或改名任何配置项。

```diff
-# TGSEEK_VERSION=v0.3.0
+# TGSEEK_VERSION=v0.3.1
```

### 升级说明

- 可从 `v0.3.0` 直接原地升级（数据库 Schema 仍为 `v11`）。已有的 `playbooks-builtin` 配置以及 `github-security-watch` / `http-json-watch` 定时任务均平滑兼容，无需重建。

## [v0.3.0] - 2026-12-08

### 新增

- **任务模板**：Playbook 现在声明模板元数据（`setup`：默认时间、所需凭据、表单字段）。`job_manage action=templates` 让模型知道有哪些模板、需要什么、凭据是否就绪，用户说「帮我启用 GitHub 巡检」时会得到具体的下一步，而不是「这个任务从未创建过」。
- **模板接口**：`GET /api/playbooks` 现在返回每个模板的参数字段、候选凭据和就绪状态；`POST /api/jobs` 以主人身份从模板创建 Playbook 任务，参数、凭据、cron 最小间隔和任务上限的校验与对话工具一致。
- **管理后台从模板创建任务**：自动化 → 任务模板显示就绪状态，并提供「创建任务」表单（发送目标、cron、自动生成的参数、已授权凭据下拉），对应 `POST /api/jobs`。
- **编译期插件 SDK（Schema v11）**：开发者可以把工具、任务模板、后台循环和按会话隔离的存储写成扩展插件，编译进二进制。插件放在 `plugins/<id>/`，在 `plugins/index.ts` 里登记，只能导入 `@tgseek/sdk`，并且和内置代码一样受 RBAC、作用域隔离、只读出站和只写凭据保险箱的约束。增量迁移 `v11` 新增 `plugin_kv`。指南：[docs/zh-CN/plugin-sdk.md](plugin-sdk.md)；有测试的示例：`examples/plugins/chat-notes`。
- **管理后台的扩展插件**：系统 → 扩展插件列出每个插件的版本、它注册了什么以及启动失败的原因，提供开关和 JSON 配置编辑。凭据抽屉可以把凭据授权给插件（`plugin:<id>`），插件提供的任务模板出现在自动化 → 任务模板里，并标明插件名。

### 变更

- `job_manage create kind=playbook`：主人只有一条已授权凭据时自动绑定，没给时间时使用模板的默认时间。
- 凭据抽屉会按勾选的模板自动填写凭据类型。
- Playbook 参数错误提示改为 `参数无效：…`（原为 `playbookParams 无效：…`）。
- 管理后台修改插件失败时会说明原因：配置不符合要求返回 `400 配置无效：…`，插件启动失败返回 `409 插件没有启动：…`。
- **管理后台视觉重做**：统一的设计系统（`web-admin/src/lib/styles.css`）和共用组件（`PageHeader`、`Section`、`Stats`、`Badge`、`Field`、`Tabs`、`Setting`、`Notice`）取代各页面各写各的样式。主区域为内嵌面板，数字卡片网格对齐，表格的操作列右对齐、模型目录列宽固定，会话页为左右分栏工作区，抽屉表单统一单列；置顶记忆排在最前。用量图表的悬停提示只靠 class 定位，并且不再使用 `<svelte:element>`，打包产物在严格 CSP 下不含任何内联样式代码。
- 更新日志的每个版本都会在「配置变更」里列出 `compose.yaml` 和 `.env.example` 的具体变更行；`pnpm run release:check` 和打标签时的 CI 会对照上一个版本检查。

### 修复

- 在自动化 → 任务模板里关闭某个内置模板后，它不再从列表消失，可以重新打开。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：只有注释里的镜像标签示例改为本版本，没有新增、删除或改名任何配置项。

```diff
-# TGSEEK_VERSION=v0.2.2
+# TGSEEK_VERSION=v0.3.0
```

### 升级说明

- 从 `v0.2.2` 升级时会在启动时自动执行增量迁移 `v11`（`schemaFrom: 10` → `schemaTo: 11`，新增 `plugin_kv` 表）。不需要修改 `.env` 或 `compose.yaml`；要固定到本版本，设置 `TGSEEK_VERSION=v0.3.0`。
- 自行修改过 `Dockerfile` 的，需要保留新增的 `COPY plugins ./plugins` 一步。

## [v0.2.2] - 2026-12-07

### 新增

- **多模型供应商目录与按模型覆盖（Schema v10）**：新增增量迁移 `v10`（`provider_models`）、主人私聊工具 `sys_provider_models` 及管理后台接口（`GET/POST/DELETE /api/providers/:id/models`、`DELETE /api/providers/:id`），支持在 `opencode-go`、`openrouter` 等多模型聚合供应商下拉取上游 `/models`、自定义模型，并按模型单独覆盖接口协议、Base URL（`opencode-go` 自动匹配官方端点）与看图能力开关。
- **会话摘要一键清空（`DELETE /api/summaries`）**：支持在 Web 管理后台清空过期或被污染的 L1 滚动摘要。
- **群聊思考占位提示**：群聊中主动 @ 或回复唤醒机器人时，先发送临时占位消息 `<i>思考中…</i>`，生成完成后通过 `editMessageText`（`rich_message`）原地替换为最终回复（编辑失败自动回退为 `sendRichMessage`，仅发贴纸/空回复时自动删掉占位消息），补齐 `sendRichMessageDraft` 仅限私聊的体验缺口。
- **贴纸库 `delete` 操作**：`sys_sticker_manage`（主人私聊）新增 `action="delete"`，支持按贴纸编号/`file_unique_id` 删除单批贴纸，或按 `packName` 删除整包记录。

### 变更

- **机器人发出的文字全部改为 Telegram 富消息**：`TelegramActionPort` 统一用 `sendRichMessage` 发送（带格式的回复用 `rich_message.html`，纯文本用 `rich_message.blocks` 段落块），编辑走 `editMessageText` + `rich_message`，私聊流式草稿改用 `sendRichMessageDraft`。Telegram 拒绝解析时以纯文本段落块补发。图片、相册、贴纸和文件仍使用原生媒体方法。

### 修复

- **Web 管理后台用 Svelte 5 重建与编译乱码修复**：零 CDN 内嵌 Web 管理后台改为 Svelte 5 + Vite 应用（`web-admin/`，仅开发依赖），由 `pnpm run build:ui`（`scripts/build-web-admin.ts` → `src/web-admin/assets.generated.ts`）嵌入二进制。5 个分区（状态、模型、会话与记忆、自动化、系统）、黑白灰浅色/深色设计、右侧抽屉、模型在线测试、上游模型拾取、会话级记忆/摘要/权限标签页、定时任务与任务模板合并；概览接口新增 24 小时逐时用量与按模型平均延迟；移除导致 `bun build --compile` 输出字面量 `\u767B\u5F55...` 的 `String.raw` 模板并加入回归测试。
- **指令遵循与防「口头假执行」护栏**：在 `runAgentLoop` 新增代码级未调工具假宣称拦截重试（`looksLikeUnperformedActionClaim`），强化工具执行铁律、广告号封禁连带清消息提示及主人「写入全局记忆」→ `memory_save(scope: "global")` 引导。
- **L1 滚动摘要防污染与句边界截断**：改写 `ROLLING_SUMMARY_PROMPT`，禁止将机器人自身配置/权限/能力状态写入摘要、禁止「新增：…」式无限拼接，改为条列重写并按句/行边界截断。
- **贴纸包同步自动清理旧贴纸**：`syncStickerPack()` 同步指定贴纸包时，自动移除本地库中已从 Telegram 远程贴纸包删掉的旧记录并在同步报告返回 `removed` 计数（保留留存贴纸的语义与启停状态，且对异常空列表做保护不误清空）。

### 移除

- 链接预览控制：富消息没有链接预览卡片，`channel_publish` 不再接受 `linkPreview`，RSS 推送、摘要、Playbook 报告与入群验证提示也不再设置 `link_preview_options`。

### 升级说明

- 从 `v0.2.1` 升级时会自动执行增量迁移 `v10`（`schemaFrom: 9` → `schemaTo: 10`，新增 `provider_models` 表），无需修改 `.env`。
- 若此前群聊已生成包含旧配置信息的 L1 滚动摘要，升级后可在 Web 管理后台「会话与记忆 → 会话摘要」一键清空。

## [v0.2.1] - 2026-12-07

### 新增

- **全局记忆、人设随时可调与分层记忆 v3（Phase 6 · §12.4.1）**：
  - 新增仅主人可管理的「全局记忆」（`scope="global"`，上限 10 条置顶）：主人在私聊或任意群里都可以添加、修改、删除全局说话约束与通用偏好，自动在所有会话生效，并与各个群自己的记忆严格隔离、绝不串群。
  - `sys_persona_update` 放开给主人在群里和私聊都能使用（仍仅限主人，不涉及任何密钥或服务器信息），新增 `append` 参数支持直接追加单条约定；默认人设不再阻拦主人改称呼/自称，改名后（如改为「鱼鱼」）语气变化照常生效。
  - 数据库迁移 v8（`tiered-memory-v3`）与 v9（`plugin-configs-and-actions`）：新增 `chat_summaries`（按会话/话题保存 L1 滚动对话摘要，每满 40 条新消息后台增量滚入）、`memories.supersedes_id` / `consolidated_at`（L2 每日自动整理去重，绝不动置顶与全局记忆）、`plugin_configs`（插件开关与配置持久化）和 `action_tokens`（交互按钮令牌持久化）。
- **单二进制内嵌 Web 管理后台（Phase 6 · §12.4.2）**：
  - 新增 `src/web-admin/` 与 Cordis 插件 `web-admin`：前端零外部 CDN、全部内嵌进单一二进制，默认关闭；开启需同时配置 `ADMIN_WEB_ENABLED=true` 与固定令牌/密码哈希（`ADMIN_AUTH_TOKEN` 或 `ADMIN_PASSWORD_HASH`）。
  - 双层网络安全护栏：二进制默认仅监听 `127.0.0.1:8787`，容器内监听 `0.0.0.0` 时须显式开启 `ADMIN_WEB_TRUST_PROXY_BIND=true` 并配合 Compose 仅映射 `127.0.0.1:8787:8787` 或内网反代；具备常量时间校验、`HttpOnly + SameSite=Strict` 会话 Cookie、CSRF 校验、严格 `script-src 'self'` CSP 与 15 分钟 5 次失败锁定。
  - 提供 6 个中文管理视图：概览与用量、插件热启停、模型与供应商（密钥打码）、群组与记忆（含全局记忆、人设编辑、L1 摘要）、定时任务与巡检（含 L3 状态查看/重置与试跑预览）、凭据保险箱（只写不回显）。
- **Cordis 插件微内核与对话核心解耦（Phase 4 · §12.2.1）**：
  - 引入 `cordis`（纯 ESM 微内核，运行时依赖 4 → 5），新增 `src/kernel/`（`createKernel`、类型化核心服务容器、`PluginDefinition`、`PluginManager` 及 `useTool` / `useChannel` / `useInterval` 副作用辅助），支持编译内嵌插件的运行时启用、停用、重载与 LIFO 逆序零泄漏资源清理。
  - `ToolExecutor` 新增 `register(spec)` / `registerOn(ctx, spec)` 动态工具注册与卸载。
  - 将唤醒判定、频控、队列并发调度、提示词组装与对话轮次抽离至平台无关的 `src/agent/conversation.ts`；Telegram 运行时封装为 `src/plugins/channel-telegram.ts` 并接入 `ChannelRegistry`。
- **Telegram 富格式渲染引擎、流式草稿与受控交互（Phase 4 · §12.2.2）**：
  - 新增 `src/format/`：零依赖 GFM 子集 Markdown AST 解析器（`markdown-ast.ts`）、基于 CJK 东亚显示宽度的三档自适应表格渲染器（`table.ts`：窄表对齐 `<pre>`、宽表紧凑卡片、超 20 行外露汇总 + `<blockquote expandable>` 折叠明细 + 推荐 `.md` 附件）、Telegram HTML 编译器（`telegram-renderer.ts`）。
  - `src/bot/format.ts` 与跨平台渲染器 `src/channels/format.ts` 放行并保护 Bot API 9.x `<tg-time unix="..." format="...">` 与 `<tg-emoji emoji-id="...">` 实体标签。
  - 新增 `DraftStreamer`（`src/format/draft.ts`）封装 Bot API 9.3–9.5 `sendMessageDraft` 流式草稿（250ms 节流、`can_stop` 中断与自动退化 `typing`），并接入私聊对话链路；`TelegramActionPort` 新增 `sendPhoto`、`sendMediaGroup`、`sendRichMarkdown`、`sendDraft`、`getFile`。
  - 新增 `ActionTokenStore`（`src/format/action-tokens.ts`）并在 `callback.ts` 接入 `act:*` 短令牌回调与实时 RBAC / 作用域复验。
- **四协议多模态视觉输入（Phase 4 · §12.2.3）**：
  - `LlmMessage` 用户消息扩展支持 `LlmContentPart[]`（文本 + Base64 图片），`openai`、`openai-responses`、`anthropic`、`gemini` 四协议适配器统一支持视觉输入。
  - `src/llm/presets.ts` 新增 `defaultVision` 与 `modelSupportsVision()` 能力判定；新增内存内安全拉图模块 `src/bot/media.ts`（单轮最多 2 张、单张上限 4 MB 流式截断、JPEG/PNG/WebP 魔数校验、绝不写盘、非视觉模型零下载并优雅提示），并接入对话处理链路。
- **三段式 Hybrid Playbook 引擎与首批内置 Playbook（Phase 5 · §12.3.3 / §12.3.4）**：
  - 新增 `src/playbooks/`：`PlaybookDefinition` / `PlaybookRegistry` / `PlaybookRunner`，按「确定性采集 → 受控 LLM 研判 → 确定性渲染投递」执行；参数与 `nextState` 均经 Zod 校验，报告送达后才在单事务内提交 `task_states`，任何失败（凭据缺失、认证失败、分页截断、投递失败）只写 `task_runs` 失败记录并向目标会话发简短失败说明，保留旧基线；报告底部附「导出完整 Markdown / 立即重跑」短令牌按钮。
  - `github-security-watch`：全分页仓库列表与永久排除、全量 Star 明细表（含 0 变化与合计，>20 仓库折叠并附完整 `.md` 内存附件）、增量未读通知 / Issues / PR / Dependabot / Code Scanning / Secret Scanning，403/404/未启用一律归入「覆盖缺口」；对新增或未研判的 Dependabot 告警以 `planner` 槽位跑只读工具循环（`gh_read_repo_file`、`advisory_lookup`），输出四态结论并区分已确认事实与待核实结论；`trackedItems` 记录已解决 / 已合并 / 已关闭状态避免重复待办。
  - `http-json-watch`：声明式只读 JSON 接口监控（`url`、`itemsPath`、`idField`、`watchFields`、可选只读凭据），无变化时跳过，变化报告可选 `planner` 摘要。
  - 新增 `playbooks-builtin` Cordis 插件；`job_manage` 支持 `kind=playbook`（`playbookId`、`playbookParams`，仅主人可绑定 `secretName`，绑定凭据的任务只有主人能改参数）；`JobRunner` 委托 `PlaybookRunner`（Playbook 单次执行上限 15 分钟）；启动时构建 `SecretsVault`（预载脱敏）、共享 `WebFetcher` 代理与 SSRF 策略的 `ReadOnlyHttpClient`，并注册 `sys_secret_manage`；每日维护清理 90 天前的 `task_runs`。`.env.example` 新增 `SECRET_ENCRYPTION_KEY`。

### 升级说明

- 升级前建议先 `docker compose stop tgseek` 并备份 `./data`，再使用 `TGSEEK_VERSION=v0.2.1` 拉取并重启。
- 数据库在启动时自动从 `v6` 增量迁移到 `v9`（新增 `secrets`、`task_states`、`task_runs`、`scheduled_jobs.playbook_id`、`chat_summaries`、`memories.supersedes_id`/`consolidated_at`、`plugin_configs`、`action_tokens`）；回滚到 `v0.2.0` 需换回升级前的 `./data` 备份。
- **可选启用凭据保险箱**：在 `.env` 配置 `SECRET_ENCRYPTION_KEY`（可用 `openssl rand -hex 32` 生成）即可启用只写加密凭据与 GitHub 安全巡检 Playbook。
- **可选启用内嵌 Web 管理后台**：默认关闭（`ADMIN_WEB_ENABLED=false`）。容器内启用时，在 `compose.yaml` 仅映射 `127.0.0.1:8787:8787`，并在 `.env` 配置 `ADMIN_WEB_ENABLED=true`、`ADMIN_WEB_BIND=0.0.0.0`、`ADMIN_WEB_TRUST_PROXY_BIND=true` 与 `ADMIN_AUTH_TOKEN`（或 `ADMIN_PASSWORD_HASH`）。

## [v0.2.0] - 2026-12-07

### 新增

- **多 AI Provider 扩展与协议升级**：
  - 新增 `openai-responses` 协议适配器（`src/llm/adapters/openai-responses.ts`），支持 OpenAI Responses API 的工具调用、JSON 模式、reasoning 项透传与缓存 Token 统计。
  - 新增主流供应商预设目录 `src/llm/presets.ts`（`opencode-go`、`openai`、`openai-responses`、`anthropic`、`gemini`、`openrouter`、`deepseek`、`xai`、`groq`、`ollama`），`sys_provider_upsert` 支持 `preset` 参数自动补全协议与端点（本地 Ollama 免填长 Key）。
  - 新增通用冷启动环境变量 `LLM_PRESET`、`LLM_PROVIDER_ID`、`LLM_PROTOCOL`、`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_DEFAULT_MODEL`（完全向后兼容 `OPENCODE_GO_*`）。
- **24/7 高可用、频控与可观测性**：
  - 保底模型升级为最多 3 个已探针验证的有序备份链（`backups`），主模型与首个保底同时受限时自动级联尝试后续备份；通过 `sys_provider_upsert` 更新供应商配置后立即清除该供应商的冷却状态。
  - 数据库迁移 v5 `usage-events`：持久化记录每次模型调用的槽位、供应商、模型、Token（含缓存命中）、延迟、成败与是否保底，每日维护自动清理 30 天前记录并执行 `PRAGMA wal_checkpoint(PASSIVE)`。
  - 新增主人私聊运维面板工具 `sys_status`：查看运行时长、内存占用、数据库体积与对象计数、轮询状态、保底冷却以及 24 小时 / 7 天调用与 Token 统计。
  - 新增滑动窗口对话限流器 `ChatRateLimiter`（`RATE_LIMIT_CHAT_PER_MIN` 默认 20、`RATE_LIMIT_USER_PER_MIN` 默认 8，主人自动豁免），防止群内高频触发耗尽额度。
  - 健康检查心跳与 Telegram 轮询状态绑定（`bot.isRunning()`），轮询停止时不再刷新 `.heartbeat`。
- **更聪明可控的记忆与上下文（Memory v2 + 话题/时间感知）**：
  - 数据库迁移 v6 `smart-memory-and-threads`：`memories` 增加 `category`（`fact`/`preference`/`rule`/`event`）、`pinned`（单会话最多 5 条常驻置顶，群内仅 `mod`/主人可置顶）、`expires_at`（短期约定自动失效，每日维护清理）、`updated_at`；`messages` 增加 `thread_id`。
  - 修复中文双字词自动召回盲区：对话召回 `related()` 在 trigram 未满额时补充 CJK 双字 bigram 匹配；`memory_save` 增加归一化近重复去重。
  - 新增 `memory_update` 与 `memory_list` 工具，支持原地更新与透明盘点本会话记忆。
  - 对话历史加入紧凑本地时间戳与 ≥2 小时断层分隔线；Telegram Forum Topics 按 `thread_id` 隔离上下文窗口与回复落盘。
- **多聊天软件抽象层基础**（尚未接入运行时，目前仍只支持 Telegram）：
  - 新增 `src/channels/`（`ChannelPort`、`ChannelAdapter`、`ChannelRegistry`、`TelegramChannelPort`、Telegram HTML → Markdown/纯文本跨平台渲染），并扩展 `src/scope.ts` 的 `platformScopeKey` / `parsePlatformScope` / `isValidScopeKey`（Telegram 保持原有键格式 100% 兼容，其余平台按 `platform:type:id` 隔离）。

### 变更

- 「没有找到可用的免费保底模型」提醒逐个列出候选的原因：哪一步测试没通过及上游 HTTP 状态，或者是会用请求数据训练的模型、被供应商账户的隐私设置拒绝。探针里单次调用失败的日志从 `warn` 降为 `debug`，汇总日志 `no fallback model available` 带上各候选原因。
- 启动日志 `web access` 写明走代理的请求（网页抓取、网页推送、`agent` 任务）和直连的请求（Telegram Bot API、模型供应商）。冒烟测试新增断言：Telegram 与模型 API 请求从不经过 `WEB_PROXY`。

### 修复

- `x-opencode-session` 请求头仅发往 OpenCode Go 端点，不再泄漏给第三方供应商网关。
- OpenAI 适配器针对 `o1`/`o3`/`o4`/`gpt-5` 系列推理模型自动使用 `max_completion_tokens` 并省略不支持的 `temperature`。
- Anthropic 适配器在多轮工具调用循环中保留并回传 `thinking` / `redacted_thinking` 内容块。
- 出站代理自检不再在代理容器就绪前就判定失败：和机器人一起启动的 warpsocks 需要几秒到几十秒注册 WARP、建立隧道，自检现在按 5 / 10 / 15 / 30 / 60 秒重试约 2 分钟，期间只记 `info`（`web proxy not reachable yet`），最后仍失败才 `warn`；停机时立即中断等待。
- guard 出题：推理模型会把 1024 token 全用在思考上，返回空题目（`finish: length`）。默认预算改为 4096 token / 60 秒；仍是旧默认值（1024 / 20 秒）的 guard 槽位在启动时自动调高，主人改过的不动；再遇到截断时日志直接提示调大 `maxTokens`。
- 回复里编造时间和经历（早上 8 点说「半夜三点」、说刚被叫了外号）：对话、冷场开话题和 `agent` 任务的提示词都要求以「现在」和聊天记录为准。

### 升级说明

- 升级前备份 `./data`，然后 `TGSEEK_VERSION=v0.2.0 docker compose pull && TGSEEK_VERSION=v0.2.0 docker compose up -d`。不用 Docker 时替换二进制后重启。
- 数据库在启动时自动从 v4 迁移到 v6，日志 `"database ready"` 里的 `schemaTo` 应为 6。两次迁移都只加表、加列：v5 新增 `usage_events`（模型调用用量，保留 30 天）；v6 给 `memories` 加 `category` / `pinned` / `expires_at` / `updated_at`（原有记忆都是未置顶、永久有效的「事实」），给 `messages` 加 `thread_id`。升级前的消息没有话题编号，所以论坛话题（Topics）里只会看到升级后的上下文。
- 回滚：迁移后 v0.1.x 会拒绝打开数据库，需要换回升级前的 `./data` 备份。
- **行为变化：对话限流默认开启**。每个群每分钟最多 20 次、每个人每分钟最多 8 次唤醒（主人不受限），超出的请求静默忽略，日志记 `chat rate limit exceeded`。活跃的大群可以调高 `RATE_LIMIT_CHAT_PER_MIN`，设为 `0` 关闭对应的限制。
- guard 槽位仍是旧默认值（1024 token / 20 秒）的，启动时自动调到 4096 token / 60 秒（日志 `raised guard slot token budget`）；改过的不动。
- 新环境变量 `LLM_PRESET`、`LLM_PROVIDER_ID`、`LLM_PROTOCOL`、`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_DEFAULT_MODEL`、`RATE_LIMIT_CHAT_PER_MIN`、`RATE_LIMIT_USER_PER_MIN` 都是可选的；`LLM_*` 和 `OPENCODE_GO_*` 一样只在数据库里还没有供应商时生效，已有部署不需要改 `.env`。
- 使用 warpsocks 时，启动日志先出现几条 `web proxy not reachable yet`（info）属正常，代理就绪后出现 `web proxy ready`。

## [v0.1.1] - 2026-12-07

### 新增

- 主人跨会话调度：隐私隔离只约束非主人。主人在任何群里都能让机器人给别的群 / 频道建任务、改任务、生成并投递摘要、发频道；在公开群里只回一句执行确认，不贴出其他会话的内容。
- 会话目标解析：任务、摘要、频道发帖和跨群巡检的会话参数都接受 chat_id、`@用户名`、`https://t.me/…`（含 `/s/`、`/c/<id>/<msg>`）、`tg://resolve` 和群名 / 频道名。先查本地，用户名再向 Telegram `getChat` 查询并缓存；发帖类操作会先确认机器人是能发帖的管理员。邀请链接、重名、机器人不在里面等情况给出能直接转述的说明。
- 转发来源识别：转发消息（Bot API `forward_origin`，兼容旧的 `forward_from_chat` / `forward_from`）落库时带一行来源标签，如 `[转发自频道: 博客 | chat_id=-100… | @blog]`，没有文字的纯转发也会记下；来源群 / 频道记入会话表，之后可以按名字或用户名引用。回复一条转发时，提示词里会标出被回复消息的来源。
- 主人工具 `chat_lookup`：列出机器人所在和见过的会话、按名字 / 用户名 / 链接解析会话、读取主人私聊里最近转发给机器人的消息（含来源），用于「刚私聊发你的那个频道」这类说法。
- `chat_history_query`（`mod` 或主人）：按时间段、发言人、关键词、条数和顺序查询最近 30 天的聊天记录；主人可以查任意会话。
- `chat_history_export`（`mod` 或主人）：把聊天记录导出成 `.md` / `.txt` / `.json` 文件，发言人标为 `[主人]`、`[本鲸]` 或群友昵称，最多 5000 条；文件在内存里生成，通过 `sendDocument` 上传，不落盘。主人在群里导出别的会话时，文件发到主人私聊。
- `job_manage` 新增 `update`：原地修改任务的目标、时间（cron / 每日时刻 / 一次性时间）、指令、标题、启用状态和各类参数，不用删了重建；目标移动时会重新检查权限并清空任务状态。
- 运行时自我认知：系统提示词带上当前版本号和本会话聊天槽位的模型名（不含接口地址和密钥），被问「你是哪个版本」时能如实回答。
- 群设置联动：`mod_config_chat` 的说明里给出「主动一点」「少说话」等说法对应的推荐数值，模型会先读当前设置再给出具体修改。
- 数据库迁移 v4 `chat-identity`：`chat_configs` 新增 `username`、`is_member` 和用户名索引。
- 冒烟测试覆盖纯转发入库和聊天记录导出（编译后的二进制在 distroless 镜像里发出 multipart 上传）。

- 免费保底模型：只要配置了至少一个供应商，启动 15 秒后和之后每 24 小时扫描所有已启用供应商的模型列表（OpenCode Go 的 `cost` / `go.*` 元数据、OpenRouter 风格的 `pricing`），挑出支持工具调用的免费对话模型，按顺序跑两步探针，第一个通过的作为保底；都不通过时保留上一次的保底模型。
- 主模型请求遇到网络错误、超时或除 400 / 413 / 422 以外的 HTTP 错误时，自动改用保底模型重试一次；主模型冷却 10 分钟（401 / 402 / 403 / 429）或 1 分钟（其他错误），期间请求先走保底模型。主人会收到切换提醒，同一个主模型 6 小时内只提醒一次。
- 会把请求用于训练（`go.training = true`）或没有声明的免费模型排在最后；被选中时私聊告知主人，主人可以禁止选用。
- 主人工具 `sys_fallback_manage`：查看状态（含正在冷却的主模型）、重新扫描、手动指定（先过探针）或关闭保底模型；`sys_provider_list` 附带保底状态。
- 冒烟测试覆盖保底模型的自动选定和 429 故障切换。
- 出站代理 `WEB_PROXY`：机器人自己访问外部网站（`web_fetch_clean`、网页推送、`agent` 任务）时经代理出口，支持 `socks5h://`、`socks5://`（可带用户名密码）和 `http(s)://`；Telegram 与模型 API 不受影响。Bun 的 `fetch` 不支持 SOCKS（`ALL_PROXY=socks5h://…` 会被静默忽略并直连），因此 SOCKS5 经进程内只监听 `127.0.0.1`、带随机令牌的 HTTP CONNECT 桥接入。配置了代理就不会回退直连；启动时经代理请求一次 Cloudflare trace 自检。
- `compose.yaml` 附带注释掉的 [warpsocks](https://github.com/DejavuMoe/warpsocks) 服务（免注册 Cloudflare WARP），取消注释并设置 `WEB_PROXY=socks5h://warpsocks:1080` 即可使用。
- 服务器信息门禁：服务器的公网 IPv4 / IPv6（启动时及每 6 小时直连查询，IPv6 按 /64）、网卡地址与 `SENSITIVE_VALUES` 中的值，在网页正文和工具结果交给模型之前、以及发往主人私聊以外任何会话之前都会替换为 `[已隐藏]`，能识别 `1[.]2[.]3[.]4` 等写法；Bot Token、API Key 与形似密钥的字符串在所有会话里隐藏。系统提示词要求模型不透露服务器信息。
- 新环境变量 `WEB_PROXY`、`WEB_DIRECT_ACCESS`、`SENSITIVE_VALUES`、`DETECT_PUBLIC_IP`。
- [docs/zh-CN/manual-test.md](manual-test.md)：上线测试清单。

### 变更

- 本鲸人设：去掉「每个群每 30 分钟切换一次精神状态」，改为每条回复随机带一点语气（元气 / 冷面吐槽 / 干脆利落各 30%，犯困讨口粮 10%），不会粘在某种状态里；不管几点都利落干活。禁止复读「本鲸睡了」「真去睡了」「明天再喊本鲸」「咕噜」等口头禅，禁止「当前会话」「本地索引」「权限位」「部署配置」「上下文截断」等后台黑话；非主人越权时用一句角色内的话拒绝，不解释权限细节；引用用「」，不改写别人说的词。数据库里的人设如果仍是 v0.1.0 的内置默认值，启动时自动升级。
- 系统提示词的环境段改成更自然的说法（「现在」「所在位置」「发言者在这里能让你做的事」），并说明免打扰时段只暂停随机插话和冷场开话题，被 @ 或被回复时照常回答。
- 工具参数改名：`job_manage` 的 `targetChatId` / `sourceChatId` → `target` / `source`，`digest_generate` 的 `sourceChatId` / `postToChatId` → `source` / `postTo`，`channel_publish` 的 `channelId` → `channel`，`sys_inspect_chats` 的 `chatId` → `chat`；任务列表里的目标带上 `@用户名`。
- 机器人被移出群或频道时，会话记录标记为「不在其中」（会话列表和巡检结果里可见，解析目标时优先选机器人还在的会话），再次加入时恢复。
- 未配置 `WEB_PROXY` 时，默认只有主人（及主人创建的任务）能让机器人直连外部网站（`WEB_DIRECT_ACCESS=owner`），避免他人借访问日志获取服务器 IP；需要旧行为时设为 `all`。
- 经 `socks5://` 代理抓取时由代理桥连接已校验的 IP，不再有 DNS 重绑定窗口。

### 修复

- 一次性任务的时间不再接受不存在的日期（如 `2026-02-30`、`2026-13-40`），以前会被顺延到下个月。

### 升级说明

- 升级前备份 `./data`，然后 `TGSEEK_VERSION=v0.1.1 docker compose pull && TGSEEK_VERSION=v0.1.1 docker compose up -d`（也可以把 `TGSEEK_VERSION` 写进 `.env`）。不用 Docker 时替换二进制后重启。
- 数据库在启动时自动从 v3 迁移到 v4，日志 `"database ready"` 里的 `schemaTo` 应为 4。迁移只加列和索引，原有会话都视为机器人仍在其中；回滚到 v0.1.0 需要换回备份，因为旧版本会拒绝打开更新过的数据库。
- 人设：`base_persona` 仍是 v0.1.0 内置默认值的会自动换成新版；自定义过的不变，想用新版可以在主人私聊里说「重置人设为默认」。
- 行为变化：没有配置 `WEB_PROXY` 时，默认只有主人（及主人创建的任务）能让机器人直连外部网站。希望群友也能用网页抓取或建网页推送，配置代理（推荐 warpsocks，见 `compose.yaml` 末尾注释）或设 `WEB_DIRECT_ACCESS=all`。
- 新环境变量 `WEB_PROXY`、`WEB_DIRECT_ACCESS`、`SENSITIVE_VALUES`、`DETECT_PUBLIC_IP` 都是可选的，不设也能启动。
- 已有的定时任务不受工具参数改名影响，不用重建。群和频道的 `@用户名` 会在下一条消息或成员变动时自动补上。

## [v0.1.0] - 2026-12-07

首个公开版本，包含 Phase 1–3 的全部功能。设计与实现细节见 [docs/zh-CN/spec.md](spec.md)。

### 基础能力（Phase 1）

- 双模式 AI 入群验证：直接入群先禁言再在群内出题，审批入群在私聊出题；容量 5 的 AI 题池加本地题库兜底，批量涌入时上游请求速率有上限。
- 自然语言群管：回复一条消息即可禁言、踢出 / 封禁、按 10 分钟内的消息批量删除；禁止作用于主人、机器人自身和本群管理员。
- 分域权限（Scoped RBAC）：`chat` / `mod` / `acl` / `task` / `system` 五级能力，按 `global`、`chat:*`、`channel:*`、`dm:*` 授予；入站门控、工具裁剪、执行器复核三道硬防线。
- 多协议模型网关：首发 OpenCode Go，支持 OpenAI / Anthropic / Gemini 协议兼容供应商，主人私聊里热切换槽位，切换前自动跑两步探针。
- 单群隔离的长期记忆（FTS5 trigram + LIKE 混合检索）、全量消息静默归档、Telegram HTML 清洗 / 分片 / 降级发送网关。
- 「本鲸」人设：每个群每 30 分钟切换一次精神状态；同步 `deepseek_whale_girl` 贴纸包，回复后按 60 秒冷却补发贴纸，贴纸语义由主人标注。

### 摘要与内容（Phase 2）

- `digest_generate`：群聊日报、频道日报 / 周报，按话题分组、长细节折叠，要点附带跳回原消息的链接；长时间窗口分段汇总再合并。
- `web_fetch_clean`：抓取网页正文或 RSS / Atom / RDF 订阅源；只允许公网地址，每一跳重定向都重新校验，15 秒超时、2 MB 上限。
- `channel_publish`：以 Telegram HTML 向频道发帖，支持可展开引用块、链接预览控制与静默发送。

### 定时任务（Phase 3）

- `job_manage`：用自然语言创建、列出、暂停、恢复、删除、立即执行持久化定时任务，基于 `croner`，按 `TZ` 时区调度，重启后恢复。
- 五种任务：定时摘要（`digest`）、网页 / RSS 推送（`web_push`，按条目去重）、夜间宵禁（`mod_curfew`，按权限快照恢复，重启时自动对齐）、冷场开话题（`active_chat`）、自定义指令（`agent`，创建时冻结工具集）。
- 每次执行都按创建者当前权限重新鉴权；连续失败 5 次或权限失效时自动暂停并私聊通知主人；错过的一次性任务在 6 小时内补跑。
- 数据库迁移 `v3`：`scheduled_jobs` 增加 `title`、`params_json`、`state_json`、`fail_count`，旧库启动时原地升级。

### 发布与工程

- 预构建镜像 `ghcr.io/dejavumoe/tgseek`（linux/amd64、linux/arm64），标签 `vX.Y.Z`、`vX.Y`、`latest`、`edge`、`sha-<commit>`；构建阶段交叉编译，运行于 Distroless（无 Shell、非 root）。
- GitHub Release 附带 `linux-x64` / `linux-arm64` 单二进制与 `SHA256SUMS`。
- 版本号统一为 `vX.Y.Z`：`tgseek --version` 输出 `vX.Y.Z (<commit>)`，CI 校验标签与 `package.json` 一致。
- 包管理改用 pnpm，mise 在 `mise.toml` 中固定 Bun 1.4.5、pnpm 12.26.0、Node.js 26.14.0，开发、CI 与镜像构建共用。

### 已知限制

- 消息记录保留 30 天，摘要最多回看 7 天。
- 网页抓取在地址校验与建立连接之间存在 DNS 重绑定窗口；部署环境本身没有可被访问的内网服务时影响有限。
- 宵禁通过修改群默认权限实现，不影响管理员；Telegram 限制机器人只能删除 48 小时内的消息。
