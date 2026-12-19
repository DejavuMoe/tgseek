/**
 * Installs, upgrades, removes and switches plugins at runtime.
 *
 * The engine owns three things that must agree: the bundle files
 * (`PluginBundleStore`), the `installed_plugins` rows (which digest is
 * installed, what was approved, on/off and settings) and the live fibers in
 * the `PluginManager`. Every change is serialized per plugin id and leaves all
 * three consistent: a step that fails undoes the steps before it.
 *
 * Rules it enforces:
 * - a bundle is installed only under the SHA-256 of its bytes, and only when
 *   that digest is the one the caller expects;
 * - a first installation, a higher risk tier or any new permission needs the
 *   operator's approval of exactly that set of permissions;
 * - a newly installed plugin is always disabled;
 * - an upgrade disposes the old fiber, imports the new `<sha256>.mjs`, mounts
 *   it and only then deletes the old file; if the new version does not start,
 *   the old one is running again before the error is reported.
 */
import { z } from "zod";
import { APP_VERSION } from "../config";
import type { ChannelDriverRegistry } from "../channels/drivers";
import type { Repos } from "../db/repo";
import type { Locale } from "../i18n";
import type { InstalledPlugin } from "../db/repo/plugins";
import type { AnyPluginDefinition, PluginManager, PluginStatus } from "../kernel/plugin-manager";
import { redact, type Logger } from "../logger";
import { toPluginDefinition } from "../sdk/runtime";
import { PLUGIN_SCHEMA_VERSION, type PluginCategory, type PluginPermissions, type PluginRisk } from "../sdk/types";
import { KeyedSerialQueue } from "../util/tasks";
import { PluginOperationError } from "./errors";
import { assertBundleMatchesManifest, importPluginBundle, inspectBundle, PluginBundleStore } from "./esm-loader";
import {
  assertApproved,
  compareVersions,
  diffPermissions,
  effectiveRisk,
  isCoreCompatible,
  permissionsHash,
  PluginApprovalError,
  pluginManifestSchema,
  SHA256_RE,
  type PermissionDiff,
  type PermissionGrant,
  type PluginApproval,
  type PluginManifest,
} from "./permissions";

/** What is needed to review a plugin before its files are downloaded (a manifest, or a catalog entry). */
export type PluginCandidate = Pick<PluginManifest, "id" | "kind" | "version" | "minCoreVersion" | "risk" | "category" | "name" | "permissions">;

export interface PluginPackage {
  /** Raw `manifest.json`; validated here. */
  manifest: unknown;
  bundle: Uint8Array;
  /** The digest the caller trusts (a catalog entry, a reviewed preview). A different bundle is refused. */
  expectedSha256?: string;
  /** Marketplace source it came from; null for uploads and direct URLs. */
  sourceId?: string | null;
}

export type PluginAction = "install" | "upgrade" | "downgrade" | "reinstall" | "current";

export interface PluginPreview {
  action: PluginAction;
  id: string;
  name: string;
  version: string;
  installedVersion: string | null;
  /** The tier the plugin runs at: its declared risk, raised to what its permissions imply. */
  risk: PluginRisk;
  category: PluginCategory;
  permissions: PluginPermissions;
  /** Send this back with `approved: true` to install exactly these permissions. */
  permissionsHash: string;
  requiresApproval: boolean;
  minCoreVersion: string;
  /** False when this core is older than `minCoreVersion`. */
  compatible: boolean;
  diff: PermissionDiff;
  /** SHA-256 of the bundle, when it is already known. */
  sha256?: string;
}

/** The name and description of a manifest in other languages, when it has them (DU-103). */
function localizedOf(manifest: PluginManifest | undefined): Pick<PluginView, "names" | "descriptions"> {
  return {
    ...(manifest?.names ? { names: manifest.names } : {}),
    ...(manifest?.descriptions ? { descriptions: manifest.descriptions } : {}),
  };
}

export interface PluginView extends PluginStatus {
  /** `name` and `description` in other languages, from the manifest. */
  names?: Partial<Record<Locale, string>>;
  descriptions?: Partial<Record<Locale, string>>;
  config: Record<string, unknown>;
  /** JSON Schema of the settings; null when there is none to show. */
  configSchema: Record<string, unknown> | null;
  permissions: PluginPermissions | null;
  /** Installed bundles can be upgraded and uninstalled; compiled-in plugins cannot. */
  removable: boolean;
  /** Runtime tools contributed by running channel instances of this plugin (omitted when none). */
  dynamicTools?: string[];
  installed: {
    sha256: string;
    sourceId: string | null;
    author: string;
    minCoreVersion: string;
    permissionsHash: string;
    installedAt: number;
    updatedAt: number;
  } | null;
}

export interface PluginEngineOptions {
  dataDir: string;
  manager: PluginManager;
  repos: Pick<Repos, "db" | "plugins" | "pluginKv" | "channels">;
  log?: Pick<Logger, "info" | "warn" | "error">;
  /** Version compared with `minCoreVersion`; defaults to this build. */
  coreVersion?: string;
  /** Channel driver registry, used to include runtime tools registered by running instances of a channel plugin. */
  channelDrivers?: Pick<ChannelDriverRegistry, "toolsOf">;
  /** Called after a plugin was uninstalled, to drop what the host keeps about it outside the plugin's own storage. */
  onUninstalled?: (id: string, purgedData: boolean) => void;
}

const INVALID_CONFIG = "invalid config: ";
const asRecord = (value: unknown): Record<string, unknown> => z.record(z.string(), z.unknown()).safeParse(value).data ?? {};
const clip = (text: string) => (text.length > 300 ? text.slice(0, 300) + "…" : text);

function errorText(err: unknown): string {
  return clip(redact(err instanceof Error ? err.message : String(err)));
}

export class PluginEngine {
  readonly store: PluginBundleStore;
  private readonly manager: PluginManager;
  private readonly repos: PluginEngineOptions["repos"];
  private readonly log: PluginEngineOptions["log"];
  private readonly coreVersion: string;
  private readonly channelDrivers: PluginEngineOptions["channelDrivers"];
  private readonly onUninstalled: PluginEngineOptions["onUninstalled"];
  private readonly queue = new KeyedSerialQueue(8);
  /** Installed plugins whose bundle could not be loaded at start, with the reason. */
  private readonly broken = new Map<string, string>();
  private readonly manifests = new Map<string, PluginManifest>();

  constructor(options: PluginEngineOptions) {
    this.store = new PluginBundleStore(options.dataDir);
    this.manager = options.manager;
    this.repos = options.repos;
    this.log = options.log;
    this.coreVersion = options.coreVersion ?? APP_VERSION;
    this.channelDrivers = options.channelDrivers;
    this.onUninstalled = options.onUninstalled;
  }

  // ---------------------------------------------------------------- start

  /**
   * Defines every installed plugin in the manager (nothing is mounted yet). A
   * bundle that is missing, was modified on disk or no longer loads is not
   * defined: it stays listed as broken until it is reinstalled or removed.
   */
  async loadInstalled(): Promise<void> {
    for (const row of this.repos.plugins.list()) {
      if (!row.bundlePath) continue;
      try {
        const manifest = this.parseManifest(row.manifest);
        if (manifest.id !== row.id) throw new PluginOperationError(422, "MANIFEST_MISMATCH", "The stored manifest belongs to another plugin.");
        if (!isCoreCompatible(manifest.minCoreVersion, this.coreVersion)) {
          throw new PluginOperationError(409, "CORE_TOO_OLD", `The plugin needs tgseek ${manifest.minCoreVersion} or newer.`);
        }
        if (!SHA256_RE.test(row.sha256) || !this.store.verify(row.id, row.sha256)) {
          throw new PluginOperationError(422, "BUNDLE_SHA256_MISMATCH", "The installed bundle is missing or was modified on disk.");
        }
        this.manager.define(await this.load(manifest, row.sha256));
        this.manifests.set(row.id, manifest);
      } catch (err) {
        this.broken.set(row.id, err instanceof PluginOperationError ? err.message : "The plugin could not be loaded.");
        this.log?.error("installed plugin was not loaded", { plugin: row.id, err });
      }
    }
  }

  /** Mounts every plugin whose stored switch is on. One failing plugin never stops the others. */
  async startEnabled(): Promise<void> {
    for (const { id } of this.manager.definitions()) {
      await this.change(id, async () => {
        const def = this.manager.definitions().find((candidate) => candidate.id === id);
        const row = this.repos.plugins.get(id);
        if (!def || !(row ? row.enabled : def.defaultEnabled)) return;
        await this.manager.enable(id, row?.config ?? {});
      }).catch((err) => {
        this.log?.error("plugin did not start", { plugin: id, err });
      });
    }
  }

  // ---------------------------------------------------------------- views

  list(): PluginView[] {
    const rows = new Map(this.repos.plugins.list().map((row) => [row.id, row]));
    const views = this.manager.status().map((status) => this.view(status, rows.get(status.id)));
    for (const [id, reason] of this.broken) {
      const row = rows.get(id);
      if (row && !this.manager.has(id)) views.push(this.brokenView(row, reason));
    }
    return views;
  }

  get(id: string): PluginView | undefined {
    return this.list().find((plugin) => plugin.id === id);
  }

  /** The manifest of an installed plugin. */
  manifestOf(id: string): PluginManifest | undefined {
    return this.manifests.get(id);
  }

  // ---------------------------------------------------------------- install

  /** Validates a raw manifest; throws `INVALID_MANIFEST` naming the first problems. */
  parseManifest(input: unknown): PluginManifest {
    const parsed = pluginManifestSchema.safeParse(input);
    if (parsed.success) return parsed.data;
    const issues = parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "(manifest)"}: ${issue.message}`).join("; ");
    throw new PluginOperationError(400, "INVALID_MANIFEST", `The plugin manifest is not valid: ${issues}`);
  }

  /** What installing `candidate` would change, without touching anything. */
  preview(candidate: PluginCandidate, sha256?: string): PluginPreview {
    const row = this.installedRow(candidate.id);
    const installed = row ? this.grantOfRow(row) : null;
    const grant: PermissionGrant = { risk: candidate.risk, permissions: candidate.permissions };
    const diff = diffPermissions(installed, grant);
    const order = row ? compareVersions(candidate.version, row.version) : 1;
    const action: PluginAction = !row ? "install"
      : order > 0 ? "upgrade"
      : order < 0 ? "downgrade"
      : sha256 !== undefined && sha256 === row.sha256 ? "current" : "reinstall";
    return {
      action,
      id: candidate.id,
      name: candidate.name,
      version: candidate.version,
      installedVersion: row?.version ?? null,
      risk: effectiveRisk(grant),
      category: candidate.category,
      permissions: candidate.permissions,
      permissionsHash: permissionsHash(grant),
      // Going back, or replacing a version by other bytes under the same number, is never routine.
      requiresApproval: diff.requiresApproval || action === "downgrade" || action === "reinstall",
      minCoreVersion: candidate.minCoreVersion,
      compatible: isCoreCompatible(candidate.minCoreVersion, this.coreVersion),
      diff,
      ...(sha256 !== undefined ? { sha256 } : {}),
    };
  }

  /** Checks that `candidate` is something this core can install at all. */
  assertInstallable(candidate: PluginCandidate): void {
    if (candidate.kind !== "plugin") {
      throw new PluginOperationError(422, "UNSUPPORTED_KIND", `Marketplace items of kind "${candidate.kind}" cannot be installed by this version.`);
    }
    if (!isCoreCompatible(candidate.minCoreVersion, this.coreVersion)) {
      throw new PluginOperationError(409, "CORE_TOO_OLD", `The plugin needs tgseek ${candidate.minCoreVersion} or newer.`);
    }
    if (!this.installedRow(candidate.id) && this.manager.has(candidate.id)) {
      throw new PluginOperationError(409, "PLUGIN_ID_TAKEN", "A built-in plugin already uses this id.");
    }
  }

  /**
   * Installs a plugin or upgrades the installed one. Rejects with
   * `PluginApprovalError` when the change needs an approval it did not get.
   */
  async install(pkg: PluginPackage, options: { approval?: PluginApproval; devReupload?: boolean; guard?: () => void } = {}): Promise<PluginView> {
    const manifest = this.parseManifest(pkg.manifest);
    return this.change(manifest.id, async () => {
      // The operation may have waited behind another one: whoever asked for it checks once more that it still may.
      options.guard?.();
      this.assertInstallable(manifest);
      const { sha256 } = inspectBundle(pkg.bundle);
      if (pkg.expectedSha256 !== undefined && pkg.expectedSha256.toLowerCase() !== sha256) {
        throw new PluginOperationError(422, "BUNDLE_SHA256_MISMATCH", "The downloaded plugin bundle does not match its published SHA-256.");
      }
      const { id } = manifest;
      const row = this.installedRow(id);
      const preview = this.preview(manifest, sha256);
      const grant: PermissionGrant = { risk: manifest.risk, permissions: manifest.permissions };
      let approval = options.approval;
      if (options.devReupload) {
        // Development mode replaces the code of an installed plugin under the approval it already has: the
        // operator approved this exact grant, so the approval is still bound to `permissionsHash`. Anything
        // else (a first installation, other permissions, another tier, going back) is reviewed in the console.
        const standing = row ? this.grantOfRow(row) : null;
        if (!row || !standing) {
          throw new PluginOperationError(409, "DEV_NOT_INSTALLED", "Install and approve this plugin in the Web Admin Console first; development mode only replaces an installed plugin.");
        }
        if (permissionsHash(grant) !== permissionsHash(standing)) {
          throw new PluginApprovalError("APPROVAL_REQUIRED", "This build asks for other permissions than the installed plugin. Install it in the Web Admin Console to review them.");
        }
        if (preview.action === "downgrade") {
          throw new PluginOperationError(409, "DEV_DOWNGRADE", "This build is older than the installed version. Development mode does not go back to an earlier version.");
        }
        approval = { approved: true, permissionsHash: permissionsHash(standing) };
      }
      assertApproved(preview.requiresApproval, grant, approval);

      const previousDef = this.manager.definitions().find((def) => def.id === id);
      const discard = () => {
        if (row?.sha256 === sha256) return;
        try { this.store.removeBundle(id, sha256); } catch { /* Left for the next prune. */ }
      };
      this.store.saveBundle(id, sha256, pkg.bundle);
      let def: AnyPluginDefinition;
      try {
        def = await this.load(manifest, sha256);
      } catch (err) {
        discard();
        throw err;
      }

      // A plugin that was enabled stays enabled across an upgrade; a new one starts disabled.
      const config = asRecord(previousDef ? this.manager.configOf(id) ?? row?.config : row?.config);
      let status: PluginStatus;
      try {
        if (previousDef) status = await this.manager.replace(id, def, config);
        else {
          this.manager.define(def);
          status = row?.enabled ? await this.manager.enable(id, config) : this.statusOf(id);
        }
      } catch (err) {
        if (!previousDef && this.manager.has(id)) await this.manager.undefine(id).catch(() => undefined);
        discard();
        throw new PluginOperationError(409, "PLUGIN_START_FAILED", `The new version did not start, so nothing was changed: ${errorText(err)}`, { cause: err });
      }

      try {
        this.repos.plugins.upsert(id, status.enabled, asRecord(this.manager.configOf(id) ?? config), {
          version: manifest.version,
          schemaVersion: PLUGIN_SCHEMA_VERSION,
          kind: manifest.kind,
          risk: manifest.risk,
          // A development build keeps the plugin's source, so the marketplace still offers its upgrades.
          sourceId: options.devReupload ? row?.sourceId ?? null : pkg.sourceId ?? null,
          sha256,
          bundlePath: this.store.relativeBundlePath(id, sha256),
          manifest,
          permissions: { ...manifest.permissions },
        });
        this.store.saveManifest(id, manifest);
      } catch (err) {
        // Keep the candidate on disk until both the running definition and its record are restored.
        try {
          if (previousDef) {
            const restored = await this.manager.replace(id, previousDef, config);
            if (restored.enabled !== status.enabled || !this.manager.definitions().includes(previousDef)) {
              throw new Error("The previous plugin was not restored.");
            }
          } else await this.manager.undefine(id);
          if (row) this.repos.plugins.upsert(id, row.enabled, row.config, {
            version: row.version, kind: row.kind, risk: row.risk, sourceId: row.sourceId, sha256: row.sha256, bundlePath: row.bundlePath,
            manifest: row.manifest, permissions: row.permissions,
          });
          else this.repos.plugins.delete(id);
        } catch (restore) {
          if (this.manager.definitions().includes(def)) this.manifests.set(id, manifest);
          this.log?.error("plugin rollback failed", { plugin: id, err: restore });
          throw new PluginOperationError(409, "PLUGIN_ROLLBACK_FAILED", "The plugin could not be saved and rollback failed. The new bundle was retained.", {
            cause: new AggregateError([err, restore]),
          });
        }
        discard();
        throw err;
      }
      this.manifests.set(id, manifest);
      this.broken.delete(id);
      this.store.prune(id, sha256);
      this.log?.info("plugin installed", { plugin: id, version: manifest.version, sha256, action: preview.action, enabled: status.enabled });
      return this.require(id);
    });
  }

  /** Removes an installed plugin: its fiber, its record and its files; with `purgeData`, its stored data too. */
  uninstall(id: string, options: { purgeData?: boolean } = {}): Promise<{ removed: true; purgedData: boolean }> {
    return this.change(id, async () => {
      const row = this.installedRow(id);
      if (!row) throw new PluginOperationError(404, "PLUGIN_NOT_INSTALLED", "No installed plugin has this id.");
      const channels = this.repos.channels.list().filter((channel) => channel.pluginId === id).map((channel) => channel.id);
      if (channels.length > 0) {
        throw new PluginOperationError(409, "PLUGIN_HAS_CHANNELS", `Remove the channels that use this plugin first: ${channels.join(", ")}.`);
      }
      if (this.manager.has(id)) await this.manager.undefine(id);
      const purgedData = options.purgeData === true;
      this.repos.db.transaction(() => {
        if (purgedData) this.repos.pluginKv.purge(id);
        this.repos.plugins.delete(id);
      })();
      this.manifests.delete(id);
      this.broken.delete(id);
      try {
        this.onUninstalled?.(id, purgedData);
      } catch (err) {
        this.log?.warn("plugin records were not cleared", { plugin: id, err });
      }
      try {
        this.store.remove(id);
      } catch (err) {
        this.log?.warn("plugin files were not removed", { plugin: id, err });
      }
      this.log?.info("plugin uninstalled", { plugin: id, purgedData });
      return { removed: true as const, purgedData };
    });
  }

  // ---------------------------------------------------------------- switches

  enable(id: string): Promise<PluginView> {
    return this.switch(id, (config) => this.manager.enable(id, config));
  }

  disable(id: string): Promise<PluginView> {
    return this.switch(id, () => this.manager.disable(id));
  }

  /** Saves new settings; a running plugin is re-mounted with them, and keeps running with the old ones when they are refused. */
  configure(id: string, config: Record<string, unknown>): Promise<PluginView> {
    return this.switch(id, () => this.manager.reload(id, config), true);
  }

  /** Re-mounts a running plugin with its current settings. */
  reload(id: string): Promise<PluginView> {
    return this.change(id, async () => {
      if (!this.statusOf(id).enabled) throw new PluginOperationError(409, "PLUGIN_DISABLED", "The plugin is not enabled.");
      try {
        await this.manager.reload(id);
      } catch (err) {
        throw this.startError(id, err);
      }
      return this.require(id);
    });
  }

  private switch(id: string, apply: (config: Record<string, unknown>) => Promise<PluginStatus>, settingsOnly = false): Promise<PluginView> {
    return this.change(id, async () => {
      const before = this.statusOf(id);
      const row = this.repos.plugins.get(id);
      const current = asRecord(this.manager.configOf(id) ?? row?.config);
      let status: PluginStatus;
      try {
        status = await apply(current);
      } catch (err) {
        throw this.startError(id, err);
      }
      try {
        // A settings edit during startup must not turn off a plugin still waiting for its first mount.
        const enabled = settingsOnly ? row?.enabled ?? status.enabled : status.enabled;
        this.repos.plugins.upsert(id, enabled, asRecord(this.manager.configOf(id) ?? current));
      } catch (err) {
        // Not saved: run what the record says, so a restart does not change behaviour.
        try {
          if (!before.enabled && status.enabled) await this.manager.disable(id);
          else if (before.enabled && !status.enabled) await this.manager.enable(id, current);
          else await this.manager.reload(id, current);
        } catch (revert) {
          this.log?.error("plugin state could not be restored", { plugin: id, err: revert });
        }
        throw new PluginOperationError(409, "PLUGIN_NOT_SAVED", "The plugin change could not be saved.", { cause: err });
      }
      return this.require(id);
    });
  }

  // ---------------------------------------------------------------- internals

  private async load(manifest: PluginManifest, sha256: string): Promise<AnyPluginDefinition> {
    const plugin = await importPluginBundle(this.store.bundleFile(manifest.id, sha256));
    assertBundleMatchesManifest(plugin, manifest);
    try {
      return toPluginDefinition(plugin, { manifest, source: "installed" });
    } catch (err) {
      throw new PluginOperationError(422, "BUNDLE_INVALID", `The plugin cannot be used: ${errorText(err)}`, { cause: err });
    }
  }

  /** The row of a plugin installed from a bundle (compiled-in plugins have rows too, without a bundle). */
  private installedRow(id: string): InstalledPlugin | null {
    const row = this.repos.plugins.get(id);
    return row?.bundlePath ? row : null;
  }

  private grantOfRow(row: InstalledPlugin): PermissionGrant | null {
    const manifest = pluginManifestSchema.safeParse(row.manifest);
    // An unreadable record approves nothing: the next install is reviewed like a first one.
    return manifest.success ? { risk: manifest.data.risk, permissions: manifest.data.permissions } : null;
  }

  private statusOf(id: string): PluginStatus {
    const status = this.manager.status().find((plugin) => plugin.id === id);
    if (status) return status;
    if (this.broken.has(id)) throw new PluginOperationError(409, "PLUGIN_BROKEN", `${this.broken.get(id)} Reinstall or remove the plugin.`);
    throw new PluginOperationError(404, "PLUGIN_NOT_FOUND", "No plugin has this id.");
  }

  private require(id: string): PluginView {
    return this.view(this.statusOf(id), this.repos.plugins.get(id) ?? undefined);
  }

  private startError(id: string, err: unknown): PluginOperationError {
    if (err instanceof PluginOperationError) return err;
    const status = this.manager.status().find((plugin) => plugin.id === id);
    if (status?.error?.startsWith(INVALID_CONFIG)) {
      return new PluginOperationError(400, "INVALID_CONFIG", `Invalid settings: ${clip(redact(status.error.slice(INVALID_CONFIG.length)))}`, { cause: err });
    }
    // Only extension plugins report their own errors; a core plugin's failure belongs in the log.
    const cause = status?.kind === "extension" ? errorText(err) : "";
    return new PluginOperationError(409, "PLUGIN_START_FAILED", cause ? `The plugin did not start: ${cause}` : "The plugin did not start. See the service log.", { cause: err });
  }

  private dynamicToolsOf(pluginId: string): string[] {
    if (!this.channelDrivers) return [];
    const out = new Set<string>();
    for (const instance of this.repos.channels.list()) {
      if (instance.pluginId !== pluginId) continue;
      for (const tool of this.channelDrivers.toolsOf(instance.id)) out.add(tool);
    }
    return [...out].sort();
  }

  private view(status: PluginStatus, row: InstalledPlugin | undefined): PluginView {
    const def = this.manager.definitions().find((item) => item.id === status.id);
    const manifest = this.manifests.get(status.id);
    const installed = row?.bundlePath ? row : undefined;
    const { error, lastError, ...rest } = status;
    const dynamicTools = status.active ? this.dynamicToolsOf(status.id) : [];
    const contributes = dynamicTools.length
      ? { ...rest.contributes, tools: [...new Set([...rest.contributes.tools, ...dynamicTools])].sort() }
      : rest.contributes;
    return {
      ...rest,
      contributes,
      ...(dynamicTools.length ? { dynamicTools } : {}),
      lastError: lastError ? { ...lastError, message: this.publicError(lastError.message) } : null,
      ...(error && !status.active ? { error: this.publicError(error) } : {}),
      // Plugin settings are plain values (secrets live in the vault), so the operator edits them whole.
      config: status.kind === "extension" ? asRecord(this.manager.configOf(status.id) ?? row?.config) : {},
      configSchema: status.kind === "extension" ? manifest?.configSchema ?? jsonSchemaOf(def) : null,
      permissions: def?.permissions ?? null,
      ...localizedOf(manifest),
      removable: Boolean(installed),
      installed: installed && manifest ? this.installedInfo(installed, manifest) : null,
    };
  }

  private brokenView(row: InstalledPlugin, reason: string): PluginView {
    const manifest = pluginManifestSchema.safeParse(row.manifest).data;
    const at = row.updatedAt;
    return {
      id: row.id,
      name: manifest?.name ?? row.id,
      description: manifest?.description ?? "",
      ...localizedOf(manifest),
      kind: "extension",
      source: "installed",
      version: row.version,
      risk: manifest ? effectiveRisk(manifest) : "elevated",
      category: manifest?.category ?? "general",
      templateIds: [],
      contributes: { tools: [], playbooks: [], channels: [], intervals: 0, commands: [], events: [], skills: [], providers: [] },
      enabled: false,
      active: false,
      state: "error",
      stateSince: at,
      generation: 0,
      lastMountedAt: null,
      lastStoppedAt: null,
      lastError: { code: "bundle_unusable", message: reason, at },
      error: reason,
      config: row.config,
      configSchema: manifest?.configSchema ?? null,
      permissions: manifest?.permissions ?? null,
      removable: true,
      installed: manifest ? this.installedInfo(row, manifest) : null,
    };
  }

  private installedInfo(row: InstalledPlugin, manifest: PluginManifest): NonNullable<PluginView["installed"]> {
    return {
      sha256: row.sha256,
      sourceId: row.sourceId,
      author: manifest.author,
      minCoreVersion: manifest.minCoreVersion,
      permissionsHash: permissionsHash(manifest),
      installedAt: row.installedAt,
      updatedAt: row.updatedAt,
    };
  }

  /** Errors are shown to the operator; whatever a plugin threw is scrubbed and bounded first. */
  private publicError(message: string): string {
    return message.startsWith(INVALID_CONFIG) ? `Invalid settings: ${clip(redact(message.slice(INVALID_CONFIG.length)))}` : clip(redact(message));
  }

  private async change<T>(id: string, run: () => Promise<T>): Promise<T> {
    let result!: T;
    const pending = this.queue.enqueue(id, async () => { result = await run(); });
    if (!pending) throw new PluginOperationError(429, "PLUGIN_BUSY", "Too many pending changes for this plugin. Try again shortly.");
    await pending;
    return result;
  }
}

function jsonSchemaOf(def: AnyPluginDefinition | undefined): Record<string, unknown> | null {
  if (!def) return null;
  try {
    return z.toJSONSchema(def.configSchema) as Record<string, unknown>;
  } catch {
    // Schemas with transforms or custom checks have no JSON Schema form; the console falls back to raw JSON.
    return null;
  }
}
