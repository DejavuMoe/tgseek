# 插件 SDK（编译期扩展）

[English](../plugin-sdk.md) | 简体中文

> **状态**：SDK API v1，数据库 schema `v11`（`plugin_kv`）。
> **范围**：只支持编译期插件。基于 MCP 的远程插件已列入[路线图](roadmap.md)，尚未实现。

tgseek 是运行在无 shell 容器里的单个编译产物。插件是**编译进**这个二进制的 TypeScript 代码：运行时不加载代码，没有插件市场，启动时也不会 `npm install`。SDK 给插件作者一个小而稳定的接口（`@tgseek/sdk`），而不是直接暴露机器人内部实现，因此核心的安全规则（RBAC、作用域隔离、只读出站、只写凭据）对插件代码同样成立。

---

## 1. 插件能做什么

| 能力 | API | 边界 |
| --- | --- | --- |
| 添加模型可调用的工具 | `api.tool(spec)` | 注册进核心 `ToolExecutor`：能力（`anyOf`）与作用域校验、可信会话上下文、参数校验、隐私脱敏和审计日志全部照常生效。 |
| 添加任务模板（Playbook） | `api.playbook(def)` | 与 `github-security-watch` 相同的 `PlaybookDefinition` 契约和执行器：只读采集、可选的模型研判、原子提交状态。出现在“插件与模板 › 可用任务模板”里，按提供它的插件分组。 |
| 运行后台任务 | `api.every(ms, fn)` | 间隔至少 60 秒，不会重叠执行，关机时等待收尾，插件关闭时停止。 |
| 保存状态 | `api.storage`、`ctx.storage` | SQLite `plugin_kv` 表，按插件隔离。工具里的存储还绑定**当前会话作用域**，一个群读不到另一个群的数据。 |
| 读取网络数据 | `api.http`、`ctx.http` | 核心只读连接器：只允许 `GET`/`HEAD` 和 GraphQL 查询，经过 SSRF 检查和字节上限，配置 `WEB_PROXY` 时失败即关闭（不直连）。 |
| 使用已保存的凭据 | `http` 选项 `auth: { secret }` | 保险箱在 SDK 内部解密，只把值放进请求头，插件代码拿不到明文。主人需要在“管理后台 › 系统 › 凭据保险箱”里为这条凭据勾选该插件（保存为 `plugin:<id>`）。 |
| 接受配置 | `config`（zod schema） | 每次挂载都会校验；可在“管理后台 › 插件与模板”里以 JSON 编辑，插件停用时也可以改。不要把凭据写进配置。 |

插件**不能**：执行 shell 命令、读写文件、打开 socket 或直接调用 `fetch`、在运行时加载代码、添加 npm 依赖、在工具结果或 Playbook 报告之外发送 Telegram 消息，也不能直接访问数据库、Telegram bot 或模型注册表。

---

## 2. 快速开始

```text
src/plugins/
├── extensions.ts
└── extensions/
    └── chat-notes/
        └── index.ts
```

```ts
// src/plugins/extensions/chat-notes/index.ts
import { definePlugin, defineTool, z } from "@tgseek/sdk";

export default definePlugin({
  id: "chat-notes",
  name: "群笔记",
  description: "在当前会话里记下和查看简短笔记。",
  version: "1.0.0",
  config: z.object({ maxNotes: z.number().int().min(1).max(200).default(50) }),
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

```ts
// src/plugins/extensions.ts
import chatNotes from "./extensions/chat-notes";
export const EXTENSION_PLUGINS = [chatNotes];
```

然后照常构建：`pnpm run typecheck && pnpm test && pnpm run build`。扩展插件默认**关闭**，除非设置了 `defaultEnabled: true`。在“管理后台 › 插件与模板 › 扩展插件”里开启，开关状态保存在 `plugin_configs`。同一页面会显示每个插件的版本、它注册了什么（工具、模板、后台任务）以及启动失败的原因，并可以用 JSON 编辑配置。保存配置会让运行中的插件热重载；插件关闭时只保存配置，下次打开时用这份配置启动。启动时某个插件挂载失败只会记录日志并保持关闭，机器人照常运行。

核心不内置任何功能插件（只有 `channel-telegram` 和 `web-admin`）。可运行的示例都在 `examples/plugins/`：

| 示例 | 演示内容 |
| --- | --- |
| [`chat-notes`](../../examples/plugins/chat-notes/index.ts) | 按范围隔离的存储和工具（完整且有测试）。 |
| `github-watch` | 使用保险箱 PAT 的 GitHub 只读巡检 Playbook。 |
| `http-json-watch` | 只读 HTTP JSON 监控 Playbook。 |
| `web-toolkit` | 安全的 JSON 与时区工具。 |
| `shell-exec` | `risk: "dangerous"` 插件，见下文。 |

**风险等级。** 每个插件可以声明 `risk: "safe" | "elevated" | "dangerous"`（默认 `safe`），管理后台会显示为徽标。`dangerous` 插件只有在运维设置 `TGSEEK_ALLOW_DANGEROUS_PLUGINS=true` 时才会加载，并且应当默认关闭、把工具限制给主人（私聊 + `system`）、写审计日志。`shell-exec` 满足以上全部要求，并且在没有 shell 的 Distroless 镜像里拒绝运行。

---

## 3. API 参考

### 3.1 `definePlugin(def)`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | `^[a-z][a-z0-9-]{1,31}$`，唯一，不能与内置插件重名。同时也是存储命名空间和保险箱授权名（`plugin:<id>`）。 |
| `name` / `description` | `string` | 显示在管理后台。 |
| `version` | `string` | 插件自己的版本号，显示在管理后台。 |
| `defaultEnabled` | `boolean?` | 默认 `false`。 |
| `config` | `z.ZodType?` | 默认 `z.object({})`。默认值在 `setup` 之前填好。 |
| `setup(api)` | `(api) => void \| Promise<void>` | 每次开启和重载时运行。通过 `api` 注册的一切，在插件关闭、重载或进程退出时按后进先出顺序撤销。抛错会中止挂载，并撤销已注册的部分。 |

### 3.2 `PluginApi`

| 成员 | 说明 |
| --- | --- |
| `id`、`config`、`timeZone` | 插件 id、校验后的配置、机器人时区。 |
| `log` | `debug/info/warn/error(message, fields?)`，自动带上插件 id。保险箱里的凭据会被脱敏。 |
| `tool(spec)` | 注册一个工具（见 3.3）。 |
| `playbook(def)` | 注册一个 `PlaybookDefinition`（见 `src/playbooks/types.ts`）；id 需符合 `^[a-z][a-z0-9-]{1,63}$`。 |
| `every(ms, fn, { immediate? })` | 后台循环，`ms ≥ 60_000`。`fn(signal)` 收到的 `AbortSignal` 在撤销时触发。出错只记日志，循环继续。 |
| `onDispose(fn)` | 额外的清理逻辑，和其余注册一起按后进先出执行。 |
| `storage` | 插件级键值存储（见 3.4）。 |
| `http` | 只读 HTTP 客户端（见 3.5），以主人身份发起请求。 |

### 3.3 工具：`defineTool(spec)`

| 字段 | 说明 |
| --- | --- |
| `name` | `^[a-z][a-z0-9_]{2,47}$`；不能以 `sys_` 开头；在核心和所有插件中唯一。建议用插件 id 作前缀。 |
| `description`、`schema` | 模型看到的内容。`schema` 是 zod object，未知字段会被剔除。 |
| `anyOf` | **必填**且非空：调用者至少要有其中一种能力（`chat`、`mod`、`acl`、`task`、`system`）。需要 `system` 的工具一律只在主人私聊中提供。 |
| `scopes` | 默认 `["chat", "dm"]`，也可以是 `channel`、`global`。 |
| `ownerDmOnly` | 只在主人私聊中提供该工具。 |
| `timeoutMs` | 默认 30 000，最多 120 000。超时后工具的 `signal` 会中止，模型收到错误。 |
| `execute(args, ctx)` | 返回任意可 JSON 序列化的值。预期内、需要告诉用户的失败请抛 `PluginToolError`。 |

`ctx`（由核心构造的可信上下文，绝不来自模型输出）：

| 成员 | 说明 |
| --- | --- |
| `caller` | `{ id, name, isOwner, capabilities }` |
| `chat` | 当前会话的 `{ scopeKey, type, chatId, title }`。 |
| `isOwnerDm` | 只有在主人私聊中才为真。 |
| `job` | 由定时 agent 任务调用时为 `{ id, title }`。 |
| `signal` | 超时时中止。 |
| `storage` | 绑定本插件**和**当前会话作用域的键值存储。 |
| `http` | 以调用者身份发起请求的只读 HTTP 客户端。 |

### 3.4 存储

```ts
get<T>(key): T | undefined
set(key, value): void        // 可 JSON 序列化
delete(key): boolean
keys(prefix?): string[]
```

限制：键不超过 200 个字符，值序列化成 JSON 后不超过 64 KiB，每个插件（所有作用域合计）最多 5 000 条。超出时 `set` 抛 `PluginStorageError`。插件关闭后数据保留。

### 3.5 HTTP

```ts
getJson<T>(url, { headers?, auth?, signal?, maxBytes? }): Promise<{ status, ok, url, headers, data, rawText }>
head(url, { headers?, auth?, signal? }): Promise<{ status, ok, url, headers }>
graphql<T>(url, query, variables?, { headers?, auth?, signal?, maxBytes? }): Promise<T>
```

`auth: { secret: "name", header?: "Authorization", scheme?: "Bearer" }` 会为本插件解析一条保险箱凭据，并以 `header: scheme value` 发送（`scheme: ""` 时只发送值本身）。mutation、其他 HTTP 方法和内网地址都会抛错。

---

## 4. 安全模型

插件是**可信代码**，由构建二进制的人审阅。SDK 并不对 JavaScript 做沙箱隔离；它保证只使用 SDK 的代码不会破坏核心的安全保证，并用一项 lint 测试把插件约束在这条路径上。

1. **只在编译期**：插件是在 `src/plugins/extensions.ts` 里登记的静态导入。不允许 `import()`、`require`、`eval` 或 `new Function`。
2. **不增加运行时依赖**：插件只能导入 `@tgseek/sdk`（它重新导出了 zod 的 `z`）和自己目录下的文件。`package.json` 的 5 项依赖白名单不变。
3. **零信任提示词**对插件工具和核心工具完全一致：按权限裁剪工具列表、`ToolExecutor` 执行时重新鉴权、注入可信上下文、`system` 固定为 `OWNER_TG_ID` 且只在主人私聊中可用。
4. **作用域隔离**：工具存储以可信的 scope key 为键，工具无法访问其他会话的数据。
5. **出站网络**：只能走只读连接器，因此 `WEB_PROXY` 失败即关闭和 SSRF 规则依然成立。
6. **凭据**：在所有边界上只写不读。插件只能让保险箱把凭据附加到它自己的请求上，并且前提是主人为该凭据勾选了 `plugin:<id>`（`*` 不包含插件）。
7. **没有 shell、文件和 socket**：`test/plugin-sdk-lint.test.ts` 会拒绝 `@tgseek/sdk` 和插件自身文件以外的导入（因此不能用 `node:`/`bun:` 模块），以及 `Bun.*`、`process.*`、`globalThis`、`fetch`、`WebSocket`、`XMLHttpRequest`、`EventSource` 和 `Worker`。

---

## 5. 测试插件

用 `test/helpers.ts` 里的工具函数把插件挂到测试内核上；完整示例见 `test/plugin-sdk.test.ts`（通过 `ToolExecutor` 调用工具、存储隔离、Playbook 注册、撤销）。运行 `pnpm test`，lint 测试会检查 `plugins/` 和 `examples/plugins/` 下的每个文件。

---

## 6. 设计说明

- **为什么只在编译期？** 运行时是根文件系统只读的 Distroless 单二进制；运行时加载需要可写的插件目录，还会绕过代码审阅和依赖白名单。
- **为什么用门面接口而不是 Cordis `Context`？** 内置插件使用完整内核（`src/kernel`）。扩展插件拿到的是 `PluginApi`：核心内部变化时它可以保持稳定，而且不暴露数据库仓库、bot 或模型的句柄。
- **生命周期**：每个扩展插件都会变成普通的 `PluginDefinition`（`kind: "extension"`）。开启、关闭、重载、持久化、后进先出撤销以及管理后台开关都与内置插件共用同一套机制。
- **v1 暂不提供**：从后台循环主动发消息、直接调用模型、通道适配器（Discord/飞书仍作为基于 `src/channels/` 的内置插件），以及基于 MCP 的远程插件（见路线图）。
