/**
 * `@tgseek/sdk` as the host serves it to a plugin bundle (docs/plugin-sdk.md).
 *
 * Everything public is declared in `src/sdk/contract/`, the folder the npm
 * package is built from. Here the host swaps in its own classes where the core
 * must recognise them (an error a tool throws, the read-only guard) and its
 * own date helpers, so a bundle and the core share one instance of each.
 * `test/sdk-contract.test.ts` keeps the two export lists identical.
 */
export * from "./contract";

export { ConnectorHttpError, ConnectorTooLargeError, gapFromError, ReadOnlyViolationError } from "../connectors";
export { formatLocal, localDate } from "../util/time";
export { PluginBudgetError, PluginHttpError, PluginLlmError, PluginPermissionError, PluginScopeError, PluginStorageError, PluginToolError } from "./errors";
