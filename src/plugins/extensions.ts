/**
 * Extension plugins compiled into this binary (docs/plugin-sdk.md).
 *
 * Put each compiled plugin under ./extensions/<id>, import its default export
 * and list it below. Plugins start disabled unless they set `defaultEnabled`;
 * turn them on in Web Admin → System → Extension plugins.
 *
 *   import chatNotes from "./extensions/chat-notes";
 *   export const EXTENSION_PLUGINS: readonly AnyExtensionPlugin[] = [chatNotes];
 */
import type { AnyExtensionPlugin } from "@tgseek/sdk";

export const EXTENSION_PLUGINS: readonly AnyExtensionPlugin[] = [];
