# Writing a plugin

English | [简体中文](../zh-CN/guide/writing-plugins.md)

This page takes you from nothing to a plugin running in your own tgseek, and then to a plugin other people can install. It is the short path; the [Plugin SDK guide](../plugin-sdk.md) explains every part, and the [reference](../reference/README.md) lists every permission, limit and declaration.

## What you need

- [Bun](https://bun.sh) `1.4` or newer on your computer.
- A tgseek you can reach, version `0.6.4` or newer, to try the plugin in. You do not need its source code.

## Create a project

```bash
bun create tgseek-plugin my-plugin
cd my-plugin
bun install
```

> `create-tgseek-plugin` and `@tgseek/sdk` reach npm shortly after `v0.6.4`. If `bun create` does not find the package yet, the upgrade notes of `v0.6.4` in the [changelog](../../CHANGELOG.md) show how to build both from a checkout.

The command asks which template to start from:

| Template | Start here when your plugin |
| --- | --- |
| `tool` | Gives the bot something new to do when asked. |
| `tool-memory-skill` | Remembers things for a conversation and should be used at the right moment. |
| `command-event` | Answers a slash command or greets new members. |
| `observer-llm` | Reads the conversation and summarizes or classifies it with a model. |
| `kb-importer` | Brings documents from somewhere into the knowledge base. |
| `channel-driver` | Connects a chat platform. |

Each template is a complete plugin with tests and its own `README.md`. Rename things, delete what you do not need, and keep the tests passing.

## Work on it

```bash
bun test             # runs the plugin against a mock host, no tgseek needed
bun run typecheck
bun run build        # writes dist/<id>.mjs and dist/plugin.json
```

A plugin states what it needs in `permissions` of `definePlugin`. Ask for as little as the plugin uses: the operator reads that list before installing, and every entry you add is one more thing to explain. A call the list does not cover fails in the tests the same way it fails in tgseek.

Three rules save most of the trouble:

- **Do not check who is calling.** Say which capability a tool or command needs (`anyOf: ["chat"]`, `["mod"]`). tgseek checks it for you, from the platform's own information.
- **Do not keep secrets in settings.** A setting holds the *name* of a vault secret; the request names that secret and tgseek attaches the value.
- **Do not assume you are everywhere.** The operator chooses the conversations a plugin runs in. A plugin that reads messages starts off in all of them.

## Try it in tgseek

Install the first build by hand: in the console open **Extensions → Manual install**, upload `dist/plugin.json` and `dist/<id>.mjs`, read the review, approve, and switch the plugin on.

After that, let the console take new builds as you save:

1. Switch on **Extensions → Installed → Development mode** and choose **Generate token**. Copy the token; it is shown once.
2. Put it into the `TGSEEK_DEV_TOKEN` environment variable of your shell.
3. Run `bun run dev --url http://127.0.0.1:8787` (the address of your console).

Every build now replaces the installed plugin within a second or two, keeping its settings and data. This works only while the plugin asks for exactly the permissions you approved. When you change `permissions` or `risk`, upload the build by hand once and approve it again.

Development mode lets whoever holds the token replace the code of installed plugins. Use it on a tgseek of your own, and switch it off when you are done; the console shows a banner as long as it is on.

## Publish it

Raise `version` in `src/index.ts` for every release; tgseek refuses to install a different build under a version it already has without a new approval.

- **For yourself or a team.** Host the two files of `dist/` at HTTPS addresses, or keep a small `marketplace.json` that lists them, and add its address under **Extensions → Marketplace** as a source. The [Plugin SDK guide](../plugin-sdk.md#8-marketplace) describes the index.
- **In the official marketplace.** Open a pull request at `DejavuMoe/tgseek-plugins`. A plugin is accepted there when it does something tgseek cannot do by itself, has tests, and comes with a page for this guide.

## When something does not work

**`bun run build` refuses the bundle.** A plugin may import `@tgseek/sdk`, `zod` and a few pure helpers of the runtime (`node:crypto`, `node:url`, …). It cannot import a package that reads files, opens sockets or starts processes. The message names the import.

**The upload answers `APPROVAL_REQUIRED`.** The build asks for other permissions than the installed plugin. Upload it in the console once and approve it.

**The upload answers `DEV_NOT_INSTALLED`.** Development mode replaces a plugin; it does not install one. Install the first build by hand.

**A call throws `PluginPermissionError`.** The plugin used something its `permissions` do not list. The message names the entry to add.

**A call throws `PluginScopeError`.** The plugin is not switched on in that conversation. In a test, pass `enabledIn`; in tgseek, switch it on under **Runtime → Where it runs**.
