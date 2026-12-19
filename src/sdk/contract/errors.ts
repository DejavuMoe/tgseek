/**
 * Errors of the plugin contract. Inside the host the same names resolve to
 * the host's own classes (they also carry localized wording there), so
 * `instanceof` works on both sides of the boundary; these are what a plugin
 * author's test run sees.
 */

/** An expected, user-facing failure of a plugin tool or command: the caller reads the message. */
export class PluginToolError extends Error {
  override name = "PluginToolError";
  constructor(message?: string, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

/** The plugin or channel stopped before its HTTP request could complete. */
export class PluginHttpError extends PluginToolError {
  override name = "PluginHttpError";
}

/** A storage call broke a limit of the plugin key/value store. */
export class PluginStorageError extends Error {
  override name = "PluginStorageError";
  constructor(message?: string, options?: ErrorOptions) {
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

/** The plugin's daily budget of model tokens is used up; it resets at midnight in the service's time zone. */
export class PluginBudgetError extends Error {
  override name = "PluginBudgetError";
  constructor(
    readonly pluginId: string,
    readonly limit: number,
    readonly used: number,
  ) {
    super(`plugin ${pluginId} has used its daily model budget (${used} of ${limit} tokens)`);
  }
}

/**
 * Why a model call of a plugin failed (`api.llm.generate`), as a fixed class. Since SDK 2.6.0.
 *
 * - `rate-limit`: the provider asked to slow down. Retryable.
 * - `timeout`: the model did not answer in time. Retryable.
 * - `server`: the provider failed or could not be reached. Retryable.
 * - `auth`: the service's credentials for the model were refused.
 * - `bad-request`: the provider refused this request (too long, refused on content grounds, malformed).
 * - `budget`: the service's own daily model budget is used up (the plugin's budget is `PluginBudgetError`).
 * - `unavailable`: no model can serve the call (none configured, or none suitable).
 * - `other`: anything else.
 */
export type PluginLlmErrorClass = "rate-limit" | "timeout" | "auth" | "bad-request" | "server" | "budget" | "unavailable" | "other";

export const PLUGIN_LLM_ERROR_CLASSES: readonly PluginLlmErrorClass[] = ["rate-limit", "timeout", "auth", "bad-request", "server", "budget", "unavailable", "other"];
const RETRYABLE_LLM_ERRORS: ReadonlySet<PluginLlmErrorClass> = new Set<PluginLlmErrorClass>(["rate-limit", "timeout", "server"]);
const LLM_REASON_RE = /^[a-z][a-z-]{0,23}$/;

/** What a `PluginLlmError` carries besides its class: an HTTP status and a fixed one-word reason, never a provider's text. */
export interface PluginLlmErrorOptions {
  /** The HTTP status the provider answered with (100 to 599); anything else is dropped. */
  status?: number;
  /** A fixed lower-case label of the failure (`refusal`, `too-long`); anything else is dropped. */
  reason?: string;
}

/**
 * The wording and retry hint of a failed model call. The message is built here from the class, the status and the
 * label only, so a provider's own words (which may quote the request, keys included) can never reach plugin code.
 */
export function describeLlmFailure(errorClass: PluginLlmErrorClass, options: PluginLlmErrorOptions = {}): { message: string; retryable: boolean; status?: number } {
  const known = PLUGIN_LLM_ERROR_CLASSES.includes(errorClass) ? errorClass : "other";
  const status = typeof options.status === "number" && Number.isInteger(options.status) && options.status >= 100 && options.status <= 599 ? options.status : undefined;
  const reason = typeof options.reason === "string" && LLM_REASON_RE.test(options.reason) && options.reason !== "other" ? options.reason : undefined;
  const parts = [status === undefined ? "" : `HTTP ${status}`, reason ?? ""].filter(Boolean);
  return {
    message: parts.length ? `The model call failed (${parts.join(", ")}).` : "The model call failed.",
    retryable: RETRYABLE_LLM_ERRORS.has(known),
    ...(status === undefined ? {} : { status }),
  };
}

/**
 * A model call of the plugin failed for a reason other than its own budget (`api.llm.generate`). `errorClass` says
 * why and `retryable` whether asking again later may help; the message never holds what the provider answered.
 * Since SDK 2.6.0; an older core throws a plain `PluginToolError`, so check `errorClass` before relying on it.
 */
export class PluginLlmError extends PluginToolError {
  override name = "PluginLlmError";
  readonly errorClass: PluginLlmErrorClass;
  readonly retryable: boolean;
  /** The HTTP status the provider answered with, when there was one. */
  readonly status?: number;
  constructor(errorClass: PluginLlmErrorClass, options: PluginLlmErrorOptions = {}) {
    const failure = describeLlmFailure(errorClass, options);
    super(failure.message);
    this.errorClass = PLUGIN_LLM_ERROR_CLASSES.includes(errorClass) ? errorClass : "other";
    this.retryable = failure.retryable;
    if (failure.status !== undefined) this.status = failure.status;
  }
}

/** The plugin is not enabled in the conversation it tried to reach. */
export class PluginScopeError extends Error {
  override name = "PluginScopeError";
  constructor(
    readonly pluginId: string,
    readonly scopeKey: string,
  ) {
    super(`plugin ${pluginId} is not enabled in ${scopeKey}`);
  }
}

/** A request that could change remote state was attempted. Never retried. */
export class ReadOnlyViolationError extends Error {
  override name = "ReadOnlyViolationError";
  constructor(message?: string, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

/** The answer is larger than the cap of the request (`maxBytes`). Asking again gives the same result. */
export class ConnectorTooLargeError extends Error {
  override name = "ConnectorTooLargeError";
  constructor(message?: string, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

/** The server answered with a non-2xx status. */
export class ConnectorHttpError extends Error {
  override name = "ConnectorHttpError";
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
    readonly bodySnippet: string,
    readonly rateLimitRemaining?: number,
    readonly rateLimitReset?: number,
    readonly retryAfter?: string,
    readonly acceptedPermissions?: string,
  ) {
    super(message);
  }
}
