# Extension plugins

This directory holds the extension plugins compiled into the tgseek binary. It ships empty.

1. Put each plugin in its own directory, e.g. `plugins/chat-notes/index.ts`.
2. Import it in [`index.ts`](index.ts) and add it to `EXTENSION_PLUGINS`.
3. Run `pnpm run typecheck && pnpm test && pnpm run build`.
4. Turn it on in Web Admin → System → Extension plugins.

Plugins import only `@tgseek/sdk` and their own files; `test/plugin-sdk-lint.test.ts` enforces this. A tested example lives in [`examples/plugins/chat-notes`](../examples/plugins/chat-notes/index.ts).

Full guide: [docs/plugin-sdk.md](../docs/plugin-sdk.md) ([简体中文](../docs/zh-CN/plugin-sdk.md)).
