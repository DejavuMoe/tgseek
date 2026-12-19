/**
 * Group rules that need no model (DU-92): decided by code from the channel event, never acting on owners or
 * administrators, every action a record a moderator can read.
 */
import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import { InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { InboundMemberEvent, InboundMessage, InboundSender, InboundService } from "../src/channels/types";
import {
  commandForOtherBot, DEFAULT_GROUP_RULES, GroupRuleEngine, groupRulesSchema, hasLink, readGroupRules,
} from "../src/features/group-rules";
import type { BudgetGate } from "../src/llm/budget";
import type { LlmRegistry } from "../src/llm/registry";
import { createToolExecutor } from "../src/tools";
import { modRuleLog } from "../src/tools/mod";
import { TaskTracker } from "../src/util/tasks";
import {
  addOwner, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, sender, silentLog, toolCtx,
} from "./helpers";

const ALICE = sender("7", { name: "Alice", username: "alice" });
const BOB = sender("8", { name: "Bob" });

function harness(rules: z.input<typeof groupRulesSchema>, opts: { budget?: BudgetGate; reply?: ConstructorParameters<typeof FakeLlm>[0]; quiz?: (userId: string) => "pending" | "none" | Promise<"pending" | "none"> } = {}) {
  const repos = freshRepos();
  const { port, fake, channels } = makePort(repos);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  addOwner(repos);
  const auth = new AuthService(repos.acl, admins, owners);
  const llm = new FakeLlm(opts.reply ?? (() => ({ text: "answer" })));
  const tasks = new TaskTracker();
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { llm: llm as unknown as LlmRegistry, admins, channels, tools: executor });
  const clock = { now: 1_000_000 };
  const engine = new GroupRuleEngine({ repos, port, admins, isOwner: (i, u) => owners.isOwner(i, u), log: silentLog, now: () => clock.now });
  const verified: string[] = [];
  const pipeline = new InboundPipeline({
    timeZone: "UTC", repos, port, llm, auth, admins, executor, services, tasks, log: silentLog,
    shutdown: new AbortController().signal,
    verification: {
      startMemberVerification: async (_chat, user) => {
        verified.push(user.id);
        return opts.quiz?.(user.id);
      },
      startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined,
      handleAnswer: async () => undefined,
    },
    rules: engine,
    budget: opts.budget,
    compactor: null,
  });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Test Group" });
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  repos.moderation.saveRulesJson(GROUP_SCOPE, JSON.stringify(groupRulesSchema.parse(rules)));
  const send = async (m: InboundMessage) => {
    await pipeline.handle({ type: "message", message: m });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  const joining = (user: InboundSender, over: Partial<InboundMemberEvent> = {}) =>
    pipeline.handle({ type: "member", event: { instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group", kind: "joined", user, timestampMs: clock.now, ...over } });
  const join = async (user = ALICE, over: Partial<InboundMemberEvent> = {}) => {
    await joining(user, over);
    expect(await tasks.idle(5_000)).toBe(true);
  };
  const service = async (over: Partial<InboundService>) => {
    await pipeline.handle({ type: "service", service: { instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group", messageId: "900", kind: "joined", timestampMs: clock.now, ...over } });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  const records = () => repos.moderation.list(GROUP_SCOPE, 100).reverse();
  return { repos, fake, channels, llm, engine, clock, send, join, joining, service, records, verified, pipeline, services, tasks };
}

const groupMsg = (text: string, over: Partial<InboundMessage> = {}) => inbound({ text, chatId: GROUP_ID, sender: ALICE, mentionsSelf: true, ...over });

describe("rules as stored and as sent", () => {
  test("every rule is off by default, and stored rules are read field by field", () => {
    expect(DEFAULT_GROUP_RULES).toMatchObject({ flood: { enabled: false }, locks: { links: false, warn: false }, blocklist: { enabled: false, words: [] }, raid: { enabled: false }, callAdmins: false, senderChats: "off", unpinChannelPosts: false, serviceMessages: [], noticeDeleteAfterSec: 0 });
    expect(readGroupRules("not json")).toEqual(DEFAULT_GROUP_RULES);
    // A field that no longer reads is off; the others stay.
    const mixed = readGroupRules(JSON.stringify({ locks: { links: true }, flood: { enabled: true, messages: 1 }, future: 1 }));
    expect(mixed.locks.links).toBe(true);
    expect(mixed.flood).toEqual(DEFAULT_GROUP_RULES.flood);
    expect(groupRulesSchema.safeParse({ extra: 1 }).success).toBe(false);
  });

  test("links are found in words, not in look-alikes", () => {
    for (const text of ["see https://x.test/a", "www.spam.example", "join t.me/somegroup", "go to cheap-pills.com now", "访问 example.cn/路径"]) expect(hasLink(text)).toBe(true);
    // Punctuation after the host name does not hide it.
    for (const text of ["spam.com,", "spam.com.", "spam.com!", "spam.com;", "spam.com\u2026", "visit spam.com, now", "(spam.io)"]) expect(hasLink(text)).toBe(true);
    for (const text of ["node.js and vue.js", "e.g. this", "mail me at a@b.com", "version 1.2.3", "just text"]) expect(hasLink(text)).toBe(false);
    expect(commandForOtherBot("/start@OtherBot", "tgseek_bot")).toBe(true);
    expect(commandForOtherBot("/start@tgseek_bot", "tgseek_bot")).toBe(false);
    expect(commandForOtherBot("/start", "tgseek_bot")).toBe(false);
  });
});

describe("locks and the blocklist", () => {
  test("hidden links count for members only, blank targets do not", async () => {
    const h = harness({ locks: { links: true } });
    h.fake.admins = [{ id: BOB.id, status: "admin" }];
    const links = ["https://spam.example"];
    const hidden = groupMsg("click here", { links });
    await h.send(hidden);
    for (const user of [BOB, sender(OWNER_ID)]) await h.send(groupMsg("click here", { links, sender: user }));
    for (const empty of [[], ["", "  "]]) await h.send(groupMsg("click here", { links: empty }));
    expect(h.fake.callsOf("deleteMessage").map((c) => c.args)).toEqual([[GROUP_ID, hidden.messageId]]);
    expect(h.records()).toMatchObject([{ rule: "lock", detail: "links", outcome: "done" }]);
    expect(h.llm.calls).toHaveLength(4);
  });

  test("hidden link inspection ends at the fiftieth target", async () => {
    const h = harness({ locks: { links: true } });
    for (const blanks of [49, 50]) await h.send(groupMsg("click", { links: [...Array(blanks).fill(""), "https://spam.example"] }));
    expect(h.records()).toHaveLength(1);
  });

  test("a private anonymous member message is dropped before archiving even with an owner's id", async () => {
    const h = harness({});
    await h.send(inbound({ text: "hello", sender: sender(OWNER_ID, { kind: "anonymous_member" }) }));
    expect(h.repos.messages.countByScope(OWNER_DM)).toBe(0);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.fake.sent).toHaveLength(0);
  });

  test("anonymous members are subject to deletion only, anonymous admins and bots are exempt", async () => {
    const h = harness({ locks: { links: true, warn: true }, blocklist: { enabled: true, words: ["spam"], warn: true } });
    const member = sender("anon", { kind: "anonymous_member" });
    for (const user of [member, sender("admin", { kind: "anonymous_admin" }), { ...member, isBot: true }]) {
      for (const text of ["https://spam.example", "spam"]) await h.send(groupMsg(text, { sender: user, mentionsSelf: false }));
    }
    expect(h.records()).toMatchObject(["lock", "blocklist"].map((rule) => ({ rule, action: "delete", outcome: "done", targetId: null })));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(2);
    expect(h.fake.callsOf("mute")).toHaveLength(0);
    expect(h.fake.sent).toHaveLength(0);
  });

  test("anonymous flood deletes the triggering message without counting a real user with the same id", async () => {
    const h = harness({ flood: { enabled: true, messages: 3 } });
    const member = { ...ALICE, kind: "anonymous_member" as const };
    for (const user of [ALICE, member, member, member]) await h.send(groupMsg("hi", { sender: user, mentionsSelf: false }));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(1);
    expect(h.fake.callsOf("mute")).toHaveLength(0);
    expect(h.records()).toMatchObject([{ rule: "flood", action: "delete", outcome: "done", targetId: null }]);
  });

  test("an anonymous placeholder cannot act as the owner, and overlapping rules delete only once", async () => {
    const h = harness({ locks: { links: true }, flood: { enabled: true, messages: 3 } });
    const collision = groupMsg("https://spam.example", { sender: sender(OWNER_ID, { kind: "anonymous_member" }) });
    await h.send(collision);
    expect(h.fake.callsOf("deleteMessage").map((c) => c.args)).toEqual([[GROUP_ID, collision.messageId]]);
    expect(h.records()).toMatchObject([{ rule: "lock", targetId: null }]);
    const user = sender("anon", { kind: "anonymous_member" });
    for (const text of ["a", "b", "https://spam.example"]) await h.send(groupMsg(text, { sender: user }));
    expect(h.llm.calls).toHaveLength(0);
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(2);
    expect(h.fake.callsOf("mute")).toHaveLength(0);
  });

  test("a member's link is removed before it wakes anyone; the record names the rule", async () => {
    const h = harness({ locks: { links: true, warn: true } });
    const msg = groupMsg("@bot buy at https://spam.example/x");
    await h.send(msg);
    expect(h.fake.callsOf("deleteMessage").map((c) => c.args)).toEqual([[GROUP_ID, msg.messageId]]);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.repos.messages.recent(GROUP_SCOPE, 10).map((m) => m.messageId)).not.toContain(msg.messageId);
    expect(h.records()).toMatchObject([{ rule: "lock", action: "delete", targetId: ALICE.id, detail: "links", outcome: "done" }]);
    expect(h.fake.sentTexts.at(-1)).toContain("本群不允许发链接");
  });

  test("an administrator and an owner are never acted on, and are answered as usual", async () => {
    const h = harness({ locks: { links: true } });
    h.fake.admins = [{ id: BOB.id, status: "admin" }];
    await h.send(groupMsg("@bot read https://docs.example/a", { sender: BOB }));
    await h.send(groupMsg("@bot read https://docs.example/b", { sender: sender(OWNER_ID, { name: "Owner" }) }));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
    expect(h.records()).toEqual([]);
    expect(h.llm.calls.length).toBe(2);
  });

  test("a member made an administrator is asked about again as soon as the platform says so", async () => {
    const h = harness({ locks: { links: true } });
    await h.send(groupMsg("https://spam.example/1", { sender: BOB }));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(1);
    h.fake.admins = [{ id: BOB.id, status: "admin" }];
    await h.pipeline.handle({ type: "member", event: { instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group", kind: "updated", user: BOB, adminChanged: true, timestampMs: h.clock.now } });
    await h.send(groupMsg("https://docs.example/2", { sender: BOB }));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(1);
  });

  test("a sender who cannot be confirmed as no administrator is left alone and the record says so", async () => {
    const h = harness({ locks: { links: true } });
    h.fake.handlers.getMember = () => { throw new Error("platform down"); };
    h.fake.handlers.listAdministrators = () => { throw new Error("platform down"); };
    await h.send(groupMsg("https://spam.example/x"));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
    expect(h.records()).toMatchObject([{ rule: "lock", outcome: "skipped" }]);
  });

  test("a phrase in the blocklist is found across a line break or doubled spaces", async () => {
    const h = harness({ blocklist: { enabled: true, words: ["free money"] } });
    await h.send(groupMsg("get FREE\nmoney"));
    await h.send(groupMsg("free   money here"));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(2);
  });

  test("a platform slow to say who administers the group holds a message at most two seconds, then nothing is done", async () => {
    const h = harness({ locks: { links: true } });
    // The first question about the sender answers only after six seconds; listing the administrators fails.
    let first = true;
    h.fake.handlers.getMember = () => (first ? ((first = false), new Promise((resolve) => setTimeout(() => resolve(null), 6_000))) : null);
    h.fake.handlers.listAdministrators = () => { throw new Error("platform down"); };
    const started = Date.now();
    await h.pipeline.handle({ type: "message", message: groupMsg("@bot see https://spam.example/x") });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(await h.tasks.idle(5_000)).toBe(true);
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
    expect(h.records()).toMatchObject([{ rule: "lock", outcome: "skipped" }]);
    // The message was not silenced: it is answered as usual.
    expect(h.llm.calls.length).toBe(1);
  }, 15_000);

  test("deleting runs on its own: a slow platform does not hold up the next event", async () => {
    const h = harness({ locks: { links: true } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.fake.handlers.deleteMessage = async () => { await gate; return true; };
    const msg = groupMsg("@bot see https://spam.example/x");
    await h.pipeline.handle({ type: "message", message: msg });
    // Silenced already, though the platform has not removed it yet.
    expect(h.llm.calls).toHaveLength(0);
    expect(h.records()).toEqual([]);
    release();
    expect(await h.tasks.idle(5_000)).toBe(true);
    expect(h.records()).toMatchObject([{ rule: "lock", outcome: "done" }]);
    expect(h.repos.messages.recent(GROUP_SCOPE, 10).map((m) => m.messageId)).not.toContain(msg.messageId);
  });

  test("the blocklist matches whole words of letters, anything else anywhere, case and width ignored", async () => {
    const h = harness({ blocklist: { enabled: true, words: ["casino", "代开发票"] } });
    await h.send(groupMsg("first class service"));
    await h.send(groupMsg("ＣＡＳＩＮＯ bonus"));
    await h.send(groupMsg("专业代开发票"));
    expect(h.records().map((r) => r.detail)).toEqual(["casino", "代开发票"]);
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(2);
  });

  test("forwards, stickers, media and commands for other bots are locks of their own", async () => {
    const h = harness({ locks: { forwards: true, stickers: true, media: true, botCommands: true } });
    await h.send(groupMsg("fwd", { forwardedFrom: { kind: "channel", chatId: "-100" } }));
    await h.send(groupMsg("[sticker]", { kind: "media", attachments: [{ kind: "sticker", load: async () => new Uint8Array() }] }));
    await h.send(groupMsg("[photo]", { kind: "media", images: [{ mime: "image/png", load: async () => new Uint8Array() }] }));
    await h.send(groupMsg("/roll@dicebot"));
    await h.send(groupMsg("plain words"));
    expect(h.records().map((r) => r.detail)).toEqual(["forwards", "stickers", "media", "botCommands"]);
  });
});

describe("flood control and notices removed later", () => {
  test("too many messages in the window mute the member for a while and remove the flood", async () => {
    const h = harness({ flood: { enabled: true, messages: 3, seconds: 10, muteMin: 5, deleteMessages: true }, noticeDeleteAfterSec: 60 });
    const sent: InboundMessage[] = [];
    for (let i = 0; i < 3; i++) {
      const m = groupMsg(`hi ${i}`, { mentionsSelf: false });
      sent.push(m);
      h.clock.now += 1_000;
      await h.send(m);
    }
    expect(h.fake.callsOf("mute").map((c) => c.args)).toEqual([[GROUP_ID, ALICE.id, h.clock.now + 5 * 60_000]]);
    expect(h.fake.callsOf("deleteMessage").map((c) => c.args[1]).sort()).toEqual(sent.map((m) => m.messageId).sort());
    expect(h.records().map((r) => `${r.rule}:${r.action}`)).toEqual(["flood:mute", "flood:delete"]);
    const notice = h.fake.sentTexts.at(-1)!;
    expect(notice).toContain("已禁言 5 分钟");
    const noticeId = h.fake.callsOf("send").length ? String(h.fake.nextMessageId - 1) : "";
    // The notice goes a minute later, also after a restart (the deletion is stored).
    expect(await h.engine.sweepDeletions()).toBe(0);
    h.clock.now += 61_000;
    expect(await h.engine.sweepDeletions()).toBe(1);
    expect(h.fake.callsOf("deleteMessage").at(-1)!.args).toEqual([GROUP_ID, noticeId]);
  });

  test("messages spread over more than the window are no flood", async () => {
    const h = harness({ flood: { enabled: true, messages: 3, seconds: 10 } });
    for (let i = 0; i < 5; i++) {
      h.clock.now += 6_000;
      await h.send(groupMsg(`slow ${i}`, { mentionsSelf: false }));
    }
    expect(h.fake.callsOf("mute")).toHaveLength(0);
  });
});

describe("posts as a channel, linked channel pins, service messages", () => {
  test("a post as another chat is removed and that chat banned; the linked channel's own post is only unpinned", async () => {
    const h = harness({ senderChats: "ban", unpinChannelPosts: true });
    const banned: string[] = [];
    const unpinned: string[] = [];
    const moderation = h.fake.port.moderation!;
    moderation.banSenderChat = async (_chat, id) => void banned.push(id);
    moderation.unpin = async (_chat, id) => void unpinned.push(id ?? "");
    const foreign = groupMsg("ad", { sender: sender("-1001", { name: "Spam Channel", kind: "chat" }), mentionsSelf: false });
    await h.send(foreign);
    const post = groupMsg("news", { sender: sender("-1002", { name: "Our Channel", kind: "chat", linkedChannel: true }), automaticForward: true, mentionsSelf: false });
    await h.send(post);
    expect(h.fake.callsOf("deleteMessage").map((c) => c.args[1])).toEqual([foreign.messageId]);
    expect(banned).toEqual(["-1001"]);
    expect(unpinned).toEqual([post.messageId]);
    expect(h.records().map((r) => `${r.rule}:${r.action}:${r.outcome}`)).toEqual(["sender_chat:delete:done", "sender_chat:ban:done", "unpin:unpin:done"]);
  });

  test("posts as another chat are left alone by a driver that cannot tell the linked channel, and the group itself is never a stranger", async () => {
    const h = harness({ senderChats: "delete" });
    // This fake driver has no banSenderChat: it is taken for one that does not report linkedChannel either.
    await h.send(groupMsg("ad", { sender: sender("-1001", { name: "Some Channel", kind: "chat" }), mentionsSelf: false }));
    h.fake.port.moderation!.banSenderChat = async () => undefined;
    await h.send(groupMsg("as the group", { sender: sender(GROUP_ID, { name: "Group", kind: "chat" }), mentionsSelf: false }));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
    expect(h.records()).toEqual([]);
  });

  test("service messages are removed only for the kinds the group chose", async () => {
    const h = harness({ serviceMessages: ["joined", "pinned"] });
    await h.service({ kind: "joined", messageId: "901" });
    await h.service({ kind: "chat_changed", messageId: "902" });
    await h.service({ kind: "pinned", messageId: "903" });
    expect(h.fake.callsOf("deleteMessage").map((c) => c.args[1])).toEqual(["901", "903"]);
    expect(h.records().map((r) => r.detail)).toEqual(["joined", "pinned"]);
    expect(h.repos.messages.recent(GROUP_SCOPE, 10)).toEqual([]);
  });

  test("with no rules on, a service message does nothing", async () => {
    const h = harness({});
    await h.service({ kind: "joined" });
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
    expect(h.records()).toEqual([]);
  });
});

describe("joins: the raid switch and the welcome", () => {
  test("many joins at once mute every newcomer until the raid ends; no welcome meanwhile", async () => {
    const h = harness({ raid: { enabled: true, joins: 3, seconds: 60, muteMin: 10 }, welcome: { enabled: true, text: "Welcome {name} to {group}!" } });
    await h.join(sender("21"));
    expect(h.fake.sentTexts.at(-1)).toContain("Welcome");
    await h.join(sender("22"));
    await h.join(sender("23"));
    const until = h.clock.now + 10 * 60_000;
    expect(h.fake.callsOf("mute").map((c) => c.args)).toEqual([[GROUP_ID, "21", until], [GROUP_ID, "22", until], [GROUP_ID, "23", until]]);
    h.clock.now += 1_000;
    const welcomes = h.fake.sentTexts.filter((text) => text.includes("Welcome")).length;
    await h.join(sender("24"));
    expect(h.fake.callsOf("mute").at(-1)!.args).toEqual([GROUP_ID, "24", until]);
    expect(h.fake.sentTexts.filter((text) => text.includes("Welcome")).length).toBe(welcomes);
    expect(h.records().filter((r) => r.rule === "raid").map((r) => r.action)).toEqual(["notice", "mute", "mute", "mute", "mute"]);
    // The quiz still runs for each of them.
    expect(h.verified).toEqual(["21", "22", "23", "24"]);
  });

  test("a newcomer the join quiz holds is left to the quiz during a raid", async () => {
    const h = harness({ raid: { enabled: true, joins: 3, seconds: 60, muteMin: 10 } }, { quiz: (id) => (id === "42" || id === "45" ? "pending" : "none") });
    for (const id of ["41", "42", "43", "44", "45"]) await h.join(sender(id));
    expect(h.fake.callsOf("mute").map((c) => c.args[1]).sort()).toEqual(["41", "43", "44"]);
  });

  test("a newcomer still in the quiz when a raid starts is muted once the quiz lets them in", async () => {
    let release!: () => void;
    const h = harness({ raid: { enabled: true, joins: 3, seconds: 60, muteMin: 10 } }, {
      quiz: (id) => (id === "81" ? new Promise((resolve) => { release = () => resolve("none"); }) : "none"),
    });
    await h.joining(sender("81"));
    await Bun.sleep(20);
    await h.joining(sender("82"));
    await Bun.sleep(20);
    await h.joining(sender("83"));
    await Bun.sleep(20);
    release();
    expect(await h.tasks.idle(5_000)).toBe(true);
    expect(h.fake.callsOf("mute").map((c) => c.args[1]).sort()).toEqual(["81", "82", "83"]);
  });

  test("a raid mute that would end within 30 seconds is not sent (Telegram would read it as forever)", async () => {
    const h = harness({ raid: { enabled: true, joins: 3, seconds: 60, muteMin: 1 } });
    for (const id of ["91", "92", "93"]) await h.join(sender(id));
    const muted = h.fake.callsOf("mute").length;
    h.clock.now += 45_000;
    await h.join(sender("94"));
    expect(h.fake.callsOf("mute")).toHaveLength(muted);
    expect(h.records().at(-1)).toMatchObject({ rule: "raid", targetId: "94", outcome: "skipped" });
  });

  test("a name with a replacement pattern stays text, and one who joins again is not greeted again soon", async () => {
    const h = harness({ welcome: { enabled: true, text: "Hi {name}! Rules are pinned." } });
    await h.join(sender("51", { name: "$'$'$&" }));
    const text = h.fake.sentTexts.at(-1)!;
    expect(text).toContain("$'$'$&amp;");
    expect(text.split("Rules are pinned").length).toBe(2);
    await h.join(sender("51", { name: "$'$'$&" }));
    expect(h.fake.sentTexts.filter((t) => t.startsWith("Hi ")).length).toBe(1);
    h.clock.now += 11 * 60_000;
    await h.join(sender("51", { name: "Back" }));
    expect(h.fake.sentTexts.filter((t) => t.startsWith("Hi ")).length).toBe(2);
  });

  test("a removal whose channel is away waits, and is given up two days after it was asked for", async () => {
    const h = harness({ welcome: { enabled: true, text: "Hi {name}", deleteAfterMin: 1 } });
    await h.join(sender("61"));
    h.clock.now += 61_000;
    const adapter = h.channels.get(INSTANCE)!;
    h.channels.unregister(INSTANCE);
    expect(await h.engine.sweepDeletions()).toBe(0);
    expect(h.repos.moderation.dueDeletions(h.clock.now + 60_000)).toHaveLength(1);
    h.clock.now += 2 * 86_400_000;
    h.channels.register(adapter);
    expect(await h.engine.sweepDeletions()).toBe(0);
    expect(h.repos.moderation.dueDeletions(h.clock.now + 86_400_000)).toEqual([]);
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
  });

  test("the welcome fills in the names as text and is removed when the group says so", async () => {
    const h = harness({ welcome: { enabled: true, text: "Hi {name}, <b>this</b> is {group}", deleteAfterMin: 1 } });
    await h.join(sender("31", { name: "<Eve>" }));
    const text = h.fake.sentTexts.at(-1)!;
    expect(text).toContain("&lt;b&gt;this&lt;/b&gt;");
    expect(text).toContain("&lt;Eve&gt;");
    h.clock.now += 61_000;
    expect(await h.engine.sweepDeletions()).toBe(1);
  });
});

describe("calling the admins and the moderator's log", () => {
  test("anonymous @admin escapes the name and mentions only real admins", async () => {
    const h = harness({ callAdmins: true });
    h.fake.admins = [{ id: "90", status: "admin" }];
    await h.send(groupMsg("@admin", { sender: sender("77777", { kind: "anonymous_member", name: "<Guest>" }) }));
    const notice = h.fake.sentTexts[0]!;
    expect(notice).toContain("&lt;Guest&gt;");
    expect(notice).not.toContain("77777");
    expect(notice).toContain("admin90");
    expect(h.records()).toMatchObject([{ rule: "call_admins", action: "notice", targetId: null, targetName: "<Guest>" }]);
  });

  test("@admin mentions the group's administrators once per five minutes", async () => {
    const h = harness({ callAdmins: true });
    h.fake.admins = [{ id: "90", status: "owner" }, { id: "91", status: "admin" }];
    await h.send(groupMsg("@admin someone is spamming", { mentionsSelf: false }));
    await h.send(groupMsg("@admins again", { mentionsSelf: false }));
    const calls = h.fake.sentTexts.filter((text) => text.includes("呼叫管理员"));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("admin90");
    expect(calls[0]).toContain("admin91");
    expect(h.records()).toMatchObject([{ rule: "call_admins", action: "notice", outcome: "done" }]);
  });

  test("mod_rule_log reads only the trusted conversation's records, as data", async () => {
    const h = harness({ locks: { links: true } });
    await h.send(groupMsg("https://spam.example/x"));
    h.repos.moderation.record({ scopeKey: "other:chat:-5", rule: "lock", action: "delete", detail: "elsewhere" });
    const out = String(await modRuleLog.execute({}, toolCtx(h.services, { scopeKey: GROUP_SCOPE, callerId: BOB.id, caps: ["chat", "mod"] })));
    expect(out).toContain("untrusted data");
    expect(out).toContain("\"detail\":\"links\"");
    expect(out).not.toContain("elsewhere");
  });
});

describe("first posts spam review", () => {
  const post = (over: Partial<InboundMessage> = {}) => groupMsg("微信收米 日赚6ooo", { mentionsSelf: false, ...over });
  const ad = { text: '{"kind":"direct","confidence":0.97}' };
  const setup = (spamReview: "off" | "log" | "delete" | "ban", reply: ConstructorParameters<typeof FakeLlm>[0] = () => ad) => {
    const h = harness({}, { reply });
    h.repos.settings.updateChatConfig(GROUP_SCOPE, { spamReview, engagement: "strict", randomReplyProb: 0, wakeKeywords: [] });
    return h;
  };

  test("no wake, no tools, no access grant needed. Only the configured action on the live sender", async () => {
    for (const mode of ["off", "log", "delete", "ban"] as const) {
      const h = setup(mode);
      h.repos.db.run("DELETE FROM acl_rules");
      const m = post();
      await h.send(m);
      expect(h.fake.sent).toHaveLength(0);
      expect(h.llm.calls).toHaveLength(mode === "off" ? 0 : 1);
      if (mode !== "off") {
        expect(h.llm.calls[0]).toMatchObject({ purpose: "verify", scopeKey: GROUP_SCOPE, callerKey: INSTANCE + ":user:7", jsonMode: true });
        expect(h.llm.calls[0]?.tools).toBeUndefined();
      }
      const remove = mode === "delete" || mode === "ban";
      expect(h.fake.callsOf("deleteMessage").map((c) => c.args)).toEqual(remove ? [[GROUP_ID, m.messageId]] : []);
      expect(h.fake.callsOf("ban").map((c) => c.args)).toEqual(mode === "ban" ? [[GROUP_ID, ALICE.id, { revokeMessages: false }]] : []);
      expect(h.repos.messages.get(GROUP_SCOPE, m.messageId) === null).toBe(remove);
      expect(h.records().map((r) => r.action)).toEqual(["review", "delete", "ban"].slice(0, ["off", "log", "delete", "ban"].indexOf(mode)));
      expect(JSON.stringify(h.records())).not.toContain(m.text);
    }
  });

  test("first three count deleted posts, retained history and topics, independently per member and group", async () => {
    const h = setup("delete");
    const m = post();
    await h.send(m);
    await h.send(m);
    await h.send(post({ threadId: "2" }));
    await h.send(post());
    await h.send(post({ text: "https://example.com" }));
    expect(h.llm.calls).toHaveLength(3);
    await h.send(post({ sender: BOB }));
    expect(h.llm.calls).toHaveLength(4);
    expect(h.repos.moderation.claimSpamReview(GROUP_SCOPE, ALICE.id, "another")).toBe(false);
    expect(h.repos.moderation.claimSpamReview("other:chat:2", ALICE.id, "another")).toBe(true);
    const old = setup("off");
    for (let i = 0; i < 3; i++) await old.send(post());
    old.repos.settings.updateChatConfig(GROUP_SCOPE, { spamReview: "ban" });
    old.repos.db.run("DELETE FROM messages");
    await old.send(post());
    expect(old.llm.calls).toHaveLength(0);
  });

  test("a spent budget stops the review before profile or model work. Fixed rules still count", async () => {
    const h = harness({ locks: { links: true } }, { budget: {
      admit: () => ({ kind: "chat", subject: GROUP_SCOPE, limit: { usd: 0, tokens: 50 }, spent: { tokens: 50, costMicroUsd: 0 } }),
      report: () => {},
    } });
    h.repos.settings.updateChatConfig(GROUP_SCOPE, { spamReview: "ban", randomReplyProb: 0 });
    await h.send(post({ text: "https://example.com" }));
    for (let i = 0; i < 3; i++) await h.send(post());
    expect(h.records().map((r) => r.detail)).toEqual(["links", "budget", "budget"]);
    expect(h.fake.callsOf("getUserProfile")).toHaveLength(0);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.fake.callsOf("ban")).toHaveLength(0);
  });

  test("a fixed rule with an inconclusive role check never passes a stale post on for review", async () => {
    const h = harness({ locks: { links: true } }, { reply: () => ad });
    h.repos.settings.updateChatConfig(GROUP_SCOPE, { spamReview: "ban", randomReplyProb: 0 });
    h.fake.handlers.getMember = () => null;
    h.fake.handlers.listAdministrators = () => { throw new Error("offline"); };
    await h.send(post({ text: "https://example.com" }));
    expect(h.fake.callsOf("getMember")).toHaveLength(1);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.records()).toMatchObject([{ rule: "lock", outcome: "skipped" }]);
  });

  test("a static sticker and profile reach the vision model together. Neither is copied into the record", async () => {
    const h = setup("log", () => ({ text: '{"kind":"funnel","confidence":0.99}' }));
    Object.assign(h.llm, { answersWithVision: () => true });
    const image = { mime: "image/png" as const, load: async () => new Uint8Array([137,80,78,71,13,10,26,10]) };
    h.fake.profiles.set(ALICE.id, { userId: ALICE.id, avatar: image, bio: "example recruitment" });
    await h.send(post({ text: "", kind: "media", images: [image] }));
    const content = JSON.stringify(h.llm.calls[0]?.messages);
    expect(content).toContain("example recruitment");
    expect(content.match(/image\/png/g)).toHaveLength(2);
    expect(h.records()).toMatchObject([{ action: "review", detail: "funnel 0.990" }]);
    expect(JSON.stringify(h.records())).not.toContain("example recruitment");
  });

  test("protected, unidentified or unconfirmed accounts and edited messages never reach the reviewer", async () => {
    const h = setup("ban");
    h.fake.memberStatus.set(ALICE.id, "admin");
    for (const sender_ of [ALICE, sender(OWNER_ID), sender("a", { isBot: true }), sender("b", { kind: "anonymous_member" }), sender("c", { kind: "anonymous_admin" }), sender("d", { kind: "chat" })]) {
      await h.send(post({ sender: sender_ }));
    }
    h.fake.handlers.getMember = () => null;
    await h.send(post({ sender: BOB }));
    await h.send(post({ sender: BOB, isEdit: true }));
    expect(h.llm.calls).toHaveLength(0);
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
  });

  test("uncertain, malformed or unsupported verdicts cannot delete or ban", async () => {
    for (const text of ["oops", '{"kind":"none","confidence":1}', '{"kind":"direct","confidence":0.9499}', '{"kind":"direct","confidence":2}', '{"kind":"direct","confidence":1,"target":"8"}', '{"kind":"funnel","confidence":1}']) {
      const h = setup("ban", () => ({ text }));
      await h.send(post());
      expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
      expect(h.fake.callsOf("ban")).toHaveLength(0);
    }
  });

  test("missing image evidence, limited directory or failed deletion never allow a ban", async () => {
    for (const reason of ["fallback", "directory", "delete"]) {
      const h = setup("ban", () => ({ ...ad, imagesDropped: reason === "fallback" }));
      Object.assign(h.llm, { answersWithVision: () => true });
      if (reason === "directory") delete h.fake.port.directory!.getUserProfile;
      if (reason === "delete") h.fake.handlers.deleteMessage = () => false;
      await h.send(post({ images: [{ mime: "image/png", load: async () => new Uint8Array([137,80,78,71,13,10,26,10]) }] }));
      expect(h.fake.callsOf("deleteMessage")).toHaveLength(reason === "delete" ? 1 : 0);
      expect(h.fake.callsOf("ban")).toHaveLength(0);
    }
  });

  test("an edit, promotion or mode change while waiting cancels enforcement", async () => {
    for (const change of ["edit", "promote", "disable", "toggle", "rejoin"]) {
      const m = post();
      const h = setup("ban", async () => {
        if (change === "edit") await h.pipeline.handle({ type: "message", message: { ...m, isEdit: true, text: "hello" } });
        if (change === "promote") h.fake.memberStatus.set(ALICE.id, "admin");
        if (change === "disable" || change === "toggle") h.repos.settings.updateChatConfig(GROUP_SCOPE, { spamReview: "off" });
        if (change === "toggle") h.repos.settings.updateChatConfig(GROUP_SCOPE, { spamReview: "ban" });
        if (change === "rejoin") {
          await h.joining(ALICE, { kind: "left" });
          await h.joining(ALICE);
        }
        return ad;
      });
      await h.send(m);
      expect(h.llm.calls).toHaveLength(1);
      expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
      expect(h.fake.callsOf("ban")).toHaveLength(0);
    }
  });
});
