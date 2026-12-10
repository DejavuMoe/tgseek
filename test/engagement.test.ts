/**
 * Engagement modes (roadmap CV-4): when a group message that does not address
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

  test("a follow-up never applies outside a group", () => {
    expect(decideWake({ ...group, chatType: "private", followup: true }, cfg(), opts)).toBe("dm");
    expect(decideWake({ ...group, chatType: "channel", followup: true }, cfg(), opts)).toBeNull();
  });
});

describe("answers that land late", () => {
  const SEC = 1_000;
  const say = (tracker: FollowupTracker, at: number, over: Partial<FollowupMessage> = {}) =>
    tracker.observe({ scopeKey: SCOPE, userId: ALICE, now: at * SEC, addressesBot: false, addressesOther: false, hasText: true, ...over });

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
});
