# @tgseek/sdk

The plugin SDK of [tgseek](https://github.com/DejavuMoe/tgseek): type declarations, the `define*` helpers, a mock host for tests and the `tgseek-plugin` build tool.

A tgseek plugin is one ES module whose default export is `definePlugin({...})`. Inside the service the import `@tgseek/sdk` resolves to the host's own module, so this package is what a plugin compiles and tests against, never what it runs with.

## Start a plugin

```bash
bun create tgseek-plugin my-plugin        # choose a template
cd my-plugin
bun install
bun test                                  # runs against the mock host
bun run build                             # dist/my-plugin.mjs + dist/plugin.json
```

Upload the two files in the Web Admin Console under **Extensions → Manual install**, review the permissions and enable the plugin.

## A plugin

```ts
import { definePlugin, defineTool, z } from "@tgseek/sdk";

export default definePlugin({
  id: "dice",
  name: "Dice",
  description: "Rolls dice for the chat.",
  version: "1.0.0",
  permissions: { tools: ["dice_roll"], automation: ["command:roll"] },
  setup(api) {
    api.tool(defineTool({
      name: "dice_roll",
      description: "Roll one die with the given number of sides.",
      schema: z.object({ sides: z.number().int().min(2).max(1000).default(6) }),
      anyOf: ["chat"],
      async execute({ sides }) {
        return { sides, result: 1 + Math.floor(Math.random() * sides) };
      },
    }));
    api.command({
      name: "roll",
      description: "Roll a die",
      anyOf: ["chat"],
      handler: (ctx) => ctx.reply(`🎲 ${1 + Math.floor(Math.random() * 6)}`),
    });
  },
});
```

Everything a plugin uses is declared in `permissions` and approved by the operator before the plugin runs; a call outside them throws `PluginPermissionError`.

## Test it

```ts
import { expect, test } from "bun:test";
import { createTestHost } from "@tgseek/sdk/testing";
import plugin from "../src/index";

test("/roll answers in the chat", async () => {
  const host = await createTestHost(plugin);
  const [reply] = await host.command("/roll");
  expect(reply?.markdown).toMatch(/^🎲 [1-6]$/);
});
```

The mock host keeps the rules that matter to plugin code (permissions, per-conversation enablement, read-only HTTP limited to the declared hosts, the model budget) and collects messages instead of sending them.

## Build and develop

| Command | What it does |
| --- | --- |
| `tgseek-plugin build` | Bundles the entry and writes `dist/<id>.mjs`, `dist/plugin.json` and `dist/build.json`. The manifest is generated from `definePlugin`, so it cannot disagree with the code. |
| `tgseek-plugin dev --url http://127.0.0.1:8787` | Builds, uploads to a service in development mode and repeats on every change. Needs `TGSEEK_DEV_TOKEN` (console: **Extensions → Installed → Development mode**) and a plugin that is already installed; the permissions must stay the approved ones. |

`tgseek-plugin` runs under [Bun](https://bun.sh) 1.4 or newer.

## Documentation

- [Plugin SDK guide](https://github.com/DejavuMoe/tgseek/blob/master/docs/plugin-sdk.md): bundles, permissions and approval, the API, channel drivers, the security model.
- [API and permission reference](https://github.com/DejavuMoe/tgseek/blob/master/docs/reference/plugin-api.md).

SDK `2.2` needs tgseek `0.6.4` or newer. Licence: Apache-2.0.
