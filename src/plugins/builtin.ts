import type { AnyPluginDefinition } from "../kernel/plugin-manager";

/**
 * Plugins compiled into the core. The core ships none: chat platforms are
 * channel plugins from the marketplace, and the Web Admin Console is a
 * resident service started by the entrypoint, not a plugin that can be
 * switched off.
 */
export const BUILTIN_PLUGINS: readonly AnyPluginDefinition[] = [];
