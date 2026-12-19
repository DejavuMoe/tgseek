import { LocalizedError, msg, td } from "../i18n";
import { type CoverageGap, GITHUB_API_BASE, GITHUB_API_VERSION, gapFromError } from "./github";
import { CONNECTOR_TIMEOUT_MS, httpError, type ReadOnlyHttpClient, waitForConnector } from "./http-ro";
import type {
  AdvisoryLookupResult,
  AffectedPackage,
  GhsaAdvisory,
  KevEntry,
  KevLookup,
  NvdCve,
  OsvVulnerability,
  SourceResult,
  SourceStatus,
} from "../sdk/contract/connectors";

/**
 * Read-only security advisory lookup (§12.3.4 impact triage): GitHub Advisory
 * Database (GHSA), OSV, NVD and the CISA KEV catalog. Every source reports its
 * own outcome so a failed lookup is a coverage gap, not "no advisory".
 */

export const OSV_API_BASE = "https://api.osv.dev";
export const NVD_API_BASE = "https://services.nvd.nist.gov";
export const CISA_KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
export const KEV_CACHE_MS = 6 * 60 * 60 * 1000;
const KEV_MAX_BYTES = 32 * 1024 * 1024;
const MAX_NVD_REQUESTS = 5;

export const GHSA_RE = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/i;
export const CVE_RE = /^CVE-\d{4}-\d{4,}$/i;
const OSV_ID_RE = /^[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9._:-]+$/;

export type {
  AdvisoryLookupResult,
  AffectedPackage,
  GhsaAdvisory,
  KevEntry,
  KevLookup,
  NvdCve,
  OsvVulnerability,
  SourceResult,
  SourceStatus,
} from "../sdk/contract/connectors";

export interface AdvisoryLookupClientOptions {
  githubToken?: string;
  githubApiBase?: string;
  osvApiBase?: string;
  nvdApiBase?: string;
  kevUrl?: string;
  byOwner?: boolean;
  /** Clock for the KEV cache (tests). */
  now?: () => number;
}

type Obj = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const trimBase = (s: string) => s.replace(/\/+$/, "");
const uniq = (xs: Array<string | null | undefined>) => [...new Set(xs.filter((x): x is string => !!x))];

function parseGhsa(r: Obj): GhsaAdvisory {
  const cvss = obj(r.cvss);
  const v3 = obj(obj(r.cvss_severities).cvss_v3);
  return {
    ghsaId: String(r.ghsa_id ?? ""),
    cveId: str(r.cve_id),
    summary: String(r.summary ?? ""),
    severity: str(r.severity),
    cvssScore: num(cvss.score) ?? num(v3.score),
    publishedAt: str(r.published_at),
    updatedAt: str(r.updated_at),
    withdrawnAt: str(r.withdrawn_at),
    htmlUrl: str(r.html_url),
    references: arr(r.references).map((x) => (typeof x === "string" ? x : String(obj(x).url ?? ""))).filter(Boolean),
    affected: arr(r.vulnerabilities).map((x) => {
      const v = obj(x);
      const pkg = obj(v.package);
      return {
        ecosystem: str(pkg.ecosystem),
        name: str(pkg.name),
        vulnerableRange: str(v.vulnerable_version_range),
        patched: str(v.first_patched_version) ?? str(obj(v.first_patched_version).identifier),
      };
    }),
  };
}

function parseOsv(r: Obj): OsvVulnerability {
  const details = str(r.details);
  return {
    id: String(r.id ?? ""),
    aliases: arr(r.aliases).filter((x): x is string => typeof x === "string"),
    summary: str(r.summary),
    details: details && details.length > 4000 ? `${details.slice(0, 4000)}…` : details,
    published: str(r.published),
    modified: str(r.modified),
    withdrawn: str(r.withdrawn),
    severity: arr(r.severity).map((x) => ({ type: String(obj(x).type ?? ""), score: String(obj(x).score ?? "") })),
    affected: arr(r.affected).map((x) => {
      const a = obj(x);
      const pkg = obj(a.package);
      return {
        ecosystem: str(pkg.ecosystem),
        name: str(pkg.name),
        ranges: arr(a.ranges).map((rg) => ({
          type: String(obj(rg).type ?? ""),
          events: arr(obj(rg).events).map((e) => Object.fromEntries(Object.entries(obj(e)).map(([k, v]) => [k, String(v)]))),
        })),
        versions: arr(a.versions).filter((v): v is string => typeof v === "string").slice(0, 200),
      };
    }),
    references: arr(r.references).map((x) => String(obj(x).url ?? "")).filter(Boolean),
  };
}

function parseNvd(item: Obj): NvdCve {
  const cve = obj(item.cve);
  const metrics = obj(cve.metrics);
  const metric = obj(arr(metrics.cvssMetricV40)[0] ?? arr(metrics.cvssMetricV31)[0] ?? arr(metrics.cvssMetricV30)[0] ?? arr(metrics.cvssMetricV2)[0]);
  const data = obj(metric.cvssData);
  const desc = arr(cve.descriptions).map(obj).find((d) => d.lang === "en") ?? obj(arr(cve.descriptions)[0]);
  return {
    cveId: String(cve.id ?? ""),
    description: str(desc.value),
    baseScore: num(data.baseScore),
    baseSeverity: str(data.baseSeverity) ?? str(metric.baseSeverity),
    vectorString: str(data.vectorString),
    published: str(cve.published),
    lastModified: str(cve.lastModified),
    vulnStatus: str(cve.vulnStatus),
    references: arr(cve.references).map((x) => String(obj(x).url ?? "")).filter(Boolean),
  };
}

function parseKevEntry(r: Obj): KevEntry {
  return {
    cveId: String(r.cveID ?? "").toUpperCase(),
    vendorProject: String(r.vendorProject ?? ""),
    product: String(r.product ?? ""),
    vulnerabilityName: String(r.vulnerabilityName ?? ""),
    dateAdded: String(r.dateAdded ?? ""),
    dueDate: str(r.dueDate),
    knownRansomwareCampaignUse: str(r.knownRansomwareCampaignUse),
    shortDescription: str(r.shortDescription),
    requiredAction: str(r.requiredAction),
  };
}

export class AdvisoryLookupClient {
  readonly #http: Pick<ReadOnlyHttpClient, "requestJson">;
  readonly #githubToken: string | undefined;
  readonly #githubApiBase: string;
  readonly #osvApiBase: string;
  readonly #nvdApiBase: string;
  readonly #kevUrl: string;
  readonly #byOwner: boolean | undefined;
  readonly #now: () => number;
  #kev: { fetchedAt: number; entries: Map<string, KevEntry> } | null = null;
  #kevInflight: Promise<Map<string, KevEntry>> | null = null;

  constructor(http: Pick<ReadOnlyHttpClient, "requestJson">, opts: AdvisoryLookupClientOptions = {}) {
    this.#http = http;
    this.#githubToken = opts.githubToken || undefined;
    this.#githubApiBase = trimBase(opts.githubApiBase ?? GITHUB_API_BASE);
    this.#osvApiBase = trimBase(opts.osvApiBase ?? OSV_API_BASE);
    this.#nvdApiBase = trimBase(opts.nvdApiBase ?? NVD_API_BASE);
    this.#kevUrl = opts.kevUrl ?? CISA_KEV_URL;
    this.#byOwner = opts.byOwner;
    this.#now = opts.now ?? Date.now;
  }

  async #get<T>(area: string, url: string, headers: Record<string, string>, signal?: AbortSignal, maxBytes?: number): Promise<SourceResult<T>> {
    try {
      const res = await this.#http.requestJson<T>({
        url,
        headers,
        credential: area === "ghsa" && this.#githubToken ? { header: "authorization", scheme: "Bearer", value: this.#githubToken } : undefined,
        ...(signal ? { signal } : {}),
        ...(this.#byOwner !== undefined ? { byOwner: this.#byOwner } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      });
      if (!res.ok) {
        if (res.status === 404) return { ok: false, gap: { area, status: 404, reason: td("connectors.gap.notListed") } };
        return { ok: false, gap: gapFromError(area, httpError(res)) };
      }
      if (res.data === null) return { ok: false, gap: { area, reason: td("connectors.gap.emptyResponse") } };
      return { ok: true, data: res.data };
    } catch (err) {
      return { ok: false, gap: gapFromError(area, err) };
    }
  }

  /** GitHub Advisory Database entry. */
  async lookupGhsa(ghsaId: string, signal?: AbortSignal): Promise<SourceResult<GhsaAdvisory>> {
    if (!GHSA_RE.test(ghsaId)) return { ok: false, gap: { area: "ghsa", reason: td("connectors.gap.invalidGhsa", { id: ghsaId }) } };
    const id = `GHSA${ghsaId.slice(4).toLowerCase()}`;
    const res = await this.#get<Obj>(
      "ghsa",
      `${this.#githubApiBase}/advisories/${id}`,
      {
        accept: "application/vnd.github+json",
        "x-github-api-version": GITHUB_API_VERSION,
      },
      signal,
    );
    return res.ok ? { ok: true, data: parseGhsa(obj(res.data)) } : res;
  }

  /** OSV entry by any OSV id (GHSA-*, CVE-*, PYSEC-*, RUSTSEC-*, GO-*, …). */
  async lookupOsv(id: string, signal?: AbortSignal): Promise<SourceResult<OsvVulnerability>> {
    if (!OSV_ID_RE.test(id)) return { ok: false, gap: { area: "osv", reason: td("connectors.gap.invalidVulnId", { id }) } };
    const res = await this.#get<Obj>("osv", `${this.#osvApiBase}/v1/vulns/${encodeURIComponent(id)}`, {}, signal);
    return res.ok ? { ok: true, data: parseOsv(obj(res.data)) } : res;
  }

  /** NVD CVE record (API 2.0). */
  async lookupNvd(cveId: string, signal?: AbortSignal): Promise<SourceResult<NvdCve>> {
    if (!CVE_RE.test(cveId)) return { ok: false, gap: { area: "nvd", reason: td("connectors.gap.invalidCve", { id: cveId }) } };
    const id = cveId.toUpperCase();
    const res = await this.#get<Obj>("nvd", `${this.#nvdApiBase}/rest/json/cves/2.0?cveId=${encodeURIComponent(id)}`, {}, signal);
    if (!res.ok) return { ok: false, gap: { ...res.gap, area: "nvd" } };
    const first = arr(obj(res.data).vulnerabilities)[0];
    if (!first) return { ok: false, gap: { area: "nvd", status: 404, reason: td("connectors.gap.notListed") } };
    return { ok: true, data: parseNvd(obj(first)) };
  }

  async #kevCatalog(): Promise<Map<string, KevEntry>> {
    if (this.#kev && this.#now() - this.#kev.fetchedAt < KEV_CACHE_MS) return this.#kev.entries;
    if (!this.#kevInflight) {
      this.#kevInflight = (async () => {
        const res = await this.#http.requestJson<Obj>({
          url: this.#kevUrl,
          signal: AbortSignal.timeout(CONNECTOR_TIMEOUT_MS),
          ...(this.#byOwner !== undefined ? { byOwner: this.#byOwner } : {}),
          maxBytes: KEV_MAX_BYTES,
        });
        if (!res.ok) throw httpError(res);
        const list = obj(res.data).vulnerabilities;
        if (!Array.isArray(list)) throw new LocalizedError(msg("connectors.advisory.kevInvalid"));
        const entries = new Map<string, KevEntry>();
        for (const raw of list) {
          const e = parseKevEntry(obj(raw));
          if (e.cveId) entries.set(e.cveId, e);
        }
        this.#kev = { fetchedAt: this.#now(), entries };
        return entries;
      })().finally(() => {
        this.#kevInflight = null;
      });
    }
    return this.#kevInflight;
  }

  async #kevEntries(ids: string[], signal?: AbortSignal): Promise<SourceResult<KevEntry[]>> {
    try {
      const catalog = await (signal ? waitForConnector(signal, () => this.#kevCatalog()) : this.#kevCatalog());
      const entries: KevEntry[] = [];
      for (const id of ids) {
        const entry = catalog.get(id);
        if (entry) entries.push(entry);
      }
      return { ok: true, data: entries };
    } catch (err) {
      return { ok: false, gap: gapFromError("cisa-kev", err) };
    }
  }

  /** Whether the CVE is in CISA's Known Exploited Vulnerabilities catalog (cached 6 h). */
  async isInCisaKev(cveId: string, signal?: AbortSignal): Promise<KevLookup> {
    if (!CVE_RE.test(cveId)) return { inKev: false, gap: { area: "cisa-kev", reason: td("connectors.gap.invalidCve", { id: cveId }) } };
    const result = await this.#kevEntries([cveId.toUpperCase()], signal);
    if (!result.ok) return { inKev: false, gap: result.gap };
    const entry = result.data[0];
    return entry ? { inKev: true, entry } : { inKev: false };
  }

  /**
   * Cross-checks one advisory id against every applicable source: GHSA ids hit
   * GHSA + OSV, then KEV + NVD for each CVE alias; CVE ids hit OSV + NVD + KEV
   * and GHSA for a GHSA alias; other ids (PYSEC, RUSTSEC, GO, …) go to OSV first.
   */
  async lookupAdvisory(rawId: string, signal?: AbortSignal): Promise<AdvisoryLookupResult> {
    const trimmed = rawId.trim();
    const upper = trimmed.toUpperCase();
    const isGhsa = GHSA_RE.test(trimmed);
    const isCve = CVE_RE.test(trimmed);
    const id = isGhsa ? `GHSA${trimmed.slice(4).toLowerCase()}` : isCve ? upper : trimmed;
    const gaps: CoverageGap[] = [];
    const sources: AdvisoryLookupResult["sources"] = { ghsa: "skipped", osv: "skipped", nvd: "skipped", kev: "skipped" };
    const status = <T>(r: SourceResult<T>): SourceStatus => (r.ok ? "ok" : r.gap.status === 404 ? "not_found" : "error");
    const note = <T>(r: SourceResult<T>, sourceId = id) => {
      if (!r.ok) gaps.push({ ...r.gap, reason: td("connectors.gap.withId", { id: sourceId, reason: r.gap.reason }) });
    };

    let ghsa: GhsaAdvisory | undefined;
    let osv: OsvVulnerability | undefined;
    if (isGhsa) {
      const [g, o] = await Promise.all([this.lookupGhsa(id, signal), this.lookupOsv(id, signal)]);
      sources.ghsa = status(g);
      sources.osv = status(o);
      note(g);
      note(o);
      if (g.ok) ghsa = g.data;
      if (o.ok) osv = o.data;
    } else {
      const o = await this.lookupOsv(id, signal);
      sources.osv = status(o);
      note(o);
      if (o.ok) osv = o.data;
    }

    const osvIds = uniq([...(osv?.aliases ?? []), osv?.id].map((a) => a?.trim()));
    const ghsaAlias = !isGhsa ? osvIds.find((a) => GHSA_RE.test(a)) : undefined;
    if (ghsaAlias) {
      const ghsaLate = await this.lookupGhsa(ghsaAlias, signal);
      sources.ghsa = status(ghsaLate);
      note(ghsaLate, ghsaAlias);
      if (ghsaLate.ok) ghsa = ghsaLate.data;
    }

    const aliases = uniq([...osvIds, ghsa?.ghsaId?.trim(), ghsa?.cveId?.trim()]
      .map((a) => a && CVE_RE.test(a) ? a.toUpperCase() : a))
      .filter((a) => a.toUpperCase() !== upper);
    const cveIds = uniq([id, ghsa?.cveId?.trim().toUpperCase(), ...aliases]).filter((a) => CVE_RE.test(a));
    const nvd: NvdCve[] = [];
    let kevEntries: KevEntry[] = [];
    let inKev: boolean | null = null;
    if (cveIds.length) {
      const queried = cveIds.slice(0, MAX_NVD_REQUESTS);
      const [nvdResults, kev] = await Promise.all([
        Promise.all(queried.map((c) => this.lookupNvd(c, signal))),
        this.#kevEntries(cveIds, signal),
      ]);
      const skipped = cveIds.slice(queried.length);
      if (skipped.length) {
        gaps.push({
          area: "nvd",
          reason: td("connectors.gap.withId", { id: skipped.join(", "), reason: `NVD request limit (${MAX_NVD_REQUESTS})` }),
          coverage: [{ check: "nvd", checked: queried.length, requested: cveIds.length }],
        });
      }
      const statuses = nvdResults.map(status);
      const incomplete = skipped.length > 0 || statuses.includes("error");
      sources.nvd = incomplete ? "error" : statuses.includes("ok") ? "ok" : "not_found";
      for (const [index, r] of nvdResults.entries()) {
        note(r, queried[index]);
        if (r.ok) nvd.push(r.data);
      }
      sources.kev = kev.ok ? "ok" : "error";
      note(kev);
      if (kev.ok) {
        kevEntries = kev.data;
        inKev = kevEntries.length ? true : incomplete ? null : false;
      }
    }

    const firstNvd = nvd[0];
    return {
      id,
      ghsaId: ghsa?.ghsaId ?? (isGhsa ? id : (ghsaAlias ?? null)),
      cveIds,
      aliases,
      summary: ghsa?.summary || osv?.summary || firstNvd?.description || null,
      severity: (ghsa?.severity ?? firstNvd?.baseSeverity ?? null)?.toLowerCase() ?? null,
      cvssScore: ghsa?.cvssScore ?? firstNvd?.baseScore ?? null,
      publishedAt: ghsa?.publishedAt ?? osv?.published ?? firstNvd?.published ?? null,
      withdrawn: Boolean(ghsa?.withdrawnAt || osv?.withdrawn),
      inKev,
      kevEntries,
      affected: ghsa?.affected.length
        ? ghsa.affected
        : (osv?.affected ?? []).map((a) => ({ ecosystem: a.ecosystem, name: a.name, vulnerableRange: null, patched: fixedVersion(a.ranges) })),
      references: uniq([ghsa?.htmlUrl, ...(ghsa?.references ?? []), ...(osv?.references ?? [])]).slice(0, 30),
      sources,
      gaps,
      ...(ghsa ? { ghsa } : {}),
      ...(osv ? { osv } : {}),
      ...(nvd.length ? { nvd } : {}),
    };
  }
}

function fixedVersion(ranges: OsvVulnerability["affected"][number]["ranges"]): string | null {
  for (const r of ranges) for (const e of r.events) if (e.fixed) return e.fixed;
  return null;
}
