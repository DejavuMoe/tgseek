import { describe, expect, test } from "bun:test";
import { decodeCallback, encodeCallback, VerificationService } from "../src/bot/verification";
import {
  cnNumber,
  generateLocalQuestion,
  parseAiQuestion,
  shuffleQuestion,
  VerifyPool,
} from "../src/bot/verify-pool";
import { FakeApi, FakeLlm, freshRepos, GROUP_ID, makePort, silentLog, richText } from "./helpers";

describe("local question bank", () => {
  test("always yields 4 distinct options with a valid answer", () => {
    for (let i = 0; i < 2000; i++) {
      const q = generateLocalQuestion();
      expect(q.options.length).toBe(4);
      expect(new Set(q.options).size).toBe(4);
      expect(q.answerIndex).toBeGreaterThanOrEqual(0);
      expect(q.answerIndex).toBeLessThan(4);
      expect(q.question.length).toBeGreaterThan(4);
    }
  });

  test("answers land in every position", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 200; i++) seen.add(generateLocalQuestion().answerIndex);
    expect(seen.size).toBe(4);
  });

  test("weekday and clock answers are computed correctly", () => {
    const days = "一二三四五六日";
    const offsets: Record<string, number> = { 前天: -2, 昨天: -1, 今天: 0, 明天: 1, 后天: 2 };
    let checked = 0;
    for (let i = 0; i < 3000; i++) {
      const q = generateLocalQuestion();
      const m = /^如果(前天|昨天|今天|明天|后天)是星期(.)，那么(前天|昨天|今天|明天|后天)是星期几？$/.exec(q.question);
      if (!m) continue;
      const given = days.indexOf(m[2] as string);
      const expected = (((given - offsets[m[1] as string]! + offsets[m[3] as string]!) % 7) + 7) % 7;
      expect(q.options[q.answerIndex]).toBe(`星期${days[expected]}`);
      checked++;
    }
    expect(checked).toBeGreaterThan(50);
  });

  test("chinese numerals", () => {
    expect([0, 7, 10, 12, 20, 21, 99].map(cnNumber)).toEqual(["零", "七", "十", "十二", "二十", "二十一", "九十九"]);
  });

  test("shuffle tracks the correct answer", () => {
    const q = { question: "q", options: ["right", "a", "b", "c"], answerIndex: 0, source: "local" as const };
    for (let i = 0; i < 50; i++) {
      const s = shuffleQuestion(q);
      expect(s.options[s.answerIndex]).toBe("right");
    }
  });
});

describe("AI question parsing", () => {
  test("accepts valid JSON, even wrapped in prose", () => {
    const q = parseAiQuestion('好的：```json\n{"question":"把冰放在太阳下会怎样？","options":["融化","变大","结冰","发光"],"answerIndex":0}\n```');
    expect(q?.options).toEqual(["融化", "变大", "结冰", "发光"]);
    expect(q?.source).toBe("ai");
  });

  test("rejects malformed questions", () => {
    expect(parseAiQuestion("no json")).toBeNull();
    expect(parseAiQuestion('{"question":"短","options":["a","b","c","d"],"answerIndex":0}')).toBeNull();
    expect(parseAiQuestion('{"question":"一个正常的题目吗","options":["a","a","c","d"],"answerIndex":0}')).toBeNull();
    expect(parseAiQuestion('{"question":"一个正常的题目吗","options":["a","b","c"],"answerIndex":0}')).toBeNull();
    expect(parseAiQuestion('{"question":"一个正常的题目吗","options":["a","b","c","d"],"answerIndex":4}')).toBeNull();
  });
});

describe("verify pool (§7.2)", () => {
  test("take() never waits for the model", async () => {
    const hanging = new FakeLlm(() => new Promise(() => undefined));
    const pool = new VerifyPool(hanging, () => "s", silentLog);
    const started = performance.now();
    for (let i = 0; i < 50; i++) pool.take();
    expect(performance.now() - started).toBeLessThan(50);
    // Single-flight: a raid of 50 joins triggers exactly one upstream request.
    expect(hanging.calls.length).toBe(1);
    pool.stop();
  });

  test("refills to capacity with AI questions", async () => {
    let n = 0;
    const llm = new FakeLlm(() => ({
      text: JSON.stringify({ question: `第${n++}道测试题目内容`, options: ["甲", "乙", "丙", "丁"], answerIndex: 1 }),
    }));
    const pool = new VerifyPool(llm, () => "s", silentLog, 2);
    pool.refill();
    for (let i = 0; i < 100 && pool.size < 2; i++) await Bun.sleep(50);
    expect(pool.size).toBe(2);
    expect(llm.calls[0]?.slot).toBe("guard");
    expect(llm.calls[0]?.jsonMode).toBe(true);
    const q = pool.take();
    expect(q.source).toBe("ai");
    expect(q.options[q.answerIndex]).toBe("乙");
    pool.stop();
  }, 10_000);

  test("a model that repeats itself cannot spin on the quota", async () => {
    const llm = new FakeLlm(() => ({
      text: JSON.stringify({ question: "永远是同一道测试题目", options: ["甲", "乙", "丙", "丁"], answerIndex: 0 }),
    }));
    const pool = new VerifyPool(llm, () => "s", silentLog, 2);
    pool.refill();
    for (let i = 0; i < 200 && llm.calls.length < 4; i++) await Bun.sleep(50);
    await Bun.sleep(100);
    pool.refill();
    await Bun.sleep(50);
    expect(llm.calls.length).toBe(4);
    expect(pool.size).toBe(1);
    pool.stop();
  }, 15_000);

  test("backs off after a failure instead of hammering the model", async () => {
    const llm = new FakeLlm(() => {
      throw new Error("down");
    });
    const pool = new VerifyPool(llm, () => "s", silentLog);
    pool.refill();
    await Bun.sleep(20);
    pool.take();
    pool.take();
    await Bun.sleep(20);
    expect(llm.calls.length).toBe(1);
    pool.stop();
  });
});

describe("callback data", () => {
  test("round-trips and stays under 64 bytes", () => {
    const data = encodeCallback(-1001234567890, 7_000_000_000, 3);
    expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
    expect(decodeCallback(data)).toEqual({ chatId: -1001234567890, userId: 7_000_000_000, optionIdx: 3 });
    expect(decodeCallback("vf:x:1:2")).toBeNull();
    expect(decodeCallback("vf:-1:1:9")).toBeNull();
  });
});

describe("verification flows", () => {
  const user = { id: 77, is_bot: false, first_name: "New", last_name: "Comer" };

  function setup() {
    const repos = freshRepos();
    repos.settings.ensureChat(GROUP_ID, "supergroup", "测试群");
    const fake = new FakeApi();
    const { port } = makePort(repos, fake);
    const pool = new VerifyPool(new FakeLlm(() => ({ text: "" })), () => "s", silentLog);
    pool.stop(); // local questions only
    const svc = new VerificationService(repos, port, pool, silentLog);
    return { repos, fake, svc };
  }

  const answer = async (svc: VerificationService, fromId: number, idx: number) =>
    svc.handleAnswer({ id: "cb", fromId, data: encodeCallback(GROUP_ID, user.id, idx) });

  test("mode A: restrict, quiz, bystander click ignored, correct answer restores", async () => {
    const { repos, fake, svc } = setup();
    await svc.startMemberVerification({ id: GROUP_ID, title: "测试群" }, user);
    expect(fake.callsOf("restrictChatMember")[0]?.args[2]).toMatchObject({ can_send_messages: false });
    const pending = repos.verifications.get(GROUP_ID, user.id)!;
    expect(pending.mode).toBe("member");
    const prompt = fake.callsOf("sendRichMessage")[0]!;
    expect(prompt.args[0]).toBe(GROUP_ID);
    expect(richText(prompt.args[1])).toContain("tg://user?id=77");

    await answer(svc, 12345, pending.correctIdx);
    expect(fake.callsOf("answerCallbackQuery").at(-1)?.args[1]).toMatchObject({ text: "这不是你的入群验证题" });
    expect(repos.verifications.get(GROUP_ID, user.id)?.attemptsLeft).toBe(2);

    await answer(svc, user.id, pending.correctIdx);
    expect(repos.verifications.get(GROUP_ID, user.id)).toBeNull();
    expect(fake.callsOf("restrictChatMember").length).toBe(2);
    expect(fake.callsOf("restrictChatMember")[1]?.args[2]).toMatchObject({ can_send_messages: true });
    expect(fake.callsOf("deleteMessage")[0]?.args).toEqual([GROUP_ID, pending.promptMsgId]);
    expect(fake.callsOf("banChatMember").length).toBe(0);
  });

  test("mode A: two wrong answers soft-kick and remove the prompt", async () => {
    const { repos, fake, svc } = setup();
    await svc.startMemberVerification({ id: GROUP_ID, title: "测试群" }, user);
    const pending = repos.verifications.get(GROUP_ID, user.id)!;
    const wrong = (pending.correctIdx + 1) % 4;
    await answer(svc, user.id, wrong);
    expect(repos.verifications.get(GROUP_ID, user.id)?.attemptsLeft).toBe(1);
    await answer(svc, user.id, wrong);
    expect(repos.verifications.get(GROUP_ID, user.id)).toBeNull();
    const ban = fake.callsOf("banChatMember")[0]!;
    expect((ban.args[2] as { until_date: number }).until_date).toBeGreaterThan(Date.now() / 1000);
    expect(fake.callsOf("unbanChatMember").length).toBe(1);
    expect(fake.callsOf("deleteMessage").length).toBe(1);
  });

  test("timeouts are swept and racing completions run once", async () => {
    const { repos, fake, svc } = setup();
    await svc.startMemberVerification({ id: GROUP_ID, title: "测试群" }, user);
    const pending = repos.verifications.get(GROUP_ID, user.id)!;
    const results = await Promise.all([svc.expireDue(pending.expiresAt + 1), svc.expireDue(pending.expiresAt + 1)]);
    expect(results[0] + results[1]).toBe(1);
    expect(fake.callsOf("banChatMember").length).toBe(1);
    await answer(svc, user.id, pending.correctIdx);
    expect(fake.callsOf("answerCallbackQuery").at(-1)?.args[1]).toMatchObject({ text: "这条验证已失效" });
  });

  test("mode B: quiz in private chat, approve on success", async () => {
    const { repos, fake, svc } = setup();
    await svc.startJoinRequestVerification({ id: GROUP_ID, title: "测试群" }, user, 555);
    const prompt = fake.callsOf("sendRichMessage")[0]!;
    expect(prompt.args[0]).toBe(555);
    const pending = repos.verifications.get(GROUP_ID, user.id)!;
    expect(pending.mode).toBe("join_request");
    expect(pending.promptChatId).toBe(555);
    expect(fake.callsOf("restrictChatMember").length).toBe(0);
    await answer(svc, user.id, pending.correctIdx);
    expect(fake.callsOf("approveChatJoinRequest")[0]?.args).toEqual([GROUP_ID, user.id]);
    expect(fake.callsOf("editMessageText")[0]?.args[0]).toBe(555);
  });

  test("mode B: timeout declines the request", async () => {
    const { repos, fake, svc } = setup();
    await svc.startJoinRequestVerification({ id: GROUP_ID, title: "测试群" }, user, 555);
    const pending = repos.verifications.get(GROUP_ID, user.id)!;
    expect(await svc.expireDue(pending.expiresAt + 1)).toBe(1);
    expect(fake.callsOf("declineChatJoinRequest").length).toBe(1);
    expect(richText(fake.callsOf("editMessageText")[0]?.args[2])).toContain("超时");
  });

  test("manual pass and disabled verification", async () => {
    const { repos, fake, svc } = setup();
    await svc.startMemberVerification({ id: GROUP_ID, title: "测试群" }, user);
    expect(await svc.passManually(GROUP_ID, user.id)).toBe(true);
    expect(await svc.passManually(GROUP_ID, user.id)).toBe(false);
    repos.settings.updateChatConfig(GROUP_ID, { verifyEnabled: false });
    const before = fake.calls.length;
    await svc.startMemberVerification({ id: GROUP_ID, title: "测试群" }, { ...user, id: 78 });
    expect(fake.calls.length).toBe(before);
  });

  test("lifts the restriction if the quiz cannot be posted", async () => {
    const { repos, fake, svc } = setup();
    fake.handlers.sendRichMessage = () => {
      throw Object.assign(new Error("Forbidden"), { error_code: 403, description: "Forbidden: not enough rights" });
    };
    await svc.startMemberVerification({ id: GROUP_ID, title: "测试群" }, user);
    expect(repos.verifications.get(GROUP_ID, user.id)).toBeNull();
    expect(fake.callsOf("restrictChatMember").length).toBe(2);
  });
});
