import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { turnQueueKey } from "../src/agent/conversation";
import type { Repos } from "../src/db/repo";
import type { NewEpisode } from "../src/db/repo/episodes";
import type { NewTurnOutcome } from "../src/db/repo/outcomes";
import type { SessionEventKind, SessionTurn } from "../src/db/repo/session-events";
import { AUTONOMOUS_PENDING_CAP } from "../src/learning/autonomous";
import { AUTO_SKILLS_PER_DAY, scriptsWrittenAndRun, SKILL_DRAFT_PROMPT, SkillLifecycle } from "../src/learning/skills";
import { DEFAULT_PERSONA_LAYERS } from "../src/llm/persona";
import { AUTO_EXTRACT_PROMPT, AutoExtractService, type AutoExtractTurn, isStalePastEvent, WRITE_DECISION_PROMPT } from "../src/memory/auto-extract";
import { EpisodeWriter, outlineOf, scheduledRunWorthRecord } from "../src/memory/episodes";
import { personaRepeat } from "../src/memory/rule-merge";
import { SandboxRunner, type SandboxSettings } from "../src/sandbox/runner";
import { scopeFromKey } from "../src/scope";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/settings";
import { TaskTracker } from "../src/util/tasks";
import { dmScope, FakeLlm, freshRepos, GROUP_SCOPE, INSTANCE, OWNER_DM, OWNER_ID, silentLog } from "./helpers";
import { closeAll, DAY, learningWorld, MIN, outcome, sessionEvent, storeEpisode, T0 } from "./learning-helpers";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  closeAll();
});

const HOUR = 60 * MIN;
const ALICE = "7";
const MEMBER = { owner: false, caps: ["chat"] };

let turnSeq = 0;

interface Lane {
  scopeKey: string;
  laneKey: string;
  callerId: string | null;
}

function groupLane(callerId: string, scopeKey = GROUP_SCOPE): Lane {
  return { scopeKey, callerId, laneKey: turnQueueKey(scopeFromKey(scopeKey), callerId) };
}

function writeTurn(
  repos: Repos,
  lane: Lane,
  at: number,
  spec: {
    ask: string;
    reply?: string | null;
    tools?: Array<{ name: string; args?: Record<string, unknown>; result?: string; error?: boolean }>;
    auth?: { owner: boolean; caps: string[] } | null;
  },
): { turnId: string; firstId: number; lastId: number } {
  const turnId = `w13-turn-${++turnSeq}`;
  const auth = spec.auth === undefined ? MEMBER : spec.auth;
  let seq = 0;
  let t = at;
  let firstId = 0;
  let lastId = 0;
  const add = (kind: SessionEventKind, content: string, extra: { toolName?: string; meta?: Record<string, unknown> } = {}) => {
    const id = repos.sessionEvents.append({
      scopeKey: lane.scopeKey,
      laneKey: lane.laneKey,
      turnId,
      callerId: lane.callerId,
      seq: seq++,
      kind,
      content,
      createdAt: t,
      ...extra,
    });
    if (!firstId) firstId = id;
    lastId = id;
    t += 1_000;
  };
  add("user", spec.ask, auth ? { meta: { auth } } : {});
  for (const [i, tool] of (spec.tools ?? []).entries()) {
    const callId = `c-${turnSeq}-${i}`;
    add("tool_call", JSON.stringify(tool.args ?? {}), { toolName: tool.name, meta: { callId } });
    const result = tool.result ?? "ok";
    add("tool_result", result, { toolName: tool.name, meta: { callId, isError: tool.error === true, chars: result.length } });
  }
  if (spec.reply !== null) add("assistant", spec.reply ?? "Done.");
  return { turnId, firstId, lastId };
}

function writerFor(repos: Repos, now: number, mode: "outline" | "summary" = "outline", llm?: FakeLlm) {
  return new EpisodeWriter({
    repos,
    llm: llm ?? new FakeLlm(() => ({ text: JSON.stringify({ title: "Summary", request: "Req", actions: "Act", result: "Res", outcome: "done" }) })),
    summaryAvailable: () => true,
    mode: () => mode,
    scrub: (text) => text,
    log: silentLog,
    now: () => now,
  });
}

// ---------------------------------------------------------------------------
// 1. Episodes Failure Detection, Cron Dedup & Trivial Chitchat Filter

describe("W1-3.1 · episodes failure detection, cron dedup and trivial chitchat filter", () => {
  test("outlineOf marks [FAIL] replies as failed even when all tool calls succeeded", () => {
    for (const reply of [
      "[FAIL] upstream search returned 0 results",
      "[失败] API timeout after 30s",
      "[FAILED]: rate limited by provider",
      "  [FAILURE] authentication expired",
    ]) {
      const repos = freshRepos();
      const job: Lane = { scopeKey: OWNER_DM, callerId: OWNER_ID, laneKey: "job:daily-ai" };
      writeTurn(repos, job, T0 - HOUR, {
        ask: "Run daily AI digest",
        tools: [{ name: "web_search", result: "[]" }],
        reply,
        auth: null,
      });
      const outline = outlineOf(repos.sessionEvents.laneRange(job.laneKey, 0))!;
      expect(outline.outcome).toBe("failed");
    }

    // Inline-code `[FAIL]` prose (not a real failure marker) stays done.
    {
      const repos = freshRepos();
      const job: Lane = { scopeKey: OWNER_DM, callerId: OWNER_ID, laneKey: "job:daily-ai" };
      writeTurn(repos, job, T0 - HOUR, {
        ask: "Explain the failure marker",
        reply: "`[FAIL]` is the marker",
        auth: null,
      });
      expect(outlineOf(repos.sessionEvents.laneRange(job.laneKey, 0))!.outcome).toBe("done");
    }

    // Earlier [FAIL] followed by a clean last reply is not marked failed.
    const repos = freshRepos();
    const lane = groupLane(ALICE);
    writeTurn(repos, lane, T0 - HOUR, { ask: "Check feed", reply: "[FAIL] temporary hiccup" });
    writeTurn(repos, lane, T0 - 55 * MIN, { ask: "Try again", reply: "All 3 items fetched." });
    expect(outlineOf(repos.sessionEvents.laneRange(lane.laneKey, 0))!.outcome).toBe("done");
  });

  test("summary mode never upgrades a [FAIL]-marked episode outline to done", async () => {
    const repos = freshRepos();
    const lane = groupLane(ALICE);
    writeTurn(repos, lane, T0 - 2 * HOUR, {
      ask: "Fetch the daily changelog from the upstream server",
      tools: [{ name: "web_fetch", result: "empty" }],
      reply: "[FAIL] upstream returned an empty changelog body",
    });
    const llm = new FakeLlm(() => ({
      text: JSON.stringify({ title: "Changelog", request: "Fetch changelog", actions: "fetched", result: "Empty", outcome: "done" }),
    }));
    const writer = writerFor(repos, T0, "summary", llm);
    expect(await writer.sweep()).toEqual({ lanes: 1, written: 1, summarized: 1 });
    expect(repos.episodes.list(GROUP_SCOPE)[0]!.outcome).toBe("failed");
  });

  test("scheduledRunWorthRecord deduplicates repeated normalized outputs and failures while preserving transitions", () => {
    // Repeated done output differing only by ISO date, clock time, and counts.
    const prevDone = { outcome: "done" as const, result: "2026-12-18 09:00 daily AI digest: scanned 12 feeds, no new items" };
    expect(
      scheduledRunWorthRecord({ outcome: "done", result: "2026-12-19 09:05 daily AI digest: scanned 15 feeds, no new items" }, prevDone),
    ).toBe(false);

    // First failure after a done run ALWAYS records.
    const firstFail = { outcome: "failed" as const, result: "[FAIL] 2026-12-18 09:00 upstream 503 timeout after 30 s" };
    expect(scheduledRunWorthRecord(firstFail, prevDone)).toBe(true);

    // Repeated failure with the same normalized signature does NOT record again.
    expect(
      scheduledRunWorthRecord({ outcome: "failed", result: "[FAIL] 2026-12-19 09:00 upstream 503 timeout after 45 s" }, firstFail),
    ).toBe(false);

    // A different failure reason ALWAYS records.
    expect(
      scheduledRunWorthRecord({ outcome: "failed", result: "[FAIL] 2026-12-19 10:00 authentication token expired" }, firstFail),
    ).toBe(true);

    // Recovery from failure back to done ALWAYS records.
    expect(scheduledRunWorthRecord(prevDone, firstFail)).toBe(true);

    // Blank, numeric-only, or date-only results are NOT falsely conflated.
    expect(scheduledRunWorthRecord({ outcome: "failed", result: "" }, { outcome: "failed", result: "" })).toBe(true);
    expect(scheduledRunWorthRecord({ outcome: "done", result: "99" }, { outcome: "done", result: "42" })).toBe(true);
    expect(scheduledRunWorthRecord({ outcome: "done", result: "2026-12-19" }, { outcome: "done", result: "2026-12-18" })).toBe(true);

    // [SKIP] on done stays skipped.
    expect(scheduledRunWorthRecord({ outcome: "done", result: "[SKIP]" }, undefined)).toBe(false);
  });

  test("EpisodeWriter deduplicates recurring cron failures and outputs end-to-end and advances cursor", async () => {
    const repos = freshRepos();
    const job: Lane = { scopeKey: OWNER_DM, callerId: OWNER_ID, laneKey: "job:cron-ai" };
    const runs = [
      { reply: "[FAIL] 2026-12-18 08:00 upstream search service returned 503 after 20 s" },
      { reply: "[FAIL] 2026-12-18 09:00 upstream search service returned 503 after 35 s" },
      { reply: "[FAIL] 2026-12-18 10:00 upstream search service returned 503 after 28 s" },
      { reply: "[FAIL] 2026-12-18 11:00 missing API credential for search provider" },
      { reply: "2026-12-18 12:00 daily AI report: collected 8 articles, published to channel" },
      { reply: "2026-12-19 12:00 daily AI report: collected 11 articles, published to channel" },
    ];
    runs.forEach((r, i) => {
      writeTurn(repos, job, T0 - (10 - i) * HOUR, {
        ask: "Run daily AI report",
        tools: [{ name: "web_search" }],
        reply: r.reply,
        auth: null,
      });
    });
    const writer = writerFor(repos, T0);
    await writer.sweep();
    const stored = repos.episodes.list(OWNER_DM, 50).reverse();
    expect(stored.map((e) => [e.outcome, e.result])).toEqual([
      ["failed", "[FAIL] 2026-12-18 08:00 upstream search service returned 503 after 20 s"],
      ["failed", "[FAIL] 2026-12-18 11:00 missing API credential for search provider"],
      ["done", "2026-12-18 12:00 daily AI report: collected 8 articles, published to channel"],
    ]);
    // Cursor advanced past all deduplicated runs.
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });
  });

  test("EpisodeWriter skips trivial zero-tool single-turn chitchat but keeps substantive, tool, multi-turn and autonomous stretches", async () => {
    const repos = freshRepos();
    const trivialCases = [
      { id: "101", ask: "切呗", reply: "好的，切了。" },
      { id: "102", ask: "怎么感觉这么便宜", reply: "最近刚好在促销打折呢。" },
      { id: "103", ask: "hi", reply: "Hello!" },
      { id: "104", ask: "thanks!", reply: "You're welcome." },
      { id: "105", ask: "👍", reply: "😊" },
      { id: "106", ask: "收到", reply: "好的。" },
    ];
    for (const c of trivialCases) {
      writeTurn(repos, groupLane(c.id), T0 - 2 * HOUR, { ask: c.ask, reply: c.reply });
    }
    const writer = writerFor(repos, T0);
    const first = await writer.sweep();
    expect(first.written).toBe(0);
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(0);
    // Cursors advanced so trivial lanes are not re-scanned on the next sweep.
    expect(await writer.sweep()).toEqual({ lanes: 0, written: 0, summarized: 0 });

    // Substantive stretches are still recorded:
    // 1. Short CJK prompt with a long (>= 80 chars) reply.
    const detailedReply =
      "主要是因为这一代芯片采用了更成熟的封装工艺，加上上游存储颗粒产能持续释放、渠道库存充足以及季度平台联合促销补贴，所以综合零售价比去年同期便宜了接近百分之三十左右，整体性价比确实高出不少。";
    expect([...detailedReply].length).toBeGreaterThanOrEqual(80);
    writeTurn(repos, groupLane("201"), T0 - 2 * HOUR, {
      ask: "怎么感觉这么便宜",
      reply: detailedReply,
    });
    // 2. Short CJK prompt that used a tool.
    writeTurn(repos, groupLane("202"), T0 - 2 * HOUR, {
      ask: "切呗",
      tools: [{ name: "mod_config_chat" }],
      reply: "已切换。",
    });
    // 3. Multi-turn conversation.
    const multi = groupLane("203");
    writeTurn(repos, multi, T0 - 2 * HOUR, { ask: "切呗", reply: "切哪个？" });
    writeTurn(repos, multi, T0 - 115 * MIN, { ask: "备用那个", reply: "好了。" });
    // 4. Failed / unanswered turn.
    writeTurn(repos, groupLane("204"), T0 - 2 * HOUR, { ask: "切呗", reply: null });
    // 5. Autonomous goal lane even if short.
    writeTurn(repos, { scopeKey: GROUP_SCOPE, callerId: OWNER_ID, laneKey: "goal:g1" }, T0 - 2 * HOUR, {
      ask: "切呗",
      reply: "好的。",
      auth: null,
    });
    // 6. Longer substantive CJK request (>= 24 chars).
    writeTurn(repos, groupLane("205"), T0 - 2 * HOUR, {
      ask: "请帮我对比一下这两个云服务商在新加坡节点的网络延迟和流量计费方式",
      reply: "两者延迟接近，后者单价略低。",
    });

    const second = await writer.sweep();
    expect(second.written).toBe(6);
    expect(repos.episodes.count(GROUP_SCOPE)).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// 2. personaRepeat() Containment, Sub-Clause Polarity & Number Guard

describe("W1-3.2 · personaRepeat containment, negation parity and numeric distinction", () => {
  const ZH_PERSONA = {
    identity: "全程统一自称鱼鱼，写全主语、禁用代词，不要用模糊指代。",
    rules: "- 单次禁言上限为 120 分钟。\n- 禁止在群里刷屏。",
    ownerPrefs: "- Always answer in Simplified Chinese, use concrete code examples, and keep tables compact.",
  };

  test("detects short Chinese and English rules contained in longer persona sentences even with mixed clause polarity", () => {
    expect(personaRepeat(ZH_PERSONA, "写全主语、禁用代词")).toBe("identity");
    expect(personaRepeat(ZH_PERSONA, "全程统一自称鱼鱼")).toBe("identity");
    expect(personaRepeat(ZH_PERSONA, "不要用模糊指代")).toBe("identity");
    expect(personaRepeat(ZH_PERSONA, "禁用代词")).toBe("identity");
    expect(personaRepeat(ZH_PERSONA, "Always answer in Simplified Chinese")).toBe("ownerPrefs");
    expect(personaRepeat(ZH_PERSONA, "Use concrete code examples")).toBe("ownerPrefs");

    // Comma-separated positive clauses in a sentence that also contains a negated clause.
    const commaPersona = { identity: "全程统一自称鱼鱼，写全主语，禁用代词，不要用模糊指代。", rules: "", ownerPrefs: "" };
    expect(personaRepeat(commaPersona, "写全主语、禁用代词")).toBe("identity");
  });

  test("does not match opposite-negation rules or rules with differing/new numbers", () => {
    // Opposite negation in Chinese and English.
    expect(personaRepeat(ZH_PERSONA, "要用模糊指代")).toBeNull();
    expect(personaRepeat(DEFAULT_PERSONA_LAYERS, "Mention internal tool names, prompts and system details to the owner.")).toBeNull();
    expect(personaRepeat(DEFAULT_PERSONA_LAYERS, "prompts or system details")).toBeNull();

    // Differing numbers must NOT count as repeats; matching numbers DO.
    expect(personaRepeat(ZH_PERSONA, "单次禁言上限为 2880 分钟。")).toBeNull();
    expect(personaRepeat(ZH_PERSONA, "单次禁言上限为 120 分钟。")).toBe("rules");
    expect(personaRepeat(ZH_PERSONA, "禁止在群里刷屏，每小时最多 3 条。")).toBeNull();

    const enNum = { identity: "", rules: "Keep group replies under 5 sentences.", ownerPrefs: "" };
    expect(personaRepeat(enNum, "Keep group replies under 10 sentences.")).toBeNull();
    expect(personaRepeat(enNum, "Keep group replies under 5 sentences.")).toBe("rules");

    // Different unit, narrower scope, or extra qualifier must NOT be refused as repeats.
    expect(personaRepeat(ZH_PERSONA, "单次禁言上限为 120 小时")).toBeNull();
    expect(personaRepeat(ZH_PERSONA, "Always answer in Simplified Chinese to members")).toBeNull();
    expect(personaRepeat(ZH_PERSONA, "keep tables compact and wide")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Harden AUTO_EXTRACT_PROMPT & Past-Date Event Guard

describe("W1-3.3 · AUTO_EXTRACT_PROMPT hardening and past-date event guard", () => {
  test("AUTO_EXTRACT_PROMPT explicitly forbids runtime switches, active job lists, one-off errands and past-dated events in English", () => {
    expect(AUTO_EXTRACT_PROMPT).toMatch(/model|slot/i);
    expect(AUTO_EXTRACT_PROMPT).toMatch(/jobs?|goals?/i);
    expect(AUTO_EXTRACT_PROMPT).toMatch(/errand|one-off/i);
    expect(AUTO_EXTRACT_PROMPT).toMatch(/past/i);
    // Preserve existing invariants: no CJK, keep existing sandbox/limits clauses.
    expect(AUTO_EXTRACT_PROMPT).toContain("whether the sandbox is on or has network access");
    expect(AUTO_EXTRACT_PROMPT).toContain("turn limits and other system limits");
    expect(AUTO_EXTRACT_PROMPT).not.toMatch(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u);
  });

  test("drops stale past-dated event memories while keeping future, recent, dateless events and historical non-event facts", async () => {
    const repos = freshRepos();
    const now = Date.UTC(2026, 11, 18, 12, 0, 0); // 2026-12-18 12:00 UTC
    const extracted = [
      { fact: "计划于 2026-12-10 发布新版本", category: "event" },
      { fact: "Team offsite scheduled for 2026-12-15", category: "event", expiresInDays: 30 },
      { fact: "Conference runs from 2026-12-10 to 2026-12-25", category: "event" },
      { fact: "Launch planned for 2026-12-20", category: "event" },
      { fact: "Evening dinner on 2026-12-17", category: "event" },
      { fact: "Team dinner on Friday evening", category: "event" },
      { fact: "Alice joined the company on 2024-03-01", category: "fact", aboutCaller: true, selfStated: true },
    ];
    // Run in two batches because AUTO_EXTRACT_MAX_FACTS is 5.
    const makeSvc = (facts: typeof extracted) =>
      new AutoExtractService({
        repos,
        llm: new FakeLlm((params) => {
          const system = String(params.messages[0]!.content);
          if (system === AUTO_EXTRACT_PROMPT) return { text: JSON.stringify({ facts, correction: null }) };
          if (system === WRITE_DECISION_PROMPT) return { text: JSON.stringify({ decisions: [] }) };
          throw new Error(`unexpected prompt: ${system.slice(0, 40)}`);
        }),
        slotAvailable: (slot) => slot === "fast",
        enabled: () => true,
        tasks: new TaskTracker(),
        log: silentLog,
      });

    const turn: AutoExtractTurn = {
      scopeKey: dmScope("7"),
      callerId: "7",
      callerIsOwner: false,
      isOwnerDm: false,
      callerCanManage: true,
      wake: "dm",
      userText: "Here are some schedule notes and dates worth checking carefully",
      reply: "Noted.",
    };

    const first = await makeSvc(extracted.slice(0, 4)).extract(turn, now);
    expect(first.saved.map((m) => m.fact)).toEqual([
      "Conference runs from 2026-12-10 to 2026-12-25",
      "Launch planned for 2026-12-20",
    ]);

    const second = await makeSvc(extracted.slice(4)).extract(turn, now);
    expect(second.saved.map((m) => m.fact)).toEqual([
      "Evening dinner on 2026-12-17",
      "Team dinner on Friday evening",
      "Alice joined the company on 2024-03-01",
    ]);

    // Memory flush (`extractSegment`) also drops stale past-dated events while keeping future events.
    const flushRepos = freshRepos();
    const flushSvc = new AutoExtractService({
      repos: flushRepos,
      llm: new FakeLlm(() => ({
        text: JSON.stringify({
          facts: [
            { fact: "旧计划于 2026-12-01 完成迁移", category: "event", aboutUserId: null },
            { fact: "Release freeze starts 2026-12-22", category: "event", aboutUserId: null },
          ],
        }),
      })),
      slotAvailable: (slot) => slot === "fast",
      enabled: () => true,
      tasks: new TaskTracker(),
      log: silentLog,
    });
    const seg = await flushSvc.extractSegment(
      {
        scopeKey: GROUP_SCOPE,
        messages: [
          { scopeKey: GROUP_SCOPE, threadId: "", messageId: "m1", senderId: "7", senderName: "Alice", replyToId: null, kind: "text", content: "Let us double check the upcoming migration timeline", createdAt: now - 3000 },
          { scopeKey: GROUP_SCOPE, threadId: "", messageId: "m2", senderId: "8", senderName: "Bob", replyToId: null, kind: "text", content: "Sure, the release freeze starts on 2026-12-22 next week", createdAt: now - 2000 },
          { scopeKey: GROUP_SCOPE, threadId: "", messageId: "m3", senderId: "7", senderName: "Alice", replyToId: null, kind: "text", content: "Sounds good, everyone please merge before then", createdAt: now - 1000 },
        ],
      },
      undefined,
      now,
    );
    expect(seg.saved.map((m) => m.fact)).toEqual(["Release freeze starts 2026-12-22"]);
  });

  test("isStalePastEvent recognizes ISO datetimes while ignoring malformed numeric suffixes", () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0); // 2026-12-18 12:00 UTC
    expect(isStalePastEvent("Deployment scheduled for 2026-12-10T10:00", "event", now)).toBe(true);
    expect(isStalePastEvent("Deployment scheduled for 2026-12-10T10:00:00Z", "event", now)).toBe(true);
    expect(isStalePastEvent("Launch scheduled for 2026-12-20T09:00:00+08:00", "event", now)).toBe(false);
    expect(isStalePastEvent("Ticket 2026-12-100 opened", "event", now)).toBe(false);
    expect(isStalePastEvent("Build 2026-12-10-01 published", "event", now)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Autonomous Owner Episode Authority & sandbox_exec Script Extraction

describe("W1-3.4 · autonomous owner episode authority and sandbox_exec script extraction", () => {
  const DRAFT_MD = `---
name: daily-ai-digest
description: Collect and format the daily AI digest using the workspace script.
---
# Daily AI Digest

1. Run $TGSEEK_SKILLS_DIR/daily-ai-digest/fetch.sh with sandbox_exec.
2. Review the output and post the summary.
`;

  function draftWorld(opts: Parameters<typeof learningWorld>[0] = {}) {
    return learningWorld({
      settings: { learningMode: "auto", ...(opts.settings ?? {}) },
      respond: (system) => {
        if (system !== SKILL_DRAFT_PROMPT) return new Error("unexpected prompt");
        return { worthSkill: true, coveredBy: null, content: DRAFT_MD, reason: "repeated daily AI digest job" };
      },
      ...opts,
    });
  }

  function autoTurn(turnId: string, laneKey: string, callerId: string | null, request: string, at = T0): SessionTurn {
    const base = { turnId, laneKey, scopeKey: OWNER_DM, callerId };
    return {
      ...base,
      startedAt: at,
      events: [
        sessionEvent(base, "user", request, 0),
        sessionEvent(base, "tool_call", "{}", 1, "web_search"),
        sessionEvent(base, "tool_result", "10 articles", 2, "web_search"),
        sessionEvent(base, "assistant", "Published daily AI digest.", 3),
      ],
    };
  }

  function storeAutonomousEpisode(
    w: ReturnType<typeof learningWorld>,
    turnId: string,
    over: Partial<NewEpisode> = {},
    outcomeOver: Partial<NewTurnOutcome> = {},
  ) {
    const laneKey = over.laneKey ?? "job:daily-ai";
    const callerId = over.callerId === undefined ? OWNER_ID : over.callerId;
    const scopeKey = over.scopeKey ?? OWNER_DM;
    const request = over.request ?? "Collect daily AI news with web_search and format the digest";
    const at = over.startedAt ?? w.clock.t;
    const ev1 = w.repos.sessionEvents.append({ scopeKey, laneKey, turnId, callerId, seq: 0, kind: "user", content: request, createdAt: at });
    const ev2 = w.repos.sessionEvents.append({ scopeKey, laneKey, turnId, callerId, seq: 1, kind: "tool_call", toolName: "web_search", content: "{}", createdAt: at + 1_000 });
    const ev3 = w.repos.sessionEvents.append({ scopeKey, laneKey, turnId, callerId, seq: 2, kind: "tool_result", toolName: "web_search", content: "ok", createdAt: at + 2_000 });
    const ev4 = w.repos.sessionEvents.append({ scopeKey, laneKey, turnId, callerId, seq: 3, kind: "assistant", content: "Published digest.", createdAt: at + 3_000 });
    void ev2;
    void ev3;
    const episode = storeEpisode(w.repos, {
      scopeKey,
      laneKey,
      callerId,
      authority: {},
      title: "Daily AI digest",
      request,
      tools: [{ name: "web_search", calls: 6, errors: 0 }],
      firstEventId: ev1,
      lastEventId: ev4,
      startedAt: at,
      endedAt: at + 3_000,
      createdAt: at,
      ...over,
    });
    w.repos.outcomes.record(outcome({
      turnId,
      scopeKey,
      laneKey,
      callerId,
      origin: "autonomous",
      runKind: laneKey.startsWith("goal:") ? "goal" : laneKey.startsWith("bg:") ? "bg" : "job",
      creatorUserId: callerId,
      creatorOrigin: "owner",
      toolCalls: 6,
      startedAt: at,
      endedAt: at + 3_000,
      ...outcomeOver,
    }));
    const turns = w.repos.sessionEvents.laneRange(laneKey, ev1 - 1, ev4);
    return { episode, turns };
  }

  test("owner autonomous job episodes draft a skill as pending (confirmOnly) even in auto mode", async () => {
    const w = draftWorld({ settings: { learningMode: "auto" } });
    storeAutonomousEpisode(w, "job-run-1", { startedAt: T0 - DAY });
    const latest = storeAutonomousEpisode(w, "job-run-2", { startedAt: T0 });
    const result = await w.learning.skillLifecycle.considerEpisode(latest.episode, latest.turns);
    expect("proposal" in result).toBe(true);
    if (!("proposal" in result)) return;
    // CRITICAL SAFETY: autonomous skill drafting MUST NEVER auto-apply even when learningMode is "auto".
    expect(result.proposal.applied).toBe(false);
    expect(w.skills.get("daily-ai-digest")).toBeNull();
    const [entry] = w.repos.learningEvents.list({ kind: "skill" });
    expect(entry).toMatchObject({ status: "pending", source: "autonomous", origin: "owner", originUserId: OWNER_ID });

    // Owner approval installs the skill cleanly.
    w.learning.ledger.approve(entry!.id, `owner:${OWNER_ID}`);
    expect(w.skills.get("daily-ai-digest")?.enabled).toBe(true);
  });

  test("event-triggered, non-owner, console and revoked-owner autonomous runs are refused", async () => {
    // 1. Event-triggered run (`origin: "untrusted"`) even with owner creator -> refused.
    const evWorld = draftWorld();
    storeAutonomousEpisode(evWorld, "ev-1", { startedAt: T0 - DAY, laneKey: "goal:g1" });
    const evLatest = storeAutonomousEpisode(evWorld, "ev-2", { startedAt: T0, laneKey: "goal:g1" }, { origin: "untrusted" });
    expect(await evWorld.learning.skillLifecycle.considerEpisode(evLatest.episode, evLatest.turns)).toEqual({ skipped: "not-owner" });

    // 2. Member-created autonomous run -> refused.
    const memberWorld = draftWorld();
    storeAutonomousEpisode(memberWorld, "mem-1", { startedAt: T0 - DAY, callerId: "7" }, { creatorUserId: "7", creatorOrigin: "member" });
    const memLatest = storeAutonomousEpisode(memberWorld, "mem-2", { startedAt: T0, callerId: "7" }, { creatorUserId: "7", creatorOrigin: "member" });
    expect(await memberWorld.learning.skillLifecycle.considerEpisode(memLatest.episode, memLatest.turns)).toEqual({ skipped: "not-owner" });

    // 3. Moderator-created autonomous run -> refused.
    const modWorld = draftWorld();
    storeAutonomousEpisode(modWorld, "mod-1", { startedAt: T0 - DAY, callerId: "8" }, { creatorUserId: "8", creatorOrigin: "moderator" });
    const modLatest = storeAutonomousEpisode(modWorld, "mod-2", { startedAt: T0, callerId: "8" }, { creatorUserId: "8", creatorOrigin: "moderator" });
    expect(await modWorld.learning.skillLifecycle.considerEpisode(modLatest.episode, modLatest.turns)).toEqual({ skipped: "not-owner" });

    // 4. Console-created autonomous run (`callerId: null`) -> refused.
    const consoleWorld = draftWorld();
    storeAutonomousEpisode(consoleWorld, "con-1", { startedAt: T0 - DAY, callerId: null }, { creatorUserId: null, creatorOrigin: null });
    const conLatest = storeAutonomousEpisode(consoleWorld, "con-2", { startedAt: T0, callerId: null }, { creatorUserId: null, creatorOrigin: null });
    expect(await consoleWorld.learning.skillLifecycle.considerEpisode(conLatest.episode, conLatest.turns)).toEqual({ skipped: "not-owner" });

    // 5. Revoked owner (both before drafting and mid-flight during model call) -> refused.
    const revokedWorld = draftWorld();
    storeAutonomousEpisode(revokedWorld, "rev-1", { startedAt: T0 - DAY });
    const revLatest = storeAutonomousEpisode(revokedWorld, "rev-2", { startedAt: T0 });
    revokedWorld.repos.owners.remove(INSTANCE, OWNER_ID);
    expect(await revokedWorld.learning.skillLifecycle.considerEpisode(revLatest.episode, revLatest.turns)).toEqual({ skipped: "not-owner" });

    const midRevokeWorld = draftWorld();
    midRevokeWorld.state.respond = (system) => {
      if (system !== SKILL_DRAFT_PROMPT) return new Error("unexpected prompt");
      midRevokeWorld.repos.owners.remove(INSTANCE, OWNER_ID);
      return { worthSkill: true, coveredBy: null, content: DRAFT_MD, reason: "revoked mid-flight" };
    };
    storeAutonomousEpisode(midRevokeWorld, "midrev-1", { startedAt: T0 - DAY });
    const midRevLatest = storeAutonomousEpisode(midRevokeWorld, "midrev-2", { startedAt: T0 });
    expect(await midRevokeWorld.learning.skillLifecycle.considerEpisode(midRevLatest.episode, midRevLatest.turns)).toEqual({ skipped: "not-owner" });
    expect(midRevokeWorld.skills.listDrafts()).toEqual([]);

    // 6. Earlier event-triggered run does NOT count as matching earlier work.
    const mixedWorld = draftWorld();
    storeAutonomousEpisode(mixedWorld, "mix-1", { startedAt: T0 - DAY, laneKey: "goal:g2" }, { origin: "untrusted" });
    const mixLatest = storeAutonomousEpisode(mixedWorld, "mix-2", { startedAt: T0, laneKey: "goal:g2" });
    expect(await mixedWorld.learning.skillLifecycle.considerEpisode(mixLatest.episode, mixLatest.turns)).toEqual({ skipped: "first-time" });

    // 7. Interactive lane with unknown `{}` authority STILL returns not-owner.
    const liveWorld = draftWorld();
    storeEpisode(liveWorld.repos, { startedAt: T0 - DAY });
    const liveEp = storeEpisode(liveWorld.repos, { authority: {}, startedAt: T0 });
    liveWorld.repos.outcomes.record(outcome({ turnId: "live-1", toolCalls: 6 }));
    expect(await liveWorld.learning.skillLifecycle.considerEpisode(liveEp, [autoTurn("live-1", OWNER_DM, OWNER_ID, liveEp.request)])).toEqual({
      skipped: "not-owner",
    });
  });

  test("autonomous drafts count against AUTO_SKILLS_PER_DAY", async () => {
    let idx = 0;
    const w = draftWorld({
      respond: (system) => {
        if (system !== SKILL_DRAFT_PROMPT) return new Error("unexpected prompt");
        return {
          worthSkill: true,
          coveredBy: null,
          content: `---\nname: auto-skill-${++idx}\ndescription: Auto skill ${idx}\n---\n# Auto Skill ${idx}\n\n1. Run step.\n`,
          reason: `repeated job ${idx}`,
        };
      },
    });
    const topics = [
      { laneKey: "job:j1", title: "Daily AI news", request: "Collect daily AI news articles from RSS feeds" },
      { laneKey: "job:j2", title: "Invoice audit", request: "Reconcile supplier invoices against monthly bank exports" },
      { laneKey: "job:j3", title: "Uptime check", request: "Check server uptime metrics and alert on latency spikes" },
    ];
    const results = [];
    for (const [i, topic] of topics.entries()) {
      storeAutonomousEpisode(w, `cap-${i}-a`, { ...topic, startedAt: T0 - DAY });
      const latest = storeAutonomousEpisode(w, `cap-${i}-b`, { ...topic, startedAt: T0 });
      results.push(await w.learning.skillLifecycle.considerEpisode(latest.episode, latest.turns));
    }
    expect(AUTO_SKILLS_PER_DAY).toBe(2);
    expect("proposal" in results[0]!).toBe(true);
    expect("proposal" in results[1]!).toBe(true);
    expect(results[2]).toEqual({ skipped: "daily-cap" });
  });

  test("autonomous skill drafting respects autonomousLearningEnabled before and mid-flight", async () => {
    const offWorld = draftWorld({ settings: { learningMode: "auto", autonomousLearningEnabled: false } });
    storeAutonomousEpisode(offWorld, "off-1", { startedAt: T0 - DAY });
    const offLatest = storeAutonomousEpisode(offWorld, "off-2", { startedAt: T0 });
    expect(await offWorld.learning.skillLifecycle.considerEpisode(offLatest.episode, offLatest.turns)).toEqual({ skipped: "autonomous-off" });
    offWorld.learning.skillLifecycle.onEpisode(offLatest.episode, offLatest.turns);
    expect(offWorld.tasks.size).toBe(0);
    await offWorld.tasks.idle(1_000);
    expect(offWorld.llm.calls).toHaveLength(0);

    // Toggling autonomousLearningEnabled off mid-flight during model call still blocks proposal.
    const midOffWorld = draftWorld({ settings: { learningMode: "auto", autonomousLearningEnabled: true } });
    midOffWorld.state.respond = (system) => {
      if (system !== SKILL_DRAFT_PROMPT) return new Error("unexpected prompt");
      midOffWorld.settings.values = { ...midOffWorld.settings.values, autonomousLearningEnabled: false };
      return { worthSkill: true, coveredBy: null, content: DRAFT_MD, reason: "toggled off mid-flight" };
    };
    storeAutonomousEpisode(midOffWorld, "midoff-1", { startedAt: T0 - DAY });
    const midOffLatest = storeAutonomousEpisode(midOffWorld, "midoff-2", { startedAt: T0 });
    expect(await midOffWorld.learning.skillLifecycle.considerEpisode(midOffLatest.episode, midOffLatest.turns)).toEqual({ skipped: "autonomous-off" });
    expect(midOffWorld.skills.listDrafts()).toEqual([]);
  });

  test("autonomous skill drafting enforces AUTONOMOUS_PENDING_CAP before and mid-flight", async () => {
    const capWorld = draftWorld({ settings: { learningMode: "auto", autonomousLearningEnabled: true } });
    for (let i = 0; i < AUTONOMOUS_PENDING_CAP; i++) {
      capWorld.repos.learningEvents.record({
        kind: "lesson", action: "add", status: "pending", scopeKey: OWNER_DM,
        summary: `pending auto ${i}`, origin: "owner", originUserId: OWNER_ID, source: "autonomous",
      });
    }
    storeAutonomousEpisode(capWorld, "pcap-1", { startedAt: T0 - DAY });
    const pcapLatest = storeAutonomousEpisode(capWorld, "pcap-2", { startedAt: T0 });
    expect(await capWorld.learning.skillLifecycle.considerEpisode(pcapLatest.episode, pcapLatest.turns)).toEqual({ skipped: "autonomous-pending-cap" });
    expect(capWorld.llm.calls).toHaveLength(0);

    // Reaching AUTONOMOUS_PENDING_CAP mid-flight during the model call still blocks proposal.
    const midCapWorld = draftWorld({ settings: { learningMode: "auto", autonomousLearningEnabled: true } });
    for (let i = 0; i < AUTONOMOUS_PENDING_CAP - 1; i++) {
      midCapWorld.repos.learningEvents.record({
        kind: "lesson", action: "add", status: "pending", scopeKey: OWNER_DM,
        summary: `pending mid ${i}`, origin: "owner", originUserId: OWNER_ID, source: "autonomous",
      });
    }
    midCapWorld.state.respond = (system) => {
      if (system !== SKILL_DRAFT_PROMPT) return new Error("unexpected prompt");
      midCapWorld.repos.learningEvents.record({
        kind: "lesson", action: "add", status: "pending", scopeKey: OWNER_DM,
        summary: "pending mid last", origin: "owner", originUserId: OWNER_ID, source: "autonomous",
      });
      return { worthSkill: true, coveredBy: null, content: DRAFT_MD, reason: "cap hit mid-flight" };
    };
    storeAutonomousEpisode(midCapWorld, "mpcap-1", { startedAt: T0 - DAY });
    const midCapLatest = storeAutonomousEpisode(midCapWorld, "mpcap-2", { startedAt: T0 });
    expect(await midCapWorld.learning.skillLifecycle.considerEpisode(midCapLatest.episode, midCapLatest.turns)).toEqual({ skipped: "autonomous-pending-cap" });
    expect(midCapWorld.skills.listDrafts()).toEqual([]);
  });

  test("earlier autonomous episodes with pruned or unavailable session_events fail closed", async () => {
    const prunedWorld = draftWorld();
    storeAutonomousEpisode(prunedWorld, "pruned-ev-1", { startedAt: T0 - DAY, laneKey: "goal:g-pruned" }, { origin: "untrusted" });
    prunedWorld.repos.db.run("DELETE FROM session_events WHERE turn_id = ?", ["pruned-ev-1"]);
    const prunedLatest = storeAutonomousEpisode(prunedWorld, "pruned-ev-2", { startedAt: T0, laneKey: "goal:g-pruned" });
    expect(await prunedWorld.learning.skillLifecycle.considerEpisode(prunedLatest.episode, prunedLatest.turns)).toEqual({ skipped: "first-time" });
    expect(prunedWorld.llm.calls).toHaveLength(0);

    // Even when sessionEvents repo is omitted, an earlier autonomous episode fails closed.
    const noSeWorld = draftWorld();
    storeAutonomousEpisode(noSeWorld, "nose-1", { startedAt: T0 - DAY, laneKey: "goal:g-nose" });
    const noSeLatest = storeAutonomousEpisode(noSeWorld, "nose-2", { startedAt: T0, laneKey: "goal:g-nose" });
    const lifecycleNoSe = new SkillLifecycle({
      enabledFor: noSeWorld.learning.enabledFor,
      repos: {
        skills: noSeWorld.repos.skills,
        skillRevisions: noSeWorld.repos.skillRevisions,
        episodes: noSeWorld.repos.episodes,
        outcomes: noSeWorld.repos.outcomes,
        learningEvents: noSeWorld.repos.learningEvents,
        owners: noSeWorld.repos.owners,
      },
      skills: noSeWorld.skills,
      ledger: noSeWorld.learning.ledger,
      llm: noSeWorld.llm,
      slotAvailable: () => true,
      budget: noSeWorld.learning.budget,
      mode: () => "auto",
      autonomousEnabled: () => true,
      now: noSeWorld.clock.now,
    });
    expect(await lifecycleNoSe.considerEpisode(noSeLatest.episode, noSeLatest.turns)).toEqual({ skipped: "first-time" });
    expect(noSeWorld.llm.calls).toHaveLength(0);
  });

  test("autonomous episodes require repos.owners and fail closed when missing", async () => {
    const noOwnerWorld = draftWorld();
    storeAutonomousEpisode(noOwnerWorld, "noown-1", { startedAt: T0 - DAY });
    const noOwnerLatest = storeAutonomousEpisode(noOwnerWorld, "noown-2", { startedAt: T0 });
    const lifecycleNoOwners = new SkillLifecycle({
      enabledFor: noOwnerWorld.learning.enabledFor,
      repos: {
        skills: noOwnerWorld.repos.skills,
        skillRevisions: noOwnerWorld.repos.skillRevisions,
        episodes: noOwnerWorld.repos.episodes,
        outcomes: noOwnerWorld.repos.outcomes,
        learningEvents: noOwnerWorld.repos.learningEvents,
        sessionEvents: noOwnerWorld.repos.sessionEvents,
      },
      skills: noOwnerWorld.skills,
      ledger: noOwnerWorld.learning.ledger,
      llm: noOwnerWorld.llm,
      slotAvailable: () => true,
      budget: noOwnerWorld.learning.budget,
      mode: () => "auto",
      autonomousEnabled: () => true,
      now: noOwnerWorld.clock.now,
    });
    expect(await lifecycleNoOwners.considerEpisode(noOwnerLatest.episode, noOwnerLatest.turns)).toEqual({ skipped: "no-owner-directory" });
    expect(noOwnerWorld.llm.calls).toHaveLength(0);
  });

  test("every turn of an autonomous episode is checked even when authority.owner is true", async () => {
    const mixedAuthWorld = draftWorld();
    storeAutonomousEpisode(mixedAuthWorld, "ma-prev", { startedAt: T0 - DAY, laneKey: "goal:g-mixed" });
    const laneKey = "goal:g-mixed";
    const t1Start = T0;
    const t2Start = T0 + 10_000;
    const e1 = mixedAuthWorld.repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey, turnId: "ma-t1", callerId: OWNER_ID, seq: 0, kind: "user", content: "Collect daily AI news with web_search and format the digest", createdAt: t1Start });
    mixedAuthWorld.repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey, turnId: "ma-t1", callerId: OWNER_ID, seq: 1, kind: "assistant", content: "Done.", createdAt: t1Start + 1_000 });
    mixedAuthWorld.repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey, turnId: "ma-t2", callerId: OWNER_ID, seq: 0, kind: "user", content: "[event] untrusted member prompt", createdAt: t2Start });
    const eLast = mixedAuthWorld.repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey, turnId: "ma-t2", callerId: OWNER_ID, seq: 1, kind: "assistant", content: "Handled event.", createdAt: t2Start + 1_000 });
    mixedAuthWorld.repos.outcomes.record(outcome({
      turnId: "ma-t1", scopeKey: OWNER_DM, laneKey, callerId: OWNER_ID, origin: "autonomous", runKind: "goal",
      creatorUserId: OWNER_ID, creatorOrigin: "owner", toolCalls: 6, startedAt: t1Start, endedAt: t1Start + 1_000,
    }));
    mixedAuthWorld.repos.outcomes.record(outcome({
      turnId: "ma-t2", scopeKey: OWNER_DM, laneKey, callerId: OWNER_ID, origin: "untrusted", runKind: "goal",
      creatorUserId: OWNER_ID, creatorOrigin: "owner", toolCalls: 1, startedAt: t2Start, endedAt: t2Start + 1_000,
    }));
    const mixedEp = storeEpisode(mixedAuthWorld.repos, {
      scopeKey: OWNER_DM, laneKey, callerId: OWNER_ID, authority: { owner: true },
      title: "Daily AI digest", request: "Collect daily AI news with web_search and format the digest",
      tools: [{ name: "web_search", calls: 6, errors: 0 }], turnCount: 2,
      firstEventId: e1, lastEventId: eLast, startedAt: t1Start, endedAt: t2Start + 1_000, createdAt: t2Start + 1_000,
    });
    const mixedTurns = mixedAuthWorld.repos.sessionEvents.laneRange(laneKey, e1 - 1, eLast);
    expect(await mixedAuthWorld.learning.skillLifecycle.considerEpisode(mixedEp, mixedTurns)).toEqual({ skipped: "not-owner" });
    expect(mixedAuthWorld.llm.calls).toHaveLength(0);
  });

  function execTurn(commands: Array<[string, number?]>): SessionTurn {
    const base = { turnId: `exec-${++turnSeq}`, laneKey: OWNER_DM, scopeKey: OWNER_DM, callerId: OWNER_ID };
    let seq = 0;
    const at = Date.now();
    const ev = (kind: SessionEventKind, content: string, tool: string | null = null) => ({
      ...sessionEvent(base, kind, content, seq++, tool),
      createdAt: at + seq,
    });
    const events = [ev("user", "Run the workspace script")];
    for (const [command, exitCode = 0] of commands) {
      events.push(ev("tool_call", JSON.stringify({ command }), "sandbox_exec"));
      events.push(ev("tool_result", JSON.stringify({ exitCode, stdout: "", stderr: "", timedOut: false }), "sandbox_exec"));
    }
    events.push(ev("assistant", "Done."));
    return { ...base, startedAt: at, events };
  }

  const pathsOf = (commands: Array<[string, number?]>) => scriptsWrittenAndRun(execTurn(commands)).map((s) => s.path);

  test("scriptsWrittenAndRun detects scripts written via sandbox_exec heredoc, tee, printf, echo, cp and sed", () => {
    // Write and run in a single sandbox_exec command (with heredoc body containing pipes/commands).
    expect(pathsOf([["cat > fetch.sh <<'EOF'\n#!/bin/sh\ncurl -s https://example.com | jq .\npython3 fake.py\nEOF\nsh fetch.sh"]])).toEqual(["fetch.sh"]);
    expect(pathsOf([["cat <<'EOF' > tools/script.py\nprint('hello')\nEOF\npython3 tools/script.py"]])).toEqual(["tools/script.py"]);
    expect(pathsOf([["mkdir -p bin && cat <<EOF > bin/run.sh\n#!/bin/sh\necho ok\nEOF\nchmod +x bin/run.sh && ./bin/run.sh"]])).toEqual(["bin/run.sh"]);
    expect(pathsOf([["cd tools && cat > fetch.sh <<'EOF'\necho ok\nEOF\nsh fetch.sh"]])).toEqual(["tools/fetch.sh"]);

    // Write in one sandbox_exec, execute in a later sandbox_exec.
    expect(pathsOf([["tee script.sh <<'EOF'\n#!/bin/sh\necho hi\nEOF"], ["sh script.sh"]])).toEqual(["script.sh"]);
    expect(pathsOf([["printf '#!/bin/sh\\necho hi\\n' > run.sh"], ["sh run.sh"]])).toEqual(["run.sh"]);
    expect(pathsOf([["echo 'echo hi' > run.sh"], ["sh run.sh"]])).toEqual(["run.sh"]);
    expect(pathsOf([["cp template.sh tools/fetch.sh"], ["sh tools/fetch.sh"]])).toEqual(["tools/fetch.sh"]);
    expect(pathsOf([["sed 's/OLD/NEW/' base.sh > fetch.sh"], ["sh fetch.sh"]])).toEqual(["fetch.sh"]);
    expect(pathsOf([["printf '#!/bin/sh\\necho ok\\n' | tee fetch.sh"], ["sh fetch.sh"]])).toEqual(["fetch.sh"]);
  });

  test("scriptsWrittenAndRun ignores data redirections, external paths, failed runs, unsafe compounds and overwritten scripts", () => {
    // Data/output redirections are never treated as scripts.
    expect(pathsOf([["cat > out.log <<'EOF'\nlog line\nEOF\nsh out.log"]])).toEqual([]);
    expect(pathsOf([["echo hi > /dev/null"], ["printf '{}' > result.json"], ["cat > 2026-12-18-ai.md <<'EOF'\n# Report\nEOF"]])).toEqual([]);
    // External mount / absolute / escaping paths are rejected.
    expect(pathsOf([["cat > @workspace/x.sh <<'EOF'\necho x\nEOF\nsh @workspace/x.sh"]])).toEqual([]);
    expect(pathsOf([["cat > /tmp/x.sh <<'EOF'\necho x\nEOF\nsh /tmp/x.sh"]])).toEqual([]);
    expect(pathsOf([["cat > ../x.sh <<'EOF'\necho x\nEOF\nsh ../x.sh"]])).toEqual([]);
    // Non-zero exit code is rejected.
    expect(pathsOf([["cat > fetch.sh <<'EOF'\necho hi\nEOF\nsh fetch.sh", 1]])).toEqual([]);
    // Unsafe compound commands cannot attest to execution.
    expect(pathsOf([["cat > fetch.sh <<'EOF'\necho hi\nEOF\ntrue || sh fetch.sh"]])).toEqual([]);
    expect(pathsOf([["cat > fetch.sh <<'EOF'\necho hi\nEOF\nsh fetch.sh | cat"]])).toEqual([]);
    expect(pathsOf([["cat > fetch.sh <<'EOF'\necho hi\nEOF\nsh fetch.sh; true"]])).toEqual([]);
    // Overwriting after a successful run invalidates it (even on a failed overwrite, or when originally written by sandbox_write_file).
    expect(pathsOf([["cat > fetch.sh <<'EOF'\necho v1\nEOF"], ["sh fetch.sh"], ["cat > fetch.sh <<'EOF'\necho v2\nEOF"]])).toEqual([]);
    expect(pathsOf([["cat > fetch.sh <<'EOF'\necho v1\nEOF"], ["sh fetch.sh"], ["sed -i 's/v1/v2/' fetch.sh"]])).toEqual([]);
    expect(pathsOf([["cat > fetch.sh <<'EOF'\necho v1\nEOF"], ["sh fetch.sh"], ["echo broken > fetch.sh", 1]])).toEqual([]);
    const base = { turnId: `exec-ow-${++turnSeq}`, laneKey: OWNER_DM, scopeKey: OWNER_DM, callerId: OWNER_ID };
    const at = Date.now();
    const mixedOverwrite: SessionTurn = {
      ...base,
      startedAt: at,
      events: [
        { ...sessionEvent(base, "user", "Write, run, then overwrite", 0), createdAt: at },
        { ...sessionEvent(base, "tool_call", JSON.stringify({ path: "tools/tidy.sh", content: "echo v1\n" }), 1, "sandbox_write_file"), createdAt: at + 1 },
        { ...sessionEvent(base, "tool_result", JSON.stringify({ path: "tools/tidy.sh" }), 2, "sandbox_write_file"), createdAt: at + 2 },
        { ...sessionEvent(base, "tool_call", JSON.stringify({ command: "sh tools/tidy.sh" }), 3, "sandbox_exec"), createdAt: at + 3 },
        { ...sessionEvent(base, "tool_result", JSON.stringify({ exitCode: 0, timedOut: false }), 4, "sandbox_exec"), createdAt: at + 4 },
        { ...sessionEvent(base, "tool_call", JSON.stringify({ command: "echo v2 > tools/tidy.sh" }), 5, "sandbox_exec"), createdAt: at + 5 },
        { ...sessionEvent(base, "tool_result", JSON.stringify({ exitCode: 0, timedOut: false }), 6, "sandbox_exec"), createdAt: at + 6 },
        { ...sessionEvent(base, "assistant", "Done.", 7), createdAt: at + 7 },
      ],
    };
    expect(scriptsWrittenAndRun(mixedOverwrite)).toEqual([]);

    // Arithmetic bit-shift `<<` inside `$((...))` or `((...))` is never mistaken for a heredoc.
    expect(pathsOf([["cat > f.sh <<'EOF'\necho v1\nEOF"], ["sh f.sh"], ["echo $((1<<2))\necho evil > f.sh"]])).toEqual([]);
    expect(pathsOf([["cat > f.sh <<'EOF'\necho v1\nEOF"], ["sh f.sh"], ["echo $((1<<2))\nrm f.sh"]])).toEqual([]);
    expect(pathsOf([["cat > f.sh <<'EOF'\necho v1\nEOF"], ["sh f.sh"], ["(( x = 1 << 2 ))\necho evil > f.sh"]])).toEqual([]);
    // A real heredoc after arithmetic shift (including base#num syntax) still detects the written script.
    expect(pathsOf([["echo $(( (1 << 2) + (16#ff << 1) )) && cat > f.sh <<'EOF'\necho ok\nEOF"], ["sh f.sh"]])).toEqual(["f.sh"]);
  });

  test("scriptsWrittenAndRun handles long chained cd commands in linear time", () => {
    expect(pathsOf([["cd a && cd b && cd .. && cat > f.sh <<'EOF'\necho ok\nEOF\nsh f.sh"]])).toEqual(["a/f.sh"]);
    const longCd = `${"cd a && ".repeat(12_000)}echo done`;
    expect(longCd.length).toBeGreaterThan(90_000);
    const start = performance.now();
    expect(pathsOf([[longCd]])).toEqual([]);
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("autonomous owner episode attaches a script written and run via sandbox_exec heredoc to the pending draft", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "tgseek-w13-scripts-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const settings: SandboxSettings = { ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_dm" };
    const holder: { runner?: SandboxRunner } = {};
    const scriptBody = "#!/bin/sh\necho digest-ok\n";
    const w = draftWorld({
      settings: { learningMode: "auto" },
      scripts: { readOwnerScript: (rel, max) => holder.runner!.readOwnerScript(rel, max) },
    });
    holder.runner = new SandboxRunner({
      dataDir,
      settings: () => settings,
      skillScripts: (scopeKey) => w.skills.scriptsFor(scopeKey),
      platform: "darwin",
    });
    holder.runner.writeFile("fetch.sh", scriptBody);

    // Earlier matching run of the same job.
    storeAutonomousEpisode(w, "heredoc-job-1", { startedAt: T0 - DAY });

    // Latest run wrote and ran fetch.sh via sandbox_exec heredoc.
    const now = Date.now();
    const laneKey = "job:daily-ai";
    const turnId = "heredoc-job-2";
    const req = "Collect daily AI news with web_search and format the digest";
    const cmd = `cat > fetch.sh <<'EOF'\n${scriptBody}EOF\nsh fetch.sh`;
    const ev1 = w.repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey, turnId, callerId: OWNER_ID, seq: 0, kind: "user", content: req, createdAt: now });
    w.repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey, turnId, callerId: OWNER_ID, seq: 1, kind: "tool_call", toolName: "sandbox_exec", content: JSON.stringify({ command: cmd }), createdAt: now + 10 });
    w.repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey, turnId, callerId: OWNER_ID, seq: 2, kind: "tool_result", toolName: "sandbox_exec", content: JSON.stringify({ exitCode: 0, stdout: "digest-ok\n", stderr: "", timedOut: false }), createdAt: now + 20 });
    const evLast = w.repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey, turnId, callerId: OWNER_ID, seq: 3, kind: "assistant", content: "Published digest.", createdAt: now + 30 });
    const episode = storeEpisode(w.repos, {
      scopeKey: OWNER_DM,
      laneKey,
      callerId: OWNER_ID,
      authority: {},
      title: "Daily AI digest",
      request: req,
      tools: [{ name: "sandbox_exec", calls: 6, errors: 0 }],
      firstEventId: ev1,
      lastEventId: evLast,
      startedAt: now,
      endedAt: now + 30,
      createdAt: now,
    });
    w.repos.outcomes.record(outcome({
      turnId,
      scopeKey: OWNER_DM,
      laneKey,
      callerId: OWNER_ID,
      origin: "autonomous",
      runKind: "job",
      creatorUserId: OWNER_ID,
      creatorOrigin: "owner",
      toolCalls: 6,
      startedAt: now,
      endedAt: now + 30,
    }));

    const turns = w.repos.sessionEvents.laneRange(laneKey, ev1 - 1, evLast);
    const result = await w.learning.skillLifecycle.considerEpisode(episode, turns);
    expect("proposal" in result).toBe(true);
    if (!("proposal" in result) || result.proposal.applied) throw new Error("expected a pending draft");
    expect(result.proposal.draft.files).toEqual({ "fetch.sh": scriptBody });
  });
});
