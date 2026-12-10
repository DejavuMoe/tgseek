import { LocalizedError, type Msg } from "../i18n";
import { ToolError } from "../tools/types";

/**
 * An expected, user-facing failure of a plugin tool: the model sees the message verbatim.
 * Plugin code passes a plain string; the core may pass a `Msg` so a person reads it in their language.
 */
export class PluginToolError extends ToolError {
  override name = "PluginToolError";
  constructor(message?: string | Msg, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

/** A storage call broke a limit of the plugin key/value store. */
export class PluginStorageError extends LocalizedError {
  override name = "PluginStorageError";
  constructor(message?: string | Msg, options?: ErrorOptions) {
    super(message ?? "", options);
  }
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
