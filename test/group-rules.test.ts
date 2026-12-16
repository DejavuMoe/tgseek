/**
 * Group rules that need no model (DU-92): decided by code from the channel event, never acting on owners or
 * administrators, every action a record a moderator can read.
 */
import { describe, expect, test } from "bun:test";
import { InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { InboundMemberEvent, InboundMessage, InboundService } from "../src/channels/types";
import {
  commandForOtherBot, DEFAULT_GROUP_RULES, GroupRuleEngine, groupRulesSchema, hasLink, readGroupRules, type GroupRulesInput,
} from "../src/features/group-rules";
import type { LlmRegistry } from "../src/llm/registry";
import { createToolExecutor } from "../src/tools";
import { modRuleLog } from "../src/tools/mod";
import { TaskTracker } from "../src/util/tasks";
import {
  addOwner, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, INSTANCE, makePort, makeServices, OWNER_ID, PLATFORM, sender, silentLog, toolCtx,
} from "./helpers";

const ALICE = sender("7", { name: "Alice", username: "alice" });
const BOB = sender("8", { name: "Bob" });

function harness(rules: GroupRulesInput) {
  const repos = freshRepos();
  const { port, fake, channels } = makePort(repos);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  addOwner(repos);
  const auth = new AuthService(repos.acl, admins, owners);
  const llm = new FakeLlm(() => ({ text: "answer" }));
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
      startMemberVerification: async (_chat, user) => void verified.push(user.id),
      startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined,
      handleAnswer: async () => undefined,
    },
    rules: engine,
    compactor: null,
  });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Test Group" });
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  repos.moderation.saveRulesJson(GROUP_SCOPE, JSON.stringify(groupRulesSchema.parse(rules)));
  const send = async (m: InboundMessage) => {
    await pipeline.handle({ type: "message", message: m });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  const join = async (user = ALICE, over: Partial<InboundMemberEvent> = {}) => {
    await pipeline.handle({ type: "member", event: { instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group", kind: "joined", user, timestampMs: clock.now, ...over } });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  const service = async (over: Partial<InboundService>) => {
    await pipeline.handle({ type: "service", service: { instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group", messageId: "900", kind: "joined", timestampMs: clock.now, ...over } });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  const records = () => repos.moderation.list(GROUP_SCOPE, 100).reverse();
  return { repos, fake, llm, engine, clock, send, join, service, records, verified, pipeline, services };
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
    for (const text of ["node.js and vue.js", "e.g. this", "mail me at a@b.com", "version 1.2.3", "just text"]) expect(hasLink(text)).toBe(false);
    expect(commandForOtherBot("/start@OtherBot", "tgseek_bot")).toBe(true);
    expect(commandForOtherBot("/start@tgseek_bot", "tgseek_bot")).toBe(false);
    expect(commandForOtherBot("/start", "tgseek_bot")).toBe(false);
  });
});

describe("locks and the blocklist", () => {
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

  test("a sender who cannot be confirmed as no administrator is left alone and the record says so", async () => {
    const h = harness({ locks: { links: true } });
    h.fake.handlers.getMember = () => { throw new Error("platform down"); };
    h.fake.handlers.listAdministrators = () => { throw new Error("platform down"); };
    await h.send(groupMsg("https://spam.example/x"));
    expect(h.fake.callsOf("deleteMessage")).toHaveLength(0);
    expect(h.records()).toMatchObject([{ rule: "lock", outcome: "skipped" }]);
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
