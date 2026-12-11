# Quick Notes

Short notes per conversation: the assistant saves and lists them when someone asks.

## What is in here

- `src/index.ts`: three tools (`notes_add`, `notes_list`, `notes_clear`), storage that belongs to the conversation of the call, and one operator setting (`maxNotes`).
- `test/plugin.test.ts`: the tools called through the mock host, including the capability check on `notes_clear`.

A tool runs only for a caller who holds one of the capabilities in `anyOf`; the core checks that again when the model calls it. The plugin never learns about another conversation: `ctx.storage` is bound to the conversation the call came from.

## Develop

```bash
bun install
bun test             # runs the plugin against the mock host of @tgseek/sdk/testing
bun run typecheck
bun run build        # dist/quick-notes.mjs and dist/plugin.json
```

`bun run build` reads the manifest from `definePlugin` in `src/index.ts`: there is no second file to keep in step. It refuses a bundle the host would refuse (an import outside `@tgseek/sdk`, `zod`, `cordis` and a few pure runtime helpers, or a bundle that is too large).

## Try it in a running tgseek

Upload `dist/quick-notes.mjs` and `dist/plugin.json` in the console under **Extensions → Manual install**, approve the permissions and enable the plugin.

While you work on it, let the console take new builds as you save:

1. In the console, switch on **Extensions → Installed → Development mode** and create a development token. Keep this off on a service other people rely on.
2. Put the token in the `TGSEEK_DEV_TOKEN` environment variable of your shell and run

   ```bash
   bun run dev --url http://127.0.0.1:8787
   ```

A new build replaces the installed plugin only while its permissions stay the same. After you change `permissions` or `risk`, upload the build in the console once and approve it there.

## Publish

Bump `version` in `src/index.ts` for every release. To offer the plugin to others, host the two files of `dist/` and list them in a marketplace index; see the [Plugin SDK guide](https://github.com/DejavuMoe/tgseek/blob/master/docs/plugin-sdk.md).
