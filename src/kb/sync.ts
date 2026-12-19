/**
 * Knowledge-base sources (v0.6.4): places a plugin's importer
 * pulls documents from on a schedule.
 *
 * The plugin only fetches. It returns documents; the core decides everything
 * else here: where they go (the folder the operator bound, nothing outside
 * it), whether one changed (a hash of what the source delivered), how it is
 * converted, checked and indexed (`KbImporter`, the same path as an upload),
 * and when a document that is gone from the source is removed (only when the
 * importer says its list was complete). A document that carries a stored
 * secret is refused like any other import.
 *
 * The core offers importers of its own (`registerCoreImporter`, owner id
 * `core`, a reserved plugin id no plugin can take): the same rules apply, its
 * documents are attributed to where they came from (`mcp:<serverId>`), and it
 * may also deliver CSV, JSON and DOCX, which the converter handles in code.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Repos } from "../db/repo";
import type { KbSource, KbSourceStats } from "../db/repo/kb-sources";
import { redact, type Logger } from "../logger";
import { KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import { isValidPluginId } from "../plugins/ids";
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
/** What a core importer may deliver besides the plugin formats; `docx` arrives as bytes. */
const CORE_FORMATS = {
  ...FORMATS,
  csv: { ext: "csv", mime: "text/csv" },
  json: { ext: "json", mime: "application/json" },
  docx: { ext: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
} as const;
/** Owner id of the core's own importers: a reserved plugin id, so no plugin can register under it. */
export const KB_CORE_OWNER = "core";

const SOURCE_FAILED = "KB_SOURCE_FAILED";
const SOURCE_REMOVING = "KB_SOURCE_REMOVING";
const SOURCE_STALE = "KB_SOURCE_STALE";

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

/** A document of a core importer: text (`content`) or, for `docx`, `bytes`. */
export interface KbCoreDocument {
  /** Path inside the source's folder, as for a plugin document. */
  path: string;
  title?: string;
  format: keyof typeof CORE_FORMATS;
  content?: string;
  bytes?: Uint8Array;
  /** Where it came from, shown with citations (`mcp:docs file:///guide.md`). */
  sourceRef: string;
}

export function sourceDocumentHash(format: string, title: string | undefined, body: string | Uint8Array, sourceUrl = ""): string {
  return createHash("sha256").update(`${format}\n${sourceTitle(title)}\n${sourceUrl}\n`).update(body).digest("hex");
}

function sourceTitle(title: unknown): string {
  return typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

export interface KbCoreFetchResult {
  documents: KbCoreDocument[];
  /** Paths whose `sourceDocumentHash` matches `previous`. */
  unchanged?: string[];
  complete: boolean;
  /** Items the importer left out for a reason it states in `notes`. */
  skipped?: number;
  notes?: string[];
}

/** An importer of the core itself (`KB_CORE_OWNER`). */
export interface KbCoreImporterRegistration {
  id: string;
  name: string;
  description?: string;
  sourceSchema: z.ZodType;
  /** Who the documents of a source are attributed to (`mcp:<serverId>`), from its parsed settings. */
  origin(config: unknown): string;
  fetch(config: unknown, run: { signal: AbortSignal; previous: ReadonlyMap<string, string> }): Promise<KbCoreFetchResult>;
}

/** A registered importer: a plugin's, or the core's (`core` set). */
type ImporterEntry = Omit<KbImporterRegistration, "fetch"> & {
  fetch(config: unknown, run: { signal: AbortSignal; previous: ReadonlyMap<string, string> }): Promise<PluginKbFetchResult | KbCoreFetchResult>;
  core?: Pick<KbCoreImporterRegistration, "origin">;
};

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
  private readonly importers = new Map<string, ImporterEntry>();
  private readonly running = new Map<number, Promise<KbSourceStats>>();
  private readonly activeControllers = new Map<number, AbortController>();
  private readonly invalidated = new Set<number>();
  private readonly removing = new Set<number>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: KbSyncDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---------------------------------------------------------------- importers

  /** Offers a plugin's importer to the operator. Returns a disposer; sources of a gone importer simply wait. */
  registerImporter(registration: KbImporterRegistration): () => void {
    // A reserved id (`core` above all) is never a plugin's.
    if (typeof registration.pluginId !== "string" || !isValidPluginId(registration.pluginId)) {
      throw new Error(`plugin ${String(registration.pluginId)}: knowledge-base importer ${String(registration.id)}: invalid id`);
    }
    return this.add(registration, `plugin ${registration.pluginId}`);
  }

  /** Offers one of the core's own importers (owner `core`). */
  registerCoreImporter(registration: KbCoreImporterRegistration): () => void {
    if (typeof registration.origin !== "function") throw new Error(`core: knowledge-base importer ${String(registration.id)}: origin is required`);
    const { origin, ...rest } = registration;
    return this.add({ ...rest, pluginId: KB_CORE_OWNER, core: { origin } }, "core");
  }

  private add(registration: ImporterEntry, owner: string): () => void {
    const where = `${owner}: knowledge-base importer ${String(registration.id)}`;
    if (typeof registration.id !== "string" || !IMPORTER_ID_RE.test(registration.id)) throw new Error(`${where}: invalid id`);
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
    this.invalidated.add(id);
    this.activeControllers.get(id)?.abort();
    return this.view(kbSources.update(id, next)!);
  }

  /** Removes a source; with `deleteDocuments` the documents it delivered leave the knowledge base too. */
  async remove(id: number, options: { deleteDocuments?: boolean } = {}): Promise<{ removed: true; documents: number }> {
    const { kbSources } = this.deps.repos;
    const source = kbSources.get(id);
    if (!source) throw new KbSyncError("KB_SOURCE_NOT_FOUND", "This source does not exist.", 404);
    if (this.removing.has(id)) throw new KbSyncError(SOURCE_REMOVING, "This source is being removed.", 409);
    this.removing.add(id);
    this.invalidated.add(id);
    this.activeControllers.get(id)?.abort();
    try {
      await this.running.get(id)?.catch(() => undefined);
      let documents = 0;
      if (options.deleteDocuments) {
        for (const doc of kbSources.docs(id)) {
          const result = this.removeFile(source.scopeKey, doc.kbPath);
          if (!result) {
            throw new KbSyncError(SOURCE_FAILED, "A synced document could not be removed.", 500);
          }
          kbSources.removeDoc(id, doc.path);
          if (result === "removed") documents++;
        }
      }
      kbSources.delete(id);
      return { removed: true, documents };
    } finally {
      this.removing.delete(id);
    }
  }

  private removeFile(scopeKey: string, path: string): "removed" | "missing" | false {
    try {
      this.deps.files.remove(scopeKey, path);
      return "removed";
    } catch (err) {
      if (err instanceof KnowledgeBaseError && err.code === "KB_NOT_FOUND") return "missing";
      this.deps.log.warn("removing a synced document failed", { scopeKey, path, err });
      return false;
    }
  }

  // ---------------------------------------------------------------- runs

  /** Pulls one source now. A pull that is already under way is joined, not started twice. */
  run(id: number): Promise<KbSourceStats> {
    if (this.removing.has(id)) return Promise.reject(new KbSyncError(SOURCE_REMOVING, "This source is being removed.", 409));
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
    const snapshot = {
      pluginId: source.pluginId,
      importerId: source.importerId,
      configJson: JSON.stringify(source.config),
      scopeKey: source.scopeKey,
      folder: source.folder,
      enabled: source.enabled,
    };
    const current = () => {
      const latest = kbSources.get(id);
      return latest !== null && latest.pluginId === snapshot.pluginId && latest.importerId === snapshot.importerId &&
        JSON.stringify(latest.config) === snapshot.configJson && latest.scopeKey === snapshot.scopeKey &&
        latest.folder === snapshot.folder && latest.enabled === snapshot.enabled;
    };
    const ensureCurrent = () => {
      if (!current() || this.invalidated.has(id)) {
        rollbackCreatedDocs();
        throw new KbSyncError(SOURCE_STALE, "The source changed while its pull was running. Try again.", 409);
      }
    };
    const previous = new Map(kbSources.docs(id).map((doc) => [doc.path, doc]));
    const createdDocs = new Map<string, { rawPath: string; putDoc: boolean }>();
    const preexistingPaths = new Set([...previous.values()].map((doc) => doc.kbPath));
    const rollbackCreatedDocs = () => {
      for (const [path, created] of createdDocs) {
        try {
          this.deps.files.remove(source.scopeKey, path);
        } catch (rollbackError) {
          this.deps.log.warn("rolling back a stale knowledge-base document failed", { source: id, path, err: rollbackError });
        }
        if (created.putDoc) {
          try {
            kbSources.removeDoc(id, created.rawPath);
          } catch (rollbackError) {
            this.deps.log.warn("rolling back a stale knowledge-base document record failed", { source: id, path: created.rawPath, err: rollbackError });
          }
        }
      }
      createdDocs.clear();
    };
    const controller = new AbortController();
    this.invalidated.delete(id);
    this.activeControllers.set(id, controller);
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
      const timeout = AbortSignal.timeout(KB_SYNC_RUN_TIMEOUT_MS);
      const signal = AbortSignal.any([timeout, controller.signal, ...(this.deps.signal ? [this.deps.signal] : [])]);
      // Already stopping: an `abort` listener added now would never fire.
      if (signal.aborted) throw new KbSyncError("KB_SOURCE_TIMEOUT", "The run was stopped.", 504);
      const available = new Map<string, string>();
      const aliases = Map.groupBy(previous.values(), doc => doc.kbPath);
      for (const [path, doc] of previous) {
        // Old databases may have several hashes for one file. None proves which body survived.
        if (aliases.get(doc.kbPath)!.length === 1 && kb.getDocument(source.scopeKey, doc.kbPath)?.status === "ready") {
          available.set(path, registration.core ? doc.hash : doc.contentHash);
        }
      }
      const result = await Promise.race([
        registration.fetch(parsed.data, { signal, previous: new Map(available) }),
        new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new KbSyncError("KB_SOURCE_TIMEOUT", "The source did not answer in time.", 504)), { once: true })),
      ]);
      if (!result || !Array.isArray(result.documents)) throw new KbSyncError("KB_SOURCE_RESULT", "The importer returned no list of documents.", 502);
      ensureCurrent();
      const core = registration.core;
      // A core importer names where its documents came from (`mcp:<serverId>`); a plugin's are its own.
      const createdBy = core ? core.origin(parsed.data) : `plugin:${source.pluginId}`;
      const formats: Readonly<Record<string, { ext: string; mime: string }>> = core ? CORE_FORMATS : FORMATS;
      let complete = result.complete === true;
      let documents: readonly unknown[] = result.documents;
      if (documents.length > KB_SYNC_MAX_DOCS) {
        note(`the source delivered ${documents.length} documents; only the first ${KB_SYNC_MAX_DOCS} were taken`);
        documents = documents.slice(0, KB_SYNC_MAX_DOCS);
        // What was cut off still exists at the source: nothing may be removed on this list.
        complete = false;
      }
      if (core) {
        const extra = result as KbCoreFetchResult;
        for (const text of Array.isArray(extra.notes) ? extra.notes : []) if (typeof text === "string") note(text);
        if (Number.isSafeInteger(extra.skipped) && extra.skipped! > 0) stats.skipped += extra.skipped!;
      }
      const seen = new Set<string>();
      const taken = new Set<string>();
      const unchanged = Array.isArray(result.unchanged) ? result.unchanged : [];
      // Reserve an existing owner's path before processing a competing name, in either delivery order.
      const listed = new Set(documents.map(item => (item as Partial<KbCoreDocument> | null)?.path));
      for (const path of unchanged) if (available.has(path)) listed.add(path);
      const owners = new Map<string, string>();
      for (const [path, docs] of aliases) {
        const owner = docs.find(doc => listed.has(doc.path)) ?? (!complete ? docs[0] : undefined);
        if (owner) owners.set(path, owner.path);
      }
      for (const item of documents) {
        if (signal.aborted) throw new KbSyncError("KB_SOURCE_TIMEOUT", "The run was stopped.", 504);
        const doc = (item && typeof item === "object" ? item : {}) as Partial<KbCoreDocument> & { sourceUrl?: unknown };
        const rawPath = typeof doc.path === "string" ? doc.path : "";
        const kbPath = sourceDocPath(source.folder, rawPath);
        const format: unknown = doc.format ?? "markdown";
        const known = typeof format === "string" && Object.hasOwn(formats, format);
        // Text arrives as `content`; only a core importer's DOCX arrives as `bytes`.
        const text = typeof doc.content === "string" && format !== "docx" ? doc.content : null;
        const bytes = core && format === "docx" && doc.bytes instanceof Uint8Array && doc.bytes.byteLength > 0 ? doc.bytes : null;
        if (!kbPath || !known || (text === null && bytes === null)) {
          stats.skipped++;
          complete = false;
          note(`${rawPath || "(no path)"}: not a usable document`);
          continue;
        }
        // The source still has it, whatever happens to this copy.
        seen.add(rawPath);
        if (taken.has(kbPath) || (owners.has(kbPath) && owners.get(kbPath) !== rawPath)) {
          stats.skipped++;
          note(`${rawPath}: another document of this run has the same path`);
          continue;
        }
        taken.add(kbPath);
        const title = sourceTitle(doc.title);
        const sourceUrl = !core && typeof doc.sourceUrl === "string" && /^https?:\/\//i.test(doc.sourceUrl) ? doc.sourceUrl.slice(0, 2048) : "";
        const hash = sourceDocumentHash(format, doc.title, text ?? bytes!, sourceUrl);
        const before = previous.get(rawPath);
        if (before && before.hash === hash && before.kbPath === kbPath && available.has(rawPath)) {
          stats.unchanged++;
          continue;
        }
        const coreRef = core && typeof doc.sourceRef === "string" && doc.sourceRef.trim() ? doc.sourceRef.trim().slice(0, 2048) : "";
        try {
          const { ext, mime } = formats[format as string]!;
          // `data.csv.md` is imported as `data.csv`, not `data.csv.csv`.
          const stem = kbPath.split("/").pop()!.replace(/\.md$/, "");
          // Do not let a pull commit after its source was edited while the importer was away.
          ensureCurrent();
          const imported = await this.deps.importer.importFile({
            scopeKey: source.scopeKey,
            bytes: text !== null ? new TextEncoder().encode(text) : bytes!,
            filename: stem.toLowerCase().endsWith(`.${ext}`) ? stem : `${stem}.${ext}`,
            mime,
            createdBy,
            sourceKind: "import",
            path: kbPath,
            sourceRef: core ? coreRef || `${createdBy} ${rawPath}` : sourceUrl || `${source.name}: ${rawPath}`,
            ...(sourceUrl && format === "html" ? { url: sourceUrl } : {}),
            ...(title ? { title } : {}),
          });
          if (!preexistingPaths.has(kbPath)) createdDocs.set(kbPath, { rawPath, putDoc: false });
          // An edit during an overwrite is bounded to this file and the next pull refreshes it.
          ensureCurrent();
          if (imported.replaced) stats.updated++;
          else stats.added++;
          // Plugin importers still receive the hash of the content alone.
          kbSources.putDoc(id, { path: rawPath, kbPath, hash, contentHash: createHash("sha256").update(text ?? bytes!).digest("hex") });
          const created = createdDocs.get(kbPath);
          if (created) created.putDoc = true;
          // Also clean up partial runs and aliases listed as unchanged.
          for (const alias of aliases.get(kbPath) ?? []) {
            ensureCurrent();
            if (alias.path === rawPath) continue;
            kbSources.removeDoc(id, alias.path);
            previous.delete(alias.path);
            available.delete(alias.path);
          }
        } catch (err) {
          if (!(err instanceof KbImportError)) throw err;
          // A failed transfer must not orphan the old file or make an ambiguous hash trustworthy.
          for (const alias of aliases.get(kbPath) ?? []) seen.add(alias.path);
          stats.skipped++;
          note(`${rawPath}: ${err.message}`);
        }
      }
      for (const path of unchanged) {
        if (typeof path === "string" && available.has(path) && !seen.has(path)) {
          seen.add(path);
          stats.unchanged++;
        }
      }
      if (complete) {
        ensureCurrent();
        // Files this run wrote or confirmed: a document that only changed its name at the source
        // (`guide.txt` to `guide.md`) keeps its file, and only the old name is forgotten.
        const kept = new Set(taken);
        for (const [path, doc] of previous) if (seen.has(path)) kept.add(doc.kbPath);
        for (const [path, doc] of previous) {
          if (seen.has(path)) continue;
          if (!kept.has(doc.kbPath)) {
            if (!this.removeFile(source.scopeKey, doc.kbPath)) {
              note(`${path}: could not remove the local document`);
              continue;
            }
            stats.removed++;
          }
          kbSources.removeDoc(id, path);
        }
      }
      ensureCurrent();
      kbSources.recordRun(id, { at, ok: true, stats });
      this.deps.log.info("knowledge-base source pulled", { source: id, plugin: source.pluginId, ...stats, notes: undefined });
      return stats;
    } catch (err) {
      if (!current() || this.invalidated.has(id)) {
        rollbackCreatedDocs();
        const stale = new KbSyncError(SOURCE_STALE, "The source changed while its pull was running. Try again.", 409);
        this.deps.log.warn("knowledge-base source pull became stale", { source: id, plugin: source.pluginId, err });
        throw stale;
      }
      const message = err instanceof KbSyncError ? err.message : "The importer failed; see the log for details.";
      // Stored as a code: the console words it for its reader.
      // A stale pull must not overwrite the status or timestamps of the newer source configuration.
      if (!(err instanceof KbSyncError && err.code === SOURCE_STALE)) {
        kbSources.recordRun(id, { at, ok: false, error: err instanceof KbSyncError ? err.code : SOURCE_FAILED, stats });
      }
      this.deps.log.warn("knowledge-base source failed", { source: id, plugin: source.pluginId, err });
      throw err instanceof KbSyncError ? err : new KbSyncError(SOURCE_FAILED, message, 502);
    } finally {
      if (this.activeControllers.get(id) === controller) {
        this.activeControllers.delete(id);
        this.invalidated.delete(id);
      }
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
