import { isDeepStrictEqual } from "node:util";
import type { OwnerDirectory } from "../auth";
import type { ActionPort } from "../channels/action-port";
import type { ButtonRows, MessageButton } from "../channels/types";
import { escapeHtml } from "../format/html";
import type { CoverageGap, ReadOnlyHttpClient } from "../connectors";
import type { ScheduledJob } from "../db/repo/jobs";
import type { TaskStatesRepo } from "../db/repo/task-states";
import type { ActionTokenStore } from "../format/action-tokens";
import { chatLocale, defaultLocale, errorParam, LocalizedError, msg, t, type Locale, type Param } from "../i18n";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import type { SecretsVault } from "../secrets/vault";
import { formatLocal, localDate } from "../util/time";
import {
  type AnyPlaybookDefinition,
  PlaybookAbortError,
  type PlaybookContext,
  type PlaybookRegistry,
  type PlaybookRunResult,
} from "./types";
import { issuesParam, paramText } from "./util";

/** Reports with more table rows than this fold their detail table (§12.2.2). */
export const PLAYBOOK_COLLAPSE_AFTER_ROWS = 20;

/** Strip undefined-valued own properties on plain objects so JSON round-tripping matches Zod optional fields. */
function stripUndefined(value: unknown, active = new Set<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (active.has(value)) return value;
  if (Array.isArray(value)) {
    // Keep exotic arrays untouched so dropped extra properties still fail comparison.
    if (Object.getOwnPropertySymbols(value).length > 0) return value;
    for (const key of Object.keys(value)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || String(index) !== key || index >= value.length) return value;
    }
    active.add(value);
    try {
      return value.map((item) => stripUndefined(item, active));
    } finally {
      active.delete(value);
    }
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  if (Object.getOwnPropertySymbols(value).length > 0 || typeof (value as { toJSON?: unknown }).toJSON === "function") return value;
  active.add(value);
  try {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      Object.defineProperty(out, key, {
        value: stripUndefined(entry, active),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    active.delete(value);
  }
}

/** Detach the snapshot from plugin objects and require a stable read on the next run. */
function checkedState(def: AnyPlaybookDefinition, value: unknown): unknown {
  const next = def.stateSchema.parse(value);
  const snapshot: unknown = JSON.parse(JSON.stringify(next));
  if (!isDeepStrictEqual(snapshot, stripUndefined(next))) throw new Error("Lossy JSON state");
  const restored = def.stateSchema.safeParse(structuredClone(snapshot));
  if (!restored.success || !isDeepStrictEqual(stripUndefined(restored.data), snapshot)) throw new Error("Unstable state schema");
  return snapshot;
}

export interface PlaybookRunnerDeps {
  /** The preview runner supplies isolated delivery and history sinks. */
  dryRun?: boolean;
  registry: Pick<PlaybookRegistry, "use"> & Partial<Pick<PlaybookRegistry, "ownerOf">>;
  /** Whether a plugin is switched on in a conversation; a job of a plugin that is off there is skipped. */
  pluginEnabledIn?: (pluginId: string, scopeKey: string) => boolean;
  taskStates: Pick<TaskStatesRepo, "getState" | "commitSuccess" | "recordFailure" | "recordSkipped">;
  port: Pick<ActionPort, "sendRichMarkdown" | "sendHtml" | "sendDocumentBuffer">;
  llm: LlmClient;
  http: ReadOnlyHttpClient;
  vault?: Pick<SecretsVault, "configured" | "resolveForPlaybook" | "resolveForPlugin">;
  /** Inline buttons under the report (export the full Markdown / run again now). */
  actions?: Pick<ActionTokenStore, "issue">;
  jobs?: { runNow(id: string): boolean };
  jobExists?: (id: string) => boolean;
  timeZone: string;
  /** Only jobs created by an owner may bind vault secrets. */
  owners: Pick<OwnerDirectory, "isOwner">;
  /**
   * Conversations, for the locale of the target chat (failure notice, report
   * buttons, coverage gaps of the state); without them the installation's default.
   */
  chats?: { getChat(scopeKey: string): { locale: Locale | null } | null };
  log: Logger;
  now?: () => number;
}

/**
 * Executes one playbook run (§12.3.2 / §12.3.3): read the job's isolated
 * state snapshot, collect → analyze → render, deliver the report, and only
 * then commit `nextState` in a single transaction. Every failure — invalid
 * params, an aborted collection, a state that fails its schema, a delivery
 * error — records a failed `task_runs` row and leaves `task_states` (and so
 * `last_successful_run_at` and the baseline) untouched.
 */
export class PlaybookRunner {
  private readonly now: () => number;

  constructor(private readonly deps: PlaybookRunnerDeps) {
    this.now = deps.now ?? Date.now;
  }

  async run(job: ScheduledJob, opts: { signal?: AbortSignal } = {}): Promise<PlaybookRunResult> {
    return this.deps.registry.use(job.playbookId ?? "", (def) => this.execute(job, def, opts));
  }

  private async execute(job: ScheduledJob, def: AnyPlaybookDefinition, opts: { signal?: AbortSignal }): Promise<PlaybookRunResult> {
    this.requireJob(job.id);
    const startedAt = this.now();
    const { taskStates, log } = this.deps;
    const title = job.title || def.title;
    const stored = taskStates.getState(job.id);
    const lastSuccessfulRunAt = stored?.lastSuccessfulRunAt ?? null;
    const locale = this.deps.chats ? chatLocale(this.deps.chats, job.scopeKey) : defaultLocale();
    const fail = (reason: Param, gaps: CoverageGap[] = []) =>
      this.fail(job, title, startedAt, lastSuccessfulRunAt, reason, gaps, locale, opts.signal);

    // A plugin acts only where it is switched on, a scheduled report included: nothing is fetched,
    // nothing is posted and the baseline stays where it is until the plugin is on again.
    const owner = this.deps.registry.ownerOf?.(def.id);
    if (owner !== undefined && this.deps.pluginEnabledIn?.(owner, job.scopeKey) === false) {
      const summary = paramText(defaultLocale(), msg("jobs.playbook.pluginOff"));
      taskStates.recordSkipped({ jobId: job.id, startedAt, finishedAt: this.now(), summary, coverageGaps: [] });
      return { status: "skipped", summary, coverageGaps: [], messageIds: [] };
    }

    const params = def.paramsSchema.safeParse(job.params);
    if (!params.success) {
      return fail(msg("jobs.playbook.invalidParams", { issues: issuesParam(params.error.issues, 4) }));
    }

    const byOwner = this.deps.owners.isOwner(job.channelInstanceId, job.createdBy);
    if (!byOwner && def.secretParams?.some((key) => params.data[key] !== undefined)) {
      return fail(msg("jobs.playbook.ownerOnlySecret"));
    }
    const gaps: CoverageGap[] = [];
    let prevState: unknown = null;
    if (stored && stored.playbookId === def.id && stored.schemaVersion === def.schemaVersion) {
      const parsed = def.stateSchema.safeParse(structuredClone(stored.state));
      if (parsed.success) prevState = parsed.data;
      else gaps.push({ area: "state", reason: t(locale, "jobs.playbook.stateInvalid") });
    } else if (stored) {
      gaps.push({ area: "state", reason: t(locale, "jobs.playbook.stateVersion") });
    }

    const ctx: PlaybookContext = {
      job,
      params: params.data,
      now: startedAt,
      ...(opts.signal ? { signal: opts.signal } : {}),
      llm: this.deps.llm,
      http: this.deps.http,
      ...(this.deps.vault ? { vault: this.deps.vault } : {}),
      dryRun: this.deps.dryRun,
      byOwner,
      timeZone: this.deps.timeZone,
      lastSuccessfulRunAt: prevState === null ? null : lastSuccessfulRunAt,
      addGap: (gap) => {
        gaps.push(gap);
      },
      log: log.child({ jobId: job.id, playbook: def.id }),
    };

    let rendered;
    const stateGaps = gaps.length;
    try {
      opts.signal?.throwIfAborted();
      const { collected, coverageGaps } = await def.collect(ctx, prevState);
      gaps.push(...coverageGaps);
      opts.signal?.throwIfAborted();
      const analysis = def.analyze ? await def.analyze(ctx, collected, prevState) : undefined;
      opts.signal?.throwIfAborted();
      rendered = await def.render(ctx, { collected, analysis, prevState, coverageGaps: [...gaps] });
      opts.signal?.throwIfAborted();
    } catch (err) {
      if (opts.signal?.aborted && !(err instanceof PlaybookAbortError)) {
        return fail(msg("jobs.playbook.abortedWith", { error: errorParam(opts.signal.reason ?? err) }), gaps);
      }
      log.warn("playbook run aborted", { jobId: job.id, playbook: def.id, err });
      return fail(errorParam(err), [...gaps, ...(err instanceof PlaybookAbortError ? err.coverageGaps : [])]);
    }

    this.requireJob(job.id);
    const incomplete = gaps.length > stateGaps;
    if (rendered.outcome === "skipped" && incomplete) return fail(gaps[stateGaps]!.reason, gaps);
    if (rendered.outcome === "skipped") {
      taskStates.recordSkipped({ jobId: job.id, startedAt, finishedAt: this.now(), summary: rendered.summary, coverageGaps: gaps });
      return { status: "skipped", summary: rendered.summary, coverageGaps: gaps, messageIds: [] };
    }

    let nextState: unknown;
    try {
      nextState = checkedState(def, rendered.nextState);
    } catch {
      log.error("playbook produced an invalid state", { jobId: job.id, playbook: def.id });
      return fail(msg("jobs.playbook.stateRejected"), gaps);
    }
    const markdown = rendered.markdown?.trim() ? rendered.markdown : rendered.summary.trim();

    let messageIds: string[];
    try {
      if (opts.signal?.aborted) return fail(msg("jobs.playbook.aborted"), gaps);
      messageIds = await this.deps.port.sendRichMarkdown(job.scopeKey, markdown, {
        collapseAfterRows: PLAYBOOK_COLLAPSE_AFTER_ROWS,
        ...(rendered.attachmentName ? { markdownAttachment: rendered.attachmentName, attachFullMarkdown: true } : {}),
        ...this.buttons(job, def, markdown, locale, rendered.attachmentName),
      });
      if (!this.deps.dryRun && !messageIds.length) throw new LocalizedError(msg("connectors.gap.emptyResponse"));
    } catch (err) {
      this.requireJob(job.id);
      // The report never arrived: the baseline must not move.
      log.warn("playbook report delivery failed", { jobId: job.id, playbook: def.id, err });
      const reason = msg("jobs.playbook.deliveryFailed", { error: errorParam(err) });
      const stored = paramText(defaultLocale(), reason);
      taskStates.recordFailure({ jobId: job.id, startedAt, finishedAt: this.now(), summary: stored, coverageGaps: gaps, error: stored });
      return { status: "failed", summary: stored, coverageGaps: gaps, messageIds: [], error: stored, reason };
    }

    this.requireJob(job.id);
    // Delivery cannot be recalled. Keep its IDs even if a reset or cancellation prevents commit.
    if (incomplete || opts.signal?.aborted || (!this.deps.dryRun && !isDeepStrictEqual(stored, taskStates.getState(job.id)))) {
      const gap = gaps[stateGaps]?.reason;
      const reason = gap ?? paramText(defaultLocale(), msg("jobs.playbook.aborted"));
      taskStates.recordFailure({ jobId: job.id, startedAt, finishedAt: this.now(), summary: rendered.summary, coverageGaps: gaps, error: reason });
      return {
        status: "failed", summary: rendered.summary, coverageGaps: gaps, messageIds, error: reason,
        ...(gap === undefined ? { reason: msg("jobs.playbook.aborted") } : {}),
      };
    }
    taskStates.commitSuccess({
      jobId: job.id,
      playbookId: def.id,
      schemaVersion: def.schemaVersion,
      nextState,
      lastSuccessfulRunAt: startedAt,
      run: { startedAt, finishedAt: this.now(), status: "success", summary: rendered.summary, coverageGaps: gaps },
    });
    return { status: "success", summary: rendered.summary, coverageGaps: gaps, messageIds };
  }

  private requireJob(id: string): void {
    if (this.deps.jobExists?.(id) === false) throw new Error("Scheduled job was removed.");
  }

  private buttons(job: ScheduledJob, def: AnyPlaybookDefinition, markdown: string, locale: Locale, attachmentName?: string): { buttons?: ButtonRows } {
    const { actions, jobs, port } = this.deps;
    if (!actions) return {};
    const row: MessageButton[] = [];
    const filename = attachmentName ?? `${def.id}-${localDate(this.now(), this.deps.timeZone).replace(/-/g, "")}.md`;
    row.push({
      text: t(locale, "jobs.playbook.export"),
      data: actions.issue({
        kind: "playbook:export",
        scopeKey: job.scopeKey,
        requiredCaps: ["task"],
        payload: { jobId: job.id },
        handler: async () => {
          await port.sendDocumentBuffer(job.scopeKey, filename, markdown);
        },
      }),
    });
    if (jobs) {
      row.push({
        text: t(locale, "jobs.playbook.rerun"),
        data: actions.issue({
          kind: "playbook:rerun",
          scopeKey: job.scopeKey,
          requiredCaps: ["task"],
          payload: { jobId: job.id },
          handler: () => {
            if (!jobs.runNow(job.id)) throw new LocalizedError(msg("api.jobs.cannotRun"));
          },
        }),
      });
    }
    return { buttons: [row] };
  }

  /**
   * Concise failure notice to the target chat (in its locale), plus a failed
   * `task_runs` row worded in the installation's default locale; the state is
   * left as it was.
   */
  private async fail(
    job: ScheduledJob,
    title: string,
    startedAt: number,
    lastSuccessfulRunAt: number | null,
    reason: Param,
    gaps: CoverageGap[],
    locale: Locale,
    signal?: AbortSignal,
  ): Promise<PlaybookRunResult> {
    this.requireJob(job.id);
    const messageIds: string[] = [];
    const last = lastSuccessfulRunAt ? formatLocal(lastSuccessfulRunAt, this.deps.timeZone) : t(locale, "jobs.playbook.never");
    const html = [
      t(locale, "jobs.playbook.failedTitle", { title: escapeHtml(title) }),
      t(locale, "jobs.playbook.failedReason", { reason: escapeHtml(paramText(locale, reason)) }),
      t(locale, "jobs.playbook.failedBaseline", { last: escapeHtml(last) }),
    ].join("\n");
    try {
      if (!signal?.aborted) messageIds.push(...(await this.deps.port.sendHtml(job.scopeKey, html)));
    } catch (err) {
      this.deps.log.warn("playbook failure notice could not be sent", { jobId: job.id, err });
    }
    this.requireJob(job.id);
    const stored = paramText(defaultLocale(), reason);
    this.deps.taskStates.recordFailure({ jobId: job.id, startedAt, finishedAt: this.now(), summary: stored, coverageGaps: gaps, error: stored });
    return {
      status: "failed", summary: stored, coverageGaps: gaps, messageIds, error: stored,
      ...(typeof reason === "object" ? { reason } : {}),
    };
  }
}
