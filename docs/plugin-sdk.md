# Plugin SDK (compile-time extensions)

English | [简体中文](zh-CN/plugin-sdk.md)

> **Status**: SDK API v1, schema `v11` (`plugin_kv`).
> **Scope**: compile-time plugins only. Remote plugins over MCP are on the [roadmap](roadmap.md) and not implemented.

tgseek is a single compiled binary in a shell-less container. A plugin is TypeScript that you compile **into** that binary: there is no runtime code loading, no plugin marketplace and no `npm install` at start-up. The SDK gives plugin authors a small, stable surface (`@tgseek/sdk`) instead of the bot's internals, so the security rules of the core (RBAC, scope isolation, read-only egress, write-only secrets) hold for plugin code too.

---

## 1. What a plugin can do

| Capability | API | Boundary |
| --- | --- | --- |
| Add tools the model can call | `api.tool(spec)` | Registered in the core `ToolExecutor`: capability (`anyOf`) and scope checks, trusted chat context, argument validation, privacy scrubbing and audit logs apply unchanged. |
| Add task templates (playbooks) | `api.playbook(def)` | Same `PlaybookDefinition` contract and runner as `github-security-watch`: read-only collection, optional LLM analysis, atomic state commit. Shows up under Plugins & Templates → Available templates, grouped under the plugin. |
| Run background work | `api.every(ms, fn)` | At least 60 s apart, never overlapping, drained on shutdown, stopped when the plugin is disabled. |
| Keep state | `api.storage`, `ctx.storage` | SQLite `plugin_kv`, namespaced per plugin. Tool storage is also bound to the **current chat scope**, so one group cannot read another group's data. |
| Read from the web | `api.http`, `ctx.http` | The core read-only connector: `GET`/`HEAD` and GraphQL queries only, SSRF-checked, byte-capped, fails closed through `WEB_PROXY`. |
| Use stored credentials | `http` option `auth: { secret }` | The vault decrypts inside the SDK and only puts the value into a request header. Plugin code never receives the plaintext. The owner must tick the plugin for that secret in Web Admin → System → Secrets vault (stored as `plugin:<id>`). |
| Be configured | `config` (zod schema) | Validated on every mount; editable as JSON in Web Admin → Plugins & Templates, even while the plugin is off. Never put secrets in config. |

What a plugin **cannot** do: run shell commands, read or write files, open sockets or call `fetch` directly, load code at runtime, add npm dependencies, send Telegram messages outside a tool result or a playbook report, or reach the database, the Telegram bot or the LLM registry directly.

---

## 2. Quick start

```text
plugins/
├── index.ts            # the manifest: the plugins compiled into this binary
└── chat-notes/
    └── index.ts        # one plugin per directory
```

```ts
// plugins/chat-notes/index.ts
import { definePlugin, defineTool, z } from "@tgseek/sdk";

export default definePlugin({
  id: "chat-notes",
  name: "群笔记",
  description: "Save and list short notes per chat.",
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
// plugins/index.ts
import chatNotes from "./chat-notes";
export const EXTENSION_PLUGINS = [chatNotes];
```

Then build as usual: `pnpm run typecheck && pnpm test && pnpm run build`. Extension plugins start **disabled** unless they set `defaultEnabled: true`. Turn them on in Web Admin → Plugins & Templates → Extension plugins; the choice persists in `plugin_configs`. The same page shows each plugin's version, what it registered (tools, templates, background loops) and why it failed to start, and edits its config as JSON. Saving a config hot-reloads a running plugin; for a plugin that is off it only stores the config, and the plugin starts with it when switched on. A plugin that fails to start at boot is logged and left off; the bot keeps running.

The core ships no feature plugins (only `channel-telegram` and `web-admin`). Runnable examples live in `examples/plugins/`:

| Example | What it shows |
| --- | --- |
| [`chat-notes`](../examples/plugins/chat-notes/index.ts) | Scope-bound storage and tools (complete, tested). |
| `github-watch` | GitHub read-only patrol playbook using a vault PAT. |
| `http-json-watch` | Read-only HTTP JSON watch playbook. |
| `web-toolkit` | Safe JSON and timezone tools. |
| `shell-exec` | `risk: "dangerous"` plugin; see below. |

**Risk tiers.** Every plugin may declare `risk: "safe" | "elevated" | "dangerous"` (the default is `safe`); Web Admin shows it as a badge. A `dangerous` plugin is never loaded unless the operator sets `TGSEEK_ALLOW_DANGEROUS_PLUGINS=true`, and it should also stay default-disabled, restrict its tools to the owner (DM + `system`), and write audit logs. `shell-exec` follows all of this and refuses to run in the Distroless image, which has no shell.

---

## 3. API reference

### 3.1 `definePlugin(def)`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `string` | `^[a-z][a-z0-9-]{1,31}$`, unique, not a built-in id. Also the storage namespace and the vault consumer name (`plugin:<id>`). |
| `name` / `description` | `string` | Shown in Web Admin. |
| `version` | `string` | The plugin's own version, shown in Web Admin. |
| `defaultEnabled` | `boolean?` | Default `false`. |
| `config` | `z.ZodType?` | Default `z.object({})`. Defaults are applied before `setup`. |
| `setup(api)` | `(api) => void \| Promise<void>` | Runs on every enable and reload. Everything registered through `api` is undone when the plugin is disabled, reloaded or the process stops (LIFO). A throw aborts the mount and undoes partial registrations. |

### 3.2 `PluginApi`

| Member | Description |
| --- | --- |
| `id`, `config`, `timeZone` | Plugin id, validated config, bot time zone. |
| `log` | `debug/info/warn/error(message, fields?)`, tagged with the plugin id. Secrets registered in the vault are redacted. |
| `tool(spec)` | Registers a tool (see 3.3). |
| `playbook(def)` | Registers a `PlaybookDefinition` (see `src/playbooks/types.ts`); ids follow `^[a-z][a-z0-9-]{1,63}$`. |
| `every(ms, fn, { immediate? })` | Background loop; `ms ≥ 60_000`. `fn(signal)` gets an `AbortSignal` that fires on dispose. Errors are logged, the loop continues. |
| `onDispose(fn)` | Extra cleanup, run in LIFO order with the rest. |
| `storage` | Plugin-wide key/value store (see 3.4). |
| `http` | Read-only HTTP client (see 3.5), acting on the owner's behalf. |

### 3.3 Tools: `defineTool(spec)`

| Field | Notes |
| --- | --- |
| `name` | `^[a-z][a-z0-9_]{2,47}$`; must not start with `sys_`; must be unique across core and plugins. Prefixing with the plugin id is recommended. |
| `description`, `schema` | What the model sees. `schema` is a zod object; unknown keys are stripped. |
| `anyOf` | **Required**, non-empty: the caller needs at least one of these capabilities (`chat`, `mod`, `acl`, `task`, `system`). Tools requiring `system` are always owner-DM-only. |
| `scopes` | Default `["chat", "dm"]`. Also `channel`, `global`. |
| `ownerDmOnly` | Offer the tool only in the owner's private chat. |
| `timeoutMs` | Default 30 000, at most 120 000. On timeout the tool's `signal` aborts and the model gets an error. |
| `execute(args, ctx)` | Return any JSON-serializable value. Throw `PluginToolError` for an expected, user-facing failure. |

`ctx` (trusted, built by the core, never from model output):

| Member | Description |
| --- | --- |
| `caller` | `{ id, name, isOwner, capabilities }` |
| `chat` | `{ scopeKey, type, chatId, title }` of the current conversation. |
| `isOwnerDm` | True only in the owner's private chat. |
| `job` | `{ id, title }` when a scheduled agent job runs the tool. |
| `signal` | Aborts on timeout. |
| `storage` | Key/value store bound to this plugin **and** this chat scope. |
| `http` | Read-only HTTP client acting on the caller's behalf. |

### 3.4 Storage

```ts
get<T>(key): T | undefined
set(key, value): void        // JSON-serializable
delete(key): boolean
keys(prefix?): string[]
```

Limits: key ≤ 200 characters, value ≤ 64 KiB as JSON, 5 000 entries per plugin (all scopes). `set` throws `PluginStorageError` beyond them. Data stays when a plugin is disabled.

### 3.5 HTTP

```ts
getJson<T>(url, { headers?, auth?, signal?, maxBytes? }): Promise<{ status, ok, url, headers, data, rawText }>
head(url, { headers?, auth?, signal? }): Promise<{ status, ok, url, headers }>
graphql<T>(url, query, variables?, { headers?, auth?, signal?, maxBytes? }): Promise<T>
```

`auth: { secret: "name", header?: "Authorization", scheme?: "Bearer" }` resolves a vault secret for this plugin and sends it as `header: scheme value` (`scheme: ""` sends the bare value). Mutations, other verbs and private addresses throw.

---

## 4. Security model

Plugins are **trusted code** reviewed by whoever builds the binary. The SDK does not sandbox JavaScript; it keeps the core's guarantees intact for code that only uses the SDK, and a lint test keeps plugins on that path.

1. **Compile time only**: plugins are static imports listed in `plugins/index.ts`. No `import()`, `require`, `eval` or `new Function`.
2. **No new runtime dependencies**: plugins import only `@tgseek/sdk` (which re-exports `z` from zod) and their own files. The 5-dependency whitelist in `package.json` does not change.
3. **Zero-Trust Prompting** applies to plugin tools exactly as to core tools: pruned tool lists, `ToolExecutor` re-authorization at execution time, trusted context injection, `system` pinned to `OWNER_TG_ID` in the owner's DM.
4. **Scope isolation**: tool storage is keyed by the trusted scope key; a tool cannot address another chat's data.
5. **Egress**: only through the read-only connector, so `WEB_PROXY` fail-closed and SSRF rules hold.
6. **Secrets**: write-only at every boundary. A plugin can only make the vault attach a secret to its own requests, and only if the owner listed `plugin:<id>` for that secret (`*` does not include plugins).
7. **No shell, files or sockets**: `test/plugin-sdk-lint.test.ts` rejects imports other than `@tgseek/sdk` and the plugin's own files (so no `node:`/`bun:` modules), plus `Bun.*`, `process.*`, `globalThis`, `fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource` and `Worker`.

---

## 5. Testing a plugin

Mount it in a test kernel with the helpers in `test/helpers.ts`; see `test/plugin-sdk.test.ts` for a full example (tool calls through `ToolExecutor`, storage isolation, playbook registration, disposal). Run `pnpm test`; the lint test checks every file under `plugins/` and `examples/plugins/`.

---

## 6. Design notes

- **Why compile time?** The runtime is a Distroless single binary with a read-only root filesystem; runtime loading would need a writable plugin directory and would bypass review and the dependency whitelist.
- **Why a facade instead of Cordis `Context`?** Built-in plugins use the full kernel (`src/kernel`). Extension plugins get `PluginApi`, which the core can keep stable while internals change, and which exposes no repository, bot or LLM handles.
- **Lifecycle**: each extension plugin becomes a regular `PluginDefinition` (`kind: "extension"`). Enable, disable, reload, persistence, LIFO disposal and Web Admin toggles are shared with built-ins.
- **Not in v1**: sending messages from background loops, direct LLM calls, channel adapters (Discord/Feishu stay built-in plugins on `src/channels/`), and remote plugins over MCP (roadmap).
