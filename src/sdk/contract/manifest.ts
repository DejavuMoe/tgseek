/**
 * Plugin manifest v2, the six permission domains and what an entry may look
 * like (docs/plugin-sdk.md §3). The host enforces every entry it accepts; the
 * build tool uses the same rules, so a manifest that builds also installs.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

/** Major version of the SDK surface; bumped only on a breaking change. */
export const SDK_API_VERSION = 2;
/** The SDK release these declarations describe (additive since `2.0`). */
export const SDK_VERSION = "2.6.0";
/** The first core release that serves this SDK version. */
export const SDK_MIN_CORE_VERSION = "0.6.4";
/**
 * The first core release that accepts `names` / `descriptions` in a manifest (an older one refuses the manifest);
 * the build tool raises `minCoreVersion` to it for a plugin that declares them.
 */
export const LOCALIZED_TEXT_MIN_CORE_VERSION = "0.6.9";
/** Generation of the plugin manifest (`plugin.json` / `manifest.json`) and of `definePlugin`. */
export const PLUGIN_SCHEMA_VERSION = 2;

/** The only packages a plugin bundle may import; inside the service each resolves to the host's own module. */
export const PLUGIN_BUNDLE_EXTERNALS = ["@tgseek/sdk", "cordis", "zod"] as const;
/**
 * Runtime builtins a bundle may import besides those packages: pure helpers
 * only. Files, processes, sockets, workers and module loading stay out.
 */
export const PLUGIN_ALLOWED_BUILTINS = [
  "assert", "async_hooks", "buffer", "crypto", "events", "path", "querystring", "stream", "string_decoder", "timers", "url", "util", "zlib",
] as const;
/** Largest bundle and manifest the host accepts. */
export const PLUGIN_MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
export const PLUGIN_MAX_MANIFEST_BYTES = 256 * 1024;

export const PLUGIN_RISKS = ["safe", "standard", "elevated"] as const;
export type PluginRisk = (typeof PLUGIN_RISKS)[number];

export const PLUGIN_CATEGORIES = ["channel", "security", "monitoring", "productivity", "utility", "general"] as const;
export type PluginCategory = (typeof PLUGIN_CATEGORIES)[number];

/**
 * The six permission domains. Each lists what the plugin asks for; the host
 * refuses everything that is not listed (docs/plugin-sdk.md §3):
 *
 * - `channel`: platform ids the plugin registers drivers for (`telegram`).
 * - `tools`: names of the tools it registers (`notes_add`).
 * - `storage`: `plugin` (plugin-wide store), `chat` (one store per
 *   conversation), `chat-history` (recent messages) and `memory` (facts of a
 *   conversation).
 * - `network`: hosts it talks to (`api.github.com`, `*.example.com`, or `*`).
 * - `secrets`: kinds of vault secrets it may use (`github_pat`, or `*`).
 * - `automation`: timers, playbooks, webhooks, notifications, message and
 *   event hooks, commands, model calls, providers, skills, learning signals.
 */
export const PERMISSION_DOMAINS = ["channel", "tools", "storage", "network", "secrets", "automation"] as const;
export type PermissionDomain = (typeof PERMISSION_DOMAINS)[number];
export type PluginPermissions = Record<PermissionDomain, readonly string[]>;

/** Plugin id: also a directory name under `<DATA_DIR>/plugins`, the storage namespace and the vault consumer `plugin:<id>`. */
export const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,47}$/;
export const PLAYBOOK_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;
/** Platform family of a channel driver (`telegram`, `discord`). */
export const PLATFORM_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
/** A slash command: what follows `/`, as every platform accepts it. */
export const COMMAND_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
/** Id of a provider or a bundled skill inside one plugin. */
export const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Ids no installed plugin may claim: names of core parts, and file names
 * Windows reserves (a plugin id is a directory name on every host).
 */
export const RESERVED_PLUGIN_IDS: readonly string[] = [
  "web-admin", "core", "system", "playbooks-builtin", "sdk", "tgseek",
  // Path segments of `/api/plugins/<word>`.
  "preview", "install", "upload", "import", "dev",
  "con", "prn", "aux", "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
];

/** Commands the core answers itself; a plugin cannot register them. */
export const RESERVED_COMMANDS: readonly string[] = [
  "pair", "help", "me", "forget", "start", "stop", "settings",
  // Since SDK 2.2.1: the core's later commands.
  "learned", "new", "retry", "skill", "model", "think", "usage",
];

/**
 * Name prefixes of the core's own tool families: a plugin tool (`api.tool`, a channel driver's native tools) cannot
 * start with one, so a plugin can never pass for a core tool in the model's catalogue, a job's tool list or an access
 * rule. Since SDK 2.6.0 (`sys_` was reserved from the start).
 */
export const RESERVED_TOOL_PREFIXES: readonly string[] = [
  "sys_", "mod_", "acl_", "sandbox_", "self_", "memory_", "kb_", "skill_", "job_", "goal_", "session_", "chat_", "context_", "media_",
];

/** Whether a plugin may name a tool `name`: the naming rule, and no reserved prefix of a core tool family. */
export function isValidPluginToolName(name: string): boolean {
  return typeof name === "string" && TOOL_NAME_RE.test(name) && !RESERVED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_RE.test(id) && !RESERVED_PLUGIN_IDS.includes(id);
}

export const PLUGIN_KINDS = ["plugin", "template", "skill"] as const;
export const STORAGE_SCOPES = ["plugin", "chat", "chat-history", "memory"] as const;
/** `automation` entries that are a fixed word; `playbook:<id>` and `command:<name>` carry a name. */
export const AUTOMATION_ENTRIES = [
  "interval", "webhook", "notify",
  "observe:message", "event:member", "event:reaction",
  "llm", "provider:search", "provider:kb-import", "skills", "learning-signal",
  // Since SDK 2.6.0: speech, transcription and image providers (DU-31).
  "provider:tts", "provider:stt", "provider:image",
] as const;
export const MAX_PERMISSION_ENTRIES = 100;

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ENTRY_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+\.(?:ts|mts|js|mjs)$/;
const HOST_RE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SECRET_KIND_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;

const ENTRY_RULES: Record<PermissionDomain, (entry: string) => boolean> = {
  channel: (entry) => PLATFORM_ID_RE.test(entry),
  tools: (entry) => isValidPluginToolName(entry),
  storage: (entry) => (STORAGE_SCOPES as readonly string[]).includes(entry),
  network: (entry) => entry === "*" || (entry.length <= 253 && HOST_RE.test(entry)),
  secrets: (entry) => entry === "*" || SECRET_KIND_RE.test(entry),
  automation: (entry) =>
    (AUTOMATION_ENTRIES as readonly string[]).includes(entry)
    || (entry.startsWith("playbook:") && PLAYBOOK_ID_RE.test(entry.slice(9)))
    || (entry.startsWith("command:") && COMMAND_NAME_RE.test(entry.slice(8)) && !RESERVED_COMMANDS.includes(entry.slice(8))),
};

const domainSchema = (domain: PermissionDomain) =>
  z.array(z.string().refine(ENTRY_RULES[domain], `Invalid "${domain}" permission`))
    .max(MAX_PERMISSION_ENTRIES)
    // Canonical form: no duplicates, sorted. Hashes and diffs never depend on the author's ordering.
    .transform((entries) => [...new Set(entries)].sort());

/** All six domains are required; `[]` asks for nothing. */
export const pluginPermissionsSchema = z.strictObject({
  channel: domainSchema("channel"),
  tools: domainSchema("tools"),
  storage: domainSchema("storage"),
  network: domainSchema("network"),
  secrets: domainSchema("secrets"),
  automation: domainSchema("automation"),
});

const text = (max: number) => z.string().trim().min(1).max(max);
/**
 * The same text in other languages, beside the English one (DU-103): the console shows the one of its own
 * language and falls back to the English field. Only the languages the console speaks are accepted.
 */
const localizedText = (max: number) => z.strictObject({ "zh-CN": text(max).optional(), en: text(max).optional() }).optional();
export const localizedNamesSchema = localizedText(80);
export const localizedDescriptionsSchema = localizedText(500);
export const pluginIdSchema = z.string().refine(isValidPluginId, "Invalid or reserved plugin id");
export const semverSchema = z.string().regex(SEMVER_RE, "Expected a MAJOR.MINOR.PATCH version");
export const riskSchema = z.enum(PLUGIN_RISKS);
export const categorySchema = z.enum(PLUGIN_CATEGORIES);

/** `plugin.json` of a plugin, stored by the host as `<DATA_DIR>/plugins/<id>/manifest.json`. */
export const pluginManifestSchema = z.strictObject({
  schemaVersion: z.literal(PLUGIN_SCHEMA_VERSION),
  id: pluginIdSchema,
  kind: z.enum(PLUGIN_KINDS),
  version: semverSchema,
  /** Lowest core version able to run the plugin. */
  minCoreVersion: semverSchema,
  risk: riskSchema,
  category: categorySchema,
  name: text(80),
  description: text(500),
  /** `name` in other languages (`{ "zh-CN": "…" }`); a core before `LOCALIZED_TEXT_MIN_CORE_VERSION` refuses a manifest that carries it. */
  names: localizedNamesSchema,
  /** `description` in other languages; a core before `LOCALIZED_TEXT_MIN_CORE_VERSION` refuses a manifest that carries it. */
  descriptions: localizedDescriptionsSchema,
  author: text(80),
  /** Source entry of the bundle, relative to the plugin directory in its repository. */
  entry: z.string().max(256).regex(ENTRY_RE),
  permissions: pluginPermissionsSchema,
  /** JSON Schema of the operator-editable settings, for the console form. */
  configSchema: z.record(z.string(), z.unknown()).optional(),
});

export type PluginManifest = z.output<typeof pluginManifestSchema>;
export type PluginKind = (typeof PLUGIN_KINDS)[number];

/** What an operator approves: the risk tier and the six permission lists. */
export interface PermissionGrant {
  risk: PluginRisk;
  permissions: PluginPermissions;
}

export const EMPTY_PERMISSIONS: PluginPermissions = Object.freeze({
  channel: [], tools: [], storage: [], network: [], secrets: [], automation: [],
});

/** Fills in missing domains and puts every list in canonical order; throws on an invalid entry. */
export function normalizePermissions(input: Partial<PluginPermissions> | undefined): PluginPermissions {
  return pluginPermissionsSchema.parse({ ...EMPTY_PERMISSIONS, ...input });
}

export const RISK_RANK: Record<PluginRisk, number> = { safe: 0, standard: 1, elevated: 2 };

/** `automation` and `storage` entries that reach into conversations or the agent: at least `standard`. */
const STANDARD_AUTOMATION = new Set<string>([
  "webhook", "notify", "event:member", "event:reaction", "llm", "provider:search", "provider:kb-import", "skills", "learning-signal",
  "provider:tts", "provider:stt", "provider:image",
]);
const STANDARD_STORAGE = new Set<string>(["chat-history", "memory"]);

/** The lowest tier that honestly describes a permission set. */
export function minimumRisk(permissions: PluginPermissions): PluginRisk {
  if (permissions.secrets.length > 0 || permissions.channel.length > 0 || permissions.automation.includes("observe:message")) return "elevated";
  if (
    permissions.network.length > 0
    || permissions.automation.some((entry) => STANDARD_AUTOMATION.has(entry) || entry.startsWith("command:"))
    || permissions.storage.some((entry) => STANDARD_STORAGE.has(entry))
  ) return "standard";
  return "safe";
}

/** The declared tier, raised to `minimumRisk` when the manifest understates it. */
export function effectiveRisk(grant: PermissionGrant): PluginRisk {
  const minimum = minimumRisk(grant.permissions);
  return RISK_RANK[minimum] > RISK_RANK[grant.risk] ? minimum : grant.risk;
}

/**
 * Whether a plugin reads what people write: its hooks, history, memory and
 * learning signals then work only in the conversations it was switched on
 * for. A plugin without any of these is active in every conversation unless
 * it was switched off there.
 */
export function needsConversationOptIn(permissions: PluginPermissions): boolean {
  return (
    permissions.automation.some((entry) => entry === "observe:message" || entry === "event:member" || entry === "event:reaction" || entry === "learning-signal")
    || permissions.storage.some((entry) => entry === "chat-history" || entry === "memory")
  );
}

/** `api.github.com` matches itself; `*.example.com` matches any subdomain (not the apex); `*` matches every host. */
export function hostAllowed(patterns: readonly string[], host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return patterns.some((pattern) =>
    pattern === "*" || pattern === name || (pattern.startsWith("*.") && name.endsWith(pattern.slice(1)) && name.length > pattern.length - 1));
}

/** Whether `granted` already allows `entry` of `domain` (wildcards included). */
export function permits(domain: PermissionDomain, granted: readonly string[], entry: string): boolean {
  if (granted.includes(entry)) return true;
  if (domain === "network") return entry !== "*" && !entry.startsWith("*.") ? hostAllowed(granted, entry) : granted.includes("*");
  if (domain === "secrets") return granted.includes("*");
  return false;
}

/** Stable SHA-256 of a grant: the token an approval is bound to. */
export function permissionsHash(grant: PermissionGrant): string {
  const permissions = normalizePermissions(grant.permissions);
  const canonical = JSON.stringify({ risk: grant.risk, permissions: PERMISSION_DOMAINS.map((domain) => [domain, permissions[domain]]) });
  return createHash("sha256").update(canonical).digest("hex");
}
