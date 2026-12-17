/**
 * Health hints: the few set-up gaps that make the assistant
 * look broken although nothing failed. The dashboard and `sys_status` show
 * the same list. A hint is a code plus plain facts; the console words it in
 * its own language, `describeHint` words it in English for a model.
 */
import { wanted } from "./self-service";
import { WITHHELD_LABELS, type SelfServiceKind } from "../tools/groups";
import { chatAccess, closedChats } from "../auth/chat-access";
import type { Repos } from "../db/repo";
import { redact } from "../logger";
import type { SearchProblem, SearchStatus } from "../web/search";

export type HealthHint =
  /** The assistant is in groups, and none of them is open to members or admins. */
  | { code: "self_service_wanted"; scopeKey: string; title: string; kind: SelfServiceKind; count: number }
  | { code: "access_closed"; groups: number }
  /** Digests and summaries run on the chat model: no cheaper model is set for them. */
  | { code: "digest_unset" }
  /** Web search is off, or switched on and unable to run. */
  | { code: "search_off"; problem?: SearchProblem }
  /** A channel driver reported a set-up problem of one instance. */
  | { code: "channel_problem"; instanceId: string; problem: string; message: string }
  /** Enabled scheduled jobs whose last run failed, or may have posted without confirmation (DU-110, DU-111). */
  | { code: "jobs_attention"; failed: number; uncertain: number };

export interface HealthDeps {
  repos: Pick<Repos, "acl" | "settings" | "providers" | "channels"> & Partial<Pick<Repos, "jobs" | "taskStates">>;
  search?: { status(): SearchStatus };
}

const MAX_PROBLEMS_PER_INSTANCE = 5;
const MAX_PROBLEM_CHARS = 300;

/**
 * Set-up problems a driver reported through `reportStatus({ problems })`:
 * `[{ code, message }]`, the message in plain English. Anything else is ignored.
 */
export function driverProblems(status: Record<string, unknown> | null | undefined): Array<{ code: string; message: string }> {
  const raw = status?.problems;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ code: string; message: string }> = [];
  for (const item of raw) {
    if (out.length >= MAX_PROBLEMS_PER_INSTANCE) break;
    if (!item || typeof item !== "object") continue;
    const { code, message } = item as Record<string, unknown>;
    if (typeof code !== "string" || typeof message !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(code) || !message.trim()) continue;
    // A driver writes this text itself: it is masked like a log line before anyone reads it.
    out.push({ code, message: redact(message.trim()).slice(0, MAX_PROBLEM_CHARS) });
  }
  return out;
}

export function healthHints(deps: HealthDeps): HealthHint[] {
  const { repos } = deps;
  const hints: HealthHint[] = [];
  const groups = repos.settings.listChats(["group"]).filter((chat) => chat.isMember);
  // Groups an owner chose to keep closed are a decision, not something to look at.
  const closed = closedChats(repos.settings);
  if (groups.some((chat) => !(chat.scopeKey in closed)) && groups.every((chat) => chatAccess(repos.acl, chat.scopeKey) === "owner")) {
    hints.push({ code: "access_closed", groups: groups.length });
  }
  hints.push(...wanted(repos.settings, groups, Date.now()));
  const slots = new Set(repos.providers.listSlots().map((slot) => slot.slot));
  if (slots.has("chat") && !slots.has("digest")) hints.push({ code: "digest_unset" });
  const search = deps.search?.status();
  if (search && search.provider === null) hints.push({ code: "search_off", ...(search.problem ? { problem: search.problem } : {}) });
  for (const instance of repos.channels.list()) {
    if (!instance.enabled) continue;
    for (const problem of driverProblems(instance.status)) {
      hints.push({ code: "channel_problem", instanceId: instance.id, problem: problem.code, message: problem.message });
    }
  }
  if (repos.jobs && repos.taskStates) {
    let failed = 0;
    let uncertain = 0;
    for (const job of repos.jobs.list()) {
      if (!job.enabled) continue;
      const status = repos.taskStates.lastRun(job.id)?.status;
      if (status === "failed") failed++;
      else if (status === "uncertain") uncertain++;
    }
    if (failed || uncertain) hints.push({ code: "jobs_attention", failed, uncertain });
  }
  return hints;
}

/** One hint as an English sentence, for `sys_status`. */
export function describeHint(hint: HealthHint): string {
  switch (hint.code) {
    case "self_service_wanted":
      return "A recent request or rule in group " + hint.scopeKey + " needs " + WITHHELD_LABELS[hint.kind] + ", which is switched off. Reports: " + hint.count + ".";
    case "access_closed":
      return `The bot is in ${hint.groups} group(s) and none is open to members or group admins: only owners get an answer there. The owner can open a group with the buttons sent to their private chat, with acl_grant, or under Chats in the console.`;
    case "digest_unset":
      return "No model is set for the digest slot, so digests, summaries and memory extraction run on the chat model. A cheaper model in that slot lowers the cost.";
    case "jobs_attention":
      return `Scheduled jobs need a look: ${hint.failed} enabled job(s) failed their last run${hint.uncertain ? `, and ${hint.uncertain} may have posted their last result without confirmation (check the target before running them again)` : ""}. job_manage action=check explains why.`;
    case "search_off":
      return hint.problem
        ? `Web search is switched on but cannot run (${hint.problem}). Check Settings → Web search in the console.`
        : "Web search is off: the bot cannot look things up on the web. It can be switched on under Settings → Web search in the console.";
    case "channel_problem":
      return `Channel ${hint.instanceId} reports a set-up problem (${hint.problem}): ${hint.message}`;
  }
}
