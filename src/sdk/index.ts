/**
 * `@tgseek/sdk`: the only module extension plugins import (docs/plugin-sdk.md).
 * It re-exports `z` so plugins need no runtime dependency of their own.
 */
import type { z as zod } from "zod";
import type { ExtensionPlaybookDefinition as PlaybookDefinition } from "./types";
import { SDK_API_VERSION, type ExtensionPlugin, type ExtensionPluginDefinition, type ExtensionToolSpec } from "./types";

export { z } from "zod";
export { ConnectorHttpError, ReadOnlyViolationError } from "../connectors";
export { PlaybookAbortError } from "../playbooks/types";
export type {
  CoverageGap,
  PlaybookCollectResult,
  PlaybookRender,
  PlaybookSecretRequirement,
  PlaybookSetup,
  PlaybookSetupField,
} from "../playbooks/types";
export type { Capability, ScopeType } from "../scope";
export { PluginStorageError, PluginToolError } from "./errors";
export {
  SDK_API_VERSION,
  type AnyExtensionPlugin,
  type ExtensionPlugin,
  type ExtensionPluginDefinition,
  type ExtensionPlaybookContext as PlaybookContext,
  type ExtensionPlaybookDefinition as PlaybookDefinition,
  type ExtensionToolContext,
  type ExtensionToolSpec,
  type LogFields,
  type PluginApi,
  type PluginHttp,
  type PluginHttpAuth,
  type PluginHttpResponse,
  type PluginJsonResponse,
  type PluginLogger,
  type PluginRequestOptions,
  type PluginStorage,
} from "./types";

/** Declares an extension plugin; list the result in `plugins/index.ts`. */
export function definePlugin<C = Record<string, never>>(def: ExtensionPluginDefinition<C>): ExtensionPlugin<C> {
  return Object.freeze({ ...def, sdk: SDK_API_VERSION });
}

/** Keeps the argument type of a tool inferred from its schema. */
export function defineTool<S extends zod.ZodObject>(spec: ExtensionToolSpec<S>): ExtensionToolSpec<S> {
  return spec;
}

/** Keeps the param/state types of a playbook inferred. */
export function definePlaybook<P, S, C, A = undefined>(def: PlaybookDefinition<P, S, C, A>): PlaybookDefinition<P, S, C, A> {
  return def;
}
