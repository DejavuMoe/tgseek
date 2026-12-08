import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ReadOnlyHttpClient } from "../connectors";
import type { Repos } from "../db/repo";
import { DeclarativeError, DeclarativeStore } from "./store";
import {
  compareVersions, compatible, declarativePluginSchema, declarativeTemplateSchema, httpsUrl,
  marketplaceIndexSchema, marketplaceSourceSchema, MAX_MANIFEST_BYTES, type MarketplaceItem, type MarketplaceSource,
} from "./schema";

const SOURCES_KEY = "marketplace.sources";
const CACHE_MS = 15 * 60_000;
export const OFFICIAL_SOURCE: MarketplaceSource = {
  id: "official", name: "tgseek Official", builtin: true, enabled: true,
  url: "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/main/marketplace.json",
};

type SourceResult = { items: MarketplaceItem[]; fetchedAt?: number; error?: string };

export class MarketplaceService {
  private readonly cache = new Map<string, { expires: number; result: SourceResult }>();
  private readonly pending = new Map<string, Promise<SourceResult>>();

  constructor(
    private readonly settings: Pick<Repos["settings"], "get" | "set">,
    private readonly http: Pick<ReadOnlyHttpClient, "getBytes" | "assertPublicDestination">,
    private readonly store: DeclarativeStore,
  ) {}

  listSources(): MarketplaceSource[] {
    let saved: unknown = [];
    try { saved = JSON.parse(this.settings.get(SOURCES_KEY) ?? "[]"); }
    catch { /* Recover the default source when settings are corrupt. */ }
    const values = z.array(marketplaceSourceSchema).max(20).safeParse(saved).data ?? [];
    const official = values.find((source) => source.id === OFFICIAL_SOURCE.id);
    return [{ ...OFFICIAL_SOURCE, enabled: official?.enabled ?? true }, ...values.filter((source) => source.id !== OFFICIAL_SOURCE.id && !source.builtin)];
  }

  async addSource(name: string, url: string) {
    const parsed = marketplaceSourceSchema.pick({ name: true, url: true }).parse({ name, url });
    try { await this.http.assertPublicDestination(parsed.url); }
    catch { throw new DeclarativeError("Marketplace source must use a public HTTPS destination"); }
    const sources = this.listSources();
    if (sources.length >= 20) throw new DeclarativeError("Marketplace source limit reached", 409);
    if (sources.some((source) => source.url === parsed.url)) throw new DeclarativeError("Marketplace source already exists", 409);
    return this.saveSources([...sources, { ...parsed, id: `source-${randomUUID().slice(0, 12)}`, enabled: true, builtin: false }]);
  }

  setSourceEnabled(id: string, enabled: boolean) {
    const sources = this.listSources();
    this.source(id, sources);
    return this.saveSources(sources.map((source) => source.id === id ? { ...source, enabled } : source));
  }

  removeSource(id: string) {
    const sources = this.listSources();
    if (this.source(id, sources).builtin) return this.setSourceEnabled(id, false);
    const result = this.saveSources(sources.filter((source) => source.id !== id));
    this.cache.delete(id);
    return result;
  }

  cachedPluginSuggestions() {
    return this.listSources().filter((source) => source.enabled).flatMap((source) =>
      (this.cache.get(source.id)?.result.items ?? []).filter((item) => item.kind === "plugin"));
  }

  async fetchCatalog({ force = false } = {}) {
    const sources = this.listSources();
    const results = await Promise.all(sources.map(async (source) => source.enabled ? this.catalogFor(source, force) : { items: [] } as SourceResult));
    return {
      sources: sources.map((source, index) => ({
        ...source, error: results[index]?.error, fetchedAt: results[index]?.fetchedAt,
      })),
      items: sources.flatMap((source, index) => (results[index]?.items ?? []).map((item) => {
        const installed = item.kind === "plugin" ? this.store.exportPlugin(item.id) : this.store.exportTemplate(item.id);
        const installedVersion = installed?.version ?? null;
        return {
          ...item, sourceId: source.id, installedVersion,
          updateAvailable: installedVersion !== null && compareVersions(item.version, installedVersion) > 0,
          compatible: compatible(item.minCoreVersion),
        };
      })),
    };
  }

  async downloadManifest(url: string): Promise<unknown> { return this.parse(await this.download(url)); }

  async installFromMarketplace(sourceId: string, itemId: string, enable?: boolean) {
    const source = this.source(sourceId);
    if (!source.enabled) throw new DeclarativeError("Marketplace source is disabled", 409);
    const { items, error } = await this.catalogFor(source, false);
    if (error) throw new DeclarativeError(error, 502);
    const item = items.find((item) => item.id === itemId);
    if (!item) throw new DeclarativeError("Marketplace item not found", 404);
    if (!compatible(item.minCoreVersion)) throw new DeclarativeError("Item requires a newer core version", 409);
    const bytes = await this.download(item.manifestUrl);
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (sha256 !== item.sha256.toLowerCase()) throw new DeclarativeError("Marketplace manifest SHA-256 mismatch", 422);
    const raw = this.parse(bytes);
    const manifest = item.kind === "plugin" ? declarativePluginSchema.parse(raw) : declarativeTemplateSchema.parse(raw);
    if (manifest.id !== item.id || manifest.version !== item.version || manifest.risk !== item.risk) {
      throw new DeclarativeError("Marketplace manifest metadata differs from the catalog", 422);
    }
    if (!this.source(sourceId).enabled) throw new DeclarativeError("Marketplace source is disabled", 409);
    if (manifest.kind === "plugin") await this.store.installPlugin(manifest, enable);
    else await this.store.installTemplate(manifest);
    return { kind: manifest.kind, id: manifest.id, version: manifest.version };
  }

  private source(id: string, sources = this.listSources()): MarketplaceSource {
    const source = sources.find((source) => source.id === id);
    if (!source) throw new DeclarativeError("Marketplace source not found", 404);
    return source;
  }

  private saveSources(sources: MarketplaceSource[]) {
    this.settings.set(SOURCES_KEY, JSON.stringify(sources));
    return sources;
  }

  private catalogFor(source: MarketplaceSource, force: boolean): Promise<SourceResult> {
    const cached = this.cache.get(source.id);
    if (!force && cached && cached.expires > Date.now()) return Promise.resolve(cached.result);
    const pending = this.pending.get(source.id);
    if (pending) return pending;
    const request = (async (): Promise<SourceResult> => {
      let result: SourceResult;
      try {
        const index = marketplaceIndexSchema.parse(this.parse(await this.download(source.url)));
        result = { items: index.items, fetchedAt: Date.now() };
      } catch {
        result = { items: [], error: "Could not load a valid marketplace index" };
      }
      if (this.listSources().some((item) => item.id === source.id)) {
        this.cache.set(source.id, { expires: Date.now() + CACHE_MS, result });
      }
      return result;
    })().finally(() => this.pending.delete(source.id));
    this.pending.set(source.id, request);
    return request;
  }

  private async download(url: string): Promise<Uint8Array> {
    const target = httpsUrl.parse(url);
    let response;
    try {
      response = await this.http.getBytes({ url: target, headers: { accept: "application/json" }, maxBytes: MAX_MANIFEST_BYTES, byOwner: true, httpsOnly: true });
    } catch { throw new DeclarativeError("Could not download from the marketplace destination", 502); }
    if (!response.ok) throw new DeclarativeError(`Marketplace destination returned HTTP ${response.status}`, 502);
    return response.bytes;
  }

  private parse(bytes: Uint8Array): unknown {
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new DeclarativeError("Download is not valid UTF-8 JSON"); }
  }
}
