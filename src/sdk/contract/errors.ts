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
