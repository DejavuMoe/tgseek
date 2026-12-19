import { z } from "zod";
import type { ToolRunner, ToolRunOutcome } from "../llm/agent-loop";
import type { JsonSchemaTool, LlmToolCall } from "../llm/types";

/**
 * `job_finish`: the explicit end of an autonomous run (a scheduled agent job, a goal wakeup, a background task). It is
 * never registered in the `ToolExecutor`: a run adds it to its own tool runner with `withJobFinish`, bound to that run's
 * `RunCompletion`, so an interactive turn never sees it and no run can record into another run's outcome. It grants
 * nothing and runs nothing: it only records what the model says about the run, which the run's own completion rules
 * weigh in code (a declared requirement is still checked from the run's real tool calls).
 */
export const JOB_FINISH_TOOL = "job_finish";

export const JOB_FINISH_STATUSES = ["done", "skip", "fail"] as const;
export type JobFinishStatus = (typeof JOB_FINISH_STATUSES)[number];

export const jobFinishSchema = z.object({
  status: z.enum(JOB_FINISH_STATUSES),
  reason: z.string().trim().max(500).optional(),
  summary: z.string().trim().max(4000).optional(),
});
export type JobFinishSignal = z.output<typeof jobFinishSchema>;

const DESCRIPTION =
  "End this automatic run explicitly. status=done: the work is finished (optional summary: the message to post when you write no final reply). " +
  "status=skip: there is nothing worth posting this time (reason: why). status=fail: the run could not do what it must (reason: what failed). " +
  "Call it at most once, as your last tool call; a skip or a fail posts nothing.";

const PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    status: { type: "string", enum: [...JOB_FINISH_STATUSES], description: "done, skip or fail" },
    reason: { type: "string", maxLength: 500, description: "Why the run is skipped or failed; one short sentence." },
    summary: { type: "string", maxLength: 4000, description: "status=done only: the result message, used when there is no final reply." },
  },
  required: ["status"],
  additionalProperties: false,
};

// The literal name keeps the documentation check (`registeredTools` in scripts/check-docs.ts) aware of the tool.
export const JOB_FINISH_DEFINITION: JsonSchemaTool = { name: "job_finish" satisfies typeof JOB_FINISH_TOOL, description: DESCRIPTION, parameters: PARAMETERS };

/** The refusal outside an autonomous run (no run collector). */
export const JOB_FINISH_REFUSED = "job_finish is only available in automatic runs (scheduled jobs, goal wakeups and background tasks).";

/**
 * The completion signal of one run. A `fail` stays once it is recorded: a later call cannot turn a reported failure
 * into a success. Otherwise the latest call counts.
 */
export class RunCompletion {
  private signal: JobFinishSignal | null = null;

  record(signal: JobFinishSignal): JobFinishSignal {
    if (this.signal?.status !== "fail") this.signal = signal;
    return this.signal;
  }

  /** What the run declared, or null when `job_finish` was not called (the existing markers and rules apply). */
  get result(): JobFinishSignal | null {
    return this.signal;
  }
}

function refused(content: string, errorCode: "not_visible" | "invalid_arguments"): ToolRunOutcome {
  return { content, isError: true, errorCode, retryable: errorCode === "invalid_arguments", ...(errorCode === "not_visible" ? { refused: "not_visible" as const } : {}) };
}

/** Runs one `job_finish` call against the run's collector; without one (not an autonomous run) it is refused. */
export function runJobFinish(argumentsJson: string, completion: RunCompletion | null | undefined): ToolRunOutcome {
  if (!completion) return refused(JOB_FINISH_REFUSED, "not_visible");
  let raw: unknown;
  try {
    raw = argumentsJson.trim() ? JSON.parse(argumentsJson) : {};
  } catch {
    return refused("Invalid arguments for job_finish: not valid JSON.", "invalid_arguments");
  }
  const parsed = jobFinishSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(arguments)"}: ${i.message}`).join("; ");
    return refused(`Invalid arguments for job_finish: ${issues}`, "invalid_arguments");
  }
  const kept = completion.record(parsed.data);
  const content = kept.status === "fail"
    ? "Recorded: this run is marked failed. Nothing is posted; stop here."
    : kept.status === "skip"
      ? "Recorded: this run is marked skipped. Nothing is posted; stop here."
      : "Recorded: this run is marked done. End now; your final reply (or the summary when you write none) is the result.";
  return { content, isError: false };
}

/** Whether a tool call is the run's own completion signal (not work the run did). */
export function isJobFinishCall(call: Pick<LlmToolCall, "name">): boolean {
  return call.name === JOB_FINISH_TOOL;
}

/**
 * The run's tool runner with `job_finish` added, bound to `completion`. A tool of the inner runner with the same name
 * is never offered (the executor reserves the name as well).
 */
export function withJobFinish(inner: ToolRunner, completion: RunCompletion): ToolRunner {
  return {
    definitions: () => [...inner.definitions().filter((d) => d.name !== JOB_FINISH_TOOL), JOB_FINISH_DEFINITION],
    // It changes nothing outside the run: it may run beside read-only calls and never counts as a side effect.
    readOnly: (name) => name === JOB_FINISH_TOOL || (inner.readOnly?.(name) ?? false),
    run: (call, limits) => (isJobFinishCall(call) ? Promise.resolve(runJobFinish(call.argumentsJson, completion)) : inner.run(call, limits)),
    ...(inner.correctDenial ? { correctDenial: inner.correctDenial.bind(inner) } : {}),
  };
}
