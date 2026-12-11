# Decision Log

Keeps the decisions a group makes in the conversation's memory, and teaches the assistant when to record one.

## What is in here

- `src/index.ts`: two tools (`decision_record`, `decision_find`) on top of `api.memory`, and a skill registered with `api.skill`.
- `test/plugin.test.ts`: a decision saved and found again, another conversation staying out of reach, and the operator's review mode.

Because it reads and writes memory, the plugin is on nowhere after it is installed. The operator switches it on per conversation in the console (**Where it runs**), or a moderator does it in the chat. A saved fact goes through the core's own write path: it is listed in the learning ledger and can be undone there.

A skill is prompt text only. It tells the assistant when the tools help; it grants nothing.

## Develop

```bash
bun install
bun test             # runs the plugin against the mock host of @tgseek/sdk/testing
bun run typecheck
bun run build        # dist/decision-log.mjs and dist/plugin.json
```

`bun run build` reads the manifest from `definePlugin` in `src/index.ts`: there is no second file to keep in step. It refuses a bundle the host would refuse (an import outside `@tgseek/sdk`, `zod`, `cordis` and a few pure runtime helpers, or a bundle that is too large).

## Try it in a running tgseek

Upload `dist/decision-log.mjs` and `dist/plugin.json` in the console under **Extensions → Manual install**, approve the permissions and enable the plugin.

While you work on it, let the console take new builds as you save:

1. In the console, switch on **Extensions → Installed → Development mode** and create a development token. Keep this off on a service other people rely on.
2. Put the token in the `TGSEEK_DEV_TOKEN` environment variable of your shell and run

   ```bash
   bun run dev --url http://127.0.0.1:8787
   ```

A new build replaces the installed plugin only while its permissions stay the same. After you change `permissions` or `risk`, upload the build in the console once and approve it there.

## Publish

Bump `version` in `src/index.ts` for every release. To offer the plugin to others, host the two files of `dist/` and list them in a marketplace index; see the [Plugin SDK guide](https://github.com/DejavuMoe/tgseek/blob/master/docs/plugin-sdk.md).
