/**
 * Knowledge-base sources (v0.6.4, PL-1 and PL-7): places a plugin's importer
 * pulls documents from on a schedule.
 *
 * The plugin only fetches. It returns documents; the core decides everything
 * else here: where they go (the folder the operator bound, nothing outside
 * it), whether one changed (a hash of what the source delivered), how it is
 * converted, checked and indexed (`KbImporter`, the same path as an upload),
 * and when a document that is gone from the source is removed (only when the
 * importer says its list was complete). A document that carries a stored
 * secret is refused like any other import.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Repos } from "../db/repo";
import type { KbSource, KbSourceStats } from "../db/repo/kb-sources";
import { redact, type Logger } from "../logger";
import { KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import { PLUGIN_ID_RE } from "../plugins/ids";
import { GLOBAL_SCOPE_KEY, parseScopeKey } from "../scope";
import type { PluginKbFetchResult } from "../sdk/types";
import type { TaskTracker } from "../util/tasks";
import { KbImportError, type KbImporter } from "./import";

/** A source is pulled at most this often. */
export const KB_SYNC_MIN_INTERVAL_MIN = 15;
export const KB_SYNC_MAX_INTERVAL_MIN = 7 * 24 * 60;
export const KB_SYNC_DEFAULT_INTERVAL_MIN = 360;
/** Documents one run takes from a source; more are left for a source that is split up. */
export const KB_SYNC_MAX_DOCS = 500;
/** Longest one run may take, the plugin's fetch included. */
export const KB_SYNC_RUN_TIMEOUT_MS = 10 * 60_000;
export const KB_SYNC_TICK_MS = 60_000;
export const KB_SYNC_MAX_SOURCES = 50;
/** Sources pulled at the same time. */
const MAX_PARALLEL_RUNS = 2;
/** Every synced document lives under this folder of its collection. */
export const KB_SOURCE_ROOT = "sources";
export const KB_SOURCE_FOLDER_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const IMPORTER_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_NOTES = 5;
const MAX_DEPTH = 6;
const FORMATS = { markdown: { ext: "md", mime: "text/markdown" }, html: { ext: "html", mime: "text/html" }, text: { ext: "txt", mime: "text/plain" } } as const;

export class KbSyncError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** An importer as the plugin runtime hands it over: the plugin's own code is behind `fetch`. */
export interface KbImporterRegistration {
  pluginId: string;
  id: string;
  name: string;
  description?: string;
  /** Settings of one source. */
  sourceSchema: z.ZodType;
  fetch(config: unknown, run: { signal: AbortSignal; previous: ReadonlyMap<string, string> }): Promise<PluginKbFetchResult>;
}

export interface KbImporterView {
  pluginId: string;
  id: string;
  name: string;
  description: string;
  /** JSON Schema of the source settings; the console renders a form from it. */
  schema: Record<string, unknown>;
}

export interface KbSourceView extends KbSource {
  /** The importer's plugin is running. */
  available: boolean;
  running: boolean;
  documents: number;
  /** When the next scheduled pull is due; null while the source is off or its importer is unavailable. */
  nextRunAt: number | null;
}

export interface KbSourceInput {
  pluginId: string;
  importerId: string;
  name: string;
  scopeKey: string;
  folder: string;
  config: Record<string, unknown>;
  intervalMinutes?: number;
  enabled?: boolean;
  createdBy: string;
}

export interface KbSyncDeps {
  repos: Pick<Repos, "kbSources" | "kb">;
  importer: Pick<KbImporter, "importFile">;
  files: Pick<KnowledgeBase, "remove">;
  tasks: TaskTracker;
  log: Logger;
  signal?: AbortSignal;
  now?: () => number;
}

const importerKey = (pluginId: string, id: string) => `${pluginId}/${id}`;

/**
 * The path of a document inside its source folder: every segment reduced to
 * letters, digits, `.`, `_` and `-`, at most six levels, always ending in
 * `.md`. Null for a path that names nothing or tries to leave the folder.
 */
export function sourceDocPath(folder: string, raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 400) return null;
  const parts = raw.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.length > MAX_DEPTH || parts.includes("..")) return null;
  const clean: string[] = [];
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const stem = last ? part.replace(/\.(md|markdown|html?|txt)$/i, "") : part;
    const segment = Array.from(stem.normalize("NFC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, "")).slice(0, 80).join("");
    if (!segment) return null;
    clean.push(last ? `${segment}.md` : segment);
  }
  return `${KB_SOURCE_ROOT}/${folder}/${clean.join("/")}`;
}

export class KbSyncService {
  private readonly importers = new Map<string, KbImporterRegistration>();
  private readonly running = new Map<number, Promise<KbSourceStats>>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: KbSyncDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---------------------------------------------------------------- importers

  /** Offers a plugin's importer to the operator. Returns a disposer; sources of a gone importer simply wait. */
  registerImporter(registration: KbImporterRegistration): () => void {
    const where = `plugin ${registration.pluginId}: knowledge-base importer ${String(registration.id)}`;
    if (!PLUGIN_ID_RE.test(registration.pluginId) || typeof registration.id !== "string" || !IMPORTER_ID_RE.test(registration.id)) throw new Error(`${where}: invalid id`);
    if (typeof registration.name !== "string" || !registration.name.trim()) throw new Error(`${where}: a name is required`);
    if (typeof registration.sourceSchema?.safeParse !== "function" || typeof registration.fetch !== "function") throw new Error(`${where}: sourceSchema and fetch are required`);
    const key = importerKey(registration.pluginId, registration.id);
    if (this.importers.has(key)) throw new Error(`${where}: registered twice`);
    this.importers.set(key, registration);
    return () => {
      if (this.importers.get(key) === registration) this.importers.delete(key);
    };
  }

  importerViews(): KbImporterView[] {
    return [...this.importers.values()]
      .map((r) => {
        let schema: Record<string, unknown> = { type: "object", properties: {} };
        try {
          schema = z.toJSONSchema(r.sourceSchema, { target: "draft-07", io: "input", unrepresentable: "any" }) as Record<string, unknown>;
        } catch {
          // A schema that cannot be described still validates; the console then offers a JSON field.
        }
        return { pluginId: r.pluginId, id: r.id, name: r.name.trim().slice(0, 80), description: (r.description ?? "").trim().slice(0, 400), schema };
      })
      .sort((a, b) => importerKey(a.pluginId, a.id).localeCompare(importerKey(b.pluginId, b.id)));
  }

  // ---------------------------------------------------------------- sources

  private view(source: KbSource): KbSourceView {
    const available = this.importers.has(importerKey(source.pluginId, source.importerId));
    return {
      ...source,
      available,
      running: this.running.has(source.id),
      documents: this.deps.repos.kbSources.docs(source.id).length,
      nextRunAt: source.enabled && available ? (source.lastRunAt ?? this.now() - source.intervalMinutes * 60_000) + source.intervalMinutes * 60_000 : null,
    };
  }

  list(): KbSourceView[] {
    return this.deps.repos.kbSources.list().map((source) => this.view(source));
  }

  get(id: number): KbSourceView | null {
    const source = this.deps.repos.kbSources.get(id);
    return source ? this.view(source) : null;
  }

  private interval(minutes: number | undefined): number {
    const n = minutes ?? KB_SYNC_DEFAULT_INTERVAL_MIN;
    if (!Number.isInteger(n) || n < KB_SYNC_MIN_INTERVAL_MIN || n > KB_SYNC_MAX_INTERVAL_MIN) {
      throw new KbSyncError("KB_SOURCE_INTERVAL", `A source is pulled every ${KB_SYNC_MIN_INTERVAL_MIN} minutes to 7 days.`);
    }
    return n;
  }

  /** The settings of a source as its importer accepts them; unknown importers cannot be configured. */
  private settings(pluginId: string, importerId: string, config: unknown): Record<string, unknown> {
    const registration = this.importers.get(importerKey(pluginId, importerId));
    if (!registration) throw new KbSyncError("KB_IMPORTER_UNAVAILABLE", "This importer is not available: its plugin is not running.", 409);
    const parsed = registration.sourceSchema.safeParse(config ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new KbSyncError("KB_SOURCE_CONFIG", `Invalid source settings: ${issue ? `${issue.path.join(".") || "settings"}: ${issue.message}` : "check the fields"}`);
    }
    // The operator's own input is stored (defaults are applied again on every run), bounded in size.
    const raw = config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
    if (JSON.stringify(raw).length > 16_000) throw new KbSyncError("KB_SOURCE_CONFIG", "The source settings are too large.");
    return raw;
  }

  create(input: KbSourceInput): KbSourceView {
    const { kbSources } = this.deps.repos;
    const name = typeof input.name === "string" ? input.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (!name) throw new KbSyncError("KB_SOURCE_NAME", "A source needs a name.");
    if (typeof input.folder !== "string" || !KB_SOURCE_FOLDER_RE.test(input.folder)) {
      throw new KbSyncError("KB_SOURCE_FOLDER", "The folder may hold lower-case letters, digits and dashes (at most 48 characters).");
    }
    if (input.scopeKey !== GLOBAL_SCOPE_KEY && !parseScopeKey(input.scopeKey)) throw new KbSyncError("KB_SCOPE", "Choose the shared knowledge base or one conversation.");
    if (kbSources.list().length >= KB_SYNC_MAX_SOURCES) throw new KbSyncError("KB_SOURCE_LIMIT", `At most ${KB_SYNC_MAX_SOURCES} sources can be set up.`, 409);
    if (kbSources.findByFolder(input.scopeKey, input.folder)) throw new KbSyncError("KB_SOURCE_FOLDER_TAKEN", "Another source already fills this folder.", 409);
    const config = this.settings(input.pluginId, input.importerId, input.config);
    const source = kbSources.create({
      pluginId: input.pluginId,
      importerId: input.importerId,
      name,
      scopeKey: input.scopeKey,
      folder: input.folder,
      config,
      intervalMinutes: this.interval(input.intervalMinutes),
      enabled: input.enabled ?? true,
      createdBy: input.createdBy,
    });
    return this.view(source);
  }

  update(id: number, patch: { name?: string; config?: Record<string, unknown>; intervalMinutes?: number; enabled?: boolean }): KbSourceView {
    const { kbSources } = this.deps.repos;
    const current = kbSources.get(id);
    if (!current) throw new KbSyncError("KB_SOURCE_NOT_FOUND", "This source does not exist.", 404);
    const next: Parameters<typeof kbSources.update>[1] = {};
    if (patch.name !== undefined) {
      const name = patch.name.replace(/\s+/g, " ").trim().slice(0, 80);
      if (!name) throw new KbSyncError("KB_SOURCE_NAME", "A source needs a name.");
      next.name = name;
    }
    if (patch.config !== undefined) next.config = this.settings(current.pluginId, current.importerId, patch.config);
    if (patch.intervalMinutes !== undefined) next.intervalMinutes = this.interval(patch.intervalMinutes);
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    return this.view(kbSources.update(id, next)!);
  }

  /** Removes a source; with `deleteDocuments` the documents it delivered leave the knowledge base too. */
  async remove(id: number, options: { deleteDocuments?: boolean } = {}): Promise<{ removed: true; documents: number }> {
    const { kbSources } = this.deps.repos;
    const source = kbSources.get(id);
    if (!source) throw new KbSyncError("KB_SOURCE_NOT_FOUND", "This source does not exist.", 404);
    await this.running.get(id)?.catch(() => undefined);
    let documents = 0;
    if (options.deleteDocuments) {
      for (const doc of kbSources.docs(id)) if (this.removeFile(source.scopeKey, doc.kbPath)) documents++;
    }
    kbSources.delete(id);
    return { removed: true, documents };
  }

  private removeFile(scopeKey: string, path: string): boolean {
    try {
      this.deps.files.remove(scopeKey, path);
      return true;
    } catch (err) {
      if (!(err instanceof KnowledgeBaseError)) this.deps.log.warn("removing a synced document failed", { scopeKey, path, err });
      return false;
    }
  }

  // ---------------------------------------------------------------- runs

  /** Pulls one source now. A pull that is already under way is joined, not started twice. */
  run(id: number): Promise<KbSourceStats> {
    const active = this.running.get(id);
    if (active) return active;
    const run = this.pull(id).finally(() => {
      if (this.running.get(id) === run) this.running.delete(id);
    });
    this.running.set(id, run);
    return run;
  }

  private async pull(id: number): Promise<KbSourceStats> {
    const { kbSources, kb } = this.deps.repos;
    const source = kbSources.get(id);
    if (!source) throw new KbSyncError("KB_SOURCE_NOT_FOUND", "This source does not exist.", 404);
    const at = this.now();
    const stats: KbSourceStats = { added: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, notes: [] };
    const note = (text: string) => {
      // A note may quote a path the importer made up: it is stored and shown, so it is masked like any other text.
      if (stats.notes.length < MAX_NOTES) stats.notes.push(redact(text).slice(0, 200));
    };
    try {
      const registration = this.importers.get(importerKey(source.pluginId, source.importerId));
      if (!registration) throw new KbSyncError("KB_IMPORTER_UNAVAILABLE", "This importer is not available: its plugin is not running.", 409);
      const parsed = registration.sourceSchema.safeParse(source.config);
      if (!parsed.success) throw new KbSyncError("KB_SOURCE_CONFIG", "The stored source settings are no longer valid for this importer; edit the source.");
      const previous = new Map(kbSources.docs(id).map((doc) => [doc.path, doc]));
      const timeout = AbortSignal.timeout(KB_SYNC_RUN_TIMEOUT_MS);
      const signal = this.deps.signal ? AbortSignal.any([timeout, this.deps.signal]) : timeout;
      // Already stopping: an `abort` listener added now would never fire.
      if (signal.aborted) throw new KbSyncError("KB_SOURCE_TIMEOUT", "The run was stopped.", 504);
      const result = await Promise.race([
        registration.fetch(parsed.data, { signal, previous: new Map([...previous].map(([path, doc]) => [path, doc.contentHash])) }),
        new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new KbSyncError("KB_SOURCE_TIMEOUT", "The source did not answer in time.", 504)), { once: true })),
      ]);
      if (!result || !Array.isArray(result.documents)) throw new KbSyncError("KB_SOURCE_RESULT", "The importer returned no list of documents.", 502);
      let complete = result.complete === true;
      let documents = result.documents;
      if (documents.length > KB_SYNC_MAX_DOCS) {
        note(`the source delivered ${documents.length} documents; only the first ${KB_SYNC_MAX_DOCS} were taken`);
        documents = documents.slice(0, KB_SYNC_MAX_DOCS);
        // What was cut off still exists at the source: nothing may be removed on this list.
        complete = false;
      }
      const seen = new Set<string>();
      const taken = new Set<string>();
      for (const doc of documents) {
        if (signal.aborted) throw new KbSyncError("KB_SOURCE_TIMEOUT", "The run was stopped.", 504);
        const rawPath = typeof doc?.path === "string" ? doc.path : "";
        const kbPath = sourceDocPath(source.folder, rawPath);
        const format = doc?.format ?? "markdown";
        if (!kbPath || typeof doc.content !== "string" || !(format in FORMATS)) {
          stats.skipped++;
          note(`${rawPath || "(no path)"}: not a usable document`);
          continue;
        }
        // The source still has it, whatever happens to this copy.
        seen.add(rawPath);
        if (taken.has(kbPath)) {
          stats.skipped++;
          note(`${rawPath}: another document of this run has the same path`);
          continue;
        }
        taken.add(kbPath);
        const title = typeof doc.title === "string" ? doc.title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
        const sourceUrl = typeof doc.sourceUrl === "string" && /^https?:\/\//i.test(doc.sourceUrl) ? doc.sourceUrl.slice(0, 2048) : "";
        const hash = createHash("sha256").update(`${format}\n${title}\n${sourceUrl}\n${doc.content}`).digest("hex");
        const before = previous.get(rawPath);
        if (before && before.hash === hash && before.kbPath === kbPath && kb.getDocument(source.scopeKey, kbPath)) {
          stats.unchanged++;
          continue;
        }
        try {
          const { ext, mime } = FORMATS[format as keyof typeof FORMATS];
          const imported = await this.deps.importer.importFile({
            scopeKey: source.scopeKey,
            bytes: new TextEncoder().encode(doc.content),
            filename: `${kbPath.split("/").pop()!.replace(/\.md$/, "")}.${ext}`,
            mime,
            createdBy: `plugin:${source.pluginId}`,
            sourceKind: "import",
            path: kbPath,
            sourceRef: sourceUrl || `${source.name}: ${rawPath}`,
            ...(sourceUrl && format === "html" ? { url: sourceUrl } : {}),
            ...(title ? { title } : {}),
          });
          if (imported.replaced) stats.updated++;
          else stats.added++;
          // The importer gets the hash of the content alone back: that is what it can compute itself.
          kbSources.putDoc(id, { path: rawPath, kbPath, hash, contentHash: createHash("sha256").update(doc.content).digest("hex") });
        } catch (err) {
          if (!(err instanceof KbImportError)) throw err;
          stats.skipped++;
          note(`${rawPath}: ${err.message}`);
        }
      }
      for (const path of Array.isArray(result.unchanged) ? result.unchanged : []) {
        if (typeof path === "string" && previous.has(path) && !seen.has(path)) {
          seen.add(path);
          stats.unchanged++;
        }
      }
      if (complete) {
        // Files this run wrote or confirmed: a document that only changed its name at the source
        // (`guide.txt` to `guide.md`) keeps its file, and only the old name is forgotten.
        const kept = new Set(taken);
        for (const [path, doc] of previous) if (seen.has(path)) kept.add(doc.kbPath);
        for (const [path, doc] of previous) {
          if (seen.has(path)) continue;
          kbSources.removeDoc(id, path);
          if (kept.has(doc.kbPath)) continue;
          this.removeFile(source.scopeKey, doc.kbPath);
          stats.removed++;
        }
      }
      kbSources.recordRun(id, { at, ok: true, stats });
      this.deps.log.info("knowledge-base source pulled", { source: id, plugin: source.pluginId, ...stats, notes: undefined });
      return stats;
    } catch (err) {
      const message = err instanceof KbSyncError ? err.message : "The importer failed; see the log for details.";
      // Stored as a code: the console words it for its reader.
      kbSources.recordRun(id, { at, ok: false, error: err instanceof KbSyncError ? err.code : "KB_SOURCE_FAILED", stats });
      this.deps.log.warn("knowledge-base source failed", { source: id, plugin: source.pluginId, err });
      throw err instanceof KbSyncError ? err : new KbSyncError("KB_SOURCE_FAILED", message, 502);
    }
  }

  /** Starts the pulls that are due. Called once a minute; never throws. */
  tick(): void {
    try {
      const now = this.now();
      for (const source of this.deps.repos.kbSources.list()) {
        if (this.running.size >= MAX_PARALLEL_RUNS) return;
        if (!source.enabled || this.running.has(source.id)) continue;
        if (!this.importers.has(importerKey(source.pluginId, source.importerId))) continue;
        if (source.lastRunAt !== null && now - source.lastRunAt < source.intervalMinutes * 60_000) continue;
        this.deps.tasks.spawn(() => this.run(source.id).catch(() => undefined));
      }
    } catch (err) {
      this.deps.log.warn("knowledge-base source check failed", { err });
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), KB_SYNC_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
