/**
 * What happened around the records of a reflection group (LN-4).
 *
 * A trace is one redacted line. To judge a lesson, reflection also reads the
 * episodes of the lanes that produced the group's records and a bounded
 * excerpt of their transcript. Which lanes those are is decided here, in code,
 * from the group and never from the model:
 *
 * - a lane is taken only through a turn the group's own records name, and only
 *   when that turn's recorded origin (`turn_outcomes.origin`) is the group's
 *   (`owner`, `moderator` or `member`);
 * - a member group reads only the turns of that member in that conversation;
 *   a moderator group only moderator turns of that conversation; the owner
 *   group only owner turns. A turn of another origin in the same lane, a turn
 *   without a recorded origin and a lane of another member are left out;
 * - an episode counts only when it starts inside the window, every one of its
 *   turns (as many as it says it has) can be found in the transcript inside the
 *   window and passes the same test (an episode keeps no origin of its own);
 * - nothing outside the last `REFLECTION_WINDOW_MS` is read, and every part is
 *   cut to a fixed number of characters, so the prompt stays within the budget
 *   of one reflection call.
 *
 * Everything returned is untrusted data for the model. Text is redacted before
 * it is cut, so a cut cannot leave half a secret behind. Tool output is never
 * included except the first line of a failed call, and that is also returned
 * as `untrusted` so a lesson cannot be copied from it.
 */
import type { Repos } from "../db/repo";
import type { Episode } from "../db/repo/episodes";
import type { TurnOutcome } from "../db/repo/outcomes";
import type { SessionTurn } from "../db/repo/session-events";
import { REFLECTION_WINDOW_MS, type AgentTrace } from "../db/repo/traces";

/** Lanes read per group, newest first. */
export const EVIDENCE_LANES = 3;
/** Latest turns looked at per lane. */
export const LANE_TURNS = 6;
/** Episodes shown per group. */
export const GROUP_EPISODES = 4;
/** Characters of transcript per lane and per group. */
export const LANE_EXCERPT_CHARS = 1_800;
export const GROUP_EXCERPT_CHARS = 5_000;
/** Characters of all episodes of a group. */
export const GROUP_EPISODE_CHARS = 2_000;
const TURN_TEXT_CHARS = 280;
const TOOL_ERROR_CHARS = 160;
const TOOL_ERROR_UNTRUSTED_CHARS = 400;
const EPISODE_FIELD_CHARS = { title: 80, request: 160, actions: 120, result: 160 } as const;
const EPISODE_TURN_LIMIT = 60;

export interface EvidenceGroupSeed {
  kind: "owner" | "moderator" | "member";
  scopeKey: string;
  callerId: string | null;
  traces: ReadonlyArray<Pick<AgentTrace, "id" | "turnId">>;
}

export type EvidenceRepos = Pick<Repos, "episodes" | "sessionEvents" | "outcomes">;

export interface GroupEvidence {
  /** Episode lines, newest first. */
  episodes: string[];
  /** One excerpt per lane, newest lane first. */
  transcripts: string[];
  /** Failed tool output shown in the excerpts, for the screening of what the model proposes. */
  untrusted: string[];
}

export const NO_EVIDENCE: GroupEvidence = { episodes: [], transcripts: [], untrusted: [] };

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

/** The test every turn passes before it is read: its recorded origin, conversation and person are the group's. */
function belongs(group: EvidenceGroupSeed, outcome: TurnOutcome | undefined): outcome is TurnOutcome {
  if (!outcome || outcome.origin !== group.kind) return false;
  if (group.kind !== "owner" && outcome.scopeKey !== group.scopeKey) return false;
  if (group.kind === "member" && (group.callerId === null || outcome.callerId !== group.callerId)) return false;
  return true;
}

function ago(now: number, at: number): string {
  return `${Math.max(0, Math.round((now - at) / 3_600_000))}h ago`;
}

function renderTurn(turn: SessionTurn, now: number, records: readonly number[], scrub: (text: string) => string, untrusted: string[]): string {
  const lines: string[] = [];
  const cite = records.length ? `, records ${records.map((id) => `#${id}`).join(" ")}` : "";
  lines.push(`[turn ${ago(now, turn.startedAt)}${cite}]`);
  const user = turn.events.find((e) => e.kind === "user");
  if (user) lines.push(`user: ${clip(scrub(user.content), TURN_TEXT_CHARS)}`);
  let lastCall: string | null = null;
  for (const e of turn.events) {
    if (e.kind === "tool_call") {
      lastCall = e.toolName ?? "tool";
    } else if (e.kind === "tool_result") {
      const name = e.toolName ?? lastCall ?? "tool";
      lastCall = null;
      if (e.meta.isError === true) {
        const text = scrub(e.content);
        untrusted.push(clip(text, TOOL_ERROR_UNTRUSTED_CHARS));
        lines.push(`tool ${name} failed: ${clip(text, TOOL_ERROR_CHARS)}`);
      } else {
        lines.push(`tool ${name} ok`);
      }
    }
  }
  const reply = [...turn.events].reverse().find((e) => e.kind === "assistant");
  if (reply) lines.push(`assistant: ${clip(scrub(reply.content), TURN_TEXT_CHARS)}`);
  return lines.join("\n");
}

/** The newest turns that fit `max` characters, oldest of them first. */
function fit(blocks: readonly string[], max: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    if (kept.length > 0 && used + block.length + 1 > max) break;
    kept.push(block.length > max ? `${block.slice(0, max - 1)}…` : block);
    used += block.length + 1;
  }
  return kept.reverse();
}

function renderEpisode(e: Episode, now: number, scrub: (text: string) => string): string {
  const field = (text: string, max: number) => clip(scrub(text), max);
  const parts = [`"${field(e.title, EPISODE_FIELD_CHARS.title)}"`, `asked: ${field(e.request, EPISODE_FIELD_CHARS.request)}`];
  if (e.actions) parts.push(`did: ${field(e.actions, EPISODE_FIELD_CHARS.actions)}`);
  if (e.result) parts.push(`result: ${field(e.result, EPISODE_FIELD_CHARS.result)}`);
  return `- [${e.outcome}, ${e.turnCount} turn${e.turnCount === 1 ? "" : "s"}, ${ago(now, e.endedAt)}] ${parts.join(" | ")}`;
}

/**
 * The episodes and transcript excerpts of the lanes behind one group's
 * records. Never throws: evidence that cannot be read is simply not shown, and
 * the review goes on with the trace lines alone.
 */
export function collectEvidence(
  repos: EvidenceRepos,
  group: EvidenceGroupSeed,
  opts: { now: number; scrub: (text: string) => string },
): GroupEvidence {
  try {
    return collect(repos, group, opts);
  } catch {
    return NO_EVIDENCE;
  }
}

function collect(repos: EvidenceRepos, group: EvidenceGroupSeed, opts: { now: number; scrub: (text: string) => string }): GroupEvidence {
  const { now, scrub } = opts;
  const since = now - REFLECTION_WINDOW_MS;
  const recordsOfTurn = new Map<string, number[]>();
  for (const trace of group.traces) {
    if (!trace.turnId) continue;
    const ids = recordsOfTurn.get(trace.turnId) ?? [];
    ids.push(trace.id);
    recordsOfTurn.set(trace.turnId, ids);
  }
  if (recordsOfTurn.size === 0) return NO_EVIDENCE;

  // The lanes: through the turns the group's records name, newest lane first.
  const seeds = repos.outcomes.byTurns([...recordsOfTurn.keys()]).filter((o) => belongs(group, o) && o.endedAt >= since);
  const lastSeen = new Map<string, number>();
  for (const o of seeds) lastSeen.set(o.laneKey, Math.max(lastSeen.get(o.laneKey) ?? 0, o.endedAt));
  const lanes = [...lastSeen.entries()].sort((a, b) => b[1] - a[1]).slice(0, EVIDENCE_LANES).map(([lane]) => lane);
  if (lanes.length === 0) return NO_EVIDENCE;

  // Transcript: the lane's latest turns whose own recorded origin is the group's.
  const untrusted: string[] = [];
  const transcripts: string[] = [];
  let left = GROUP_EXCERPT_CHARS;
  for (const laneKey of lanes) {
    if (left <= 0) break;
    const turns = repos.sessionEvents.laneTurns(laneKey, LANE_TURNS).filter((turn) => turn.laneKey === laneKey && turn.startedAt >= since);
    if (turns.length === 0) continue;
    const outcomes = new Map(repos.outcomes.byTurns(turns.map((turn) => turn.turnId)).map((o) => [o.turnId, o]));
    const own = turns.filter((turn) => {
      const o = outcomes.get(turn.turnId);
      return belongs(group, o) && turn.scopeKey === o.scopeKey && turn.callerId === o.callerId;
    });
    if (own.length === 0) continue;
    const blocks = fit(own.map((turn) => renderTurn(turn, now, recordsOfTurn.get(turn.turnId) ?? [], scrub, untrusted)), Math.min(LANE_EXCERPT_CHARS, left));
    const text = `Conversation lane ${transcripts.length + 1}\n${blocks.join("\n")}`;
    transcripts.push(text);
    left -= text.length;
  }

  // Episodes fail closed: one that starts before the window, whose turns cannot all be found again (a pruned
  // transcript) or whose turns are not all the group's, inside the window, is left out as a whole.
  const episodes: string[] = [];
  let episodeChars = 0;
  for (const episode of repos.episodes.forLanes(lanes, { from: since, limit: GROUP_EPISODES * 3 })) {
    if (episodes.length >= GROUP_EPISODES) break;
    if (episode.startedAt < since || episode.turnCount < 1 || episode.turnCount > EPISODE_TURN_LIMIT) continue;
    const turns = repos.sessionEvents.laneRange(episode.laneKey, Math.max(0, episode.firstEventId - 1), episode.lastEventId, EPISODE_TURN_LIMIT + 1);
    if (turns.length !== episode.turnCount) continue;
    const outcomes = new Map(repos.outcomes.byTurns(turns.map((turn) => turn.turnId)).map((o) => [o.turnId, o]));
    const whole = turns.every((turn) => {
      const o = outcomes.get(turn.turnId);
      return belongs(group, o) && turn.laneKey === episode.laneKey && turn.scopeKey === o.scopeKey && turn.callerId === o.callerId && turn.startedAt >= since;
    });
    if (!whole) continue;
    const line = renderEpisode(episode, now, scrub);
    if (episodes.length > 0 && episodeChars + line.length > GROUP_EPISODE_CHARS) break;
    episodes.push(line);
    episodeChars += line.length;
  }
  return { episodes, transcripts, untrusted };
}
