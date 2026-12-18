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

/** The plugin or channel stopped before its HTTP request could complete. */
export class PluginHttpError extends PluginToolError {
  override name = "PluginHttpError";
}

/** A storage call broke a limit of the plugin key/value store. */
export class PluginStorageError extends LocalizedError {
  override name = "PluginStorageError";
  constructor(message?: string | Msg, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

/** These carry no wording for a reader, so the host uses the contract classes as they are. */
export { PluginBudgetError, PluginPermissionError, PluginScopeError } from "./contract/errors";
