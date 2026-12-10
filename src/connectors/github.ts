import { errorParam, LocalizedError, msg, td, type Param } from "../i18n";
import { ConnectorHttpError, type JsonResponse, httpError, type ReadOnlyHttpClient } from "./http-ro";

/**
 * Read-only GitHub REST client for `github-security-watch` (§12.3.4). Lists are
 * always fully paginated, and anything the token cannot see — 401/403, a
 * disabled feature, no code-scanning analysis, a network failure — comes back
 * as an explicit CoverageGap, never as an empty "zero risk" list.
 */

export const GITHUB_API_BASE = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const REPO_FILE_MAX_BYTES = 200 * 1024;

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

export interface GitHubReadOnlyClientOptions {
  token?: string;
  apiBase?: string;
  /** Requests run on behalf of the owner (relevant when no proxy is configured). */
  byOwner?: boolean;
  /** Page cap per listing; default 20 (2000 items at per_page=100). */
  maxPages?: number;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function assertRepo(fullName: string): void {
  if (!REPO_RE.test(fullName) || fullName.split("/").some((p) => p === "." || p === "..")) {
    throw new LocalizedError(msg("connectors.github.invalidRepo", { name: fullName }));
  }
}

type Obj = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});

function toRepo(r: Obj): GitHubRepoSummary {
  const fullName = String(r.full_name ?? "");
  return {
    fullName,
    name: String(r.name ?? fullName.split("/")[1] ?? ""),
    owner: String(obj(r.owner).login ?? fullName.split("/")[0] ?? ""),
    stars: Number(r.stargazers_count ?? 0),
    archived: r.archived === true,
    fork: r.fork === true,
    private: r.private === true,
    defaultBranch: String(r.default_branch ?? "main"),
    htmlUrl: String(r.html_url ?? ""),
    pushedAt: str(r.pushed_at),
  };
}

function toIssue(r: Obj): GitHubIssueSummary {
  const pr = r.pull_request ? obj(r.pull_request) : null;
  return {
    number: Number(r.number),
    title: String(r.title ?? ""),
    state: String(r.state ?? ""),
    htmlUrl: String(r.html_url ?? ""),
    user: str(obj(r.user).login),
    labels: Array.isArray(r.labels) ? r.labels.map((l) => (typeof l === "string" ? l : String(obj(l).name ?? ""))).filter(Boolean) : [],
    createdAt: String(r.created_at ?? ""),
    updatedAt: String(r.updated_at ?? ""),
    closedAt: str(r.closed_at),
    isPullRequest: pr !== null,
    mergedAt: pr ? str(pr.merged_at) : null,
  };
}

function toDependabot(r: Obj): DependabotAlertSummary {
  const adv = obj(r.security_advisory);
  const vuln = obj(r.security_vulnerability);
  const dep = obj(r.dependency);
  const pkg = obj(dep.package ?? vuln.package);
  return {
    number: Number(r.number),
    state: String(r.state ?? ""),
    severity: str(vuln.severity) ?? str(adv.severity),
    ghsaId: str(adv.ghsa_id),
    cveId: str(adv.cve_id),
    summary: str(adv.summary),
    packageName: str(pkg.name),
    ecosystem: str(pkg.ecosystem),
    manifestPath: str(dep.manifest_path),
    scope: str(dep.scope),
    vulnerableRange: str(vuln.vulnerable_version_range),
    patchedVersion: str(obj(vuln.first_patched_version).identifier),
    htmlUrl: String(r.html_url ?? ""),
    createdAt: String(r.created_at ?? ""),
    updatedAt: str(r.updated_at),
  };
}

function toCodeScanning(r: Obj): CodeScanningAlertSummary {
  const rule = obj(r.rule);
  const instance = obj(r.most_recent_instance);
  return {
    number: Number(r.number),
    state: String(r.state ?? ""),
    ruleId: str(rule.id),
    severity: str(rule.severity),
    securitySeverity: str(rule.security_severity_level),
    description: str(rule.description),
    tool: str(obj(r.tool).name),
    path: str(obj(instance.location).path),
    htmlUrl: String(r.html_url ?? ""),
    createdAt: String(r.created_at ?? ""),
    updatedAt: str(r.updated_at),
  };
}

function toSecretScanning(r: Obj): SecretScanningAlertSummary {
  return {
    number: Number(r.number),
    state: String(r.state ?? ""),
    secretType: str(r.secret_type),
    secretTypeDisplayName: str(r.secret_type_display_name),
    validity: str(r.validity),
    htmlUrl: String(r.html_url ?? ""),
    createdAt: String(r.created_at ?? ""),
    updatedAt: str(r.updated_at),
  };
}

function toNotification(r: Obj): GitHubNotification {
  const subject = obj(r.subject);
  return {
    id: String(r.id ?? ""),
    reason: String(r.reason ?? ""),
    unread: r.unread === true,
    updatedAt: String(r.updated_at ?? ""),
    title: String(subject.title ?? ""),
    type: String(subject.type ?? ""),
    repo: String(obj(r.repository).full_name ?? ""),
    apiUrl: str(subject.url),
  };
}

function rateLimited(err: ConnectorHttpError): boolean {
  return err.status === 429 || (err.status === 403 &&
    (err.rateLimitRemaining === 0 || Boolean(err.retryAfter) || /rate limit|abuse detection/i.test(err.bodySnippet)));
}

/** Converts a connector failure into a diagnostic suitable for the patrol report. */
export function gapFromError(area: string, err: unknown, repo?: string): CoverageGap {
  const base = repo ? { area, repo } : { area };
  if (err instanceof ConnectorHttpError) {
    let apiMessage = "";
    try {
      const m = (JSON.parse(err.bodySnippet) as { message?: unknown }).message;
      if (typeof m === "string") apiMessage = m.slice(0, 200);
    } catch {
      // snippet may be truncated or non-JSON
    }
    // A coverage gap is a stored record that plugins render into reports: worded in the installation's language.
    const suffix: Param = apiMessage ? msg("connectors.gap.apiMessage", { message: apiMessage }) : "";
    let reason: string;
    if (err.status === 401) reason = td("connectors.gap.unauthorized", { suffix });
    else if (rateLimited(err)) reason = td("connectors.gap.rateLimited", { retry: err.retryAfter ? msg("connectors.gap.retryAfter", { after: err.retryAfter }) : "", suffix });
    else if (err.status === 403) reason = td("connectors.gap.forbidden", { needs: err.acceptedPermissions ? msg("connectors.gap.needs", { permissions: err.acceptedPermissions }) : "", suffix });
    else if (err.status === 404) reason = td("connectors.gap.notFound", { suffix });
    else reason = td("connectors.gap.httpFailed", { status: err.status, suffix });
    return { ...base, status: err.status, reason };
  }
  return { ...base, reason: td("net.request.failed", { reason: errorParam(err) }) };
}

export class GitHubReadOnlyClient {
  readonly #http: Pick<ReadOnlyHttpClient, "requestJson" | "paginateRest">;
  readonly #token: string | undefined;
  readonly #byOwner: boolean | undefined;
  readonly #maxPages: number | undefined;
  readonly #apiBase: string;
  get apiBase(): string { return this.#apiBase; }
  private stopped?: CoverageGap;

  constructor(http: Pick<ReadOnlyHttpClient, "requestJson" | "paginateRest">, opts: GitHubReadOnlyClientOptions = {}) {
    this.#http = http;
    this.#token = opts.token || undefined;
    this.#byOwner = opts.byOwner;
    this.#maxPages = opts.maxPages;
    this.#apiBase = (opts.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
  }

  get fanoutStopped(): boolean { return Boolean(this.stopped); }

  get authenticated(): boolean {
    return this.#token !== undefined;
  }

  get fineGrainedPat(): boolean {
    return this.#token?.startsWith("github_pat_") ?? false;
  }

  #headers(): Record<string, string> {
    return {
      accept: "application/vnd.github+json",
      "x-github-api-version": GITHUB_API_VERSION,
    };
  }

  async #paginate<T>(path: string, map: (r: Obj) => T, signal?: AbortSignal): Promise<{ items: T[]; pages: number; truncated: boolean }> {
    const res = await this.#http.paginateRest<Obj>({
      url: `${this.#apiBase}${path}`,
      headers: this.#headers(),
      credential: this.#token ? { header: "authorization", scheme: "Bearer", value: this.#token } : undefined,
      ...(signal ? { signal } : {}),
      ...(this.#byOwner !== undefined ? { byOwner: this.#byOwner } : {}),
      ...(this.#maxPages !== undefined ? { maxPages: this.#maxPages } : {}),
    });
    return { items: res.items.map((r) => map(obj(r))), pages: res.pages, truncated: res.truncated };
  }

  #failed(area: string, err: unknown, repo?: string) {
    const gap = gapFromError(area, err, repo);
    if (err instanceof ConnectorHttpError && (rateLimited(err) || err.status === 401)) this.stopped = gap;
    return { ok: false as const, gap };
  }

  async #guarded<T>(area: string, repo: string | undefined, needsToken: boolean, run: () => Promise<{ items: T[]; pages: number; truncated: boolean }>): Promise<ConnectorResult<T>> {
    if (this.stopped) return { ok: false, gap: { ...this.stopped, area, repo } };
    if (needsToken && !this.#token) return { ok: false, gap: { area, ...(repo ? { repo } : {}), reason: td("connectors.gap.noToken") } };
    try {
      return { ok: true, ...(await run()) };
    } catch (err) {
      return this.#failed(area, err, repo);
    }
  }

  /**
   * Every repository the owner owns, minus archived repos, forks and
   * `excludeRepos` (case-insensitive `owner/name`). Fails loudly: a partial
   * repository list must never become a star baseline.
   */
  async listOwnedActiveRepos(opts: { excludeRepos?: readonly string[]; signal?: AbortSignal; owner?: string } = {}): Promise<{
    repos: GitHubRepoSummary[];
    pages: number;
    truncated: boolean;
  }> {
    let path: string;
    if (this.#token) path = "/user/repos?affiliation=owner&per_page=100&sort=full_name";
    else if (opts.owner && /^[A-Za-z0-9-]+$/.test(opts.owner)) path = `/users/${opts.owner}/repos?type=owner&per_page=100&sort=full_name`;
    else throw new LocalizedError(msg("connectors.github.ownerRequired"));
    const exclude = new Set((opts.excludeRepos ?? []).map((r) => r.trim().toLowerCase()));
    const res = await this.#paginate(path, toRepo, opts.signal);
    const repos = res.items.filter((r) => !r.archived && !r.fork && !exclude.has(r.fullName.toLowerCase()));
    return { repos, pages: res.pages, truncated: res.truncated };
  }

  /** Unread notifications updated since `sinceIso`. */
  async listNotificationsSince(sinceIso: string, signal?: AbortSignal): Promise<ConnectorResult<GitHubNotification>> {
    if (this.fineGrainedPat) {
      return { ok: false, gap: { area: "notifications", reason: td("connectors.gap.notificationsPat") } };
    }
    return this.#guarded("notifications", undefined, true, () =>
      this.#paginate(`/notifications?all=false&since=${encodeURIComponent(sinceIso)}&per_page=50`, toNotification, signal),
    );
  }

  /** Issues and pull requests updated since `sinceIso`, split by kind. */
  async listRepoIssuesAndPrsSince(
    fullName: string,
    sinceIso: string,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; issues: GitHubIssueSummary[]; pullRequests: GitHubIssueSummary[]; pages: number; truncated: boolean }
    | { ok: false; gap: CoverageGap }
  > {
    assertRepo(fullName);
    const res = await this.#guarded("issues", fullName, false, () =>
      this.#paginate(`/repos/${fullName}/issues?state=all&since=${encodeURIComponent(sinceIso)}&per_page=100`, toIssue, signal),
    );
    if (!res.ok) return res;
    return {
      ok: true,
      issues: res.items.filter((i) => !i.isPullRequest),
      pullRequests: res.items.filter((i) => i.isPullRequest),
      pages: res.pages,
      truncated: res.truncated,
    };
  }

  async listDependabotAlerts(fullName: string, signal?: AbortSignal): Promise<ConnectorResult<DependabotAlertSummary>> {
    assertRepo(fullName);
    return this.#guarded("dependabot", fullName, true, () => this.#paginate(`/repos/${fullName}/dependabot/alerts?state=open&per_page=100`, toDependabot, signal));
  }

  async listCodeScanningAlerts(fullName: string, signal?: AbortSignal): Promise<ConnectorResult<CodeScanningAlertSummary>> {
    assertRepo(fullName);
    return this.#guarded("code-scanning", fullName, true, () =>
      this.#paginate(`/repos/${fullName}/code-scanning/alerts?state=open&per_page=100`, toCodeScanning, signal),
    );
  }

  async listSecretScanningAlerts(fullName: string, signal?: AbortSignal): Promise<ConnectorResult<SecretScanningAlertSummary>> {
    assertRepo(fullName);
    return this.#guarded("secret-scanning", fullName, true, () =>
      this.#paginate(`/repos/${fullName}/secret-scanning/alerts?state=open&per_page=100`, toSecretScanning, signal),
    );
  }

  /** Reads one repository file (manifest / lockfile inspection), decoded and capped. */
  async readRepoFile(fullName: string, path: string, opts: { ref?: string; signal?: AbortSignal; maxBytes?: number } = {}): Promise<RepoFileResult> {
    assertRepo(fullName);
    if (this.stopped) return { ok: false, gap: this.stopped };
    const segments = path.split("/");
    if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0") || segments.some((s) => s === ".." || s === "." || s === "")) {
      throw new LocalizedError(msg("connectors.github.invalidPath", { path }));
    }
    const cap = Math.min(opts.maxBytes ?? REPO_FILE_MAX_BYTES, REPO_FILE_MAX_BYTES);
    const encoded = segments.map(encodeURIComponent).join("/");
    const query = opts.ref ? `?ref=${encodeURIComponent(opts.ref)}` : "";
    let res: JsonResponse<Obj>;
    try {
      res = await this.#http.requestJson<Obj>({
        url: `${this.#apiBase}/repos/${fullName}/contents/${encoded}${query}`,
        headers: this.#headers(),
        credential: this.#token ? { header: "authorization", scheme: "Bearer", value: this.#token } : undefined,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(this.#byOwner !== undefined ? { byOwner: this.#byOwner } : {}),
      });
    } catch (err) {
      return this.#failed("repo-file", err, fullName);
    }
    if (!res.ok) return this.#failed("repo-file", httpError(res), fullName);
    const body = obj(res.data);
    if (body.type !== "file") return { ok: false, gap: { area: "repo-file", repo: fullName, reason: td("connectors.gap.notAFile", { path }) } };
    const size = Number(body.size ?? 0);
    if (body.encoding !== "base64" || typeof body.content !== "string") {
      return { ok: false, gap: { area: "repo-file", repo: fullName, reason: td("connectors.gap.fileUnavailable", { size, path }) } };
    }
    const bytes = Buffer.from(body.content.replace(/\s+/g, ""), "base64");
    const truncated = bytes.byteLength > cap;
    const content = new TextDecoder("utf-8").decode(truncated ? bytes.subarray(0, cap) : bytes);
    return { ok: true, path: String(body.path ?? path), sha: String(body.sha ?? ""), size: size || bytes.byteLength, content, truncated };
  }
}
