/**
 * Compile-time plugin manifest and runtime hot enable/disable (§12.2.1).
 *
 * Every plugin is a static `PluginDefinition` compiled into the binary; there
 * is no dynamic code loading. "Hot plugging" means disposing a plugin's Cordis
 * fiber (which tears down every `ctx.effect()`, listener, timer, tool and
 * channel it registered, in LIFO order) and mounting it again with a new
 * config, without restarting the process.
 */
import type { Context, Fiber } from "cordis";
import type { z } from "zod";
import type { Logger } from "../logger";
import { FIBER_ACTIVE } from "./context";

/** What an extension plugin registered in its current mount (§8.3). */
export interface PluginContributions {
  tools: string[];
  playbooks: string[];
  intervals: number;
}

export interface PluginDefinition<TConfig = unknown> {
  /** Stable id (`channel-telegram`); also the Cordis component name. */
  id: string;
  name: string;
  description: string;
  /** `builtin` (default) uses the full kernel; `extension` is an SDK plugin from `plugins/`. */
  kind?: "builtin" | "extension";
  /** The plugin's own version (extension plugins). */
  version?: string;
  /** Live registrations of the current mount, for status views. */
  contributions?(): PluginContributions;
  /** Mounted by `PluginManager.startDefaults()`. */
  defaultEnabled: boolean;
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

export interface PluginStatus {
  id: string;
  name: string;
  description: string;
  kind: "builtin" | "extension";
  version?: string;
  contributes?: PluginContributions;
  /** Requested on (the manager mounted it and has not disposed it). */
  enabled: boolean;
  /** Its fiber is running (applied, all injected services present). */
  active: boolean;
  /** Last mount or config error. */
  error?: string;
}

interface Entry {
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
    for (const id of def.templateIds ?? []) this.ctx.playbooks?.reserve(id, def.id);
    this.entries.set(def.id, { def, enabled: false, seq: 0 });
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Last validated configuration, including settings saved while disabled. */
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
      await this.mount(e, this.parse(e, config ?? e.config));
      return this.statusOf(e);
    });
  }

  /** Disposes a plugin's fiber; every resource it registered is released. */
  disable(id: string): Promise<PluginStatus> {
    return this.locked(id, async () => {
      const e = this.entry(id);
      await this.unmount(e);
      return this.statusOf(e);
    });
  }

  /**
   * Re-mounts a plugin with a new config. The config is validated first, so a
   * bad config leaves the running instance untouched.
   */
  reload(id: string, config?: unknown): Promise<PluginStatus> {
    return this.locked(id, async () => {
      const e = this.entry(id);
      const parsed = this.parse(e, config ?? e.config);
      if (!e.enabled) {
        e.config = parsed;
        delete e.error;
        return this.statusOf(e);
      }
      const previous = e.config;
      await this.unmount(e);
      try {
        await this.mount(e, parsed);
      } catch (err) {
        await this.mount(e, previous);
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
    const enabled = [...this.entries.values()].filter((e) => e.enabled).sort((a, b) => b.seq - a.seq);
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

  private statusOf(e: Entry): PluginStatus {
    return {
      id: e.def.id,
      name: e.def.name,
      description: e.def.description,
      kind: e.def.kind ?? "builtin",
      ...(e.def.version ? { version: e.def.version } : {}),
      contributes: {
        tools: [], intervals: 0,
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
      e.error = `invalid config: ${issues}`;
      throw new Error(`plugin ${e.def.id}: ${e.error}`);
    }
    return result.data;
  }

  private async mount(e: Entry, config: unknown): Promise<void> {
    const def = e.def;
    const component = {
      name: def.id,
      inject: def.inject ?? [],
      apply: async (ctx: Context, cfg: unknown) => {
        const registry = this.ctx.playbooks;
        registry?.setAvailable(def.id, false);
        await def.apply(ctx, cfg);
        registry?.setAvailable(def.id, true);
      },
    };
    const previous = e.config;
    const fiber = this.ctx.use(component, config);
    e.fiber = fiber;
    e.config = config;
    e.enabled = true;
    e.seq = ++this.seq;
    try {
      await fiber;
    } catch (err) {
      e.error = errorText(err);
      this.log?.error("plugin failed to start", { plugin: def.id, err });
      await this.unmount(e);
      e.config = previous;
      throw err;
    }
    delete e.error;
    this.log?.info("plugin enabled", { plugin: def.id, active: fiber.state === FIBER_ACTIVE });
  }

  private async unmount(e: Entry): Promise<void> {
    const fiber = e.fiber;
    e.enabled = false;
    e.fiber = undefined;
    if (!fiber) return;
    await this.ctx.playbooks?.drain(e.def.id);
    await fiber.dispose();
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
