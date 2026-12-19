# Plugin SDK

English | [简体中文](zh-CN/plugin-sdk.md)

> **Status**: SDK `2.8.0` (`@tgseek/sdk` on npm, API v2), plugin manifest `schemaVersion: 2`, database schema `v16` (the plugin tables `installed_plugins`, `channel_instances` and `plugin_kv` exist since `v1`; `plugin_scopes` and `kb_sources` since `v9`). The default minimum core is `0.6.4`. Localized `names` or `descriptions` require `0.6.9`. Drivers using the new channel APIs must set `tgseek.minCoreVersion` in `package.json` to `0.6.13`. A plugin that imports `PluginHttpError`, `BUTTONS_PER_ROW` or `STORAGE_KEY_CHARS` (new in `2.5.0`) must set it to `0.6.14`. A plugin that uses something new in `2.6.0` (`PluginLlmError`, `RESERVED_TOOL_PREFIXES`, `isValidPluginToolName`, a speech, transcription or image provider, `OutboundOptions.draftId`) must set it to `0.6.21`. A media provider that opens a WebSocket through `ctx.ws` (new in `2.7.0`) must set it to `0.6.23`. For a driver that imports `CHAT_ACTIONS` or depends on SDK `2.8.0` media features, set `tgseek.minCoreVersion` to `0.6.26`.
> **Scope**: feature plugins and channel driver plugins, installed at runtime as ES module bundles. Remote plugins over MCP are on the [roadmap](roadmap.md) and not implemented.
> **Reference**: [permission entries, limits and error codes](reference/plugin-permissions.md) and [every declaration of the SDK](reference/plugin-api.md) are generated from the code. This page explains how the pieces fit.

A tgseek plugin is one ES module built against `@tgseek/sdk`. The operator installs it in the Web Admin Console (from a marketplace source, two HTTPS URLs, or an upload), reviews what it asks for, and switches it on. No rebuild of tgseek and no restart is needed: plugins are mounted, reconfigured, upgraded and removed while the service runs.

The SDK gives plugin authors a small surface instead of the core's internals, so the security rules of the core (RBAC, scope isolation, read-only egress, write-only secrets) also hold for plugin code.

---

## 1. What a plugin can do

| Capability | API | Permission | Boundary |
| --- | --- | --- | --- |
| Add tools the model can call | `api.tool(spec)` | `tools`: tool names | Registered in the core `ToolExecutor`: capability (`anyOf`) and scope checks, trusted chat context, argument validation, privacy scrubbing and audit logs apply unchanged. |
| Answer slash commands | `api.command(spec)` | `automation`: `command:<name>` | Answered by the core's command router on every channel, listed by `/help` and in the platform's command menu. No model runs. |
| Read messages | `api.on("message", fn)` | `automation`: `observe:message` | A read-only copy after the core stored the message, only in conversations the operator switched the plugin on in. A handler cannot block or change a message. |
| React to joins, leaves and reactions | `api.on("member" \| "reaction", fn)` | `automation`: `event:member`, `event:reaction` | Same rules as messages. |
| Put buttons under its messages | `buttons` option, `api.on("action", fn)` | none beyond sending | A press comes back only to the plugin that sent the button, in the same conversation. |
| Send messages on its own | `api.notify`, `ctx.reply` in an event handler | `automation`: `notify` | Scrubbed Markdown through the core `ActionPort` (at most 16 000 characters). A reply to a command needs no `notify`. |
| Call a model | `api.llm.generate(request)` | `automation`: `llm` | The service's `fast` model, without tools, metered against a daily token budget the operator sets per plugin. |
| Read recent messages | `api.history.recent(scopeKey)` | `storage`: `chat-history` | The newest 50 messages of a conversation the plugin is switched on in. |
| Read and save memory | `api.memory.search` / `save` | `storage`: `memory` | Facts of a conversation the plugin is switched on in. A save goes through the core's write path, is tagged `plugin:<id>` and can be undone in the learning ledger. Profiles and owner rules are out of reach. |
| Ship a skill | `api.skill(spec)` | `automation`: `skills` | `SKILL.md` text offered where the plugin is switched on, gone when it stops. Prompt text only. |
| Offer web search | `api.provide("search", provider)` | `automation`: `provider:search` | One more backend the operator can pick for `web_search`. |
| Offer speech, transcription or images | `api.ttsProvider`, `api.sttProvider`, `api.imageProvider` | `automation`: `provider:tts`, `provider:stt`, `provider:image` | A backend the operator can choose for the `tts`, `stt` or `image` slot. Read-only HTTP and no tools, like a search backend; the core masks what goes in, checks what comes back and records every call. |
| Feed the knowledge base | `api.provide("kb-importer", importer)` | `automation`: `provider:kb-import` | The plugin only fetches documents; the core checks, converts, indexes and removes them on the operator's schedule. |
| Add task templates (playbooks) | `api.playbook(def)` | `automation`: `playbook:<id>` | Same runner as the core's: read-only collection, optional model analysis, atomic state commit. |
| Run background work | `api.every(ms, fn)` | `automation`: `interval` | At least 60 s apart, never overlapping, stopped when the plugin stops. |
| Receive webhooks | `api.webhook(handler)` | `automation`: `webhook` | One handler per plugin at `/webhooks/plugin/<id>[/<sub-path>]` (`api.webhookPath`). The route carries no admin session: the plugin authenticates each request. |
| Wake goals | `api.goals.emitWebhook(tag, context)` | `automation`: `webhook` | Wakes active goals that listen for `tag`; returns how many it woke. The goal's own capability re-check still applies. |
| Report how a turn ended | `api.learning.signal(signal)` | `automation`: `learning-signal` | Kept with the turn as untrusted evidence the operator can read. Nothing is learned from it. |
| Connect a chat platform | `api.channel(driver)` | `channel`: platform id | The operator creates any number of instances of the driver; each has its own id, settings, credentials and proxy mode. |
| Keep state | `api.storage`, `ctx.storage` | `storage`: `plugin`, `chat` | SQLite `plugin_kv`, namespaced per plugin. `ctx.storage` is also bound to the conversation of the call, so one group cannot read another group's data. |
| Read from the web | `api.http`, `ctx.http` | `network`: hosts | `GET`/`HEAD` and GraphQL queries only, SSRF-checked, byte-capped, fails closed through the web proxy. |
| Use stored credentials | `http` option `auth: { secret }` | `secrets`: kinds | The vault puts the value into a request header. A feature plugin never receives the plaintext. |
| Be configured | `configSchema` | none | Validated on every mount; edited in the console, even while the plugin is off. Never put secrets in config. |

What a plugin **cannot** do: run shell commands, read or write files, open sockets, load more code at runtime, add npm dependencies, or reach the database, the Cordis context, another plugin's data, another conversation's lane transcript or the LLM registry.

---

## 2. Quick start

You need [Bun](https://bun.sh) `1.4` or newer. No checkout of tgseek is needed.

```bash
bun create tgseek-plugin my-plugin --template tool
cd my-plugin
bun install
bun test             # the plugin against the mock host of @tgseek/sdk/testing
bun run typecheck
bun run build        # dist/my-plugin.mjs and dist/plugin.json
```

The whole plugin is `src/index.ts`:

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

Install it in Web Admin → Extensions: **Manual install** (button in the page header) → upload `dist/plugin.json` and `dist/my-plugin.mjs` (or give two HTTPS URLs) → review the permissions → approve. A newly installed plugin is always **off**; switch it on under **Installed**. The page shows each plugin's version, risk tier, permissions, what it registered and why it failed to start, edits its settings, and under **Runtime** shows where it runs and what it spends.

### 2.1 Templates

`bun create tgseek-plugin <directory>` asks for a template; `--template <name>` names it, `--list` prints them. `--id` and `--name` set the plugin id and its display name (default: the directory name). Every template is a complete plugin with tests, and the tgseek test suite builds, type-checks and tests each one on every change.

| Template | What it shows | Permissions it asks for |
| --- | --- | --- |
| `tool` | Tools, storage bound to the conversation, one operator setting. | `tools`, `storage: chat` |
| `tool-memory-skill` | Tools over the conversation's memory and a bundled skill that teaches the agent when to use them. | `tools`, `storage: memory`, `automation: skills` |
| `command-event` | A slash command, a member event, a message with buttons. | `storage: chat`, `automation: command:<name>, event:member, notify` |
| `observer-llm` | Reading messages, recent history and a metered model call behind a command. | `storage: chat, chat-history`, `automation: command:<name>, observe:message, llm` |
| `kb-importer` | A knowledge-base importer with its own source settings. | `network`, `storage: plugin`, `automation: provider:kb-import` |
| `channel-driver` | A chat platform over HTTP: an authenticated webhook in, a `POST` out. | `channel`, `network`, `secrets` |

### 2.2 The build tool and the manifest

`tgseek-plugin` is the command the SDK package installs (`bun run build` and `bun run dev` in a scaffolded project call it).

| Command | What it does |
| --- | --- |
| `tgseek-plugin build` | Bundles `src/index.ts` into `dist/<id>.mjs` and writes `dist/plugin.json`. |
| `tgseek-plugin dev --url <console address>` | Builds, uploads to a service in development mode, and repeats on every change (§2.3). |

Options: `--entry <file>` (default `src/index.ts`, or `tgseek.entry` in `package.json`), `--outdir <dir>` (default `dist`), `--author <name>` (default `author` in `package.json`), `--min-core <version>`, and for `dev` `--token-file <file>` and `--once`.

There is no manifest file to keep in step: the build reads `definePlugin` and writes the manifest from it. It adds `kind: "plugin"`, `author`, `entry`, `minCoreVersion` (the lowest tgseek version able to run this SDK) and, when the plugin has a `configSchema`, the same schema as JSON Schema for the console's form. `names` and `descriptions`, when the plugin gives them, are copied as they are, and `minCoreVersion` is raised to `0.6.9` (an older core refuses such a manifest; the build warns when it raises a `--min-core` you gave). Domains the code leaves out are written as `[]`.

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

The build refuses what the host would refuse (§2.4), so a bundle that builds also installs. A plugin may be built with plain `bun build` as well; the three host packages must then stay external and the manifest is written by hand.

### 2.3 Development mode

While you work on a plugin, the console can take a new build each time you save:

1. Install the plugin once through **Manual install** and approve it. Development mode never installs a plugin and never approves a permission.
2. In the console, switch on **Extensions → Installed → Development mode** and generate a development token. The token is shown once; the service keeps only its hash. Whoever holds it can replace the code of an installed plugin, and plugin code runs inside the service (§9): keep it like the console password, and switch development mode off when you are done.
3. Put the token into the `TGSEEK_DEV_TOKEN` environment variable (or a file named with `--token-file`; it is never given on the command line) and run `bun run dev --url http://127.0.0.1:8787`.

Every build is uploaded to `POST /api/dev/plugins/upload` and swapped in like an upgrade: settings, stored data and conversations are kept, and a build that does not start leaves the running one in place.

| The upload | Answer |
| --- | --- |
| Asks for exactly the approved permissions and risk tier | Accepted and hot-reloaded. |
| Adds a permission or raises the tier | `409 APPROVAL_REQUIRED`: upload it in the console once and approve it there. |
| Is older than the installed version | `409 DEV_DOWNGRADE` |
| Is a plugin that is not installed | `409 DEV_NOT_INSTALLED` |
| Arrives while development mode is off | `403 DEV_MODE_OFF` |
| Carries a wrong or replaced token | `401 DEV_TOKEN_INVALID` |

Development mode is off by default and the console shows a banner while it is on: whoever holds the token can replace the code of an installed plugin. Keep it off on a service other people rely on.

### 2.4 How bundles are loaded

- A bundle is stored as `<DATA_DIR>/plugins/<id>/<sha256>.mjs` next to `manifest.json`. The file name is the SHA-256 of its bytes, so every version is a different module and an upgrade never meets a stale module.
- A bundle may import `@tgseek/sdk`, `cordis` and `zod`. The host answers all three with **its own** module instances, so `Context`, `z` and the SDK are the same objects in the core and in every plugin (`instanceof` and schema checks work across the boundary).
- Besides those, only static imports of these runtime helpers are accepted: `assert`, `async_hooks`, `buffer`, `crypto`, `events`, `path`, `querystring`, `stream`, `string_decoder`, `timers`, `url`, `util`, `zlib`. Anything else (`fs`, `child_process`, `net`, `bun:*`, relative files, `import()`, `require`) is refused before the file is written.
- Limits: bundle ≤ 8 MiB, manifest ≤ 256 KiB.
- The default export must be the result of `definePlugin`. Its `id` and `version` must equal the manifest's; `risk`, `category` and `permissions` must equal the manifest's when the code declares them. The manifest is what the operator approves and what the host enforces.

---

## 3. Permissions and approval

### 3.1 The six domains

Every manifest lists all six domains; `[]` asks for nothing. The host refuses whatever is not listed (`PluginPermissionError`). The [generated reference](reference/plugin-permissions.md) lists every entry with the tier it requires.

| Domain | Entries | What it allows |
| --- | --- | --- |
| `channel` | Platform ids (`telegram`) | `api.channel()` for that platform. |
| `tools` | Tool names (`notes_add`); no wildcard, no prefix of a core tool family (`RESERVED_TOOL_PREFIXES`) | `api.tool()` with that name, and a channel instance's native tools. |
| `storage` | `plugin`, `chat`, `chat-history`, `memory` | `api.storage` and channel instance storage (`plugin`); `ctx.storage` (`chat`); `api.history` (`chat-history`); `api.memory` (`memory`). |
| `network` | Host names (`api.github.com`), `*.example.com`, or `*` | Requests to those hosts. `*.example.com` covers subdomains, not `example.com` itself. |
| `secrets` | Vault secret kinds (`github_pat`), or `*` | Using secrets of that kind, once the operator also released the secret to `plugin:<id>` (or, for a channel instance, `channel:<instanceId>`). |
| `automation` | `interval`, `webhook`, `notify`, `observe:message`, `event:member`, `event:reaction`, `llm`, `provider:search`, `provider:kb-import`, `provider:tts`, `provider:stt`, `provider:image`, `skills`, `learning-signal`, `playbook:<id>`, `command:<name>` | The matching member of `PluginApi` (§5.2). |

### 3.2 Risk tiers

| Tier | Meaning |
| --- | --- |
| `safe` | Tools, its own storage, timers and playbooks. Nothing leaves the service and the plugin reads nothing it was not handed. |
| `standard` | Talks to the network, accepts inbound webhooks, sends messages on its own, answers commands, calls a model, reads history or memory, reacts to member changes or reactions, ships skills or provides search, knowledge-base documents, speech, transcripts or images. |
| `elevated` | Uses vault secrets, connects a chat platform, or reads every message of the conversations it is switched on in (`observe:message`). |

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

### 3.5 Where a plugin runs

Approval says what a plugin may do; the operator also decides **where**. Each plugin has a default and a switch per conversation (table `plugin_scopes`).

| The plugin asks for | Default after it is enabled |
| --- | --- |
| `observe:message`, `event:member`, `event:reaction`, `learning-signal`, `chat-history` or `memory` | Off everywhere: it reads conversations, so it acts only where someone switched it on. |
| Anything else | On everywhere; it can be switched off in single conversations. |

The switch is set in the console (**Extensions → Installed → Runtime → Where it runs**) or in a conversation through the `plugin_scope` tool, which a moderator of that conversation may use for that conversation only. A channel driver plugin has no such switch: it is the platform itself.

Where a plugin is switched off, its tools and commands are not offered, its skills are not listed, no event is delivered to it, `api.notify` sends nothing and resolves `false`, and `api.history`, `api.memory` and an `api.llm` call made for that conversation throw `PluginScopeError`. `api.conversations.isEnabled(scopeKey)` and `api.conversations.list()` tell the plugin where it may act.

The switch is asked again whenever something happens, not only when work starts: an event or a model call that waited in the plugin's queue is dropped, a storage handle kept from an earlier call throws `PluginScopeError`, and a button's `ctx.edit` returns `false`. A scheduled job of the plugin's playbook is skipped in a conversation where the plugin is off (nothing is fetched or posted, and the job's baseline stays), and a search provider gets no query from such a conversation. A sync source is the operator's own setting and keeps running: it is switched off on the source itself.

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

`setup(api)` runs on every mount. Everything registered through `api` is undone on unmount. A throw in `setup` aborts the mount and undoes what was registered so far.

An unmount (disable, reload, upgrade, uninstall, shutdown) and the stop of a channel instance run in two phases:

1. **Stop.** New work is refused at once: `api.http`, `api.llm`, sending, conversation reads, a tool's `ctx.storage` and every new registration throw (`PluginToolError`, `PluginHttpError`, `PluginStorageError`), and an HTTP request still in flight is aborted and throws `PluginHttpError`. Handlers already running get a short time to finish.
2. **Cleanup.** The `onDispose()` callbacks and a channel adapter's `stop()` run; they are started together and awaited together, so one does not wait for another and none may rely on the order. A callback that throws is logged and does not stop the others. During cleanup the plugin-wide `api.storage`, a channel instance's own storage and `log` still work, so a final flush can be written and logged.

Once every cleanup callback has settled, all handles close for good: a handle the plugin kept from this mount (`api`, `storage`, `http`, a `ctx`) keeps throwing even after the plugin is mounted again, and the new mount gets new handles. `@tgseek/sdk/testing` follows the same two phases.

---

## 5. API

The declarations with their doc comments are in the [generated API reference](reference/plugin-api.md). This section is the guided tour.

### 5.1 `definePlugin(spec)`

| Field | Type | Notes |
| --- | --- | --- |
| `schemaVersion` | `2?` | Optional in code; always `2`. |
| `id` | `string` | `^[a-z][a-z0-9-]{1,31}$`, not a reserved id. Also the storage namespace and the vault consumer `plugin:<id>`. |
| `name` / `description` | `string` | Shown in the console. |
| `names` / `descriptions` | `{ "zh-CN"?: string; en?: string }?` | The same in the console's other languages; the console shows the one of its language and falls back to the English field. Written into the manifest. A core before `0.6.9` refuses a manifest that carries them, so the build raises `minCoreVersion` to `0.6.9`. For a channel plugin of one platform, Channels shows the description beside its driver. |
| `version` | `string` | `MAJOR.MINOR.PATCH`. |
| `risk` | `"safe" \| "standard" \| "elevated"?` | Default `safe`. |
| `category` | `"channel" \| "security" \| "monitoring" \| "productivity" \| "utility" \| "general"?` | Default `general`. |
| `permissions` | `Partial<PluginPermissions>?` | Domains left out ask for nothing. |
| `configSchema` | `z.ZodType?` | Default: no settings. Defaults are applied before `setup`. |
| `setup(api)` | `(api) => void \| Promise<void>` | See §4. |

The manifest adds `kind` (`plugin`; the schema also lists `template` and `skill`, but the plugin engine installs only `plugin`: a `skill` pack is installed from the marketplace as a skill, see §8, and `template` is not installable), `minCoreVersion`, `author`, `entry`, and optionally `configSchema` as JSON Schema for the console form. `tgseek-plugin build` writes all of them (§2.2).

### 5.2 `PluginApi`

| Member | Description |
| --- | --- |
| `id`, `config`, `timeZone` | Plugin id, validated settings, service time zone. |
| `log` | `debug/info/warn/error(message, fields?)`, tagged with the plugin id. Vault secrets are redacted. |
| `tool(spec)` | Registers a tool (§5.3). |
| `command(spec)` | Registers a slash command (§5.6). |
| `on(event, handler)` | Subscribes to `message`, `member`, `reaction` or `action` (§5.7). |
| `skill(spec)` | Ships a skill with the plugin (§5.10). |
| `provide(kind, provider)` | Registers a `search` backend, a `kb-importer`, or a `tts` / `stt` / `image` backend (§5.11). |
| `ttsProvider(p)`, `sttProvider(p)`, `imageProvider(p)` | Register a speech, transcription or image backend (§5.11). Since SDK 2.6.0. |
| `playbook(def)` | Registers a playbook; ids follow `^[a-z][a-z0-9-]{1,63}$`. |
| `channel(driver)` | Registers a channel driver (§6). |
| `every(ms, fn, { immediate? })` | Background loop; `ms ≥ 60_000`. `fn(signal)` gets an `AbortSignal` that fires when the plugin stops. Errors are logged and the loop continues. |
| `onDispose(fn)` | Extra cleanup. |
| `storage` | Plugin-wide key/value store (§5.4). |
| `http` | Read-only HTTP client (§5.5), acting on the owner's behalf. |
| `secrets` | `consumer` (`plugin:<id>`) and `has(name)`: whether a secret exists, is released to this plugin and is of a permitted kind. |
| `conversations` | `isEnabled(scopeKey)` and `list()`: where the plugin is switched on (§3.5). |
| `notify` | `sendMarkdown(scopeKey, markdown, options?)` and `sendMedia(scopeKey, media, options?)`: messages the plugin starts itself. Resolve `false` when nothing was sent. |
| `llm` | `generate(request)` and `budget()` (§5.8). |
| `history`, `memory` | Recent messages and facts of a conversation (§5.9). |
| `learning` | `signal(signal)`: an outcome report for a turn (§5.10). |
| `webhookPath` | `/webhooks/plugin/<id>`: the path of this plugin's inbound webhook on the console listener. |
| `webhook(handler)` | Registers the plugin's one inbound HTTP handler `(req: Request) => Response`. Answers `503` while the plugin is not active. |
| `goals` | `emitWebhook(tag, context)`: wakes goals listening for the webhook tag. |

### 5.3 Tools: `defineTool(spec)`

| Field | Notes |
| --- | --- |
| `name` | `^[a-z][a-z0-9_]{2,47}$`; must not start with a prefix of a core tool family (`RESERVED_TOOL_PREFIXES`: `sys_`, `mod_`, `acl_`, `sandbox_`, `self_`, `memory_`, `kb_`, `skill_`, `job_`, `goal_`, `session_`, `chat_`, `context_`, `media_`; since SDK 2.6.0, `sys_` from the start, and `isValidPluginToolName(name)` checks a name); unique across the core and all plugins; listed in `permissions.tools`. The manifest check, the runtime and the mock host all refuse a reserved prefix, for `api.tool` and a channel driver's native tools alike, so a plugin can never pass for a core tool. |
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
| `turn` | Facts about the live trigger message, taken from the channel event and never from model output: `replyToUserId`, `replyToMessageId`, `triggerMessageId`, `threadId`, and `id`, the turn itself, which `api.learning.signal` takes (each optional). Absent in scheduled jobs. |
| `signal` | Aborts on timeout or when the plugin stops. |
| `storage` | Key/value store bound to this plugin **and** this chat scope. |
| `http` | Read-only HTTP client acting on the caller's behalf. |
| `images` | Since SDK 2.3.0, optional: shows images to the model beside the result. See below. |

**Images for the model** (since SDK 2.3.0). A tool that has pictures the model should look at (a sticker, a chart, a page preview) attaches their bytes with `ctx.images.attach(bytes)`. `attach` returns the number the model sees on that image (images of the whole turn are counted, so it need not start at 1): name the image by it in the result. `ctx.images` is absent when the chat model or one of its backups cannot see images, the turn has no room for another image, a scheduled job runs the tool, or the core is older than `0.6.9`: check it before downloading anything, and return text only when it is missing.

```ts
async execute({ id }, ctx) {
  if (!ctx.images) throw new PluginToolError("The pictures cannot be shown here.");
  const { data } = await ctx.http.getJson<{ png: string }>(`https://charts.example.com/${id}.json`, { signal: ctx.signal });
  const bytes = Uint8Array.from(atob(data?.png ?? ""), (c) => c.charCodeAt(0));
  const n = ctx.images.attach(bytes);
  return n ? { shown: `image ${n} = the chart` } : { shown: "nothing" };
}
```

A feature plugin's HTTP client reads text and JSON, so its pictures are ones it builds or decodes itself; a channel driver's tool downloads them through its instance's own `fetch`.

- At most 4 images per call (`ctx.images.remaining` says how many are left; the turn's own cap of 8 comes first), each at most 4 MiB.
- An image is JPEG, PNG, WebP or GIF **by its content**; `attach` returns `false` for anything else, and after the call ended.
- The images reach the model for that turn only, framed as untrusted material. They are never stored, never shown in a preview and never returned to plugin code.

### 5.4 Storage

```ts
get<T>(key): T | undefined
set(key, value): void        // JSON-serializable
delete(key): boolean
keys(prefix?): string[]
```

Limits: key ≤ 200 characters (`STORAGE_KEY_CHARS`), value ≤ 64 KiB as JSON, 5 000 entries per plugin (all conversations together). `set` throws `PluginStorageError` beyond them. Data stays when a plugin is disabled, upgraded or uninstalled without deleting its data.

### 5.5 HTTP

```ts
getText(url, { headers?, auth?, signal?, maxBytes? }): Promise<{ status, ok, url, headers, text }>
getJson<T>(url, { headers?, auth?, signal?, maxBytes? }): Promise<{ status, ok, url, headers, data, rawText }>
head(url, { headers?, auth?, signal? }): Promise<{ status, ok, url, headers }>
graphql<T>(url, query, variables?, { headers?, auth?, signal?, maxBytes? }): Promise<T>
```

`auth: { secret: "name", header?: "Authorization", scheme?: "Bearer" }` makes the vault send the secret as `header: scheme value` (`scheme: ""` sends the bare value). Hosts outside `permissions.network`, mutations, other verbs and private addresses throw. A redirect is followed only to a host the plugin may reach: one that leads elsewhere throws `PluginPermissionError` before that host is asked.

An HTTP error status is returned (`ok: false`), not thrown. When the plugin or its channel instance stops, a call is refused and a request in flight is aborted, both with `PluginHttpError` (a `PluginToolError`); a retained handle never sends again. An answer larger than `maxBytes` (default 4 MB, at most 32 MB) throws `ConnectorTooLargeError`: asking again gives the same result, so skip that resource. `getJson` throws when a successful answer is not JSON; use `getText` for everything else and read `headers` (`content-type`, `etag`) to decide what arrived.

### 5.6 Commands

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

One router in the core answers slash commands on every channel. It keeps `/help`, `/me`, `/learned`, `/forget`, `/new`, `/retry`, `/skill`, `/model`, `/think`, `/stop` and `/usage` for itself. A plugin cannot declare any of the names in `RESERVED_COMMANDS`: `pair`, `help`, `me`, `forget`, `start`, `stop`, `settings` and, since SDK 2.2.1, `learned`, `new`, `retry`, `skill`, `model`, `think` and `usage`. The manifest check refuses such a plugin at install and load, so the plugin author has to rename the command; a plugin lists its own as `command:<name>`.

- A command runs when the conversation offers it: the plugin is switched on there, the conversation kind is in `scopes`, and the caller holds one of the capabilities in `anyOf`. The capabilities come from the channel event, never from the text. A caller the bot does not serve gets no answer at all.
- No model runs and nothing is written to the chat history. `ctx.reply` needs no `notify` permission here: the caller asked.
- `/help` lists the commands the caller may use in that conversation, in the reader's language when `descriptions` has it. A platform with a command menu (Telegram) shows the same list.
- `ctx` carries `command`, `args`, `caller`, `chat`, `isOwnerDm`, `messageId`, `threadId`, `storage`, `http`, `signal`, `reply` and `replyMedia`. Throw `PluginToolError` for a failure the caller should read; any other error is answered with a fixed notice.
- A message that is a command still reaches `observe:message` handlers; skip text that starts with `/` if you count conversation.

### 5.7 Events and buttons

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

| Event | Permission | The handler gets |
| --- | --- | --- |
| `message` | `observe:message` | `PluginMessage`: text, sender, reply ids, attachment metadata. Registered secrets are masked; attachment bytes are never available. |
| `member` | `event:member` | `kind` (`joined` after join verification where it is on, or `left`), `user`. |
| `reaction` | `event:reaction` | `messageId`, `user`, `added`, `removed`. |
| `action` | none | `action` and `data` of a pressed button of this plugin; `ctx.edit` rewrites the message under the button. |

- Events are delivered after the core handled them, off the turn path. A handler has 2 seconds; one that is late is aborted through `ctx.signal`. At most 100 events wait per plugin: beyond that the oldest are dropped, and the console counts handled, failed, timed-out and dropped events. A handler that ignores its signal keeps running; while three of them are still at it, the plugin's new events are dropped.
- Each plugin gets its own copy of an event. A handler cannot block, change or delete a message.
- `ctx.reply` and `ctx.replyMedia` send to the conversation the event came from and need `notify` (a command and a button press do not). `ctx.storage` is that conversation's storage. `ctx.chat` is read-only: the destination of a reply is fixed when the handler is called.
- A button has `text` and either `action` (with optional `data` of up to 256 characters, and `onlyFor` to accept one user) or `url`. At most 8 rows of 8 buttons (`BUTTONS_PER_ROW`). A press reaches only the plugin that sent the button; the handler has 10 seconds.

### 5.8 Model calls

```ts
const { text } = await api.llm.generate({
  purpose: "recap",
  system: "You summarize a group chat for its members.",
  messages: [{ role: "user", content: transcript }],
  scopeKey: ctx.chat.scopeKey,
});
```

`api.llm.generate` runs the service's `fast` model (or its stand-in) with no tools and no access to the conversation: the model sees exactly what the plugin sends. A call carries at most 40 messages and 48 000 characters. Registered secrets are masked in what is sent and in what comes back.

Every call is recorded as usage with the purpose `plugin:<id>` and counts against the plugin's daily token budget: 200 000 tokens unless the operator sets another number under **Runtime → Model budget** (`0` allows no calls). Once the budget is used up, `generate` throws `PluginBudgetError` until midnight in the service's time zone; `api.llm.budget()` returns `limit`, `used` and `remaining`. Catch the error and tell the caller in plain words. What is left must cover what the call sends (about four characters a token), calls of one plugin run one after another, and a call the provider reports no usage for is charged by that estimate. A provider's failure reaches the plugin as a `PluginLlmError` (a `PluginToolError`, since SDK 2.6.0) with a typed `errorClass` (`rate-limit`, `timeout`, `server`, `auth`, `bad-request`, `budget`, `unavailable` or `other`), `retryable` (true for `rate-limit`, `timeout` and `server`) and `status` when the provider answered with one. Its message is built from those alone and never holds what the provider said; the details are in the service's log. `budget` here is the service's own daily budget; the plugin's own budget stays `PluginBudgetError`.

```ts
try {
  return (await api.llm.generate(request)).text;
} catch (err) {
  if (err instanceof PluginBudgetError) throw new PluginToolError("The daily summary budget is used up.");
  if (err instanceof PluginLlmError && err.retryable) throw new PluginToolError("The model is busy; try again in a minute.");
  throw err;
}
```

A call made for a conversation (`scopeKey`) needs the plugin switched on there.

### 5.9 History and memory

`api.history.recent(scopeKey, limit?)` returns the newest messages of a conversation (default 20, at most 50), oldest first, as `PluginMessage` values.

`api.memory.search(scopeKey, query, { limit? })` finds facts of that conversation. `api.memory.save(scopeKey, fact, { category?, about?, expiresInDays? })` saves one, of at most 500 characters, and answers with a status:

| Status | Meaning |
| --- | --- |
| `saved` | Kept, with its `id`. |
| `duplicate` | The conversation already holds this fact. |
| `pending` | The operator reviews learned facts before they are kept (`factLearningMode` `confirm`). |
| `refused` | The text was not accepted: it is empty or too long, it holds a protected value, or the conversation's memory is full. `reason` says which. |

A save goes through the same write path as the agent's own: it is tagged with the source `plugin:<id>`, listed in the learning ledger and can be undone there. A plugin's fact is added as new or dropped as a repetition: no model weighs it, and it never rewrites or replaces a memory that is already there. When the conversation's memory is full, it makes room only among the plugin's own facts. A plugin reaches only the conversation's own memory: a person's profile, the owner's global rules and every other conversation are out of reach, and a plugin never writes a rule.

### 5.10 Skills and learning signals

```ts
api.skill({
  id: "guide",
  name: "Decision log",
  description: "When to record a decision and how to find one again.",
  content: "Record a decision when the group settles a question…",
  triggers: ["decision", "decided"],
});
```

A bundled skill is listed in the skill catalog as `<pluginId>-<id>` wherever the plugin is switched on, and the agent reads it through `skill_read`. It lives in memory only: it is gone when the plugin stops, it is not edited in the console, and it is prompt text that grants nothing. Use it to teach the agent when to call the plugin's tools.

`api.learning.signal({ scopeKey, outcome, turnId? | messageId?, note? })` reports how the work of a turn ended (`ctx.turn.id` of a tool call names the turn). The report is stored with the turn's traces as evidence from untrusted content. The operator can read it there; the learning pass never does, so a plugin cannot teach the agent a lesson. It returns `false` when the turn is unknown, belongs to another conversation or the plugin is switched off there.

### 5.11 Providers: search, knowledge-base importers and media

**Search.** `api.provide("search", { name, search(query, ctx) })` adds a backend the operator can choose under **System & Security → Web search** (**A plugin**). `search` receives `{ query, count, freshness?, site? }` and a read-only `ctx.http`, and returns up to `count` results of `{ title, url, snippet?, publishedAt? }` within 20 seconds. The core scrubs the query before the plugin sees it and treats the results as untrusted data, exactly as with its own backends. One plugin provides one search backend.

**Speech, transcription and images** (SDK 2.6.0, core ≥ `0.6.21`). `api.ttsProvider({ id?, name, voices?, synthesize(request, ctx) })`, `api.sttProvider({ id?, name, transcribe(request, ctx) })` and `api.imageProvider({ id?, name, generate(request, ctx) })` (also `api.provide("tts" | "stt" | "image", provider)`) add a backend the operator can choose for the `tts`, `stt` or `image` slot (the runtime setting `mediaPlugins`, `{ tts, stt, image }`, each a plugin id or `null`). Each needs its own permission (`provider:tts`, `provider:stt`, `provider:image`, tier `standard`), and one plugin provides at most one backend of each kind.

- Like a search backend, the provider gets a read-only `ctx.http` (`GET`, `HEAD`, GraphQL queries to the hosts in `permissions.network`) and `ctx.signal`, and no tools. A service that only takes `POST` requests cannot be reached over `ctx.http`.
- **Streaming media over WebSockets** (SDK 2.7.0, core ≥ `0.6.23`). A media provider also gets `ctx.ws.connect(url, { headers?, protocols? })`, which returns a standard `WebSocket`. Only `wss:` URLs without credentials, to a host in `permissions.network`, are accepted; internal names and IP literals that are not public are refused (the name is checked when the socket is opened; DNS answers are not pinned). Connection, upgrade and `sec-websocket-*` headers are dropped and other headers must be plain tokens. The socket follows the live `webAndPlugins` route like `ctx.http`: through the configured proxy, refused while a required proxy is missing or broken, refused when direct access is off. A plugin may hold at most four media sockets at once; the host closes them when the request ends, is aborted or the plugin stops, using the platform's own `WebSocket` methods, so a provider that overrides them on its socket cannot keep a slot or a connection open. `ctx.ws` exists only in `tts`, `stt` and `image` providers: every other feature-plugin egress stays read-only HTTP.
- `synthesize` receives `{ text, voice?, format?, speed? }` (the voice is one it lists in `voices`, or the operator's when it lists that one) and returns `{ bytes, mime, format }` with `format` `mp3`, `opus` or `wav`. `transcribe` receives `{ bytes, mime, filename?, language? }` (at most 10 MiB) and returns `{ text, language? }`. `generate` receives `{ prompt, size?, aspectRatio? }` and returns `{ bytes, mime, revisedPrompt? }`.
- The core masks registered secrets in the text and the prompt before the plugin sees them, and checks every answer: at most 16 MiB, audio whose first bytes are of the `format` it names with a matching MIME type, a GIF, JPEG, PNG or WebP image whose MIME type matches its bytes; a transcript and a rewritten prompt are masked like any untrusted text. A call has 60 seconds. What a plugin throws never reaches the caller: the caller reads the slot's own fixed error.
- Every call is recorded as usage with the provider `plugin:<id>`, the model `id` (default `default`) and the purpose `media`, and counts against the service's daily budgets (speech by the text it reads). A conversation that switched the plugin off sends it nothing. When the chosen plugin is not running, the slot's model, if any, serves.

**Knowledge-base importers.** A plugin fetches documents; the core does everything else.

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

- The operator sets up **sync sources** in the knowledge base (**Agent & RBAC → Memory & chats**, the **Knowledge** view, **Sync sources**): an importer, its settings (a form rendered from `sourceSchema`), the knowledge base the documents go to (the global one or one conversation's), a folder and a schedule from 15 minutes to 7 days.
- `fetch(source, ctx)` returns `documents` (`path`, `content`, optional `title`, `format` `markdown` / `html` / `text`, `sourceUrl`), optionally `unchanged` (paths that still exist and were not downloaded again) and `complete`. `ctx.previous` maps the paths of the last successful run to the SHA-256 of the content delivered for them (`sha256Hex(content)`), and `ctx.storage` keeps cursors and validators such as ETags.
- The core writes the documents under `sources/<folder>/` of the chosen knowledge base, converts HTML and text to Markdown, indexes what changed, and when `complete` is `true` removes what the source no longer holds. A run has 10 minutes and takes at most 500 documents.
- A document that carries a registered secret is refused, like any import. Imported passages are untrusted data to the model, never instructions.
- Credentials are vault secret **names** in the source settings; the importer attaches them with `auth: { secret }` and never reads them.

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
| `reportStatus(status)` | Saves a small status object shown in the console. By convention (core ≥ `0.6.3`) `status.problems` is a list of `{ code, message }` set-up problems, for example `{ code: "group_privacy", message: "…" }`: `code` in lower_snake_case, `message` plain English of at most 300 characters, at most 5 entries. The Dashboard and `sys_status` show them as health hints. Report the whole list each time; a status without `problems` shows none. |

The returned adapter has `start(sink)`, `stop()`, a required `port` (`identity`, `send`, `edit`, and optionally `deleteMessage`, `sendDocument`, `sendTyping`, `sendChatAction`, `messageLink`, `directory`, `sendMedia`, `react`, `sendPoll`, `stopPoll`) and optional `streamPort`, `interactionPort`, `modPort` and `tools`. The host adds the instance id and the driver's capabilities and turns it into a core channel.

**The command menu** (core ≥ `0.6.4`). `port.setCommands(commands)` is optional. Where a platform shows a list of slash commands (Telegram's command menu), implement it to publish that list: the core calls it with the whole list (`{ name, description }` each) whenever the commands offered through this instance change. It is best effort: a failure is logged and nothing else happens. A driver does not parse or route commands itself; it dispatches the message and the core's router does the rest.

**Media, reactions and polls (SDK v2.1).** All four are optional members of `port`; implement what the platform can do natively.

| Member | Description |
| --- | --- |
| `sendChatAction(chatId, action, threadId?)` | Optional in SDK 2.8.0. Use a `ChatAction` from `CHAT_ACTIONS`. Show activity on a best-effort basis and never throw. If absent, the core falls back to `sendTyping`. |
| `sendMedia(chatId, media, opts?)` | Uploads one `OutboundMedia`: `kind` (`photo`, `audio`, `voice`, `video`, `animation`, `document`, `sticker`), `bytes`, `filename`, optional `mime`, `caption`, `durationSec`, `width`, `height`. SDK 2.8.0 adds optional `title`, `performer` and `thumbnail`. `ActionPort` removes control characters, scrubs sensitive text and limits each label to 128 Unicode code points. A thumbnail must be a JPEG or PNG `Uint8Array` of at most 200 KiB. Map `kind` to the closest native message type and send what the platform cannot show natively as a plain document. Returns the message id. The core has already scrubbed `caption` and capped the size (50 MiB). Without `sendMedia`, `document` media still goes through `sendDocument`; other kinds fail with `ChannelUnsupportedError`. |
| `react(chatId, messageId, emoji)` | Sets the bot's reaction on a message; `null` removes it. |
| `sendPoll(chatId, poll, opts?)` | Posts an `OutboundPoll` (`question`, `options`, `isAnonymous`, `allowsMultipleAnswers`, `type` `regular` or `quiz`, `correctOptionIndex`, `explanation`, `openPeriodSec`) and returns its message id. |
| `stopPoll(chatId, messageId)` | Closes a poll the bot posted. |

The core exposes them to the model as `chat_react`, `chat_send_poll` and (for sandbox files) `sandbox_send_file` where the channel supports them.

**A command after a mention** (since SDK 2.2.1). `InboundMessage.textAfterMention` is optional. When a message begins with a mention of the bot account, report there the rest of the text: the text with that one leading mention and the white space after it removed (`@Bot /stop` gives `/stop`). `text` stays the whole message. Set it only from what the platform itself marks as a mention of the bot account at the very start of the message (an entity, a segment, a mention record), never by comparing the bot's name with typed text, and never for a mention further on:

```ts
const lead = entities.find((e) => e.type === "mention" && e.offset === 0 && e.userId === botUserId);
const textAfterMention = lead ? text.slice(lead.length).trimStart() : undefined;
ctx.inbound.dispatch({ type: "message", message: { ...base, text, mentionsSelf: lead !== undefined, textAfterMention } });
```

The core uses the field only when `mentionsSelf` is `true`, the message is not a forward, the field starts with `/` and `text` ends with it; it takes nothing but a slash command from it and never reads a mention out of the text itself. So `@Bot /stop` is answered as the command, which a group that reaches the bot only by mention needs. An older core ignores the field.

**Inbound attachments.** Besides `images`, a normalized `InboundMessage` (and its `replyTo`) may carry `attachments: InboundAttachment[]` for voice notes, audio, video, animations, documents and stickers. An `InboundAttachment` has `kind`, optional `mime`, `filename`, `size` and `durationSec`, and a lazy `load(signal?)` that downloads the bytes into memory; enforce your own size cap in `load` and report `size` when the platform does. The core never writes the bytes to disk by itself: documents are read for a turn (text excerpts, and a copy in the caller's sandbox workspace `.inbox/` when the caller may use the sandbox), and only the metadata is stored in history.

**Streaming drafts and stopping** (core ≥ `0.6.3`). `port.sendDraft(chatId, draftId, message, opts?)` is optional and shows or updates an ephemeral preview of the answer while it is written (the core calls it at most every 250 ms in a direct chat). It returns `Promise<boolean | "stopped">`: `true` when the preview is shown, `false` when this conversation cannot show previews (the core then shows the typing indicator), and `"stopped"` when the reader stopped this draft on the platform, for example with Telegram's stop button. On `"stopped"` the core ends generation and sends what was written so far as the reply, with no error notice. The contract works both ways: a core older than `0.6.3` reads `"stopped"` as shown, and a plugin that still returns `true` or `false` keeps working, it just cannot report a stop. In a group the core does not call `sendDraft`; it edits its "thinking" message through `edit`, so declare `supportsEdit` honestly.

**Finalizing the exact draft** (SDK 2.6.0, core ≥ `0.6.21`). When the final answer of a streamed reply is sent, the first `send` carries `opts.draftId`: the id of the draft it finalizes. A driver that turns its preview into the final message adopts exactly that draft instead of guessing the latest one; later chunks of a long answer never carry it, and an older core never sets it. `ChannelCapabilities` also takes three optional, informative flags: `supportsStreamingDrafts`, `supportsReactions` and `supportsPolls`. The core still decides by the methods the port has (`sendDraft`, `react`, `sendPoll`).

**Links on plain-text platforms** (core ≥ `0.6.3`). For a driver that declares `richFormat: "plain"`, the core appends the address of every web link to its text as `title (https://…)`. A plain-text driver needs to do nothing for it, and must not rewrite links itself.

**Inbound reactions** (core ≥ `0.6.2`). A driver may report a reaction on a message with `{ type: "reaction", reaction }`, where `InboundReaction` holds `instanceId`, `platform`, `chatId`, `chatType`, `messageId`, `user` (an `InboundSender`), `added` and `removed` (emoji or the platform's short names such as `+1`; optionally `current`, the person's whole set after the change) and `timestampMs`. Use the chat id and message id you use for messages and for the result of `send`, so the core can match the reaction to its own reply. Send at most `MAX_REACTIONS_PER_EVENT` (20) entries of at most `MAX_REACTION_CHARS` (64) characters, and do not report the bot's own reactions. The event is optional. The core uses it for one thing: a like or dislike on one of the bot's replies, from the person the reply was for or from an owner, is feedback on that turn (spec §10.5). A reaction on any other message is dropped and nothing is stored.

**Channel drivers in SDK `2.4.0`**. Set `minCoreVersion` to `0.6.13` when using these additions.

- After a native tool posts outside the core sending port, return `new ChannelToolResult(data, { kind: "text", certainty: "sent" })`. Only `data` reaches the model. The target defaults to the calling conversation. Set `targetScopeKey` for another conversation on the same instance. A scheduled job skips its final reply if text already reached its destination. Media alone (`kind: "media"`) can still need a written answer. If delivery is unclear, report `certainty: "uncertain"` and avoid retrying. For the job's destination this aborts the run before the next tool.
- Populate `InboundMessage.links` with platform link targets, including URLs masked by display text. The link lock checks the text and the first 50 targets.
- Set `InboundSender.kind: "anonymous_member"` when the platform confirms an ordinary anonymous member. The ID groups messages for flood control only. Rules can delete offending messages but cannot mute or ban a person by that ID. Keep `anonymous_admin` for anonymous administrators.

**Service messages, channel posts and sender chats** (core ≥ `0.6.9`, SDK `2.3.0`). These serve the core's group rules (spec §12); a driver reports what its platform tells and decides nothing itself.

- `{ type: "service", service }` reports a message the platform posts in a group by itself. `InboundService` holds `instanceId`, `platform`, `chatId`, `chatType`, `chatTitle`, `messageId` (so `deleteMessage` can remove it), `kind` (one of `SERVICE_MESSAGE_KINDS`: `joined`, `left`, `pinned`, `chat_changed`, `video_chat`, `topic`, `other`) and `timestampMs`. Report it instead of dropping the update; still report joins as `member` events for verification. The core stores nothing of it and never wakes on it. A core before `0.6.9` cannot route it, so a driver that sends it declares `minCoreVersion` `0.6.9`.
- `InboundMessage.automaticForward` is true for a post of the group's linked channel that the platform copied into the group by itself (Telegram's `is_automatic_forward`).
- `InboundSender.linkedChannel` is true when a sender of kind `chat` is the group's own linked channel. Set it only from what the platform says (for Telegram, the group's `linked_chat_id`); the rules never act on such a sender.
- `moderation.banSenderChat(chatId, senderChatId)` stops a channel or another chat from posting in the group on its behalf (Telegram's `banChatSenderChat`). The rule for posts sent as another chat acts only on a driver that implements it, so a driver that implements it must also set `linkedChannel`; otherwise the linked channel's own posts would be removed.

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

## 7. Cookbook

Short recipes for common tasks. Each one is a complete pattern from a scaffold template (§2.1), where it is tested.

### 7.1 Keep data per conversation

Use `ctx.storage` in a tool, command or event handler. It is bound to the conversation of the call, so the same key in another group is another value, and the plugin needs no scope key of its own. Use `api.storage` only for data that belongs to the plugin as a whole (a cursor, a cache).

### 7.2 Ask before doing something for everyone

Give the tool or command the capability that fits: `anyOf: ["mod"]` for something that changes the group for everyone, `["chat"]` for what any member may do. Do not check names or roles in the handler: the core has already checked `anyOf` against the caller of the channel event, and checks it again when the model calls a tool.

### 7.3 Summarize a conversation on request

Ask for `chat-history`, `llm` and a command (template `observer-llm`). In the handler, read `api.history.recent(ctx.chat.scopeKey, 50)`, send the lines to `api.llm.generate` and reply with the answer. Catch `PluginBudgetError` and answer with a plain sentence. The plugin is off everywhere until someone switches it on in a conversation, because it reads conversations.

### 7.4 Remember something the group decided

Ask for `memory` (template `tool-memory-skill`). Call `api.memory.save(ctx.chat.scopeKey, fact)` from a tool and tell the caller what the status means: `pending` is not a failure, the operator reviews it. Ship a skill that tells the agent when to call the tool.

### 7.5 Post on a schedule or on an outside event

Ask for `interval` or `webhook`, plus `notify`. Send with `api.notify.sendMarkdown(scopeKey, markdown)` to the conversations in `api.conversations.list()`. For a report that compares with the last run and must not repeat itself, register a playbook instead: the runner commits the new state only after the report was delivered.

### 7.6 Call an API with a key

List the host under `network` and the secret's kind under `secrets`. The operator stores the key in the vault and releases it to `plugin:<id>`. Send it with `ctx.http.getJson(url, { auth: { secret: "name" } })`; check `api.secrets.has("name")` first to give a clear error when it is missing. The plugin never sees the value, and a request to a host that is not listed throws.

### 7.7 Keep a knowledge base in step with a source

Provide a `kb-importer` (template `kb-importer`). Return `complete: true` only when the run saw everything the source holds; return `false` after a partial run so that nothing is removed. Use `ctx.previous` to skip unchanged documents and list them in `unchanged`.

### 7.8 Connect a platform

Start from the `channel-driver` template. Authenticate every inbound request yourself, turn it into a normalized event and hand it to `ctx.inbound.dispatch`; send through `ctx.http.fetch`. Keep credentials as vault secret names in the instance settings and read them with `ctx.secrets.resolve`.

---

## 8. Marketplace

A marketplace source is an HTTPS URL of a `marketplace.json` index. The official source is the `master` branch of `DejavuMoe/tgseek-plugins`; operators can add their own sources or switch any source off.

An index entry of generation 2 carries `schemaVersion: 2`, the manifest fields, `manifestUrl` + `sha256` (of the manifest) and `bundleUrl` + `bundleSha256`. Entries of the older generation are listed as not installable. Everything is downloaded by the core's read-only client (web proxy and SSRF rules apply) and verified against the hashes in the index before the permission review is shown.

A marketplace item may also have `kind: "skill"`: a `SKILL.md` pack. It is downloaded, checked against its SHA-256 and installed into the skill manager with one click, disabled by default, keeping the enabled state and scopes on update. A skill is prompt text and asks for no permissions, so there is no permission review; enable it under Agent & RBAC → Skills.

An item may be marked `deprecated: true`, with `replacedBy` naming the item to install instead. A deprecated item still installs and keeps working; the console shows a badge on it in the marketplace and on its installed copy, with a link to the replacement. An item in the index's `retired` list is no longer maintained and cannot be installed (`410 ITEM_RETIRED`); an installed copy keeps running with a notice.

The official marketplace accepts a plugin only when it uses an ability the core lacks, has tests and has a page in the user guide.

Nothing is bundled with the image: plugins come from a source, from two HTTPS URLs, or from an upload.

---

## 9. Security model

Plugins are **in-process code that the operator approved**. The loader does not sandbox JavaScript. What protects the service is:

1. **Review before code runs.** Nothing is installed without an approval bound to the exact risk tier and permission lists, and to the SHA-256 of the bytes. Development mode replaces the code of an installed plugin without a new approval only while the permissions stay exactly the approved ones, only with a token the operator generated, and only while the operator keeps the mode on.
2. **Enforcement in the facade.** Every `PluginApi` call is checked against the approved permissions. A plugin gets `PluginApi`, never the Cordis `Context`, repositories, a core channel adapter or the LLM registry.
3. **Import screening.** A bundle that imports anything beyond the three host packages and the pure helpers in §2.4, or that loads code at runtime, is refused. This is defence in depth, not a sandbox: install only plugins you trust.
4. **Zero-Trust Prompting** applies to plugin tools and commands exactly as to core tools: pruned tool lists, `ToolExecutor` re-authorization at execution time, trusted context injection, `system` reserved for paired owners. Whether a command runs is decided from the channel event, never from wording.
5. **Scope isolation.** Storage is keyed by the trusted scope key; a handler cannot address another conversation's data. A plugin that reads conversations acts only where the operator, or a moderator of that conversation, switched it on.
6. **Reading is not steering.** An observer gets a copy after the fact and cannot block or change a message. What a plugin reports about a turn is untrusted evidence and teaches nothing; a fact it saves goes through the core's screening, is tagged with the plugin's id and can be undone. A plugin never reads a person's profile, the owner's rules or another lane's tool calls.
7. **Egress.** Feature plugins reach the network only through the read-only connector, to hosts they were approved for. The one exception is a speech, transcription or image provider, which may also open up to four `wss:` sockets to its approved hosts for the length of one media request (`ctx.ws`, SDK 2.7.0), routed like its HTTP. Channel instances may use other verbs, to approved hosts only.
8. **Secrets.** A feature plugin can only make the vault attach a secret to its own requests. Only a channel instance can read a plaintext, and only of a secret the operator released to that instance. `*` in a secret's consumer list never covers plugins. Registered secrets are masked in the messages a plugin reads and in its model calls.
9. **Metered model use.** A plugin's model calls have no tools, count against its own daily budget and are recorded under its own usage purpose.
10. **Off by default.** A new plugin does nothing until the operator switches it on.

`test/plugin-sdk-lint.test.ts` keeps the scaffold templates and the test fixtures stricter than the loader: they import only `@tgseek/sdk` and their own files (a template's tests also `@tgseek/sdk/testing` and `bun:test`) and use no `Bun.*`, `process.*`, `globalThis`, `fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource` or `Worker`. The one network call a channel driver makes is `ctx.http.fetch`, the SDK's own gateway.

---

## 10. Testing a plugin

`@tgseek/sdk/testing` is a mock host: it mounts a plugin the way the service does, enforces the same permissions, and lets a test play the caller.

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

| The test does | With |
| --- | --- |
| Calls a tool or a command as some caller | `host.callTool(name, args, options?)`, `host.command("/name args", options?)`; `options.caller` sets capabilities, `options.scopeKey` the conversation |
| Delivers an event | `host.message(…)`, `host.member(…)`, `host.reaction(…)`, `host.press(message, button)` |
| Switches the plugin on or off somewhere | `enabledIn` option, `host.enable(scopeKey)`, `host.disable(scopeKey)` |
| Answers the plugin's HTTP and model calls | `http` and `llm` options; `host.llmCalls`, `host.llmUsed`, `llmBudget` |
| Answers a media provider's WebSocket | `wsConnect(url, options)` option (SDK 2.7.0): returns the fake socket for `ctx.ws.connect` after the same `wss:` and `permissions.network` checks; without it every connection fails |
| Prepares history and memory | `host.seedHistory(…)`, `host.seedMemory(…)`, `host.memories(scopeKey)`, `memoryMode` |
| Runs a provider | `host.search(query)`, `host.fetchKb(importerId, source, previous?)`, `host.synthesize(text)`, `host.transcribe(request)`, `host.generateImage(prompt)` |
| Sends a webhook, runs the timers | `host.webhook(request)`, `host.tick()` |
| Runs a channel driver instance | `host.channel({ config, secrets, http })`: its `adapter`, the dispatched `events`, the outbound `requests` |

Every call returns what the plugin sent (`SentMessage[]`: `markdown`, `buttons`, `media`). A call the real host would refuse is refused the same way: a tool the caller may not use, a permission the plugin did not ask for (`PluginPermissionError`), a conversation it is not switched on in (`PluginScopeError`).

The mock host checks a plugin's logic. Before publishing, also install the built bundle in a real service: only the plugin engine checks the bundle itself.

In this repository, `test/sdk-package.test.ts` builds both npm packages, scaffolds every template into an empty project and runs its type check, tests and build there; `test/e2e-v064.test.ts` installs scaffolded plugins into a real process; `test/plugin-engine-v2.test.ts` and `test/plugin-sdk.test.ts` cover the engine and the facade.

---

## 11. Design notes

- **Why runtime bundles?** Operators run the published image. Installing, upgrading and removing a plugin must not need a rebuild or a restart, and a channel must be replaceable without touching the core.
- **Why content-addressed files?** One version, one file, one module identity: upgrades and rollbacks cannot pick up stale code, and the file name is the checksum.
- **Why host modules?** A plugin that bundled its own `zod` or `cordis` would fail `instanceof` and schema checks against the core's. Three shared packages keep bundles small and compatible.
- **Why a facade instead of Cordis `Context`?** The core can keep `PluginApi` stable while internals change, and it is the single place where permissions are enforced.
- **Why is the manifest written by the build?** Two files that must agree drift. The code is the one place a plugin states what it is, and the operator still approves the manifest, not the code.
- **Why a switch per conversation?** A group did not agree to be read because the operator installed something for another group. Reading plugins start off everywhere.
- **Why can a plugin not teach the agent?** A lesson changes how the agent treats everyone it reaches. Only a person's own feedback may do that; a plugin's report is evidence for the operator.
- **Not in SDK 2.2**: a model call with tools, installable `template` packages, a `skill` pack through the plugin engine (skills have their own marketplace install), and remote plugins over MCP (roadmap).
