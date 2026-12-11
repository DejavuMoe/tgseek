# Chat Recap

`/recap` sums up what a group talked about recently.

## What is in here

- `src/index.ts`: an observer that counts messages, the `/recap` command, a read of the recent history and one model call.
- `test/plugin.test.ts`: the recap with a scripted model, a conversation too short to recap, a used-up budget, and a group the plugin is not switched on in.

Reading every message is the most sensitive thing a feature plugin can ask for: the risk tier is `elevated`, and the plugin sees nothing until the operator or a moderator switches it on for a conversation. Model calls use the service's fast model without tools and are metered against a daily token budget the operator can change. What other people wrote is passed to the model as data: the system prompt says so, and you should keep it that way.

## Develop

```bash
bun install
bun test             # runs the plugin against the mock host of @tgseek/sdk/testing
bun run typecheck
bun run build        # dist/chat-recap.mjs and dist/plugin.json
```

`bun run build` reads the manifest from `definePlugin` in `src/index.ts`: there is no second file to keep in step. It refuses a bundle the host would refuse (an import outside `@tgseek/sdk`, `zod`, `cordis` and a few pure runtime helpers, or a bundle that is too large).

## Try it in a running tgseek

Upload `dist/chat-recap.mjs` and `dist/plugin.json` in the console under **Extensions → Manual install**, approve the permissions and enable the plugin.

While you work on it, let the console take new builds as you save:

1. In the console, switch on **Extensions → Installed → Development mode** and create a development token. Keep this off on a service other people rely on.
2. Put the token in the `TGSEEK_DEV_TOKEN` environment variable of your shell and run

   ```bash
   bun run dev --url http://127.0.0.1:8787
   ```

A new build replaces the installed plugin only while its permissions stay the same. After you change `permissions` or `risk`, upload the build in the console once and approve it there.

## Publish

Bump `version` in `src/index.ts` for every release. To offer the plugin to others, host the two files of `dist/` and list them in a marketplace index; see the [Plugin SDK guide](https://github.com/DejavuMoe/tgseek/blob/master/docs/plugin-sdk.md).
