/**
 * A plugin operation the operator asked for could not be carried out. `status`
 * is the HTTP status the console answers with; `code` is stable for clients.
 */
export class PluginOperationError extends Error {
  override name = "PluginOperationError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
