import { ToolError } from "../tools/types";

/** An expected, user-facing failure of an extension tool: the model sees the message verbatim. */
export class PluginToolError extends ToolError {
  override name = "PluginToolError";
}

/** A storage call broke a key, size or quota limit. */
export class PluginStorageError extends Error {
  override name = "PluginStorageError";
}
