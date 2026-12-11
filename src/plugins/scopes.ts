/**
 * Where a plugin is switched on (PL-2).
 *
 * An enabled plugin is not automatically active in every conversation. A
 * plugin that only adds tools, commands or playbooks is on everywhere; one
 * that reads messages, member events, reactions, history or memory is on
 * nowhere until the operator (or a moderator, for their own conversation)
 * switches it on. A row in `plugin_scopes` overrides the default either way.
 *
 * The answer is asked on every message, so the rows are kept in memory.
 */
import type { PluginScopeRow, PluginScopesRepo } from "../db/repo/plugin-scopes";
import { parseScopeKey } from "../scope";
import type { PluginPermissions } from "../sdk/types";
import { needsConversationOptIn } from "./permissions";

export interface PluginScopeState {
  enabled: boolean;
  /** What the plugin does where nobody decided. */
  byDefault: boolean;
  /** The decision taken for this conversation, when there is one. */
  override: boolean | null;
}

export type PluginScopeListener = (pluginId: string) => void;

const keyOf = (pluginId: string, scopeKey: string) => `${pluginId}\n${scopeKey}`;

export class PluginScopes {
  private readonly overrides = new Map<string, boolean>();
  /** Running plugins and whether they wait to be switched on per conversation. */
  private readonly optIn = new Map<string, boolean>();
  private readonly listeners = new Set<PluginScopeListener>();

  constructor(private readonly repo: Pick<PluginScopesRepo, "all" | "listFor" | "set" | "clear" | "purge">) {
    for (const row of repo.all()) this.overrides.set(keyOf(row.pluginId, row.scopeKey), row.enabled);
  }

  /** Called while a plugin is mounted; the disposer forgets it again. */
  declare(pluginId: string, permissions: PluginPermissions): () => void {
    this.optIn.set(pluginId, needsConversationOptIn(permissions));
    this.changed(pluginId);
    return () => {
      this.optIn.delete(pluginId);
      this.changed(pluginId);
    };
  }

  /** Whether a running plugin is on where nobody decided; false for a plugin that is not running. */
  defaultFor(pluginId: string): boolean {
    const optIn = this.optIn.get(pluginId);
    return optIn === undefined ? false : !optIn;
  }

  isEnabled(pluginId: string, scopeKey: string): boolean {
    if (!this.optIn.has(pluginId)) return false;
    return this.overrides.get(keyOf(pluginId, scopeKey)) ?? this.defaultFor(pluginId);
  }

  state(pluginId: string, scopeKey: string): PluginScopeState {
    const override = this.overrides.get(keyOf(pluginId, scopeKey)) ?? null;
    const byDefault = this.defaultFor(pluginId);
    return { enabled: this.optIn.has(pluginId) && (override ?? byDefault), byDefault, override };
  }

  /** The decisions taken for a plugin, by conversation. */
  overridesFor(pluginId: string): PluginScopeRow[] {
    return this.repo.listFor(pluginId);
  }

  /** Scope keys where the plugin was switched on explicitly. */
  enabledOverrides(pluginId: string): string[] {
    const prefix = `${pluginId}\n`;
    const keys: string[] = [];
    for (const [key, enabled] of this.overrides) if (enabled && key.startsWith(prefix)) keys.push(key.slice(prefix.length));
    return keys;
  }

  /** Switches a plugin on or off in one conversation; `null` returns it to the plugin's default. */
  set(pluginId: string, scopeKey: string, enabled: boolean | null, updatedBy: string): void {
    if (!parseScopeKey(scopeKey)) throw new RangeError(`not a conversation: ${scopeKey}`);
    if (enabled === null) {
      this.repo.clear(pluginId, scopeKey);
      this.overrides.delete(keyOf(pluginId, scopeKey));
    } else {
      this.repo.set(pluginId, scopeKey, enabled, updatedBy);
      this.overrides.set(keyOf(pluginId, scopeKey), enabled);
    }
    this.changed(pluginId);
  }

  /** Drops every decision about a plugin (it was uninstalled). */
  purge(pluginId: string): void {
    this.repo.purge(pluginId);
    const prefix = `${pluginId}\n`;
    for (const key of this.overrides.keys()) if (key.startsWith(prefix)) this.overrides.delete(key);
  }

  /** Drops what is cached about a conversation after its rows were deleted with the chat. */
  forgetScope(scopeKey: string): void {
    const suffix = `\n${scopeKey}`;
    for (const key of this.overrides.keys()) if (key.endsWith(suffix)) this.overrides.delete(key);
  }

  /** Called after a plugin starts, stops or is switched somewhere. The listener must not throw. */
  onChange(listener: PluginScopeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(pluginId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(pluginId);
      } catch {
        // A listener only refreshes derived state.
      }
    }
  }
}
