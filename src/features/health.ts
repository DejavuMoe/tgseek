/**
 * Health hints: the few set-up gaps that make the assistant
 * look broken although nothing failed. The dashboard and `sys_status` show
 * the same list. A hint is a code plus plain facts; the console words it in
 * its own language, `describeHint` words it in English for a model.
 *
 * An operator may dismiss one hint for good (DU-42): its stable id (`hintId`)
 * is kept in `kv_settings`, so it stays hidden in every browser and after a
 * restart, until it is restored. Nothing here calls a model.
 */
import { wanted } from "./self-service";
import { anyRuleOn, readGroupRules } from "./group-rules";
import { SELF_SERVICE_KINDS, WITHHELD_LABELS, type SelfServiceKind } from "../tools/groups";
import { parseScopeKey } from "../scope";
import { chatAccess, closedChats } from "../auth/chat-access";
import type { Repos } from "../db/repo";
import { redact } from "../logger";
import { SEARCH_PROBLEMS, type SearchProblem, type SearchStatus } from "../web/search";
import { reportsPromptCache } from "../llm/cache-reporting";

export type HealthHint =
  | { code: "rules_failing"; scopeKey: string; title: string; failures: number; windowHours: number }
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
  | { code: "jobs_attention"; failed: number; uncertain: number }
  /**
   * A busy conversation model read almost nothing from the provider's prompt cache in seven days (DU-35): the
   * prompt likely changes at its start on every call, which costs more and answers slower. `rate` is 0 to 1.
   */
  | { code: "low_prompt_cache"; providerId: string; modelId: string; calls: number; inputTokens: number; cachedTokens: number; rate: number };

export type HealthHintCode = HealthHint["code"];
export const HEALTH_HINT_CODES: readonly HealthHintCode[] = [
  "rules_failing",
  "self_service_wanted", "access_closed", "digest_unset", "search_off", "channel_problem", "jobs_attention", "low_prompt_cache",
];

export interface HealthDeps {
  repos: Pick<Repos, "acl" | "settings" | "providers" | "channels"> & Partial<Pick<Repos, "jobs" | "taskStates" | "usage" | "moderation">>;
  search?: { status(): SearchStatus };
  now?: () => number;
}

export const RULES_FAILING_WINDOW_MS = 24 * 3_600_000;
export const RULES_FAILING_MIN_FAILURES = 3;
export const MAX_RULES_FAILING_HINTS = 5;

/** The low prompt-cache hint (DU-35): the slots it watches, and what counts as busy and as near zero. */
export const PROMPT_CACHE_SLOTS = ["chat", "agent"] as const;
export const PROMPT_CACHE_WINDOW_MS = 7 * 24 * 3_600_000;
export const PROMPT_CACHE_MIN_INPUT_TOKENS = 100_000;
export const PROMPT_CACHE_MIN_CALLS = 10;
export const PROMPT_CACHE_MAX_RATE = 0.05;
/** Protocols whose providers cache a repeated prompt start and report what they read from it. */
const PROMPT_CACHE_PROTOCOLS: ReadonlySet<string> = new Set(["anthropic", "openai", "openai-responses", "gemini"]);
const MAX_PROMPT_CACHE_HINTS = 3;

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
  if (repos.moderation) {
    const now = (deps.now ?? Date.now)();
    let count = 0;
    for (const { scopeKey, title } of groups) {
      const json = repos.moderation.rulesJson(scopeKey);
      if (!json || json === "{}" || !anyRuleOn(readGroupRules(json))) continue;
      const { failures, latest } = repos.moderation.failureSummary(scopeKey, now - RULES_FAILING_WINDOW_MS, now);
      if (failures < RULES_FAILING_MIN_FAILURES || latest !== "failed") continue;
      hints.push({ code: "rules_failing", scopeKey, title: title ?? scopeKey, failures, windowHours: RULES_FAILING_WINDOW_MS / 3_600_000 });
      if (++count >= MAX_RULES_FAILING_HINTS) break;
    }
  }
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
  if (repos.usage) hints.push(...promptCacheHints(repos as Pick<Repos, "providers" | "usage" | "settings">, (deps.now ?? Date.now)()));
  return hints;
}

/**
 * Conversation models that were busy for a week and read (almost) nothing from the prompt cache. From stored usage
 * only, and only for an enabled model of an enabled provider whose answers were seen carrying a cache count: a
 * stored 0 from a provider that never reports one says nothing about its cache.
 */
export function promptCacheHints(repos: Pick<Repos, "providers" | "usage" | "settings">, now: number): Array<Extract<HealthHint, { code: "low_prompt_cache" }>> {
  const out: Array<Extract<HealthHint, { code: "low_prompt_cache" }>> = [];
  for (const row of repos.usage.promptCacheByModel(now - PROMPT_CACHE_WINDOW_MS, PROMPT_CACHE_SLOTS)) {
    if (out.length >= MAX_PROMPT_CACHE_HINTS) break;
    if (row.calls < PROMPT_CACHE_MIN_CALLS || row.inputTokens < PROMPT_CACHE_MIN_INPUT_TOKENS) continue;
    const rate = row.cachedTokens / row.inputTokens;
    if (rate >= PROMPT_CACHE_MAX_RATE) continue;
    // A provider removed or switched off since is nobody's to fix now, nor a model switched off; one whose protocol
    // has no prompt cache is not asked to have one.
    const provider = repos.providers.get(row.providerId);
    if (!provider?.enabled) continue;
    const model = repos.providers.getModel(row.providerId, row.modelId);
    if (model && !model.enabled) continue;
    const protocol = model?.protocol ?? provider.protocol;
    if (!PROMPT_CACHE_PROTOCOLS.has(protocol)) continue;
    if (!reportsPromptCache(repos.settings, row.providerId, row.modelId)) continue;
    out.push({
      code: "low_prompt_cache", providerId: row.providerId, modelId: row.modelId, calls: row.calls,
      inputTokens: row.inputTokens, cachedTokens: row.cachedTokens, rate: Math.round(rate * 10_000) / 10_000,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Dismissed hints (DU-42)

/** `kv_settings` key: `{ "<hint id>": <dismissed at, epoch ms> }`. */
export const DISMISSED_HINTS_KEY = "health_hints_dismissed";
/** Most hints kept dismissed; dismissing one more forgets the oldest dismissal. */
export const MAX_DISMISSED_HINTS = 64;
/** A part of an id taken as it is; anything else is replaced by a short digest, so an id is always safe in a path. */
const SAFE_ID_PART = /^[A-Za-z0-9_.:@+/-]{1,160}$/;
/** The same without `:`, for a part followed by another one (a channel instance id never has one). */
const SAFE_ID_SEGMENT = /^[A-Za-z0-9_.@+/-]{1,160}$/;
const SEGMENT = "[A-Za-z0-9_.@+/-]{1,160}";
const SEARCH_OFF_PROBLEMS = ["off", ...Object.keys(SEARCH_PROBLEMS)];
/** The digest `idPart` puts in place of a part that is not safe as it is. */
const DIGEST_RE = /^h[0-9a-f]{16}$/;
/** A provider id as the console and `sys_provider_upsert` accept it. */
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * The exact shape of each hint's id (DU-42): a hint without facts is its bare code, one with facts needs every part.
 * Anything else (`digest_unset:x`, a bare `channel_problem`) is no hint's id and is refused.
 */
const HINT_ID_SHAPES: Readonly<Record<HealthHintCode, RegExp>> = {
  access_closed: /^access_closed$/,
  digest_unset: /^digest_unset$/,
  jobs_attention: /^jobs_attention$/,
  search_off: new RegExp(`^search_off:(?:${SEARCH_OFF_PROBLEMS.join("|")})$`),
  channel_problem: new RegExp(`^channel_problem:${SEGMENT}:[a-z][a-z0-9_]{0,63}$`),
  // The part is checked on its own below (`selfServicePart`, `modelPart`): its shape is more than a character set.
  self_service_wanted: new RegExp(`^self_service_wanted:(.+):(?:${SELF_SERVICE_KINDS.join("|")})$`),
  low_prompt_cache: /^low_prompt_cache:(.+)$/,
  rules_failing: /^rules_failing:(.+)$/,
};

/** The conversation part of a hint id: a scope key safe as it is, else its digest. */
function selfServicePart(scopeKey: string): string {
  return SAFE_ID_PART.test(scopeKey) && parseScopeKey(scopeKey) !== null ? scopeKey : digest(scopeKey);
}

/** The model part of a `low_prompt_cache` id: `<provider>/<model>` when both are safe as they are, else its digest. */
function modelPart(providerId: string, modelId: string): string {
  const plain = `${providerId}/${modelId}`;
  return PROVIDER_ID_RE.test(providerId) && modelId.length > 0 && SAFE_ID_PART.test(plain) ? plain : digest(plain);
}

/** Whether `part` is one `modelPart` can return: a digest, or a valid provider id, `/`, and a non-empty model id. */
function isModelPart(part: string): boolean {
  if (DIGEST_RE.test(part)) return true;
  const slash = part.indexOf("/");
  return slash > 0 && slash < part.length - 1 && PROVIDER_ID_RE.test(part.slice(0, slash)) && SAFE_ID_PART.test(part);
}

function digest(value: string): string {
  return `h${new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 16)}`;
}

/** A part of an id as it is when it is safe, else a short digest of it; `segment`: no `:` either. */
function idPart(value: string, segment = false): string {
  return (segment ? SAFE_ID_SEGMENT : SAFE_ID_PART).test(value) ? value : digest(value);
}

/**
 * The stable id of a hint: what it is about, never numbers that change while it stays the same problem. A driver
 * problem is keyed by its code, not its text, so a reworded message stays dismissed; another problem of the same
 * instance has another code and shows. `search_off` is keyed by its problem: dismissing "search is off" does not
 * hide "search is on and cannot run".
 */
export function hintId(hint: HealthHint): string {
  switch (hint.code) {
    case "rules_failing":
      return `rules_failing:${selfServicePart(hint.scopeKey)}`;
    case "self_service_wanted":
      return `self_service_wanted:${selfServicePart(hint.scopeKey)}:${hint.kind}`;
    case "access_closed":
    case "digest_unset":
    case "jobs_attention":
      return hint.code;
    case "search_off":
      return `search_off:${hint.problem ?? "off"}`;
    case "channel_problem":
      return `channel_problem:${idPart(hint.instanceId, true)}:${hint.problem}`;
    case "low_prompt_cache":
      return `low_prompt_cache:${modelPart(hint.providerId, hint.modelId)}`;
  }
}

/** Whether `id` has the shape of a hint id: a known code, bounded, path-safe. */
export function isHintId(id: string): boolean {
  if (id.length > 240) return false;
  const code = id.split(":", 1)[0] as HealthHintCode;
  if (!Object.hasOwn(HINT_ID_SHAPES, code)) return false;
  const match = HINT_ID_SHAPES[code].exec(id);
  if (!match) return false;
  // Exactly what `hintId` can produce: a digest, or the readable part in the shape it has there.
  if (code === "self_service_wanted" || code === "rules_failing") {
    return DIGEST_RE.test(match[1]!) || (SAFE_ID_PART.test(match[1]!) && parseScopeKey(match[1]!) !== null);
  }
  if (code === "low_prompt_cache") return isModelPart(match[1]!);
  return true;
}

type DismissStore = Pick<Repos["settings"], "get" | "set">;

/** The dismissed hint ids with when each was dismissed. A damaged record reads as empty: every hint shows. */
export function dismissedHints(settings: Pick<Repos["settings"], "get">): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const stored: unknown = JSON.parse(settings.get(DISMISSED_HINTS_KEY) ?? "{}");
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [id, at] of Object.entries(stored)) if (isHintId(id) && typeof at === "number" && Number.isFinite(at)) out.set(id, at);
    }
  } catch {
    // Nothing is hidden rather than something wrongly.
  }
  return out;
}

function saveDismissed(settings: DismissStore, map: Map<string, number>): void {
  settings.set(DISMISSED_HINTS_KEY, JSON.stringify(Object.fromEntries(map)));
}

/** Hides one hint for good; keeps at most `MAX_DISMISSED_HINTS`, forgetting the oldest. Returns false for an id that is no hint id. */
export function dismissHint(settings: DismissStore, id: string, now = Date.now()): boolean {
  if (!isHintId(id)) return false;
  const map = dismissedHints(settings);
  map.delete(id);
  map.set(id, now);
  const oldestFirst = [...map].sort((a, b) => a[1] - b[1]);
  while (oldestFirst.length > MAX_DISMISSED_HINTS) map.delete(oldestFirst.shift()![0]);
  saveDismissed(settings, map);
  return true;
}

/** Shows one dismissed hint again; returns whether it was dismissed. */
export function restoreHint(settings: DismissStore, id: string): boolean {
  const map = dismissedHints(settings);
  if (!map.delete(id)) return false;
  saveDismissed(settings, map);
  return true;
}

/** Shows every dismissed hint again; returns how many dismissals were kept. */
export function restoreAllHints(settings: DismissStore): number {
  const map = dismissedHints(settings);
  if (map.size) saveDismissed(settings, new Map());
  return map.size;
}

export type IdentifiedHint = HealthHint & { id: string };

/**
 * The hints to show, each with its id, without the dismissed ones; `dismissedIds` are the hints that apply now and
 * are hidden, so the console can offer to bring them back.
 */
export function collectHealthHints(deps: HealthDeps): { hints: IdentifiedHint[]; dismissedCount: number; dismissedIds: string[] } {
  const dismissed = dismissedHints(deps.repos.settings);
  const hints: IdentifiedHint[] = [];
  const hidden: string[] = [];
  for (const hint of healthHints(deps)) {
    const id = hintId(hint);
    if (dismissed.has(id)) {
      if (!hidden.includes(id)) hidden.push(id);
    } else {
      hints.push({ ...hint, id });
    }
  }
  return { hints, dismissedCount: hidden.length, dismissedIds: hidden };
}

/** One hint as an English sentence, for `sys_status`. */
export function describeHint(hint: HealthHint): string {
  switch (hint.code) {
    case "rules_failing":
      return `Group rule actions failed ${hint.failures} times in ${hint.scopeKey} in the last ${hint.windowHours} hours. Check the bot's admin permissions and the moderation log.`;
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
    case "low_prompt_cache":
      return `Model ${hint.providerId}/${hint.modelId} read ${(hint.rate * 100).toFixed(1)}% of ${hint.inputTokens} input tokens from the provider's prompt cache over ${hint.calls} calls in seven days. A prompt whose start changes on every call is never cached, which costs more and answers slower.`;
  }
}
