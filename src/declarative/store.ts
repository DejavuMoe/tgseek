import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, openSync, fstatSync, readSync, closeSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Repos } from "../db/repo";
import type { PluginManager } from "../kernel/plugin-manager";
import type { Logger } from "../logger";
import type { PlaybookRegistry } from "../playbooks/types";
import { KeyedSerialQueue } from "../util/tasks";
import { compilePlugin, compileTemplate } from "./runtime";
import { compatible, declarativePluginSchema, declarativeTemplateSchema, idSchema, MAX_MANIFEST_BYTES, type DeclarativePluginManifest, type DeclarativeTemplateManifest } from "./schema";

export class DeclarativeError extends Error {
  constructor(message: string, readonly status = 400, options?: ErrorOptions) { super(message, options); }
}

function checkDirectory(path: string): void {
  mkdirSync(path, { recursive: true });
  if (!lstatSync(path).isDirectory()) throw new DeclarativeError("Expected a directory inside DATA_DIR");
}

function fileJson(path: string): unknown {
  if (!lstatSync(path).isFile()) throw new DeclarativeError("Expected a regular manifest file");
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size > MAX_MANIFEST_BYTES) throw new DeclarativeError("Manifest exceeds 512 KiB");
    const bytes = Buffer.alloc(size);
    if (readSync(fd, bytes, 0, size, 0) !== size) throw new DeclarativeError("Manifest changed while reading");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally { closeSync(fd); }
}

function atomicSave(path: string, manifest: DeclarativePluginManifest | DeclarativeTemplateManifest): void {
  const json = JSON.stringify(manifest);
  if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) throw new DeclarativeError("Manifest exceeds 512 KiB");
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, json, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export class DeclarativeStore {
  readonly pluginQueue = new KeyedSerialQueue(8);
  private readonly templateQueue = new KeyedSerialQueue(8);
  private readonly pluginDir: string;
  private readonly templateDir: string;
  private readonly pluginManifests = new Map<string, DeclarativePluginManifest>();
  private readonly templateManifests = new Map<string, DeclarativeTemplateManifest>();

  constructor(
    dataDir: string,
    private readonly plugins: PluginManager,
    private readonly playbooks: PlaybookRegistry,
    private readonly repos: Pick<Repos, "db" | "pluginKv" | "plugins">,
    private readonly log?: Pick<Logger, "warn">,
    private readonly allowDangerous = false,
  ) {
    this.pluginDir = join(dataDir, "plugins");
    this.templateDir = join(dataDir, "templates");
  }

  /** Register before initial plugin settings are mounted and the scheduler starts. */
  loadAll(): void {
    for (const [root, kind] of [[this.pluginDir, "plugin"], [this.templateDir, "template"]] as const) {
      try {
        checkDirectory(root);
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          const id = kind === "plugin" ? entry.name : entry.name.slice(0, -5);
          if ((kind === "plugin" ? !entry.isDirectory() : !entry.isFile() || !entry.name.endsWith(".json"))
              || !idSchema.safeParse(id).success) continue;
          try {
            if (kind === "plugin") {
              const manifest = declarativePluginSchema.parse(fileJson(this.pluginPath(id)));
              this.checkLoaded(id, manifest);
              this.plugins.define(compilePlugin(manifest));
              this.pluginManifests.set(id, manifest);
            } else {
              const manifest = declarativeTemplateSchema.parse(fileJson(join(root, entry.name)));
              this.checkLoaded(id, manifest);
              this.checkTemplateRisk(manifest);
              this.playbooks.register(compileTemplate(manifest), `template:${id}`);
              this.templateManifests.set(id, manifest);
            }
          } catch (error) {
            this.log?.warn("Skipped declarative manifest", { kind, id, errorType: error instanceof Error ? error.name : "unknown" });
          }
        }
      } catch (error) {
        this.log?.warn("Could not load declarative manifests", { kind, errorType: error instanceof Error ? error.name : "unknown" });
      }
    }
  }

  private checkLoaded(id: string, manifest: DeclarativePluginManifest | DeclarativeTemplateManifest): void {
    if (id !== manifest.id) throw new DeclarativeError("File and manifest IDs differ");
    if (!compatible(manifest.minCoreVersion)) throw new DeclarativeError("Manifest requires a newer core version");
  }

  private checkTemplateRisk(manifest: DeclarativeTemplateManifest): void {
    if (manifest.risk === "dangerous" && !this.allowDangerous) {
      throw new DeclarativeError("Dangerous plugins and templates are disabled", 409);
    }
  }

  private pluginPath(id: string): string { return join(this.pluginDir, idSchema.parse(id), "plugin.json"); }

  exportPlugin(id: string) { return this.pluginManifests.get(idSchema.parse(id)); }

  exportTemplate(id: string) { return this.templateManifests.get(idSchema.parse(id)); }

  async installPlugin(input: unknown, enable?: boolean) {
    const manifest = declarativePluginSchema.parse(input);
    const { id } = manifest;
    this.checkLoaded(id, manifest);
    return this.change(this.pluginQueue, id, async () => {
      const current = this.exportPlugin(id);
      if (!current && this.plugins.has(id)) throw new DeclarativeError("Plugin ID is reserved", 409);
      const oldDef = this.plugins.definitions().find((def) => def.id === id);
      const oldStatus = this.plugins.status().find((status) => status.id === id);
      const oldSettings = this.repos.plugins.get(id);
      const config = this.plugins.has(id) ? this.plugins.configOf(id) ?? oldSettings?.config ?? {} : oldSettings?.config ?? {};
      const enabled = enable ?? oldStatus?.enabled ?? oldSettings?.enabled ?? (manifest.defaultEnabled && manifest.risk !== "dangerous");
      const path = this.pluginPath(id);
      const def = compilePlugin(manifest);
      checkDirectory(this.pluginDir);
      checkDirectory(dirname(path));
      if (oldDef) await this.plugins.undefine(id);
      let defined = false;
      let saved = false;
      try {
        this.plugins.define(def);
        defined = true;
        const status = enabled ? await this.plugins.enable(id, config) : await this.plugins.reload(id, config);
        atomicSave(path, manifest);
        saved = true;
        this.repos.plugins.upsert(id, status.enabled, (this.plugins.configOf(id) ?? {}) as Record<string, unknown>);
        this.pluginManifests.set(id, manifest);
        return status;
      } catch (err) {
        if (defined) await this.plugins.undefine(id);
        if (saved) {
          if (current) atomicSave(path, current);
          else rmSync(path, { force: true });
        }
        if (oldDef) {
          this.plugins.define(oldDef);
          if (oldStatus?.enabled) await this.plugins.enable(id, config);
          else await this.plugins.reload(id, config);
        }
        throw new DeclarativeError(defined ? "Could not install or enable plugin" : "Plugin contribution ID is reserved", 409, { cause: err });
      }
    });
  }

  async removePlugin(id: string, { purgeData = false } = {}) {
    idSchema.parse(id);
    return this.change(this.pluginQueue, id, async () => {
      const current = this.exportPlugin(id);
      if (!current) throw new DeclarativeError("Declarative plugin not found", 404);
      const path = this.pluginPath(id);
      checkDirectory(this.pluginDir);
      checkDirectory(dirname(path));
      const status = this.plugins.status().find((plugin) => plugin.id === id);
      const config = this.plugins.configOf(id) ?? this.repos.plugins.get(id)?.config ?? {};
      const tombstone = join(this.pluginDir, `.${randomUUID()}.removed`);
      renameSync(dirname(path), tombstone);
      try {
        await this.plugins.undefine(id);
        this.repos.db.transaction(() => {
          if (purgeData) {
            this.repos.pluginKv.purge(id);
            this.repos.plugins.delete(id);
          } else this.repos.plugins.upsert(id, false, config as Record<string, unknown>);
        })();
      } catch (err) {
        renameSync(tombstone, dirname(path));
        if (!this.plugins.has(id)) this.plugins.define(compilePlugin(current));
        if (status?.enabled) await this.plugins.enable(id, config);
        throw err;
      }
      this.pluginManifests.delete(id);
      try { rmSync(tombstone, { recursive: true, force: true }); }
      catch { this.log?.warn("Could not clean up removed plugin directory", { id }); }
      return { removed: true as const, purgedData: purgeData };
    });
  }

  async installTemplate(input: unknown) {
    const manifest = declarativeTemplateSchema.parse(input);
    const { id } = manifest;
    this.checkLoaded(id, manifest);
    this.checkTemplateRisk(manifest);
    return this.change(this.templateQueue, id, async () => {
      const current = this.exportTemplate(id);
      const owner = `template:${id}`;
      const def = compileTemplate(manifest);
      checkDirectory(this.templateDir);
      const path = join(this.templateDir, `${id}.json`);
      if (current) await this.playbooks.unregister(id, owner);
      let installed = false;
      try {
        this.playbooks.register(def, owner);
        installed = true;
        atomicSave(path, manifest);
        this.templateManifests.set(id, manifest);
      } catch (err) {
        if (installed) await this.playbooks.unregister(id, owner);
        if (current) this.playbooks.register(compileTemplate(current), owner);
        throw new DeclarativeError(installed ? "Could not save template" : "Template ID is reserved", 409, { cause: err });
      }
      return def;
    });
  }

  async removeTemplate(id: string) {
    idSchema.parse(id);
    return this.change(this.templateQueue, id, async () => {
      const manifest = this.exportTemplate(id);
      if (!manifest) throw new DeclarativeError("Declarative template not found", 404);
      checkDirectory(this.templateDir);
      rmSync(join(this.templateDir, `${id}.json`), { force: true });
      await this.playbooks.unregister(id, `template:${id}`);
      this.templateManifests.delete(id);
      return { removed: true as const };
    });
  }

  private async change<T>(queue: KeyedSerialQueue, id: string, run: () => Promise<T>): Promise<T> {
    let result!: T;
    const pending = queue.enqueue(id, async () => { result = await run(); });
    if (!pending) throw new DeclarativeError("Too many changes for this ID", 429);
    await pending;
    return result;
  }
}
