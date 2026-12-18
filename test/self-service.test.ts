import { describe, expect, spyOn, test } from "bun:test";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { purgeDepartedChat } from "../src/db/repo/chat-purge";
import type { LearningOrigin } from "../src/db/repo/outcomes";
import { MAX_PENDING_REMINDERS, REMINDER_MAX_DELAY_MIN, REMINDER_TEXT_MAX, ReminderService } from "../src/features/reminders";
import type { Capability } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import {
  BOT, dmScope, FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, makePort, makeServices, OWNER_ID, PLATFORM, silentLog, toolCtx,
} from "./helpers";

/**
 * What a member may have the bot do to themselves besides muting:
 * `self_kick`, `self_delete`, `self_remind`. Each acts only on the trusted
 * speaker of a live turn and is off until the group switches it on.
 */
const OTHER_GROUP = "-100777";
const MEMBER = "7";
const OTHER = "8";
const MIN = 60_000;

function setup() {
  const repos = freshRepos();
  const fake = new FakeChannel();
  fake.admins = [
    { id: "50", status: "owner" },
    { id: "51", status: "admin" },
  ];
  const { port, channels } = makePort(repos, fake);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { admins, auth });
  for (const chatId of [GROUP_ID, OTHER_GROUP]) {
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId, chatType: "group", title: `Group ${chatId}` });
  }
  const ctxFor = (
    callerId: string | null,
    caps: readonly Capability[] = ["chat"],
    scopeKey: string = GROUP_SCOPE,
    turn: ToolContext["turn"] = { triggerMessageId: "trigger" },
  ): ToolContext => ({ ...toolCtx(services, { callerId, caps, scopeKey, chatTitle: "Test" }), turn });
  const visible = (ctx: ToolContext) => executor.getVisibleTools(ctx).map((tool) => tool.name);
  const run = async (ctx: ToolContext, name: string, args: unknown) => {
    const out = await executor.execute({ id: "c1", name, argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, json: out.isError ? null : (JSON.parse(out.content) as Record<string, unknown>) };
  };
  const autonomous = (live: ToolContext): ToolContext[] => [
    { ...live, job: { id: "job1", title: "Nightly" } },
    { ...live, goalId: "goal1" },
    { ...live, backgroundTaskId: "bg1" },
  ];
  return { repos, fake, port, executor, ctxFor, visible, run, autonomous };
}

describe("the switches", () => {
  test("are off by default, belong to a group only and are set by a moderator", async () => {
    const { repos, ctxFor, run } = setup();
    expect(repos.settings.getChat(GROUP_SCOPE)).toMatchObject({ selfKick: false, selfDeleteMaxMin: 0, selfRemind: false });
    expect((await run(ctxFor(MEMBER), "mod_config_chat", { selfKick: true, selfRemind: true, selfDeleteMaxMin: 60 })).isError).toBe(true);
    expect(repos.settings.getChat(GROUP_SCOPE)).toMatchObject({ selfKick: false, selfDeleteMaxMin: 0, selfRemind: false });

    const set = await run(ctxFor("9", ["chat", "mod"]), "mod_config_chat", { selfKick: true, selfRemind: true, selfDeleteMaxMin: 60 });
    expect(set.json).toMatchObject({ config: { selfKick: true, selfDeleteMaxMin: 60, selfRemind: true, selfMuteMaxSec: 0 } });
    expect(repos.settings.getChat(groupScope(OTHER_GROUP))).toMatchObject({ selfKick: false, selfDeleteMaxMin: 0, selfRemind: false });
    for (const bad of [{ selfDeleteMaxMin: -1 }, { selfDeleteMaxMin: 2881 }, { selfDeleteMaxMin: 1.5 }, { selfKick: "yes" }]) {
      expect((await run(ctxFor("9", ["chat", "mod"]), "mod_config_chat", bad)).isError).toBe(true);
    }
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER, chatType: "private", title: "u7" });
    expect(repos.settings.updateChatConfig(dmScope(MEMBER), { selfKick: true, selfRemind: true, selfDeleteMaxMin: 60 })).toMatchObject({
      selfKick: false, selfDeleteMaxMin: 0, selfRemind: false,
    });
  });

  test("every tool is hidden and refused until its own switch is on, and each switch opens only its own tool", async () => {
    const { repos, ctxFor, visible, run, fake } = setup();
    const tools = ["self_kick", "self_delete", "self_remind", "self_mute"];
    for (const name of tools) {
      expect(visible(ctxFor(MEMBER))).not.toContain(name);
      expect((await run(ctxFor(MEMBER), name, {})).isError).toBe(true);
    }
    const switches: Array<[string, Record<string, unknown>]> = [
      ["self_kick", { selfKick: true }], ["self_delete", { selfDeleteMaxMin: 30 }], ["self_remind", { selfRemind: true }],
    ];
    for (const [name, patch] of switches) {
      repos.settings.updateChatConfig(GROUP_SCOPE, { selfKick: false, selfDeleteMaxMin: 0, selfRemind: false, ...patch });
      expect(visible(ctxFor(MEMBER)).filter((tool) => tool.startsWith("self_"))).toEqual([name]);
      // No moderation tool comes with it, a caller the bot does not serve gets nothing, and the other group is unaffected.
      expect(visible(ctxFor(MEMBER)).filter((tool) => tool.startsWith("mod_"))).toEqual([]);
      expect(visible(ctxFor("9", []))).not.toContain(name);
      expect(visible(ctxFor(MEMBER, ["chat"], groupScope(OTHER_GROUP)))).not.toContain(name);
    }
    expect(fake.callsOf("kick")).toEqual([]);
  });

  test("no job, goal, background task or admin posting as the group is offered any of them", async () => {
    const { repos, ctxFor, visible, run, autonomous, fake } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfKick: true, selfDeleteMaxMin: 60, selfRemind: true });
    const calls: Array<[string, unknown]> = [["self_kick", {}], ["self_delete", {}], ["self_remind", { text: "x", delayMinutes: 5 }]];
    for (const ctx of [...autonomous(ctxFor(MEMBER)), ctxFor(null, ["chat", "mod", "acl"])]) {
      expect(visible(ctx).filter((tool) => tool.startsWith("self_"))).toEqual([]);
      for (const [name, args] of calls) expect((await run(ctx, name, args)).isError).toBe(true);
    }
    expect(fake.callsOf("kick")).toEqual([]);
    expect(fake.callsOf("deleteMessage")).toEqual([]);
    expect(repos.reminders.due(Number.MAX_SAFE_INTEGER)).toEqual([]);
    expect(visible(ctxFor(MEMBER)).filter((tool) => tool.startsWith("self_")).sort()).toEqual(["self_delete", "self_kick", "self_remind"]);
  });
});

describe("self_kick", () => {
  test("removes the speaker and nobody else, whatever the model sends, and never bans", async () => {
    const { repos, fake, ctxFor, run } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfKick: true });
    const out = await run(ctxFor(MEMBER), "self_kick", { targetUserId: OTHER, userId: OTHER, user_id: OTHER, chatId: OTHER_GROUP, permanentBan: true, revokeMessages: true });
    expect(out.json).toMatchObject({ ok: true, action: "self_kicked", canRejoin: true });
    expect(fake.callsOf("kick").map((c) => c.args)).toEqual([[GROUP_ID, MEMBER]]);
    for (const method of ["ban", "mute", "deleteMessage"]) expect(fake.callsOf(method)).toEqual([]);
  });

  test("an owner, the group's creator and its admins are never removed", async () => {
    const { repos, fake, ctxFor, run } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfKick: true });
    for (const [id, caps] of [[OWNER_ID, ["chat", "mod", "system"]], ["50", ["chat", "mod"]], ["51", ["chat", "mod"]]] as const) {
      const out = await run(ctxFor(id, caps), "self_kick", {});
      expect(out.isError).toBe(true);
      expect(out.content).toContain("never removed");
    }
    expect(fake.callsOf("kick")).toEqual([]);
  });

  test("turning it off takes effect on the next call", async () => {
    const { repos, fake, ctxFor, run } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfKick: true });
    const ctx = ctxFor(MEMBER);
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfKick: false });
    expect((await run(ctx, "self_kick", {})).isError).toBe(true);
    expect(fake.callsOf("kick")).toEqual([]);
  });
});

describe("self_delete", () => {
  /** A group with a 60 minute window, messages of two members and one answer of the bot to each. */
  function conversation() {
    const base = setup();
    const { repos } = base;
    const now = Date.now();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfDeleteMaxMin: 60 });
    const say = (messageId: string, senderId: string, agoMin: number) =>
      repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId, senderId, senderName: `u${senderId}`, replyToId: null, kind: "text", content: messageId, createdAt: now - agoMin * MIN });
    say("m1", MEMBER, 180);
    say("m2", MEMBER, 10);
    say("o1", OTHER, 6);
    say("m3", MEMBER, 5);
    say("other-thread", MEMBER, 3);
    repos.db.run("UPDATE messages SET thread_id = 'another' WHERE message_id = 'other-thread'");
    say("trigger", MEMBER, 0);
    const answer = (messageId: string, callerId: string, agoMin: number, origin: LearningOrigin = "member") => {
      const at = now - agoMin * MIN;
      const turnId = `turn-${messageId}`;
      repos.outcomes.record({
        turnId, scopeKey: GROUP_SCOPE, laneKey: `${GROUP_SCOPE}:${callerId}`, callerId, origin, triggerMessageId: null, status: "ok",
        toolCalls: 0, toolErrors: 0, hitLimit: false, guardFired: false, lessons: [], skills: [], startedAt: at, endedAt: at,
      });
      repos.outcomes.linkReplies(GROUP_SCOPE, turnId, [messageId], at);
      say(messageId, BOT.id, agoMin);
    };
    answer("b1", MEMBER, 4);
    answer("b2", OTHER, 3);
    answer("b3", MEMBER, 120);
    answer("g1", MEMBER, 2, "autonomous");
    const deleted = () => base.fake.callsOf("deleteMessage").map((c) => c.args[1] as string);
    const stored = (id: string) => repos.messages.get(GROUP_SCOPE, id) !== null;
    return { ...base, deleted, stored };
  }

  test("with nothing named it deletes the speaker's newest message before the one that asks", async () => {
    const { ctxFor, run, deleted, stored } = conversation();
    const out = await run(ctxFor(MEMBER), "self_delete", {});
    expect(out.json).toMatchObject({ requested: 1, submittedForDeletion: 1, skippedNotTheSpeakers: 0, skippedOutsideWindow: 0, windowMinutes: 60 });
    expect(deleted()).toEqual(["m3"]);
    expect(stored("m3")).toBe(false);
    expect(stored("trigger")).toBe(true);
  });

  test("lastCount takes the newest ones inside the window and never the asking message", async () => {
    const { ctxFor, run, deleted, repos } = conversation();
    const original = repos.messages.get(GROUP_SCOPE, "m2")!;
    repos.messages.upsert({ ...original, messageId: "arrived-during-turn", createdAt: Date.now() });
    repos.db.run("UPDATE messages SET created_at = ? WHERE message_id = 'm1'", [Date.now()]);
    const out = await run(ctxFor(MEMBER), "self_delete", { lastCount: 10 });
    expect(out.json).toMatchObject({ requested: 2, submittedForDeletion: 2 });
    expect(deleted().sort()).toEqual(["m2", "m3"]);
  });

  test("a deleted trigger cannot make a later message with the same timestamp eligible", async () => {
    const { ctxFor, run, deleted, repos } = conversation();
    const trigger = repos.messages.get(GROUP_SCOPE, "trigger")!;
    repos.messages.deleteMany(GROUP_SCOPE, ["trigger"]);
    repos.messages.upsert({ ...trigger, messageId: "later" });
    const ctx = ctxFor(MEMBER, ["chat"], GROUP_SCOPE, { triggerMessageId: "trigger", triggerAt: trigger.createdAt });
    await run(ctx, "self_delete", {});
    expect(deleted()).toEqual(["m3"]);
  });

  test("named messages are deleted only when they are the speaker's and recent enough", async () => {
    const { ctxFor, run, deleted, stored, repos } = conversation();
    // A timestamp adjusted to order the transcript must never extend the deletion window.
    repos.db.run("UPDATE messages SET created_at = ? WHERE message_id = 'm1'", [Date.now()]);
    const out = await run(ctxFor(MEMBER), "self_delete", { msgIds: ["m1", "o1", "b2", "nope", "m2", "b1", "b3", "g1"], userId: OTHER, targetUserId: OTHER });
    expect(out.json).toMatchObject({ requested: 8, submittedForDeletion: 2, skippedNotTheSpeakers: 4, skippedOutsideWindow: 2 });
    expect(deleted().sort()).toEqual(["b1", "m2"]);
    for (const kept of ["m1", "o1", "b2", "b3", "g1"]) expect(stored(kept)).toBe(true);
  });

  test("a reply to someone else's message deletes nothing; a reply to the bot's answer to the speaker deletes it", async () => {
    const { ctxFor, run, deleted } = conversation();
    for (const target of ["o1", "b2"]) {
      const out = await run(ctxFor(MEMBER, ["chat"], GROUP_SCOPE, { triggerMessageId: "trigger", replyToMessageId: target }), "self_delete", {});
      expect(out.json).toMatchObject({ requested: 1, submittedForDeletion: 0, skippedNotTheSpeakers: 1 });
    }
    expect(deleted()).toEqual([]);
    const out = await run(ctxFor(MEMBER, ["chat"], GROUP_SCOPE, { triggerMessageId: "trigger", replyToMessageId: "b1" }), "self_delete", {});
    expect(out.json).toMatchObject({ requested: 1, submittedForDeletion: 1 });
    expect(deleted()).toEqual(["b1"]);
  });

  test("bot_answers counts the answers given to the speaker, not to others and not what ran on its own", async () => {
    const { ctxFor, run, deleted } = conversation();
    const out = await run(ctxFor(MEMBER), "self_delete", { what: "bot_answers", lastCount: 10 });
    expect(out.json).toMatchObject({ requested: 1, submittedForDeletion: 1 });
    expect(deleted()).toEqual(["b1"]);
    // The other member's turn: only their own.
    const other = await run(ctxFor(OTHER), "self_delete", { what: "bot_answers", lastCount: 10 });
    expect(other.json).toMatchObject({ requested: 1, submittedForDeletion: 1 });
    expect(deleted()).toEqual(["b1", "b2"]);
  });

  test("nothing in the window is said plainly, and a narrower window applies at once", async () => {
    const { repos, ctxFor, run, deleted } = conversation();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfDeleteMaxMin: 2 });
    const out = await run(ctxFor(MEMBER), "self_delete", { lastCount: 5 });
    expect(out.json).toMatchObject({ requested: 0, submittedForDeletion: 0, windowMinutes: 2 });
    expect(String(out.json!.note)).toContain("2 minutes");
    const named = await run(ctxFor(MEMBER), "self_delete", { msgIds: ["m3"] });
    expect(named.json).toMatchObject({ submittedForDeletion: 0, skippedOutsideWindow: 1 });
    expect(deleted()).toEqual([]);
    for (const bad of [{ lastCount: 0 }, { lastCount: 21 }, { msgIds: [] }, { what: "everything" }]) {
      expect((await run(ctxFor(MEMBER), "self_delete", bad)).isError).toBe(true);
    }
  });
});

describe("self_remind", () => {
  test("stores the speaker's own note with the turn's message and topic", async () => {
    const { repos, ctxFor, run } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true });
    const before = Date.now();
    const ctx = ctxFor(MEMBER, ["chat"], GROUP_SCOPE, { triggerMessageId: "m9", threadId: "t3" });
    const out = await run(ctx, "self_remind", { text: "  stand up  ", delayMinutes: 90, userId: OTHER, scopeKey: groupScope(OTHER_GROUP) });
    expect(out.json).toMatchObject({ ok: true, action: "reminder_set", text: "stand up", inMinutes: 90, waiting: 1, limit: MAX_PENDING_REMINDERS });
    const [stored] = repos.reminders.pendingOf(GROUP_SCOPE, MEMBER);
    expect(stored).toMatchObject({ scopeKey: GROUP_SCOPE, userId: MEMBER, userName: "u7", text: "stand up", threadId: "t3", replyToId: "m9", status: "pending" });
    expect(stored!.dueAt).toBeGreaterThanOrEqual(before + 90 * MIN);
    expect(stored!.dueAt).toBeLessThanOrEqual(Date.now() + 90 * MIN);
    expect(repos.reminders.pendingOf(GROUP_SCOPE, OTHER)).toEqual([]);
    expect(repos.reminders.pendingOf(groupScope(OTHER_GROUP), MEMBER)).toEqual([]);
  });

  test("a member has a few waiting reminders at most, sees and cancels only their own", async () => {
    const { repos, ctxFor, run } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true });
    for (let i = 1; i <= MAX_PENDING_REMINDERS; i++) {
      expect((await run(ctxFor(MEMBER), "self_remind", { text: `note ${i}`, delayMinutes: i * 10 })).isError).toBe(false);
    }
    const full = await run(ctxFor(MEMBER), "self_remind", { text: "one more", delayMinutes: 5 });
    expect(full.isError).toBe(true);
    expect(full.content).toContain("limit");
    // The limit is per member: another member still has room.
    expect((await run(ctxFor(OTHER), "self_remind", { text: "mine", delayMinutes: 5 })).isError).toBe(false);

    const list = await run(ctxFor(MEMBER), "self_remind", { action: "list" });
    const reminders = list.json!.reminders as Array<{ id: number; text: string }>;
    expect(reminders.map((r) => r.text)).toEqual(["note 1", "note 2", "note 3"]);
    const othersId = repos.reminders.pendingOf(GROUP_SCOPE, OTHER)[0]!.id;
    expect((await run(ctxFor(MEMBER), "self_remind", { action: "cancel", id: othersId })).isError).toBe(true);
    expect(repos.reminders.pendingOf(GROUP_SCOPE, OTHER)).toHaveLength(1);
    expect((await run(ctxFor(MEMBER), "self_remind", { action: "cancel" })).isError).toBe(true);

    const cancelled = await run(ctxFor(MEMBER), "self_remind", { action: "cancel", id: reminders[0]!.id });
    expect(cancelled.json).toMatchObject({ ok: true, action: "reminder_cancelled", waiting: 2 });
    expect((await run(ctxFor(MEMBER), "self_remind", { action: "cancel", id: reminders[0]!.id })).isError).toBe(true);
    expect((await run(ctxFor(MEMBER), "self_remind", { text: "room again", delayMinutes: 5 })).isError).toBe(false);
  });

  test("a reminder needs a note and a delay within the bounds", async () => {
    const { repos, ctxFor, run } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true });
    const bad = [
      {}, { text: "x" }, { delayMinutes: 5 }, { text: "", delayMinutes: 5 }, { text: "x".repeat(REMINDER_TEXT_MAX + 1), delayMinutes: 5 },
      { text: "x", delayMinutes: 0 }, { text: "x", delayMinutes: REMINDER_MAX_DELAY_MIN + 1 }, { text: "x", delayMinutes: 2.5 },
    ];
    for (const args of bad) expect((await run(ctxFor(MEMBER), "self_remind", args)).isError).toBe(true);
    expect(repos.reminders.pendingOf(GROUP_SCOPE, MEMBER)).toEqual([]);
  });
});

describe("ReminderService", () => {
  function service() {
    const base = setup();
    const { repos, port } = base;
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true });
    const clock = { now: 1_800_000_000_000 };
    const reminders = new ReminderService({ repos, port, log: silentLog, now: () => clock.now });
    const add = (text: string, inMin: number, over: { replyToId?: string | null; threadId?: string | null; userName?: string } = {}) =>
      repos.reminders.create({ scopeKey: GROUP_SCOPE, userId: MEMBER, userName: over.userName ?? "Ann", text, dueAt: clock.now + inMin * MIN, replyToId: "m9", ...over }, clock.now);
    const statusOf = (id: number) => repos.db.query<{ status: string }, [number]>("SELECT status FROM reminders WHERE id = ?").get(id)?.status;
    return { ...base, clock, reminders, add, statusOf };
  }

  test("starts polling only once and stays closed after repeated stops", () => {
    const { repos, reminders } = service();
    const due = spyOn(repos.reminders, "due");
    try {
      reminders.start();
      reminders.start();
      expect(due).toHaveBeenCalledTimes(1);
      reminders.stop();
      reminders.stop();
      reminders.start();
      expect(due).toHaveBeenCalledTimes(1);
    } finally {
      reminders.stop();
      due.mockRestore();
    }
  });

  test("a note that is due while the channel is away waits for it", async () => {
    const { repos, port, fake, clock, add, statusOf } = service();
    let up = false;
    const reminders = new ReminderService({ repos, port: { sendHtml: port.sendHtml.bind(port), isAvailable: () => up }, log: silentLog, now: () => clock.now });
    const r = add("stretch", 10);
    clock.now += 10 * MIN;
    expect(await reminders.tick()).toBe(0);
    expect(fake.sent).toEqual([]);
    expect(statusOf(r.id)).toBe("pending");
    up = true;
    expect(await reminders.tick()).toBe(1);
    expect(statusOf(r.id)).toBe("sent");
    // A note of a group that switched reminders off is cancelled when it is due, channel away or not.
    const off = add("cancelled", 1);
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: false });
    clock.now += 2 * MIN;
    up = false;
    await reminders.tick();
    expect(statusOf(off.id)).toBe("cancelled");
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true });
    // Notes waiting for a channel that is away do not keep the notes of another conversation from being posted.
    const waiting = Array.from({ length: 30 }, (_, i) => add(`w${i}`, 1));
    const other = repos.reminders.create({ scopeKey: "tg1:chat:-100999", userId: MEMBER, userName: "Ann", text: "elsewhere", dueAt: clock.now + 2 * MIN, replyToId: null }, clock.now);
    repos.settings.ensureChat({ instanceId: "tg1", platform: "telegram", chatId: "-100999", chatType: "group", title: "Other" });
    repos.settings.updateChatConfig("tg1:chat:-100999", { selfRemind: true });
    clock.now += 5 * MIN;
    const picky = new ReminderService({ repos, port: { sendHtml: port.sendHtml.bind(port), isAvailable: (scope) => scope !== GROUP_SCOPE }, log: silentLog, now: () => clock.now });
    await picky.tick();
    expect(statusOf(waiting[0]!.id)).toBe("pending");
    expect(statusOf(other.id)).not.toBe("pending");
  });

  test("posts the note once when it is due, as a reply in its topic, with nothing read as markup", async () => {
    const { fake, clock, reminders, add, statusOf } = service();
    const r = add("buy <b>milk</b> & [bread](https://example.com)", 10, { threadId: "t3", userName: "A<nn" });
    expect(await reminders.tick()).toBe(0);
    expect(fake.sent).toEqual([]);
    clock.now += 10 * MIN;
    expect(await reminders.tick()).toBe(1);
    expect(fake.sent).toHaveLength(1);
    const [sent] = fake.sent;
    expect(sent!.chatId).toBe(GROUP_ID);
    expect(sent!.opts).toMatchObject({ replyTo: "m9", threadId: "t3" });
    expect(sent!.text).toContain("buy &lt;b&gt;milk&lt;/b&gt; &amp; [bread](https://example.com)");
    expect(sent!.text).toContain("A&lt;nn");
    expect(sent!.text).not.toContain("<a ");
    expect(statusOf(r.id)).toBe("sent");
    expect(await reminders.tick()).toBe(0);
    expect(fake.sent).toHaveLength(1);
  });

  test("uses the group's language", async () => {
    const { repos, fake, clock, reminders, add } = service();
    repos.settings.updateChatConfig(GROUP_SCOPE, { locale: "en" });
    add("tea", 1);
    clock.now += MIN;
    await reminders.tick();
    expect(fake.sent[0]!.text).toContain("here is the reminder you set");
  });

  test("a group that switched reminders off gets none, and one that is a day late is dropped", async () => {
    const { repos, fake, clock, reminders, add, statusOf } = service();
    const late = add("late", 1);
    clock.now += 25 * 60 * MIN;
    expect(await reminders.tick()).toBe(0);
    expect(statusOf(late.id)).toBe("expired");

    const off = add("off", 1);
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: false });
    clock.now += MIN;
    expect(await reminders.tick()).toBe(0);
    expect(statusOf(off.id)).toBe("cancelled");
    expect(fake.sent).toEqual([]);
  });

  test("when the asking message is gone the note is posted on its own; a failed post is not repeated", async () => {
    const { fake, clock, reminders, add, statusOf } = service();
    let n = 0;
    fake.handlers.send = (_chatId: string, _message: unknown, opts?: { replyTo?: string }) => {
      if (opts?.replyTo) throw new Error("reply target not found");
      return `s${++n}`;
    };
    const r = add("alone", 1);
    clock.now += MIN;
    expect(await reminders.tick()).toBe(1);
    expect(fake.callsOf("send")).toHaveLength(2);
    expect(statusOf(r.id)).toBe("sent");

    fake.handlers.send = () => {
      throw new Error("down");
    };
    const lost = add("lost", 1, { replyToId: null });
    clock.now += MIN;
    expect(await reminders.tick()).toBe(0);
    expect(statusOf(lost.id)).toBe("failed");
    expect(await reminders.tick()).toBe(0);
    const timeout = add("uncertain", 1);
    const calls = fake.callsOf("send").length;
    fake.handlers.send = () => { throw new Error("timed out"); };
    clock.now += MIN;
    expect(await reminders.tick()).toBe(0);
    expect(await reminders.tick()).toBe(0);
    expect(fake.callsOf("send")).toHaveLength(calls + 1);
    expect(statusOf(timeout.id)).toBe("failed");
  });

  test("removing the chat removes its reminders", () => {
    const { repos, add } = service();
    add("x", 5);
    expect(purgeDepartedChat(repos.db, GROUP_SCOPE, { removeChat: true, deleteJobs: true })).not.toBeNull();
    expect(repos.reminders.pendingOf(GROUP_SCOPE, MEMBER)).toEqual([]);
  });
});
