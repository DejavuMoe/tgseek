import { LocalizedError, type Msg } from "../i18n";
import { ToolError } from "../tools/types";
import { describeLlmFailure, PLUGIN_LLM_ERROR_CLASSES, type PluginLlmErrorClass, type PluginLlmErrorOptions } from "./contract/errors";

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

/**
 * A model call of a plugin failed for a reason other than its own budget: a typed class and a retry hint, with a
 * message built only from them (never a provider's text). The host's copy of the contract class, so the tool
 * executor reads it as an expected failure.
 */
export class PluginLlmError extends PluginToolError {
  override name = "PluginLlmError";
  readonly errorClass: PluginLlmErrorClass;
  readonly retryable: boolean;
  readonly status?: number;
  constructor(errorClass: PluginLlmErrorClass, options: PluginLlmErrorOptions = {}) {
    const failure = describeLlmFailure(errorClass, options);
    super(failure.message);
    this.errorClass = PLUGIN_LLM_ERROR_CLASSES.includes(errorClass) ? errorClass : "other";
    this.retryable = failure.retryable;
    if (failure.status !== undefined) this.status = failure.status;
  }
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
