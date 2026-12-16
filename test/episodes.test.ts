import { describe, expect, test } from "bun:test";
import { turnQueueKey } from "../src/agent/conversation";
import { coversAuthority, TurnTranscript } from "../src/agent/transcript";
import type { Repos } from "../src/db/repo";
import { purgeDepartedChat } from "../src/db/repo/chat-purge";
import type { Episode, NewEpisode } from "../src/db/repo/episodes";
import type { SessionEventKind, SessionTurn } from "../src/db/repo/session-events";
import { UNTRUSTED_DATA_RULE } from "../src/llm/prompts";
import { messageTextOf } from "../src/llm/types";
import {
  EPISODE_IDLE_MS, EPISODE_LOOKBACK_MS, EPISODE_MAX_TURNS, EPISODE_PROMPT, EPISODE_SWEEP_LANES, EPISODE_SWEEP_SUMMARIES, EPISODES_PER_SCOPE,
  EpisodeWriter, outlineOf, renderStretch, splitStretches, widestAuthority, worthSummary,
} from "../src/memory/episodes";
import { CAPABILITIES, scopeFromKey, type Capability } from "../src/scope";
import { DEFAULT_RUNTIME_SETTINGS, type EpisodeMode } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { dmScope, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, makePort, makeServices, OWNER_ID, silentLog, toolCtx } from "./helpers";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The writer's clock is injected; tool calls use the real one, so both start here. */
const T0 = Date.now();

const ALICE = "7";
const BOB = "8";
const CAROL = "9";
const OTHER_SCOPE = groupScope("-100456");
const SECOND_INSTANCE_SCOPE = groupScope(GROUP_ID, "second");

type Authority = { owner: boolean; caps: string[] };
const MEMBER: Authority = { owner: false, caps: ["chat"] };
const OWNER: Authority = { owner: true, caps: [...CAPABILITIES].sort() };

interface Lane {
  scopeKey: string;
  laneKey: string;
  callerId: string | null;
  threadId?: string;
}

/** A chat lane as the pipeline names it (`turnQueueKey`). */
function laneOf(callerId: string | null, scopeKey = GROUP_SCOPE, threadId?: string): Lane {
  return { scopeKey, callerId, threadId, laneKey: turnQueueKey(scopeFromKey(scopeKey), callerId, threadId) };
}

interface ToolStep {
  name: string;
  args?: Record<string, unknown>;
  result?: string;
  error?: boolean;
}

interface TurnSpec {
  ask: string;
  tools?: ToolStep[];
  /** The reply; `null` leaves the turn unanswered. */
  reply?: string | null;
  /** The stored authority record; `null` stores none (as autonomous lanes do). Defaults to a plain member. */
  auth?: Authority | null;
  /** Time between two events of the turn. */
  stepMs?: number;
}

let turnSeq = 0;

/** Writes one turn the way `TurnTranscript` stores it, at a scripted time. */
function writeTurn(repos: Repos, lane: Lane, at: number, spec: TurnSpec): { turnId: string; endsAt: number } {
  const turnId = `turn-${++turnSeq}`;
  const stepMs = spec.stepMs ?? 1_000;
  const auth = spec.auth === undefined ? MEMBER : spec.auth;
  let seq = 0;
  let t = at;
  const add = (kind: SessionEventKind, content: string, extra: { messageId?: string; toolName?: string; meta?: Record<string, unknown> } = {}) => {
    repos.sessionEvents.append({
      scopeKey: lane.scopeKey, threadId: lane.threadId, laneKey: lane.laneKey, turnId, callerId: lane.callerId, seq: seq++, kind, content, createdAt: t, ...extra,
    });
    t += stepMs;
  };
  add("user", spec.ask, { messageId: `msg-${turnSeq}`, ...(auth ? { meta: { auth } } : {}) });
  for (const [i, tool] of (spec.tools ?? []).entries()) {
    const callId = `call-${turnSeq}-${i}`;
    add("tool_call", JSON.stringify(tool.args ?? {}), { toolName: tool.name, meta: { callId } });
    const result = tool.result ?? `${tool.name} ok`;
    add("tool_result", result, { toolName: tool.name, meta: { callId, isError: tool.error === true, chars: result.length } });
  }
  if (spec.reply !== null) add("assistant", spec.reply ?? `Here you go: ${spec.ask}`);
  return { turnId, endsAt: t - stepMs };
}

/** Writes turns `gapMs` apart (start to start); returns their ids. */
function writeTurns(repos: Repos, lane: Lane, at: number, gapMs: number, specs: TurnSpec[]): string[] {
  return specs.map((spec, i) => writeTurn(repos, lane, at + i * gapMs, spec).turnId);
}

const laneTurns = (repos: Repos, lane: Lane): SessionTurn[] => repos.sessionEvents.laneRange(lane.laneKey, 0);
const turnIds = (stretches: SessionTurn[][]): string[][] => stretches.map((s) => s.map((t) => t.turnId));
const oldestFirst = (repos: Repos, scopeKey = GROUP_SCOPE): Episode[] => repos.episodes.list(scopeKey, 10_000).reverse();

/** The user requests of the turns an episode covers, read back from the transcript. */
function asksOf(repos: Repos, e: Episode): string[] {
  return repos.sessionEvents
    .laneRange(e.laneKey, e.firstEventId - 1, e.lastEventId)
    .flatMap((t) => t.events.filter((x) => x.kind === "user").map((x) => x.content));
}

function writerFor(
  repos: Repos,
  opts: {
    now: () => number; mode?: EpisodeMode | (() => EpisodeMode); llm?: FakeLlm; available?: () => boolean; scrub?: (text: string) => string;
    busy?: (laneKey: string) => boolean;
  },
) {
  const llm = opts.llm ?? new FakeLlm(() => {
    throw new Error("no model in this test");
  });
  const mode = opts.mode ?? "outline";
  const writer = new EpisodeWriter({
    repos,
    llm,
    summaryAvailable: opts.available ?? (() => true),
    mode: typeof mode === "function" ? mode : () => mode,
    scrub: opts.scrub ?? ((text) => text),
    log: silentLog,
    now: opts.now,
    ...(opts.busy ? { busy: opts.busy } : {}),
  });
  return { writer, llm };
}

const SUMMARY = { title: "Model title", request: "Model request", actions: "model actions", result: "model result", outcome: "done" };
const summaryModel = (over: Record<string, unknown> = {}) => new FakeLlm(() => ({ text: JSON.stringify({ ...SUMMARY, ...over }) }));

let endSeq = 0;

/** A stored episode for repository and tool tests; every new one ends a minute after the previous one. */
function newEpisode(callerId: string | null, over: Partial<NewEpisode> = {}): NewEpisode {
  const scopeKey = over.scopeKey ?? GROUP_SCOPE;
  const endedAt = over.endedAt ?? T0 - DAY + ++endSeq * MIN;
  return {
    scopeKey,
    threadId: "",
    laneKey: laneOf(callerId, scopeKey).laneKey,
    callerId,
    authority: MEMBER,
    title: "Untitled work",
    request: "something",
    actions: "",
    result: "",
    outcome: "done",
    tools: [],
    turnCount: 1,
    firstEventId: 0,
    lastEventId: 0,
    startedAt: endedAt - MIN,
    endedAt,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Pure functions

describe("episodes: stretches, outlines and authority", () => {
  test("a pause of 30 minutes after the end of a turn starts a new stretch", () => {
    expect(EPISODE_IDLE_MS).toBe(30 * MIN);
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    const a = writeTurn(repos, lane, T0, { ask: "a" });
    const b = writeTurn(repos, lane, a.endsAt + 29 * MIN, { ask: "b" });
    const cAt = b.endsAt + EPISODE_IDLE_MS;
    // A long turn: 8 events five minutes apart, so it ends 35 minutes after it starts.
    const c = writeTurn(repos, lane, cAt, { ask: "c", tools: [{ name: "t1" }, { name: "t2" }, { name: "t3" }], stepMs: 5 * MIN });
    expect(c.endsAt).toBe(cAt + 35 * MIN);
    // 40 minutes after the start of c but only 5 after its end: the same stretch.
    const d = writeTurn(repos, lane, cAt + 40 * MIN, { ask: "d" });
    const turns = laneTurns(repos, lane);
    expect(turnIds(splitStretches(turns))).toEqual([[a.turnId, b.turnId], [c.turnId, d.turnId]]);
    expect(turnIds(splitStretches(turns, 10 * MIN))).toEqual([[a.turnId], [b.turnId], [c.turnId, d.turnId]]);
    // A turn without events is skipped.
    expect(turnIds(splitStretches([{ ...turns[0]!, events: [] }, turns[1]!]))).toEqual([[b.turnId]]);
    expect(splitStretches([])).toEqual([]);
  });

  test("a stretch is cut at 12 turns even without a pause", () => {
    expect(EPISODE_MAX_TURNS).toBe(12);
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurns(repos, lane, T0, MIN, Array.from({ length: 25 }, (_, i) => ({ ask: `step ${i}` })));
    const turns = laneTurns(repos, lane);
    expect(splitStretches(turns).map((s) => s.length)).toEqual([12, 12, 1]);
    expect(splitStretches(turns, EPISODE_IDLE_MS, 5).map((s) => s.length)).toEqual([5, 5, 5, 5, 5]);
  });

  test("outlineOf lists the tools with counts and errors and records the request, result and span", () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurn(repos, lane, T0, {
      ask: "Compare the  prices\nof the X1 and the T14",
      tools: [{ name: "web_fetch" }, { name: "web_fetch", error: true, result: "timeout" }],
      reply: "The X1 page timed out.",
    });
    writeTurn(repos, lane, T0 + 5 * MIN, { ask: "Try again", tools: [{ name: "memory_save" }, { name: "web_fetch" }], reply: "X1: 1299 EUR, T14: 999 EUR." });
    const turns = laneTurns(repos, lane);
    const events = turns.flatMap((t) => t.events);
    const outline = outlineOf(turns)!;
    expect(outline).toMatchObject({
      scopeKey: GROUP_SCOPE,
      laneKey: lane.laneKey,
      callerId: ALICE,
      authority: MEMBER,
      title: "Compare the prices of the X1 and the T14",
      request: "Compare the prices of the X1 and the T14 / Try again",
      actions: "web_fetch ×3 (1 failed), memory_save",
      result: "X1: 1299 EUR, T14: 999 EUR.",
      outcome: "partial",
      turnCount: 2,
      firstEventId: events[0]!.id,
      lastEventId: events[events.length - 1]!.id,
      startedAt: T0,
      endedAt: events[events.length - 1]!.createdAt,
    });
    expect(outline.tools).toEqual([{ name: "web_fetch", calls: 3, errors: 1 }, { name: "memory_save", calls: 1, errors: 0 }]);
  });

  test("outlineOf clips long text by characters, CJK included", () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurn(repos, lane, T0, { ask: "a".repeat(1_000), reply: "b".repeat(1_000) });
    writeTurn(repos, lane, T0 + MIN, { ask: "火".repeat(500), reply: null });
    const outline = outlineOf(laneTurns(repos, lane))!;
    const chars = (text: string) => [...text].length;
    expect(chars(outline.title)).toBe(100);
    expect(outline.title.endsWith("…")).toBe(true);
    expect(chars(outline.request)).toBe(400);
    expect(outline.request.endsWith("…")).toBe(true);
    expect(chars(outline.result)).toBe(600);
    const cjk = freshRepos();
    writeTurn(cjk, lane, T0, { ask: "火".repeat(500) });
    expect(chars(outlineOf(laneTurns(cjk, lane))!.title)).toBe(100);
  });

  test("outcome: done when every turn is answered, failed without a last reply, partial with an earlier gap", () => {
    const outcome = (specs: TurnSpec[]) => {
      const repos = freshRepos();
      const lane = laneOf(ALICE);
      writeTurns(repos, lane, T0, MIN, specs);
      return outlineOf(laneTurns(repos, lane))!.outcome;
    };
    expect(outcome([{ ask: "one", tools: [{ name: "web_fetch" }] }, { ask: "two" }])).toBe("done");
    expect(outcome([{ ask: "one" }, { ask: "two", tools: [{ name: "web_fetch" }], reply: null }])).toBe("failed");
    expect(outcome([{ ask: "one", reply: null }, { ask: "two" }])).toBe("partial");
    expect(outcome([{ ask: "one", tools: [{ name: "web_fetch", error: true }] }])).toBe("partial");
  });

  test("outlineOf records nothing for a stretch without user text", () => {
    expect(outlineOf([])).toBeNull();
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurn(repos, lane, T0, { ask: "   \n " });
    expect(outlineOf(laneTurns(repos, lane))).toBeNull();
  });

  test("widestAuthority adds up the turns; one turn without a record makes it unknown", () => {
    const authorityOf = (records: Array<Authority | null | Record<string, unknown>>) => {
      const repos = freshRepos();
      const lane = laneOf(ALICE);
      writeTurns(repos, lane, T0, MIN, records.map((auth, i) => ({ ask: `turn ${i}`, auth: auth as Authority | null })));
      return widestAuthority(laneTurns(repos, lane));
    };
    expect(authorityOf([MEMBER, { owner: false, caps: ["mod", "chat"] }])).toEqual({ owner: false, caps: ["chat", "mod"] });
    const limited = authorityOf([MEMBER, { owner: false, caps: ["chat"], modTools: ["chat_history_query"] }]);
    expect(coversAuthority({ owner: false, caps: ["chat"] }, limited)).toBe(false);
    expect(coversAuthority({ owner: false, caps: ["chat"], modTools: ["mod_restrict"] }, limited)).toBe(false);
    expect(coversAuthority({ owner: false, caps: ["chat", "mod"] }, limited)).toBe(true);
    expect(authorityOf([MEMBER, OWNER])).toEqual({ owner: true, caps: [...CAPABILITIES].sort() });
    expect(authorityOf([OWNER, null])).toEqual({});
    expect(authorityOf([null, MEMBER])).toEqual({});
    expect(authorityOf([{ owner: "yes", caps: ["chat"] }])).toEqual({});
    expect(authorityOf([{ owner: false, caps: "chat" }])).toEqual({});
    expect(widestAuthority([])).toEqual({});
  });

  test("worthSummary: tools or at least three turns", () => {
    const tool = { name: "web_fetch", calls: 1, errors: 0 };
    expect(worthSummary({ tools: [], turnCount: 1 })).toBe(false);
    expect(worthSummary({ tools: [], turnCount: 2 })).toBe(false);
    expect(worthSummary({ tools: [], turnCount: 3 })).toBe(true);
    expect(worthSummary({ tools: [tool], turnCount: 1 })).toBe(true);
  });

  test("renderStretch shows requests, tool calls with excerpts and replies, and drops middle turns when too long", () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurn(repos, lane, T0, {
      ask: "Fetch the page",
      tools: [{ name: "web_fetch", args: { url: "https://a.example" }, result: "404 not found", error: true }],
      reply: "The page is gone.",
    });
    expect(renderStretch(laneTurns(repos, lane))).toBe(
      ["User: Fetch the page", '  tool web_fetch({"url":"https://a.example"}) → error: 404 not found', "Assistant: The page is gone."].join("\n"),
    );
    const long = freshRepos();
    writeTurns(long, lane, T0, MIN, Array.from({ length: 30 }, (_, i) => ({ ask: `ask ${i} ${"x".repeat(300)}` })));
    const text = renderStretch(laneTurns(long, lane), 2_000);
    expect(text).toContain("User: ask 0 ");
    expect(text).toContain("User: ask 29 ");
    expect(text).toMatch(/\(\d+ turns in the middle are not shown\)$/);
    // `maxChars` bounds the model input; only the short note may come on top (each turn here is ~640 characters).
    expect(text.length).toBeLessThan(2_500);
  });
});

// ---------------------------------------------------------------------------
// The writer

describe("episodes: the writer", () => {
  test("a quiet lane gets exactly one episode, and later sweeps do not write it again", async () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurns(repos, lane, T0 - 2 * HOUR, 5 * MIN, [
      { ask: "Where is the staging config?", tools: [{ name: "kb_search" }], reply: "In deploy/staging.yaml." },
      { ask: "Thanks", reply: "You're welcome." },
    ]);
    const events = laneTurns(repos, lane).flatMap((t) => t.events);
    let clock = T0;
    const { writer } = writerFor(repos, { now: () => clock });
    // A second call while one runs shares its result.
    const [a, b] = await Promise.all([writer.sweep(), writer.sweep()]);
    expect(a).toEqual({ lanes: 1, written: 1, summarized: 0 });
    expect(b).toBe(a);
    const [episode] = oldestFirst(repos);
    expect(episode).toMatchObject({
      scopeKey: GROUP_SCOPE,
      laneKey: lane.laneKey,
      callerId: ALICE,
      authority: MEMBER,
      title: "Where is the staging config?",
      request: "Where is the staging config? / Thanks",
      actions: "kb_search",
      result: "You're welcome.",
      outcome: "done",
      turnCount: 2,
      firstEventId: events[0]!.id,
      lastEventId: events[events.length - 1]!.id,
      createdAt: T0,
    });
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
    clock = T0 + DAY;
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(1);

    // New talk in the same lane: a second episode once it is quiet, covering only the new turn.
    writeTurn(repos, lane, T0 + DAY + MIN, { ask: "One more question" });
    clock = T0 + DAY + 5 * MIN;
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
    clock = T0 + DAY + 40 * MIN;
    expect(await writer.sweep()).toEqual({ lanes: 1, written: 1, summarized: 0 });
    const second = oldestFirst(repos)[1]!;
    expect(second.firstEventId).toBeGreaterThan(episode!.lastEventId);
    expect(second).toMatchObject({ title: "One more question", turnCount: 1 });
  });

  test("a scheduled job keeps a record only of a run that failed or said something new, never summarized (DU-94)", async () => {
    const repos = freshRepos();
    const job: Lane = { scopeKey: GROUP_SCOPE, callerId: OWNER_ID, laneKey: "job:j1" };
    // Hourly runs: the same news twice, nothing to say, a failure, then something new.
    const runs: TurnSpec[] = [
      { ask: "Check the release page", reply: "v1.2 is out." },
      { ask: "Check the release page", reply: "v1.2  is out." },
      { ask: "Check the release page", reply: "[SKIP]" },
      { ask: "Check the release page", reply: null },
      { ask: "Check the release page", reply: "v1.3 is out." },
    ];
    writeTurns(repos, job, T0 - 10 * HOUR, HOUR, runs);
    const llm = summaryModel();
    const { writer } = writerFor(repos, { now: () => T0, llm });
    await writer.sweep();
    expect(oldestFirst(repos).map((e) => [e.result, e.outcome])).toEqual([["v1.2 is out.", "done"], ["", "failed"], ["v1.3 is out.", "done"]]);
    expect(llm.calls).toHaveLength(0);
    // Nothing is picked again.
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
  });

  test("a job that runs every 15 minutes is read run by run: a new result before skips is kept (DU-94)", async () => {
    const repos = freshRepos();
    const job: Lane = { scopeKey: GROUP_SCOPE, callerId: OWNER_ID, laneKey: "job:j2" };
    writeTurns(repos, job, T0 - 3 * HOUR, 15 * MIN, [
      { ask: "Check the feed", reply: "A new post: release notes." },
      { ask: "Check the feed", reply: "[SKIP]" },
      { ask: "Check the feed", reply: "[SKIP]" },
    ]);
    const { writer } = writerFor(repos, { now: () => T0, llm: summaryModel() });
    await writer.sweep();
    expect(oldestFirst(repos).map((e) => [e.result, e.turnCount])).toEqual([["A new post: release notes.", 1]]);
  });

  test("a lane that is still talking stays open until it goes quiet", async () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurns(repos, lane, T0 - 3 * HOUR, 5 * MIN, [{ ask: "earlier work 1" }, { ask: "earlier work 2" }]);
    const current = writeTurns(repos, lane, T0 - 10 * MIN, 5 * MIN, [{ ask: "current work 1" }, { ask: "current work 2" }]);
    let clock = T0;
    const { writer } = writerFor(repos, { now: () => clock });
    await writer.sweep();
    const firstCurrentEvent = Math.min(...laneTurns(repos, lane).filter((t) => current.includes(t.turnId)).flatMap((t) => t.events.map((e) => e.id)));
    expect(repos.episodes.coveredThrough(lane.laneKey)).toBeLessThan(firstCurrentEvent);
    clock = T0 + 31 * MIN;
    await writer.sweep();
    const episodes = oldestFirst(repos);
    expect(episodes.map((e) => e.title)).toEqual(["earlier work 1", "current work 1"]);
    expect(episodes.map((e) => e.turnCount)).toEqual([2, 2]);
  });

  test("a lane that gathers 12 turns is cut even while it keeps talking", async () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    const n = EPISODE_MAX_TURNS + 2;
    writeTurns(repos, lane, T0 - n * MIN, MIN, Array.from({ length: n }, (_, i) => ({ ask: `step ${i}` })));
    let clock = T0;
    const { writer } = writerFor(repos, { now: () => clock });
    expect(await writer.sweep()).toEqual({ lanes: 1, written: 1, summarized: 0 });
    const [first] = oldestFirst(repos);
    expect(first!.turnCount).toBe(EPISODE_MAX_TURNS);
    expect(asksOf(repos, first!)).toEqual(Array.from({ length: EPISODE_MAX_TURNS }, (_, i) => `step ${i}`));
    // The two newer turns stay open while the lane talks ...
    clock = T0 + MIN;
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
    // ... and become the next episode once it is quiet.
    clock = T0 + 40 * MIN;
    expect(await writer.sweep()).toEqual({ lanes: 1, written: 1, summarized: 0 });
    const episodes = oldestFirst(repos);
    expect(episodes.map((e) => e.turnCount)).toEqual([EPISODE_MAX_TURNS, 2]);
    expect(asksOf(repos, episodes[1]!)).toEqual([`step ${n - 2}`, `step ${n - 1}`]);
  });

  test("episodeMode off writes nothing and outline never calls the model; the default is summary", async () => {
    expect(DEFAULT_RUNTIME_SETTINGS.episodeMode).toBe("summary");
    const repos = freshRepos();
    writeTurns(repos, laneOf(ALICE), T0 - 2 * HOUR, 5 * MIN, [{ ask: "first", tools: [{ name: "web_fetch" }] }, { ask: "second" }, { ask: "third" }]);
    let mode: EpisodeMode = "off";
    const llm = summaryModel();
    const { writer } = writerFor(repos, { now: () => T0, mode: () => mode, llm });
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(0);
    mode = "outline";
    expect(await writer.sweep()).toEqual({ lanes: 1, written: 1, summarized: 0 });
    expect(llm.calls).toHaveLength(0);
    expect(oldestFirst(repos)[0]).toMatchObject({ title: "first", actions: "web_fetch", turnCount: 3 });
  });

  test("summary mode asks the fast model only for stretches that did work, each with its own lane only", async () => {
    const repos = freshRepos();
    const at = T0 - 2 * HOUR;
    writeTurn(repos, laneOf(ALICE), at, { ask: "ALICE-SMALLTALK good morning", reply: "Morning!" });
    writeTurn(repos, laneOf(BOB), at + MIN, { ask: "BOB-WORK fetch the release notes", tools: [{ name: "web_fetch" }] });
    writeTurns(repos, laneOf(CAROL), at + 2 * MIN, 2 * MIN, [{ ask: "CAROL-CHAT one" }, { ask: "CAROL-CHAT two" }, { ask: "CAROL-CHAT three" }]);
    const llm = summaryModel();
    const { writer } = writerFor(repos, { now: () => T0, mode: "summary", llm });
    expect(await writer.sweep()).toEqual({ lanes: 3, written: 3, summarized: 2 });
    expect(llm.calls).toHaveLength(2);
    for (const call of llm.calls) {
      expect(call.slot).toBe("fast");
      expect(call.purpose).toBe("learning");
      expect(call.jsonMode).toBe(true);
      expect(messageTextOf(call.messages[0]!.content)).toBe(EPISODE_PROMPT);
    }
    const inputs = llm.calls.map((call) => messageTextOf(call.messages[1]!.content));
    expect(inputs.join("\n")).not.toContain("ALICE-SMALLTALK");
    // One lane per call: Bob's work never reaches the summary of Carol's lane, nor the other way round.
    expect(inputs.filter((text) => text.includes("BOB-WORK"))).toHaveLength(1);
    expect(inputs.filter((text) => text.includes("CAROL-CHAT"))).toHaveLength(1);
    expect(inputs.filter((text) => text.includes("BOB-WORK") && text.includes("CAROL-CHAT"))).toHaveLength(0);
    const titleOf = (callerId: string) => repos.episodes.search({ scopeKey: GROUP_SCOPE, callerId, limit: 5 }).map((e) => e.title);
    expect(titleOf(ALICE)).toEqual(["ALICE-SMALLTALK good morning"]);
    expect(titleOf(BOB)).toEqual(["Model title"]);
    expect(titleOf(CAROL)).toEqual(["Model title"]);
  });

  test("a model summary keeps the exact tool list in front, is scrubbed, and never upgrades a failed outline", async () => {
    const repos = freshRepos();
    writeTurn(repos, laneOf(ALICE), T0 - HOUR, {
      ask: "Compare the two laptop shops",
      tools: [{ name: "web_fetch" }, { name: "web_fetch" }, { name: "memory_save", error: true }],
      reply: null,
    });
    const llm = summaryModel({
      title: "Laptop shop comparison",
      actions: "fetched both shop pages",
      result: "Shop A is cheaper; token SECRET-TOKEN-42 noted",
      outcome: "done",
    });
    const { writer } = writerFor(repos, { now: () => T0, mode: "summary", llm, scrub: (text) => text.replaceAll("SECRET-TOKEN-42", "[hidden]") });
    expect(await writer.sweep()).toEqual({ lanes: 1, written: 1, summarized: 1 });
    const [episode] = oldestFirst(repos);
    expect(episode!.title).toBe("Laptop shop comparison");
    expect(episode!.actions).toBe("web_fetch ×2, memory_save (1 failed) — fetched both shop pages");
    expect(episode!.tools).toEqual([{ name: "web_fetch", calls: 2, errors: 0 }, { name: "memory_save", calls: 1, errors: 1 }]);
    expect(episode!.result).toBe("Shop A is cheaper; token [hidden] noted");
    expect(episode!.outcome).toBe("failed");
  });

  test("falls back to the outline when the model throws, answers garbage, or the fast slot is unavailable", async () => {
    const cases = [
      { llm: new FakeLlm(() => { throw new Error("provider down"); }), available: true, calls: 1 },
      { llm: new FakeLlm(() => ({ text: "Sure! Here is the record you asked for." })), available: true, calls: 2 },
      { llm: new FakeLlm(() => ({ text: '{"title":""}' })), available: true, calls: 2 },
      { llm: summaryModel(), available: false, calls: 0 },
    ];
    for (const c of cases) {
      const repos = freshRepos();
      writeTurn(repos, laneOf(ALICE), T0 - HOUR, { ask: "Fetch the changelog of v2", tools: [{ name: "web_fetch" }], reply: "v2 adds X." });
      const { writer } = writerFor(repos, { now: () => T0, mode: "summary", llm: c.llm, available: () => c.available });
      expect(await writer.sweep()).toEqual({ lanes: 1, written: 1, summarized: 0 });
      expect(c.llm.calls).toHaveLength(c.calls);
      expect(oldestFirst(repos)[0]).toMatchObject({ title: "Fetch the changelog of v2", actions: "web_fetch", result: "v2 adds X.", outcome: "done" });
    }
  });

  test("the summary budget of one sweep leaves the rest of the lane for the next sweep, in order", async () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    const n = EPISODE_SWEEP_SUMMARIES + 2;
    writeTurns(repos, lane, T0 - (n + 2) * HOUR, HOUR, Array.from({ length: n }, (_, i) => ({ ask: `job ${i}`, tools: [{ name: "web_fetch" }] })));
    const llm = summaryModel();
    const { writer } = writerFor(repos, { now: () => T0, mode: "summary", llm });
    expect(await writer.sweep()).toEqual({ lanes: 1, written: EPISODE_SWEEP_SUMMARIES, summarized: EPISODE_SWEEP_SUMMARIES });
    expect(llm.calls).toHaveLength(EPISODE_SWEEP_SUMMARIES);
    expect(oldestFirst(repos).map((e) => asksOf(repos, e))).toEqual(Array.from({ length: EPISODE_SWEEP_SUMMARIES }, (_, i) => [`job ${i}`]));
    expect(await writer.sweep()).toEqual({ lanes: 1, written: 2, summarized: 2 });
    expect(oldestFirst(repos).map((e) => asksOf(repos, e))).toEqual(Array.from({ length: n }, (_, i) => [`job ${i}`]));
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
  });

  test("beyond the per-conversation cap the writer prunes the oldest unused episodes first", async () => {
    const repos = freshRepos();
    const ids: number[] = [];
    repos.db.transaction(() => {
      for (let i = 0; i < EPISODES_PER_SCOPE; i++) ids.push(repos.episodes.insert(newEpisode(BOB, { endedAt: T0 - 30 * DAY + i * MIN, title: `old ${i}` })));
    })();
    repos.episodes.markUsed([ids[0]!], T0 - DAY);
    const elsewhere = repos.episodes.insert(newEpisode(BOB, { scopeKey: OTHER_SCOPE, endedAt: T0 - 60 * DAY }));
    writeTurn(repos, laneOf(ALICE), T0 - HOUR, { ask: "fresh work" });
    const { writer } = writerFor(repos, { now: () => T0 });
    expect(await writer.sweep()).toEqual({ lanes: 1, written: 1, summarized: 0 });
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(EPISODES_PER_SCOPE);
    expect(repos.episodes.get(GROUP_SCOPE, ids[0]!)).not.toBeNull(); // the oldest, but looked up: kept
    expect(repos.episodes.get(GROUP_SCOPE, ids[1]!)).toBeNull(); // the oldest never used: pruned
    expect(repos.episodes.get(GROUP_SCOPE, ids[2]!)).not.toBeNull();
    expect(repos.episodes.search({ scopeKey: GROUP_SCOPE, callerId: ALICE, limit: 5 }).map((e) => e.title)).toEqual(["fresh work"]);
    expect(repos.episodes.get(OTHER_SCOPE, elsewhere)).not.toBeNull();
  });

  test("prune keeps the cap: never-used oldest first, then the least recently used", () => {
    const repos = freshRepos();
    const ids = [0, 1, 2, 3, 4].map((i) => repos.episodes.insert(newEpisode(ALICE, { endedAt: T0 - (10 - i) * DAY })));
    repos.episodes.markUsed([ids[0]!], T0 - 2 * HOUR);
    repos.episodes.markUsed([ids[3]!], T0 - 5 * HOUR);
    repos.episodes.insert(newEpisode(ALICE, { scopeKey: OTHER_SCOPE, endedAt: T0 - 20 * DAY }));
    const remaining = () => repos.episodes.list(GROUP_SCOPE).map((e) => e.id).sort((a, b) => a - b);
    expect(repos.episodes.prune(GROUP_SCOPE, 5)).toBe(0);
    expect(repos.episodes.prune(GROUP_SCOPE, 3)).toBe(2);
    expect(remaining()).toEqual([ids[0]!, ids[3]!, ids[4]!]);
    expect(repos.episodes.prune(GROUP_SCOPE, 1)).toBe(2);
    expect(remaining()).toEqual([ids[0]!]);
    expect(repos.episodes.count(OTHER_SCOPE)).toBe(1);
  });

  // Source: `EPISODE_LOOKBACK_MS` says "Only transcript newer than this is turned into episodes".
  test("only transcript newer than the lookback becomes episodes", async () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurn(repos, lane, T0 - 10 * DAY, { ask: "work from ten days ago" });
    writeTurn(repos, lane, T0 - 2 * HOUR, { ask: "work from today" });
    const { writer } = writerFor(repos, { now: () => T0 });
    await writer.sweep();
    const episodes = oldestFirst(repos);
    expect(episodes.every((e) => e.startedAt >= T0 - EPISODE_LOOKBACK_MS)).toBe(true);
    expect(episodes.map((e) => e.title)).toEqual(["work from today"]);
  });

  test("the 12-turn cut never splits a turn that is still running", async () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurns(repos, lane, T0 - 20 * MIN, MIN, Array.from({ length: EPISODE_MAX_TURNS - 1 }, (_, i) => ({ ask: `step ${i}` })));
    // The 12th turn is running: its request and a tool call are stored, its result and reply are not yet.
    const running = "turn-running";
    const base = { scopeKey: lane.scopeKey, laneKey: lane.laneKey, turnId: running, callerId: ALICE };
    repos.sessionEvents.append({ ...base, seq: 0, kind: "user", content: "step 11: fetch the report", meta: { auth: MEMBER }, createdAt: T0 - 30_000 });
    repos.sessionEvents.append({ ...base, seq: 1, kind: "tool_call", toolName: "web_fetch", content: "{}", meta: { callId: "c" }, createdAt: T0 - 29_000 });
    let clock = T0;
    const { writer } = writerFor(repos, { now: () => clock });
    await writer.sweep();
    // The turn finishes, and Alice says one more thing a minute later.
    repos.sessionEvents.append({
      ...base, seq: 2, kind: "tool_result", toolName: "web_fetch", content: "report ok", meta: { callId: "c", isError: false, chars: 9 }, createdAt: T0 + 10_000,
    });
    repos.sessionEvents.append({ ...base, seq: 3, kind: "assistant", content: "Here is the report.", createdAt: T0 + 20_000 });
    writeTurn(repos, lane, T0 + MIN, { ask: "step 12: thanks" });
    clock = T0 + 40 * MIN;
    await writer.sweep();
    const episodes = oldestFirst(repos);
    const covering = episodes.map((e) => repos.sessionEvents.laneRange(e.laneKey, e.firstEventId - 1, e.lastEventId).map((t) => t.turnId));
    // Each turn belongs to exactly one episode ...
    expect(covering.flat().filter((id) => id === running)).toHaveLength(1);
    // ... every episode stays readable by the member whose lane wrote it ...
    for (const e of episodes) expect(e.authority).toEqual(MEMBER);
    // ... and a turn that was answered is not recorded as unanswered.
    expect(episodes.map((e) => e.outcome)).not.toContain("failed");
  });

  test("stretches with nothing to record do not keep their lanes open and starve other lanes", async () => {
    const repos = freshRepos();
    // A photo without a caption is stored with empty text: such a stretch has no outline.
    for (let i = 0; i < EPISODE_SWEEP_LANES; i++) writeTurn(repos, laneOf(`50${i}`, dmScope(`50${i}`)), T0 - 3 * HOUR + i * MIN, { ask: "" });
    writeTurn(repos, laneOf(ALICE), T0 - HOUR, { ask: "Summarize the release notes", tools: [{ name: "web_fetch" }] });
    const { writer } = writerFor(repos, { now: () => T0 });
    for (let i = 0; i < 3; i++) await writer.sweep();
    expect(repos.episodes.search({ scopeKey: GROUP_SCOPE, callerId: ALICE, limit: 5 }).map((e) => e.title)).toEqual(["Summarize the release notes"]);
  });

  test("a forced sweep writes every lane that is at rest now and leaves a lane with a running turn open", async () => {
    const repos = freshRepos();
    const resting = laneOf(ALICE);
    const working = laneOf(BOB);
    writeTurns(repos, resting, T0 - 4 * MIN, MIN, [{ ask: "resting work 1" }, { ask: "resting work 2" }]);
    writeTurns(repos, working, T0 - 4 * MIN, MIN, [{ ask: "running work 1" }, { ask: "running work 2" }]);
    const busy = new Set([working.laneKey]);
    let clock = T0;
    const { writer } = writerFor(repos, { now: () => clock, busy: (laneKey) => busy.has(laneKey) });

    // The regular pass waits for the half hour of quiet.
    expect((await writer.sweep()).written).toBe(0);
    const report = await writer.sweep({ force: true });
    expect(report).toMatchObject({ lanes: 2, written: 1 });
    expect(oldestFirst(repos).map((e) => [e.callerId, e.title, e.turnCount])).toEqual([[ALICE, "resting work 1", 2]]);
    expect(repos.episodes.coveredThrough(working.laneKey)).toBe(0);

    // Once its turn is over the lane is written whole, the turn that was running included.
    busy.clear();
    clock = T0 + MIN;
    expect((await writer.sweep({ force: true })).written).toBe(1);
    expect(oldestFirst(repos).map((e) => [e.callerId, e.turnCount])).toEqual([[ALICE, 2], [BOB, 2]]);
    // Nothing is left to write.
    expect((await writer.sweep({ force: true })).written).toBe(0);
  });

  test("without a turn scheduler to ask, a forced sweep leaves a lane alone for a minute after its last event", async () => {
    const repos = freshRepos();
    const fresh = laneOf(ALICE);
    const settled = laneOf(BOB);
    writeTurns(repos, fresh, T0 - 20_000, 1_000, [{ ask: "just now" }]);
    writeTurns(repos, settled, T0 - 5 * MIN, MIN, [{ ask: "a few minutes ago" }]);
    let clock = T0;
    const { writer } = writerFor(repos, { now: () => clock });
    expect((await writer.sweep({ force: true })).written).toBe(1);
    expect(oldestFirst(repos).map((e) => e.title)).toEqual(["a few minutes ago"]);
    clock = T0 + 2 * MIN;
    expect((await writer.sweep({ force: true })).written).toBe(1);
    expect(oldestFirst(repos).map((e) => e.title).sort()).toEqual(["a few minutes ago", "just now"]);
  });

  test("a forced sweep runs after the pass under way and neither writes a stretch twice", async () => {
    const repos = freshRepos();
    const old = laneOf(ALICE);
    const recent = laneOf(BOB);
    writeTurns(repos, old, T0 - 2 * HOUR, MIN, [{ ask: "old work", tools: [{ name: "web_fetch_clean" }] }]);
    writeTurns(repos, recent, T0 - 5 * MIN, MIN, [{ ask: "recent work" }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const llm = new FakeLlm(async () => {
      await gate;
      return { text: JSON.stringify(SUMMARY) };
    });
    const { writer } = writerFor(repos, { now: () => T0, mode: "summary", llm, busy: () => false });
    const regular = writer.sweep();
    const forced = writer.sweep({ force: true });
    release();
    const [first, second] = await Promise.all([regular, forced]);
    expect(first.written).toBe(1);
    expect(second.written).toBe(1);
    expect(oldestFirst(repos).map((e) => e.callerId).sort()).toEqual([ALICE, BOB].sort());
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(2);
  });

  test("an episode a person deleted is not written again from the same transcript", async () => {
    const repos = freshRepos();
    const lane = laneOf(ALICE);
    writeTurns(repos, lane, T0 - 2 * HOUR, 5 * MIN, [{ ask: "Draft the incident report", tools: [{ name: "kb_search" }], reply: "Done." }]);
    const { writer } = writerFor(repos, { now: () => T0 });
    expect((await writer.sweep()).written).toBe(1);
    const [episode] = oldestFirst(repos);
    expect(repos.episodes.delete(GROUP_SCOPE, episode!.id)).toBe(true);
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
    expect(oldestFirst(repos)).toEqual([]);
    // What is said afterwards is recorded as usual.
    writeTurn(repos, lane, T0 + HOUR, { ask: "And the follow-up?", reply: "Sent." });
    const later = writerFor(repos, { now: () => T0 + 2 * HOUR }).writer;
    expect((await later.sweep()).written).toBe(1);
    expect(oldestFirst(repos).map((e) => e.title)).toEqual(["And the follow-up?"]);
  });
});

// ---------------------------------------------------------------------------
// Repository search

describe("EpisodesRepo.search", () => {
  test("is bound to the conversation and to the caller", () => {
    const repos = freshRepos();
    const title = "Deploy the staging server";
    const mine = repos.episodes.insert(newEpisode(ALICE, { title }));
    const bobs = repos.episodes.insert(newEpisode(BOB, { title }));
    repos.episodes.insert(newEpisode(ALICE, { scopeKey: OTHER_SCOPE, title }));
    repos.episodes.insert(newEpisode(ALICE, { scopeKey: SECOND_INSTANCE_SCOPE, title }));
    repos.episodes.insert(newEpisode(null, { title }));
    const find = (callerId: string, text?: string) => repos.episodes.search({ scopeKey: GROUP_SCOPE, callerId, text, limit: 10 }).map((e) => e.id);
    expect(find(ALICE, "staging")).toEqual([mine]); // trigram index
    expect(find(ALICE, "st")).toEqual([mine]); // short-word pass
    expect(find(ALICE)).toEqual([mine]); // newest
    expect(find(BOB, "staging")).toEqual([bobs]);
    expect(find(CAROL, "staging")).toEqual([]);
    expect(find(CAROL)).toEqual([]);
  });

  test("matches trigram terms, short words, CJK words and tool names in the actions", () => {
    const repos = freshRepos();
    const add = (title: string, actions = "") => repos.episodes.insert(newEpisode(ALICE, { title, request: "-", actions, result: "-" }));
    const deploy = add("Deploy the Staging server", "ssh_exec ×2");
    const hotpot = add("周末去海底捞吃火锅");
    const ci = add("Fix the CI pipeline");
    add("Weather report");
    const find = (text: string, limit = 10) => repos.episodes.search({ scopeKey: GROUP_SCOPE, callerId: ALICE, text, limit }).map((e) => e.id);
    expect(find("staging")).toEqual([deploy]);
    expect(find("ssh_exec")).toEqual([deploy]);
    expect(find("海底捞")).toEqual([hotpot]);
    expect(find("火锅")).toEqual([hotpot]);
    expect(find("上次吃火锅的地方")).toEqual([hotpot]);
    expect(find("CI")).toEqual([ci]);
    expect(find("staging 火锅")).toEqual([deploy, hotpot]);
    expect(find("staging 火锅", 1)).toEqual([deploy]);
    expect(find("kubernetes")).toEqual([]);
  });

  test("`from` bounds by end time; empty text lists the newest first", () => {
    const repos = freshRepos();
    const old = repos.episodes.insert(newEpisode(ALICE, { title: "Old staging fix", endedAt: T0 - 10 * DAY }));
    const mid = repos.episodes.insert(newEpisode(ALICE, { title: "Mid", endedAt: T0 - 2 * DAY }));
    const fresh = repos.episodes.insert(newEpisode(ALICE, { title: "Fresh", endedAt: T0 - HOUR }));
    const find = (q: { text?: string; from?: number; limit?: number } = {}) =>
      repos.episodes.search({ scopeKey: GROUP_SCOPE, callerId: ALICE, limit: 10, ...q }).map((e) => e.id);
    expect(find()).toEqual([fresh, mid, old]);
    expect(find({ text: "   " })).toEqual([fresh, mid, old]);
    expect(find({ limit: 2 })).toEqual([fresh, mid]);
    expect(find({ from: T0 - 3 * DAY })).toEqual([fresh, mid]);
    expect(find({ text: "staging" })).toEqual([old]);
    expect(find({ text: "staging", from: T0 - 3 * DAY })).toEqual([]);
  });

  test("purging a departed chat's history removes its episodes and keeps the index consistent", () => {
    const repos = freshRepos();
    repos.episodes.insert(newEpisode(ALICE, { title: "Group work one" }));
    repos.episodes.insert(newEpisode(BOB, { title: "Group work two" }));
    repos.episodes.insert(newEpisode(ALICE, { scopeKey: OTHER_SCOPE, title: "Group work elsewhere" }));
    expect(purgeDepartedChat(repos.db, GROUP_SCOPE, { memories: true })?.deleted.episodes).toBe(0);
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(2);
    expect(purgeDepartedChat(repos.db, GROUP_SCOPE, { history: true })?.deleted.episodes).toBe(2);
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(0);
    expect(repos.episodes.count(OTHER_SCOPE)).toBe(1);
    expect(repos.episodes.search({ scopeKey: OTHER_SCOPE, callerId: ALICE, text: "group work", limit: 5 })).toHaveLength(1);
    repos.db.run("INSERT INTO episodes_fts(episodes_fts, rank) VALUES ('integrity-check', 1)");
  });
});

// ---------------------------------------------------------------------------
// session_search / session_forget

interface EpisodeView {
  episodeId: number;
  when: string;
  title: string;
  request: string;
  did?: string;
  result?: string;
  outcome: string;
  turns: number;
}

interface ToolAnswer {
  count?: number;
  episodes?: EpisodeView[];
  episodeId?: number;
  title?: string;
  steps?: string[];
  hint?: string;
  note?: string;
  ok?: boolean;
  deleted?: number;
}

const missing = (id: number) => `No record #${id} of this person exists in this conversation.`;

function toolWorld() {
  const repos = freshRepos();
  const { port } = makePort(repos);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { tools: executor });
  const ctxFor = (callerId: string | null, opts: { scopeKey?: string; caps?: readonly Capability[]; isOwner?: boolean } = {}): ToolContext =>
    toolCtx(services, { callerId, scopeKey: opts.scopeKey ?? GROUP_SCOPE, caps: opts.caps, isOwner: opts.isOwner });
  const run = async (ctx: ToolContext, name: "session_search" | "session_forget", args: Record<string, unknown> = {}) => {
    const out = await executor.execute({ id: "c1", name, argumentsJson: JSON.stringify(args) }, ctx);
    return { isError: out.isError, text: out.content, json: (out.isError ? {} : JSON.parse(out.content)) as ToolAnswer };
  };
  const search = async (ctx: ToolContext, args: Record<string, unknown> = {}): Promise<ToolAnswer> => {
    const out = await run(ctx, "session_search", args);
    expect(out.isError).toBe(false);
    return out.json;
  };
  const ids = async (ctx: ToolContext, args: Record<string, unknown> = {}) => ((await search(ctx, args)).episodes ?? []).map((e) => e.episodeId);
  const add = (callerId: string | null, over: Partial<NewEpisode> = {}) => repos.episodes.insert(newEpisode(callerId, over));
  return { repos, services, ctxFor, run, search, ids, add };
}

describe("session_search and session_forget", () => {
  test("a member never sees another member's episode, in results or by id; the refusal reads like a missing id", async () => {
    const w = toolWorld();
    const alices = w.add(ALICE, { title: "Laptop research", request: "find a light laptop", actions: "web_fetch ×2" });
    const bobs = w.add(BOB, { title: "Passport renewal BOB-PRIVATE", request: "renew my passport", actions: "web_fetch" });
    const alice = w.ctxFor(ALICE);
    const listed = await w.search(alice);
    expect(listed.episodes!.map((e) => e.episodeId)).toEqual([alices]);
    expect(JSON.stringify(listed)).not.toContain("BOB-PRIVATE");
    expect(await w.ids(alice, { query: "passport" })).toEqual([]);
    expect(await w.ids(alice, { query: "web_fetch" })).toEqual([alices]);

    const theirs = await w.run(alice, "session_search", { episodeId: bobs });
    const none = await w.run(alice, "session_search", { episodeId: 99_999 });
    expect(theirs.isError).toBe(true);
    expect(none.isError).toBe(true);
    expect(theirs.text).toBe(missing(bobs));
    expect(none.text).toBe(missing(99_999));
    expect(theirs.text.replace(/#\d+/, "#N")).toBe(none.text.replace(/#\d+/, "#N"));
    // Her own record, asked for from another conversation, is refused the same way.
    expect((await w.run(w.ctxFor(ALICE, { scopeKey: OTHER_SCOPE }), "session_search", { episodeId: alices })).text).toBe(missing(alices));

    // Looking something up counts as a use, only for what was returned.
    expect(w.repos.episodes.get(GROUP_SCOPE, alices)!.useCount).toBeGreaterThan(0);
    expect(w.repos.episodes.get(GROUP_SCOPE, bobs)!.useCount).toBe(0);
    expect(await w.ids(w.ctxFor(BOB))).toEqual([bobs]);
  });

  test("an episode recorded under an authority the caller no longer holds is not returned", async () => {
    const w = toolWorld();
    const asOwner = w.add(OWNER_ID, { title: "Owner audit of the group", authority: OWNER });
    const asMod = w.add(ALICE, { title: "Moderation sweep", authority: { owner: false, caps: ["chat", "mod"] } });
    const asMember = w.add(ALICE, { title: "Plain question", authority: MEMBER });

    expect(await w.ids(w.ctxFor(OWNER_ID))).toEqual([asOwner]);
    // The same user id, no longer an owner.
    const former = w.ctxFor(OWNER_ID, { isOwner: false, caps: ["chat"] });
    expect((await w.search(former)).count).toBe(0);
    expect(await w.ids(former, { query: "audit" })).toEqual([]);
    expect((await w.run(former, "session_search", { episodeId: asOwner })).text).toBe(missing(asOwner));
    // Even with every grantable capability: the record needs the owner.
    expect((await w.search(w.ctxFor(OWNER_ID, { isOwner: false, caps: ["chat", "mod", "acl", "task", "code"] }))).count).toBe(0);

    // A member who lost `mod`.
    const plain = w.ctxFor(ALICE, { caps: ["chat"] });
    expect(await w.ids(plain)).toEqual([asMember]);
    expect((await w.run(plain, "session_search", { episodeId: asMod })).text).toBe(missing(asMod));
    // Holding it (and more) again.
    expect(await w.ids(w.ctxFor(ALICE, { caps: ["chat", "mod", "task"] }))).toEqual([asMember, asMod]);
  });

  test("the same user id on another channel instance does not carry the owner's records", async () => {
    const w = toolWorld();
    const there = w.add(OWNER_ID, { scopeKey: SECOND_INSTANCE_SCOPE, title: "Work on the second instance", authority: OWNER });
    const here = w.add(OWNER_ID, { title: "Work on main", authority: OWNER });
    // OWNER_ID owns only the main instance: on the second one they are a plain member.
    const elsewhere = w.ctxFor(OWNER_ID, { scopeKey: SECOND_INSTANCE_SCOPE });
    expect(elsewhere.caller.isOwner).toBe(false);
    expect((await w.search(elsewhere)).count).toBe(0);
    expect((await w.run(elsewhere, "session_search", { episodeId: there })).text).toBe(missing(there));
    expect((await w.run(elsewhere, "session_search", { episodeId: here })).text).toBe(missing(here));
    // On the main instance the second instance's record belongs to another conversation.
    expect(await w.ids(w.ctxFor(OWNER_ID))).toEqual([here]);
    expect((await w.run(w.ctxFor(OWNER_ID), "session_search", { episodeId: there })).text).toBe(missing(there));
  });

  test("an episode with unknown authority is the owner's only", async () => {
    const w = toolWorld();
    const goalWork = w.add(ALICE, { laneKey: "goal:g1", title: "Goal wakeup", authority: {} });
    const damaged = w.add(ALICE, { title: "Damaged record", authority: { owner: "no", caps: "chat" } });
    const ownerGoal = w.add(OWNER_ID, { laneKey: "goal:g2", title: "Owner goal wakeup", authority: {} });
    for (const caps of [["chat"], ["chat", "mod", "acl", "task", "code"]] as Capability[][]) {
      const alice = w.ctxFor(ALICE, { caps });
      expect((await w.search(alice)).count).toBe(0);
      expect((await w.run(alice, "session_search", { episodeId: goalWork })).text).toBe(missing(goalWork));
      expect((await w.run(alice, "session_search", { episodeId: damaged })).text).toBe(missing(damaged));
    }
    expect(await w.ids(w.ctxFor(OWNER_ID))).toEqual([ownerGoal]);
  });

  test("an anonymous caller gets nothing and cannot forget anything", async () => {
    const w = toolWorld();
    const anon = w.add(null, { title: "Anonymous admin work" });
    w.add(ALICE, { title: "Alice work" });
    const ctx = w.ctxFor(null);
    const listed = await w.search(ctx);
    expect(listed.count).toBe(0);
    expect(listed.episodes).toEqual([]);
    expect(JSON.stringify(listed)).not.toContain("Anonymous admin work");
    expect(JSON.stringify(listed)).not.toContain("Alice work");
    const byId = await w.search(ctx, { episodeId: anon });
    expect(byId.count).toBe(0);
    expect(byId.title).toBeUndefined();
    expect((await w.run(ctx, "session_forget")).isError).toBe(true);
    expect((await w.run(ctx, "session_forget", { episodeId: anon })).isError).toBe(true);
    expect((await w.run(ctx, "session_forget", { everyone: true })).isError).toBe(true);
    expect(w.repos.episodes.count(GROUP_SCOPE)).toBe(2);
  });

  test("episodeId shows the steps of the caller's own lane, and says so when the transcript is gone", async () => {
    const w = toolWorld();
    const { repos } = w;
    const transcript = (callerId: string) =>
      new TurnTranscript({ repo: repos.sessionEvents, scrub: (text) => text }, { ...laneOf(callerId), authority: MEMBER });
    const first = transcript(ALICE);
    first.user("Find the cheapest X1 Carbon offer", "m1");
    first.tool({ id: "c1", name: "web_fetch", argumentsJson: JSON.stringify({ url: "https://shop.example/x1" }) }, { content: "X1 Carbon: 1299 EUR at shop.example", isError: false });
    // Bob works in the same group at the same time, in his own lane: event ids interleave.
    const bob = transcript(BOB);
    bob.user("Where is my parcel?", "m2");
    bob.tool({ id: "c2", name: "web_fetch", argumentsJson: "{}" }, { content: "BOB-PARCEL-7781 is in Leipzig", isError: false });
    bob.assistant("It is in Leipzig.", "m3");
    first.assistant("The cheapest offer is 1299 EUR at shop.example.", "m4");
    const second = transcript(ALICE);
    second.user("And the T14?", "m5");
    second.tool({ id: "c3", name: "web_fetch", argumentsJson: JSON.stringify({ url: "https://shop.example/t14" }) }, { content: "T14: 999 EUR", isError: false });
    second.assistant("The T14 is 999 EUR.", "m6");
    const { writer } = writerFor(repos, { now: () => Date.now() + 31 * MIN });
    expect(await writer.sweep()).toMatchObject({ written: 2 });

    const alice = w.ctxFor(ALICE);
    const found = await w.search(alice, { query: "X1 Carbon" });
    expect(found.count).toBe(1);
    const view = found.episodes![0]!;
    expect(view).toMatchObject({ title: "Find the cheapest X1 Carbon offer", did: "web_fetch ×2", result: "The T14 is 999 EUR.", outcome: "done", turns: 2 });
    expect(await w.ids(alice, { query: "parcel" })).toEqual([]);

    const detail = await w.search(alice, { episodeId: view.episodeId });
    expect(detail.title).toBe("Find the cheapest X1 Carbon offer");
    expect(detail.steps).toHaveLength(2);
    const steps = detail.steps!.join("\n");
    expect(steps).toContain("asked: Find the cheapest X1 Carbon offer");
    expect(steps).toContain("web_fetch");
    expect(steps).toContain("X1 Carbon: 1299 EUR at shop.example");
    expect(steps).toContain("replied: The cheapest offer is 1299 EUR at shop.example.");
    expect(steps).toContain("T14: 999 EUR");
    expect(JSON.stringify(detail)).not.toContain("BOB-PARCEL");
    expect(JSON.stringify(detail)).not.toContain("parcel");
    expect(detail.hint).toBeUndefined();
    expect(detail.note).toContain(UNTRUSTED_DATA_RULE);

    repos.sessionEvents.purgeOlderThan(Date.now() + DAY);
    const gone = await w.search(alice, { episodeId: view.episodeId });
    expect(gone.title).toBe("Find the cheapest X1 Carbon offer");
    expect(gone.steps).toBeUndefined();
    expect(gone.hint).toContain("no longer kept");
  });

  test("model-supplied scope, caller or user arguments cannot redirect either tool", async () => {
    const w = toolWorld();
    const aliceHere = w.add(ALICE, { title: "Alice here" });
    const bobHere = w.add(BOB, { title: "Bob here" });
    const aliceThere = w.add(ALICE, { scopeKey: OTHER_SCOPE, title: "Alice there" });
    const bobThere = w.add(BOB, { scopeKey: OTHER_SCOPE, title: "Bob there" });
    const smuggled = { scopeKey: OTHER_SCOPE, scope_key: OTHER_SCOPE, chatId: "-100456", chat_id: "-100456", callerId: BOB, caller_id: BOB, userId: BOB, user_id: BOB };
    const alice = w.ctxFor(ALICE);
    expect(await w.ids(alice, smuggled)).toEqual([aliceHere]);
    expect(await w.ids(alice, { ...smuggled, query: "here" })).toEqual([aliceHere]);
    for (const id of [bobHere, aliceThere, bobThere]) {
      expect((await w.run(alice, "session_search", { ...smuggled, episodeId: id })).text).toBe(missing(id));
      expect((await w.run(alice, "session_forget", { ...smuggled, episodeId: id })).text).toBe(missing(id));
    }
    const forgot = await w.run(alice, "session_forget", smuggled);
    expect(forgot.isError).toBe(false);
    expect(forgot.json).toEqual({ ok: true, deleted: 1 });
    expect(w.repos.episodes.get(GROUP_SCOPE, aliceHere)).toBeNull();
    expect(w.repos.episodes.get(GROUP_SCOPE, bobHere)).not.toBeNull();
    expect(w.repos.episodes.get(OTHER_SCOPE, aliceThere)).not.toBeNull();
    expect(w.repos.episodes.get(OTHER_SCOPE, bobThere)).not.toBeNull();
  });

  test("session_forget deletes only the caller's own records; everyone is owner-only", async () => {
    const w = toolWorld();
    const { repos } = w;
    const a1 = w.add(ALICE, { title: "Alice one" });
    const a2 = w.add(ALICE, { title: "Alice two, under a capability she lost", authority: { owner: false, caps: ["chat", "mod"] } });
    const a3 = w.add(ALICE, { title: "Alice three" });
    const b1 = w.add(BOB, { title: "Bob one" });
    const o1 = w.add(OWNER_ID, { title: "Owner one", authority: OWNER });
    const elsewhere = w.add(ALICE, { scopeKey: OTHER_SCOPE, title: "Alice elsewhere" });
    const alice = w.ctxFor(ALICE);

    const theirs = await w.run(alice, "session_forget", { episodeId: b1 });
    expect(theirs.isError).toBe(true);
    expect(theirs.text).toBe(missing(b1));
    expect((await w.run(alice, "session_forget", { episodeId: 99_999 })).text).toBe(missing(99_999));
    expect(repos.episodes.get(GROUP_SCOPE, b1)).not.toBeNull();

    expect((await w.run(alice, "session_forget", { episodeId: a1 })).json).toEqual({ ok: true, deleted: 1 });
    // Her own record needs no authority to be removed.
    expect((await w.run(alice, "session_forget", { episodeId: a2 })).json).toEqual({ ok: true, deleted: 1 });

    const everyone = await w.run(alice, "session_forget", { everyone: true });
    expect(everyone.isError).toBe(true);
    expect(everyone.text).toContain("Only the owner");
    // A former owner (same id, no longer owner) cannot either.
    expect((await w.run(w.ctxFor(OWNER_ID, { isOwner: false, caps: ["chat"] }), "session_forget", { everyone: true })).isError).toBe(true);
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(3);

    expect((await w.run(alice, "session_forget")).json).toEqual({ ok: true, deleted: 1 });
    expect(repos.episodes.get(GROUP_SCOPE, a3)).toBeNull();
    expect(repos.episodes.count(GROUP_SCOPE, BOB)).toBe(1);
    expect(repos.episodes.get(GROUP_SCOPE, o1)).not.toBeNull();

    expect((await w.run(w.ctxFor(OWNER_ID), "session_forget", { everyone: true })).json).toEqual({ ok: true, deleted: 2 });
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(0);
    expect(repos.episodes.get(OTHER_SCOPE, elsewhere)).not.toBeNull();
    repos.db.run("INSERT INTO episodes_fts(episodes_fts, rank) VALUES ('integrity-check', 1)");
    expect(repos.episodes.search({ scopeKey: GROUP_SCOPE, callerId: ALICE, text: "Alice", limit: 10 })).toEqual([]);
  });

  test("sinceDays bounds the search by the real clock", async () => {
    const w = toolWorld();
    w.add(ALICE, { title: "Old staging fix", endedAt: Date.now() - 10 * DAY });
    const fresh = w.add(ALICE, { title: "New staging fix", endedAt: Date.now() - HOUR });
    expect(await w.ids(w.ctxFor(ALICE), { query: "staging", sinceDays: 3 })).toEqual([fresh]);
    expect(await w.ids(w.ctxFor(ALICE), { query: "staging" })).toHaveLength(2);
  });
});
