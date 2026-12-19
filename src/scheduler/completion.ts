import { ChannelUnsupportedError, OutboundValidationError } from "../channels/action-port";
import { ChannelUnavailableError } from "../channels/registry";
import type { JobRequirement } from "../db/repo/jobs";
import type { TaskRunDetail } from "../db/repo/task-states";
import { LocalizedError, type Msg } from "../i18n";
import type { ToolAvailability } from "../tools/executor";

/**
 * How a run of a job ended when it did not finish (DU-110). Each code is one reason a person can act on; the
 * stored status is `failed`, or `uncertain` for a result that may have reached its target.
 */
export const RUN_FAILURE_CODES = [
  "missing_dependency", "required_step_missing", "required_step_failed", "model_reported_failure", "model_unsuitable",
  "model_error", "timeout", "delivery_unavailable", "delivery_failed", "delivery_uncertain",
] as const;
export type RunFailureCode = (typeof RUN_FAILURE_CODES)[number];

/** How a run that finished ended: its result was posted, its tools did the work, or there was nothing to post. */
export type RunDoneCode = "done" | "done_by_tools" | "skipped";

/** A run that did not finish, with the reason a person can act on and the facts its record keeps (DU-110). */
export class JobRunFailure extends LocalizedError {
  override name = "JobRunFailure";
  constructor(
    readonly code: RunFailureCode,
    message: Msg,
    readonly facts: TaskRunDetail = {},
    /** What the model said when it reported the failure itself: shown only to the job's creator in private. */
    readonly modelReason: string | null = null,
    readonly turnId: string | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  /** The result may have reached its target: never sent again on its own, and its creator is asked to look. */
  get uncertain(): boolean {
    return this.code === "delivery_uncertain";
  }
}

// i18n-exempt-begin: the protocol marker the job prompt asks for
const FAIL_LABEL_PREFIX = "(?:[*_]{0,3}(?:result|status|output|outcome|error|结果|状态|输出|结论|错误)[*_]{0,3}\\s*[:：]\\s*)?";
const FAIL_LINE_RE = new RegExp(
  `^\\s*${FAIL_LABEL_PREFIX}[*_]{0,3}\\[(?:fail|failed|failure|失败)\\](?!\\()[\\s*_:：.\\-—]*`,
  "i",
);

/**
 * `[FAIL] reason` (or `[FAILED]`, `[FAILURE]`, `[失败]`): the model says the run could not do what the instruction
 * asks. Matches at the start of text or the start of any non-fenced line (allowing leading whitespace, markdown
 * emphasis `*`/`_`, or a short label prefix such as `结果：` / `Result:`), while ignoring backtick-quoted mentions,
 * code fences, and mid-sentence prose. A model's word that it failed is enough to stop a result from being posted;
 * its word that it succeeded is never taken as proof. Returns the reason (possibly empty), or null when the reply is
 * not a failure report.
 */
export function parseFailMarker(text: string): string | null {
  let fence: { char: string; len: number } | null = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fence) fence = { char: marker[0]!, len: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.len && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
        fence = null;
      }
      continue;
    }
    if (fence) continue;
    const match = FAIL_LINE_RE.exec(line);
    if (!match) continue;
    const first = line.slice(match[0].length).trim();
    const rest = lines.slice(i + 1).join("\n").trim();
    return [first, rest].filter(Boolean).join("\n").trim();
  }
  return null;
}
// i18n-exempt-end

/** Whether a tool call's arguments carry every argument a requirement names (paths compared without a leading `./`). */
export function argsMatch(requirement: JobRequirement, argumentsJson: string): boolean {
  if (!requirement.args) return true;
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = argumentsJson.trim() ? JSON.parse(argumentsJson) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    args = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  // A number or a switch compares by its text, so `5` and `"5"` match whichever way a person or a model wrote it.
  const norm = (v: unknown) => (typeof v === "string" ? v.trim().replace(/^\.\/+/, "") : typeof v === "number" || typeof v === "boolean" ? String(v) : v);
  return Object.entries(requirement.args).every(([key, want]) => norm(args[key]) === norm(want));
}

export interface RequirementResult {
  tool: string;
  args?: JobRequirement["args"];
  /** At least one matching call succeeded. */
  met: boolean;
  /** At least one matching call was made. */
  attempted: boolean;
}

/** Whether a run met each requirement, from the calls it really made (never from what the model says). */
export function checkRequirements(
  requirements: readonly JobRequirement[],
  calls: ReadonlyArray<{ name: string; argumentsJson: string; ok: boolean }>,
): RequirementResult[] {
  return requirements.map((req) => {
    const matching = calls.filter((call) => call.name === req.tool && argsMatch(req, call.argumentsJson));
    return { tool: req.tool, ...(req.args ? { args: req.args } : {}), met: matching.some((call) => call.ok), attempted: matching.length > 0 };
  });
}

/** A requirement as a reader sees it: `sandbox_read_file(path=hn/collected.md)`. */
export function requirementLabel(req: Pick<JobRequirement, "tool" | "args">): string {
  const args = req.args ? Object.entries(req.args).map(([k, v]) => `${k}=${String(v)}`).join(", ") : "";
  return args ? `${req.tool}(${args})` : req.tool;
}

/**
 * Why a declared tool cannot be used in a run (DU-109), from the tool availability of that run: the i18n key of
 * the reason, or null when the tool is offered.
 */
export function dependencyGap(tool: string, availability: ToolAvailability): "missing" | "notInJob" | "scope" | "permission" | "sandbox" | "unavailable" | null {
  if (availability.offered.includes(tool)) return null;
  if (availability.missing.includes(tool)) return "missing";
  for (const [reason, names] of Object.entries(availability.excluded)) {
    if (!names.includes(tool)) continue;
    if (reason === "not_in_job") return "notInJob";
    if (reason === "scope" || reason === "owner_dm_only") return "scope";
    if (reason === "permission") return "permission";
    if (reason.startsWith("unavailable:sandbox")) return "sandbox";
    return "unavailable";
  }
  // Not registered and not named by the job: it is not in the job's tools either.
  return "notInJob";
}

/**
 * Whether the result of a job's last run may already be where it posts (DU-110): a send that could not be confirmed,
 * or a run that failed after one of its own tools posted there. Running it again then needs a person's word.
 */
export function mayHavePosted(run: { status: string; detail?: TaskRunDetail } | null | undefined): boolean {
  return !!run && (run.status === "uncertain" || run.detail?.delivery === "uncertain" || (run.status === "failed" && run.detail?.delivery === "by_tool"));
}

/** Error classes after which nothing reached the target. */
const NOT_SENT = [ChannelUnavailableError, ChannelUnsupportedError, OutboundValidationError];

/**
 * Whether a send that threw reached its target (DU-110): `not_sent` when the core or the platform refused it before
 * anything was delivered; `uncertain` otherwise (a timeout, a broken connection, part of a long message sent). A
 * platform error is taken as a refusal only when it carries a 4xx status other than 408 and 429.
 */
export function classifySendFailure(err: unknown): "not_sent" | "uncertain" {
  const sent = (err as { sentIds?: unknown } | null)?.sentIds;
  if (Array.isArray(sent) && sent.length > 0) return "uncertain";
  if (NOT_SENT.some((kind) => err instanceof kind)) return "not_sent";
  const e = err as { status?: unknown; statusCode?: unknown; error_code?: unknown } | null;
  const status = [e?.status, e?.statusCode, e?.error_code].find((v): v is number => typeof v === "number");
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) return "not_sent";
  return "uncertain";
}
