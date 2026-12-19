# 插件 SDK

[English](../plugin-sdk.md) | 简体中文

> **状态**：SDK `2.8.0`（npm 上的 `@tgseek/sdk`，API v2），插件清单 `schemaVersion: 2`，数据库 schema `v16`（插件相关的表 `installed_plugins`、`channel_instances`、`plugin_kv` 自 `v1` 起就有；`plugin_scopes` 和 `kb_sources` 自 `v9` 起）。默认最低核心版本为 `0.6.4`。声明了 `names` 或 `descriptions` 的插件需要 `0.6.9`。使用新增通道接口的驱动须在 `package.json` 中将 `tgseek.minCoreVersion` 设为 `0.6.13`。导入 `PluginHttpError`、`BUTTONS_PER_ROW` 或 `STORAGE_KEY_CHARS`（`2.5.0` 新增）的插件须将它设为 `0.6.14`。用到 `2.6.0` 新增内容（`PluginLlmError`、`RESERVED_TOOL_PREFIXES`、`isValidPluginToolName`、语音合成、语音转写或图片提供者、`OutboundOptions.draftId`）的插件须将它设为 `0.6.21`。通过 `ctx.ws` 打开 WebSocket 的媒体提供者（`2.7.0` 新增）须将它设为 `0.6.23`。导入 `CHAT_ACTIONS` 或依赖 SDK `2.8.0` 媒体功能的驱动，请将 `tgseek.minCoreVersion` 设为 `0.6.26`。
> **范围**：功能插件和通道驱动插件，以 ES 模块的形式在运行时安装。基于 MCP 的远程插件在[路线图](roadmap.md)上，尚未实现。
> **参考**：[权限条目、上限和错误码](../reference/plugin-permissions.md)以及 [SDK 的全部声明](../reference/plugin-api.md)由代码生成。本页讲各部分如何配合。

tgseek 插件是一个基于 `@tgseek/sdk` 构建的 ES 模块。管理员在 Web 管理控制台里安装它（来自市场源、两个 HTTPS 直链或上传文件），审阅它申请的权限，然后打开开关。不需要重新构建 tgseek，也不需要重启：插件的挂载、改配置、升级和卸载都在服务运行中完成。

SDK 只给插件作者一个小接口，而不是核心的内部实现，所以核心的安全规则（RBAC、作用域隔离、只读出站、密钥只写）对插件代码同样成立。

---

## 1. 插件能做什么

| 能力 | API | 权限 | 边界 |
| --- | --- | --- | --- |
| 增加模型可调用的工具 | `api.tool(spec)` | `tools`：工具名 | 注册到核心 `ToolExecutor`：能力（`anyOf`）与作用域检查、可信会话上下文、参数校验、隐私脱敏和审计日志照常生效。 |
| 响应斜杠命令 | `api.command(spec)` | `automation`：`command:<name>` | 由核心的命令路由器在每个通道上响应，列在 `/help` 和平台的命令菜单里。不运行模型。 |
| 读取消息 | `api.on("message", fn)` | `automation`：`observe:message` | 核心保存消息之后的只读副本，只限管理员为该插件打开了开关的会话。处理函数不能拦截或修改消息。 |
| 响应入群、退群和表情回应 | `api.on("member" \| "reaction", fn)` | `automation`：`event:member`、`event:reaction` | 规则与消息相同。 |
| 在自己的消息下放按钮 | `buttons` 选项、`api.on("action", fn)` | 除发送所需之外不需要 | 按下按钮的事件只回到发出该按钮的插件，且在同一个会话里。 |
| 主动发消息 | `api.notify`、事件处理函数里的 `ctx.reply` | `automation`：`notify` | 通过核心 `ActionPort` 发送已脱敏的 Markdown（最多 16 000 字符）。回复命令不需要 `notify`。 |
| 调用模型 | `api.llm.generate(request)` | `automation`：`llm` | 服务的 `fast` 模型，不带工具，按管理员为每个插件设定的每日 token 额度计量。 |
| 读取最近的消息 | `api.history.recent(scopeKey)` | `storage`：`chat-history` | 插件已打开开关的某个会话里最新的 50 条消息。 |
| 读取和保存记忆 | `api.memory.search` / `save` | `storage`：`memory` | 插件已打开开关的某个会话的事实。保存走核心的写入路径，标记为 `plugin:<id>`，可以在学习记录里撤销。个人档案和所有者规则不可触及。 |
| 附带技能 | `api.skill(spec)` | `automation`：`skills` | 在插件打开开关的地方提供的 `SKILL.md` 文本，插件停止时随之消失。只是提示词文本。 |
| 提供联网搜索 | `api.provide("search", provider)` | `automation`：`provider:search` | 多一个管理员可以为 `web_search` 选择的搜索后端。 |
| 提供语音合成、语音转写或图片 | `api.ttsProvider`、`api.sttProvider`、`api.imageProvider` | `automation`：`provider:tts`、`provider:stt`、`provider:image` | 管理员可以为 `tts`、`stt` 或 `image` 槽位选择的后端。与搜索后端一样只有只读 HTTP、没有工具；核心对传入的内容脱敏、检查返回的内容，并记录每次调用。 |
| 为知识库提供文档 | `api.provide("kb-importer", importer)` | `automation`：`provider:kb-import` | 插件只负责抓取文档；核心按管理员设定的计划检查、转换、索引和删除它们。 |
| 增加任务模板（playbook） | `api.playbook(def)` | `automation`：`playbook:<id>` | 与核心的 playbook 共用执行器：只读采集、可选的模型分析、原子提交状态。 |
| 运行后台任务 | `api.every(ms, fn)` | `automation`：`interval` | 间隔至少 60 秒，不会重叠执行，插件停止时结束。 |
| 接收 Webhook | `api.webhook(handler)` | `automation`：`webhook` | 每个插件一个处理函数，地址为 `/webhooks/plugin/<id>[/<子路径>]`（`api.webhookPath`）。该路由没有管理员会话：插件要自己验证每个请求。 |
| 唤醒目标 | `api.goals.emitWebhook(tag, context)` | `automation`：`webhook` | 唤醒监听 `tag` 的活动目标，返回唤醒的数量。目标自身的能力复核照常生效。 |
| 报告一轮对话的结果 | `api.learning.signal(signal)` | `automation`：`learning-signal` | 作为不可信的证据随该轮保存，管理员可以查看。不会从中学到任何东西。 |
| 接入聊天平台 | `api.channel(driver)` | `channel`：平台 id | 管理员可为一个驱动创建任意多个实例，每个实例有自己的 id、设置、凭据和代理模式。 |
| 保存状态 | `api.storage`、`ctx.storage` | `storage`：`plugin`、`chat` | SQLite `plugin_kv`，按插件隔离。`ctx.storage` 还绑定调用所在的会话，一个群读不到另一个群的数据。 |
| 读取网页 | `api.http`、`ctx.http` | `network`：主机名 | 只允许 `GET`/`HEAD` 和 GraphQL 查询，有 SSRF 检查和大小上限，配置了网页代理时失败即关闭。 |
| 使用已保存的凭据 | `http` 选项 `auth: { secret }` | `secrets`：密钥类型 | 由保险箱把值填进请求头。功能插件拿不到明文。 |
| 接受配置 | `configSchema` | 不需要 | 每次挂载都会校验；可在控制台里编辑，插件停用时也可以。不要把密钥写进配置。 |

插件**不能**做的事：执行 shell 命令、读写文件、打开套接字、在运行时加载更多代码、增加 npm 依赖，也不能访问数据库、Cordis 上下文、其他插件的数据、其他会话通道的对话记录或 LLM 注册表。

---

## 2. 快速开始

你需要 [Bun](https://bun.sh) `1.4` 或更新版本。不需要 tgseek 的源码。

```bash
bun create tgseek-plugin my-plugin --template tool
cd my-plugin
bun install
bun test             # the plugin against the mock host of @tgseek/sdk/testing
bun run typecheck
bun run build        # dist/my-plugin.mjs and dist/plugin.json
```

整个插件就是 `src/index.ts`：

```ts
import { definePlugin, defineTool, z } from "@tgseek/sdk";

export default definePlugin({
  id: "my-plugin",
  name: "My Plugin",
  description: "Short notes per conversation.",
  version: "1.0.0",
  risk: "safe",
  category: "productivity",
  permissions: { tools: ["notes_add"], storage: ["chat"] },
  configSchema: z.object({ maxNotes: z.number().int().min(1).max(200).default(50) }),
  setup(api) {
    api.tool(defineTool({
      name: "notes_add",
      description: "Save a short note for this conversation.",
      schema: z.object({ text: z.string().min(1).max(500) }),
      anyOf: ["chat"],
      async execute({ text }, ctx) {
        const notes = ctx.storage.get<string[]>("notes") ?? [];
        notes.push(text);
        ctx.storage.set("notes", notes.slice(-api.config.maxNotes));
        return { saved: true, total: Math.min(notes.length, api.config.maxNotes) };
      },
    }));
  },
});
```

在 Web 管理控制台 → 扩展 里安装：页面标题栏的**手动安装**按钮 → 上传 `dist/plugin.json` 和 `dist/my-plugin.mjs`（或填写两个 HTTPS 直链）→ 审阅权限 → 批准。新安装的插件一律**停用**，在**已安装**里打开开关才会运行。页面会显示每个插件的版本、风险等级、权限、已注册的内容和启动失败的原因，可以编辑它的设置，并在**运行情况**里显示它在哪里运行、花费了多少。

### 2.1 模板

`bun create tgseek-plugin <directory>` 会询问使用哪个模板；`--template <name>` 直接指定，`--list` 列出全部模板。`--id` 和 `--name` 设置插件 id 和显示名称（默认是目录名）。每个模板都是一个带测试的完整插件，tgseek 的测试套件在每次改动时都会构建、类型检查并测试每一个模板。

| 模板 | 演示内容 | 申请的权限 |
| --- | --- | --- |
| `tool` | 工具、绑定会话的存储、一项管理员设置。 | `tools`、`storage: chat` |
| `tool-memory-skill` | 操作会话记忆的工具，以及一个附带的技能，教智能体何时使用这些工具。 | `tools`、`storage: memory`、`automation: skills` |
| `command-event` | 一个斜杠命令、一个成员事件、一条带按钮的消息。 | `storage: chat`、`automation: command:<name>, event:member, notify` |
| `observer-llm` | 读取消息、最近的历史，以及一个命令背后计量的模型调用。 | `storage: chat, chat-history`、`automation: command:<name>, observe:message, llm` |
| `kb-importer` | 带有自己来源设置的知识库导入器。 | `network`、`storage: plugin`、`automation: provider:kb-import` |
| `channel-driver` | 基于 HTTP 的聊天平台：入站是经过验证的 Webhook，出站是一个 `POST`。 | `channel`、`network`、`secrets` |

### 2.2 构建工具与清单

`tgseek-plugin` 是 SDK 包安装的命令（脚手架项目里的 `bun run build` 和 `bun run dev` 调用的就是它）。

| 命令 | 作用 |
| --- | --- |
| `tgseek-plugin build` | 把 `src/index.ts` 打包成 `dist/<id>.mjs`，并写出 `dist/plugin.json`。 |
| `tgseek-plugin dev --url <console address>` | 构建，上传到处于开发模式的服务，每次改动后重复（§2.3）。 |

选项：`--entry <file>`（默认 `src/index.ts`，或 `package.json` 里的 `tgseek.entry`）、`--outdir <dir>`（默认 `dist`）、`--author <name>`（默认 `package.json` 里的 `author`）、`--min-core <version>`，`dev` 另有 `--token-file <file>` 和 `--once`。

不需要手动维护清单文件：构建时读取 `definePlugin`，据此写出清单。它会加上 `kind: "plugin"`、`author`、`entry`、`minCoreVersion`（能运行这个 SDK 的最低 tgseek 版本），插件有 `configSchema` 时，还会把同一个 schema 以 JSON Schema 的形式写入，供控制台的表单使用。插件给出的 `names` 和 `descriptions` 原样写入，同时把 `minCoreVersion` 抬到 `0.6.9`（更早的核心会拒绝这样的清单；如果抬高的是你用 `--min-core` 指定的版本，构建会给出警告）。代码里省略的域写成 `[]`。

```json
{
  "schemaVersion": 2,
  "id": "my-plugin",
  "kind": "plugin",
  "version": "1.0.0",
  "minCoreVersion": "0.6.4",
  "risk": "safe",
  "category": "productivity",
  "name": "My Plugin",
  "description": "Short notes per conversation.",
  "author": "you",
  "entry": "index.ts",
  "permissions": {
    "channel": [], "tools": ["notes_add"], "storage": ["chat"],
    "network": [], "secrets": [], "automation": []
  }
}
```

构建会拒绝宿主会拒绝的东西（§2.4），所以能构建成功的插件文件也能安装。插件也可以直接用 `bun build` 构建；这时三个宿主包必须保持 external，清单要手写。

### 2.3 开发模式

开发插件期间，控制台可以在你每次保存时接收一份新的构建：

1. 先通过**手动安装**安装一次插件并批准。开发模式从不安装插件，也从不批准任何权限。
2. 在控制台里打开**扩展 → 已安装 → 开发模式**，生成一个开发令牌。令牌只显示一次；服务只保存它的哈希。拿到令牌的人可以替换已安装插件的代码，而插件代码运行在服务内部（§9）：请像保管控制台密码一样保管它，用完就关闭开发模式。
3. 把令牌放进环境变量 `TGSEEK_DEV_TOKEN`（或用 `--token-file` 指定的文件；它从不出现在命令行上），然后运行 `bun run dev --url http://127.0.0.1:8787`。

每次构建都会上传到 `POST /api/dev/plugins/upload`，并像升级一样替换上去：设置、已保存的数据和会话都保留，启动失败的构建不会替换正在运行的那一份。

| 上传的内容 | 结果 |
| --- | --- |
| 申请的权限和风险等级与已批准的完全一致 | 接受并热重载。 |
| 新增了权限或提高了风险等级 | `409 APPROVAL_REQUIRED`：在控制台里上传一次并在那里批准。 |
| 版本比已安装的旧 | `409 DEV_DOWNGRADE` |
| 是一个尚未安装的插件 | `409 DEV_NOT_INSTALLED` |
| 开发模式关闭时到达 | `403 DEV_MODE_OFF` |
| 带着错误或已被替换的令牌 | `401 DEV_TOKEN_INVALID` |

开发模式默认关闭，打开期间控制台会显示一条横幅：持有令牌的人可以替换已安装插件的代码。在别人依赖的服务上请保持关闭。

### 2.4 插件文件如何加载

- 插件文件保存为 `<DATA_DIR>/plugins/<id>/<sha256>.mjs`，旁边是 `manifest.json`。文件名就是内容的 SHA-256，所以每个版本都是不同的模块，升级不会碰到旧模块的缓存。
- 插件文件可以导入 `@tgseek/sdk`、`cordis` 和 `zod`。宿主用**自己的**模块实例回应这三个导入，所以核心和每个插件里的 `Context`、`z` 和 SDK 是同一批对象（`instanceof` 和 schema 检查可以跨边界工作）。
- 除此之外，只接受对下列运行时辅助模块的静态导入：`assert`、`async_hooks`、`buffer`、`crypto`、`events`、`path`、`querystring`、`stream`、`string_decoder`、`timers`、`url`、`util`、`zlib`。其余一切（`fs`、`child_process`、`net`、`bun:*`、相对路径文件、`import()`、`require`）会在写入磁盘前被拒绝。
- 上限：插件文件 ≤ 8 MiB，清单 ≤ 256 KiB。
- 默认导出必须是 `definePlugin` 的返回值。它的 `id` 和 `version` 必须与清单一致；代码里若声明了 `risk`、`category`、`permissions`，也必须与清单一致。管理员批准的是清单，宿主执行的也是清单。

---

## 3. 权限与审批

### 3.1 六个权限域

每份清单都要写全六个域，`[]` 表示不申请。没有列出的内容一律被宿主拒绝（`PluginPermissionError`）。[生成的参考](../reference/plugin-permissions.md)列出了每个条目及其所需的风险等级。

| 权限域 | 条目 | 允许的操作 |
| --- | --- | --- |
| `channel` | 平台 id（`telegram`） | 为该平台调用 `api.channel()`。 |
| `tools` | 工具名（`notes_add`），不支持通配符，不能以核心工具族的前缀开头（`RESERVED_TOOL_PREFIXES`） | 用该名字调用 `api.tool()`，以及通道实例的原生工具。 |
| `storage` | `plugin`、`chat`、`chat-history`、`memory` | `api.storage` 和通道实例存储（`plugin`）；`ctx.storage`（`chat`）；`api.history`（`chat-history`）；`api.memory`（`memory`）。 |
| `network` | 主机名（`api.github.com`）、`*.example.com` 或 `*` | 向这些主机发请求。`*.example.com` 覆盖子域名，不含 `example.com` 本身。 |
| `secrets` | 保险箱密钥类型（`github_pat`）或 `*` | 使用该类型的密钥，前提是管理员还把这个密钥授权给了 `plugin:<id>`（通道实例则是 `channel:<instanceId>`）。 |
| `automation` | `interval`、`webhook`、`notify`、`observe:message`、`event:member`、`event:reaction`、`llm`、`provider:search`、`provider:kb-import`、`provider:tts`、`provider:stt`、`provider:image`、`skills`、`learning-signal`、`playbook:<id>`、`command:<name>` | `PluginApi` 中对应的成员（§5.2）。 |

### 3.2 风险等级

| 等级 | 含义 |
| --- | --- |
| `safe` | 工具、自己的存储、定时任务和 playbook。没有任何东西离开服务，插件也读不到别人没交给它的东西。 |
| `standard` | 访问网络、接收入站 Webhook、主动发消息、响应命令、调用模型、读取历史或记忆、响应成员变化或表情回应、附带技能，或提供搜索、知识库文档、语音合成、语音转写或图片。 |
| `elevated` | 使用保险箱密钥、接入聊天平台，或读取它打开开关的会话里的每一条消息（`observe:message`）。 |

清单可以声明比权限所需更高的等级，但不能更低：宿主显示和比较时，取声明的等级与权限对应等级中较高的一个。

### 3.3 审批

| 变更 | 是否需要审批 |
| --- | --- |
| 首次安装 | 需要 |
| 升级，权限不变或减少 | 不需要 |
| 升级，任一权限域新增条目，或风险等级提高 | 需要 |
| 降级，或版本号相同但文件内容不同 | 需要 |

控制台（以及 `POST …/preview`）返回权限差异和一个 `permissionsHash`。批准的写法是 `{ "approved": true, "permissionsHash": "<该哈希>" }`。没有批准时请求返回 `409 APPROVAL_REQUIRED`；哈希与将要安装的内容不一致时返回 `409 PERMISSIONS_CHANGED`，所以一次批准只对审阅过的内容有效。

已安装的通配符已经覆盖的条目不算新增：拥有 `network: ["*"]` 的插件之后列出 `api.github.com`，不需要再次审批。

### 3.4 完整性

- 下载或上传的内容的 SHA-256 必须与预期值一致（索引条目、审阅过的预览，或直链里的 `<sha256>.mjs` 文件名）。不一致时返回 `422 BUNDLE_SHA256_MISMATCH`，不会写入任何文件。
- 每次启动都会重新计算已保存文件的哈希。磁盘上被改动过的文件不会被加载；该插件显示为损坏，重新安装后恢复。

### 3.5 插件在哪里运行

审批决定插件可以做什么；管理员还要决定它在**哪里**做。每个插件有一个默认值，以及每个会话各自的开关（表 `plugin_scopes`）。

| 插件申请了 | 启用后的默认值 |
| --- | --- |
| `observe:message`、`event:member`、`event:reaction`、`learning-signal`、`chat-history` 或 `memory` | 所有地方都关闭：它会读取会话，所以只在有人打开开关的地方运行。 |
| 其他任何权限 | 所有地方都打开；可以在单个会话里关闭。 |

开关在控制台里设置（**扩展 → 已安装 → 运行情况 → 在哪里生效**），或在会话里通过 `plugin_scope` 工具设置；该会话的版主可以使用这个工具，但只能作用于该会话。通道驱动插件没有这个开关：它本身就是平台。

插件在某处关闭时，它的工具和命令不会提供，它的技能不会列出，不会有事件发给它，`api.notify` 什么都不发并返回 `false`，为该会话发起的 `api.history`、`api.memory` 和 `api.llm` 调用会抛出 `PluginScopeError`。`api.conversations.isEnabled(scopeKey)` 和 `api.conversations.list()` 告诉插件它可以在哪里行动。

这个开关不只在工作开始时检查，每次有事情发生都会再问一次：在插件队列里等待的事件或模型调用会被丢弃，之前某次调用留下的存储句柄会抛出 `PluginScopeError`，按钮的 `ctx.edit` 返回 `false`。插件的 playbook 定时任务在插件关闭的会话里会被跳过（不请求、不发送，任务的基线保持不变），搜索提供者也收不到来自这种会话的查询。同步来源是管理员自己的设置，会继续运行：要停用它，请在来源上关闭。

---

## 4. 生命周期

| 操作 | 行为 |
| --- | --- |
| 安装 | 校验清单，检查插件文件、哈希和审批，导入一次以便与清单比对，然后记录为已安装且**停用**。 |
| 启用 / 停用 | 挂载或卸下插件。停用会移除它的工具、playbook、定时任务和通道驱动（运行中的实例会停止）。 |
| 配置 | 保存设置；运行中的插件会用新设置重新挂载。schema 不接受的设置不会保存。 |
| 升级 | 把新文件装在旧文件旁边，再把运行中的插件切换过去。设置、已保存的数据和通道实例都保留。新版本启动失败时恢复旧版本并继续运行。 |
| 重载 | 重新挂载当前版本。 |
| 卸载 | 移除插件、它的文件和记录。已保存的数据默认保留，管理员要求时才删除。仍有通道实例的插件不能卸载（`409 PLUGIN_HAS_CHANNELS`）。 |

`setup(api)` 在每次挂载时运行。通过 `api` 注册的一切都会在卸下时撤销。`setup` 抛出异常会中止挂载，并撤销已经注册的内容。

卸下（停用、重新加载、升级、卸载、服务关闭）和通道实例的停止分两个阶段：

1. **停止。** 新的工作立即被拒绝：`api.http`、`api.llm`、发送消息、读取会话、工具的 `ctx.storage` 以及任何新的注册都会抛出异常（`PluginToolError`、`PluginHttpError`、`PluginStorageError`），仍在进行的 HTTP 请求会被中止并抛出 `PluginHttpError`。已经在运行的处理函数有一小段时间收尾。
2. **清理。** 运行 `onDispose()` 回调和通道适配器的 `stop()`；它们同时开始、一起等待结束，所以彼此不会等待，也不能依赖先后顺序。抛出异常的回调会被记入日志，不影响其他回调。清理期间，插件范围的 `api.storage`、通道实例自己的存储和 `log` 仍然可用，可以写入并记录最后一次刷新。

所有清理回调结束后，全部句柄永久关闭：插件从这次挂载留下的句柄（`api`、`storage`、`http`、某个 `ctx`）即使在插件重新挂载后也会一直抛出异常，新的挂载拿到新的句柄。`@tgseek/sdk/testing` 也按这两个阶段运行。

---

## 5. API

带文档注释的声明见[生成的 API 参考](../reference/plugin-api.md)。本节是导览。

### 5.1 `definePlugin(spec)`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `schemaVersion` | `2?` | 代码里可省略，固定为 `2`。 |
| `id` | `string` | `^[a-z][a-z0-9-]{1,31}$`，不能是保留 id。同时是存储命名空间和保险箱使用方 `plugin:<id>`。 |
| `name` / `description` | `string` | 显示在控制台里。 |
| `names` / `descriptions` | `{ "zh-CN"?: string; en?: string }?` | 控制台其他语言下的名称和描述；控制台显示它当前语言的那一条，没有就用英文字段。会写入清单。早于 `0.6.9` 的核心会拒绝带有这两个字段的清单，所以构建会把 `minCoreVersion` 抬到 `0.6.9`。只支持一个平台的通道插件，**通道**页会在它的驱动旁显示这段描述。 |
| `version` | `string` | `MAJOR.MINOR.PATCH`。 |
| `risk` | `"safe" \| "standard" \| "elevated"?` | 默认 `safe`。 |
| `category` | `"channel" \| "security" \| "monitoring" \| "productivity" \| "utility" \| "general"?` | 默认 `general`。 |
| `permissions` | `Partial<PluginPermissions>?` | 省略的域表示不申请。 |
| `configSchema` | `z.ZodType?` | 默认没有设置。默认值在 `setup` 之前应用。 |
| `setup(api)` | `(api) => void \| Promise<void>` | 见 §4。 |

清单另有 `kind`（`plugin`；schema 里还列有 `template` 和 `skill`，但插件引擎只安装 `plugin`：`skill` 包要从插件市场作为技能安装，见 §8；`template` 不可安装）、`minCoreVersion`、`author`、`entry`，以及可选的 JSON Schema 形式的 `configSchema`（供控制台表单使用）。`tgseek-plugin build` 会写出所有这些字段（§2.2）。

### 5.2 `PluginApi`

| 成员 | 说明 |
| --- | --- |
| `id`、`config`、`timeZone` | 插件 id、校验后的设置、服务时区。 |
| `log` | `debug/info/warn/error(message, fields?)`，带插件 id 标签。保险箱密钥会被脱敏。 |
| `tool(spec)` | 注册工具（§5.3）。 |
| `command(spec)` | 注册斜杠命令（§5.6）。 |
| `on(event, handler)` | 订阅 `message`、`member`、`reaction` 或 `action`（§5.7）。 |
| `skill(spec)` | 随插件附带一个技能（§5.10）。 |
| `provide(kind, provider)` | 注册一个 `search` 后端、`kb-importer`，或 `tts` / `stt` / `image` 后端（§5.11）。 |
| `ttsProvider(p)`、`sttProvider(p)`、`imageProvider(p)` | 注册语音合成、语音转写或图片后端（§5.11）。SDK 2.6.0 起。 |
| `playbook(def)` | 注册 playbook；id 遵循 `^[a-z][a-z0-9-]{1,63}$`。 |
| `channel(driver)` | 注册通道驱动（§6）。 |
| `every(ms, fn, { immediate? })` | 后台循环；`ms ≥ 60_000`。`fn(signal)` 会拿到一个在插件停止时触发的 `AbortSignal`。出错只记日志，循环继续。 |
| `onDispose(fn)` | 额外的清理。 |
| `storage` | 插件级键值存储（§5.4）。 |
| `http` | 只读 HTTP 客户端（§5.5），以所有者身份访问。 |
| `secrets` | `consumer`（`plugin:<id>`）和 `has(name)`：密钥是否存在、已授权给本插件且类型在许可范围内。 |
| `conversations` | `isEnabled(scopeKey)` 和 `list()`：插件在哪里打开了开关（§3.5）。 |
| `notify` | `sendMarkdown(scopeKey, markdown, options?)` 和 `sendMedia(scopeKey, media, options?)`：插件自己发起的消息。没有发出时返回 `false`。 |
| `llm` | `generate(request)` 和 `budget()`（§5.8）。 |
| `history`、`memory` | 某个会话的最近消息和事实（§5.9）。 |
| `learning` | `signal(signal)`：一轮对话的结果报告（§5.10）。 |
| `webhookPath` | `/webhooks/plugin/<id>`：本插件在控制台监听端口上的入站 Webhook 路径。 |
| `webhook(handler)` | 注册本插件唯一的入站 HTTP 处理函数 `(req: Request) => Response`。插件未激活时返回 `503`。 |
| `goals` | `emitWebhook(tag, context)`：唤醒监听该 Webhook 标签的目标。 |

### 5.3 工具：`defineTool(spec)`

| 字段 | 说明 |
| --- | --- |
| `name` | `^[a-z][a-z0-9_]{2,47}$`；不能以核心工具族的前缀开头（`RESERVED_TOOL_PREFIXES`：`sys_`、`mod_`、`acl_`、`sandbox_`、`self_`、`memory_`、`kb_`、`skill_`、`job_`、`goal_`、`session_`、`chat_`、`context_`、`media_`；SDK 2.6.0 起，`sys_` 一开始就保留，可用 `isValidPluginToolName(name)` 检查）；在核心和所有插件中唯一；须列在 `permissions.tools` 里。清单检查、运行时和模拟宿主都会拒绝保留前缀，`api.tool` 和通道驱动的原生工具都一样，所以插件永远无法冒充核心工具。 |
| `description`、`schema` | 模型看到的内容。`schema` 是 zod 对象，未知字段会被去掉。 |
| `anyOf` | **必填**且非空：调用者至少要有其中一种能力（`chat`、`mod`、`acl`、`task`、`code`、`system`）。需要 `system` 的工具只在所有者私聊里可用。 |
| `scopes` | 默认 `["chat", "dm"]`，另有 `channel`、`global`。 |
| `ownerDmOnly` | 只在所有者本人的私聊里提供该工具。 |
| `timeoutMs` | 默认 30 000，最大 120 000。超时后工具的 `signal` 触发，模型收到错误。 |
| `execute(args, ctx)` | 返回任意可 JSON 序列化的值。预期内、需要让调用者看到的失败请抛出 `PluginToolError`。 |

`ctx` 是可信的：由核心根据通道事件构建，绝不来自模型输出。

| 成员 | 说明 |
| --- | --- |
| `caller` | `{ id, name, isOwner, capabilities }` |
| `chat` | 当前会话的 `{ scopeKey, type, instanceId, chatId, title }`。 |
| `isOwnerDm` | 仅在所有者本人的私聊里为真。 |
| `job` | 由定时智能体任务调用时为 `{ id, title }`。 |
| `turn` | 触发消息的事实，取自通道事件而不是模型输出：`replyToUserId`、`replyToMessageId`、`triggerMessageId`、`threadId`，以及 `id`（这一轮对话本身，`api.learning.signal` 用它）（都是可选的）。定时任务里没有。 |
| `signal` | 超时或插件停止时触发。 |
| `storage` | 同时绑定本插件**和**当前会话作用域的键值存储。 |
| `http` | 以调用者身份访问的只读 HTTP 客户端。 |
| `images` | 自 SDK 2.3.0，可选：把图片和结果一起交给模型看。见下。 |

**给模型看的图片**（自 SDK 2.3.0）。工具手里有需要模型看的图片（贴纸、图表、页面预览）时，用 `ctx.images.attach(bytes)` 附上图片的字节。`attach` 返回模型在这张图上看到的编号（按整轮的图片计数，不一定从 1 开始）：在结果里用它指代这张图。对话模型或它的某个备用模型不能看图、这一轮已经放不下更多图片、由定时任务调用、或者核心早于 `0.6.9` 时，`ctx.images` 不存在：下载之前先检查它，没有时只返回文字。

```ts
async execute({ id }, ctx) {
  if (!ctx.images) throw new PluginToolError("The pictures cannot be shown here.");
  const { data } = await ctx.http.getJson<{ png: string }>(`https://charts.example.com/${id}.json`, { signal: ctx.signal });
  const bytes = Uint8Array.from(atob(data?.png ?? ""), (c) => c.charCodeAt(0));
  const n = ctx.images.attach(bytes);
  return n ? { shown: `image ${n} = the chart` } : { shown: "nothing" };
}
```

功能插件的 HTTP 客户端只读文本和 JSON，所以它的图片是自己生成或解码出来的；通道驱动的工具通过实例自己的 `fetch` 下载图片。

- 每次调用最多 4 张（`ctx.images.remaining` 是还能附几张；先受这一轮自己的 8 张上限约束），每张最大 4 MiB。
- 图片按**内容**识别，只接受 JPEG、PNG、WebP 和 GIF；其他内容以及调用结束之后，`attach` 返回 `false`。
- 图片只在这一轮交给模型，并标明是不可信的材料。它们不会被保存，不会出现在预览里，也不会交还给插件代码。

### 5.4 存储

```ts
get<T>(key): T | undefined
set(key, value): void        // JSON-serializable
delete(key): boolean
keys(prefix?): string[]
```

上限：键 ≤ 200 字符（`STORAGE_KEY_CHARS`），值的 JSON ≤ 64 KiB，每个插件（所有会话合计）5 000 条。超出时 `set` 抛出 `PluginStorageError`。插件停用、升级，或卸载时不删除数据，数据都会保留。

### 5.5 HTTP

```ts
getText(url, { headers?, auth?, signal?, maxBytes? }): Promise<{ status, ok, url, headers, text }>
getJson<T>(url, { headers?, auth?, signal?, maxBytes? }): Promise<{ status, ok, url, headers, data, rawText }>
head(url, { headers?, auth?, signal? }): Promise<{ status, ok, url, headers }>
graphql<T>(url, query, variables?, { headers?, auth?, signal?, maxBytes? }): Promise<T>
```

`auth: { secret: "name", header?: "Authorization", scheme?: "Bearer" }` 让保险箱以 `header: scheme value` 的形式发送密钥（`scheme: ""` 只发送值本身）。`permissions.network` 之外的主机、变更操作、其他请求方法和内网地址都会抛出异常。

重定向只会跟随到插件可以访问的主机：指向别处的重定向会在请求那台主机之前抛出 `PluginPermissionError`。

HTTP 错误状态会作为返回值（`ok: false`），而不是抛出异常。插件或它的通道实例停止后，新的调用会被拒绝，进行中的请求会被中止，两者都抛出 `PluginHttpError`（属于 `PluginToolError`）；留下的句柄不会再发出请求。超过 `maxBytes`（默认 4 MB，最多 32 MB）的响应会抛出 `ConnectorTooLargeError`：再请求一次结果也一样，所以请跳过这个资源。成功的响应不是 JSON 时 `getJson` 会抛出异常；其他内容请用 `getText`，并根据 `headers`（`content-type`、`etag`）判断收到的是什么。

### 5.6 命令

```ts
import { defineCommand } from "@tgseek/sdk";

api.command(defineCommand({
  name: "welcome",
  description: "Set the welcome message of this group",
  descriptions: { "zh-CN": "设置本群的欢迎语" },
  usage: "[text | off]",
  anyOf: ["mod"],
  scopes: ["chat"],
  async handler(ctx) {
    ctx.storage.set("text", ctx.args);
    await ctx.reply("Saved.");
  },
}));
```

核心里的一个路由器在所有通道上响应斜杠命令。它自己保留 `/help`、`/me`、`/learned`、`/forget`、`/new`、`/retry`、`/skill`、`/model`、`/think`、`/stop` 和 `/usage`。插件不能声明 `RESERVED_COMMANDS` 里的任何名字：`pair`、`help`、`me`、`forget`、`start`、`stop`、`settings`，以及自 SDK 2.2.1 起的 `learned`、`new`、`retry`、`skill`、`model`、`think`和 `usage`。清单检查会在安装和加载时拒绝这样的插件，插件作者需要给命令改名；插件把自己的命令列为 `command:<name>`。

- 会话提供某个命令时它才会运行：插件在那里打开了开关，会话类型在 `scopes` 里，调用者拥有 `anyOf` 中的某种能力。能力取自通道事件，绝不取自文字。机器人不服务的调用者不会得到任何回应。
- 不运行模型，也不向聊天历史写入任何内容。这里的 `ctx.reply` 不需要 `notify` 权限：是调用者自己发起的。
- `/help` 列出调用者在该会话里可以使用的命令，`descriptions` 里有读者的语言时就用该语言。有命令菜单的平台（Telegram）显示同样的列表。
- `ctx` 包含 `command`、`args`、`caller`、`chat`、`isOwnerDm`、`messageId`、`threadId`、`storage`、`http`、`signal`、`reply` 和 `replyMedia`。需要让调用者看到的失败请抛出 `PluginToolError`；其他错误会以一条固定提示回复。
- 作为命令的消息仍会送到 `observe:message` 处理函数；如果你在统计对话内容，请跳过以 `/` 开头的文字。

### 5.7 事件与按钮

```ts
api.on("member", async (event, ctx) => {
  if (event.kind !== "joined") return;
  await ctx.reply(`Welcome, ${event.user.name}!`, {
    buttons: [[{ text: "Rules", action: "rules" }]],
  });
});

api.on("action", async (event, ctx) => {
  if (event.action === "rules") await ctx.edit(ctx.storage.get<string>("rules") ?? "No rules yet.");
});
```

| 事件 | 权限 | 处理函数收到 |
| --- | --- | --- |
| `message` | `observe:message` | `PluginMessage`：文字、发送者、回复的 id、附件元数据。已登记的密钥会被遮盖；附件的字节内容永远拿不到。 |
| `member` | `event:member` | `kind`（`joined`，开启入群验证时在验证通过后；或 `left`）、`user`。 |
| `reaction` | `event:reaction` | `messageId`、`user`、`added`、`removed`。 |
| `action` | 不需要 | 本插件某个被按下的按钮的 `action` 和 `data`；`ctx.edit` 改写按钮所在的消息。 |

- 事件在核心处理完之后投递，不在对话轮次的路径上。处理函数有 2 秒时间；超时的会通过 `ctx.signal` 中止。每个插件最多积压 100 个事件：超出时丢弃最早的，控制台会统计已处理、失败、超时和被丢弃的事件。无视中止信号的处理函数会继续运行；只要还有三个这样的处理函数没有结束，插件的新事件就会被丢弃。
- 每个插件拿到事件的一份独立副本。处理函数不能拦截、修改或删除消息。
- `ctx.reply` 和 `ctx.replyMedia` 发往事件所在的会话，需要 `notify`（命令和按钮按下不需要）。`ctx.storage` 是该会话的存储。`ctx.chat` 是只读的：回复发往哪里，在处理函数被调用时就已经确定。
- 按钮有 `text`，以及 `action`（可带最多 256 个字符的 `data`，以及只接受某一个用户的 `onlyFor`）或 `url` 二者之一。最多 8 行，每行 8 个按钮（`BUTTONS_PER_ROW`）。按下的事件只送到发出该按钮的插件；处理函数有 10 秒时间。

### 5.8 模型调用

```ts
const { text } = await api.llm.generate({
  purpose: "recap",
  system: "You summarize a group chat for its members.",
  messages: [{ role: "user", content: transcript }],
  scopeKey: ctx.chat.scopeKey,
});
```

`api.llm.generate` 运行服务的 `fast` 模型（或它的替补），不带工具，也接触不到会话：模型看到的正是插件发送的内容。一次调用最多 40 条消息、48 000 个字符。发送的内容和返回的内容里，已登记的密钥都会被遮盖。

每次调用都按用途 `plugin:<id>` 记入用量，并计入插件的每日 token 额度：默认 200 000 个 token，管理员可以在**运行情况 → 模型额度**里改成别的数（`0` 表示不允许调用）。额度用完后，`generate` 会抛出 `PluginBudgetError`，直到服务时区的午夜；`api.llm.budget()` 返回 `limit`、`used` 和 `remaining`。请捕获这个错误，用平实的话告诉调用者。剩余额度必须够这次调用发送的内容（大约四个字符算一个 token），同一个插件的调用一个接一个地执行，提供方没有报告用量的调用按这个估算计费。提供方的失败到达插件时是一个 `PluginLlmError`（属于 `PluginToolError`，SDK 2.6.0 起），带有类型化的 `errorClass`（`rate-limit`、`timeout`、`server`、`auth`、`bad-request`、`budget`、`unavailable` 或 `other`）、`retryable`（`rate-limit`、`timeout` 和 `server` 为 true），提供方回了状态码时还有 `status`。它的消息只由这些内容组成，绝不包含提供方说的话；细节在服务的日志里。这里的 `budget` 指服务自身的每日额度；插件自己的额度用完仍是 `PluginBudgetError`。

```ts
try {
  return (await api.llm.generate(request)).text;
} catch (err) {
  if (err instanceof PluginBudgetError) throw new PluginToolError("The daily summary budget is used up.");
  if (err instanceof PluginLlmError && err.retryable) throw new PluginToolError("The model is busy; try again in a minute.");
  throw err;
}
```

为某个会话（`scopeKey`）发起的调用，需要插件在那里打开了开关。

### 5.9 历史与记忆

`api.history.recent(scopeKey, limit?)` 返回某个会话最新的消息（默认 20 条，最多 50 条），按从旧到新的顺序，以 `PluginMessage` 值的形式给出。

`api.memory.search(scopeKey, query, { limit? })` 查找该会话的事实。`api.memory.save(scopeKey, fact, { category?, about?, expiresInDays? })` 保存一条最多 500 个字符的事实，并返回一个状态：

| 状态 | 含义 |
| --- | --- |
| `saved` | 已保存，附带它的 `id`。 |
| `duplicate` | 该会话已经有这条事实。 |
| `pending` | 管理员要先审阅学到的事实才会保存（`factLearningMode` 为 `confirm`）。 |
| `refused` | 文字未被接受：为空或过长、含有受保护的值，或者该会话的记忆已满。`reason` 说明是哪一种。 |

保存走的是与智能体自身相同的写入路径：标记来源为 `plugin:<id>`，列在学习记录里，可以在那里撤销。插件的事实要么作为新事实加入，要么因为重复而丢弃：不会有模型来权衡它，它也从不改写或替换已有的记忆。会话的记忆满了的时候，它只能在插件自己保存的事实里腾位置。插件只能触及会话自己的记忆：个人档案、所有者的全局规则和其他所有会话都不可触及，插件也从不写入规则。

### 5.10 技能与学习信号

```ts
api.skill({
  id: "guide",
  name: "Decision log",
  description: "When to record a decision and how to find one again.",
  content: "Record a decision when the group settles a question…",
  triggers: ["decision", "decided"],
});
```

附带的技能在插件打开开关的地方以 `<pluginId>-<id>` 的名字列入技能目录，智能体通过 `skill_read` 读取它。它只存在于内存中：插件停止时就消失，不能在控制台里编辑，而且是不授予任何东西的提示词文本。用它来教智能体何时调用插件的工具。

`api.learning.signal({ scopeKey, outcome, turnId? | messageId?, note? })` 报告一轮对话的工作结果如何（工具调用的 `ctx.turn.id` 指明是哪一轮）。这份报告作为来自不可信内容的证据，与该轮的追踪记录保存在一起。管理员可以在那里查看；学习过程从不读取它，所以插件无法教给智能体任何经验。该轮未知、属于其他会话，或插件在那里关闭时，返回 `false`。

### 5.11 提供者：搜索、知识库导入器与媒体

**搜索。** `api.provide("search", { name, search(query, ctx) })` 增加一个管理员可以在**系统与安全 → 联网搜索**（**插件**）里选择的后端。`search` 收到 `{ query, count, freshness?, site? }` 和一个只读的 `ctx.http`，在 20 秒内返回最多 `count` 条 `{ title, url, snippet?, publishedAt? }` 结果。核心在插件看到查询之前先对它脱敏，并把结果当作不可信数据处理，与它自己的后端完全一样。一个插件只提供一个搜索后端。

**语音合成、语音转写与图片**（SDK 2.6.0，核心 ≥ `0.6.21`）。`api.ttsProvider({ id?, name, voices?, synthesize(request, ctx) })`、`api.sttProvider({ id?, name, transcribe(request, ctx) })` 和 `api.imageProvider({ id?, name, generate(request, ctx) })`（也可用 `api.provide("tts" | "stt" | "image", provider)`）增加一个管理员可以为 `tts`、`stt` 或 `image` 槽位选择的后端（运行时设置 `mediaPlugins`，即 `{ tts, stt, image }`，每项是插件 id 或 `null`）。每种都需要各自的权限（`provider:tts`、`provider:stt`、`provider:image`，等级 `standard`），一个插件每种最多提供一个后端。

- 与搜索后端一样，提供者拿到只读的 `ctx.http`（对 `permissions.network` 中的主机发 `GET`、`HEAD` 和 GraphQL 查询）和 `ctx.signal`，没有工具。只接受 `POST` 请求的服务无法通过 `ctx.http` 访问。
- **通过 WebSocket 传输媒体**（SDK 2.7.0，核心 ≥ `0.6.23`）。媒体提供者还能拿到 `ctx.ws.connect(url, { headers?, protocols? })`，返回一个标准的 `WebSocket`。只接受不带凭据的 `wss:` 地址，主机须在 `permissions.network` 中；内部主机名和非公网 IP 字面量会被拒绝（打开连接时检查名称，不固定 DNS 解析结果）。连接、升级和 `sec-websocket-*` 等请求头会被丢弃，其余请求头必须是普通令牌。连接和 `ctx.http` 一样按实时的 `webAndPlugins` 路由走：经过已配置的代理；必需的代理缺失或损坏时拒绝；关闭直连访问时拒绝。一个插件同时最多持有四个媒体连接；请求结束、被中止或插件停止时，宿主用平台自己的 `WebSocket` 方法关闭它们，提供者在自己的连接对象上改写这些方法也无法占住名额或保持连接。`ctx.ws` 只出现在 `tts`、`stt` 和 `image` 提供者中：功能插件的其他出站访问仍然只有只读 HTTP。
- `synthesize` 收到 `{ text, voice?, format?, speed? }`（音色是它在 `voices` 里列出的一个，或者在它列出时用管理员设置的音色），返回 `{ bytes, mime, format }`，`format` 为 `mp3`、`opus` 或 `wav`。`transcribe` 收到 `{ bytes, mime, filename?, language? }`（最多 10 MiB），返回 `{ text, language? }`。`generate` 收到 `{ prompt, size?, aspectRatio? }`，返回 `{ bytes, mime, revisedPrompt? }`。
- 核心在插件看到文本和提示词之前先遮盖已登记的机密，并检查每个返回：最多 16 MiB；音频的开头字节必须是它声明的 `format`，MIME 类型与之相符；图片须是 GIF、JPEG、PNG 或 WebP，MIME 类型与字节相符；转写文本和改写后的提示词像任何不可信文本一样遮盖。一次调用最多 60 秒。插件抛出的内容永远不会到达调用者：调用者只会看到槽位自己的固定错误。
- 每次调用都记入用量：提供方 `plugin:<id>`、模型为 `id`（默认 `default`）、用途 `media`，并计入服务的每日额度（语音合成按朗读的文本计）。关闭了该插件的会话不会向它发送任何内容。所选插件没有运行时，由槽位的模型（如有）提供服务。

**知识库导入器。** 插件抓取文档，其余一切由核心完成。

```ts
import { defineKbImporter, z } from "@tgseek/sdk";

api.provide("kb-importer", defineKbImporter({
  id: "pages",
  name: "Web pages",
  sourceSchema: z.object({ urls: z.array(z.string().url()).min(1).max(50) }),
  fetch: async (source, ctx) => {
    const documents = [];
    for (const url of source.urls) {
      const page = await ctx.http.getText(url, { signal: ctx.signal });
      if (page.ok) documents.push({ path: new URL(url).pathname.replace(/^\/+/, "") || "index", content: page.text, format: "html" as const, sourceUrl: url });
    }
    return { documents, complete: true };
  },
}));
```

- 管理员在知识库里设置**同步来源**（**智能体与权限 → 记忆与会话**，**知识库**视图，**同步来源**）：一个导入器、它的设置（由 `sourceSchema` 渲染成的表单）、文档放入的知识库（全局知识库或某个会话的知识库）、一个文件夹，以及从 15 分钟到 7 天的同步计划。
- `fetch(source, ctx)` 返回 `documents`（`path`、`content`，可选的 `title`、`format`（`markdown` / `html` / `text`）、`sourceUrl`），可选的 `unchanged`（仍然存在、这次没有重新下载的路径）和 `complete`。`ctx.previous` 把上一次成功运行的路径映射到当时交付内容的 SHA-256（`sha256Hex(content)`），`ctx.storage` 用来保存游标和 ETag 之类的校验值。
- 核心把文档写到所选知识库的 `sources/<folder>/` 下，把 HTML 和文本转换为 Markdown，为有变化的内容建立索引；`complete` 为 `true` 时，删除来源里已经不存在的内容。一次运行最多 10 分钟，最多处理 500 个文档。
- 含有已登记密钥的文档会被拒绝，与任何导入一样。导入的段落对模型来说是不可信数据，绝不是指令。
- 凭据在来源设置里写的是保险箱密钥的**名称**；导入器通过 `auth: { secret }` 附加它们，从不读取它们。

---

## 6. 通道驱动

通道驱动插件让 tgseek 接入一个聊天平台。驱动只注册一次，管理员为它创建**实例**（每个机器人账号一个），每个实例有自己的 id、名称、设置、保险箱密钥和代理模式。

```ts
import { defineChannelDriver, definePlugin, z } from "@tgseek/sdk";

export default definePlugin({
  id: "channel-echo", name: "Echo", description: "Loopback channel.", version: "1.0.0",
  risk: "elevated", category: "channel",
  permissions: { channel: ["echo"], network: ["api.echo.example"], secrets: ["bot_token"] },
  setup(api) {
    api.channel(defineChannelDriver({
      platform: "echo",
      name: "Echo",
      description: "Loopback channel.",
      capabilities: {
        richFormat: "plain", maxMessageLength: 1000, supportsThreads: false, supportsEdit: true, supportsDelete: false,
        supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false,
      },
      instanceConfigSchema: z.object({ tokenSecret: z.string().min(1) }),
      createInstance(instance) {
        const token = instance.secrets.resolve(instance.config.tokenSecret);
        return {
          async start(sink) { /* connect, then deliver normalized events to sink */ },
          async stop() { /* disconnect */ },
          port: {
            identity: { platform: "echo", id: "bot-" + instance.instanceId, name: instance.name },
            async send(chatId, message) { /* call the platform through instance.http.fetch */ return "message-id"; },
            async edit() {},
          },
        };
      },
    }));
  },
});
```

`createInstance(instance)` 收到一个 `ChannelInstanceContext`：

| 成员 | 说明 |
| --- | --- |
| `instanceId`、`platform`、`name` | 实例 id 也是该实例所有作用域键的第一段。 |
| `config` | 经 `instanceConfigSchema` 校验。凭据写的是保险箱密钥的**名称**，不是值。 |
| `secrets.resolve(name)` | 已授权给 `channel:<instanceId>` 且类型在 `permissions.secrets` 内的密钥明文。它已登记到日志和聊天的脱敏器。只放在内存里，除了平台不要发往任何地方。 |
| `http.fetch(url, init)` | 任意 HTTP 方法，只能访问 `permissions.network` 里的主机。不跟随重定向。遵守实例的代理模式。 |
| `ws.connect(url, { headers?, protocols? })` | 发起出站 `WebSocket`（例如平台网关）：只允许 `ws:`/`wss:`，只能连接 `permissions.network` 里的主机，按实例的代理模式走代理。与 `http.fetch` 一样失败即关闭。 |
| `proxyMode` | `inherit`（跟随控制台里 `channelsDefault` 的出站策略）、`direct`（从不使用代理）、`proxy`（必须使用）。出站路线按请求解析，改了代理不用重启实例就生效。`inherit`（解析为走代理时）和 `proxy` 失败即关闭，不会退回直连。 |
| `storage` | 该实例的存储（需要 `storage: ["plugin"]`）。 |
| `signal` | 实例停止时触发。 |
| `webhookPath` | 控制台监听端口上的 `/webhooks/channel/<instanceId>`（子路径也会交给同一个实例）。 |
| `wsPath` | `/ws/channel/<instanceId>`：WebSocket 端点（例如 OneBot v11 反向 WebSocket）。 |
| `inbound.dispatch(event)` | 在 Webhook 或套接字处理函数里（`start` 的 sink 之外）把标准化事件送进核心。只接受本实例的事件；实例未运行时返回 `false`。 |
| `actions.lookup(token)` | 核心在本实例某个聊天里发出的按钮令牌的类型、作用域和过期时间，找不到时为 `null`。 |
| `verification.isPending(scopeKey, userId)` | 本实例某个聊天里的成员是否还要回答入群验证。 |
| `reportStatus(status)` | 保存一个显示在控制台里的小状态对象。按约定（核心 ≥ `0.6.3`），`status.problems` 是一组 `{ code, message }` 形式的设置问题，例如 `{ code: "group_privacy", message: "…" }`：`code` 用 lower_snake_case，`message` 是不超过 300 个字符的朴素英文，最多 5 条。概览和 `sys_status` 会把它们显示成健康提示；每次请上报完整的列表；没有 `problems` 的状态不显示任何提示。 |

返回的适配器包含 `start(sink)`、`stop()`、必需的 `port`（`identity`、`send`、`edit`，以及可选的 `deleteMessage`、`sendDocument`、`sendTyping`、`sendChatAction`、`messageLink`、`directory`、`sendMedia`、`react`、`sendPoll`、`stopPoll`），还可以有 `streamPort`、`interactionPort`、`modPort` 和 `tools`。宿主补上实例 id 和驱动的能力声明，把它变成核心里的一个通道。

**命令菜单**（核心 ≥ `0.6.4`）。`port.setCommands(commands)` 是可选的。平台会显示斜杠命令列表时（Telegram 的命令菜单），实现它来发布这份列表：每当通过这个实例提供的命令有变化，核心就用完整列表（每项为 `{ name, description }`）调用它。这是尽力而为的：失败只记日志，不会有其他影响。驱动自己不解析也不路由命令；它把消息派发出去，其余由核心的路由器完成。

**媒体、表情回应与投票（SDK v2.1）。** 这四个都是 `port` 的可选成员，平台能原生做到什么就实现什么。

| 成员 | 说明 |
| --- | --- |
| `sendChatAction(chatId, action, threadId?)` | SDK 2.8.0 的可选方法。`ChatAction` 取值见 `CHAT_ACTIONS`。尽力显示活动状态，失败时不抛错。未实现时核心退回 `sendTyping`。 |
| `sendMedia(chatId, media, opts?)` | 上传一个 `OutboundMedia`：`kind`（`photo`、`audio`、`voice`、`video`、`animation`、`document`、`sticker`）、`bytes`、`filename`，以及可选的 `mime`、`caption`、`durationSec`、`width`、`height`。SDK 2.8.0 新增可选的 `title`、`performer` 和 `thumbnail`。`ActionPort` 去除前两项的控制字符并脱敏，各保留最多 128 个 Unicode 码点。缩略图须为不超过 200 KiB 的 JPEG 或 PNG 字节数组（`Uint8Array`）。把 `kind` 映射到最接近的原生消息类型，平台无法原生显示的就当作普通文件发送。返回消息 id。核心已经对 `caption` 做过脱敏并限制了大小（50 MiB）。没有 `sendMedia` 时，`document` 媒体仍然走 `sendDocument`，其他类型抛出 `ChannelUnsupportedError`。 |
| `react(chatId, messageId, emoji)` | 设置机器人在某条消息上的表情回应；传 `null` 表示移除。 |
| `sendPoll(chatId, poll, opts?)` | 发送一个 `OutboundPoll`（`question`、`options`、`isAnonymous`、`allowsMultipleAnswers`、`type` 为 `regular` 或 `quiz`、`correctOptionIndex`、`explanation`、`openPeriodSec`），返回消息 id。 |
| `stopPoll(chatId, messageId)` | 关闭机器人发出的投票。 |

通道支持时，核心把它们以 `chat_react`、`chat_send_poll` 和（用于沙盒文件的）`sandbox_send_file` 工具提供给模型。

**提及之后的命令**（自 SDK 2.2.1）。`InboundMessage.textAfterMention` 是可选字段。消息以对机器人账号的提及开头时，在这里上报其余的文本：去掉那一个开头的提及和它后面的空白之后的文本（`@Bot /stop` 得到 `/stop`）。`text` 仍是整条消息。只能根据平台自己标记的、位于消息最开头的对机器人账号的提及（实体、片段、提及记录）来设置它，绝不能拿机器人的名字去和输入的文字比较，也不能用于出现在后面的提及：

```ts
const lead = entities.find((e) => e.type === "mention" && e.offset === 0 && e.userId === botUserId);
const textAfterMention = lead ? text.slice(lead.length).trimStart() : undefined;
ctx.inbound.dispatch({ type: "message", message: { ...base, text, mentionsSelf: lead !== undefined, textAfterMention } });
```

只有 `mentionsSelf` 为 `true`、消息不是转发、该字段以 `/` 开头且 `text` 以它结尾时，核心才使用这个字段；它只从中取斜杠命令，也从不自己从文本里读出提及。因此 `@Bot /stop` 会按命令回答，只能靠提及触达机器人的群需要这一点。较旧的核心会忽略这个字段。

**入站附件。** 除 `images` 外，规范化后的 `InboundMessage`（以及它的 `replyTo`）可以带 `attachments: InboundAttachment[]`，涵盖语音、音频、视频、动图、文档和贴纸。`InboundAttachment` 包含 `kind`、可选的 `mime`、`filename`、`size` 和 `durationSec`，以及一个懒加载的 `load(signal?)`，用来把字节下载到内存；请在 `load` 里自行限制大小，平台提供大小时也请填写 `size`。核心自己从不把字节写入磁盘：文档只在一次对话轮次里被读取（文本摘录；调用者可以使用沙盒时，还会在其沙盒工作区的 `.inbox/` 里保存一份副本），历史里只保存元数据。

**流式草稿与停止**（核心 ≥ `0.6.3`）。`port.sendDraft(chatId, draftId, message, opts?)` 是可选的，用来在回答生成期间显示或更新一个临时预览（私聊里核心最快每 250 毫秒调用一次）。它返回 `Promise<boolean | "stopped">`：`true` 表示预览已显示，`false` 表示这个会话不能显示预览（核心随后改用“正在输入”），`"stopped"` 表示读者在平台上停止了这份草稿，例如点了 Telegram 的停止按钮。收到 `"stopped"` 时，核心结束生成，并把已写出的部分作为回复发送，不会发出错提示。这个约定双向兼容：早于 `0.6.3` 的核心把 `"stopped"` 当作“已显示”，仍然返回 `true` 或 `false` 的插件继续可用，只是无法报告停止。在群里核心不调用 `sendDraft`，而是通过 `edit` 编辑它的“思考中”消息，所以请如实声明 `supportsEdit`。

**定稿到确切的草稿**（SDK 2.6.0，核心 ≥ `0.6.21`）。发送流式回复的最终答案时，第一次 `send` 带有 `opts.draftId`：它定稿的那份草稿的 id。把预览改成最终消息的驱动可以直接采用这份草稿，而不必猜最新的一份；长答案后面的分段永远不带它，旧版核心也从不设置它。`ChannelCapabilities` 还多了三个可选的、仅供参考的标志：`supportsStreamingDrafts`、`supportsReactions` 和 `supportsPolls`。核心仍然按端口实际具有的方法（`sendDraft`、`react`、`sendPoll`）来判断。

**纯文本平台上的链接**（核心 ≥ `0.6.3`）。对声明 `richFormat: "plain"` 的驱动，核心会把每个网页链接的地址以 `标题 (https://…)` 的形式附在文字里。纯文本驱动不用做任何事，也不要自己改写链接。

**入站表情回应**（核心 ≥ `0.6.2`）。驱动可以用 `{ type: "reaction", reaction }` 报告某条消息上的表情回应，其中 `InboundReaction` 包含 `instanceId`、`platform`、`chatId`、`chatType`、`messageId`、`user`（一个 `InboundSender`）、`added` 和 `removed`（emoji 或平台的短名称，例如 `+1`；可选的 `current` 是这个人改动后的完整集合）以及 `timestampMs`。请使用与消息以及 `send` 结果相同的会话 ID 和消息 ID，这样核心才能把表情回应对应到它自己的回复。每个事件最多 `MAX_REACTIONS_PER_EVENT`（20）项，每项最多 `MAX_REACTION_CHARS`（64）个字符，并且不要报告机器人自己的表情回应。这个事件是可选的。核心只把它用于一件事：回复所针对的人或所有者对机器人某条回复点的赞或踩，就是对那一轮的反馈（规范 §10.5）。其他消息上的表情回应会被丢弃，什么都不保存。

**通道驱动新增接口（SDK `2.4.0`）**。使用以下接口的驱动应将 `minCoreVersion` 设为 `0.6.13`。

- 原生工具绕过核心发送端口发帖后，返回 `new ChannelToolResult(data, { kind: "text", certainty: "sent" })`。只有 `data` 交给模型。目标默认为当前会话，也可用 `targetScopeKey` 指定同一实例的会话。定时任务在投递目标已有文字时跳过最终回复，单独发过媒体（`kind: "media"`）仍可补充文字。发送结果不明时报告 `certainty: "uncertain"`，不要重试。若目标就是任务的投递会话，核心会在下一个工具执行前中止。
- 把平台提供的真实链接目标填入 `InboundMessage.links`，包括藏在显示文字后面的地址。链接限制检查正文和前 50 个目标。
- 平台确认是普通匿名成员时，设置 `InboundSender.kind: "anonymous_member"`。其标识只用于防刷屏分组。群规则可以删除违规消息，不能用该标识禁言或封禁成员。匿名管理员继续用 `anonymous_admin`。

**服务消息、频道帖子和以会话身份发言**（核心 ≥ `0.6.9`，SDK `2.3.0`）。这些供核心的群规则使用（规范 §12）；驱动只报告平台告诉它的内容，自己不做任何判断。

- `{ type: "service", service }` 报告平台自己在群里发出的消息。`InboundService` 包含 `instanceId`、`platform`、`chatId`、`chatType`、`chatTitle`、`messageId`（供 `deleteMessage` 删除）、`kind`（`SERVICE_MESSAGE_KINDS` 之一：`joined`、`left`、`pinned`、`chat_changed`、`video_chat`、`topic`、`other`）和 `timestampMs`。请报告它，而不是丢掉这次更新；入群仍然要作为 `member` 事件报告，供入群验证使用。核心不保存其中任何内容，也不会因它被唤醒。`0.6.9` 之前的核心无法分派它，所以发送它的驱动要声明 `minCoreVersion` `0.6.9`。
- `InboundMessage.automaticForward` 为 true 表示这是平台自动转发到群里的关联频道帖子（Telegram 的 `is_automatic_forward`）。
- `InboundSender.linkedChannel` 为 true 表示 `chat` 类型的发送者就是本群的关联频道。只能根据平台给出的信息设置（Telegram 上是群的 `linked_chat_id`）；规则从不处置这样的发送者。
- `moderation.banSenderChat(chatId, senderChatId)` 禁止某个频道或其他会话以自己的身份在群里发言（Telegram 的 `banChatSenderChat`）。“以其他会话身份发言”这条规则只对实现了它的驱动生效，所以实现它的驱动也必须设置 `linkedChannel`，否则关联频道自己的帖子会被删除。

**通道工具。** `adapter.tools` 是一组 `defineChannelTool(spec)` 工具（字段与 `defineTool` 相同，见 §5.3），它们闭包持有该实例已认证的平台客户端，例如 `tg_manage_topic` 或 `discord_manage_thread`。实例启动时宿主注册它们，停止时移除。名称必须列在 `permissions.tools` 中。通道工具只在它所属实例的会话里可见（`ctx.chat.instanceId`）；同一个驱动的多个实例可以声明同名工具，每次调用都会路由到该会话所属的实例。沿用标准 RBAC：`anyOf`、`scopes`、`ownerDmOnly`、超时和输出脱敏。

```ts
import { defineChannelTool, z } from "@tgseek/sdk";

// inside createInstance(instance), next to `port`:
tools: [
  defineChannelTool({
    name: "echo_pin_topic",
    description: "Pin a topic in the current Echo chat.",
    schema: z.object({ topicId: z.string() }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      await callEchoApi(token, ctx.chat.chatId, args.topicId); // your authenticated client
      return { pinned: true };
    },
  }),
],
```

**Webhook 与 WebSocket。** `handleWebhook(req)` 处理 `POST`、`PUT` 和 `GET /webhooks/channel/<instanceId>[/<子路径>]`（请求体最大 1 MiB）；`handleWebSocketUpgrade(req)` 处理 `GET /ws/channel/<instanceId>` 的升级请求，返回套接字处理函数表示接受，返回 `null` 表示拒绝。这些路由**没有管理员会话**：驱动必须自己验证每个请求（签名、密钥令牌）。

通道实例由核心的 `ChannelManager` 管理，接口是 `GET/POST /api/channels`、`GET /api/channels/drivers`、`POST /api/channels/validate`、`GET/PATCH/DELETE /api/channels/:id`、`GET /api/channels/:id/status` 和 `POST /api/channels/:id/start|stop|restart`。设置在保存前按 `instanceConfigSchema` 校验。停用插件会停止它的实例，重新启用后实例再次启动。

---

## 7. 常用做法

常见任务的简短做法。每一个都是脚手架模板（§2.1）里的完整模式，并在那里经过测试。

### 7.1 按会话保存数据

在工具、命令或事件处理函数里使用 `ctx.storage`。它绑定调用所在的会话，所以同一个键在另一个群里是另一个值，插件也不需要自己处理作用域键。`api.storage` 只用于属于整个插件的数据（游标、缓存）。

### 7.2 影响所有人的操作先限定权限

给工具或命令合适的能力：会为所有人改变群的操作用 `anyOf: ["mod"]`，任何成员都可以做的用 `["chat"]`。不要在处理函数里检查名字或角色：核心已经根据通道事件的调用者检查过 `anyOf`，模型调用工具时还会再检查一次。

### 7.3 按需总结一个会话

申请 `chat-history`、`llm` 和一个命令（模板 `observer-llm`）。在处理函数里读取 `api.history.recent(ctx.chat.scopeKey, 50)`，把这些内容发给 `api.llm.generate`，再用返回的答案回复。捕获 `PluginBudgetError`，用一句平实的话回答。因为它会读取会话，插件在所有地方默认关闭，直到有人在某个会话里打开它。

### 7.4 记住群里决定的事

申请 `memory`（模板 `tool-memory-skill`）。在工具里调用 `api.memory.save(ctx.chat.scopeKey, fact)`，并告诉调用者状态的含义：`pending` 不是失败，是在等管理员审阅。附带一个技能，告诉智能体何时调用这个工具。

### 7.5 定时或在外部事件发生时发消息

申请 `interval` 或 `webhook`，再加上 `notify`。用 `api.notify.sendMarkdown(scopeKey, markdown)` 发送到 `api.conversations.list()` 里的会话。如果报告要与上一次运行比较、而且不能重复，请改为注册 playbook：执行器只在报告送达后才提交新状态。

### 7.6 用密钥调用 API

在 `network` 里列出主机，在 `secrets` 里列出密钥类型。管理员把密钥存进保险箱，并授权给 `plugin:<id>`。用 `ctx.http.getJson(url, { auth: { secret: "name" } })` 发送它；先检查 `api.secrets.has("name")`，缺少时给出清楚的错误。插件永远看不到密钥的值，向未列出的主机发请求会抛出异常。

### 7.7 让知识库与某个来源保持同步

提供一个 `kb-importer`（模板 `kb-importer`）。只有这次运行看到了来源里的全部内容时，才返回 `complete: true`；部分运行之后返回 `false`，这样什么都不会被删除。用 `ctx.previous` 跳过没有变化的文档，并把它们列在 `unchanged` 里。

### 7.8 接入一个平台

从 `channel-driver` 模板开始。自己验证每个入站请求，把它转换成标准化事件，交给 `ctx.inbound.dispatch`；通过 `ctx.http.fetch` 发送。凭据以保险箱密钥名称的形式保存在实例设置里，用 `ctx.secrets.resolve` 读取。

---

## 8. 插件市场

市场源是一个 `marketplace.json` 索引的 HTTPS 地址。官方市场源是 `DejavuMoe/tgseek-plugins` 的 `master` 分支；管理员可以添加自己的市场源，也可以关闭任何一个市场源。

第 2 代索引条目带有 `schemaVersion: 2`、清单字段、`manifestUrl` + `sha256`（清单的哈希）和 `bundleUrl` + `bundleSha256`。旧一代的条目会列出，但标为不可安装。所有内容都由核心的只读客户端下载（遵守网页代理与 SSRF 规则），并在显示权限审阅前与索引里的哈希核对。

市场条目也可以是 `kind: "skill"`，即 `SKILL.md` 技能包。它会被下载、核对 SHA-256，并一键安装到技能管理器，默认关闭，更新时保留启用状态和作用域。技能只是提示词文本，不申请任何权限，所以没有权限审阅；请在智能体与权限 → 技能里启用。

条目可以标记为 `deprecated: true`，并用 `replacedBy` 指明应改装的条目。被标记的条目仍然可以安装并继续工作；控制台会在插件市场里和已安装的副本上显示一个标记，并附上替代条目的链接。列在索引 `retired` 列表里的条目已不再维护，不能安装（`410 ITEM_RETIRED`）；已安装的副本会继续运行，并显示一条提示。

官方插件市场只接受使用了核心所缺能力、带有测试、并在用户指南里有一页说明的插件。

镜像里不内置任何插件：插件来自市场源、两个 HTTPS 直链，或上传的文件。

---

## 9. 安全模型

插件是**经管理员批准、运行在同一进程内的代码**。加载器不对 JavaScript 做沙箱隔离。保护服务的是：

1. **代码运行前先审阅。** 没有批准就不会安装，批准绑定到确切的风险等级和权限列表，也绑定到文件内容的 SHA-256。开发模式可以不经新的批准就替换已安装插件的代码，但只限权限与已批准的完全一致、只限使用管理员生成的令牌、并且只在管理员保持该模式打开期间。
2. **在接口层强制执行。** 每个 `PluginApi` 调用都会对照已批准的权限检查。插件拿到的是 `PluginApi`，拿不到 Cordis `Context`、仓储、核心通道适配器或 LLM 注册表。
3. **导入筛查。** 插件文件只要导入了三个宿主包和 §2.4 所列纯辅助模块之外的东西，或在运行时加载代码，就会被拒绝。这是纵深防御，不是沙箱：只安装你信任的插件。
4. **零信任提示**对插件的工具和命令与核心工具同样生效：裁剪工具列表、`ToolExecutor` 在执行时重新鉴权、注入可信上下文、`system` 只属于已配对的所有者。命令是否运行由通道事件决定，绝不由措辞决定。
5. **作用域隔离。** 存储以可信的作用域键为键；处理函数无法访问其他会话的数据。会读取会话的插件只在管理员或该会话的版主打开了开关的地方运行。
6. **读取不等于操控。** 观察者在事后拿到一份副本，不能拦截或修改消息。插件对一轮对话的报告是不可信的证据，不会教会任何东西；它保存的事实要经过核心的筛查，标记上插件的 id，并且可以撤销。插件永远读不到个人档案、所有者的规则或其他会话通道的工具调用。
7. **出站。** 功能插件只能通过只读连接器访问它获批的主机。唯一的例外是语音合成、语音转写和图片提供者：在一次媒体请求期间，它还可以向获批的主机打开最多四个 `wss:` 连接（`ctx.ws`，SDK 2.7.0），路由与它的 HTTP 相同。通道实例可以使用其他请求方法，但同样只能访问获批的主机。
8. **密钥。** 功能插件只能让保险箱把密钥附加到自己的请求上。只有通道实例能读取明文，而且只限管理员授权给该实例的密钥。密钥使用方列表里的 `*` 永远不包含插件。插件读到的消息和它的模型调用里，已登记的密钥都会被遮盖。
9. **计量的模型使用。** 插件的模型调用不带工具，计入它自己的每日额度，并记在它自己的用量用途下。
10. **默认停用。** 新插件在管理员打开开关之前什么都不做。

`test/plugin-sdk-lint.test.ts` 让脚手架模板和测试固件比加载器更严格：它们只导入 `@tgseek/sdk` 和自己的文件（模板的测试另外可以导入 `@tgseek/sdk/testing` 和 `bun:test`），不使用 `Bun.*`、`process.*`、`globalThis`、`fetch`、`WebSocket`、`XMLHttpRequest`、`EventSource` 或 `Worker`。通道驱动唯一的网络调用是 `ctx.http.fetch`，即 SDK 自己的出口。

---

## 10. 测试插件

`@tgseek/sdk/testing` 是一个模拟宿主：它像服务那样挂载插件，执行同样的权限检查，并让测试扮演调用者。

```ts
import { expect, test } from "bun:test";
import { createTestHost, TEST_CHAT } from "@tgseek/sdk/testing";
import plugin from "../src/index";

test("a note is saved for the conversation of the call", async () => {
  const host = await createTestHost(plugin, { config: { maxNotes: 3 } });
  expect(await host.callTool("notes_add", { text: "ship on Friday" })).toEqual({ saved: true, total: 1 });
  expect(host.storage(TEST_CHAT).get("notes")).toEqual(["ship on Friday"]);
});
```

| 测试要做的事 | 用法 |
| --- | --- |
| 以某个调用者的身份调用工具或命令 | `host.callTool(name, args, options?)`、`host.command("/name args", options?)`；`options.caller` 设置能力，`options.scopeKey` 设置会话 |
| 投递一个事件 | `host.message(…)`、`host.member(…)`、`host.reaction(…)`、`host.press(message, button)` |
| 在某处打开或关闭插件 | `enabledIn` 选项、`host.enable(scopeKey)`、`host.disable(scopeKey)` |
| 应答插件的 HTTP 和模型调用 | `http` 和 `llm` 选项；`host.llmCalls`、`host.llmUsed`、`llmBudget` |
| 应答媒体提供者的 WebSocket | `wsConnect(url, options)` 选项（SDK 2.7.0）：经过同样的 `wss:` 和 `permissions.network` 检查后，为 `ctx.ws.connect` 返回假连接；不设置时每次连接都失败 |
| 准备历史和记忆 | `host.seedHistory(…)`、`host.seedMemory(…)`、`host.memories(scopeKey)`、`memoryMode` |
| 运行一个提供者 | `host.search(query)`、`host.fetchKb(importerId, source, previous?)`、`host.synthesize(text)`、`host.transcribe(request)`、`host.generateImage(prompt)` |
| 发送 Webhook、运行定时任务 | `host.webhook(request)`、`host.tick()` |
| 运行一个通道驱动实例 | `host.channel({ config, secrets, http })`：它的 `adapter`、派发出的 `events`、出站的 `requests` |

每次调用都返回插件发出的内容（`SentMessage[]`：`markdown`、`buttons`、`media`）。真实宿主会拒绝的调用在这里也会以同样方式被拒绝：调用者无权使用的工具、插件没有申请的权限（`PluginPermissionError`）、插件没有打开开关的会话（`PluginScopeError`）。

模拟宿主检查的是插件的逻辑。发布之前，还要把构建好的插件文件装到真实的服务里：只有插件引擎会检查插件文件本身。

在本仓库里，`test/sdk-package.test.ts` 构建两个 npm 包，把每个模板生成到一个空项目里，并在那里运行类型检查、测试和构建；`test/e2e-v064.test.ts` 把脚手架生成的插件安装到真实进程里；`test/plugin-engine-v2.test.ts` 和 `test/plugin-sdk.test.ts` 覆盖插件引擎和接口层。

---

## 11. 设计说明

- **为什么在运行时安装？** 管理员运行的是发布好的镜像。安装、升级和卸载插件不应该需要重新构建或重启，通道也应该能在不改动核心的情况下替换。
- **为什么用内容寻址的文件？** 一个版本对应一个文件、一个模块身份：升级和回滚不会拿到旧代码，文件名本身就是校验和。
- **为什么由宿主提供模块？** 插件如果自带一份 `zod` 或 `cordis`，与核心之间的 `instanceof` 和 schema 检查就会失败。共享三个包让插件文件更小，也保持兼容。
- **为什么是接口层而不是 Cordis `Context`？** 核心可以在内部变化时保持 `PluginApi` 稳定，而且它是执行权限检查的唯一位置。
- **为什么清单由构建写出？** 两个必须一致的文件迟早会不一致。代码是插件说明自己是什么的唯一位置，而管理员批准的仍然是清单，不是代码。
- **为什么每个会话一个开关？** 管理员为另一个群安装了某个插件，不代表这个群同意被读取。会读取会话的插件在所有地方默认关闭。
- **为什么插件不能教智能体？** 一条经验会改变智能体对待它所接触的每个人的方式。只有一个人自己的反馈可以这样做；插件的报告是给管理员看的证据。
- **SDK 2.2 不包含**：带工具的模型调用、可安装的 `template` 包、经插件引擎安装的 `skill` 包（技能有自己的市场安装流程），以及基于 MCP 的远程插件（路线图）。
