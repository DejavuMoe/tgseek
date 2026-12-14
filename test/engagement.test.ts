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

  test("an answer that lands after the window ran out does not hand back what was used meanwhile", () => {
    const tracker = new FollowupTracker();
    tracker.answered(SCOPE, undefined, ALICE, 0, 30);
    // The first follow-up starts a slow answer; two more use the window up before it lands.
    expect([5, 6, 7].map((at) => say(tracker, at))).toEqual([true, true, true]);
    tracker.answered(SCOPE, undefined, ALICE, 40 * SEC, 30, 1);
    expect(say(tracker, 41)).toBe(false);
    // Also when the member wrote again after the window had run out.
    const late = new FollowupTracker();
    late.answered(SCOPE, undefined, ALICE, 0, 30);
    expect([5, 6, 7, 31].map((at) => say(late, at))).toEqual([true, true, true, false]);
    late.answered(SCOPE, undefined, ALICE, 40 * SEC, 30, 1);
    expect(say(late, 41)).toBe(false);
    // Addressing the assistant starts over, and an older answer that lands afterwards does not undo that.
    const fresh = new FollowupTracker();
    fresh.answered(SCOPE, undefined, ALICE, 0, 30);
    expect([1, 3, 5].map((at) => say(fresh, at))).toEqual([true, true, true]);
    expect(say(fresh, 6, { addressesBot: true })).toBe(false);
    fresh.answered(SCOPE, undefined, ALICE, 7 * SEC, 30, 3);
    fresh.answered(SCOPE, undefined, ALICE, 38 * SEC, 30);
    expect(say(fresh, 39)).toBe(true);
    // Someone else's window is not inherited.
    tracker.answered(SCOPE, undefined, "bob", 50 * SEC, 30);
    expect(say(tracker, 51, { userId: "bob" })).toBe(true);
  });

  test("messages sent ahead of the answers do not win a fresh count", () => {
    const tracker = new FollowupTracker();
    tracker.answered(SCOPE, undefined, ALICE, 0, 180);
    // Four messages before any answer: three wake, each knowing which follow-up it is.
    const counts = [1, 2, 3, 4].map((at) => (say(tracker, at) ? tracker.followupCount(SCOPE, undefined) : 0));
    expect(counts).toEqual([1, 2, 3, 0]);
    // The answers to the three land one after another; none of them reopens the window.
    for (const [i, at] of [10, 20, 30].entries()) {
      tracker.answered(SCOPE, undefined, ALICE, at * SEC, 180, i + 1);
      expect(say(tracker, at + 1)).toBe(false);
    }
    // Only addressing the assistant starts over.
    expect(say(tracker, 40, { addressesBot: true })).toBe(false);
    tracker.answered(SCOPE, undefined, ALICE, 41 * SEC, 180);
    expect(say(tracker, 42)).toBe(true);
  });

  test("an answer to a follow-up that outlived its window keeps the count it had", () => {
    const tracker = new FollowupTracker();
    tracker.answered(SCOPE, undefined, ALICE, 0, 30);
    expect(say(tracker, 5)).toBe(true);
    expect(say(tracker, 6)).toBe(true);
    // The second answer takes longer than the window: the new window starts at two, not at zero.
    tracker.answered(SCOPE, undefined, ALICE, 60 * SEC, 30, 2);
    expect(say(tracker, 61)).toBe(true);
    expect(say(tracker, 62)).toBe(false);
  });

  test("answers that land after someone else spoke restore what was used, not one each", () => {
    const tracker = new FollowupTracker();
    tracker.answered(SCOPE, undefined, ALICE, 0, 180);
    expect([1, 2, 3].map((at) => say(tracker, at))).toEqual([true, true, true]);
    expect(say(tracker, 4, { userId: BOB })).toBe(false);
    for (const [i, at] of [5, 6, 7].entries()) tracker.answered(SCOPE, undefined, ALICE, at * SEC, 180, i + 1);
    expect([8, 9].map((at) => say(tracker, at))).toEqual([false, false]);
    // Addressing the assistant still starts over.
    expect(say(tracker, 10, { addressesBot: true })).toBe(false);
    tracker.answered(SCOPE, undefined, ALICE, 11 * SEC, 180);
    expect(say(tracker, 12)).toBe(true);
  });

  test("when the window went to someone else, the largest count of the late answers stands", () => {
    const tracker = new FollowupTracker();
    tracker.answered(SCOPE, undefined, ALICE, 0, 180);
    expect([1, 2, 3].map((at) => say(tracker, at))).toEqual([true, true, true]);
    // Bob is answered: the window is his, and Alice's count is gone with it.
    tracker.answered(SCOPE, undefined, BOB, 4 * SEC, 180);
    for (const [i, at] of [5, 6, 7].entries()) tracker.answered(SCOPE, undefined, ALICE, at * SEC, 180, i + 1);
    expect([8, 9].map((at) => say(tracker, at))).toEqual([false, false]);
    // In whatever order they land.
    const reversed = new FollowupTracker();
    reversed.answered(SCOPE, undefined, BOB, 0, 180);
    for (const [at, n] of [[5, 3], [6, 1], [7, 2]] as const) reversed.answered(SCOPE, undefined, ALICE, at * SEC, 180, n);
    expect(say(reversed, 8)).toBe(false);
    // An answer to a message that addressed the assistant ends the carrying: the count starts over and stays.
    const fresh = new FollowupTracker();
    fresh.answered(SCOPE, undefined, BOB, 0, 180);
    fresh.answered(SCOPE, undefined, ALICE, 5 * SEC, 180, 3);
    fresh.answered(SCOPE, undefined, ALICE, 6 * SEC, 180);
    fresh.answered(SCOPE, undefined, ALICE, 7 * SEC, 180, 2);
    expect([8, 9, 10, 11].map((at) => say(fresh, at))).toEqual([true, true, true, false]);
  });
});
