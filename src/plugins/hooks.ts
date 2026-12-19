/**
 * What plugins hang on the conversation flow: readers of
 * messages, member events and reactions, and slash commands.
 *
 * A reader never sits in the turn path. An event is copied into the queue of
 * every plugin that is switched on in that conversation and handled there one
 * at a time; a handler has two seconds, and when a plugin falls behind, its
 * oldest waiting events are dropped. Nothing a handler returns or throws can
 * block or change a message. An event for a plugin that is still starting
 * waits for it within the same two seconds: one deadline covers the wait and
 * the handler. One it cannot be handed to (the plugin did not finish starting
 * in time, failed to start, or was stopped while the event waited) is counted
 * as dropped; one for a conversation the plugin was switched off in meanwhile
 * is skipped and counted nowhere.
 */
import { detachedFromJob } from "../util/attribution";
import type { Logger } from "../logger";
import type { Capability, Scope, ScopeType } from "../scope";
import type { Locale } from "../i18n";
import type { PluginMemberEvent, PluginMessage, PluginReactionEvent } from "../sdk/types";
import type { PluginScopes } from "./scopes";

export const HOOK_TIMEOUT_MS = 2_000;
export const HOOK_QUEUE_LIMIT = 100;
/** A plugin with this many timed-out handlers still running gets no further events until one of them ends. */
export const HOOK_STUCK_LIMIT = 3;

export interface HookEvents {
  message: PluginMessage;
  member: PluginMemberEvent;
  reaction: PluginReactionEvent;
}
export const HOOK_KINDS = ["message", "member", "reaction"] as const;
export type HookKind = keyof HookEvents;

/** Runs one handler of a plugin; `signal` aborts when its time is up. */
export type HookDeliver<K extends HookKind> = (event: HookEvents[K], signal: AbortSignal) => unknown;

/**
 * Whether the subscriber can take an event now: resolves once its plugin finished starting (true) or will never
 * take it (false: the plugin failed to start or was stopped). `signal` aborts when the event's time is up; the
 * subscriber then resolves false and lets go of the wait, so a plugin that never finishes starting holds nothing
 * per event.
 */
export type HookReady = (signal: AbortSignal) => boolean | Promise<boolean>;

/** What a handler returns when it did not take the event: the mount was not active (dropped) or the conversation is off (skipped). */
export const HOOK_DROPPED: unique symbol = Symbol("hook-dropped");
export const HOOK_SKIPPED: unique symbol = Symbol("hook-skipped");

interface Subscriber<K extends HookKind> {
  deliver: HookDeliver<K>;
  ready?: HookReady;
}

/** A slash command as the core runs it: the caller and the conversation come from the channel event. */
export interface CommandInvocation {
  scope: Scope;
  chatTitle: string;
  caller: { id: string | null; name: string; isOwner: boolean; caps: ReadonlySet<Capability> };
  isOwnerDm: boolean;
  /** The command as typed, lower-cased, without `/` and bot suffix. */
  command: string;
  args: string;
  messageId: string;
  threadId?: string;
}

export interface PluginCommandEntry {
  pluginId: string;
  name: string;
  description: string;
  descriptions?: Partial<Record<Locale, string>>;
  usage?: string;
  anyOf: readonly Capability[];
  scopes: readonly ScopeType[];
  ownerDmOnly: boolean;
  /** Runs the plugin's handler; throws `PluginToolError` for a failure the caller should read. */
  run(invocation: CommandInvocation): Promise<void>;
}

export interface HookStats {
  delivered: number;
  failed: number;
  timedOut: number;
  dropped: number;
  /** Unsettled handlers from earlier mounts, omitted when there are none. */
  retiredPending?: number;
}

interface Queue {
  items: Array<() => Promise<void>>;
  running: boolean;
  stats: HookStats;
  /** When the last "falling behind" warning was logged. */
  warnedAt: number;
  /** Running handlers, including those that ignored their deadline. */
  pending: number;
}

export interface PluginHooksOptions {
  scopes: Pick<PluginScopes, "isEnabled">;
  log: Logger;
  timeoutMs?: number;
  queueLimit?: number;
}

export class PluginHooks {
  private readonly subscribers: { [K in HookKind]: Map<string, Set<Subscriber<K>>> } = {
    message: new Map(),
    member: new Map(),
    reaction: new Map(),
  };
  private readonly commands = new Map<string, PluginCommandEntry>();
  private readonly diagnostics = new Map<string, HookStats>();
  private readonly queues = new Map<string, Queue>();
  private readonly commandListeners = new Set<() => void>();
  private readonly timeoutMs: number;
  private readonly queueLimit: number;

  constructor(private readonly options: PluginHooksOptions) {
    this.timeoutMs = options.timeoutMs ?? HOOK_TIMEOUT_MS;
    this.queueLimit = options.queueLimit ?? HOOK_QUEUE_LIMIT;
  }

  /**
   * Subscribes a plugin to one kind of event; returns a disposer. `ready` is asked before each delivery (an event
   * queued before the disposer ran still asks it), so a subscriber whose plugin is starting or has stopped says so.
   */
  on<K extends HookKind>(kind: K, pluginId: string, deliver: HookDeliver<K>, ready?: HookReady): () => void {
    const byPlugin = this.subscribers[kind] as Map<string, Set<Subscriber<K>>>;
    let set = byPlugin.get(pluginId);
    if (!set) byPlugin.set(pluginId, (set = new Set()));
    const subscriber: Subscriber<K> = { deliver, ...(ready ? { ready } : {}) };
    set.add(subscriber);
    return () => {
      if (!set.delete(subscriber)) return;
      if (set.size === 0 && byPlugin.get(pluginId) === set) byPlugin.delete(pluginId);
      if (Object.values(this.subscribers).some((listeners) => listeners.has(pluginId))) return;
      const queue = this.queues.get(pluginId);
      if (!queue) return;
      this.queues.delete(pluginId);
      queue.stats.dropped += queue.items.length;
      queue.items.length = 0;
      if (queue.pending) queue.stats.retiredPending = (queue.stats.retiredPending ?? 0) + queue.pending;
    };
  }

  /** Whether anyone listens for this kind of event at all (lets the caller skip building it). */
  has(kind: HookKind): boolean {
    return this.subscribers[kind].size > 0;
  }

  /** Hands an event to every plugin that is switched on in its conversation. Never throws, never waits. */
  emit<K extends HookKind>(kind: K, scopeKey: string, event: HookEvents[K]): void {
    const byPlugin = this.subscribers[kind] as Map<string, Set<Subscriber<K>>>;
    for (const [pluginId, handlers] of byPlugin) {
      if (!this.options.scopes.isEnabled(pluginId, scopeKey)) continue;
      // Its own copy: what one plugin does to an event, no other plugin sees.
      const copy = structuredClone(event);
      for (const { deliver, ready } of handlers) this.enqueue(pluginId, kind, scopeKey, (signal) => deliver(copy, signal), ready);
    }
  }

  private enqueue(pluginId: string, kind: HookKind, scopeKey: string, work: (signal: AbortSignal) => unknown, ready?: HookReady): void {
    let queue = this.queues.get(pluginId);
    if (!queue) {
      const stats = this.diagnostics.get(pluginId) ?? { delivered: 0, failed: 0, timedOut: 0, dropped: 0 };
      this.diagnostics.set(pluginId, stats);
      queue = { items: [], running: false, stats, warnedAt: 0, pending: 0 };
      this.queues.set(pluginId, queue);
    }
    const q = queue;
    if (q.items.length >= this.queueLimit) {
      q.items.shift();
      q.stats.dropped++;
      const now = Date.now();
      if (now - q.warnedAt > 60_000) {
        q.warnedAt = now;
        this.options.log.warn("plugin falls behind; dropping its oldest waiting events", { plugin: pluginId, dropped: q.stats.dropped });
      }
    }
    q.items.push(async () => {
      // The event waited: the plugin may have been switched off in this conversation meanwhile. A subscriber with a
      // ready check is asked about its mount first: a mount that failed or stopped also withdraws its scopes, and an
      // event it never takes is counted as dropped, not skipped as if only the conversation were off.
      if (!ready && !this.options.scopes.isEnabled(pluginId, scopeKey)) return;
      // Allow one fresh mount after a full stall, but never accumulate unlimited work across replacements.
      if (q.pending >= HOOK_STUCK_LIMIT || q.pending + (q.stats.retiredPending ?? 0) >= 2 * HOOK_STUCK_LIMIT) {
        q.stats.dropped++;
        return;
      }
      // One deadline for the whole delivery: waiting for a plugin that is still starting, then its handler.
      const deadline = Date.now() + this.timeoutMs;
      // A plugin that cannot take the event in time (or ever) loses it, counted.
      if ((ready && !(await this.whenReady(ready, deadline))) || this.queues.get(pluginId) !== q) {
        q.stats.dropped++;
        return;
      }
      // Its mount can take it; the conversation may be off (switched off while it waited, or while the plugin started).
      if (ready && !this.options.scopes.isEnabled(pluginId, scopeKey)) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        q.stats.dropped++;
        return;
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          controller.abort(new Error("timeout"));
          resolve("timeout");
        }, remaining);
      });
      try {
        q.pending++;
        const running = Promise.resolve().then(() => this.queues.get(pluginId) === q ? work(controller.signal) : HOOK_DROPPED)
          .then((result) => (result === HOOK_DROPPED ? "dropped" as const : result === HOOK_SKIPPED ? "skipped" as const : "done" as const))
          .finally(() => {
            q.pending--;
            if (this.queues.get(pluginId) !== q && q.stats.retiredPending) {
              q.stats.retiredPending--;
              if (!q.stats.retiredPending) delete q.stats.retiredPending;
            }
          });
        const outcome = await Promise.race([running, timeout]);
        if (outcome === "timeout") {
          q.stats.timedOut++;
          this.options.log.warn("plugin handler ran out of time", { plugin: pluginId, event: kind, timeoutMs: this.timeoutMs });
        } else if (outcome === "dropped") {
          q.stats.dropped++;
        } else if (outcome === "done") {
          q.stats.delivered++;
        }
      } catch (err) {
        q.stats.failed++;
        this.options.log.warn("plugin handler failed", { plugin: pluginId, event: kind, err });
      } finally {
        clearTimeout(timer);
      }
    });
    // The queue is shared by every conversation: its drain is never part of a job's run.
    if (!q.running) void detachedFromJob(() => this.drain(q));
  }

  /**
   * `ready`, or false when it throws or has not answered by the deadline. Its signal is aborted when this returns,
   * whatever the answer, so the subscriber drops its wait; the timer is always cleared.
   */
  private async whenReady(ready: HookReady, deadline: number): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
    let onAbort: (() => void) | undefined;
    const expired = new Promise<false>((resolve) => {
      onAbort = () => resolve(false);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([Promise.resolve().then(() => ready(controller.signal)).then((ok) => ok === true, () => false), expired]);
    } finally {
      clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      controller.abort();
    }
  }

  private async drain(queue: Queue): Promise<void> {
    queue.running = true;
    try {
      for (let next = queue.items.shift(); next; next = queue.items.shift()) await next();
    } finally {
      queue.running = false;
    }
  }

  /** Resolves once every queued event was handled (tests and shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      const busy = [...this.queues.values()].some((q) => q.running || q.items.length > 0);
      if (!busy) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  stats(pluginId: string): HookStats {
    return { ...(this.diagnostics.get(pluginId) ?? { delivered: 0, failed: 0, timedOut: 0, dropped: 0 }) };
  }

  /** Event kinds this plugin currently has at least one active subscriber for. */
  subscribedKinds(pluginId: string): HookKind[] {
    return HOOK_KINDS.filter((kind) => (this.subscribers[kind].get(pluginId)?.size ?? 0) > 0);
  }

  // ---------------------------------------------------------------- commands

  /** Registers a slash command; a name another plugin holds is refused. Returns a disposer. */
  registerCommand(entry: PluginCommandEntry): () => void {
    const holder = this.commands.get(entry.name);
    if (holder) throw new Error(`command /${entry.name} is already registered by plugin ${holder.pluginId}`);
    this.commands.set(entry.name, entry);
    this.commandsChanged();
    return () => {
      if (this.commands.get(entry.name) === entry) {
        this.commands.delete(entry.name);
        this.commandsChanged();
      }
    };
  }

  /** The command of this name, when its plugin is switched on in the conversation. */
  command(name: string, scopeKey: string): PluginCommandEntry | undefined {
    const entry = this.commands.get(name);
    return entry && this.options.scopes.isEnabled(entry.pluginId, scopeKey) ? entry : undefined;
  }

  /** Every registered command, sorted by name. */
  allCommands(): PluginCommandEntry[] {
    return [...this.commands.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The commands a conversation offers, sorted by name. */
  commandsFor(scopeKey: string): PluginCommandEntry[] {
    return this.allCommands().filter((entry) => this.options.scopes.isEnabled(entry.pluginId, scopeKey));
  }

  /** Called when a command appears or goes away. The listener must not throw. */
  onCommandsChanged(listener: () => void): () => void {
    this.commandListeners.add(listener);
    return () => this.commandListeners.delete(listener);
  }

  private commandsChanged(): void {
    for (const listener of this.commandListeners) {
      try {
        listener();
      } catch {
        // A listener only refreshes what a platform shows in its command menu.
      }
    }
  }
}
