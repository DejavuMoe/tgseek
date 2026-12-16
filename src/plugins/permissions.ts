/**
 * Plugin manifest v2, the six permission domains and the approval rule
 * (docs/plugin-sdk.md §3). The manifest schema and the entry rules are part
 * of the plugin contract (`src/sdk/contract/manifest.ts`), which the build
 * tool of plugin authors uses too; this file adds what only the host does:
 * comparing two grants and holding an installation back until it is approved.
 *
 * A plugin is installed, or upgraded to a version that asks for more, only
 * after the operator approved exactly the permissions that will be installed.
 */
import {
  effectiveRisk,
  EMPTY_PERMISSIONS,
  normalizePermissions,
  PERMISSION_DOMAINS,
  permissionsHash,
  permits,
  RISK_RANK,
  type PermissionDomain,
  type PermissionGrant,
  type PluginRisk,
} from "../sdk/contract/manifest";

export {
  categorySchema,
  effectiveRisk,
  EMPTY_PERMISSIONS,
  hostAllowed,
  localizedDescriptionsSchema,
  localizedNamesSchema,
  MAX_PERMISSION_ENTRIES,
  minimumRisk,
  needsConversationOptIn,
  normalizePermissions,
  permissionsHash,
  permits,
  PLUGIN_KINDS,
  pluginIdSchema,
  pluginManifestSchema,
  pluginPermissionsSchema,
  riskSchema,
  semverSchema,
  SHA256_RE,
  STORAGE_SCOPES,
  type PermissionGrant,
  type PluginKind,
  type PluginManifest,
} from "../sdk/contract/manifest";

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
