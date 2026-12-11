# create-tgseek-plugin

Starts a [tgseek](https://github.com/DejavuMoe/tgseek) plugin project from a template.

```bash
bun create tgseek-plugin my-plugin                      # asks for a template
bun create tgseek-plugin my-plugin --template tool      # or name it
cd my-plugin
bun install
bun test
bun run build
```

| Template | What it shows |
| --- | --- |
| `tool` | Tools the assistant can call, with storage per conversation and operator settings. |
| `tool-memory-skill` | Tools that write to the conversation's memory, plus a bundled skill that teaches the assistant to use them. |
| `command-event` | A slash command, a member event and buttons. |
| `observer-llm` | Reads messages where it is switched on and calls the model within a daily budget. |
| `kb-importer` | A knowledge-base importer: fetches documents, the core indexes them. |
| `channel-driver` | A channel driver: connects a chat platform to the assistant. |

Options: `--template <name>`, `--id <plugin id>` (default: the directory name), `--name <display name>`, `--list`.

Every template is a complete project: `src/index.ts` with `definePlugin`, a test against the mock host of `@tgseek/sdk/testing`, and the `build` and `dev` scripts of `tgseek-plugin`. See the [Plugin SDK guide](https://github.com/DejavuMoe/tgseek/blob/master/docs/plugin-sdk.md).

Licence: Apache-2.0.
