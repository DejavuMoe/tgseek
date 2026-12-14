/**
 * Engagement modes: when a group message that does not address
 * the assistant still wakes it, every way the follow-up window closes, and the
 * wake decision with and without it.
 */
import { describe, expect, test } from "bun:test";
import { decideWake } from "../src/agent/conversation";
import { FollowupTracker, MAX_FOLLOWUPS, mentionsSomeoneElse, type FollowupMessage } from "../src/agent/engagement";
import type { ChatConfig } from "../src/db/repo/settings";

const SCOPE = "main:chat:-1";
const ALICE = "11";
const BOB = "22";

type Step = Partial<FollowupMessage> & { at: number; expect: boolean };

/** The assistant answers Alice at t=0 with a 180 s window; then the steps happen in order. */
function run(steps: Step[], windowSec = 180): boolean[] {
  const tracker = new FollowupTracker();
  tracker.answered(SCOPE, undefined, ALICE, 0, windowSec);
  return steps.map((step) =>
    tracker.observe({ scopeKey: SCOPE, userId: ALICE, addressesBot: false, addressesOther: false, hasText: true, ...step, now: step.at * 1_000 }),
  );
}

describe("follow-up window", () => {
  const cases: Array<{ name: string; steps: Step[]; windowSec?: number }> = [
    { name: "the member's next messages wake the assistant", steps: [{ at: 5, expect: true }, { at: 60, expect: true }] },
    { name: "the window ends after its time", steps: [{ at: 180, expect: true }, { at: 181, expect: false }] },
    { name: "a shorter window ends sooner", windowSec: 30, steps: [{ at: 31, expect: false }] },
    { name: "an expired window stays closed", steps: [{ at: 200, expect: false }, { at: 201, expect: false }] },
    { name: "someone else speaking closes it", steps: [{ at: 5, userId: BOB, expect: false }, { at: 6, expect: false }] },
    { name: "an anonymous admin speaking closes it", steps: [{ at: 5, userId: null, expect: false }, { at: 6, expect: false }] },
    { name: "replying to or mentioning someone else closes it", steps: [{ at: 5, addressesOther: true, expect: false }, { at: 6, expect: false }] },
    { name: "media without words neither follows up nor closes it", steps: [{ at: 5, hasText: false, expect: false }, { at: 6, expect: true }] },
    {
      name: "three follow-ups without an address, then no more",
      steps: [{ at: 1, expect: true }, { at: 2, expect: true }, { at: 3, expect: true }, { at: 4, expect: false }, { at: 5, expect: false }],
    },
    {
      name: "addressing the assistant is not a follow-up and starts the count over",
      steps: [
        { at: 1, expect: true }, { at: 2, expect: true }, { at: 3, expect: true },
        { at: 4, addressesBot: true, expect: false },
        { at: 5, expect: true }, { at: 6, expect: true }, { at: 7, expect: true }, { at: 8, expect: false },
      ],
    },
    { name: "someone else's message in another conversation changes nothing", steps: [{ at: 5, scopeKey: "main:chat:-2", userId: BOB, expect: false }, { at: 6, expect: true }] },
    { name: "another thread of the same group is its own conversation", steps: [{ at: 5, threadId: "9", expect: false }, { at: 6, threadId: "9", userId: BOB, expect: false }, { at: 7, expect: true }] },
  ];
  for (const c of cases) {
    test(c.name, () => {
      expect(run(c.steps, c.windowSec)).toEqual(c.steps.map((step) => step.expect));
    });
  }

  test("an answer to a follow-up extends the window but keeps the count; an answer to someone else replaces it", () => {
    const tracker = new FollowupTracker();
    const say = (userId: string, at: number, over: Partial<FollowupMessage> = {}) =>
      tracker.observe({ scopeKey: SCOPE, userId, now: at * 1_000, addressesBot: false, addressesOther: false, hasText: true, ...over });
    tracker.answered(SCOPE, undefined, ALICE, 0, 60);
    expect(say(ALICE, 50)).toBe(true);
    tracker.answered(SCOPE, undefined, ALICE, 55_000, 60);
    // Past the first window, inside the extended one.
    expect(say(ALICE, 100)).toBe(true);
    tracker.answered(SCOPE, undefined, ALICE, 105_000, 60);
    expect(say(ALICE, 110)).toBe(true);
    tracker.answered(SCOPE, undefined, ALICE, 115_000, 60);
    expect(MAX_FOLLOWUPS).toBe(3);
    expect(say(ALICE, 120)).toBe(false);

    tracker.answered(SCOPE, undefined, ALICE, 200_000, 60);
    tracker.answered(SCOPE, undefined, BOB, 201_000, 60);
    expect(say(BOB, 205)).toBe(true);
    // Alice speaking now is "someone else" for Bob's window.
    expect(say(ALICE, 206)).toBe(false);
    expect(say(BOB, 207)).toBe(false);
  });

  test("forgetting a conversation closes its windows in every thread", () => {
    const tracker = new FollowupTracker();
    tracker.answered(SCOPE, undefined, ALICE, 0, 180);
    tracker.answered(SCOPE, "9", ALICE, 0, 180);
    tracker.answered("main:chat:-2", undefined, ALICE, 0, 180);
    tracker.forget(SCOPE);
    const say = (scopeKey: string, threadId?: string) =>
      tracker.observe({ scopeKey, threadId, userId: ALICE, now: 1_000, addressesBot: false, addressesOther: false, hasText: true });
    expect(say(SCOPE)).toBe(false);
    expect(say(SCOPE, "9")).toBe(false);
    expect(say("main:chat:-2")).toBe(true);
  });
});

describe("mentions of someone else", () => {
  const own = ["tgseek_bot", undefined];
  const cases: Array<[string, boolean]> = [
    ["and what about tomorrow?", false],
    ["@tgseek_bot and tomorrow?", false],
    ["@TGSeek_Bot and tomorrow?", false],
    ["@bob what do you think", true],
    ["thanks @tgseek_bot, @bob see this", true],
    ["mail me at alice@example.com", false],
    ["look at https://example.com/@handle", false],
    ["@ 3pm works", false],
    ["@a", false],
    ["问一下 @小明 这个怎么看", true],
    ["（@小明）", true],
    ["这个问@小明", true],
    ["写信给 josé@example.com", false],
    ["https://example.org/头像@2x.png", false],
    ["リーダー@alice さん、確認お願いします", true],
    ["ถาม@alice ดูนะ", true],
    ["二〇二〇@alice", true],
    ["josé@my-domain.com", false],
    ["jose\u0301@my-domain.com", false],
    ["josé@xn--bcher-kva.de", false],
    ["https://example.org/café@v2/_assets/logo.svg", false],
    ["josé@bu\u0308cher.de", false],
    ["这个问@小明…你看", true],
    ["café@2x-dark.png", false],
    ["https://example.org/café@v2/file", false],
    ["спроси@alice пожалуйста", true],
  ];
  for (const [text, expected] of cases) {
    test(JSON.stringify(text), () => expect(mentionsSomeoneElse(text, own)).toBe(expected));
  }
});

describe("wake decision", () => {
  const cfg = (over: Partial<ChatConfig> = {}) =>
    ({ wakeKeywords: ["tgseek"], randomReplyProb: 0, randomCooldownSec: 600, quietHours: { enabled: false, start: "00:00", end: "00:00" }, ...over }) as ChatConfig;
  const opts = { now: 1_000_000, timeZone: "UTC", lastRandomAt: 0, rand: () => 0 };
  const group = { chatType: "group", mentioned: false, repliedToBot: false, text: "and then?" };

  test("a follow-up wakes after mention, reply and keyword, and before a random reply", () => {
    expect(decideWake(group, cfg(), opts)).toBeNull();
    expect(decideWake({ ...group, followup: true }, cfg(), opts)).toBe("followup");
    expect(decideWake({ ...group, followup: true, mentioned: true }, cfg(), opts)).toBe("mention");
    expect(decideWake({ ...group, followup: true, repliedToBot: true }, cfg(), opts)).toBe("reply");
    expect(decideWake({ ...group, followup: true, text: "hey TGSeek" }, cfg(), opts)).toBe("keyword");
    expect(decideWake({ ...group, followup: true }, cfg({ randomReplyProb: 1 }), opts)).toBe("followup");
    expect(decideWake(group, cfg({ randomReplyProb: 1 }), opts)).toBe("random");
  });

  test("a self-service request wakes without a wake word, only where the group switched that action on", () => {
    const on = cfg({ selfMuteMaxSec: 600, selfKick: true, selfDeleteMaxMin: 60, selfRemind: true });
    const say = (text: string, c = on, over = {}) => decideWake({ ...group, text, ...over }, c, opts);
    for (const text of ["禁言我", "禁言我 5 分钟", "口球我", "把我禁言十分钟", "求禁言", "mute me", "Please mute me for 5 minutes",
      "踢我", "kick me", "删掉我刚才的消息", "撤回我上面那条消息", "delete my last 3 messages", "十分钟后提醒我喝水", "提醒我明天开会", "remind me in 10 minutes"]) {
      expect([text, say(text)]).toEqual([text, "self"]);
    }
    // Off by default: the same words wake nobody.
    expect(say("禁言我", cfg())).toBeNull();
    expect(say("提醒我明天开会", cfg({ selfMuteMaxSec: 600 }))).toBeNull();
    // Not a request: said to someone else, negated, about another person, or buried in a long message.
    expect(say("禁言我", on, { addressesOther: true })).toBeNull();
    // A request for a mute, for leaving or for deleting is the whole message; a reminder names the speaker.
    for (const text of ["给我禁言一下小明", "我要禁言一下小明", "禁言我十分钟的是谁？", "把我禁言了的是小明", "把我的消息不要删掉", "把我刚才发的消息别删",
      "把我的账号删了", "提醒我妈明天吃药", "提醒我们明天开会", "Mute me? No, thanks.", "mute me is not a request", "Delete my last message? Please don't.",
      "Remind Me is a song by Röyksopp", "mute me 的中文翻译", "给我闭嘴！", "让我踢出去", "撤回了我的消息。", "给我踢出去", "mute me if I talk", "mute me \u200Bif I talk", "mute m\u0435", "禁\u200B言他"]) {
      expect([text, say(text)]).toEqual([text, null]);
    }
    for (const text of ["Let me leave", "让我退出群", "删掉我刚发的消息", "请删除我刚发的消息", "把我踢出群聊", "帮我禁言五分钟", "请在十分钟后提醒我喝水",
      "kick me, please", "Please, mute me for 5 minutes", "delete my last two messages", "remind me in 5 minutes to ask how it went",
      "remind me in 5 minutes to call John\u2019s office", "禁言我５分钟", "５分钟后提醒我喝水", "ｍｕｔｅ ｍｅ", "Mute\u3000me", "禁\u200B言我", "mute me for an hour, thanks!"]) {
      expect([text, say(text)]).toEqual([text, "self"]);
    }
    // The limit counts characters, not code units, and long runs of blanks do not hide a long message.
    expect(say("remind me to " + "🍎".repeat(36))).toBe("self");
    expect(say("mute" + " ".repeat(100) + "me")).toBeNull();
    // Only courtesy may stand before a request: no subject, no negation, no quotation, nobody else as the object.
    for (const text of ["不要提醒我喝水", "他提醒我明天开会", "他说“踢我”", "他把我禁言了", "帮我禁言他一分钟", "我要踢他", "他删了我的消息",
      "“禁言我”是什么意思？", "禁言我是什么意思", "禁言我@小明", "禁言我的人是谁", "踢我一脚", "给我禁言小明", "remove me from the mailing list",
      "\"mute me\" is a command", "mute me? what does that mean", "he said mute me", "kick me a ball", "mute him"]) {
      expect([text, say(text)]).toEqual([text, null]);
    }
    for (const text of ["请禁言我十分钟", "麻烦把我禁言一下", "我申请禁言", "踢我吧。", "送我飞机", "remove me from this group", "kick me out",
      "明天早上8点提醒我开会", "提醒我明天给他打电话", "remind me to call him"]) {
      expect([text, say(text)]).toEqual([text, "self"]);
    }
    for (const text of ["不要禁言我", "别踢我", "谁敢禁言我", "禁言他", "don't mute me", "他昨天说要禁言我来着", "x".repeat(90) + "禁言我", "把这个群主禁言了吧"]) {
      expect([text, say(text)]).toEqual([text, null]);
    }
    // A wake word or a mention still wins, and a private chat is a private chat.
    expect(say("tgseek 禁言我")).toBe("keyword");
    expect(say("禁言我", on, { mentioned: true })).toBe("mention");
    expect(say("禁言我", on, { chatType: "private" })).toBe("dm");
    expect(say("禁言我", on, { chatType: "channel" })).toBeNull();
  });

  test("a follow-up never applies outside a group", () => {
    expect(decideWake({ ...group, chatType: "private", followup: true }, cfg(), opts)).toBe("dm");
    expect(decideWake({ ...group, chatType: "channel", followup: true }, cfg(), opts)).toBeNull();
  });
});

describe("answers that land late", () => {
  const SEC = 1_000;
  const say = (tracker: FollowupTracker, at: number, over: Partial<FollowupMessage> = {}) =>
    tracker.observe({ scopeKey: SCOPE, userId: ALICE, now: at * SEC, addressesBot: false, addressesOther: false, hasText: true, ...over });
  const answer = (tracker: FollowupTracker, at: number, userId = ALICE, windowSec = 180) => tracker.answered(SCOPE, undefined, userId, at * SEC, windowSec);

  test("an answer that lands after the window ran out does not hand back what was used meanwhile", () => {
    const tracker = new FollowupTracker();
    answer(tracker, 0, ALICE, 30);
    // The first follow-up starts a slow answer; two more use the window up before it lands.
    expect([5, 6, 7, 31].map((at) => say(tracker, at))).toEqual([true, true, true, false]);
    answer(tracker, 40, ALICE, 30);
    expect(say(tracker, 41)).toBe(false);
    // Addressing the assistant starts over, and older answers that land afterwards do not undo that.
    expect(say(tracker, 42, { addressesBot: true })).toBe(false);
    answer(tracker, 43);
    answer(tracker, 44);
    expect([45, 46, 47, 48].map((at) => say(tracker, at))).toEqual([true, true, true, false]);
  });

  test("messages sent ahead of the answers do not win a fresh count", () => {
    const tracker = new FollowupTracker();
    answer(tracker, 0);
    expect([1, 2, 3, 4].map((at) => say(tracker, at))).toEqual([true, true, true, false]);
    // The answers to the three land one after another; none of them reopens the count.
    for (const at of [10, 20, 30]) {
      answer(tracker, at);
      expect(say(tracker, at + 1)).toBe(false);
    }
  });

  test("an answer to a follow-up that outlived its window keeps the count", () => {
    const tracker = new FollowupTracker();
    answer(tracker, 0, ALICE, 30);
    expect([5, 6].map((at) => say(tracker, at))).toEqual([true, true]);
    answer(tracker, 60, ALICE, 30);
    expect([61, 62].map((at) => say(tracker, at))).toEqual([true, false]);
  });

  test("someone else speaking, or being answered, never hands a member more follow-ups", () => {
    // Bob only speaks; Alice's answers land afterwards.
    const spoke = new FollowupTracker();
    answer(spoke, 0);
    expect([1, 2, 3].map((at) => say(spoke, at))).toEqual([true, true, true]);
    expect(say(spoke, 4, { userId: BOB })).toBe(false);
    // Bob closed the window: nothing wakes until Alice is answered again, and then her count is still spent.
    expect(say(spoke, 5)).toBe(false);
    for (const at of [6, 7, 8]) {
      answer(spoke, at);
      expect(say(spoke, at + 0.5)).toBe(false);
    }
    // Bob is answered in between, and Alice writes between her late answers.
    const answered = new FollowupTracker();
    answer(answered, 0);
    expect([1, 2, 3].map((at) => say(answered, at))).toEqual([true, true, true]);
    expect(say(answered, 4, { userId: BOB, addressesBot: true })).toBe(false);
    answer(answered, 5, BOB);
    const woke: boolean[] = [];
    for (const at of [6, 8, 10]) {
      answer(answered, at);
      woke.push(say(answered, at + 1));
    }
    expect(woke).toEqual([false, false, false]);
  });

  test("a member's count is their own: the next member starts at zero", () => {
    const tracker = new FollowupTracker();
    answer(tracker, 0);
    expect([1, 2, 3].map((at) => say(tracker, at))).toEqual([true, true, true]);
    answer(tracker, 5, BOB);
    expect([6, 7, 8, 9].map((at) => say(tracker, at, { userId: BOB }))).toEqual([true, true, true, false]);
  });

  test("an answer to a request that did not address the assistant does not reset a spent count", () => {
    const tracker = new FollowupTracker();
    answer(tracker, 0);
    expect([1, 2, 3].map((at) => say(tracker, at))).toEqual([true, true, true]);
    answer(tracker, 4, BOB);
    // Alice's self-service request wakes on its own words; its answer and the late one open no fresh count.
    answer(tracker, 6);
    answer(tracker, 7);
    expect(say(tracker, 8)).toBe(false);
  });

  test("a fresh start won by addressing the assistant survives whatever lands afterwards", () => {
    const tracker = new FollowupTracker();
    answer(tracker, 0);
    expect([1, 2, 3].map((at) => say(tracker, at))).toEqual([true, true, true]);
    expect(say(tracker, 4, { addressesBot: true })).toBe(false);
    answer(tracker, 5, BOB);
    // Her old third answer lands before the answer to the mention.
    answer(tracker, 6);
    expect(say(tracker, 7)).toBe(true);
    answer(tracker, 8);
    expect([9, 10, 11].map((at) => say(tracker, at))).toEqual([true, true, false]);
    // The wake word counts as addressing too.
    tracker.addressed(SCOPE, undefined, ALICE);
    answer(tracker, 12);
    expect(say(tracker, 13)).toBe(true);
  });

  test("someone else who spoke while the answer was going out has already closed the window", () => {
    const tracker = new FollowupTracker();
    // The answer began to go out at 10 s; Bob spoke at 11 s; the delivery reported back at 12 s.
    expect(say(tracker, 11, { userId: BOB })).toBe(false);
    tracker.answered(SCOPE, undefined, ALICE, 12 * SEC, 180, 10 * SEC);
    expect(say(tracker, 13)).toBe(false);
    // Alice's own message in that time, or Bob's before it, closes nothing.
    const own = new FollowupTracker();
    expect(say(own, 9, { userId: BOB })).toBe(false);
    expect(say(own, 11)).toBe(false);
    own.answered(SCOPE, undefined, ALICE, 12 * SEC, 180, 10 * SEC);
    expect(say(own, 13)).toBe(true);
  });

  test("what happened while an answer was going out stands, whoever wrote last", () => {
    // Bob spoke, then Alice wrote again, before the delivery reported back.
    const tracker = new FollowupTracker();
    expect(say(tracker, 11, { userId: BOB })).toBe(false);
    expect(say(tracker, 12)).toBe(false);
    tracker.answered(SCOPE, undefined, ALICE, 13 * SEC, 180, 10 * SEC);
    expect(say(tracker, 14)).toBe(false);
    // Alice turned to someone else meanwhile.
    const away = new FollowupTracker();
    expect(say(away, 11, { addressesOther: true })).toBe(false);
    away.answered(SCOPE, undefined, ALICE, 13 * SEC, 180, 10 * SEC);
    expect(say(away, 14)).toBe(false);
    // Bob was answered later than Alice: her late report neither closes nor takes his window.
    const newer = new FollowupTracker();
    expect(say(newer, 11, { userId: BOB, addressesBot: true })).toBe(false);
    newer.answered(SCOPE, undefined, BOB, 12 * SEC, 180, 12 * SEC);
    newer.answered(SCOPE, undefined, ALICE, 13 * SEC, 180, 10 * SEC);
    expect(say(newer, 14, { userId: BOB })).toBe(true);
    const both = new FollowupTracker();
    expect(say(both, 1, { addressesBot: true })).toBe(false);
    expect(say(both, 2, { userId: BOB, addressesBot: true })).toBe(false);
    both.answered(SCOPE, undefined, BOB, 12 * SEC, 180, 11 * SEC);
    both.answered(SCOPE, undefined, ALICE, 13 * SEC, 180, 10 * SEC);
    expect(say(both, 14, { userId: BOB })).toBe(true);
  });

  test("closing a conversation's windows keeps what its members spent", () => {
    const tracker = new FollowupTracker();
    answer(tracker, 0);
    expect([1, 2, 3].map((at) => say(tracker, at))).toEqual([true, true, true]);
    tracker.forget(SCOPE);
    answer(tracker, 5);
    expect(say(tracker, 6)).toBe(false);
  });

  test("a later answer to someone else stands even after its window was closed", () => {
    const tracker = new FollowupTracker();
    expect(say(tracker, 1, { addressesBot: true })).toBe(false);
    expect(say(tracker, 2, { userId: BOB, addressesBot: true })).toBe(false);
    // Bob's answer went out later but reports first; Alice writes; then her older report arrives.
    tracker.answered(SCOPE, undefined, BOB, 11.5 * SEC, 180, 11 * SEC);
    expect(say(tracker, 12)).toBe(false);
    tracker.answered(SCOPE, undefined, ALICE, 13 * SEC, 180, 10 * SEC);
    expect(say(tracker, 14)).toBe(false);
  });

  test("the window runs from when the answer went out, not from its delivery report", () => {
    const tracker = new FollowupTracker();
    tracker.answered(SCOPE, undefined, ALICE, 10 * SEC, 30, 0);
    expect(say(tracker, 29)).toBe(true);
    expect(say(tracker, 35)).toBe(false);
  });

  test("a strict conversation still takes note: who spoke, and who addressed the assistant", () => {
    const tracker = new FollowupTracker();
    answer(tracker, 0);
    expect([1, 2, 3].map((at) => say(tracker, at))).toEqual([true, true, true]);
    // A mention in strict mode starts the count over; an ordinary message there wakes nobody and spends nothing.
    expect(say(tracker, 4, { strict: true, addressesBot: true })).toBe(false);
    expect(say(tracker, 5, { strict: true })).toBe(false);
    answer(tracker, 6);
    expect([7, 8, 9, 10].map((at) => say(tracker, at))).toEqual([true, true, true, false]);
    // Bob speaking in strict mode counts as someone else speaking for a report that is still on its way.
    const pending = new FollowupTracker();
    expect(say(pending, 11, { userId: BOB, strict: true })).toBe(false);
    pending.answered(SCOPE, undefined, ALICE, 13 * SEC, 180, 10 * SEC);
    expect(say(pending, 14)).toBe(false);
  });
});
