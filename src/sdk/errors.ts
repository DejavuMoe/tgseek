import { ToolError } from "../tools/types";

/** An expected, user-facing failure of a plugin tool: the model sees the message verbatim. */
export class PluginToolError extends ToolError {
  override name = "PluginToolError";
}

/** A storage call broke a limit of the plugin key/value store. */
export class PluginStorageError extends Error {
  override name = "PluginStorageError";
}

/** The plugin used something its manifest did not ask for; the call is refused. */
export class PluginPermissionError extends Error {
  override name = "PluginPermissionError";
  constructor(
    readonly pluginId: string,
    readonly domain: string,
    readonly entry: string,
  ) {
    super(`plugin ${pluginId} has no "${domain}" permission for ${entry}`);
  }
}
