import type { CoverageGap, ReadOnlyHttpClient } from "../connectors";
import type { PlaybookShape } from "../sdk/contract/playbook";
import type { ScheduledJob } from "../db/repo/jobs";
import { LocalizedError, msg, type Msg } from "../i18n";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import type { SecretsVault } from "../secrets/vault";

export type { CoverageGap };
export { PlaybookAbortError } from "../sdk/contract/playbook";
export type {
  PlaybookCollectResult,
  PlaybookRender,
  PlaybookSecretRequirement,
  PlaybookSetup,
  PlaybookSetupField,
} from "../sdk/contract/playbook";

/**
 * Everything one playbook stage may use (§12.3.3). Stages never see the
 * channel port, the database or the tool executor: collection goes through
 * the read-only HTTP connector, secrets through the vault's playbook
 * allowlist, and delivery/commit stay in `PlaybookRunner`.
 */
export interface PlaybookContext<TParams = unknown> {
  job: ScheduledJob;
  params: TParams;
  /** Run start (epoch ms); every stage sees the same clock. */
  now: number;
  signal?: AbortSignal;
  llm: LlmClient;
  http: ReadOnlyHttpClient;
  /** Absent when the bootstrap has no vault; playbooks needing one must fail the run. */
  vault?: Pick<SecretsVault, "configured" | "resolveForPlaybook" | "resolveForPlugin">;
  /** Requests run on the owner's behalf (proxy-less direct access policy). */
  byOwner: boolean;
  /** Preview stages have read-only plugin storage. */
  dryRun?: boolean;
  /** Bot-wide time zone; playbooks may override it with their own param. */
  timeZone: string;
  /** Previous successful commit time, null on the very first run. */
  lastSuccessfulRunAt: number | null;
  /** Records a coverage gap found after collection (analysis, enrichment); it reaches the report and `task_runs`. */
  addGap(gap: CoverageGap): void;
  log: Logger;
}

/**
 * A three-stage Hybrid Playbook (§12.3.3): deterministic collection, an
 * optional bounded LLM analysis, then deterministic rendering. Throwing from
 * `collect` (or `PlaybookAbortError` anywhere) fails the run and preserves the
 * previous baseline. The shape is part of the plugin contract; inside the core
 * a stage sees the full `PlaybookContext`.
 */
export interface PlaybookDefinition<TParams = unknown, TState = unknown, TCollected = unknown, TAnalysis = unknown, TContext = PlaybookContext<TParams>>
  extends PlaybookShape<TParams, TState, TCollected, TAnalysis, TContext> {}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry of playbook definitions
export type AnyPlaybookDefinition = PlaybookDefinition<any, any, any, any>;

export interface PlaybookRunResult {
  status: "success" | "skipped" | "failed";
  summary: string;
  coverageGaps: CoverageGap[];
  /** Message ids of the delivered report (or failure notice). */
  messageIds: string[];
  /** Why the run failed, as stored (the installation's default locale). */
  error?: string;
  /** The same reason, worded for each reader (an owner notice about the job). */
  reason?: Msg;
}

export class TemplateUnavailableError extends LocalizedError {
  constructor() { super(msg("jobs.template.unavailable")); }
}

type RegisteredTemplate = AnyPlaybookDefinition & { pluginId: string };

export class PlaybookRegistry {
  private readonly templates = new Map<string, RegisteredTemplate>();
  private readonly owners = new Map<string, string>();
  private readonly hidden = new Set<string>();
  private readonly runs = new Map<string, Set<Promise<unknown>>>();
  private readonly listeners = new Set<(id: string) => void>();

  /** The plugin a playbook belongs to. */
  ownerOf(id: string): string | undefined {
    return this.owners.get(id);
  }

  reserve(id: string, pluginId: string): void {
    const owner = this.owners.get(id);
    if (owner && owner !== pluginId) throw new Error(`duplicate playbook id: ${id} (owned by ${owner})`);
    this.owners.set(id, pluginId);
  }

  reserveAll(ids: readonly string[], pluginId: string): void {
    for (const id of ids) {
      const owner = this.owners.get(id);
      if (owner && owner !== pluginId) throw new Error(`duplicate playbook id: ${id} (owned by ${owner})`);
    }
    for (const id of ids) this.reserve(id, pluginId);
  }

  releaseReservation(id: string, pluginId: string): void {
    if (!this.templates.has(id) && this.owners.get(id) === pluginId) this.owners.delete(id);
  }

  async unregister(id: string, pluginId: string): Promise<void> {
    if (this.templates.get(id)?.pluginId !== pluginId) return;
    await this.drain(pluginId);
    this.templates.delete(id);
    this.releaseReservation(id, pluginId);
    this.setAvailable(pluginId, true);
  }

  register(def: AnyPlaybookDefinition, pluginId: string): () => void {
    this.reserve(def.id, pluginId);
    if (this.templates.has(def.id)) throw new Error(`duplicate playbook id: ${def.id}`);
    const registered = { ...def, pluginId };
    this.templates.set(def.id, registered);
    if (this.has(def.id)) this.changed(def.id);
    return () => {
      if (this.templates.get(def.id) !== registered) return;
      this.templates.delete(def.id);
      this.changed(def.id);
    };
  }

  onChange(listener: (id: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(id: string): void {
    for (const listener of this.listeners) listener(id);
  }

  setAvailable(pluginId: string, available: boolean): void {
    if (available === !this.hidden.has(pluginId)) return;
    if (available) this.hidden.delete(pluginId);
    else this.hidden.add(pluginId);
    for (const def of this.templates.values()) if (def.pluginId === pluginId) this.changed(def.id);
  }

  async drain(pluginId: string): Promise<void> {
    this.setAvailable(pluginId, false);
    await Promise.allSettled(this.runs.get(pluginId) ?? []);
  }

  async use<T>(id: string, run: (def: RegisteredTemplate) => Promise<T>): Promise<T> {
    const def = this.get(id);
    if (!def) throw new TemplateUnavailableError();
    const active = this.runs.get(def.pluginId) ?? new Set();
    this.runs.set(def.pluginId, active);
    const pending = run(def);
    active.add(pending);
    try { return await pending; }
    finally { active.delete(pending); }
  }

  get(id: string): RegisteredTemplate | undefined {
    const def = this.templates.get(id);
    return def && !this.hidden.has(def.pluginId) ? def : undefined;
  }

  has(id: string): boolean { return Boolean(this.get(id)); }

  list(): RegisteredTemplate[] {
    return [...this.templates.values()].filter((def) => !this.hidden.has(def.pluginId));
  }
}
