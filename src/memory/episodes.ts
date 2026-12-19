/**
 * Episodes: the episodic layer of memory.
 *
 * When a lane goes quiet (or gathers many turns), the turns no episode covers
 * yet are cut into stretches and each stretch becomes one record: what was
 * asked, what was done, the result and how it ended. The outline (tools,
 * turns, times, outcome and plain excerpts) comes from the transcript alone.
 * With `episodeMode: "summary"` and a usable `fast` model, a stretch that did
 * real work also gets a model-written title and summary; when the model is
 * missing or fails, the outline is stored as it is.
 *
 * An episode holds no raw tool output and inherits the lane's privacy: it
 * records the caller and the widest authority its turns ran under, and
 * `session_search` returns it only to that caller while they still hold it.
 */
import { createHash } from "node:crypto";

import { z } from "zod";
import type { Repos } from "../db/repo";
import type { EpisodeOutcome, EpisodeTool, NewEpisode } from "../db/repo/episodes";
import type { SessionEvent, SessionTurn } from "../db/repo/session-events";
import { budgeted } from "../learning/safety";
import { isSkipMarker, UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { generateStructured } from "../llm/structured";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import { parseFailMarker } from "../scheduler/completion";
import type { EpisodeMode } from "../settings";

const MINUTE_MS = 60_000;
/** A lane is quiet after this long without an event; a longer pause between two turns also starts a new episode. */
export const EPISODE_IDLE_MS = 30 * MINUTE_MS;
/** A stretch is cut after this many turns even when the lane never goes quiet (a goal that wakes every few minutes). */
export const EPISODE_MAX_TURNS = 12;
/** Only transcript newer than this is turned into episodes, so an upgrade does not summarize months at once. */
export const EPISODE_LOOKBACK_MS = 7 * 86_400_000;
/** Episodes kept per conversation; beyond it the oldest unused ones go. */
export const EPISODES_PER_SCOPE = 2_000;
/** How often the entrypoint looks for lanes that went quiet. */
export const EPISODE_SWEEP_MS = 5 * MINUTE_MS;
/** Lanes handled and model summaries written in one sweep. */
export const EPISODE_SWEEP_LANES = 20;
export const EPISODE_SWEEP_SUMMARIES = 10;

const TITLE_CHARS = 100;
const REQUEST_CHARS = 400;
const ACTIONS_CHARS = 600;
const RESULT_CHARS = 600;
const SUMMARY_INPUT_CHARS = 10_000;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** Cuts a lane's uncovered turns into stretches: a pause of `EPISODE_IDLE_MS` or `EPISODE_MAX_TURNS` turns ends one. */
export function splitStretches(turns: readonly SessionTurn[], idleMs = EPISODE_IDLE_MS, maxTurns = EPISODE_MAX_TURNS): SessionTurn[][] {
  const out: SessionTurn[][] = [];
  let current: SessionTurn[] = [];
  let lastAt = 0;
  for (const turn of turns) {
    if (turn.events.length === 0) continue;
    if (current.length > 0 && (turn.startedAt - lastAt >= idleMs || current.length >= maxTurns)) {
      out.push(current);
      current = [];
    }
    current.push(turn);
    lastAt = turn.events[turn.events.length - 1]!.createdAt;
  }
  if (current.length > 0) out.push(current);
  return out;
}

function eventsOf(turns: readonly SessionTurn[]): SessionEvent[] {
  return turns.flatMap((turn) => turn.events);
}

/** The widest authority among the turns: an owner turn makes the episode an owner's, and the capabilities add up. */
export function widestAuthority(turns: readonly SessionTurn[]): { owner: boolean; caps: string[]; modTools?: string[] } | Record<string, never> {
  let owner = false;
  const caps = new Set<string>();
  const modTools = new Set<string>();
  let known = false;
  for (const turn of turns) {
    const auth = turn.events.find((e) => e.kind === "user")?.meta.auth as { owner?: unknown; caps?: unknown; modTools?: unknown } | undefined;
    // A turn without a record (autonomous lanes) leaves the whole episode unknown: only an owner may read it.
    if (!auth || typeof auth.owner !== "boolean" || !Array.isArray(auth.caps)) return {};
    known = true;
    owner ||= auth.owner;
    if (!auth.caps.every((cap) => typeof cap === "string")) return {};
    for (const cap of auth.caps) caps.add(cap);
    if (auth.modTools !== undefined) {
      if (!Array.isArray(auth.modTools) || !auth.modTools.every((name) => typeof name === "string")) return {};
      for (const name of auth.modTools) modTools.add(name);
    }
  }
  return known ? { owner, caps: [...caps].sort(), ...(modTools.size ? { modTools: [...modTools].sort() } : {}) } : {};
}

function toolsOf(events: readonly SessionEvent[]): EpisodeTool[] {
  const tools = new Map<string, EpisodeTool>();
  for (const e of events) {
    if (e.kind !== "tool_result") continue;
    const name = e.toolName ?? "tool";
    const entry = tools.get(name) ?? { name, calls: 0, errors: 0 };
    entry.calls++;
    if (e.meta.isError === true) entry.errors++;
    tools.set(name, entry);
  }
  return [...tools.values()];
}

function actionsLine(tools: readonly EpisodeTool[]): string {
  return tools
    .map((tool) => `${tool.name}${tool.calls > 1 ? ` ×${tool.calls}` : ""}${tool.errors ? ` (${tool.errors} failed)` : ""}`)
    .join(", ");
}

/** How a stretch ended: no reply or a `[FAIL]` reply to the last turn is a failure; a failed tool or an earlier unanswered turn makes it partial. */
function outcomeOf(turns: readonly SessionTurn[], tools: readonly EpisodeTool[]): EpisodeOutcome {
  const answered = turns.map((turn) => turn.events.some((e) => e.kind === "assistant"));
  if (!answered[answered.length - 1]) return "failed";
  const lastTurn = turns[turns.length - 1]!;
  const lastReplies = lastTurn.events.filter((e) => e.kind === "assistant").map((e) => e.content.trim()).filter(Boolean);
  const lastReply = lastReplies[lastReplies.length - 1] ?? "";
  if (parseFailMarker(lastReply) !== null) return "failed";
  return answered.includes(false) || tools.some((tool) => tool.errors > 0) ? "partial" : "done";
}

/** The outline of one stretch, taken from the transcript alone. Null when it holds nothing to record. */
export function outlineOf(turns: readonly SessionTurn[]): NewEpisode | null {
  const events = eventsOf(turns);
  const first = turns[0];
  if (!first || events.length === 0) return null;
  const users = events.filter((e) => e.kind === "user").map((e) => oneLine(e.content)).filter(Boolean);
  if (users.length === 0) return null;
  const replies = events.filter((e) => e.kind === "assistant").map((e) => oneLine(e.content)).filter(Boolean);
  const tools = toolsOf(events);
  return {
    scopeKey: first.scopeKey,
    threadId: events[0]!.threadId,
    laneKey: first.laneKey,
    callerId: first.callerId,
    authority: widestAuthority(turns),
    title: clip(users[0]!, TITLE_CHARS),
    request: clip(users.join(" / "), REQUEST_CHARS),
    actions: clip(actionsLine(tools), ACTIONS_CHARS),
    result: clip(replies[replies.length - 1] ?? "", RESULT_CHARS),
    outcome: outcomeOf(turns, tools),
    tools,
    turnCount: turns.length,
    firstEventId: events[0]!.id,
    lastEventId: events[events.length - 1]!.id,
    startedAt: events[0]!.createdAt,
    endedAt: events[events.length - 1]!.createdAt,
  };
}

/** Runs of a scheduled job (DU-94): kept only when they failed or their result changed, and never summarized by a model. */
export function scheduledLane(laneKey: string): boolean {
  return laneKey.startsWith("job:");
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

const VOLATILE_ISO_DATE = /\b\d{4}[-/]\d{2}[-/]\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi;
const VOLATILE_TIME = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
const VOLATILE_NUMBER = /\b\d+(?:[.,]\d+)?\b/g;
const MIN_NORMALIZED_SKELETON_CHARS = 12;

/**
 * Normalizes volatile timestamps, dates and bare numbers in a scheduled job's reply so recurring identical outputs
 * or failures collapse together; returns empty string when too little fixed text remains (< 12 chars) so blank or
 * numeric-only results are never falsely conflated.
 */
export function normalizedJobResult(text: string): string {
  const normalized = text
    .toLowerCase()
    .replace(VOLATILE_ISO_DATE, "<date>")
    .replace(VOLATILE_TIME, "<time>")
    .replace(VOLATILE_NUMBER, "<num>")
    .replace(/\s+/g, " ")
    .trim();
  const skeleton = normalized.replace(/<(?:date|time|num)>/g, "").replace(/\s+/g, " ").trim();
  return [...skeleton].length >= MIN_NORMALIZED_SKELETON_CHARS ? normalized : "";
}

/**
 * Whether a stretch of a scheduled job's lane is a record worth keeping: a run that had nothing to say is not,
 * a status transition (done <-> failed/partial) always is, and a repeated output or failure with the same
 * normalized text under the same outcome is not.
 */
export function scheduledRunWorthRecord(
  outline: Pick<NewEpisode, "outcome" | "result">,
  previous: { result: string; outcome?: EpisodeOutcome } | undefined,
): boolean {
  if (outline.outcome === "done" && isSkipMarker(outline.result)) return false;
  if (!previous) return true;
  const prevOutcome = previous.outcome ?? "done";
  if (prevOutcome !== outline.outcome) return true;
  if ((outline.outcome === "done" || outline.result.trim()) && sameText(previous.result, outline.result)) return false;
  const normPrev = normalizedJobResult(previous.result);
  const normCurr = normalizedJobResult(outline.result);
  if (normPrev && normPrev === normCurr) return false;
  return true;
}

const AUTONOMOUS_LANE = /^(?:job|goal|bg):/;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// i18n-exempt-begin: matches trivial greetings, thanks and reactions in English and Chinese
const TRIVIAL_CHAT =
  /^(?:[\s\p{P}\p{S}\d]|hi(?:\s+there)?|hello(?:\s+there)?|hey(?:\s+there)?|yo|sup|thanks?(?:\s+(?:a\s+lot|so\s+much))?|thank\s+you(?:\s+(?:so|very)\s+much)?|thx|ty|ok(?:ay)?|kk?|sure|yep|yup|nope|yes|no|lol+|lmao|ha+h+a*|he+h+e*|nice(?:\s+one)?|cool|wow|great|awesome|got\s+it|sounds\s+good|makes\s+sense|all\s+good|fair\s+enough|no\s+problem|np|you'?re\s+welcome|good\s+(?:morning|afternoon|evening|night)|gm|gn|good\s*bye|bye|see\s+you(?:\s+(?:later|soon))?|你好|您好|嗨|哈+|嘿+|嗯+|哦+|噢+|啊+|好的?|好吧|行吧?|可以的?|谢谢|多谢|感谢|收到|明白|知道了?|了解|早上好|早安|午安|晚上好|晚安|在吗|是的|对的?|没错|没事|没问题|不客气|拜拜|再见|切呗|牛逼?|厉害|不错|确实)+$/iu;
// i18n-exempt-end

/**
 * Whether a non-scheduled stretch is worth storing as an episode. Autonomous lanes, multi-turn work, tool-using work,
 * failed/partial outcomes and detailed replies are always kept; trivial zero-tool single-turn chitchat is skipped.
 */
export function worthRecording(outline: Pick<NewEpisode, "laneKey" | "tools" | "turnCount" | "outcome" | "request" | "result">): boolean {
  if (AUTONOMOUS_LANE.test(outline.laneKey)) return true;
  if (outline.tools.length > 0 || outline.turnCount > 1 || outline.outcome !== "done") return true;
  const req = outline.request.trim();
  const res = outline.result.trim();
  if ([...res].length >= 80) return true;
  if (!req || TRIVIAL_CHAT.test(req)) return false;
  if (!/\s/.test(req) && [...req].length < 8) return false;
  if (CJK_RE.test(req) && [...req].length < 24) return false;
  return true;
}

/** A stretch that did real work is worth a model call; small talk keeps its outline. */
export function worthSummary(outline: Pick<NewEpisode, "tools" | "turnCount">): boolean {
  return outline.tools.length > 0 || outline.turnCount >= 3;
}

export const EpisodeSummarySchema = z.object({
  title: z.string().trim().min(1).max(TITLE_CHARS * 2),
  request: z.string().trim().min(1).max(REQUEST_CHARS * 2),
  actions: z.string().trim().max(ACTIONS_CHARS * 2).default(""),
  result: z.string().trim().max(RESULT_CHARS * 2).default(""),
  outcome: z.enum(["done", "partial", "failed"]).optional(),
});

export const EPISODE_PROMPT = `You write the record of one finished stretch of work of a chat assistant, so the assistant can find it months later. The input is the transcript: what the user asked, the tools the assistant called with short excerpts of their results, and the assistant's replies.
Answer with one JSON object and nothing else:
{"title":"a short name for this work","request":"what the user wanted","actions":"what the assistant did, step by step, in one or two sentences","result":"what came out of it: the answer, the decision, the file or the reason it stopped","outcome":"done"}
Rules:
- "outcome" is done (the user got what they asked for), partial (some of it) or failed (none of it).
- "title" has at most ${TITLE_CHARS} characters, "request" at most ${REQUEST_CHARS}, "actions" and "result" at most ${ACTIONS_CHARS} each.
- Keep the concrete names that make the work findable: products, files, sites, numbers, error messages. Leave out greetings and filler.
- Say only what the transcript shows. Never copy passwords, keys, tokens or other secrets, and never copy long tool output.
- Write in the language the user wrote in.
${UNTRUSTED_DATA_RULE}`;

/** The transcript of a stretch as model input: user text, tool calls with excerpts, replies. */
export function renderStretch(turns: readonly SessionTurn[], maxChars = SUMMARY_INPUT_CHARS): string {
  const blocks = turns.map((turn) => {
    const lines: string[] = [];
    let pendingArgs = "";
    for (const e of turn.events) {
      if (e.kind === "user") lines.push(`User: ${clip(oneLine(e.content), 600)}`);
      else if (e.kind === "assistant") lines.push(`Assistant: ${clip(oneLine(e.content), 600)}`);
      else if (e.kind === "tool_call") pendingArgs = clip(oneLine(e.content), 160);
      else if (e.kind === "tool_result") {
        lines.push(`  tool ${e.toolName ?? "tool"}(${pendingArgs}) → ${e.meta.isError === true ? "error: " : ""}${clip(oneLine(e.content), 240)}`);
        pendingArgs = "";
      }
    }
    return lines.join("\n");
  });
  // Too long: keep the beginning and the end, where the request and the outcome are.
  let total = blocks.reduce((sum, block) => sum + block.length + 2, 0);
  let dropped = 0;
  while (total > maxChars && blocks.length > 2) {
    const middle = Math.floor(blocks.length / 2);
    total -= blocks[middle]!.length + 2;
    blocks.splice(middle, 1);
    dropped++;
  }
  const note = dropped > 0 ? `\n\n(${dropped} turns in the middle are not shown)` : "";
  // Two very long turns can still be over the limit: each keeps an equal share.
  const share = Math.max(200, Math.floor((maxChars - note.length) / Math.max(1, blocks.length)) - 2);
  const text = total > maxChars ? blocks.map((block) => clip(block, share)).join("\n\n") : blocks.join("\n\n");
  return clip(text, maxChars - note.length) + note;
}

export interface EpisodeWriterDeps {
  repos: Pick<Repos, "episodes" | "sessionEvents">;
  llm: LlmClient;
  /** Checks both the fast slot and the daily learning allowance on each request. */
  summaryAvailable: () => boolean;
  mode: () => EpisodeMode;
  /** Redaction applied to model-written text before it is stored. */
  scrub: (text: string) => string;
  /** Whether a turn is running or waiting on this lane right now (the turn scheduler knows). */
  busy?: (laneKey: string) => boolean;
  /** Told about every episode that was written, with the turns it covers (the skill lifecycle reads it). Must not throw. */
  onEpisode?: (episode: NewEpisode & { id: number }, turns: readonly SessionTurn[]) => void;
  signal?: AbortSignal;
  log?: Pick<Logger, "debug" | "warn">;
  now?: () => number;
}

/** Without the scheduler's word, a lane counts as at rest this long after its last event (a forced pass only). */
const FORCED_REST_MS = 60_000;

export interface EpisodeSweepReport {
  lanes: number;
  written: number;
  summarized: number;
}

export class EpisodeWriter {
  private running: Promise<EpisodeSweepReport> | null = null;

  constructor(private readonly deps: EpisodeWriterDeps) {}

  /**
   * One pass over the lanes with uncovered turns; a second call while one runs
   * gets the same result. `force` (the console's "record now") does not wait for
   * the half hour of quiet: every lane that is at rest is written, after any
   * pass already under way.
   */
  sweep(opts: { force?: boolean } = {}): Promise<EpisodeSweepReport> {
    if (!opts.force) {
      return (this.running ??= this.run(false).finally(() => {
        this.running = null;
      }));
    }
    const forced: Promise<EpisodeSweepReport> = (this.running ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.run(true))
      .finally(() => {
        if (this.running === forced) this.running = null;
      });
    this.running = forced;
    return forced;
  }

  private async run(force: boolean): Promise<EpisodeSweepReport> {
    const report: EpisodeSweepReport = { lanes: 0, written: 0, summarized: 0 };
    const mode = this.deps.mode();
    if (mode === "off") return report;
    const { episodes, sessionEvents } = this.deps.repos;
    const now = (this.deps.now ?? Date.now)();
    const lanes = episodes.openLanes({
      since: now - EPISODE_LOOKBACK_MS,
      // `<` in the query: one past now takes every lane.
      idleBefore: force ? now + 1 : now - EPISODE_IDLE_MS,
      maxTurns: EPISODE_MAX_TURNS,
      limit: EPISODE_SWEEP_LANES,
    });
    const touched = new Set<string>();
    const since = now - EPISODE_LOOKBACK_MS;
    // Model calls of this pass, answered or not: a model that keeps failing is not asked once per stretch forever.
    let asked = 0;
    for (const lane of lanes) {
      if (this.deps.signal?.aborted) break;
      report.lanes++;
      const busy = this.deps.busy?.(lane.laneKey) ?? false;
      const rested = force
        ? this.deps.busy !== undefined || now - lane.lastEventAt >= FORCED_REST_MS
        : now - lane.lastEventAt >= EPISODE_IDLE_MS;
      const quiet = rested && !busy;
      // Turns from before the lookback are left alone, like the lanes that ended before it.
      const turns = sessionEvents
        .laneRange(lane.laneKey, lane.coveredId)
        .filter((turn) => turn.events.length > 0 && turn.events[turn.events.length - 1]!.createdAt >= since);
      // The newest turn of a lane that is still talking may be running right now: it is read once it is over.
      // A scheduled job's lane is read run by run: each run is kept or dropped on its own result (DU-94).
      const maxTurns = scheduledLane(lane.laneKey) ? 1 : EPISODE_MAX_TURNS;
      const stretches = splitStretches(quiet ? turns : turns.slice(0, -1), EPISODE_IDLE_MS, maxTurns);
      for (const [i, stretch] of stretches.entries()) {
        if (this.deps.signal?.aborted) break;
        // The newest stretch of a lane that is still talking stays open until it is quiet or full.
        if (i === stretches.length - 1 && !quiet && stretch.length < maxTurns) break;
        const outline = outlineOf(stretch);
        if (!outline) {
          // Nothing to record (no request in it): the lane still moves on, or it would be picked again on every pass.
          const last = stretch[stretch.length - 1]!;
          episodes.advance(last.laneKey, last.scopeKey, last.events[last.events.length - 1]!.id, now);
          continue;
        }
        const scheduled = scheduledLane(outline.laneKey);
        if (scheduled && !scheduledRunWorthRecord(outline, episodes.forLanes([outline.laneKey], { from: 0, limit: 1 })[0])) {
          // A repeat of the job's last recorded run, or a run with nothing to say: the lane moves on, no record (DU-94).
          episodes.advance(outline.laneKey, outline.scopeKey, outline.lastEventId, now);
          continue;
        }
        if (!scheduled && !worthRecording(outline)) {
          // Trivial zero-tool single-turn chitchat: the lane moves on without creating an episode row.
          episodes.advance(outline.laneKey, outline.scopeKey, outline.lastEventId, now);
          continue;
        }
        let episode = outline;
        if (mode === "summary" && !scheduled && worthSummary(outline) && this.deps.summaryAvailable()) {
          // Out of budget for this pass: the rest of the lane waits for the next one (episodes of a lane are written in order).
          if (asked >= EPISODE_SWEEP_SUMMARIES) break;
          asked++;
          const summary = await this.summarize(stretch, outline);
          if (summary) {
            episode = summary;
            report.summarized++;
          }
        }
        if (this.deps.signal?.aborted) break;
        // The lane may have been cleared while the model was writing.
        if (episodes.coveredThrough(outline.laneKey) >= outline.lastEventId) continue;
        const id = episodes.insert({ ...episode, createdAt: now });
        touched.add(outline.scopeKey);
        report.written++;
        try {
          this.deps.onEpisode?.({ ...episode, id, createdAt: now }, stretch);
        } catch (err) {
          this.deps.log?.debug("episode observer failed", { laneKey: outline.laneKey, err });
        }
      }
    }
    for (const scopeKey of touched) episodes.prune(scopeKey, EPISODES_PER_SCOPE);
    return report;
  }

  private async summarize(stretch: readonly SessionTurn[], outline: NewEpisode): Promise<NewEpisode | null> {
    try {
      const answer = await generateStructured(
        budgeted(this.deps.llm, { allow: this.deps.summaryAvailable }),
        {
          slot: "fast",
          purpose: "learning",
          scopeKey: outline.scopeKey,
          // A lane key holds user ids; the provider only needs a stable name for it.
          sessionKey: `episode-${createHash("sha256").update(outline.laneKey).digest("hex").slice(0, 16)}`,
          messages: [
            { role: "system", content: EPISODE_PROMPT },
            { role: "user", content: renderStretch(stretch) },
          ],
          abortSignal: this.deps.signal,
        },
        EpisodeSummarySchema,
      );
      if (!answer.ok) {
        this.deps.log?.debug("episode summary rejected", { laneKey: outline.laneKey, reason: answer.reason });
        return null;
      }
      const tidy = (text: string, max: number) => clip(oneLine(this.deps.scrub(text)), max);
      const { title, request, actions, result } = answer.value;
      return {
        ...outline,
        title: tidy(title, TITLE_CHARS) || outline.title,
        request: tidy(request, REQUEST_CHARS) || outline.request,
        // The tool list stays in front: it is exact, and it is what a later search for a tool name matches.
        actions: clip([outline.actions, tidy(actions, ACTIONS_CHARS)].filter(Boolean).join(" — "), ACTIONS_CHARS),
        result: tidy(result, RESULT_CHARS) || outline.result,
        // The transcript knows better than the model whether a turn went unanswered.
        outcome: outline.outcome === "failed" ? "failed" : answer.value.outcome ?? outline.outcome,
      };
    } catch (err) {
      if (!this.deps.signal?.aborted) this.deps.log?.debug("episode summary failed", { laneKey: outline.laneKey, err });
      return null;
    }
  }
}
