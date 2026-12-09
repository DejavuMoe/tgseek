/**
 * Plugin manifest v2, the six permission domains and the approval rule
 * (docs/plugin-sdk.md §3). The manifest schema mirrors
 * `plugins/scripts/schema.ts` of the marketplace repository; the core is
 * stricter about what a permission entry may look like, because it has to
 * enforce every entry it accepts.
 *
 * A plugin is installed, or upgraded to a version that asks for more, only
 * after the operator approved exactly the permissions that will be installed.
 */
import { z } from "zod";
import {
  PERMISSION_DOMAINS,
  PLUGIN_CATEGORIES,
  PLUGIN_RISKS,
  PLUGIN_SCHEMA_VERSION,
  type PermissionDomain,
  type PluginPermissions,
  type PluginRisk,
} from "../sdk/types";
import { isValidPluginId, PLATFORM_ID_RE, PLAYBOOK_ID_RE, TOOL_NAME_RE } from "./ids";

export const PLUGIN_KINDS = ["plugin", "template", "skill"] as const;
export const STORAGE_SCOPES = ["plugin", "chat"] as const;
export const MAX_PERMISSION_ENTRIES = 100;

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ENTRY_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+\.(?:ts|mts|js|mjs)$/;
const HOST_RE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SECRET_KIND_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;

const ENTRY_RULES: Record<PermissionDomain, (entry: string) => boolean> = {
  channel: (entry) => PLATFORM_ID_RE.test(entry),
  tools: (entry) => TOOL_NAME_RE.test(entry) && !entry.startsWith("sys_"),
  storage: (entry) => (STORAGE_SCOPES as readonly string[]).includes(entry),
  network: (entry) => entry === "*" || (entry.length <= 253 && HOST_RE.test(entry)),
  secrets: (entry) => entry === "*" || SECRET_KIND_RE.test(entry),
  automation: (entry) =>
    entry === "interval"
    || entry === "webhook"
    || entry === "notify"
    || (entry.startsWith("playbook:") && PLAYBOOK_ID_RE.test(entry.slice(9))),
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
export const pluginIdSchema = z.string().refine(isValidPluginId, "Invalid or reserved plugin id");
export const semverSchema = z.string().regex(SEMVER_RE, "Expected a MAJOR.MINOR.PATCH version");
export const riskSchema = z.enum(PLUGIN_RISKS);
export const categorySchema = z.enum(PLUGIN_CATEGORIES);

/** `plugin.json` of the marketplace repository, stored as `<DATA_DIR>/plugins/<id>/manifest.json`. */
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

const RISK_RANK: Record<PluginRisk, number> = { safe: 0, standard: 1, elevated: 2 };

/** The lowest tier that honestly describes a permission set. */
export function minimumRisk(permissions: PluginPermissions): PluginRisk {
  if (permissions.secrets.length > 0 || permissions.channel.length > 0) return "elevated";
  if (
    permissions.network.length > 0
    || permissions.automation.includes("webhook")
    || permissions.automation.includes("notify")
  ) return "standard";
  return "safe";
}

/** The declared tier, raised to `minimumRisk` when the manifest understates it. */
export function effectiveRisk(grant: PermissionGrant): PluginRisk {
  const minimum = minimumRisk(grant.permissions);
  return RISK_RANK[minimum] > RISK_RANK[grant.risk] ? minimum : grant.risk;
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
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
}

export interface PermissionDiff {
  /** A first installation, a higher risk tier or any new entry needs the operator's approval. */
  requiresApproval: boolean;
  riskEscalated: boolean;
  /** Permission domains that gained at least one entry. */
  addedDomains: PermissionDomain[];
  addedNetworkDomains: string[];
  addedSecrets: string[];
  addedTools: string[];
  /** Every new entry, per domain. */
  added: Record<PermissionDomain, string[]>;
  /** Entries the new version no longer asks for (never needs approval). */
  removed: Record<PermissionDomain, string[]>;
  risk: { from: PluginRisk | null; to: PluginRisk };
  /** One sentence per change, ready to show. */
  summary: string[];
}

const DOMAIN_LABEL: Record<PermissionDomain, string> = {
  channel: "channel platforms",
  tools: "tools",
  storage: "storage scopes",
  network: "network hosts",
  secrets: "secret kinds",
  automation: "automation",
};

/**
 * Compares what is installed (`prev`, null for a first installation) with what
 * would be installed. Entries a wildcard of `prev` already covers are not new.
 */
export function diffPermissions(prev: PermissionGrant | null, next: PermissionGrant): PermissionDiff {
  const before = prev ? normalizePermissions(prev.permissions) : EMPTY_PERMISSIONS;
  const after = normalizePermissions(next.permissions);
  const added = {} as Record<PermissionDomain, string[]>;
  const removed = {} as Record<PermissionDomain, string[]>;
  for (const domain of PERMISSION_DOMAINS) {
    added[domain] = after[domain].filter((entry) => !permits(domain, before[domain], entry));
    removed[domain] = before[domain].filter((entry) => !permits(domain, after[domain], entry));
  }
  const from = prev ? effectiveRisk({ risk: prev.risk, permissions: before }) : null;
  const to = effectiveRisk({ risk: next.risk, permissions: after });
  const riskEscalated = from !== null && RISK_RANK[to] > RISK_RANK[from];
  const addedDomains = PERMISSION_DOMAINS.filter((domain) => added[domain].length > 0);

  const summary: string[] = [];
  if (!prev) summary.push(`First installation at risk level ${to}.`);
  if (riskEscalated) summary.push(`Risk level rises from ${from} to ${to}.`);
  for (const domain of addedDomains) summary.push(`New ${DOMAIN_LABEL[domain]}: ${added[domain].join(", ")}.`);
  for (const domain of PERMISSION_DOMAINS) {
    if (removed[domain].length > 0) summary.push(`No longer uses ${DOMAIN_LABEL[domain]}: ${removed[domain].join(", ")}.`);
  }
  if (prev && summary.length === 0) summary.push("Permissions are unchanged.");

  return {
    requiresApproval: !prev || riskEscalated || addedDomains.length > 0,
    riskEscalated,
    addedDomains,
    addedNetworkDomains: added.network,
    addedSecrets: added.secrets,
    addedTools: added.tools,
    added,
    removed,
    risk: { from, to },
    summary,
  };
}

/** The operator's answer to a permission review. */
export interface PluginApproval {
  approved?: boolean;
  /** `permissionsHash` of the grant the operator looked at. */
  permissionsHash?: string;
}

export class PluginApprovalError extends Error {
  override name = "PluginApprovalError";
  constructor(
    readonly code: "APPROVAL_REQUIRED" | "PERMISSIONS_CHANGED",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Throws unless the change may proceed. A hash that does not match what will
 * be installed always fails (the operator reviewed something else); a change
 * that needs approval also needs `approved: true`.
 */
export function assertApproved(required: boolean, grant: PermissionGrant, approval: PluginApproval | undefined): void {
  if (approval?.permissionsHash !== undefined && approval.permissionsHash !== permissionsHash(grant)) {
    throw new PluginApprovalError("PERMISSIONS_CHANGED", "The permissions changed since they were reviewed. Review them again.");
  }
  if (required && approval?.approved !== true) {
    throw new PluginApprovalError("APPROVAL_REQUIRED", "This change needs the operator's approval of the plugin's permissions.");
  }
}

/** Positive when `a` is newer than `b`. */
export function compareVersions(a: string, b: string): number {
  return Bun.semver.order(a.replace(/^v/, ""), b.replace(/^v/, ""));
}

/** Whether a core at `coreVersion` can run a plugin that needs `minCoreVersion`. */
export function isCoreCompatible(minCoreVersion: string, coreVersion: string): boolean {
  return compareVersions(coreVersion, minCoreVersion) >= 0;
}
