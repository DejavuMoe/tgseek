# 插件 SDK v2

[English](../plugin-sdk.md) | 简体中文

> **状态**：SDK API v2，插件清单 `schemaVersion: 2`，数据库 schema `v8`（插件相关的表 `installed_plugins`、`channel_instances`、`plugin_kv` 自 `v1` 起就有）。
> **范围**：功能插件和通道驱动插件，以 ES 模块的形式在运行时安装。基于 MCP 的远程插件在[路线图](roadmap.md)上，尚未实现。

tgseek 插件是一个基于 `@tgseek/sdk` 构建的 ES 模块。管理员在 Web 管理后台里安装它（来自插件商店、两个 HTTPS 直链或上传文件），审阅它申请的权限，然后打开开关。不需要重新构建 tgseek，也不需要重启：插件的挂载、改配置、升级和卸载都在服务运行中完成。

SDK 只给插件作者一个小接口，而不是核心的内部实现，所以核心的安全规则（RBAC、作用域隔离、只读出站、密钥只写）对插件代码同样成立。

---

## 1. 插件能做什么

| 能力 | API | 权限域 | 边界 |
| --- | --- | --- | --- |
| 增加模型可调用的工具 | `api.tool(spec)` | `tools` | 注册到核心 `ToolExecutor`：能力（`anyOf`）与作用域检查、可信会话上下文、参数校验、隐私脱敏和审计日志照常生效。 |
| 增加任务模板（playbook） | `api.playbook(def)` | `automation`：`playbook:<id>` | 与内置 playbook 共用执行器：只读采集、可选的模型分析、原子提交状态。 |
| 运行后台任务 | `api.every(ms, fn)` | `automation`：`interval` | 间隔至少 60 秒，不会重叠执行，插件停止时结束。 |
| 接收 Webhook | `api.webhook(handler)` | `automation`：`webhook` | 每个插件一个处理函数，地址为 `/webhooks/plugin/<id>[/<子路径>]`（`api.webhookPath`）。该路由没有管理员会话：插件要自己验证每个请求。 |
| 唤醒目标 | `api.goals.emitWebhook(tag, context)` | `automation`：`webhook` | 唤醒监听 `tag` 的活动目标，返回唤醒的数量。目标自身的能力复核照常生效。 |
| 发送主动通知 | `api.notify.sendMarkdown(scopeKey, markdown)` | `automation`：`notify` | 通过核心 `ActionPort` 向某个会话作用域发送已脱敏的 Markdown（最多 16 000 字符）。没有发出时返回 `false`。 |
| 接入聊天平台 | `api.channel(driver)` | `channel`：平台 id | 管理员可为一个驱动创建任意多个实例，每个实例有自己的 id、设置、凭据和代理模式。 |
| 保存状态 | `api.storage`、`ctx.storage` | `storage`：`plugin`、`chat` | SQLite `plugin_kv`，按插件隔离。工具里的存储还绑定当前会话作用域，一个群读不到另一个群的数据。 |
| 读取网页 | `api.http`、`ctx.http` | `network`：主机名 | 只允许 `GET`/`HEAD` 和 GraphQL 查询，有 SSRF 检查和大小上限，配置了网页代理时失败即关闭。 |
| 使用已保存的凭据 | `http` 选项 `auth: { secret }` | `secrets`：密钥类型 | 由保险箱把值填进请求头。功能插件拿不到明文。 |
| 接受配置 | `configSchema` | — | 每次挂载都会校验；可在管理后台编辑，插件停用时也可以。不要把密钥写进配置。 |

插件**不能**做的事：执行 shell 命令、读写文件、打开套接字、在运行时加载更多代码、增加 npm 依赖，也不能访问数据库、Cordis 上下文、其他插件的数据或 LLM 注册表。

---

## 2. 快速开始

一个插件目录里有两个文件：源码入口和清单。

```ts
// index.ts
import { definePlugin, defineTool, z } from "@tgseek/sdk";

export default definePlugin({
  schemaVersion: 2,
  id: "chat-notes",
  name: "群笔记",
  description: "按会话保存和列出简短笔记。",
  version: "1.0.0",
  risk: "safe",
  category: "productivity",
  permissions: { tools: ["notes_add"], storage: ["chat"] },
  configSchema: z.object({ maxNotes: z.number().int().min(1).max(200).default(50) }),
  setup(api) {
    api.tool(defineTool({
      name: "notes_add",
      description: "Save a short note for this chat.",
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

```json
{
  "schemaVersion": 2,
  "id": "chat-notes",
  "kind": "plugin",
  "version": "1.0.0",
  "minCoreVersion": "0.4.0",
  "risk": "safe",
  "category": "productivity",
  "name": "群笔记",
  "description": "按会话保存和列出简短笔记。",
  "author": "you",
  "entry": "index.ts",
  "permissions": {
    "channel": [], "tools": ["notes_add"], "storage": ["chat"],
    "network": [], "secrets": [], "automation": []
  }
}
```

构建成一个自包含的 ES 模块，三个宿主包保持 external：

```bash
bun build index.ts --target=bun --format=esm \
  --external @tgseek/sdk --external cordis --external zod \
  --outfile chat-notes.mjs
```

在 Web 管理后台 → 扩展 里安装：页面标题栏的**手动安装**按钮 → 上传 `manifest.json` 和 `chat-notes.mjs`（或填写两个 HTTPS 直链）→ 审阅权限 → 批准。新安装的插件一律**停用**，在列表里打开开关才会运行。页面会显示每个插件的版本、风险等级、权限、已注册的内容和启动失败的原因，并可编辑它的设置。

可运行的示例在 `examples/plugins/`：

| 示例 | 演示内容 |
| --- | --- |
| [`chat-notes`](../../examples/plugins/chat-notes/index.ts) | 绑定作用域的存储与工具，带清单（完整、有测试，测试套件会构建并安装它）。 |
| `github-watch` | 使用保险箱密钥的 GitHub 只读巡检 playbook。 |
| `http-json-watch` | 只读 HTTP JSON 监控 playbook。 |
| `web-toolkit` | 只需要 `tools` 权限的 JSON 与时区工具。 |

### 2.1 插件文件如何加载

- 插件文件保存为 `<DATA_DIR>/plugins/<id>/<sha256>.mjs`，旁边是 `manifest.json`。文件名就是内容的 SHA-256，所以每个版本都是不同的模块，升级不会碰到旧模块的缓存。
- 插件文件可以导入 `@tgseek/sdk`、`cordis` 和 `zod`。宿主用**自己的**模块实例回应这三个导入，所以核心和每个插件里的 `Context`、`z` 和 SDK 是同一批对象（`instanceof` 和 schema 检查可以跨边界工作）。
- 除此之外，只接受对下列运行时辅助模块的静态导入：`assert`、`async_hooks`、`buffer`、`crypto`、`events`、`path`、`querystring`、`stream`、`string_decoder`、`timers`、`url`、`util`、`zlib`。其余一切（`fs`、`child_process`、`net`、`bun:*`、相对路径文件、`import()`、`require`）会在写入磁盘前被拒绝。
- 上限：插件文件 ≤ 8 MiB，清单 ≤ 256 KiB。
- 默认导出必须是 `definePlugin` 的返回值。它的 `id` 和 `version` 必须与清单一致；代码里若声明了 `risk`、`category`、`permissions`，也必须与清单一致。管理员批准的是清单，宿主执行的也是清单。

---

## 3. 权限与审批

### 3.1 六个权限域

每份清单都要写全六个域，`[]` 表示不申请。没有列出的内容一律被宿主拒绝（`PluginPermissionError`）。

| 权限域 | 条目 | 允许的操作 |
| --- | --- | --- |
| `channel` | 平台 id（`telegram`） | 为该平台调用 `api.channel()`。 |
| `tools` | 工具名（`notes_add`），不支持通配符，不能以 `sys_` 开头 | 用该名字调用 `api.tool()`。 |
| `storage` | `plugin`、`chat` | `api.storage` 和通道实例存储（`plugin`）；工具里的 `ctx.storage`（`chat`）。 |
| `network` | 主机名（`api.github.com`）、`*.example.com` 或 `*` | 向这些主机发请求。`*.example.com` 覆盖子域名，不含 `example.com` 本身。 |
| `secrets` | 保险箱密钥类型（`github_pat`）或 `*` | 使用该类型的密钥，前提是管理员还把这个密钥授权给了 `plugin:<id>`（通道实例则是 `channel:<instanceId>`）。 |
| `automation` | `interval`、`playbook:<id>`、`webhook`、`notify` | `api.every()`；用该 id 调用 `api.playbook()`；`api.webhook()` + `api.goals.emitWebhook()`（`/webhooks/plugin/<id>`）；`api.notify.sendMarkdown()`。 |

### 3.2 风险等级

| 等级 | 含义 |
| --- | --- |
| `safe` | 不联网、不接收 Webhook/发主动通知、不用密钥、不接入通道。 |
| `standard` | 会访问网络、接收入站 Webhook 或发送主动通知。 |
| `elevated` | 使用保险箱密钥，或接入聊天平台。 |

清单可以声明比权限所需更高的等级，但不能更低：宿主显示和比较时，取声明的等级与权限对应等级中较高的一个。

### 3.3 审批

| 变更 | 是否需要审批 |
| --- | --- |
| 首次安装 | 需要 |
| 升级，权限不变或减少 | 不需要 |
| 升级，任一权限域新增条目，或风险等级提高 | 需要 |
| 降级，或版本号相同但文件内容不同 | 需要 |

管理后台（以及 `POST …/preview`）返回权限差异和一个 `permissionsHash`。批准的写法是 `{ "approved": true, "permissionsHash": "<该哈希>" }`。没有批准时请求返回 `409 APPROVAL_REQUIRED`；哈希与将要安装的内容不一致时返回 `409 PERMISSIONS_CHANGED`，所以一次批准只对审阅过的内容有效。

已安装的通配符已经覆盖的条目不算新增：拥有 `network: ["*"]` 的插件之后列出 `api.github.com`，不需要再次审批。

### 3.4 完整性

- 下载或上传的内容的 SHA-256 必须与预期值一致（索引条目、审阅过的预览，或直链里的 `<sha256>.mjs` 文件名）。不一致时返回 `422 BUNDLE_SHA256_MISMATCH`，不会写入任何文件。
- 每次启动都会重新计算已保存文件的哈希。磁盘上被改动过的文件不会被加载；该插件显示为损坏，重新安装后恢复。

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

`setup(api)` 在每次挂载时运行。通过 `api` 注册的一切都会在卸下时撤销：同步清理按注册的相反顺序执行，异步清理会在卸下完成前等待结束。`setup` 抛出异常会中止挂载，并撤销已经注册的内容。

---

## 5. API 参考

### 5.1 `definePlugin(spec)`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `schemaVersion` | `2?` | 代码里可省略，固定为 `2`。 |
| `id` | `string` | `^[a-z][a-z0-9-]{1,31}$`，不能是保留 id。同时是存储命名空间和保险箱使用方 `plugin:<id>`。 |
| `name` / `description` | `string` | 显示在管理后台。 |
| `version` | `string` | `MAJOR.MINOR.PATCH`。 |
| `risk` | `"safe" \| "standard" \| "elevated"?` | 默认 `safe`。 |
| `category` | `"channel" \| "security" \| "monitoring" \| "productivity" \| "utility" \| "general"?` | 默认 `general`。 |
| `permissions` | `Partial<PluginPermissions>?` | 省略的域表示不申请。 |
| `configSchema` | `z.ZodType?` | 默认没有设置。默认值在 `setup` 之前应用。 |
| `setup(api)` | `(api) => void \| Promise<void>` | 见第 4 节。 |

清单另有 `kind`（`plugin`；schema 里还列有 `template` 和 `skill`，但插件引擎只安装 `plugin`：`skill` 包要从插件市场作为技能安装，见第 7 节；`template` 不可安装）、`minCoreVersion`、`author`、`entry`，以及可选的 JSON Schema 形式的 `configSchema`（供管理后台表单使用）。

### 5.2 `PluginApi`

| 成员 | 说明 |
| --- | --- |
| `id`、`config`、`timeZone` | 插件 id、校验后的设置、服务时区。 |
| `log` | `debug/info/warn/error(message, fields?)`，带插件 id 标签。保险箱密钥会被脱敏。 |
| `tool(spec)` | 注册工具（5.3）。 |
| `playbook(def)` | 注册 playbook；id 遵循 `^[a-z][a-z0-9-]{1,63}$`。 |
| `channel(driver)` | 注册通道驱动（第 6 节）。 |
| `every(ms, fn, { immediate? })` | 后台循环；`ms ≥ 60_000`。`fn(signal)` 会拿到一个在插件停止时触发的 `AbortSignal`。出错只记日志，循环继续。 |
| `onDispose(fn)` | 额外的清理。 |
| `storage` | 插件级键值存储（5.4）。 |
| `http` | 只读 HTTP 客户端（5.5），以主人身份访问。 |
| `secrets` | `consumer`（`plugin:<id>`）和 `has(name)`：密钥是否存在、已授权给本插件且类型在许可范围内。 |
| `webhookPath` | `/webhooks/plugin/<id>`：本插件在后台监听端口上的入站 Webhook 路径。 |
| `webhook(handler)` | 注册本插件唯一的入站 HTTP 处理函数 `(req: Request) => Response`（需要 `automation`：`webhook`）。插件未激活时返回 `503`。 |
| `notify` | `sendMarkdown(scopeKey, markdown)`：向某个会话作用域主动发消息（需要 `automation`：`notify`）。 |
| `goals` | `emitWebhook(tag, context)`：唤醒监听该 Webhook 标签的目标（需要 `automation`：`webhook`）。 |

### 5.3 工具：`defineTool(spec)`

| 字段 | 说明 |
| --- | --- |
| `name` | `^[a-z][a-z0-9_]{2,47}$`；不能以 `sys_` 开头；在核心和所有插件中唯一；须列在 `permissions.tools` 里。 |
| `description`、`schema` | 模型看到的内容。`schema` 是 zod 对象，未知字段会被去掉。 |
| `anyOf` | **必填**且非空：调用者至少要有其中一种能力（`chat`、`mod`、`acl`、`task`、`code`、`system`）。需要 `system` 的工具只在主人私聊里可用。 |
| `scopes` | 默认 `["chat", "dm"]`，另有 `channel`、`global`。 |
| `ownerDmOnly` | 只在主人本人的私聊里提供该工具。 |
| `timeoutMs` | 默认 30 000，最大 120 000。超时后工具的 `signal` 触发，模型收到错误。 |
| `execute(args, ctx)` | 返回任意可 JSON 序列化的值。预期内、需要让调用者看到的失败请抛出 `PluginToolError`。 |

`ctx` 是可信的：由核心根据通道事件构建，绝不来自模型输出。

| 成员 | 说明 |
| --- | --- |
| `caller` | `{ id, name, isOwner, capabilities }` |
| `chat` | 当前会话的 `{ scopeKey, type, instanceId, chatId, title }`。 |
| `isOwnerDm` | 仅在主人本人的私聊里为真。 |
| `job` | 由定时智能体任务调用时为 `{ id, title }`。 |
| `turn` | 触发消息的事实，取自通道事件而不是模型输出：`replyToUserId`、`replyToMessageId`、`triggerMessageId`、`threadId`（都是可选的）。定时任务里没有。 |
| `signal` | 超时或插件停止时触发。 |
| `storage` | 同时绑定本插件**和**当前会话作用域的键值存储。 |
| `http` | 以调用者身份访问的只读 HTTP 客户端。 |

### 5.4 存储

```ts
get<T>(key): T | undefined
set(key, value): void        // 可 JSON 序列化
delete(key): boolean
keys(prefix?): string[]
```

上限：键 ≤ 200 字符，值的 JSON ≤ 64 KiB，每个插件（所有作用域合计）5 000 条。超出时 `set` 抛出 `PluginStorageError`。插件停用、升级，或卸载时不删除数据，数据都会保留。

### 5.5 HTTP

```ts
getText(url, { headers?, signal?, maxBytes? }): Promise<{ status, ok, url, text }>
getJson<T>(url, { headers?, auth?, signal?, maxBytes? }): Promise<{ status, ok, url, headers, data, rawText }>
head(url, { headers?, auth?, signal? }): Promise<{ status, ok, url, headers }>
graphql<T>(url, query, variables?, { headers?, auth?, signal?, maxBytes? }): Promise<T>
```

`auth: { secret: "name", header?: "Authorization", scheme?: "Bearer" }` 让保险箱以 `header: scheme value` 的形式发送密钥（`scheme: ""` 只发送值本身）。`permissions.network` 之外的主机、变更操作、其他请求方法和内网地址都会抛出异常。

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
          async start(sink) { /* 连接平台，然后把规范化的事件交给 sink */ },
          async stop() { /* 断开连接 */ },
          port: {
            identity: { platform: "echo", id: "bot-" + instance.instanceId, name: instance.name },
            async send(chatId, message) { /* 通过 instance.http.fetch 调用平台 */ return "message-id"; },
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
| `proxyMode` | `inherit`（跟随管理后台里 `channelsDefault` 的出站策略）、`direct`（从不使用代理）、`proxy`（必须使用）。出站路线按请求解析，改了代理不用重启实例就生效。`inherit`（解析为走代理时）和 `proxy` 失败即关闭，不会退回直连。 |
| `storage` | 该实例的存储（需要 `storage: ["plugin"]`）。 |
| `signal` | 实例停止时触发。 |
| `webhookPath` | 管理后台监听端口上的 `/webhooks/channel/<instanceId>`（子路径也会交给同一个实例）。 |
| `wsPath` | `/ws/channel/<instanceId>`：WebSocket 端点（例如 OneBot v11 反向 WebSocket）。 |
| `inbound.dispatch(event)` | 在 Webhook 或套接字处理函数里（`start` 的 sink 之外）把标准化事件送进核心。只接受本实例的事件；实例未运行时返回 `false`。 |
| `actions.lookup(token)` | 核心在本实例某个聊天里发出的按钮令牌的类型、作用域和过期时间，找不到时为 `null`。 |
| `verification.isPending(scopeKey, userId)` | 本实例某个聊天里的成员是否还要回答入群验证。 |
| `reportStatus(status)` | 保存一个显示在管理后台里的小状态对象。按约定（核心 ≥ `0.6.3`），`status.problems` 是一组 `{ code, message }` 形式的设置问题，例如 `{ code: "group_privacy", message: "…" }`：`code` 用 lower_snake_case，`message` 是不超过 300 个字符的朴素英文，最多 5 条。概览和 `sys_status` 会把它们显示成健康提示；每次请上报完整的列表；没有 `problems` 的状态不显示任何提示。 |

返回的适配器包含 `start(sink)`、`stop()`、必需的 `port`（`identity`、`send`、`edit`，以及可选的 `deleteMessage`、`sendDocument`、`sendTyping`、`messageLink`、`directory`、`sendMedia`、`react`、`sendPoll`、`stopPoll`），还可以有 `streamPort`、`interactionPort`、`modPort` 和 `tools`。宿主补上实例 id 和驱动的能力声明，把它变成核心里的一个通道。

**媒体、表情回应与投票（SDK v2.1）。** 这四个都是 `port` 的可选成员，平台能原生做到什么就实现什么。

| 成员 | 说明 |
| --- | --- |
| `sendMedia(chatId, media, opts?)` | 上传一个 `OutboundMedia`：`kind`（`photo`、`audio`、`voice`、`video`、`animation`、`document`、`sticker`）、`bytes`、`filename`，以及可选的 `mime`、`caption`、`durationSec`、`width`、`height`。把 `kind` 映射到最接近的原生消息类型，平台无法原生显示的就当作普通文件发送。返回消息 id。核心已经对 `caption` 做过脱敏并限制了大小（50 MiB）。没有 `sendMedia` 时，`document` 媒体仍然走 `sendDocument`，其他类型抛出 `ChannelUnsupportedError`。 |
| `react(chatId, messageId, emoji)` | 设置机器人在某条消息上的表情回应；传 `null` 表示移除。 |
| `sendPoll(chatId, poll, opts?)` | 发送一个 `OutboundPoll`（`question`、`options`、`isAnonymous`、`allowsMultipleAnswers`、`type` 为 `regular` 或 `quiz`、`correctOptionIndex`、`explanation`、`openPeriodSec`），返回消息 id。 |
| `stopPoll(chatId, messageId)` | 关闭机器人发出的投票。 |

通道支持时，核心把它们以 `chat_react`、`chat_send_poll` 和（用于沙盒文件的）`sandbox_send_file` 工具提供给模型。

**入站附件。** 除 `images` 外，规范化后的 `InboundMessage`（以及它的 `replyTo`）可以带 `attachments: InboundAttachment[]`，涵盖语音、音频、视频、动图、文档和贴纸。`InboundAttachment` 包含 `kind`、可选的 `mime`、`filename`、`size` 和 `durationSec`，以及一个懒加载的 `load(signal?)`，用来把字节下载到内存；请在 `load` 里自行限制大小，平台提供大小时也请填写 `size`。核心自己从不把字节写入磁盘：文档只在一次对话轮次里被读取（文本摘录；调用者可以使用沙盒时，还会在其沙盒工作区的 `.inbox/` 里保存一份副本），历史里只保存元数据。

**流式草稿与停止**（核心 ≥ `0.6.3`）。`port.sendDraft(chatId, draftId, message, opts?)` 是可选的，用来在回答生成期间显示或更新一个临时预览（私聊里核心最快每 250 毫秒调用一次）。它返回 `Promise<boolean | "stopped">`：`true` 表示预览已显示，`false` 表示这个会话不能显示预览（核心随后改用“正在输入”），`"stopped"` 表示读者在平台上停止了这份草稿，例如点了 Telegram 的停止按钮。收到 `"stopped"` 时，核心结束生成，并把已写出的部分作为回复发送，不会发出错提示。这个约定双向兼容：早于 `0.6.3` 的核心把 `"stopped"` 当作“已显示”，仍然返回 `true` 或 `false` 的插件继续可用，只是无法报告停止。在群里核心不调用 `sendDraft`，而是通过 `edit` 编辑它的“思考中”消息，所以请如实声明 `supportsEdit`。

**纯文本平台上的链接**（核心 ≥ `0.6.3`）。对声明 `richFormat: "plain"` 的驱动，核心会把每个网页链接的地址以 `标题 (https://…)` 的形式附在文字里。纯文本驱动不用做任何事，也不要自己改写链接。

**入站表情回应**（核心 ≥ `0.6.2`）。驱动可以用 `{ type: "reaction", reaction }` 报告某条消息上的表情回应，其中 `InboundReaction` 包含 `instanceId`、`platform`、`chatId`、`chatType`、`messageId`、`user`（一个 `InboundSender`）、`added` 和 `removed`（emoji 或平台的短名称，例如 `+1`；可选的 `current` 是这个人改动后的完整集合）以及 `timestampMs`。请使用与消息以及 `send` 结果相同的会话 ID 和消息 ID，这样核心才能把表情回应对应到它自己的回复。每个事件最多 `MAX_REACTIONS_PER_EVENT`（20）项，每项最多 `MAX_REACTION_CHARS`（64）个字符，并且不要报告机器人自己的表情回应。这个事件是可选的。核心只把它用于一件事：回复所针对的人或主人对机器人某条回复点的赞或踩，就是对那一轮的反馈（规范 §10.5）。其他消息上的表情回应会被丢弃，什么都不保存。

**通道工具。** `adapter.tools` 是一组 `defineChannelTool(spec)` 工具（字段与 `defineTool` 相同，见 §5.3），它们闭包持有该实例已认证的平台客户端，例如 `tg_manage_topic` 或 `discord_manage_thread`。实例启动时宿主注册它们，停止时移除。名称必须列在 `permissions.tools` 中。通道工具只在它所属实例的会话里可见（`ctx.chat.instanceId`）；同一个驱动的多个实例可以声明同名工具，每次调用都会路由到该会话所属的实例。沿用标准 RBAC：`anyOf`、`scopes`、`ownerDmOnly`、超时和输出脱敏。

```ts
import { defineChannelTool, z } from "@tgseek/sdk";

// 在 createInstance(instance) 里，与 `port` 并列：
tools: [
  defineChannelTool({
    name: "echo_pin_topic",
    description: "在当前 Echo 会话里置顶一个话题。",
    schema: z.object({ topicId: z.string() }),
    anyOf: ["mod"],
    scopes: ["chat"],
    async execute(args, ctx) {
      await callEchoApi(token, ctx.chat.chatId, args.topicId); // 你自己的已认证客户端
      return { pinned: true };
    },
  }),
],
```

**Webhook 与 WebSocket。** `handleWebhook(req)` 处理 `POST`、`PUT` 和 `GET /webhooks/channel/<instanceId>[/<子路径>]`（请求体最大 1 MiB）；`handleWebSocketUpgrade(req)` 处理 `GET /ws/channel/<instanceId>` 的升级请求，返回套接字处理函数表示接受，返回 `null` 表示拒绝。这些路由**没有管理员会话**：驱动必须自己验证每个请求（签名、密钥令牌）。

通道实例由核心的 `ChannelManager` 管理，接口是 `GET/POST /api/channels`、`GET /api/channels/drivers`、`POST /api/channels/validate`、`GET/PATCH/DELETE /api/channels/:id`、`GET /api/channels/:id/status` 和 `POST /api/channels/:id/start|stop|restart`。设置在保存前按 `instanceConfigSchema` 校验。停用插件会停止它的实例，重新启用后实例再次启动。

---

## 7. 插件商店

市场源是一个 `marketplace.json` 索引的 HTTPS 地址。官方市场源是 `DejavuMoe/tgseek-plugins` 的 `master` 分支；管理员可以添加自己的市场源，也可以关闭任何一个市场源。

第 2 代索引条目带有 `schemaVersion: 2`、清单字段、`manifestUrl` + `sha256`（清单的哈希）和 `bundleUrl` + `bundleSha256`。旧一代的条目会列出，但标为不可安装。所有内容都由核心的只读客户端下载（遵守网页代理与 SSRF 规则），并在显示权限审阅前与索引里的哈希核对。

市场条目也可以是 `kind: "skill"`，即 `SKILL.md` 技能包。它会被下载、核对 SHA-256，并一键安装到技能管理器，默认关闭，更新时保留启用状态和作用域。技能只是提示词文本，不申请任何权限，所以没有权限审阅；请在智能体与权限 → 技能里启用。

镜像里不内置任何插件：插件来自市场源、两个 HTTPS 直链，或上传的文件。

---

## 8. 安全模型

插件是**经管理员批准、运行在同一进程内的代码**。加载器不对 JavaScript 做沙箱隔离。保护服务的是：

1. **代码运行前先审阅。** 没有批准就不会安装，批准绑定到确切的风险等级和权限列表，也绑定到文件内容的 SHA-256。
2. **在接口层强制执行。** 每个 `PluginApi` 调用都会对照已批准的权限检查。插件拿到的是 `PluginApi`，拿不到 Cordis `Context`、仓储、核心通道适配器或 LLM 注册表。
3. **导入筛查。** 插件文件只要导入了三个宿主包和 2.1 节所列纯辅助模块之外的东西，或在运行时加载代码，就会被拒绝。这是纵深防御，不是沙箱：只安装你信任的插件。
4. **零信任提示**对插件工具和核心工具同样生效：裁剪工具列表、`ToolExecutor` 在执行时重新鉴权、注入可信上下文、`system` 只属于已配对的主人。
5. **作用域隔离。** 工具存储以可信的作用域键为键，工具无法访问其他会话的数据。
6. **出站。** 功能插件只能通过只读连接器访问它获批的主机。通道实例可以使用其他请求方法，但同样只能访问获批的主机。
7. **密钥。** 功能插件只能让保险箱把密钥附加到自己的请求上。只有通道实例能读取明文，而且只限管理员授权给该实例的密钥。密钥使用方列表里的 `*` 永远不包含插件。
8. **默认停用。** 新插件在管理员打开开关之前什么都不做。

`test/plugin-sdk-lint.test.ts` 让 `examples/plugins/` 里的示例比加载器更严格：它们只导入 `@tgseek/sdk` 和自己的文件，不使用 `Bun.*`、`process.*`、`globalThis`、`fetch`、`WebSocket`、`XMLHttpRequest`、`EventSource` 或 `Worker`。

---

## 9. 测试插件

`test/plugin-engine-v2.test.ts` 把真实的插件文件安装到临时 `DATA_DIR`（由 `test/plugin-bundles.ts` 生成），覆盖宿主单例、工具、通道驱动、热升级、审批关卡和哈希校验。`test/plugin-sdk.test.ts` 在测试内核里挂载 SDK 插件（经 `ToolExecutor` 调用工具、存储隔离、权限拒绝、playbook、清理）。运行 `pnpm test`。

---

## 10. 设计说明

- **为什么在运行时安装？** 管理员运行的是发布好的镜像。安装、升级和卸载插件不应该需要重新构建或重启，通道也应该能在不改动核心的情况下替换。
- **为什么用内容寻址的文件？** 一个版本对应一个文件、一个模块身份：升级和回滚不会拿到旧代码，文件名本身就是校验和。
- **为什么由宿主提供模块？** 插件如果自带一份 `zod` 或 `cordis`，与核心之间的 `instanceof` 和 schema 检查就会失败。共享三个包让插件文件更小，也保持兼容。
- **为什么是接口层而不是 Cordis `Context`？** 核心可以在内部变化时保持 `PluginApi` 稳定，而且它是执行权限检查的唯一位置。
- **v2 不包含**：功能插件直接调用模型（playbook 可以请求一次分析步骤）、可安装的 `template` 包、经插件引擎安装的 `skill` 包（技能有自己的市场安装流程），以及基于 MCP 的远程插件（路线图）。主动消息已有 `api.notify.sendMarkdown`。
