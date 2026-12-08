import type { OwnerDirectory } from "../auth";
import type { ActionPort } from "../channels/action-port";
import type { ButtonRows, MessageButton } from "../channels/types";
import { escapeHtml } from "../format/html";
import type { CoverageGap, ReadOnlyHttpClient } from "../connectors";
import type { ScheduledJob } from "../db/repo/jobs";
import type { TaskStatesRepo } from "../db/repo/task-states";
import type { ActionTokenStore } from "../format/action-tokens";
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

/** Reports with more table rows than this fold their detail table (§12.2.2). */
export const PLAYBOOK_COLLAPSE_AFTER_ROWS = 20;

export interface PlaybookRunnerDeps {
  /** The preview runner supplies isolated delivery and history sinks. */
  dryRun?: boolean;
  registry: Pick<PlaybookRegistry, "use">;
  taskStates: Pick<TaskStatesRepo, "getState" | "commitSuccess" | "recordFailure" | "recordSkipped">;
  port: Pick<ActionPort, "sendRichMarkdown" | "sendHtml" | "sendDocumentBuffer">;
  llm: LlmClient;
  http: ReadOnlyHttpClient;
  vault?: Pick<SecretsVault, "configured" | "resolveForPlaybook" | "resolveForPlugin">;
  /** Inline buttons under the report ("导出完整 Markdown" / "立即重跑"). */
  actions?: Pick<ActionTokenStore, "issue">;
  jobs?: { runNow(id: string): boolean };
  jobExists?: (id: string) => boolean;
  timeZone: string;
  /** Only jobs created by an owner may bind vault secrets. */
  owners: Pick<OwnerDirectory, "isOwner">;
  log: Logger;
  now?: () => number;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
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
    const fail = (reason: string, gaps: CoverageGap[] = []) =>
      this.fail(job, title, startedAt, lastSuccessfulRunAt, reason, gaps);

    const params = def.paramsSchema.safeParse(job.params);
    if (!params.success) {
      return fail(`任务参数无效：${params.error.issues.slice(0, 4).map((i) => `${i.path.join(".") || "(参数)"}: ${i.message}`).join("; ")}`);
    }

    const byOwner = this.deps.owners.isOwner(job.channelInstanceId, job.createdBy);
    if (!byOwner && def.secretParams?.some((key) => params.data[key] !== undefined)) {
      return fail("只有主人创建的任务可以使用凭据。");
    }
    const gaps: CoverageGap[] = [];
    let prevState: unknown = null;
    if (stored && stored.playbookId === def.id && stored.schemaVersion === def.schemaVersion) {
      const parsed = def.stateSchema.safeParse(stored.state);
      if (parsed.success) prevState = parsed.data;
      else gaps.push({ area: "state", reason: "上次保存的任务状态无法通过校验，本次重新建立基线" });
    } else if (stored) {
      gaps.push({ area: "state", reason: "任务状态版本不匹配，本次重新建立基线" });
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
      const { collected, coverageGaps } = await def.collect(ctx, prevState);
      gaps.push(...coverageGaps);
      const analysis = def.analyze ? await def.analyze(ctx, collected, prevState) : undefined;
      opts.signal?.throwIfAborted();
      rendered = await def.render(ctx, { collected, analysis, prevState, coverageGaps: [...gaps] });
    } catch (err) {
      if (opts.signal?.aborted && !(err instanceof PlaybookAbortError)) {
        return fail(`执行被中止：${errorText(opts.signal.reason ?? err)}`, gaps);
      }
      log.warn("playbook run aborted", { jobId: job.id, playbook: def.id, err });
      return fail(errorText(err), [...gaps, ...(err instanceof PlaybookAbortError ? err.coverageGaps : [])]);
    }

    this.requireJob(job.id);
    const incomplete = gaps.length > stateGaps;
    if (rendered.outcome === "skipped" && incomplete) return fail(gaps[stateGaps]!.reason, gaps);
    if (rendered.outcome === "skipped") {
      taskStates.recordSkipped({ jobId: job.id, startedAt, finishedAt: this.now(), summary: rendered.summary, coverageGaps: gaps });
      return { status: "skipped", summary: rendered.summary, coverageGaps: gaps, messageIds: [] };
    }

    const next = def.stateSchema.safeParse(rendered.nextState);
    if (!next.success) {
      log.error("playbook produced an invalid state", { jobId: job.id, playbook: def.id, issues: next.error.issues.slice(0, 4) });
      return fail("本次生成的任务状态未通过校验，报告未发送", gaps);
    }
    const markdown = rendered.markdown ?? rendered.summary;

    let messageIds: string[];
    try {
      messageIds = await this.deps.port.sendRichMarkdown(job.scopeKey, markdown, {
        collapseAfterRows: PLAYBOOK_COLLAPSE_AFTER_ROWS,
        ...(rendered.attachmentName ? { markdownAttachment: rendered.attachmentName, attachFullMarkdown: true } : {}),
        ...this.buttons(job, def, markdown, rendered.attachmentName),
      });
    } catch (err) {
      this.requireJob(job.id);
      // The report never arrived: the baseline must not move.
      log.warn("playbook report delivery failed", { jobId: job.id, playbook: def.id, err });
      const reason = `报告发送失败：${errorText(err)}`;
      taskStates.recordFailure({ jobId: job.id, startedAt, finishedAt: this.now(), summary: reason, coverageGaps: gaps, error: reason });
      return { status: "failed", summary: reason, coverageGaps: gaps, messageIds: [], error: reason };
    }

    this.requireJob(job.id);
    if (incomplete || opts.signal?.aborted) {
      const reason = gaps[stateGaps]?.reason ?? "执行被中止";
      taskStates.recordFailure({ jobId: job.id, startedAt, finishedAt: this.now(), summary: rendered.summary, coverageGaps: gaps, error: reason });
      return { status: "failed", summary: rendered.summary, coverageGaps: gaps, messageIds, error: reason };
    }
    taskStates.commitSuccess({
      jobId: job.id,
      playbookId: def.id,
      schemaVersion: def.schemaVersion,
      nextState: next.data as Record<string, unknown>,
      lastSuccessfulRunAt: startedAt,
      run: { startedAt, finishedAt: this.now(), status: "success", summary: rendered.summary, coverageGaps: gaps },
    });
    return { status: "success", summary: rendered.summary, coverageGaps: gaps, messageIds };
  }

  private requireJob(id: string): void {
    if (this.deps.jobExists?.(id) === false) throw new Error("Scheduled job was removed.");
  }

  private buttons(job: ScheduledJob, def: AnyPlaybookDefinition, markdown: string, attachmentName?: string): { buttons?: ButtonRows } {
    const { actions, jobs, port } = this.deps;
    if (!actions) return {};
    const row: MessageButton[] = [];
    const filename = attachmentName ?? `${def.id}-${localDate(this.now(), this.deps.timeZone).replace(/-/g, "")}.md`;
    row.push({
      text: "导出完整 Markdown",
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
        text: "立即重跑",
        data: actions.issue({
          kind: "playbook:rerun",
          scopeKey: job.scopeKey,
          requiredCaps: ["task"],
          payload: { jobId: job.id },
          handler: () => {
            jobs.runNow(job.id);
          },
        }),
      });
    }
    return { buttons: [row] };
  }

  /** Concise failure notice to the target chat, plus a failed `task_runs` row; the state is left as it was. */
  private async fail(
    job: ScheduledJob,
    title: string,
    startedAt: number,
    lastSuccessfulRunAt: number | null,
    reason: string,
    gaps: CoverageGap[],
  ): Promise<PlaybookRunResult> {
    this.requireJob(job.id);
    const messageIds: string[] = [];
    const last = lastSuccessfulRunAt ? formatLocal(lastSuccessfulRunAt, this.deps.timeZone) : "尚无";
    const html = [
      `⚠️ <b>${escapeHtml(title)}</b> 本次执行失败`,
      `原因：${escapeHtml(reason)}`,
      `基线与状态未更新（上次成功：${escapeHtml(last)}）。`,
    ].join("\n");
    try {
      messageIds.push(...(await this.deps.port.sendHtml(job.scopeKey, html)));
    } catch (err) {
      this.deps.log.warn("playbook failure notice could not be sent", { jobId: job.id, err });
    }
    this.requireJob(job.id);
    this.deps.taskStates.recordFailure({ jobId: job.id, startedAt, finishedAt: this.now(), summary: reason, coverageGaps: gaps, error: reason });
    return { status: "failed", summary: reason, coverageGaps: gaps, messageIds, error: reason };
  }
}
