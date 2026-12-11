# HTTP Bridge

Connects a system of your own to tgseek through a small JSON protocol over HTTPS.

## What is in here

- `src/index.ts`: a channel driver with a token-checked webhook for incoming messages and an HTTPS call for replies.
- `test/plugin.test.ts`: an instance of the driver against the mock host: an incoming message, refused requests, a reply and a failed delivery.

The operator creates instances of a driver in the console (**Channels**); each has its own settings and secrets. The webhook route has no admin session, so the driver authenticates every request itself. A credential is a vault secret named in the settings: the operator stores the token with the kind `bridge_token` and releases it to the instance.

Replace `bridge.example.com` in `permissions.network` with the host of your platform's API. `capabilities` tells the core what the platform can do; add `edit`, `sendMedia`, `react` and the other optional methods of the port as you implement them.

## Develop

```bash
bun install
bun test             # runs the plugin against the mock host of @tgseek/sdk/testing
bun run typecheck
bun run build        # dist/http-bridge.mjs and dist/plugin.json
```

`bun run build` reads the manifest from `definePlugin` in `src/index.ts`: there is no second file to keep in step. It refuses a bundle the host would refuse (an import outside `@tgseek/sdk`, `zod`, `cordis` and a few pure runtime helpers, or a bundle that is too large).

## Try it in a running tgseek

Upload `dist/http-bridge.mjs` and `dist/plugin.json` in the console under **Extensions → Manual install**, approve the permissions and enable the plugin.

While you work on it, let the console take new builds as you save:

1. In the console, switch on **Extensions → Installed → Development mode** and create a development token. Keep this off on a service other people rely on.
2. Put the token in the `TGSEEK_DEV_TOKEN` environment variable of your shell and run

   ```bash
   bun run dev --url http://127.0.0.1:8787
   ```

A new build replaces the installed plugin only while its permissions stay the same. After you change `permissions` or `risk`, upload the build in the console once and approve it there.

## Publish

Bump `version` in `src/index.ts` for every release. To offer the plugin to others, host the two files of `dist/` and list them in a marketplace index; see the [Plugin SDK guide](https://github.com/DejavuMoe/tgseek/blob/master/docs/plugin-sdk.md).
