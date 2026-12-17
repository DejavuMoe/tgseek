import type { ToolAuditsRepo } from "../db/repo/tool-audits";
import type { DenialCorrection, ModelRequestInfo, ToolRunOutcome } from "../llm/agent-loop";
import type { LlmToolCall } from "../llm/types";
import type { Logger } from "../logger";
import { redact } from "../logger";
import type { ToolAvailability } from "./executor";
import { TOOL_LOAD } from "./groups";

/** Requests and tool calls a record keeps; a run that makes more is counted, not listed. */
const MAX_REQUESTS = 40;
const MAX_CALLS = 80;

export type AuditRunKind = "live" | "job" | "goal" | "bg";

/** What became of one tool call (DU-112). */
export type AuditCallStatus = "ok" | "error" | "refused" | "skipped";

/**
 * The tool record of one turn or run (DU-112): who it ran for, where, which tools were authorized, offered,
 * deferred, attached and called, and why the others were missing. Names, codes and counts only: never arguments,
 * results, prompts or replies.
 */
export interface ToolAudit {
  v: 1;
  runKind: AuditRunKind;
  /** Who or what started it: a message, the job's schedule, a person pressing "run now", a goal's heartbeat, an event. */
  initiator: string;
  /** Whose authority the tools ran under, and what that person is here. */
  identity: { callerId: string | null; role: "owner" | "moderator" | "member" | "none" };
  executionScope: string;
  deliveryScope?: string;
  slot: string;
  /** A job's tool list, when the run had one: how many names it has. */
  jobTools?: number;
  availability: ToolAvailability;
  /** Groups attached at the start because the conversation's earlier turns used them (DU-113). */
  warmed?: string[];
  /** The distinct tool lists sent; each request names one by index. */
  offeredSets: string[][];
  requests: Array<Omit<ModelRequestInfo, "tools"> & { set: number }>;
  moreRequests?: number;
  /** Groups the model attached with `tool_load`. */
  loaded: string[];
  calls: Array<{ name: string; status: AuditCallStatus; ms?: number }>;
  moreCalls?: number;
  /** The check of a reply that said a tool was missing (DU-113). */
  correction?: { groups: string[]; tools: string[] };
  /** How the run was judged in the end, and on what grounds (jobs). */
  verdict?: { status: string; outcome: string; basis: string[] };
}

/** How a tool call ended, from the outcome the executor returned. */
export function callStatus(outcome: ToolRunOutcome): AuditCallStatus {
  if (outcome.refused) return outcome.refused === "skipped" ? "skipped" : "refused";
  return outcome.isError ? "error" : "ok";
}

/**
 * A tool or group name as the record keeps it. The model writes the name of the tool it calls, so a name that is not
 * shaped like one (it could be any text, a secret included) is kept only as `<invalid>`.
 */
function recordedName(name: string): string {
  return /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(name) || /^(?:plugin|mcp):[A-Za-z0-9._-]{1,64}$/.test(name) ? redact(name) : "<invalid>";
}

export interface ToolAuditBase {
  turnId: string;
  laneKey: string;
  runKind: AuditRunKind;
  jobId?: string | null;
  initiator: string;
  identity: ToolAudit["identity"];
  executionScope: string;
  deliveryScope?: string;
  slot: string;
  jobTools?: number;
  availability: ToolAvailability;
  warmed?: string[];
}

/** Collects one turn's or run's tool record while it runs, and stores it once at the end. Never throws. */
export class ToolAuditRecorder {
  private readonly audit: ToolAudit;
  private readonly createdAt: number;

  constructor(private readonly base: ToolAuditBase, now = Date.now()) {
    this.createdAt = now;
    this.audit = {
      v: 1,
      runKind: base.runKind,
      initiator: base.initiator,
      identity: base.identity,
      executionScope: base.executionScope,
      ...(base.deliveryScope && base.deliveryScope !== base.executionScope ? { deliveryScope: base.deliveryScope } : {}),
      slot: base.slot,
      ...(base.jobTools !== undefined ? { jobTools: base.jobTools } : {}),
      availability: base.availability,
      ...(base.warmed?.length ? { warmed: base.warmed } : {}),
      offeredSets: [],
      requests: [],
      loaded: [],
      calls: [],
    };
  }

  request(info: ModelRequestInfo): void {
    if (this.audit.requests.length >= MAX_REQUESTS) {
      this.audit.moreRequests = (this.audit.moreRequests ?? 0) + 1;
      return;
    }
    const { tools, ...rest } = info;
    const key = tools.join(",");
    let set = this.audit.offeredSets.findIndex((names) => names.join(",") === key);
    if (set === -1) {
      set = this.audit.offeredSets.length;
      this.audit.offeredSets.push([...tools]);
    }
    this.audit.requests.push({ ...rest, set });
  }

  call(call: LlmToolCall, outcome: ToolRunOutcome, ms?: number): void {
    if (call.name === TOOL_LOAD && !outcome.isError) {
      try {
        const group = (JSON.parse(call.argumentsJson) as { group?: unknown }).group;
        const name = typeof group === "string" ? recordedName(group) : null;
        if (name && !this.audit.loaded.includes(name)) this.audit.loaded.push(name);
      } catch {
        // an unreadable argument names no group
      }
    }
    if (this.audit.calls.length >= MAX_CALLS) {
      this.audit.moreCalls = (this.audit.moreCalls ?? 0) + 1;
      return;
    }
    this.audit.calls.push({ name: recordedName(call.name), status: callStatus(outcome), ...(ms !== undefined ? { ms } : {}) });
  }

  correction(correction: DenialCorrection): void {
    this.audit.correction = { groups: correction.groups, tools: correction.tools.slice(0, 40) };
  }

  verdict(verdict: NonNullable<ToolAudit["verdict"]>): void {
    this.audit.verdict = { ...verdict, basis: verdict.basis.slice(0, 12) };
  }

  get record(): Readonly<ToolAudit> {
    return this.audit;
  }

  save(repo: Pick<ToolAuditsRepo, "save"> | undefined, log?: Logger): void {
    if (!repo) return;
    try {
      repo.save({
        turnId: this.base.turnId, scopeKey: this.base.executionScope, laneKey: this.base.laneKey, runKind: this.base.runKind,
        jobId: this.base.jobId ?? null, createdAt: this.createdAt, audit: this.audit as unknown as Record<string, unknown>,
      });
    } catch (err) {
      log?.warn("the tool record of a turn could not be stored", { turnId: this.base.turnId, err });
    }
  }
}
