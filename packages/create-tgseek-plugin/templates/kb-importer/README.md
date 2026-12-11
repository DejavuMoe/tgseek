# Page Import

Keeps chosen web pages in the knowledge base and refreshes them on a schedule.

## What is in here

- `src/index.ts`: one importer (`pages`) registered with `api.provide("kb-importer", …)`.
- `test/plugin.test.ts`: a first run, an unchanged page, a page that fails, and a host outside the permissions.

An importer only fetches and returns documents. The operator adds a source in the console (**Knowledge → Sync sources**) and picks the folder and the interval; the core converts, indexes and removes documents. Return `complete: false` whenever you could not see the whole source, so that nothing is removed by mistake.

HTTP is read-only (`GET`, `HEAD`, GraphQL queries) and limited to the hosts in `permissions.network`. Replace `docs.example.com` with the hosts your documents live on. A source that needs a credential names a vault secret; the plugin attaches it with `auth: { secret }` and never reads its value.

## Develop

```bash
bun install
bun test             # runs the plugin against the mock host of @tgseek/sdk/testing
bun run typecheck
bun run build        # dist/page-import.mjs and dist/plugin.json
```

`bun run build` reads the manifest from `definePlugin` in `src/index.ts`: there is no second file to keep in step. It refuses a bundle the host would refuse (an import outside `@tgseek/sdk`, `zod`, `cordis` and a few pure runtime helpers, or a bundle that is too large).

## Try it in a running tgseek

Upload `dist/page-import.mjs` and `dist/plugin.json` in the console under **Extensions → Manual install**, approve the permissions and enable the plugin.

While you work on it, let the console take new builds as you save:

1. In the console, switch on **Extensions → Installed → Development mode** and create a development token. Keep this off on a service other people rely on.
2. Put the token in the `TGSEEK_DEV_TOKEN` environment variable of your shell and run

   ```bash
   bun run dev --url http://127.0.0.1:8787
   ```

A new build replaces the installed plugin only while its permissions stay the same. After you change `permissions` or `risk`, upload the build in the console once and approve it there.

## Publish

Bump `version` in `src/index.ts` for every release. To offer the plugin to others, host the two files of `dist/` and list them in a marketplace index; see the [Plugin SDK guide](https://github.com/DejavuMoe/tgseek/blob/master/docs/plugin-sdk.md).
