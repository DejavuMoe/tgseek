# Welcome Bot

Greets new members of a group with a message a moderator sets with `/welcome`.

## What is in here

- `src/index.ts`: the `/welcome` command, a handler for member events and two buttons.
- `test/plugin.test.ts`: the command, a join, a button press and the capability check.

A command is answered by the core's command router without a model call, and listed by `/help` for the people who may use it. A member event arrives after join verification, where that is on. A plugin that reacts to events is on nowhere after it is installed: the operator or a moderator switches it on per group.

## Develop

```bash
bun install
bun test             # runs the plugin against the mock host of @tgseek/sdk/testing
bun run typecheck
bun run build        # dist/welcome-bot.mjs and dist/plugin.json
```

`bun run build` reads the manifest from `definePlugin` in `src/index.ts`: there is no second file to keep in step. It refuses a bundle the host would refuse (an import outside `@tgseek/sdk`, `zod`, `cordis` and a few pure runtime helpers, or a bundle that is too large).

## Try it in a running tgseek

Upload `dist/welcome-bot.mjs` and `dist/plugin.json` in the console under **Extensions → Manual install**, approve the permissions and enable the plugin.

While you work on it, let the console take new builds as you save:

1. In the console, switch on **Extensions → Installed → Development mode** and create a development token. Keep this off on a service other people rely on.
2. Put the token in the `TGSEEK_DEV_TOKEN` environment variable of your shell and run

   ```bash
   bun run dev --url http://127.0.0.1:8787
   ```

A new build replaces the installed plugin only while its permissions stay the same. After you change `permissions` or `risk`, upload the build in the console once and approve it there.

## Publish

Bump `version` in `src/index.ts` for every release. To offer the plugin to others, host the two files of `dist/` and list them in a marketplace index; see the [Plugin SDK guide](https://github.com/DejavuMoe/tgseek/blob/master/docs/plugin-sdk.md).
