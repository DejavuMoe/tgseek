# Plugin SDK v2

English | [简体中文](zh-CN/plugin-sdk.md)

> **Status**: SDK API v2, plugin manifest `schemaVersion: 2`, database schema `v8` (the plugin tables `installed_plugins`, `channel_instances` and `plugin_kv` exist since `v1`).
> **Scope**: feature plugins and channel driver plugins, installed at runtime as ES module bundles. Remote plugins over MCP are on the [roadmap](roadmap.md) and not implemented.

A tgseek plugin is one ES module built against `@tgseek/sdk`. The operator installs it in the Web Admin Console (from a marketplace source, two HTTPS URLs, or an upload), reviews what it asks for, and switches it on. No rebuild of tgseek and no restart is needed: plugins are mounted, reconfigured, upgraded and removed while the service runs.

The SDK gives plugin authors a small surface instead of the core's internals, so the security rules of the core (RBAC, scope isolation, read-only egress, write-only secrets) also hold for plugin code.

---

## 1. What a plugin can do

| Capability | API | Permission domain | Boundary |
| --- | --- | --- | --- |
| Add tools the model can call | `api.tool(spec)` | `tools` | Registered in the core `ToolExecutor`: capability (`anyOf`) and scope checks, trusted chat context, argument validation, privacy scrubbing and audit logs apply unchanged. |
| Add task templates (playbooks) | `api.playbook(def)` | `automation`: `playbook:<id>` | Same runner as the built-in playbooks: read-only collection, optional model analysis, atomic state commit. |
| Run background work | `api.every(ms, fn)` | `automation`: `interval` | At least 60 s apart, never overlapping, stopped when the plugin stops. |
| Receive webhooks | `api.webhook(handler)` | `automation`: `webhook` | One handler per plugin at `/webhooks/plugin/<id>[/<sub-path>]` (`api.webhookPath`). The route carries no admin session: the plugin authenticates each request. |
| Wake goals | `api.goals.emitWebhook(tag, context)` | `automation`: `webhook` | Wakes active goals that listen for `tag`; returns how many it woke. The goal's own capability re-check still applies. |
| Send proactive notifications | `api.notify.sendMarkdown(scopeKey, markdown)` | `automation`: `notify` | Sends scrubbed Markdown to a chat scope through the core `ActionPort` (at most 16 000 characters). Returns `false` when nothing was sent. |
| Connect a chat platform | `api.channel(driver)` | `channel`: platform id | The operator creates any number of instances of the driver; each has its own id, settings, credentials and proxy mode. |
| Keep state | `api.storage`, `ctx.storage` | `storage`: `plugin`, `chat` | SQLite `plugin_kv`, namespaced per plugin. Tool storage is also bound to the current chat scope, so one group cannot read another group's data. |
| Read from the web | `api.http`, `ctx.http` | `network`: hosts | `GET`/`HEAD` and GraphQL queries only, SSRF-checked, byte-capped, fails closed through the web proxy. |
| Use stored credentials | `http` option `auth: { secret }` | `secrets`: kinds | The vault puts the value into a request header. A feature plugin never receives the plaintext. |
| Be configured | `configSchema` | — | Validated on every mount; edited in the console, even while the plugin is off. Never put secrets in config. |

What a plugin **cannot** do: run shell commands, read or write files, open sockets, load more code at runtime, add npm dependencies, or reach the database, the Cordis context, another plugin's data or the LLM registry.

---

## 2. Quick start

A plugin is a directory with two files: the source entry and its manifest.

```ts
// index.ts
import { definePlugin, defineTool, z } from "@tgseek/sdk";

export default definePlugin({
  schemaVersion: 2,
  id: "chat-notes",
  name: "Chat notes",
  description: "Save and list short notes per chat.",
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
  "name": "Chat notes",
  "description": "Save and list short notes per chat.",
  "author": "you",
  "entry": "index.ts",
  "permissions": {
    "channel": [], "tools": ["notes_add"], "storage": ["chat"],
    "network": [], "secrets": [], "automation": []
  }
}
```

Build one self-contained ES module. The three host packages stay external:

```bash
bun build index.ts --target=bun --format=esm \
  --external @tgseek/sdk --external cordis --external zod \
  --outfile chat-notes.mjs
```

Install it in Web Admin → Extensions: **Manual install** (button in the page header) → upload `manifest.json` and `chat-notes.mjs` (or give two HTTPS URLs) → review the permissions → approve. A newly installed plugin is always **off**; switch it on in the list. The page shows each plugin's version, risk tier, permissions, what it registered and why it failed to start, and edits its settings.

Runnable examples live in `examples/plugins/`:

| Example | What it shows |
| --- | --- |
| [`chat-notes`](../examples/plugins/chat-notes/index.ts) | Scope-bound storage and tools, with a manifest (complete, tested, built and installed by the test suite). |
| `github-watch` | GitHub read-only patrol playbook using a vault secret. |
| `http-json-watch` | Read-only HTTP JSON watch playbook. |
| `web-toolkit` | JSON and time zone tools that need no permission besides `tools`. |

### 2.1 How bundles are loaded

- A bundle is stored as `<DATA_DIR>/plugins/<id>/<sha256>.mjs` next to `manifest.json`. The file name is the SHA-256 of its bytes, so every version is a different module and an upgrade never meets a stale module.
- A bundle may import `@tgseek/sdk`, `cordis` and `zod`. The host answers all three with **its own** module instances, so `Context`, `z` and the SDK are the same objects in the core and in every plugin (`instanceof` and schema checks work across the boundary).
- Besides those, only static imports of these runtime helpers are accepted: `assert`, `async_hooks`, `buffer`, `crypto`, `events`, `path`, `querystring`, `stream`, `string_decoder`, `timers`, `url`, `util`, `zlib`. Anything else (`fs`, `child_process`, `net`, `bun:*`, relative files, `import()`, `require`) is refused before the file is written.
- Limits: bundle ≤ 8 MiB, manifest ≤ 256 KiB.
- The default export must be the result of `definePlugin`. Its `id` and `version` must equal the manifest's; `risk`, `category` and `permissions` must equal the manifest's when the code declares them. The manifest is what the operator approves and what the host enforces.

---

## 3. Permissions and approval

### 3.1 The six domains

Every manifest lists all six domains; `[]` asks for nothing. The host refuses whatever is not listed (`PluginPermissionError`).

| Domain | Entries | What it allows |
| --- | --- | --- |
| `channel` | Platform ids (`telegram`) | `api.channel()` for that platform. |
| `tools` | Tool names (`notes_add`); no wildcard, no `sys_` prefix | `api.tool()` with that name. |
| `storage` | `plugin`, `chat` | `api.storage` and channel instance storage (`plugin`); `ctx.storage` in tools (`chat`). |
| `network` | Host names (`api.github.com`), `*.example.com`, or `*` | Requests to those hosts. `*.example.com` covers subdomains, not `example.com` itself. |
| `secrets` | Vault secret kinds (`github_pat`), or `*` | Using secrets of that kind, once the operator also released the secret to `plugin:<id>` (or, for a channel instance, `channel:<instanceId>`). |
| `automation` | `interval`, `playbook:<id>`, `webhook`, `notify` | `api.every()`; `api.playbook()` with that id; `api.webhook()` + `api.goals.emitWebhook()` (`/webhooks/plugin/<id>`); `api.notify.sendMarkdown()`. |

### 3.2 Risk tiers

| Tier | Meaning |
| --- | --- |
| `safe` | No network, no webhooks/notifications, no secrets, no channel. |
| `standard` | Talks to the network, accepts inbound webhooks, or sends proactive notifications. |
| `elevated` | Uses vault secrets or connects a chat platform. |

A manifest may declare a higher tier than its permissions need, never a lower one: the host shows and compares the higher of the declared tier and the tier its permissions imply.

### 3.3 Approval

| Change | Needs approval |
| --- | --- |
| First installation | Yes |
| Upgrade with the same or fewer permissions | No |
| Upgrade that adds an entry to any domain, or raises the risk tier | Yes |
| Downgrade, or the same version with different bytes | Yes |

The console (and `POST …/preview`) returns the permission diff and a `permissionsHash`. An approval is `{ "approved": true, "permissionsHash": "<that hash>" }`. Without approval the request fails with `409 APPROVAL_REQUIRED`; with a hash that no longer matches what would be installed it fails with `409 PERMISSIONS_CHANGED`, so an approval never applies to anything but what was reviewed.

An entry that an installed wildcard already covers is not new: a plugin with `network: ["*"]` may later list `api.github.com` without a new approval.

### 3.4 Integrity

- The SHA-256 of the downloaded or uploaded bytes must equal the expected one (the index entry, the reviewed preview, or the `<sha256>.mjs` file name of a URL). A mismatch is refused with `422 BUNDLE_SHA256_MISMATCH` and nothing is written.
- At every start the stored file is hashed again. A file that changed on disk is not loaded; the plugin is shown as broken until it is reinstalled.

---

## 4. Lifecycle

| Operation | Behaviour |
| --- | --- |
| Install | Validates the manifest, checks the bundle, its hash and the approval, imports it once to compare it with the manifest, then records it as installed and **off**. |
| Enable / disable | Mounts or unmounts the plugin. Disabling removes its tools, playbooks, timers and channel drivers (running instances are stopped). |
| Configure | Saves the settings; a running plugin is re-mounted with them. Settings the schema refuses are not saved. |
| Upgrade | Installs the new bundle beside the old one, then swaps a running plugin over. Settings, stored data and channel instances are kept. If the new version does not start, the old one is restored and keeps running. |
| Reload | Re-mounts the current version. |
| Uninstall | Removes the plugin, its files and its record. Stored data is kept unless the operator asks to delete it. A plugin that still has channel instances cannot be removed (`409 PLUGIN_HAS_CHANNELS`). |

`setup(api)` runs on every mount. Everything registered through `api` is undone on unmount: synchronous cleanup runs in reverse order of registration, asynchronous cleanup is awaited before the unmount completes. A throw in `setup` aborts the mount and undoes what was registered so far.

---

## 5. API reference

### 5.1 `definePlugin(spec)`

| Field | Type | Notes |
| --- | --- | --- |
| `schemaVersion` | `2?` | Optional in code; always `2`. |
| `id` | `string` | `^[a-z][a-z0-9-]{1,31}$`, not a reserved id. Also the storage namespace and the vault consumer `plugin:<id>`. |
| `name` / `description` | `string` | Shown in the console. |
| `version` | `string` | `MAJOR.MINOR.PATCH`. |
| `risk` | `"safe" \| "standard" \| "elevated"?` | Default `safe`. |
| `category` | `"channel" \| "security" \| "monitoring" \| "productivity" \| "utility" \| "general"?` | Default `general`. |
| `permissions` | `Partial<PluginPermissions>?` | Domains left out ask for nothing. |
| `configSchema` | `z.ZodType?` | Default: no settings. Defaults are applied before `setup`. |
| `setup(api)` | `(api) => void \| Promise<void>` | See §4. |

The manifest adds `kind` (`plugin`; the schema also lists `template` and `skill`, but the plugin engine installs only `plugin`: a `skill` pack is installed from the marketplace as a skill, see §7, and `template` is not installable), `minCoreVersion`, `author`, `entry`, and optionally `configSchema` as JSON Schema for the console form.

### 5.2 `PluginApi`

| Member | Description |
| --- | --- |
| `id`, `config`, `timeZone` | Plugin id, validated settings, service time zone. |
| `log` | `debug/info/warn/error(message, fields?)`, tagged with the plugin id. Vault secrets are redacted. |
| `tool(spec)` | Registers a tool (§5.3). |
| `playbook(def)` | Registers a playbook; ids follow `^[a-z][a-z0-9-]{1,63}$`. |
| `channel(driver)` | Registers a channel driver (§6). |
| `every(ms, fn, { immediate? })` | Background loop; `ms ≥ 60_000`. `fn(signal)` gets an `AbortSignal` that fires when the plugin stops. Errors are logged and the loop continues. |
| `onDispose(fn)` | Extra cleanup. |
| `storage` | Plugin-wide key/value store (§5.4). |
| `http` | Read-only HTTP client (§5.5), acting on the owner's behalf. |
| `secrets` | `consumer` (`plugin:<id>`) and `has(name)`: whether a secret exists, is released to this plugin and is of a permitted kind. |
| `webhookPath` | `/webhooks/plugin/<id>`: the path of this plugin's inbound webhook on the console listener. |
| `webhook(handler)` | Registers the plugin's one inbound HTTP handler `(req: Request) => Response` (needs `automation`: `webhook`). Answers `503` while the plugin is not active. |
| `notify` | `sendMarkdown(scopeKey, markdown)`: proactive message to a chat scope (needs `automation`: `notify`). |
| `goals` | `emitWebhook(tag, context)`: wakes goals listening for the webhook tag (needs `automation`: `webhook`). |

### 5.3 Tools: `defineTool(spec)`

| Field | Notes |
| --- | --- |
| `name` | `^[a-z][a-z0-9_]{2,47}$`; must not start with `sys_`; unique across the core and all plugins; listed in `permissions.tools`. |
| `description`, `schema` | What the model sees. `schema` is a zod object; unknown keys are stripped. |
| `anyOf` | **Required**, non-empty: the caller needs at least one of these capabilities (`chat`, `mod`, `acl`, `task`, `code`, `system`). Tools requiring `system` are always owner-DM-only. |
| `scopes` | Default `["chat", "dm"]`. Also `channel`, `global`. |
| `ownerDmOnly` | Offer the tool only in an owner's own direct chat. |
| `timeoutMs` | Default 30 000, at most 120 000. On timeout the tool's `signal` aborts and the model gets an error. |
| `execute(args, ctx)` | Return any JSON-serializable value. Throw `PluginToolError` for an expected failure the caller should read. |

`ctx` is trusted: the core builds it from the channel event, never from model output.

| Member | Description |
| --- | --- |
| `caller` | `{ id, name, isOwner, capabilities }` |
| `chat` | `{ scopeKey, type, instanceId, chatId, title }` of the current conversation. |
| `isOwnerDm` | True only in an owner's own direct chat. |
| `job` | `{ id, title }` when a scheduled agent job runs the tool. |
| `turn` | Facts about the live trigger message, taken from the channel event and never from model output: `replyToUserId`, `replyToMessageId`, `triggerMessageId`, `threadId` (each optional). Absent in scheduled jobs. |
| `signal` | Aborts on timeout or when the plugin stops. |
| `storage` | Key/value store bound to this plugin **and** this chat scope. |
| `http` | Read-only HTTP client acting on the caller's behalf. |

### 5.4 Storage

```ts
get<T>(key): T | undefined
set(key, value): void        // JSON-serializable
delete(key): boolean
keys(prefix?): string[]
```

Limits: key ≤ 200 characters, value ≤ 64 KiB as JSON, 5 000 entries per plugin (all scopes). `set` throws `PluginStorageError` beyond them. Data stays when a plugin is disabled, upgraded or uninstalled without deleting its data.

### 5.5 HTTP

```ts
getText(url, { headers?, signal?, maxBytes? }): Promise<{ status, ok, url, text }>
getJson<T>(url, { headers?, auth?, signal?, maxBytes? }): Promise<{ status, ok, url, headers, data, rawText }>
head(url, { headers?, auth?, signal? }): Promise<{ status, ok, url, headers }>
graphql<T>(url, query, variables?, { headers?, auth?, signal?, maxBytes? }): Promise<T>
```

`auth: { secret: "name", header?: "Authorization", scheme?: "Bearer" }` makes the vault send the secret as `header: scheme value` (`scheme: ""` sends the bare value). Hosts outside `permissions.network`, mutations, other verbs and private addresses throw.

---

## 6. Channel drivers

A channel driver plugin teaches tgseek one chat platform. The driver is registered once; the operator creates **instances** of it (one per bot account), each with its own id, name, settings, vault secrets and proxy mode.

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

`createInstance(instance)` receives a `ChannelInstanceContext`:

| Member | Description |
| --- | --- |
| `instanceId`, `platform`, `name` | The instance id is also the first segment of every scope key of this instance. |
| `config` | Validated by `instanceConfigSchema`. Credentials are vault secret **names**, never values. |
| `secrets.resolve(name)` | The plaintext of a secret released to `channel:<instanceId>` and of a kind in `permissions.secrets`. Registered with the log and chat redactors. Keep it in memory and send it nowhere but the platform. |
| `http.fetch(url, init)` | Any HTTP method, only to hosts in `permissions.network`. Redirects are not followed. Honours the instance's proxy mode. |
| `ws.connect(url, { headers?, protocols? })` | Opens an outbound `WebSocket` (e.g. a platform gateway): `ws:`/`wss:` only, only to hosts in `permissions.network`, through the proxy the instance's mode asks for. Fails closed like `http.fetch`. |
| `proxyMode` | `inherit` (follow the console's `channelsDefault` routing policy), `direct` (never use the proxy), `proxy` (required). The route is resolved per request, so a proxy change applies without restarting the instance. `inherit` (when it resolves to the proxy) and `proxy` fail closed: no direct fallback. |
| `storage` | Store of this instance (needs `storage: ["plugin"]`). |
| `signal` | Aborts when the instance stops. |
| `webhookPath` | `/webhooks/channel/<instanceId>` on the console listener (sub-paths reach the same instance). |
| `wsPath` | `/ws/channel/<instanceId>`: the WebSocket endpoint (e.g. a OneBot v11 reverse WebSocket). |
| `inbound.dispatch(event)` | Feeds a normalized event into the core from a webhook or socket handler (outside the `start` sink). Only events of this instance are accepted; resolves `false` while the instance is not running. |
| `actions.lookup(token)` | Kind, scope and expiry of a button token the core issued in a chat of this instance, or `null`. |
| `verification.isPending(scopeKey, userId)` | Whether a member still has to answer join verification in a chat of this instance. |
| `reportStatus(status)` | Saves a small status object shown in the console. By convention (core ≥ `0.6.3`) `status.problems` is a list of `{ code, message }` set-up problems, for example `{ code: "group_privacy", message: "…" }`: `code` in lower_snake_case, `message` plain English of at most 300 characters, at most 5 entries. The Dashboard and `sys_status` show them as health hints, Report the whole list each time; a status without `problems` shows none. |

The returned adapter has `start(sink)`, `stop()`, a required `port` (`identity`, `send`, `edit`, and optionally `deleteMessage`, `sendDocument`, `sendTyping`, `messageLink`, `directory`, `sendMedia`, `react`, `sendPoll`, `stopPoll`) and optional `streamPort`, `interactionPort`, `modPort` and `tools`. The host adds the instance id and the driver's capabilities and turns it into a core channel.

**Media, reactions and polls (SDK v2.1).** All four are optional members of `port`; implement what the platform can do natively.

| Member | Description |
| --- | --- |
| `sendMedia(chatId, media, opts?)` | Uploads one `OutboundMedia`: `kind` (`photo`, `audio`, `voice`, `video`, `animation`, `document`, `sticker`), `bytes`, `filename`, optional `mime`, `caption`, `durationSec`, `width`, `height`. Map `kind` to the closest native message type and send what the platform cannot show natively as a plain document. Returns the message id. The core has already scrubbed `caption` and capped the size (50 MiB). Without `sendMedia`, `document` media still goes through `sendDocument`; other kinds fail with `ChannelUnsupportedError`. |
| `react(chatId, messageId, emoji)` | Sets the bot's reaction on a message; `null` removes it. |
| `sendPoll(chatId, poll, opts?)` | Posts an `OutboundPoll` (`question`, `options`, `isAnonymous`, `allowsMultipleAnswers`, `type` `regular` or `quiz`, `correctOptionIndex`, `explanation`, `openPeriodSec`) and returns its message id. |
| `stopPoll(chatId, messageId)` | Closes a poll the bot posted. |

The core exposes them to the model as `chat_react`, `chat_send_poll` and (for sandbox files) `sandbox_send_file` where the channel supports them.

**Inbound attachments.** Besides `images`, a normalized `InboundMessage` (and its `replyTo`) may carry `attachments: InboundAttachment[]` for voice notes, audio, video, animations, documents and stickers. An `InboundAttachment` has `kind`, optional `mime`, `filename`, `size` and `durationSec`, and a lazy `load(signal?)` that downloads the bytes into memory; enforce your own size cap in `load` and report `size` when the platform does. The core never writes the bytes to disk by itself: documents are read for a turn (text excerpts, and a copy in the caller's sandbox workspace `.inbox/` when the caller may use the sandbox), and only the metadata is stored in history.

**Streaming drafts and stopping** (core ≥ `0.6.3`). `port.sendDraft(chatId, draftId, message, opts?)` is optional and shows or updates an ephemeral preview of the answer while it is written (the core calls it at most every 250 ms in a direct chat). It returns `Promise<boolean | "stopped">`: `true` when the preview is shown, `false` when this conversation cannot show previews (the core then shows the typing indicator), and `"stopped"` when the reader stopped this draft on the platform, for example with Telegram's stop button. On `"stopped"` the core ends generation and sends what was written so far as the reply, with no error notice. The contract works both ways: a core older than `0.6.3` reads `"stopped"` as shown, and a plugin that still returns `true` or `false` keeps working, it just cannot report a stop. In a group the core does not call `sendDraft`; it edits its "thinking" message through `edit`, so declare `supportsEdit` honestly.

**Links on plain-text platforms** (core ≥ `0.6.3`). For a driver that declares `richFormat: "plain"`, the core appends the address of every web link to its text as `title (https://…)`. A plain-text driver needs to do nothing for it, and must not rewrite links itself.

**Inbound reactions** (core ≥ `0.6.2`). A driver may report a reaction on a message with `{ type: "reaction", reaction }`, where `InboundReaction` holds `instanceId`, `platform`, `chatId`, `chatType`, `messageId`, `user` (an `InboundSender`), `added` and `removed` (emoji or the platform's short names such as `+1`; optionally `current`, the person's whole set after the change) and `timestampMs`. Use the chat id and message id you use for messages and for the result of `send`, so the core can match the reaction to its own reply. Send at most `MAX_REACTIONS_PER_EVENT` (20) entries of at most `MAX_REACTION_CHARS` (64) characters, and do not report the bot's own reactions. The event is optional. The core uses it for one thing: a like or dislike on one of the bot's replies, from the person the reply was for or from an owner, is feedback on that turn (spec §10.5). A reaction on any other message is dropped and nothing is stored.

**Channel tools.** `adapter.tools` is a list of `defineChannelTool(spec)` tools (same fields as `defineTool`, §5.3) that close over this instance's authenticated platform client, for example `tg_manage_topic` or `discord_manage_thread`. The host registers them when the instance starts and removes them when it stops. Names must be listed in `permissions.tools`. A channel tool is offered only in conversations of its own instance (`ctx.chat.instanceId`); several instances of one driver may declare the same name and each call is routed to the instance of the conversation. Standard RBAC applies: `anyOf`, `scopes`, `ownerDmOnly`, timeout and output redaction.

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

**Webhooks and WebSockets.** `handleWebhook(req)` answers `POST`, `PUT` and `GET /webhooks/channel/<instanceId>[/<sub-path>]` (bodies up to 1 MiB); `handleWebSocketUpgrade(req)` answers the upgrade of `GET /ws/channel/<instanceId>` by returning socket handlers, or `null` to refuse. These routes have **no admin session**: the driver must authenticate every request itself (signature, secret token).

Channel instances are managed by the core `ChannelManager` through `GET/POST /api/channels`, `GET /api/channels/drivers`, `POST /api/channels/validate`, `GET/PATCH/DELETE /api/channels/:id`, `GET /api/channels/:id/status` and `POST /api/channels/:id/start|stop|restart`. Settings are validated against `instanceConfigSchema` before they are saved. Disabling the plugin stops its instances; they start again when it is enabled.

---

## 7. Marketplace

A marketplace source is an HTTPS URL of a `marketplace.json` index. The official source is the `master` branch of `DejavuMoe/tgseek-plugins`; operators can add their own sources or switch any source off.

An index entry of generation 2 carries `schemaVersion: 2`, the manifest fields, `manifestUrl` + `sha256` (of the manifest) and `bundleUrl` + `bundleSha256`. Entries of the older generation are listed as not installable. Everything is downloaded by the core's read-only client (web proxy and SSRF rules apply) and verified against the hashes in the index before the permission review is shown.

A marketplace item may also have `kind: "skill"`: a `SKILL.md` pack. It is downloaded, checked against its SHA-256 and installed into the skill manager with one click, disabled by default, keeping the enabled state and scopes on update. A skill is prompt text and asks for no permissions, so there is no permission review; enable it under Agent & RBAC → Skills.

Nothing is bundled with the image: plugins come from a source, from two HTTPS URLs, or from an upload.

---

## 8. Security model

Plugins are **in-process code that the operator approved**. The loader does not sandbox JavaScript. What protects the service is:

1. **Review before code runs.** Nothing is installed without an approval bound to the exact risk tier and permission lists, and to the SHA-256 of the bytes.
2. **Enforcement in the facade.** Every `PluginApi` call is checked against the approved permissions. A plugin gets `PluginApi`, never the Cordis `Context`, repositories, a core channel adapter or the LLM registry.
3. **Import screening.** A bundle that imports anything beyond the three host packages and the pure helpers in §2.1, or that loads code at runtime, is refused. This is defence in depth, not a sandbox: install only plugins you trust.
4. **Zero-Trust Prompting** applies to plugin tools exactly as to core tools: pruned tool lists, `ToolExecutor` re-authorization at execution time, trusted context injection, `system` reserved for paired owners.
5. **Scope isolation.** Tool storage is keyed by the trusted scope key; a tool cannot address another chat's data.
6. **Egress.** Feature plugins reach the network only through the read-only connector, to hosts they were approved for. Channel instances may use other verbs, to approved hosts only.
7. **Secrets.** A feature plugin can only make the vault attach a secret to its own requests. Only a channel instance can read a plaintext, and only of a secret the operator released to that instance. `*` in a secret's consumer list never covers plugins.
8. **Off by default.** A new plugin does nothing until the operator switches it on.

`test/plugin-sdk-lint.test.ts` keeps the examples in `examples/plugins/` stricter than the loader: they import only `@tgseek/sdk` and their own files and use no `Bun.*`, `process.*`, `globalThis`, `fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource` or `Worker`.

---

## 9. Testing a plugin

`test/plugin-engine-v2.test.ts` installs real bundles into a temporary `DATA_DIR` (`test/plugin-bundles.ts` builds them) and covers the host singletons, tools, channel drivers, hot upgrade, the approval gate and hash checks. `test/plugin-sdk.test.ts` mounts SDK plugins in a test kernel (tool calls through `ToolExecutor`, storage isolation, permission refusals, playbooks, disposal). Run `pnpm test`.

---

## 10. Design notes

- **Why runtime bundles?** Operators run the published image. Installing, upgrading and removing a plugin must not need a rebuild or a restart, and a channel must be replaceable without touching the core.
- **Why content-addressed files?** One version, one file, one module identity: upgrades and rollbacks cannot pick up stale code, and the file name is the checksum.
- **Why host modules?** A plugin that bundled its own `zod` or `cordis` would fail `instanceof` and schema checks against the core's. Three shared packages keep bundles small and compatible.
- **Why a facade instead of Cordis `Context`?** The core can keep `PluginApi` stable while internals change, and it is the single place where permissions are enforced.
- **Not in v2**: direct model calls from feature plugins (a playbook may ask for one analysis step), installable `template` packages, a `skill` pack through the plugin engine (skills have their own marketplace install), and remote plugins over MCP (roadmap). Proactive messages exist as `api.notify.sendMarkdown`.
