/**
 * Chat notices are worded for whoever reads them (roadmap PR-2): a
 * conversation set to English gets English text, a conversation without a
 * locale follows the installation's default, and stored records use the
 * default. The zh-CN wording itself is covered by the tests of each feature.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { runConversationTurn } from "../src/agent/conversation";
import type { NewLearningEvent } from "../src/db/repo/learning-events";
import { DigestService } from "../src/features/digest";
import { encodeVerifyAction, VerificationService } from "../src/features/verify";
import { generateLocalQuestion, VerifyPool } from "../src/features/verify-pool";
import { ActionTokenStore } from "../src/format/action-tokens";
import { errorText, render, setDefaultLocale } from "../src/i18n";
import { proposeOwnerRule, registerRuleProposalActions } from "../src/memory/proposals";
import { hiddenMarker, isHiddenMarker, PrivacyGuard } from "../src/privacy";
import { SkillManager } from "../src/skills/manager";
import { buildExport } from "../src/tools/chats";
import { FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, OWNER_DM, OWNER_ID, PLATFORM, silentLog } from "./helpers";
import { buttonsOf, closeAll, flush, ledgerSetup, newRepos, press } from "./learning-helpers";

/** Han, kana, Hangul, CJK punctuation and full-width forms (as in the i18n lint). */
const CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const TZ = "Asia/Shanghai";
const NOW = Date.parse("2026-12-07T14:00:00Z"); // 22:00 local

afterEach(() => {
  setDefaultLocale("zh-CN");
  closeAll();
});

function englishGroup(repos = freshRepos()) {
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Test group" });
  repos.settings.updateChatConfig(GROUP_SCOPE, { locale: "en" });
  return repos;
}

function englishOwnerDm(repos: ReturnType<typeof freshRepos>) {
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "Owner" });
  repos.settings.updateChatConfig(OWNER_DM, { locale: "en" });
}

describe("join verification", () => {
  function setup(repos = englishGroup()) {
    const { port, fake } = makePort(repos);
    const pool = new VerifyPool(new FakeLlm(() => ({ text: "" })), () => "s", silentLog);
    pool.stop(); // local questions only
    const svc = new VerificationService(repos, port, pool, silentLog);
    const answer = async (idx: number) => {
      await svc.handleAnswer({ instanceId: INSTANCE, actionId: "cb", fromId: "77", data: encodeVerifyAction(GROUP_ID, "77", idx) });
      return fake.callsOf("answerAction").at(-1)!.args;
    };
    return { repos, fake, svc, answer };
  }

  test("a group set to English gets the quiz, its question and the answers in English", async () => {
    const { repos, fake, svc, answer } = setup();
    await svc.startMemberVerification({ instanceId: INSTANCE, chatId: GROUP_ID, title: "Test group" }, { id: "77", name: "Newcomer" });
    const prompt = fake.sent[0]!;
    expect(prompt.text).toStartWith("👋 Welcome,");
    expect(prompt.text).toContain("<b>");
    expect(prompt.text).not.toMatch(CJK);
    expect(prompt.opts!.buttons!.flat().map((b) => b.text).join(" ")).not.toMatch(CJK);
    const pending = repos.verifications.get(GROUP_SCOPE, "77")!;
    expect(await answer((pending.correctIdx + 1) % 4)).toEqual(["cb", "❌ Wrong answer. 1 try left", true]);
  });

  test("a group without a locale follows the installation's default", async () => {
    const repos = freshRepos();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "测试群" });
    const { fake, svc } = setup(repos);
    setDefaultLocale("en");
    await svc.startMemberVerification({ instanceId: INSTANCE, chatId: GROUP_ID, title: "测试群" }, { id: "77", name: "x" });
    expect(fake.sent[0]!.text).toStartWith("👋 Welcome,");
  });

  test("the English question bank: four distinct options, weekdays computed right", () => {
    const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
    const offsets: Record<string, number> = { "the day before yesterday": -2, yesterday: -1, today: 0, tomorrow: 1, "the day after tomorrow": 2 };
    let weekdays = 0;
    for (let i = 0; i < 3000; i++) {
      const q = generateLocalQuestion("en");
      expect(new Set(q.options).size).toBe(4);
      expect(`${q.question} ${q.options.join(" ")}`).not.toMatch(CJK);
      const m = /^If (.+?) (?:was|is) (\w+day), what day (?:was (.+)|is it (today)|will (.+) be)\?$/.exec(q.question);
      if (!m) continue;
      const given = days.indexOf(m[2]!);
      const asked = m[3] ?? m[4] ?? m[5]!;
      const expected = (((given - offsets[m[1]!]! + offsets[asked]!) % 7) + 7) % 7;
      expect(q.options[q.answerIndex]).toBe(days[expected]);
      weekdays++;
    }
    expect(weekdays).toBeGreaterThan(50);
  });
});

describe("digests", () => {
  function seed(repos: ReturnType<typeof freshRepos>, count: number) {
    for (let i = 1; i <= count; i++) {
      repos.messages.upsert({
        scopeKey: GROUP_SCOPE, messageId: String(i), senderId: String(i % 3), senderName: `user${i % 3}`, replyToId: null, kind: "text",
        content: `message ${i}`, createdAt: NOW - (count - i) * 60_000,
      });
    }
    return repos;
  }

  test("the header the code writes follows the chat's locale", async () => {
    const repos = seed(englishGroup(), 10);
    const llm = new FakeLlm(() => ({ text: "• summary" }));
    const daily = await new DigestService(repos, llm, TZ, silentLog).generate({ sourceScopeKey: GROUP_SCOPE, hours: 24, sessionKey: "s", now: NOW });
    expect(daily.html).toStartWith("<b>📋 Test group Daily digest · Dec 7</b>\n<i>10 messages · 3 taking part</i>\n\n");
    const weekly = await new DigestService(repos, llm, TZ, silentLog).generate({ sourceScopeKey: GROUP_SCOPE, hours: 168, sessionKey: "s", now: NOW });
    expect(weekly.html).toContain("Weekly digest · Nov 30 – Dec 7");
  });

  test("a skipped digest keeps its reason in the default locale and as a message for any reader", async () => {
    const repos = seed(englishGroup(), 2);
    const r = await new DigestService(repos, new FakeLlm(() => ({ text: "" })), TZ, silentLog).generate({ sourceScopeKey: GROUP_SCOPE, hours: 24, sessionKey: "s", now: NOW });
    expect(r.reason).toBe("这段时间只有 2 条消息，不值得生成摘要");
    expect(render("en", r.reasonMsg!)).toBe("Only 2 messages in this period, not enough for a digest");
  });
});

describe("learning notices", () => {
  const entry = (over: Partial<NewLearningEvent> = {}): NewLearningEvent => ({
    kind: "lesson", action: "add", status: "pending", scopeKey: "global", summary: "Check the release notes first",
    origin: "owner", source: "reflection", evidence: { reason: "corrected twice" }, ...over,
  });

  test("an owner whose direct chat is set to English gets the pending notice and its buttons in English", async () => {
    const repos = newRepos();
    englishOwnerDm(repos);
    const { sent, ledger, actions } = ledgerSetup({ repos });
    ledger.registerActions();
    ledger.record(entry());
    await flush();
    const notice = sent.at(-1)!;
    expect(notice.html).toBe(
      "🧠 I'd like to keep a new lesson (not in effect yet):\n<blockquote>Check the release notes first</blockquote>\nReason: corrected twice\n" +
        "You can also handle it in the console under Agent & RBAC → Learning.",
    );
    const [keep, discard] = buttonsOf(notice);
    expect([keep?.text, discard?.text]).toEqual(["✅ Keep", "🗑 Discard"]);
    await press(actions, discard!.data);
    await flush();
    expect(sent.at(-1)!.html).toBe("🗑 Discarded this lesson.");
  });

  test("notices built by other parts of learning are worded per owner chat", async () => {
    const repos = newRepos();
    const { sent, ledger } = ledgerSetup({ repos });
    await ledger.notice((locale) => (locale === "en" ? "english" : "chinese"));
    englishOwnerDm(repos);
    await ledger.notice((locale) => (locale === "en" ? "english" : "chinese"));
    expect(sent.map((m) => m.html)).toEqual(["chinese", "english"]);
  });

  test("a rule proposal reaches an English direct chat in English", async () => {
    const repos = freshRepos();
    englishOwnerDm(repos);
    const { port, fake } = makePort(repos);
    const actions = new ActionTokenStore({ repo: repos.actionTokens });
    const memory = repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "Reply briefly", createdBy: "system:auto-extract", category: "rule", source: "auto", confidence: 0.7 });
    registerRuleProposalActions({ repos, actions, port });
    await proposeOwnerRule({ repos, actions, port }, OWNER_DM, OWNER_ID, memory);
    const proposal = fake.sent.at(-1)!;
    expect(proposal.text).toStartWith("📝 I noted a global rule from our conversation (not in effect yet):");
    const buttons = proposal.opts!.buttons!.flat() as Array<{ text: string; data: string }>;
    expect(buttons.map((b) => b.text)).toEqual(["📌 Pin it", "🗑 Discard"]);
    await press(actions, buttons[0]!.data);
    expect(fake.sent.at(-1)!.text).toBe("📌 Pinned; it now applies in every conversation: Reply briefly");
  });
});

describe("errors, exports, placeholders and markers", () => {
  test("a skill error carries English for the model and is worded for a reader", () => {
    const repos = freshRepos();
    const skills = new SkillManager({ repo: repos.skills, revisions: repos.skillRevisions, drafts: repos.skillDrafts, log: silentLog });
    let caught: unknown;
    try {
      skills.rejectDraft("00000000-0000-0000-0000-000000000000");
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toBe("Draft not found.");
    expect(errorText(caught, "zh-CN")).toBe("找不到这个草稿。");
    expect(errorText(caught, "en")).toBe("Draft not found.");
  });

  test("an exported chat history is written in the locale of the chat that receives it", () => {
    const repos = freshRepos();
    const chat = repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Team" });
    const message = { scopeKey: GROUP_SCOPE, messageId: "5", senderId: "7", senderName: "Ann", replyToId: null, kind: "text" as const, content: "hi", createdAt: Date.parse("2026-12-07T02:00:00Z") };
    const doc = buildExport("md", chat, [message], () => "Ann", { range: "r", timeZone: TZ, truncated: true, now: NOW, locale: "en" });
    expect(doc.content).toStartWith("# Chat history: Team\n\n- Conversation: Team (chat_id -100123)\n- Time range: r (Asia/Shanghai)\n- Messages: 1 (more than");
    expect(doc.content).toContain("- `10:00` **[Ann]** #5: hi");
    expect(doc.content).not.toMatch(CJK);
  });

  test("a silent turn's status line follows the locale it is given", async () => {
    const silent = new FakeLlm((_p, call) => (call === 0 ? { toolCalls: [{ id: "1", name: "t", argumentsJson: "{}" }] } : { text: "" }));
    const tools = { definitions: () => [{ name: "t", description: "t", parameters: { type: "object" } }], run: async () => ({ content: "ok", isError: false }) };
    const quiet = await runConversationTurn({ llm: silent, log: silentLog }, { sessionKey: "s", locale: "en", messages: [{ role: "user", content: "x" }], tools });
    expect(quiet.reply).toBe("✅ Done.");
  });

  test("stored placeholders and the hidden marker use the installation's default locale", async () => {
    const repos = freshRepos();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "g" });
    const { port } = makePort(repos);
    setDefaultLocale("en");
    const id = await port.sendDocumentBuffer(GROUP_SCOPE, "data.csv", "a,b", "table");
    expect(repos.messages.get(GROUP_SCOPE, id)?.content).toBe("[file data.csv] table");

    const guard = new PrivacyGuard({ isOwnerDm: () => false, log: silentLog, detectPublicIp: false });
    guard.add("203.0.113.45");
    expect(guard.hideServerDetails("at 203.0.113.45")).toBe("at [hidden]");
    expect(hiddenMarker()).toBe("[hidden]");
    expect(isHiddenMarker("[hidden]") && isHiddenMarker("[已隐藏]")).toBe(true);
    expect(isHiddenMarker("hidden")).toBe(false);
  });
});
