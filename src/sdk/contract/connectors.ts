/**
 * Read-only connector results a playbook works with (GitHub, security
 * advisories). The clients themselves live in the core; a plugin receives
 * them from `PlaybookContext.githubReaders()` and sees these shapes.
 */

/** Something the run could not check, reported instead of being treated as clean. */
export interface CoverageGap {
  area: string;
  repo?: string;
  status?: number;
  reason: string;
  coverage?: Array<{ check: string; checked: number; requested: number }>;
}

export type ConnectorResult<T> = { ok: true; items: T[]; pages: number; truncated: boolean } | { ok: false; gap: CoverageGap };

export interface GitHubRepoSummary {
  fullName: string;
  name: string;
  owner: string;
  stars: number;
  archived: boolean;
  fork: boolean;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  pushedAt: string | null;
}

export interface GitHubNotification {
  id: string;
  reason: string;
  unread: boolean;
  updatedAt: string;
  title: string;
  type: string;
  repo: string;
  apiUrl: string | null;
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  htmlUrl: string;
  user: string | null;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  isPullRequest: boolean;
  /** Pull requests only: merge time from the issues payload. */
  mergedAt: string | null;
}

export interface DependabotAlertSummary {
  number: number;
  state: string;
  severity: string | null;
  ghsaId: string | null;
  cveId: string | null;
  summary: string | null;
  packageName: string | null;
  ecosystem: string | null;
  manifestPath: string | null;
  scope: string | null;
  vulnerableRange: string | null;
  patchedVersion: string | null;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string | null;
}

export interface CodeScanningAlertSummary {
  number: number;
  state: string;
  ruleId: string | null;
  severity: string | null;
  securitySeverity: string | null;
  description: string | null;
  tool: string | null;
  path: string | null;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string | null;
}

/** Secret scanning alert metadata. The leaked secret value itself is never kept. */
export interface SecretScanningAlertSummary {
  number: number;
  state: string;
  secretType: string | null;
  secretTypeDisplayName: string | null;
  validity: string | null;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string | null;
}

export type RepoFileResult =
  | { ok: true; path: string; sha: string; size: number; content: string; truncated: boolean }
  | { ok: false; gap: CoverageGap };

export type SourceResult<T> = { ok: true; data: T } | { ok: false; gap: CoverageGap };

export interface AffectedPackage {
  ecosystem: string | null;
  name: string | null;
  vulnerableRange: string | null;
  patched: string | null;
}

export interface GhsaAdvisory {
  ghsaId: string;
  cveId: string | null;
  summary: string;
  severity: string | null;
  cvssScore: number | null;
  publishedAt: string | null;
  updatedAt: string | null;
  withdrawnAt: string | null;
  htmlUrl: string | null;
  references: string[];
  affected: AffectedPackage[];
}

export interface OsvVulnerability {
  id: string;
  aliases: string[];
  summary: string | null;
  details: string | null;
  published: string | null;
  modified: string | null;
  withdrawn: string | null;
  severity: Array<{ type: string; score: string }>;
  affected: Array<{ ecosystem: string | null; name: string | null; ranges: Array<{ type: string; events: Array<Record<string, string>> }>; versions: string[] }>;
  references: string[];
}

export interface NvdCve {
  cveId: string;
  description: string | null;
  baseScore: number | null;
  baseSeverity: string | null;
  vectorString: string | null;
  published: string | null;
  lastModified: string | null;
  vulnStatus: string | null;
  references: string[];
}

export interface KevEntry {
  cveId: string;
  vendorProject: string;
  product: string;
  vulnerabilityName: string;
  dateAdded: string;
  dueDate: string | null;
  knownRansomwareCampaignUse: string | null;
  shortDescription: string | null;
  requiredAction: string | null;
}

export interface KevLookup {
  inKev: boolean;
  entry?: KevEntry;
  /** Set when the catalog could not be read: `inKev: false` is then unknown, not "no". */
  gap?: CoverageGap;
}

export type SourceStatus = "ok" | "not_found" | "error" | "skipped";

export interface AdvisoryLookupResult {
  /** Normalized id that was asked for. */
  id: string;
  ghsaId: string | null;
  cveIds: string[];
  aliases: string[];
  summary: string | null;
  /** GHSA severity, else NVD base severity (lowercase). */
  severity: string | null;
  cvssScore: number | null;
  publishedAt: string | null;
  withdrawn: boolean;
  /** null when the KEV catalog was unavailable. */
  inKev: boolean | null;
  kevEntries: KevEntry[];
  affected: AffectedPackage[];
  references: string[];
  sources: { ghsa: SourceStatus; osv: SourceStatus; nvd: SourceStatus; kev: SourceStatus };
  gaps: CoverageGap[];
  ghsa?: GhsaAdvisory;
  osv?: OsvVulnerability;
  nvd?: NvdCve[];
}

/** Read-only GitHub REST client. Lists are fully paginated; what the token cannot see comes back as a `CoverageGap`. */
export interface GitHubReadOnlyClient {
  /** Whether a token is bound; without one only public data is readable. */
  readonly authenticated: boolean;
  /** True once a rate limit or a rejected token stopped further requests of this run. */
  readonly fanoutStopped: boolean;
  /** Whether the bound token is a fine-grained personal access token. */
  readonly fineGrainedPat: boolean;
  /** Every repository the owner owns, minus archived repositories, forks and `excludeRepos`. Throws when the list is partial. */
  listOwnedActiveRepos(opts?: { excludeRepos?: readonly string[]; signal?: AbortSignal; owner?: string }): Promise<{
    repos: GitHubRepoSummary[];
    pages: number;
    truncated: boolean;
  }>;
  listNotificationsSince(sinceIso: string, signal?: AbortSignal): Promise<ConnectorResult<GitHubNotification>>;
  listRepoIssuesAndPrsSince(fullName: string, sinceIso: string, signal?: AbortSignal): Promise<
    | { ok: true; issues: GitHubIssueSummary[]; pullRequests: GitHubIssueSummary[]; pages: number; truncated: boolean }
    | { ok: false; gap: CoverageGap }
  >;
  listDependabotAlerts(fullName: string, signal?: AbortSignal): Promise<ConnectorResult<DependabotAlertSummary>>;
  listCodeScanningAlerts(fullName: string, signal?: AbortSignal): Promise<ConnectorResult<CodeScanningAlertSummary>>;
  listSecretScanningAlerts(fullName: string, signal?: AbortSignal): Promise<ConnectorResult<SecretScanningAlertSummary>>;
  readRepoFile(fullName: string, path: string, opts?: { ref?: string; signal?: AbortSignal; maxBytes?: number }): Promise<RepoFileResult>;
}

/** Security advisory lookup over GHSA, OSV, NVD and the CISA KEV catalog; every source reports its own outcome. */
export interface AdvisoryLookupClient {
  lookupGhsa(ghsaId: string, signal?: AbortSignal): Promise<SourceResult<GhsaAdvisory>>;
  lookupOsv(id: string, signal?: AbortSignal): Promise<SourceResult<OsvVulnerability>>;
  lookupNvd(cveId: string, signal?: AbortSignal): Promise<SourceResult<NvdCve>>;
  isInCisaKev(cveId: string, signal?: AbortSignal): Promise<KevLookup>;
  lookupAdvisory(rawId: string, signal?: AbortSignal): Promise<AdvisoryLookupResult>;
}
