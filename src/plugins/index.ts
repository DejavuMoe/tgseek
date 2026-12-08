import type { Context } from "cordis";
import { PluginManager, type AnyPluginDefinition } from "../kernel/plugin-manager";
import { EXTENSION_PLUGINS } from "./extensions";
import type { Logger } from "../logger";
import { toPluginDefinition } from "../sdk/runtime";
import type { AnyExtensionPlugin } from "../sdk/types";
import { BUILTIN_PLUGINS } from "./builtin";

export { BUILTIN_PLUGINS } from "./builtin";
export function createPluginManager(
  ctx: Context,
  log?: Logger,
  extra: readonly AnyPluginDefinition[] = [],
  extensions: readonly AnyExtensionPlugin[] = EXTENSION_PLUGINS,
): PluginManager {
  const external = extensions.map(toPluginDefinition);
  return new PluginManager(ctx, [...external, ...BUILTIN_PLUGINS, ...extra], log);
}

export function initialPluginSettings(def: AnyPluginDefinition, rows: ReadonlyMap<string, { enabled: boolean; config: Record<string, unknown> }>) {
  return rows.get(def.id) ?? { enabled: def.defaultEnabled, config: {} };
}
