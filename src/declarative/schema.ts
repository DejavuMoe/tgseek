import { z } from "zod";
import { APP_VERSION } from "../config";
import { TELEGRAM_PLUGIN_ID, WEB_ADMIN_PLUGIN_ID } from "../plugins/ids";
import { inspectCron, MIN_CRON_GAP_MS } from "../scheduler/schedule";
import { CAPABILITIES } from "../scope";
import { PLAYBOOK_ID_RE, PLUGIN_ID_RE, TOOL_NAME_RE } from "../sdk/runtime";
import { isValidTimeZone } from "../playbooks/util";
import { SECRET_NAME_RE } from "../secrets/vault";

export const MAX_MANIFEST_BYTES = 512 * 1024;
export const idSchema = z.string().regex(PLUGIN_ID_RE);
const builtinIds = new Set<string>([TELEGRAM_PLUGIN_ID, WEB_ADMIN_PLUGIN_ID, "playbooks-builtin"]);
const pluginId = idSchema.refine((id) => !builtinIds.has(id), "Reserved plugin id");
const title = z.string().trim().min(1).max(120);
const description = z.string().trim().min(1).max(2_000);
const identifier = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)
  .refine((key) => !["constructor", "prototype"].includes(key));
const semver = z.string().max(128).regex(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*))*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/);
export const compareVersions = (a: string, b: string) => Bun.semver.order(a.replace(/^v/, ""), b.replace(/^v/, ""));
export const compatible = (minimum?: string) => !minimum || compareVersions(APP_VERSION, minimum) >= 0;

const hostname = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i);
export const httpsUrl = z.string().max(2_048).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch { return false; }
}, "Expected an HTTPS URL without credentials or fragment");

export const urlParams = (url: string) => [...new Set([...url.matchAll(/\{([a-zA-Z][a-zA-Z0-9_]{0,63})\}/g)].map((m) => m[1]!))];
const urlTemplate = z.string().max(2_048).refine((value) => {
  const authority = /^https:\/\/([^/?#]+)(.*)$/.exec(value);
  if (!authority || /[{}\\]/.test(authority[1]!)) return false;
  const sample = value.replace(/\{([a-zA-Z][a-zA-Z0-9_]{0,63})\}/g, "value");
  return !/[{}\\]/.test(sample) && urlParams(value).every((key) => identifier.safeParse(key).success) && httpsUrl.safeParse(sample).success;
}, "Expected an HTTPS URL with placeholders confined to the path and query");

const auth = z.strictObject({
  secretParam: identifier.optional(),
  secretName: z.string().regex(SECRET_NAME_RE).optional(),
  header: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/).optional(),
  scheme: z.string().regex(/^[a-zA-Z0-9_-]{0,40}$/).optional(),
}).refine((value) => Boolean(value.secretParam) !== Boolean(value.secretName), "Specify one secret name or parameter");
const path = z.string().max(256).regex(/^(?:[^.]+(?:\.[^.]+)*)?$/);
const metadata = {
  minCoreVersion: semver.optional(),
  risk: z.enum(["safe", "elevated", "dangerous"]).default("safe"),
  category: z.enum(["security", "monitoring", "productivity", "utility", "general"]).optional(),
};
const listing = {
  name: title,
  description,
  author: title.optional(),
  domains: z.array(hostname).max(50).optional(),
  requiredSecrets: z.array(z.strictObject({
    kind: identifier, label: title, hint: description.optional(), optional: z.boolean().optional(),
  })).max(20).optional(),
};

const tool = {
  name: z.string().regex(TOOL_NAME_RE).refine((name) => !name.startsWith("sys_")),
  description,
  anyOf: z.tuple([z.enum(CAPABILITIES)], z.enum(CAPABILITIES)).refine((caps) => caps.length <= CAPABILITIES.length),
  scopes: z.array(z.enum(["chat", "dm", "channel", "global"])).min(1).max(4).optional(),
  ownerDmOnly: z.boolean().optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
};
export const declarativeToolSchema = z.discriminatedUnion("primitive", [
  z.strictObject({ ...tool, primitive: z.literal("kv-notes") }),
  z.strictObject({ ...tool, primitive: z.literal("http-get-json"), url: urlTemplate, auth: auth.optional(), extractPath: path.optional() }).refine((spec) =>
    !spec.auth?.secretParam || !urlParams(spec.url).includes(spec.auth.secretParam), "Vault parameters cannot appear in URLs"),
  z.strictObject({
    ...tool, primitive: z.literal("time-format"),
    timeZone: z.string().max(100).refine(isValidTimeZone).optional(),
    format: z.enum(["date", "time", "date-time"]).default("date-time"),
  }),
  z.strictObject({ ...tool, primitive: z.literal("json-extract"), extractPath: path.optional() }),
]);

const setup = z.strictObject({
  defaultCron: z.string().max(120).refine((value) => {
    try { return inspectCron(value, "UTC").minGapMs >= MIN_CRON_GAP_MS; }
    catch { return false; }
  }, "Expected a five-field cron with at least ten minutes between runs"),
  secrets: z.array(z.strictObject({
    param: identifier, kind: identifier, label: title, hint: description, optional: z.boolean().optional(),
  })).max(20).optional(),
  fields: z.record(identifier, z.strictObject({
    label: title, hint: description.optional(), placeholder: title.optional(), choices: z.array(title).min(1).max(50).optional(),
  })).optional(),
});
const playbook = {
  id: z.string().regex(PLAYBOOK_ID_RE),
  title,
  description,
  setup,
  triagePrompt: z.string().trim().min(1).max(4_000).optional(),
  renderHeader: title.optional(),
};
const repo = z.string().regex(/^[\w-][\w.-]{0,99}\/[\w-][\w.-]{0,99}$/);
const github = { repo: repo.optional(), secretParam: identifier.optional() };
export const declarativePlaybookSchema = z.discriminatedUnion("collector", [
  z.strictObject({ ...playbook, collector: z.literal("http-json"), url: urlTemplate, auth: auth.optional(), extractPath: path.optional() }).refine((spec) =>
    !spec.auth?.secretParam || !urlParams(spec.url).includes(spec.auth.secretParam), "Vault parameters cannot appear in URLs"),
  z.strictObject({ ...playbook, collector: z.literal("rss-feed"), url: urlTemplate }),
  z.strictObject({ ...playbook, ...github, collector: z.literal("github-security") }),
  z.strictObject({ ...playbook, ...github, collector: z.literal("github-releases") }),
]).refine((spec) => {
  const bindings = spec.setup.secrets?.map((s) => s.param) ?? [];
  const secretParam = "auth" in spec ? spec.auth?.secretParam : "secretParam" in spec ? spec.secretParam : undefined;
  const fields = "url" in spec ? urlParams(spec.url) : spec.repo ? [] : ["repo"];
  return new Set(bindings).size === bindings.length
    && (!secretParam || bindings.includes(secretParam))
    && !fields.some((key) => bindings.includes(key))
    && Object.keys(spec.setup.fields ?? {}).every((key) => fields.includes(key));
}, "Setup fields must match collector parameters, with separate declarations for vault bindings");

const configField = { label: title.optional(), description: description.optional() };
const configValue = z.discriminatedUnion("type", [
  z.strictObject({ ...configField, type: z.literal("string"), default: z.string().max(4_096).optional() }),
  z.strictObject({ ...configField, type: z.literal("number"), default: z.number().optional() }),
  z.strictObject({ ...configField, type: z.literal("boolean"), default: z.boolean().optional() }),
]);
const unique = (keys: string[]) => new Set(keys).size === keys.length;

export const declarativePluginSchema = z.strictObject({
  schemaVersion: z.literal(1), kind: z.literal("plugin"), id: pluginId, version: semver,
  ...metadata, ...listing,
  defaultEnabled: z.boolean().default(false),
  configSchema: z.record(identifier, configValue).optional(),
  tools: z.array(declarativeToolSchema).max(50).optional(),
  playbooks: z.array(declarativePlaybookSchema).max(30).optional(),
}).refine((m) => unique(m.tools?.map((t) => t.name) ?? []) && unique(m.playbooks?.map((p) => p.id) ?? []),
  "Duplicate tool name or playbook id");

export const declarativeTemplateSchema = z.strictObject({
  schemaVersion: z.literal(1), kind: z.literal("template"), id: idSchema, version: semver, ...metadata,
  playbook: declarativePlaybookSchema,
});

export const marketplaceSourceSchema = z.strictObject({
  id: idSchema, name: title, url: httpsUrl, builtin: z.boolean().default(false), enabled: z.boolean(),
});
export const marketplaceItemSchema = z.strictObject({
  id: idSchema, kind: z.enum(["plugin", "template"]), version: semver, ...metadata, ...listing,
  manifestUrl: httpsUrl, sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
});
export const marketplaceIndexSchema = z.strictObject({
  schemaVersion: z.literal(1), id: idSchema, name: title, updatedAt: z.iso.datetime({ offset: true }).optional(),
  items: z.array(marketplaceItemSchema).max(500),
}).refine((index) => unique(index.items.map((item) => item.id)), "Duplicate marketplace item id");

export type DeclarativePluginManifest = z.infer<typeof declarativePluginSchema>;
export type DeclarativeTemplateManifest = z.infer<typeof declarativeTemplateSchema>;
export type DeclarativeToolSpec = z.infer<typeof declarativeToolSchema>;
export type DeclarativePlaybookSpec = z.infer<typeof declarativePlaybookSchema>;
export type MarketplaceSource = z.infer<typeof marketplaceSourceSchema>;
export type MarketplaceIndex = z.infer<typeof marketplaceIndexSchema>;
export type MarketplaceItem = z.infer<typeof marketplaceItemSchema>;
