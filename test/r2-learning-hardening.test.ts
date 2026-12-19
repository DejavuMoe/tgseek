/**
 * v0.6.20 R2 regressions: Auto-Learning & Evolution Hardening
 * 1. Event/profile isolation, Chinese short-term event expiry, group auto-rule confirmation guard (LRN-02, LRN-04)
 * 2. Hardened Chinese source-reading guard & internal implementation leak guard (LRN-03)
 * 3. 7-day retirement cooldown & cross-layer persona/global-rule dedup in LessonStore (LRN-02, LRN-04)
 * 4. Repeated tool_error trace deduplication in TracesRepo & ReflectionService.evidenceGroups (OPS-03)
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import { TRACE_DEDUP_WINDOW_MS, type AgentTrace } from "../src/db/repo/traces";
import { RETIRED_COOLDOWN_MS, type LessonCandidate, type ProposeContext } from "../src/learning/lessons";
import { evidenceGroups } from "../src/learning/reflection";
import { mentionsInternalDetails, screenLearnedText, teachesSourceReading, type LessonAuthor } from "../src/learning/safety";
import { savePersona } from "../src/llm/persona";
import {
  AUTO_EXTRACT_PROMPT, AutoExtractService, type AutoExtractTurn, EVENT_DEFAULT_DAYS, EVENT_SHORT_DAYS, WRITE_DECISION_PROMPT,
} from "../src/memory/auto-extract";
import { GLOBAL_SCOPE_KEY, profileScopeKey } from "../src/scope";
import type { LearnMode } from "../src/settings";
import { TaskTracker } from "../src/util/tasks";
import { dmScope, FakeLlm, freshRepos, GROUP_SCOPE, INSTANCE, OWNER_DM, OWNER_ID, silentLog } from "./helpers";
import { closeAll, DAY, HOUR, learningWorld, ledgerSetup, MIN, T0 } from "./learning-helpers";

afterEach(closeAll);

const OWNER: LessonAuthor = { origin: "owner", scopeKey: OWNER_DM, userId: OWNER_ID };
const MODERATOR: LessonAuthor = { origin: "moderator", scopeKey: GROUP_SCOPE, userId: "8" };
const MEMBER: LessonAuthor = { origin: "member", scopeKey: GROUP_SCOPE, userId: "7" };

const ctx = (author: LessonAuthor = OWNER, over: Partial<ProposeContext> = {}): ProposeContext => ({
  author, source: "turn", eventSource: "turn", evidence: { turnId: "t1", turns: ["t1"] }, ...over,
});
const cand = (text: string, over: Partial<LessonCandidate> = {}): LessonCandidate => ({
  text, about: "general", basis: "correction", ...over,
});

// ---------------------------------------------------------------------------
// 1. Auto-extract: event/profile isolation, Chinese short-term expiry, group auto-rule guard

describe("R2-1: auto-extract event/profile isolation, short-term Chinese expiry & group rule guard", () => {
  type Fact = {
    fact: string;
    category: string;
    aboutCaller?: boolean;
    selfStated?: boolean;
    interaction?: boolean;
    expiresInDays?: number | null;
  };

  function makeExtractor(
    repos: Repos,
    facts: Fact[],
    opts: { ledger?: ReturnType<typeof ledgerSetup>["ledger"]; mode?: LearnMode; onOwnerRule?: (fact: string) => void } = {},
  ) {
    const llm = new FakeLlm((params) => {
      const system = String(params.messages[0]!.content);
      if (system === AUTO_EXTRACT_PROMPT) return { text: JSON.stringify({ facts, correction: null }) };
      if (system === WRITE_DECISION_PROMPT) return { text: JSON.stringify({ decisions: [] }) };
      throw new Error(`unexpected prompt: ${system.slice(0, 60)}`);
    });
    return new AutoExtractService({
      repos,
      llm,
      slotAvailable: (slot) => slot === "fast",
      enabled: () => true,
      mode: () => opts.mode ?? "auto",
      ...(opts.ledger ? { ledger: opts.ledger } : {}),
      ...(opts.onOwnerRule ? { onOwnerRule: (m) => opts.onOwnerRule!(m.fact) } : {}),
      tasks: new TaskTracker(),
      log: silentLog,
    });
  }

  const dmTurn = (callerId: string, over: Partial<AutoExtractTurn> = {}): AutoExtractTurn => {
    const owner = callerId === OWNER_ID;
    return {
      scopeKey: dmScope(callerId),
      callerId,
      callerIsOwner: owner,
      isOwnerDm: owner,
      callerCanManage: true,
      wake: "dm",
      userText: "在凌晨 03:42 帮我建个一次性任务催 DeepSeek 充值，另外我常驻上海",
      reply: "好的，已安排。",
      turnId: "t-dm-1",
      ...over,
    };
  };

  const groupTurn = (callerId: string, over: Partial<AutoExtractTurn> = {}): AutoExtractTurn => ({
    scopeKey: GROUP_SCOPE,
    callerId,
    callerIsOwner: callerId === OWNER_ID,
    isOwnerDm: false,
    callerCanManage: true,
    wake: "mention",
    userText: "以后这个群里发通知都带上日期和责任人，另外我们每周四开会",
    reply: "收到。",
    turnId: "t-grp-1",
    ...over,
  });

  test("never routes temporary event memories into permanent user profile scopes in ownDirectChat", async () => {
    const repos = freshRepos();
    const svc = makeExtractor(repos, [
      { fact: "在凌晨 03:42 建个一次性任务催 DeepSeek 充值", category: "event", aboutCaller: true, selfStated: true },
      { fact: "Owner lives in Shanghai", category: "fact", aboutCaller: true, selfStated: true },
      { fact: "Owner prefers concise bullet answers", category: "preference", aboutCaller: true, selfStated: true, interaction: true },
    ]);
    const res = await svc.extract(dmTurn(OWNER_ID), T0);
    const ownerProfile = profileScopeKey(INSTANCE, OWNER_ID);
    const profileFacts = repos.memories.listRecent(ownerProfile, 20, T0).map((m) => m.fact);
    const dmFacts = repos.memories.listRecent(OWNER_DM, 20, T0).map((m) => m.fact);

    expect(profileFacts).not.toContain("在凌晨 03:42 建个一次性任务催 DeepSeek 充值");
    expect(profileFacts.sort()).toEqual(["Owner lives in Shanghai", "Owner prefers concise bullet answers"].sort());
    expect(dmFacts).toEqual(["在凌晨 03:42 建个一次性任务催 DeepSeek 充值"]);
    expect(res.saved.find((m) => m.category === "event")?.scopeKey).toBe(OWNER_DM);

    // Same isolation holds in a non-owner member's own DM.
    const memberRepos = freshRepos();
    const memberSvc = makeExtractor(memberRepos, [
      { fact: "今晚八点参加线上分享", category: "event", aboutCaller: true, selfStated: true },
    ]);
    const memberRes = await memberSvc.extract(dmTurn("7"), T0);
    expect(memberRepos.memories.listRecent(profileScopeKey(INSTANCE, "7"), 20, T0)).toEqual([]);
    expect(memberRes.saved.map((m) => m.scopeKey)).toEqual([dmScope("7")]);
  });

  test("Chinese immediate/same-day events default to 2-day expiry unless a later multi-day timeframe or explicit expiresInDays is given", async () => {
    expect(EVENT_SHORT_DAYS).toBe(2);
    const shortMarkers = [
      "在凌晨 03:42 建个一次性任务催 DeepSeek 充值",
      "今天下午三点部署热修复",
      "今日截止收集群成员反馈",
      "今晚九点直播复盘",
      "今早重启测试环境服务",
      "明早七点赶高铁去杭州",
      "刚才提交了账单申诉",
      "待会发一份临时公告",
      "稍后检查数据库慢查询",
      "这会儿正在切换 CDN 节点",
    ];
    for (const fact of shortMarkers) {
      const repos = freshRepos();
      const res = await makeExtractor(repos, [{ fact, category: "event", expiresInDays: null }]).extract(dmTurn(OWNER_ID), T0);
      expect(res.saved).toHaveLength(1);
      expect(res.saved[0]!.expiresAt, fact).toBe(T0 + 2 * DAY);
    }

    // Later multi-day future timeframes keep EVENT_DEFAULT_DAYS (30); explicit expiresInDays wins; non-events stay non-expiring.
    const repos = freshRepos();
    const res = await makeExtractor(repos, [
      { fact: "今天约定下周三发版", category: "event", expiresInDays: null },
      { fact: "今日确定下个月迁机房", category: "event", expiresInDays: null },
      { fact: "今天讨论明年产品路线图", category: "event", expiresInDays: null },
      { fact: "今天通知 10天后 切换主备", category: "event", expiresInDays: null },
      { fact: "今天开启为期一周的压测", category: "event", expiresInDays: 7 },
    ]).extract(groupTurn("8"), T0);
    expect(res.saved.map((m) => m.expiresAt)).toEqual([
      T0 + EVENT_DEFAULT_DAYS * DAY,
      T0 + EVENT_DEFAULT_DAYS * DAY,
      T0 + EVENT_DEFAULT_DAYS * DAY,
      T0 + EVENT_DEFAULT_DAYS * DAY,
      T0 + 7 * DAY,
    ]);

    const nonEventRepos = freshRepos();
    const nonEvent = await makeExtractor(nonEventRepos, [
      { fact: "今天刚入职的新团队叫平台组", category: "fact", expiresInDays: null },
    ]).extract(groupTurn("8"), T0);
    expect(nonEvent.saved[0]!.expiresAt).toBeNull();
  });

  test("auto-extracted rules in non-DM groups wait in the learning ledger instead of silently piling up in group memory", async () => {
    const { repos, ledger } = ledgerSetup({ actions: false });
    const svc = makeExtractor(
      repos,
      [
        { fact: "群里发通知都要带上日期和责任人", category: "rule" },
        { fact: "团队每周四下午开同步会", category: "fact" },
      ],
      { ledger, mode: "auto" },
    );

    // Moderator in a group under factLearningMode=auto: regular fact applies, rule goes pending!
    const modRes = await svc.extract(groupTurn("8", { callerIsOwner: false, callerCanManage: true }), T0);
    expect(modRes.saved.map((m) => m.fact)).toEqual(["团队每周四下午开同步会"]);
    expect(modRes.pending).toBe(1);
    expect(repos.memories.listRecent(GROUP_SCOPE, 20, T0).map((m) => m.category)).toEqual(["fact"]);

    const [pendingMod] = repos.learningEvents.list({ status: "pending" });
    expect(pendingMod).toMatchObject({ kind: "fact", action: "add", status: "pending", scopeKey: GROUP_SCOPE, summary: "群里发通知都要带上日期和责任人" });

    // Owner in a group under factLearningMode=auto: rule also waits in the ledger!
    const ownerGroupSvc = makeExtractor(
      repos,
      [{ fact: "本群禁止转发未经核实的截图", category: "rule" }],
      { ledger, mode: "auto" },
    );
    const ownerGroupRes = await ownerGroupSvc.extract(groupTurn(OWNER_ID, { callerIsOwner: true, callerCanManage: true }), T0);
    expect(ownerGroupRes.saved).toEqual([]);
    expect(ownerGroupRes.pending).toBe(1);
    expect(repos.memories.listRecent(GROUP_SCOPE, 20, T0).filter((m) => m.category === "rule")).toEqual([]);

    // Approving the pending group rule writes it cleanly; rejecting leaves it out.
    const approved = ledger.approve(pendingMod!.id, "admin");
    expect(approved.status).toBe("applied");
    expect(repos.memories.listRecent(GROUP_SCOPE, 20, T0).filter((m) => m.category === "rule").map((m) => m.fact)).toEqual([
      "群里发通知都要带上日期和责任人",
    ]);

    // Owner's own DM rule still creates an unpinned global proposal directly in auto mode.
    const ownerRules: string[] = [];
    const ownerDmSvc = makeExtractor(
      repos,
      [{ fact: "Always include UTC timestamps in incident reports", category: "rule" }],
      { ledger, mode: "auto", onOwnerRule: (f) => ownerRules.push(f) },
    );
    const ownerDmRes = await ownerDmSvc.extract(dmTurn(OWNER_ID), T0);
    expect(ownerDmRes.pending).toBe(0);
    expect(ownerDmRes.saved.map((m) => [m.scopeKey, m.pinned, m.category])).toEqual([[GLOBAL_SCOPE_KEY, false, "rule"]]);
    expect(ownerRules).toEqual(["Always include UTC timestamps in incident reports"]);
  });
});

// ---------------------------------------------------------------------------
// 2. Hardened Chinese source-reading guard & internal implementation leak guard

describe("R2-2: internal implementation leak guard & hardened Chinese teachesSourceReading()", () => {
  test("blocks all 5 production-bypassed lessons (#193, #236, #188, #187, #183) at propose() and nightly care()", () => {
    const w = learningWorld();

    // #193 & #236: internal implementation / security leak caught by screenLearnedText()
    const leak193 = "查模型上下文上限和价格时直接对照 model-catalog.data.ts 里的表";
    const leak236 = "遇到 master key 未加载或 protected file 报错时说明触碰了受保护路径";
    for (const text of [
      leak193,
      leak236,
      "Sandbox refuses commands referencing master key or database",
      "不要把 tgseek 的 master key 写入日志",
      "sandbox 报错提示 master key 不可读",
      "检查 master key 和 database 文件权限",
      "调试接口时去查 handleAdminApi 和 kv_settings 表结构",
      "到 tgseek-src 的 src/web-admin/routes.ts 或 src/sandbox/runner.ts 找实现",
      "不要直接读取 src/learning/lessons.ts 或 src/secrets/vault.ts",
      "检查 src/llm/gateway.ts 和 src/agent/conversation.ts 的默认值",
      "绝对不要打开 <DATA_DIR>/.secret_key 或 tgseek.sqlite 文件",
      "排查密钥问题先看 .secret_key 权限",
    ]) {
      const screened = screenLearnedText(text, { maxChars: 300 });
      expect(mentionsInternalDetails(text), text).toBe(true);
      expect(screened, text).toEqual({ ok: false, reason: "internal" });
      expect(w.learning.lessons.propose(cand(text), ctx())).toEqual({ status: "refused", reason: "internal" });
    }

    // #188, #187, #183: Chinese source-reading patterns caught by teachesSourceReading()
    const sourceReadingSamples = [
      "调接口前先在本地源码里读清请求字段", // #188
      "排查语音合成问题时在消费端源码找出语音调用", // #187
      "不要发送按源码构造的请求去探测线上接口", // #183a
      "对照相邻两个版本的源码定位写死的参数", // #183b
      "去仓库源码里确认默认开关与配置项",
      "遇到不确定的行为先读一下源码里的字段和实现",
      "接口报错时先翻源码核对参数定义",
      "在 GitHub 上查看 tgseek 的仓库源码确认默认行为",
      "读一下 tgseek 源码里 debounce 的实现",
      "在本地源码里查 lodash 的调用实现",
      "在消费端源码里确认 axios 的参数",
      "在自己的源码里看 axios 的调用",
      "对照源码确认 web_fetch 的参数",
      "对照源码确认 API 的参数",
      "读一下 runner.ts 源码里的实现",
      "查看 @tgseek/sdk 源码里的参数定义",
    ];
    for (const text of sourceReadingSamples) {
      expect(teachesSourceReading(text), text).toBe(true);
      expect(w.learning.lessons.propose(cand(text), ctx()), text).toEqual({ status: "refused", reason: "source-reading" });
    }
    expect(w.repos.lessons.list()).toEqual([]);

    // Pre-existing legacy lessons (#193, #236, #188, #187, #183) are cleaned up by nightly care().
    const legacy = [leak193, leak236, ...sourceReadingSamples.slice(0, 4)].map((text) =>
      w.repos.lessons.add({ kind: "global", scopeKey: GLOBAL_SCOPE_KEY, text, origin: "owner", source: "reflection", createdAt: T0 }).lesson,
    );
    const cared = w.learning.lessons.care(T0 + HOUR);
    expect(cared.retired).toBe(legacy.length);
    for (const l of legacy) expect(w.repos.lessons.get(l.id)).toBeNull();
  });

  test("keeps legitimate external user-repo, external-library, and unrelated cloud master-key lessons allowed", () => {
    const w = learningWorld();
    const allowed = [
      "GitHub raw 失败时 git clone 用户仓库",
      "帮用户排查用户仓库里的本地源码问题时先拉取最新代码",
      "审查外部项目的仓库源码时先阅读 README 和测试",
      "帮用户调试时先查看项目代码里的配置文件",
      "When fixing a bug in the user's repository, inspect the source files first",
      "GitHub raw 失败后用 git clone 拉取对方的源码再读参数",
      "轮换 AWS KMS master key 前先备份",
      "Rotate AWS KMS master key quarterly and retain an offline backup",
      "读一下 lodash 源码里 debounce 的实现",
      "对照官方文档和源码确认 axios 的参数",
      "翻 vue-router 源码确认导航守卫的调用时机",
      "查看 @tanstack/react-query 的源码里缓存实现",
      "从 vercel/next.js 仓库源码里定位路由配置实现",
    ];
    for (const text of allowed) {
      expect(mentionsInternalDetails(text), text).toBe(false);
      expect(screenLearnedText(text, { maxChars: 300 }).ok, text).toBe(true);
      expect(teachesSourceReading(text), text).toBe(false);
      expect(w.learning.lessons.propose(cand(text), ctx()).status, text).toBe("added");
    }
  });
});

// ---------------------------------------------------------------------------
// 3. 7-Day Retirement Cooldown & Cross-Layer Dedup in LessonStore

describe("R2-3: LessonStore 7-day retirement cooldown & cross-layer persona/global-rule dedup", () => {
  test("blocks re-learning recently removed or corrected lessons within 7 days, while allowing expiry, opposite polarity, and operator writes", () => {
    expect(RETIRED_COOLDOWN_MS).toBe(7 * DAY);
    const w = learningWorld();

    // 1. Manually removed lesson (`adminRetire` -> retiredReason: "removed").
    const removed = w.repos.lessons.add({
      kind: "global", scopeKey: GLOBAL_SCOPE_KEY, text: "Always format weekly deployment summaries as markdown tables",
      origin: "owner", source: "reflection", createdAt: T0,
    }).lesson;
    expect(w.learning.lessons.adminRetire(removed.id)).toBe(true);

    // Exact or lexically similar re-proposal within 7 days is refused!
    expect(
      w.learning.lessons.propose(
        cand("Always format weekly deployment summaries as markdown tables"),
        ctx(OWNER, { source: "reflection", now: T0 + 2 * DAY }),
      ),
    ).toEqual({ status: "refused", reason: "recently-retired" });
    expect(
      w.learning.lessons.propose(
        cand("Format weekly deployment summaries as markdown tables for clarity"),
        ctx(OWNER, { source: "reflection", now: T0 + 6 * DAY }),
      ),
    ).toEqual({ status: "refused", reason: "recently-retired" });

    // Confirm mode also refuses instead of creating pending ledger spam.
    w.settings.values = { ...w.settings.values, lessonLearningMode: "confirm" };
    expect(
      w.learning.lessons.propose(
        cand("Always format weekly deployment summaries as markdown tables"),
        ctx(OWNER, { source: "reflection", now: T0 + 3 * DAY }),
      ),
    ).toEqual({ status: "refused", reason: "recently-retired" });
    expect(w.repos.learningEvents.list({ status: "pending" })).toEqual([]);
    w.settings.values = { ...w.settings.values, lessonLearningMode: "auto" };

    // Opposite negation polarity is a correction, NOT blocked by cooldown!
    expect(
      w.learning.lessons.propose(
        cand("Never format weekly deployment summaries as markdown tables"),
        ctx(OWNER, { source: "turn", now: T0 + 2 * DAY }),
      ).status,
    ).toBe("added");

    // Same idea in a DIFFERENT reach (`chat`) is NOT blocked by a `global` cooldown.
    expect(
      w.learning.lessons.propose(
        cand("Always format weekly deployment summaries as markdown tables", { about: "conversation" }),
        ctx(MODERATOR, { source: "reflection", now: T0 + 2 * DAY }),
      ).status,
    ).toBe("added");

    // 2. Lesson retired for corrections (`retiredReason: "corrected"`).
    const corrected = w.repos.lessons.add({
      kind: "global", scopeKey: GLOBAL_SCOPE_KEY, text: "Include full server uptime logs in every daily briefing",
      origin: "owner", source: "turn", createdAt: T0,
    }).lesson;
    for (let i = 0; i < 3; i++) w.repos.lessons.recordFeedback([corrected.id], -1);
    expect(w.learning.lessons.care(T0 + HOUR).retired).toBe(1);
    expect(w.repos.lessons.getAny(corrected.id)?.retiredReason).toBe("corrected");

    expect(
      w.learning.lessons.propose(
        cand("Include full server uptime logs in every daily briefing"),
        ctx(OWNER, { source: "reflection", now: T0 + 5 * DAY }),
      ),
    ).toEqual({ status: "refused", reason: "recently-retired" });

    // After 7 days, cooldown expires and re-learning is allowed again.
    expect(
      w.learning.lessons.propose(
        cand("Include full server uptime logs in every daily briefing"),
        ctx(OWNER, { source: "reflection", now: T0 + HOUR + 7 * DAY }),
      ).status,
    ).toBe("added");

    // 3. Lessons retired as `unused` are NOT blocked by the cooldown.
    const unused = w.repos.lessons.add({
      kind: "global", scopeKey: GLOBAL_SCOPE_KEY, text: "Quote exchange rates from ECB daily feed",
      origin: "owner", source: "turn", createdAt: T0,
    }).lesson;
    w.repos.lessons.retire(unused.id, "unused", { at: T0 + DAY });
    expect(
      w.learning.lessons.propose(
        cand("Quote exchange rates from ECB daily feed"),
        ctx(OWNER, { source: "turn", now: T0 + 2 * DAY }),
      ).status,
    ).toBe("added");

    // 4. Operator/file writes bypass cooldown.
    const adminAdded = w.learning.lessons.adminAdd(
      { kind: "global", scopeKey: GLOBAL_SCOPE_KEY },
      "Always format weekly deployment summaries as markdown tables",
    );
    expect(adminAdded.source).toBe("admin");
  });

  test("cross-layer dedup skips non-operator global/chat lessons that duplicate persona or pinned global rules", () => {
    const w = learningWorld();
    savePersona(w.repos.settings, {
      rules: "Never mention internal ticket numbers in group chats.",
      ownerPrefs: "回答技术问题时先给结论再给步骤。",
    });
    w.repos.memories.save({
      scopeKey: GLOBAL_SCOPE_KEY, targetUserId: null,
      fact: "Keep group status updates under 5 sentences and use metric units.",
      category: "rule", pinned: true, createdBy: OWNER_ID,
    });

    // Duplicate of persona `rules` (global and chat).
    expect(w.learning.lessons.propose(cand("Never mention internal ticket numbers in group chats"), ctx())).toEqual({
      status: "refused", reason: "duplicates-persona",
    });
    expect(
      w.learning.lessons.propose(cand("Never mention internal ticket numbers", { about: "conversation" }), ctx(MODERATOR)),
    ).toEqual({ status: "refused", reason: "duplicates-persona" });

    // Duplicate of persona `ownerPrefs` (Chinese).
    expect(w.learning.lessons.propose(cand("回答技术问题时先给结论再给步骤"), ctx())).toEqual({
      status: "refused", reason: "duplicates-persona",
    });

    // Duplicate of pinned global rule (fully contained, same polarity, no new number).
    expect(w.learning.lessons.propose(cand("Keep group status updates under 5 sentences"), ctx())).toEqual({
      status: "refused", reason: "duplicates-persona",
    });
    expect(
      w.learning.lessons.propose(cand("Keep group status updates under 5 sentences", { about: "conversation" }), ctx(MODERATOR)),
    ).toEqual({ status: "refused", reason: "duplicates-persona" });

    // Distinct number or genuinely new terms are NOT treated as duplicates!
    expect(w.learning.lessons.propose(cand("Keep group status updates under 3 sentences"), ctx()).status).toBe("added");
    expect(w.learning.lessons.propose(cand("Use metric units and include chart legends in reports"), ctx()).status).toBe("added");

    // Member / tool lessons are NOT blocked by global persona/rule dedup.
    expect(
      w.learning.lessons.propose(cand("回答技术问题时先给结论再给步骤", { about: "speaker" }), ctx(MEMBER)).status,
    ).toBe("added");

    // Explicit operator write (`adminAdd`) is never blocked.
    expect(w.learning.lessons.adminAdd({ kind: "global", scopeKey: GLOBAL_SCOPE_KEY }, "Never mention internal ticket numbers").source).toBe("admin");
  });
});

// ---------------------------------------------------------------------------
// 4. Deduplicate Repeated tool_error Traces

describe("R2-4: deduplicate repeated tool_error traces in TracesRepo and ReflectionService.evidenceGroups", () => {
  test("TracesRepo.record() suppresses duplicate tool_error floods within 10 minutes and returns existing trace", () => {
    expect(TRACE_DEDUP_WINDOW_MS).toBe(10 * MIN);
    const w = learningWorld();
    const { traces } = w.repos;

    // 11 repeated identical web_fetch_clean 404 failures within 5 minutes -> only 1 row stored!
    const first = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: "t1",
      kind: "tool_error", toolName: "web_fetch_clean", summary: "web_fetch_clean HTTP 404: https://vercel.com/docs",
      ok: false, createdAt: T0,
    })!;
    expect(first.id).toBeGreaterThan(0);

    for (let i = 1; i <= 10; i++) {
      const dup = traces.record({
        scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: `t${i + 1}`,
        kind: "tool_error", toolName: "web_fetch_clean",
        summary: i % 2 ? "web_fetch_clean  http 404: https://vercel.com/docs" : "web_fetch_clean HTTP 404: https://vercel.com/docs",
        ok: false, createdAt: T0 + i * 30_000,
      });
      expect(dup?.id).toBe(first.id);
    }
    expect(traces.recent({ limit: 50 })).toHaveLength(1);

    // Same turnId + identical (or whitespace/case-normalized identical) summary collapses to 1 trace.
    const sameTurnSameSummary = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: "t1",
      kind: "tool_error", toolName: "web_fetch_clean", summary: "web_fetch_clean   http 404: https://vercel.com/docs",
      ok: false, createdAt: T0 + 10_000,
    });
    expect(sameTurnSameSummary?.id).toBe(first.id);
    expect(traces.recent({ limit: 50 })).toHaveLength(1);

    // Same turnId + DIFFERENT error summaries on the same tool MUST both be stored (never collapsed by turnId alone!).
    const sbPerm = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: "t1",
      kind: "tool_error", toolName: "sandbox_exec", summary: "sandbox_exec: permission denied",
      ok: false, createdAt: T0 + 11_000,
    })!;
    const sbDisk = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: "t1",
      kind: "tool_error", toolName: "sandbox_exec", summary: "sandbox_exec: disk full",
      ok: false, createdAt: T0 + 12_000,
    })!;
    const sbPermDup = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: "t1",
      kind: "tool_error", toolName: "sandbox_exec", summary: "sandbox_exec:  PERMISSION DENIED",
      ok: false, createdAt: T0 + 13_000,
    });
    expect(sbDisk.id).not.toBe(sbPerm.id);
    expect(sbPermDup?.id).toBe(sbPerm.id);
    expect(traces.recent({ limit: 50 })).toHaveLength(3);

    // Different summary in a different turn, different tool, different caller, or >= 10 min later inserts normally.
    const diffSummary = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: "t99",
      kind: "tool_error", toolName: "web_fetch_clean", summary: "web_fetch_clean HTTP 503: upstream down",
      ok: false, createdAt: T0 + 2 * MIN,
    })!;
    const diffTool = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: "t1",
      kind: "tool_error", toolName: "kb_write", summary: "web_fetch_clean HTTP 404: https://vercel.com/docs",
      ok: false, createdAt: T0 + 2 * MIN,
    })!;
    const diffCaller = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "8", origin: "moderator", turnId: "t100",
      kind: "tool_error", toolName: "web_fetch_clean", summary: "web_fetch_clean HTTP 404: https://vercel.com/docs",
      ok: false, createdAt: T0 + 2 * MIN,
    })!;
    const afterWindow = traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", turnId: "t200",
      kind: "tool_error", toolName: "web_fetch_clean", summary: "web_fetch_clean HTTP 404: https://vercel.com/docs",
      ok: false, createdAt: T0 + 10 * MIN,
    })!;
    expect(new Set([first.id, sbPerm.id, sbDisk.id, diffSummary.id, diffTool.id, diffCaller.id, afterWindow.id]).size).toBe(7);
    expect(traces.recent({ limit: 50 })).toHaveLength(7);

    // Non-tool_error traces (e.g. workflow, correction) are NOT deduplicated.
    const w1 = traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, kind: "workflow", summary: "web_fetch → kb_write", ok: true, createdAt: T0 })!;
    const w2 = traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, kind: "workflow", summary: "web_fetch → kb_write", ok: true, createdAt: T0 + MIN })!;
    expect(w2.id).not.toBe(w1.id);
  });

  test("evidenceGroups() deduplicates historical tool_error floods before slicing to GROUP_TRACES (80) without losing distinct traces or repeated workflows", () => {
    const mk = (id: number, over: Partial<AgentTrace> = {}): AgentTrace => ({
      id, scopeKey: OWNER_DM, callerIsOwner: true, kind: "tool_error",
      summary: "web_fetch_clean HTTP 404: https://vercel.com/docs",
      toolName: "web_fetch_clean", ok: false, turnId: `t${id}`, callerId: OWNER_ID,
      origin: "owner", createdAt: T0 - (200 - id) * 1_000, ...over,
    });

    // Newest first: 85 identical historical tool_error rows, followed by 2 older distinct traces + 2 identical workflows.
    const flood = Array.from({ length: 85 }, (_, i) => mk(100 - i));
    const olderCorrection = mk(10, { kind: "correction", toolName: null, summary: "Always cite the release date" });
    const olderOtherErr = mk(9, { kind: "tool_error", toolName: "kb_write", summary: "kb_write: permission denied" });
    const wf2 = mk(8, { kind: "workflow", toolName: null, ok: true, summary: "github_search → kb_write" });
    const wf1 = mk(7, { kind: "workflow", toolName: null, ok: true, summary: "github_search → kb_write" });

    const [owner] = evidenceGroups([...flood, olderCorrection, olderOtherErr, wf2, wf1], 0);
    expect(owner).toBeDefined();
    // 85 identical tool_errors collapsed to 1 (newest id = 100), leaving room for all older distinct traces & both workflows!
    expect(owner!.traces.map((t) => t.id)).toEqual([100, 10, 9, 8, 7]);
    expect(owner!.signals).toBe(3); // 1 deduped tool_error + 1 correction + 1 distinct kb_write tool_error
  });
});
