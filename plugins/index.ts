/**
 * Extension plugins compiled into this binary (docs/plugin-sdk.md).
 *
 * Add one directory per plugin next to this file, import its default export
 * and list it below. Plugins start disabled unless they set `defaultEnabled`;
 * turn them on in Web Admin → System → Extension plugins.
 *
 *   import chatNotes from "./chat-notes";
 *   export const EXTENSION_PLUGINS: readonly AnyExtensionPlugin[] = [chatNotes];
 */
import type { AnyExtensionPlugin } from "@tgseek/sdk";

export const EXTENSION_PLUGINS: readonly AnyExtensionPlugin[] = [];
