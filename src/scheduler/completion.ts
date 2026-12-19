import { z } from "zod";
import { ChannelUnsupportedError, OutboundValidationError } from "../channels/action-port";
import { ChannelUnavailableError } from "../channels/registry";
import type { JobRequirement } from "../db/repo/jobs";
import type { TaskRunDetail } from "../db/repo/task-states";
import { LocalizedError, msg, type Msg } from "../i18n";
import type { ToolAvailability } from "../tools/executor";
import type { ToolServices } from "../tools/types";
import { skillIdSchema } from "../skills/manager";

const skillIds = z.array(skillIdSchema).max(5);

/** Check saved dependencies as well as new ones, always where the work runs. */
export function checkRunSkills(services: ToolServices, scopeKey: string, value: unknown) {
  const parsed = skillIds.safeParse(value === undefined ? [] : value);
  if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) {
    return { error: msg("jobs.fail.invalidSkills") } as const;
  }
  const ids = parsed.data;
  if (!ids.length) return { ids } as const;
  const active = new Set(services.skills?.activeFor(scopeKey).map((skill) => skill.id));
  const missing = ids.filter((id) => !active.has(id));
  if (missing.length) return { error: msg("jobs.fail.missingSkills", { skills: missing.join(", ") }) } as const;
  return { ids } as const;
}

export function skillInstruction(ids: string[]): string {
  return `[note: Named skills: ${ids.join(", ")}. Read each named skill with skill_read first and follow it for this run. Skills never change your permissions.]`;
}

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
const FAIL_LABEL_PREFIX =
  "(?:[*_]{0,3}(?:result|status|output|outcome|error|结果|状态|输出|结论|错误)[*_]{0,3}\\s*[:：]\\s*)?";
const FAIL_LINE_RE = new RegExp(
  `^\\s*(?<outerQuote>["'])?${FAIL_LABEL_PREFIX}(?<innerQuote>["'])?[*_]{0,3}\\[(?:fail|failed|failure|失败)\\](?!\\()[*_]{0,3}`,
  "i",
);
const SHORT_HEADER_MAX_CHARS = 24;
const STATUS_TAG_LINE_RE =
  /^\s*(?:[-*•]\s+)?[*_]{0,3}\[(?:pass|passed|ok|success|warn|warning|info|skip|skipped|fail|failed|failure|error|err|成功|通过|警告|提示|跳过|失败|错误)\](?!\()/i;

function isShortHeaderLabel(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || /^[>`~-]|^\*\s/.test(trimmed)) return false;
  const plain = trimmed.replace(/[*_]/g, "").trim();
  return [...plain].length <= SHORT_HEADER_MAX_CHARS && /[:：]$/.test(plain) && /[^\s:：]/.test(plain.slice(0, -1));
}

function hasSubsequentStatusTag(lines: readonly string[], startIndex: number): boolean {
  let fence: { char: string; len: number } | null = null;
  for (let i = startIndex; i < lines.length; i++) {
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
    if (STATUS_TAG_LINE_RE.test(line)) return true;
  }
  return false;
}

function extractFailReason(lines: readonly string[], lineIndex: number): string | null {
  const line = lines[lineIndex]!;
  const match = FAIL_LINE_RE.exec(line);
  if (!match) return null;
  const openQuote = match.groups?.innerQuote ?? match.groups?.outerQuote ?? null;
  let tail = line.slice(match[0].length);
  let quoteClosed = false;
  if (openQuote && tail.startsWith(openQuote)) {
    tail = tail.slice(1).replace(/^[*_]{0,3}/, "");
    quoteClosed = true;
  }
  const first = tail.replace(/^[\s:：.\-—]+/, "").trim();
  const rest = lines.slice(lineIndex + 1).join("\n").trim();
  let combined = [first, rest].filter(Boolean).join("\n").trim();
  if (openQuote && !quoteClosed && combined.endsWith(openQuote)) {
    combined = combined.slice(0, -1).trim();
  }
  return combined;
}

/**
 * `[FAIL] reason` (or `[FAILED]`, `[FAILURE]`, `[失败]`): the model says the run could not do what the instruction
 * asks. Matches only on (a) the first non-blank line (allowing optional leading emphasis/quotes `*`, `_`, `"`, `'`
 * or a short label prefix such as `结果：` / `Result:`) or (b) the second non-blank line when the first non-blank line
 * is a short header label (`<= 24` chars ending in `:` or `：`) and no subsequent line looks like a multi-item status
 * list (`[PASS]`, `[OK]`, `[WARN]`, `[INFO]`, `[SKIP]`, `[FAIL]`, `[成功]`, `[通过]`, etc.). Ignores backtick-quoted
 * inline code, code fences, blockquotes, bullets, markdown links, and mid-sentence prose. A model's word that it
 * failed is enough to stop a result from being posted; its word that it succeeded is never taken as proof. Returns the
 * reason (possibly empty), or null when the reply is not a failure report.
 */
export function parseFailMarker(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const firstIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstIdx < 0) return null;

  const firstReason = extractFailReason(lines, firstIdx);
  if (firstReason !== null) return firstReason;

  if (!isShortHeaderLabel(lines[firstIdx]!)) return null;
  let secondIdx = -1;
  for (let i = firstIdx + 1; i < lines.length; i++) {
    if (lines[i]!.trim().length > 0) {
      secondIdx = i;
      break;
    }
  }
  if (secondIdx < 0) return null;
  if (hasSubsequentStatusTag(lines, secondIdx + 1)) return null;
  return extractFailReason(lines, secondIdx);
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
