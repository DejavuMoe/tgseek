/** Naming rules shared by the SDK runtime, the manifest schema and the installer. */

/** Plugin id: also a directory name under `<DATA_DIR>/plugins`, the storage namespace and the vault consumer `plugin:<id>`. */
export const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,47}$/;
export const PLAYBOOK_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;
/** Platform family of a channel driver (`telegram`, `discord`). */
export const PLATFORM_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;

/**
 * Ids no installed plugin may claim: names of core parts, and file names
 * Windows reserves (a plugin id is a directory name on every host).
 */
export const RESERVED_PLUGIN_IDS: readonly string[] = [
  "web-admin", "core", "system", "playbooks-builtin", "sdk", "tgseek",
  // Path segments of `/api/plugins/<word>`.
  "preview", "install", "upload", "import",
  "con", "prn", "aux", "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
];

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_RE.test(id) && !RESERVED_PLUGIN_IDS.includes(id);
}
