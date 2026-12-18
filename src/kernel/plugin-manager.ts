/**
 * The plugin manifest of a running kernel and its hot lifecycle (§12.2.1).
 *
 * A `PluginDefinition` is either compiled into the core or built from an
 * installed ESM bundle (`src/plugins/engine.ts`). "Hot plugging" means
 * disposing a plugin's Cordis fiber (which tears down every `ctx.effect()`,
 * listener, timer, tool, playbook and channel driver it registered, in LIFO
 * order) and mounting it again, with a new config or a new definition,
 * without restarting the process.
 */
import type { Context, Fiber } from "cordis";
import type { z } from "zod";
import type { PluginCategory, PluginPermissions, PluginRisk } from "../sdk/types";
import type { Logger } from "../logger";
import { FIBER_ACTIVE } from "./context";

/** What an extension plugin registered in its current mount (§8.3). */
export interface PluginContributions {
  tools: string[];
  playbooks: string[];
  /** Platforms of the channel drivers it registered. */
  channels: string[];
  intervals: number;
  /** Slash commands, without the slash. */
  commands: string[];
  /** Kinds of events it reads: `message`, `member`, `reaction`, `action`. */
  events: string[];
  /** Ids of the skills it ships. */
  skills: string[];
  /** Providers it registered: `search`, `kb-importer:<id>`. */
  providers: string[];
}

export interface PluginDefinition<TConfig = unknown> {
  /** Stable id (`http-json-watch`); also the Cordis component name. */
  id: string;
  name: string;
  description: string;
  /** `builtin` (default) uses the full kernel; `extension` is an SDK plugin that only sees `PluginApi`. */
  kind?: "builtin" | "extension";
  /** The plugin's own version (extension plugins). */
  version?: string;
  /** `compiled` (default) is part of the binary; `installed` is a bundle under `<DATA_DIR>/plugins`. */
  source?: "compiled" | "installed";
  /** Live registrations of the current mount, for status views. */
  contributions?(): PluginContributions;
  /** Stops admitting extension calls and waits for already admitted work. */
  drain?(): Promise<void>;
  /** Mounted by `PluginManager.startDefaults()`. */
  defaultEnabled: boolean;
  risk?: PluginRisk;
  category?: PluginCategory;
  /** The permissions the plugin runs with (extension plugins). */
  permissions?: PluginPermissions;
  /** Playbook ids the plugin may register; reserved for it while it is defined. */
  templateIds?: readonly string[];
  /** Validates and fills defaults of the plugin config before every mount. */
  configSchema: z.ZodType<TConfig>;
  /** Services the plugin needs; the plugin stays pending until all are provided. */
  inject?: string[];
  apply(ctx: Context, config: TConfig): void | Promise<void>;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous manifest of plugin definitions
export type AnyPluginDefinition = PluginDefinition<any>;

/** Identity helper that keeps the config type of a definition inferred. */
export function definePlugin<TConfig>(def: PluginDefinition<TConfig>): PluginDefinition<TConfig> {
  return def;
}

type LifecycleState = "registered" | "mounting" | "active" | "reloading" | "draining" | "disabled" | "error";
interface Lifecycle {
  state: LifecycleState;
  stateSince: number;
  generation: number;
  lastMountedAt: number | null;
  lastStoppedAt: number | null;
  lastError: { code: string; message: string; at: number } | null;
}

export class PluginDisabledError extends Error {}

export interface PluginStatus extends Lifecycle {
  risk: PluginRisk;
  category: PluginCategory;
  templateIds: readonly string[];
  id: string;
  name: string;
  description: string;
  kind: "builtin" | "extension";
  version?: string;
  source: "compiled" | "installed";
  contributes: PluginContributions;
  /** Requested on (the manager mounted it and has not disposed it). */
  enabled: boolean;
  /** Its fiber is running (applied, all injected services present). */
  active: boolean;
  /** Last mount or config error. */
  error?: string;
}

interface Entry {
  lifecycle: Lifecycle;
  def: AnyPluginDefinition;
  enabled: boolean;
  config?: unknown;
  fiber?: Fiber;
  error?: string;
  /** Mount order, for LIFO `disposeAll()`. */
  seq: number;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class PluginManager {
  private readonly entries = new Map<string, Entry>();
  /** Serializes enable/disable/reload per plugin id. */
  private readonly locks = new Map<string, Promise<unknown>>();
  private seq = 0;

  constructor(
    private readonly ctx: Context,
    definitions: readonly AnyPluginDefinition[],
    private readonly log?: Logger,
  ) {
    for (const def of definitions) this.define(def);
  }

  /** Adds a definition to the manifest (not mounted). */
  define(def: AnyPluginDefinition): void {
    if (this.entries.has(def.id)) throw new Error(`duplicate plugin id: ${def.id}`);
    this.ctx.playbooks?.reserveAll(def.templateIds ?? [], def.id);
    this.entries.set(def.id, {
      def, enabled: false, seq: 0,
      lifecycle: { state: "registered", stateSince: Date.now(), generation: 0, lastMountedAt: null, lastStoppedAt: null, lastError: null },
    });
  }

  undefine(id: string): Promise<void> {
    return this.locked(id, async () => {
      const e = this.entry(id);
      await this.unmount(e);
      for (const templateId of e.def.templateIds ?? []) this.ctx.playbooks?.releaseReservation(templateId, id);
      this.ctx.playbooks?.setAvailable(id, true);
      this.entries.delete(id);
    });
  }

  /**
   * Swaps the definition of a plugin (a hot upgrade): the running fiber is
   * disposed, the new definition takes its place and, when the plugin was
   * enabled, is mounted with the stored config. If the new definition cannot
   * be mounted the old one is restored and running again before this rejects.
   */
  replace(id: string, def: AnyPluginDefinition, input?: unknown): Promise<PluginStatus> {
    if (def.id !== id) throw new Error(`plugin ${id} cannot be replaced by ${def.id}`);
    return this.locked(id, async () => {
      const e = this.entry(id);
      const previous = e.def;
      const wasEnabled = e.enabled;
      const config = e.config;
      const registry = this.ctx.playbooks;
      const swap = (from: AnyPluginDefinition, to: AnyPluginDefinition) => {
        const kept = new Set(to.templateIds ?? []);
        // Throws before anything changed when another plugin owns one of the ids.
        registry?.reserveAll(to.templateIds ?? [], id);
        for (const templateId of from.templateIds ?? []) if (!kept.has(templateId)) registry?.releaseReservation(templateId, id);
        e.def = to;
      };
      if (wasEnabled) this.transition(e, "reloading");
      await this.unmount(e, true);
      try {
        swap(previous, def);
        // A disabled plugin keeps its stored config; it is validated against the new schema when it is enabled.
        if (wasEnabled) await this.mount(e, input ?? config);
        else e.config = input ?? config;
      } catch (err) {
        const failed = e.lifecycle.lastError;
        if (e.def === def) swap(def, previous);
        if (wasEnabled) await this.mount(e, config);
        e.lifecycle.lastError = failed;
        throw err;
      }
      return this.statusOf(e);
    });
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Last validated configuration input, including settings saved while disabled. */
  configOf(id: string): unknown {
    return this.entry(id).config;
  }

  /** The fiber of an enabled plugin, for diagnostics and tests. */
  fiberOf(id: string): Fiber | undefined {
    return this.entries.get(id)?.fiber;
  }

  /**
   * Mounts a plugin (no-op when it is already enabled). Rejects when the config
   * is invalid or `apply` throws; partial effects are disposed and the error
   * is kept in `status()`.
   */
  enable(id: string, config?: unknown): Promise<PluginStatus> {
    return this.locked(id, async () => {
      const e = this.entry(id);
      if (e.enabled) return this.statusOf(e);
      await this.mount(e, config ?? e.config);
      return this.statusOf(e);
    });
  }

  /** Disposes a plugin's fiber; every resource it registered is released. */
  disable(id: string): Promise<PluginStatus> {
    return this.locked(id, async () => {
      const e = this.entry(id);
      await this.unmount(e);
      this.transition(e, "disabled");
      return this.statusOf(e);
    });
  }

  /**
   * Re-mounts a plugin with a new config. The config is validated first, so a
   * bad config leaves the running instance untouched.
   */
  reload(id: string, config?: unknown, options: { requireEnabled?: boolean } = {}): Promise<PluginStatus> {
    return this.locked(id, async () => {
      const e = this.entry(id);
      if (options.requireEnabled && !e.enabled) throw new PluginDisabledError(id);
      const input = config ?? e.config ?? {};
      const parsed = this.parse(e, input);
      if (!e.enabled) {
        e.config = input;
        delete e.error;
        e.lifecycle.lastError = null;
        this.transition(e, "disabled");
        return this.statusOf(e);
      }
      const previous = e.config;
      this.transition(e, "reloading");
      await this.unmount(e, true);
      try {
        await this.mount(e, input, parsed);
      } catch (err) {
        const failed = e.lifecycle.lastError;
        await this.mount(e, previous);
        e.lifecycle.lastError = failed;
        throw err;
      }
      return this.statusOf(e);
    });
  }

  /** Mounts every `defaultEnabled` plugin in manifest order; `configs` overrides per id. */
  async startDefaults(configs: Record<string, unknown> = {}): Promise<PluginStatus[]> {
    for (const e of this.entries.values()) {
      if (e.def.defaultEnabled) await this.enable(e.def.id, configs[e.def.id]);
    }
    return this.status();
  }

  /** Every definition in the manifest, in order. */
  definitions(): AnyPluginDefinition[] {
    return [...this.entries.values()].map((e) => e.def);
  }

  status(): PluginStatus[] {
    return [...this.entries.values()].map((e) => this.statusOf(e));
  }

  /** Disposes every enabled plugin, most recently mounted first. Never throws. */
  async disposeAll(): Promise<void> {
    const enabled = [...this.entries.values()].filter((e) => e.enabled || this.locks.has(e.def.id)).sort((a, b) => b.seq - a.seq);
    for (const e of enabled) {
      try {
        await this.disable(e.def.id);
      } catch (err) {
        this.log?.error("plugin dispose failed", { plugin: e.def.id, err });
      }
    }
  }

  private entry(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new Error(`unknown plugin: ${id}`);
    return e;
  }

  private transition(e: Entry, state: LifecycleState) {
    if (e.lifecycle.state !== state) Object.assign(e.lifecycle, { state, stateSince: Date.now() });
  }

  private failure(e: Entry, code: string, message: string) {
    e.error = message;
    e.lifecycle.lastError = { code, message, at: Date.now() };
    if (!e.enabled) this.transition(e, "error");
  }

  private statusOf(e: Entry): PluginStatus {
    return {
      ...e.lifecycle, risk: e.def.risk ?? "safe", category: e.def.category ?? "general", templateIds: e.def.templateIds ?? [],
      id: e.def.id,
      name: e.def.name,
      description: e.def.description,
      kind: e.def.kind ?? "builtin",
      source: e.def.source ?? "compiled",
      ...(e.def.version ? { version: e.def.version } : {}),
      contributes: {
        tools: [], channels: [], intervals: 0, commands: [], events: [], skills: [], providers: [],
        ...(e.enabled ? e.def.contributions?.() : {}),
        playbooks: this.ctx.playbooks?.list().filter((p) => p.pluginId === e.def.id).map((p) => p.id) ?? [],
      },
      enabled: e.enabled,
      active: e.fiber?.state === FIBER_ACTIVE,
      ...(e.error ? { error: e.error } : {}),
    };
  }

  private parse(e: Entry, config: unknown): unknown {
    const result = e.def.configSchema.safeParse(config ?? {});
    if (!result.success) {
      const issues = result.error.issues.map((i) => `${i.path.join(".") || "(config)"}: ${i.message}`).join("; ");
      this.failure(e, "invalid_config", `invalid config: ${issues}`);
      throw new Error(`plugin ${e.def.id}: ${e.error}`);
    }
    return result.data;
  }

  private async mount(e: Entry, input: unknown = {}, config = this.parse(e, input)): Promise<void> {
    const def = e.def;
    this.transition(e, "mounting");
    const component = {
      name: def.id,
      inject: def.inject ?? [],
      apply: async (ctx: Context, cfg: unknown) => {
        const registry = this.ctx.playbooks;
        registry?.setAvailable(def.id, false);
        ctx.effect(() => () => {
          registry?.setAvailable(def.id, false);
          e.lifecycle.lastStoppedAt = Date.now();
          if (e.enabled && e.lifecycle.state !== "error") this.transition(e, "mounting");
        }, "plugin:lifecycle");
        try { await def.apply(ctx, cfg); }
        catch (err) {
          this.failure(e, "mount_failed", errorText(err));
          this.transition(e, "error");
          throw err;
        }
        e.lifecycle.generation++;
        e.lifecycle.lastMountedAt = Date.now();
        e.lifecycle.lastError = null;
        this.transition(e, "active");
        registry?.setAvailable(def.id, true);
      },
    };
    const previous = e.config;
    const fiber = this.ctx.use(component, config);
    e.fiber = fiber;
    e.config = input;
    e.enabled = true;
    e.seq = ++this.seq;
    try {
      await fiber;
    } catch (err) {
      this.log?.error("plugin failed to start", { plugin: def.id, err });
      await this.unmount(e);
      this.failure(e, "mount_failed", errorText(err));
      e.config = previous;
      throw err;
    }
    delete e.error;
    this.log?.info("plugin enabled", { plugin: def.id, active: fiber.state === FIBER_ACTIVE });
  }

  private async unmount(e: Entry, reloading = false): Promise<void> {
    const fiber = e.fiber;
    e.enabled = false;
    e.fiber = undefined;
    if (!fiber) return;
    if (!reloading) this.transition(e, "draining");
    try {
      await Promise.all([this.ctx.playbooks?.drain(e.def.id), e.def.drain?.()]);
      await fiber.dispose();
    } catch (err) {
      this.failure(e, "stop_failed", errorText(err));
      throw err;
    }
    this.log?.info("plugin disabled", { plugin: e.def.id });
  }

  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }
}
