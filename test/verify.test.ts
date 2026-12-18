import { describe, expect, test } from "bun:test";
import { decodeVerifyAction, encodeVerifyAction, VerificationService } from "../src/features/verify";
import { parseJsonAnswer } from "../src/llm/structured";
import { aiQuestionSchema, cnNumber, generateLocalQuestion, type PoolStore, POOL_MAX, RETIRE_AFTER_USES, shuffleQuestion, VerifyPool } from "../src/features/verify-pool";
import { dmScope, FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, PLATFORM, silentLog } from "./helpers";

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
  const schema = aiQuestionSchema("zh-CN");
  test("accepts valid JSON, even wrapped in prose", () => {
    const q = { question: "把冰放在太阳下会怎样？", options: ["融化", "变大", "结冰", "发光"], answerIndex: 0 };
    expect(parseJsonAnswer(`好的：\`\`\`json\n${JSON.stringify(q)}\n\`\`\``, schema)).toMatchObject({ ok: true, value: q });
  });

  test("rejects malformed questions", () => {
    const q = { question: "一个正常的题目吗", options: ["a", "b", "c", "d"], answerIndex: 0 };
    expect(parseJsonAnswer("no json", schema).ok).toBe(false);
    expect(schema.safeParse({ ...q, question: "短" }).success).toBe(false);
    expect(schema.safeParse({ ...q, options: ["a", "a", "c", "d"] }).success).toBe(false);
    expect(schema.safeParse({ ...q, options: ["a", "b", "c"] }).success).toBe(false);
    expect(schema.safeParse({ ...q, answerIndex: 4 }).success).toBe(false);
  });
});

describe("verify pool (§7.2)", () => {
  const fastPool = (llm: FakeLlm, capacity: number, store?: PoolStore, ready?: () => boolean) =>
    new VerifyPool(llm, () => "s", silentLog, capacity, ready, store, Math.random, { minGapMs: 5 });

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
    const pool = fastPool(llm, 2);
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
    const pool = fastPool(llm, 2);
    pool.refill();
    const paused = () => pool.status().some((s) => s.pausedUntil > Date.now());
    for (let i = 0; i < 200 && !paused(); i++) await Bun.sleep(5);
    expect(paused()).toBe(true);
    // One accepted question and six duplicates before the shelf pauses.
    expect(llm.calls).toHaveLength(7);
    pool.refill();
    expect(llm.calls).toHaveLength(7);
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

  const numbered = () => {
    let n = 0;
    return new FakeLlm(() => ({ text: JSON.stringify({ question: `第${n++}道测试题目内容`, options: ["甲", "乙", "丙", "丁"], answerIndex: 1 }) }));
  };
  const memoryStore = () => {
    const box = { json: null as string | null };
    return { box, store: { load: () => box.json, save: (json: string) => { box.json = json; } } };
  };
  const filled = async (pool: VerifyPool, size: number) => {
    for (let i = 0; i < 200 && pool.size < size; i++) await Bun.sleep(25);
    expect(pool.size).toBe(size);
  };

  test("questions an owner asks for count against that owner; topping up on its own does not", async () => {
    const llm = numbered();
    const { box, store } = memoryStore();
    const pool = fastPool(llm, 2, store);
    pool.refill();
    await filled(pool, 2);
    pool.generate("zh-CN", 2, { scopeKey: "main:dm:1", callerKey: "main:1" });
    // What is still owed is stored with the library: a restart does not drop the attribution.
    expect(JSON.stringify(JSON.parse(box.json!).shelves["zh-CN"].owed ?? [])).toContain("main:dm:1");
    await filled(pool, 4);
    await Bun.sleep(30);
    const who = llm.calls.map((call) => JSON.stringify(call).includes("main:dm:1"));
    expect(who).toEqual([false, false, true, true]);
    // A library at its limit writes nothing for the asker.
    const full = new VerifyPool(numbered(), () => "s", silentLog, 200, () => true, memoryStore().store);
    expect(JSON.stringify(full.generate("en", 300, { scopeKey: "main:dm:1" }))).toContain('"target":200');
    full.stop();
    pool.stop();
  }, 20_000);

  test("a full library is asked again without the model, and survives a restart", async () => {
    const llm = numbered();
    const { box, store } = memoryStore();
    const pool = fastPool(llm, 4, store);
    pool.refill();
    await filled(pool, 4);
    const asked = Array.from({ length: 12 }, () => pool.take());
    await Bun.sleep(30);
    // Twelve joins, four questions written: nothing is used up by being asked.
    expect(llm.calls).toHaveLength(4);
    expect(asked.every((q) => q.source === "ai")).toBe(true);
    // Not the same question twice in a row while there are others.
    for (let i = 1; i < asked.length; i++) expect(asked[i]!.question).not.toBe(asked[i - 1]!.question);
    pool.stop();

    const again = new VerifyPool(numbered(), () => "s", silentLog, 4, () => true, { load: () => box.json, save: () => undefined });
    expect(again.size).toBe(4);
    expect(again.take().source).toBe("ai");
    again.stop();
    // A damaged value starts an empty library instead of failing the start.
    const broken = new VerifyPool(numbered(), () => "s", silentLog, 4, () => true, { load: () => '{"v":1,"shelves":{"zh-CN":{"target":0}}}', save: () => undefined });
    expect(broken.size).toBe(0);
    broken.stop();
  }, 15_000);

  test("a question is retired after enough uses and a new one is written", async () => {
    const llm = numbered();
    const pool = fastPool(llm, 2);
    pool.refill();
    await filled(pool, 2);
    for (let i = 0; i < RETIRE_AFTER_USES * 2; i++) pool.take();
    await filled(pool, 2);
    expect(llm.calls.length).toBeGreaterThan(2);
    expect(llm.calls.length).toBeLessThanOrEqual(4);
    pool.stop();
  }, 20_000);

  test("the owner can ask for more questions or have the most used replaced", async () => {
    const llm = numbered();
    const pool = fastPool(llm, 2);
    expect(pool.status().find((s) => s.locale === "zh-CN")?.oldestAt).toBeUndefined();
    const before = Date.now();
    pool.refill();
    await filled(pool, 2);
    // The library says how old it is (DU-93).
    const shelf = pool.status().find((s) => s.locale === "zh-CN")!;
    expect(shelf.oldestAt).toBeGreaterThanOrEqual(before);
    expect(shelf.newestAt).toBeGreaterThanOrEqual(shelf.oldestAt!);
    expect(pool.generate("zh-CN", 2)).toMatchObject({ locale: "zh-CN", size: 2, target: 4 });
    await filled(pool, 4);
    const used = pool.take().question;
    const rotated = pool.rotate("zh-CN", 1);
    expect(rotated).toMatchObject({ removed: 1, size: 3, target: 4 });
    await filled(pool, 4);
    // The one that was asked is the one that went.
    const left = new Set(Array.from({ length: 40 }, () => pool.take().question));
    expect(left.has(used)).toBe(false);
    expect(pool.generate("zh-CN", 500).target).toBe(POOL_MAX);
    expect(pool.status().find((s) => s.locale === "zh-CN")).toMatchObject({ target: POOL_MAX, modelReady: true });
    pool.stop();
  }, 20_000);

  test("a question that was rotated out does not come back, also after a restart", async () => {
    // The model has only three questions and keeps offering them.
    let n = 0;
    const llm = new FakeLlm(() => ({ text: JSON.stringify({ question: `第${n++ % 3}道测试题目内容`, options: ["甲", "乙", "丙", "丁"], answerIndex: 1 }) }));
    const { box, store } = memoryStore();
    const pool = fastPool(llm, 3, store);
    pool.refill();
    await filled(pool, 3);
    expect(pool.rotate("zh-CN", 1)).toMatchObject({ removed: 1, size: 2 });
    await Bun.sleep(400);
    // Nothing new to write: the library stays one short instead of taking the old question back.
    expect(pool.size).toBe(2);
    pool.stop();
    expect(JSON.parse(box.json!).shelves["zh-CN"].retired).toHaveLength(1);
    const again = fastPool(llm, 3, store);
    again.refill();
    await Bun.sleep(400);
    expect(again.size).toBe(2);
    again.stop();
  }, 20_000);

  test("asking for more while the library is being filled is served in the same go", async () => {
    const llm = numbered();
    const pool = fastPool(llm, 3);
    pool.refill();
    expect(pool.size).toBeLessThan(3);
    expect(pool.generate("zh-CN", 2).target).toBe(5);
    await filled(pool, 5);
    pool.stop();
  }, 20_000);

  test("without a model nothing is rotated away", async () => {
    let configured = true;
    const pool = fastPool(numbered(), 2, undefined, () => configured);
    pool.refill();
    await filled(pool, 2);
    configured = false;
    expect(pool.rotate("zh-CN", 2)).toMatchObject({ removed: 0, size: 2 });
    // Asking to rotate a language nobody uses does not start a library for it.
    configured = true;
    expect(pool.rotate("en", 3)).toMatchObject({ removed: 0, size: 0, target: 0 });
    expect(pool.status().map((s) => s.locale)).not.toContain("en");
    // The first request for a new language asks for that many, not for a full library on top.
    expect(pool.status().length).toBeGreaterThan(0);
    expect(pool.generate("en", 1)).toMatchObject({ locale: "en", target: 1 });
    pool.stop();
  }, 10_000);

  test("with no guard model configured it serves local questions and never calls the model", async () => {
    const llm = new FakeLlm(() => ({ text: JSON.stringify({ question: "天空是什么颜色？", options: ["蓝色", "绿色", "红色", "紫色"], answerIndex: 0 }) }));
    let configured = false;
    const pool = new VerifyPool(llm, () => "s", silentLog, 1, () => configured);
    pool.refill();
    expect(pool.take().source).toBe("local");
    await Bun.sleep(20);
    expect(llm.calls).toHaveLength(0);
    // Once a model is configured the next refill uses it, with no backoff to wait out.
    configured = true;
    pool.refill();
    await Bun.sleep(30);
    expect(llm.calls).toHaveLength(1);
    expect(pool.take().source).toBe("ai");
    pool.stop();
  });
});

describe("button payload", () => {
  test("round-trips with opaque string ids and stays compact", () => {
    const data = encodeVerifyAction("-1001234567890", "7000000000", 3);
    expect(data).toBe("vf:-1001234567890:7000000000:3");
    expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
    expect(decodeVerifyAction(data)).toEqual({ chatId: "-1001234567890", userId: "7000000000", optionIdx: 3 });
    expect(decodeVerifyAction(encodeVerifyAction("!room=id.example", "user@host", 0))).toEqual({ chatId: "!room=id.example", userId: "user@host", optionIdx: 0 });
    for (const bad of ["vf:x:1", "vf:-1:1:9", "vf:-1:1:-1", "vf:a b:1:2", "vf::1:2", "vf:1::2", "xx:1:1:2", "vf:1:2:3:4", "vf:1:2:03", ""]) {
      expect(decodeVerifyAction(bad), bad).toBeNull();
    }
  });
});

describe("verification flows", () => {
  const user = { id: "77", name: "New <Comer>" };
  const chat = { instanceId: INSTANCE, chatId: GROUP_ID, title: "测试群" };

  function setup() {
    const repos = freshRepos();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "测试群" });
    const { port, fake } = makePort(repos);
    const pool = new VerifyPool(new FakeLlm(() => ({ text: "" })), () => "s", silentLog);
    pool.stop(); // local questions only
    const svc = new VerificationService(repos, port, pool, silentLog);
    const answer = async (fromId: string, idx: number, chatId = GROUP_ID) => {
      await svc.handleAnswer({ instanceId: INSTANCE, actionId: "cb", fromId, data: encodeVerifyAction(chatId, user.id, idx) });
      return fake.callsOf("answerAction").at(-1)!.args;
    };
    return { repos, fake, svc, answer };
  }

  test("direct join: mute, quiz, a bystander's click is ignored, the right answer restores the member", async () => {
    const { repos, fake, svc, answer } = setup();
    await svc.startMemberVerification(chat, user);
    expect(fake.callsOf("mute")[0]!.args).toEqual([GROUP_ID, user.id, undefined]);
    const pending = repos.verifications.get(GROUP_SCOPE, user.id)!;
    expect(pending).toMatchObject({ mode: "member", attemptsLeft: 2, promptRef: { instanceId: INSTANCE, chatId: GROUP_ID, messageId: "500" } });
    expect(pending.expiresAt).toBeGreaterThan(Date.now() + 100_000);
    const prompt = fake.sent[0]!;
    expect(prompt.chatId).toBe(GROUP_ID);
    expect(prompt.text).toContain("New &lt;Comer&gt;");
    expect(prompt.text).not.toContain("<Comer>");
    const buttons = prompt.opts!.buttons!;
    expect(buttons.map((row) => row.length)).toEqual([2, 2]);
    expect(buttons.flat().map((b) => b.data)).toEqual([0, 1, 2, 3].map((i) => encodeVerifyAction(GROUP_ID, user.id, i)));
    // The quiz is not part of the chat history.
    expect(repos.messages.countByScope(GROUP_SCOPE)).toBe(0);

    expect(await answer("12345", pending.correctIdx)).toEqual(["cb", "这不是你的入群验证题", false]);
    expect(repos.verifications.get(GROUP_SCOPE, user.id)?.attemptsLeft).toBe(2);

    expect(await answer(user.id, pending.correctIdx)).toEqual(["cb", "✅ 验证通过，欢迎！", false]);
    expect(repos.verifications.get(GROUP_SCOPE, user.id)).toBeNull();
    expect(fake.callsOf("unmute").map((c) => c.args)).toEqual([[GROUP_ID, user.id]]);
    expect(fake.callsOf("deleteMessage")[0]!.args).toEqual([GROUP_ID, "500"]);
    expect(fake.callsOf("kick")).toHaveLength(0);
    expect(await answer(user.id, pending.correctIdx)).toEqual(["cb", "这条验证已失效", false]);
  });

  test("direct join: two wrong answers remove the member and the prompt", async () => {
    const { repos, fake, svc, answer } = setup();
    await svc.startMemberVerification(chat, user);
    const pending = repos.verifications.get(GROUP_SCOPE, user.id)!;
    const wrong = (pending.correctIdx + 1) % 4;
    expect(await answer(user.id, wrong)).toEqual(["cb", "❌ 答错了，还剩 1 次机会", true]);
    expect(repos.verifications.get(GROUP_SCOPE, user.id)?.attemptsLeft).toBe(1);
    expect(await answer(user.id, wrong)).toEqual(["cb", "❌ 验证未通过", true]);
    expect(repos.verifications.get(GROUP_SCOPE, user.id)).toBeNull();
    expect(fake.callsOf("kick").map((c) => c.args)).toEqual([[GROUP_ID, user.id]]);
    expect(fake.callsOf("unmute")).toHaveLength(0);
    expect(fake.callsOf("deleteMessage")).toHaveLength(1);
    expect(await answer(user.id, 9 as never)).toEqual(["cb", "无效的按钮", false]);
  });

  test("timeouts are swept and racing completions run once", async () => {
    const { repos, fake, svc, answer } = setup();
    await svc.startMemberVerification(chat, user);
    const pending = repos.verifications.get(GROUP_SCOPE, user.id)!;
    expect(await svc.expireDue(pending.expiresAt - 1)).toBe(0);
    const results = await Promise.all([svc.expireDue(pending.expiresAt + 1), svc.expireDue(pending.expiresAt + 1)]);
    expect(results[0]! + results[1]!).toBe(1);
    expect(fake.callsOf("kick")).toHaveLength(1);
    expect(await answer(user.id, pending.correctIdx)).toEqual(["cb", "这条验证已失效", false]);
  });

  test("join request: quiz in the applicant's direct chat, approval on success", async () => {
    const { repos, fake, svc, answer } = setup();
    await svc.startJoinRequestVerification(chat, user);
    expect(fake.sent[0]!.chatId).toBe(user.id);
    expect(fake.sent[0]!.text).toContain("「<b>测试群</b>」");
    const pending = repos.verifications.get(GROUP_SCOPE, user.id)!;
    expect(pending).toMatchObject({ mode: "join_request", promptRef: { instanceId: INSTANCE, chatId: user.id } });
    expect(fake.callsOf("mute")).toHaveLength(0);
    expect(repos.messages.countByScope(dmScope(user.id))).toBe(0);
    await answer(user.id, pending.correctIdx);
    expect(fake.callsOf("approveJoinRequest")[0]!.args).toEqual([GROUP_ID, user.id]);
    const edit = fake.callsOf("edit")[0]!;
    expect(edit.args.slice(0, 2)).toEqual([user.id, pending.promptRef.messageId]);
    expect((edit.args[2] as { text: string }).text).toContain("已批准你加入");
    expect(edit.args[3]).toEqual({ buttons: [] });
  });

  test("join request for a channel: the pending row lives in the channel's scope", async () => {
    const { repos, fake, svc, answer } = setup();
    const channel = { instanceId: INSTANCE, chatId: "-100555", chatType: "channel" as const, title: "频道" };
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-100555", chatType: "channel", title: "频道" });
    await svc.startJoinRequestVerification(channel, user);
    const pending = repos.verifications.get("main:channel:-100555", user.id)!;
    expect(repos.verifications.get("main:chat:-100555", user.id)).toBeNull();
    await answer(user.id, pending.correctIdx, "-100555");
    expect(fake.callsOf("approveJoinRequest")[0]!.args).toEqual(["-100555", user.id]);
    expect(repos.verifications.count()).toBe(0);
  });

  test("join request: a timeout declines it; a request that is already gone is reported to the applicant", async () => {
    const { repos, fake, svc, answer } = setup();
    await svc.startJoinRequestVerification(chat, user);
    const pending = repos.verifications.get(GROUP_SCOPE, user.id)!;
    expect(await svc.expireDue(pending.expiresAt + 1)).toBe(1);
    expect(fake.callsOf("declineJoinRequest")).toHaveLength(1);
    expect((fake.callsOf("edit")[0]!.args[2] as { text: string }).text).toContain("超时");

    await svc.startJoinRequestVerification(chat, user);
    fake.handlers.approveJoinRequest = () => { throw new Error("HIDE_REQUESTER_MISSING"); };
    await answer(user.id, repos.verifications.get(GROUP_SCOPE, user.id)!.correctIdx);
    expect((fake.callsOf("edit").at(-1)!.args[2] as { text: string }).text).toContain("入群申请已失效或已被处理");
    // An applicant who cannot be messaged is left to human admins: nothing is declined.
    fake.handlers.send = () => { throw new Error("bot can't initiate conversation with a user"); };
    await svc.startJoinRequestVerification(chat, { id: "78", name: "x" });
    expect(repos.verifications.get(GROUP_SCOPE, "78")).toBeNull();
    expect(fake.callsOf("declineJoinRequest")).toHaveLength(1);
  });

  test("manual pass, leaving before answering, and disabled verification", async () => {
    const { repos, fake, svc } = setup();
    await svc.startMemberVerification(chat, user);
    expect(await svc.passManually(GROUP_SCOPE, user.id)).toBe(true);
    expect(await svc.passManually(GROUP_SCOPE, user.id)).toBe(false);
    expect(fake.callsOf("unmute")).toHaveLength(1);

    await svc.startMemberVerification(chat, user);
    const prompt = repos.verifications.get(GROUP_SCOPE, user.id)!.promptRef.messageId;
    await svc.cancelOnLeave(chat, user.id);
    expect(repos.verifications.get(GROUP_SCOPE, user.id)).toBeNull();
    expect(fake.callsOf("deleteMessage").at(-1)!.args).toEqual([GROUP_ID, prompt]);
    expect(fake.callsOf("kick")).toHaveLength(0);

    repos.settings.updateChatConfig(GROUP_SCOPE, { verifyEnabled: false });
    const before = fake.calls.length;
    await svc.startMemberVerification(chat, { id: "78", name: "x" });
    await svc.startJoinRequestVerification(chat, { id: "78", name: "x" });
    await svc.startMemberVerification({ ...chat, chatId: "-100404" }, { id: "78", name: "x" }); // unknown chat
    expect(fake.calls.length).toBe(before);
  });

  test("the restriction is lifted if the quiz cannot be posted; without mute rights nothing starts", async () => {
    const { repos, fake, svc } = setup();
    fake.handlers.send = () => { throw new Error("Forbidden: not enough rights"); };
    await svc.startMemberVerification(chat, user);
    expect(repos.verifications.get(GROUP_SCOPE, user.id)).toBeNull();
    expect(fake.callsOf("mute")).toHaveLength(1);
    expect(fake.callsOf("unmute")).toHaveLength(1);

    delete fake.handlers.send;
    fake.calls.length = 0;
    fake.handlers.mute = () => { throw new Error("not enough rights to restrict"); };
    await svc.startMemberVerification(chat, { id: "79", name: "y" });
    expect(repos.verifications.get(GROUP_SCOPE, "79")).toBeNull();
    expect(fake.sent).toHaveLength(0);
  });

  test("a channel without moderation never mutes, quizzes or stores anything", async () => {
    const repos = freshRepos();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "测试群" });
    const bare = new FakeChannel();
    delete (bare.port as { moderation?: unknown }).moderation;
    const { port, fake } = makePort(repos, bare);
    const pool = new VerifyPool(new FakeLlm(() => ({ text: "" })), () => "s", silentLog);
    pool.stop();
    await new VerificationService(repos, port, pool, silentLog).startMemberVerification(chat, user);
    expect(fake.calls).toHaveLength(0);
    expect(repos.verifications.count()).toBe(0);
  });
});
