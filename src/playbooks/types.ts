import type { z } from "zod";
import type { CoverageGap, ReadOnlyHttpClient } from "../connectors";
import type { ScheduledJob } from "../db/repo/jobs";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import type { SecretsVault } from "../secrets/vault";

export type { CoverageGap };

/**
 * Everything one playbook stage may use (§12.3.3). Stages never see the
 * Telegram port, the database or the tool executor: collection goes through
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
  vault?: Pick<SecretsVault, "configured" | "resolveForPlaybook">;
  /** Requests run on the owner's behalf (proxy-less direct access policy). */
  byOwner: boolean;
  /** Bot-wide time zone; playbooks may override it with their own param. */
  timeZone: string;
  /** Previous successful commit time, null on the very first run. */
  lastSuccessfulRunAt: number | null;
  /** Records a coverage gap found after collection (analysis, enrichment); it reaches the report and `task_runs`. */
  addGap(gap: CoverageGap): void;
  log: Logger;
}

export interface PlaybookCollectResult<TCollected> {
  collected: TCollected;
  /** Everything that could not be checked; never silently treated as "no risk". */
  coverageGaps: CoverageGap[];
}

export interface PlaybookRender<TState> {
  /** `deliver` sends the report and commits; `skipped` sends nothing and keeps the old state. */
  outcome: "deliver" | "skipped";
  markdown?: string;
  /** One-line run summary stored in `task_runs`. */
  summary: string;
  nextState: TState;
  /** File name for the folded-report `.md` attachment. */
  attachmentName?: string;
}

/** A vault credential a template needs before a job can be created from it. */
export interface PlaybookSecretRequirement {
  /** Param key holding the secret name; must also be listed in `secretParams`. */
  param: string;
  /** Suggested `kind` for the stored secret (`github_pat`, `bearer`, …). */
  kind: string;
  label: string;
  /** What the credential is and which permissions it needs. */
  hint: string;
  /** The template also runs without it (e.g. a public JSON endpoint). */
  optional?: boolean;
}

/** A user-facing param of the template's setup form; advanced params stay out of it. */
export interface PlaybookSetupField {
  label: string;
  hint?: string;
  placeholder?: string;
}

/**
 * Template metadata (§12.3.4): what creating a job from this playbook takes.
 * Both the chat tool (`job_manage action=templates`) and the Web Admin
 * "create from template" form are driven by it.
 */
export interface PlaybookSetup {
  /** 5-field cron used when the user gives no schedule. */
  defaultCron: string;
  secrets?: readonly PlaybookSecretRequirement[];
  /** Form fields in display order; keys are `paramsSchema` keys. */
  fields?: Readonly<Record<string, PlaybookSetupField>>;
}

/**
 * A three-stage Hybrid Playbook (§12.3.3): deterministic collection, an
 * optional bounded LLM analysis, then deterministic rendering. Throwing from
 * `collect` (or `PlaybookAbortError` anywhere) fails the run and preserves the
 * previous baseline.
 */
export interface PlaybookDefinition<TParams = unknown, TState = unknown, TCollected = unknown, TAnalysis = unknown> {
  id: string;
  title: string;
  description: string;
  /** Stored in `task_states.schema_version`; a mismatching stored state is treated as absent. */
  schemaVersion: number;
  paramsSchema: z.ZodType<TParams>;
  stateSchema: z.ZodType<TState>;
  /** Param keys that bind vault secrets: only the owner may set them. */
  secretParams?: readonly string[];
  /** Template metadata for creating jobs; absent means "params only, daily 09:00". */
  setup?: PlaybookSetup;
  collect(ctx: PlaybookContext<TParams>, prevState: TState | null): Promise<PlaybookCollectResult<TCollected>>;
  analyze?(ctx: PlaybookContext<TParams>, collected: TCollected, prevState: TState | null): Promise<TAnalysis>;
  render(
    ctx: PlaybookContext<TParams>,
    input: { collected: TCollected; analysis: TAnalysis | undefined; prevState: TState | null; coverageGaps: CoverageGap[] },
  ): PlaybookRender<TState> | Promise<PlaybookRender<TState>>;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry of playbook definitions
export type AnyPlaybookDefinition = PlaybookDefinition<any, any, any, any>;

export interface PlaybookRunResult {
  status: "success" | "skipped" | "failed";
  summary: string;
  coverageGaps: CoverageGap[];
  /** Telegram message ids of the delivered report (or failure notice). */
  messageIds: number[];
  error?: string;
}

/** A failure that must stop the run without touching the baseline (auth, missing secret, partial repo list). */
export class PlaybookAbortError extends Error {
  override name = "PlaybookAbortError";
  constructor(
    message: string,
    readonly coverageGaps: CoverageGap[] = [],
  ) {
    super(message);
  }
}

/** Compiled-in playbooks, registered by the `playbooks-builtin` plugin (§12.3.4). */
export class PlaybookRegistry {
  private readonly byId = new Map<string, AnyPlaybookDefinition>();

  /** Adds a playbook; the returned disposer removes exactly this definition. */
  register(def: AnyPlaybookDefinition): () => void {
    if (this.byId.has(def.id)) throw new Error(`duplicate playbook id: ${def.id}`);
    this.byId.set(def.id, def);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.byId.get(def.id) === def) this.byId.delete(def.id);
    };
  }

  get(id: string): AnyPlaybookDefinition | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  list(): AnyPlaybookDefinition[] {
    return [...this.byId.values()];
  }
}
