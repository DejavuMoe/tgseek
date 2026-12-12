import { describe, expect, test } from "bun:test";
import { createPromiseCheck, SelfServiceGuide } from "../src/agent/self-service-guide";
import { describeHint, healthHints } from "../src/features/health";
import { DAY, record, requests, SELF_REQUESTS, SWITCHES, wanted } from "../src/features/self-service";
import { ActionTokenStore } from "../src/format/action-tokens";
import { scopeFromKey } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { SELF_SERVICE_KINDS } from "../src/tools/groups";
import type { ToolContext } from "../src/tools/types";
import {
  addOwner, dmScope, FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE,
  makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, toolCtx,
} from "./helpers";

function setup() {
  const repos = freshRepos();
  const settings = repos.settings;
  settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "<Study>" });
  addOwner(repos);
  const fake = new FakeChannel();
  const { port } = makePort(repos, fake);
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const services = makeServices(repos, port);
  const executor = createToolExecutor(silentLog);
  const ctx: ToolContext = { ...toolCtx(services, { callerId: "77", scopeKey: GROUP_SCOPE }), turn: { triggerMessageId: "11" } };
  const clock = { now: Date.now() };
  const options = { settings, actions, port, ownerDms: (id: string) => services.owners.dmScopes(id), now: () => clock.now };
  const guide = new SelfServiceGuide(options);
  services.selfService = guide;
  guide.register();
  const run = (args: unknown, context = ctx) => executor.execute({ name: "access_report", argumentsJson: JSON.stringify(args), id: "r" }, context);
  const button = (index: number) => actions.get(fake.sent[0]!.opts!.buttons![index]![0]!.data!)!;
  const hints = () => wanted(settings, settings.listChats(["group"]).filter((c) => c.isMember), clock.now);
  return { repos, settings, services, executor, ctx, run, button, fake, clock, hints, options };
}

describe("declined self-service requests", () => {
  test("only a live member with an id in a group can report a disabled kind, with no other data", async () => {
    const { settings, ctx, run, executor, services, fake } = setup();
    const visible = (patch: Partial<ToolContext>) => executor.visibleNames({ ...ctx, ...patch }).includes("access_report");
    expect(visible({})).toBe(true);
    for (const patch of [
      { caller: { ...ctx.caller, id: null } }, { scope: scopeFromKey(OWNER_DM) }, { goalId: "g" },
      { job: { id: "j", title: "job" } }, { backgroundTaskId: "b" }, { turn: undefined },
      { services: { ...services, selfService: undefined } },
    ]) {
      expect(visible(patch)).toBe(false);
      expect((await run({ kind: "self_kick" }, { ...ctx, ...patch })).isError).toBe(true);
    }
    for (const args of [{ kind: "moderation" }, { kind: "self_delete", text: "private" }, { kind: "self_mute", userId: "33" }, {}]) {
      expect((await run(args)).isError).toBe(true);
    }
    settings.updateChatConfig(GROUP_SCOPE, { selfKick: true });
    expect((await run({ kind: "self_kick" })).isError).toBe(true);
    for (const patch of Object.values(SWITCHES)) settings.updateChatConfig(GROUP_SCOPE, patch);
    expect(visible({})).toBe(false);
    expect(settings.get(SELF_REQUESTS)).toBeNull();
    expect(fake.sent.length).toBe(0);
  });

  test("a persisted cooldown is per group and kind, and reports never change capabilities", async () => {
    const { repos, settings, ctx, run, fake, clock, hints, options } = setup();
    addOwner(repos, "12345");
    addOwner(repos, "777", "other");
    const report = () => run({ kind: "self_remind" });
    await Promise.all([report(), report()]);
    expect(fake.sent.map((m) => m.chatId).sort()).toEqual([OWNER_ID, "12345"].sort());
    expect(fake.sent[0]!.text).toContain("&lt;Study&gt;");
    expect(settings.get(SELF_REQUESTS)).not.toContain("Study");
    expect(settings.getChat(GROUP_SCOPE)?.selfRemind).toBe(false);
    expect(repos.acl.list()).toEqual([]);
    const health = healthHints({ repos }).find((h) => h.code === "self_service_wanted")!;
    expect(health).toMatchObject({ count: 2, scopeKey: GROUP_SCOPE, kind: "self_remind" });
    expect(describeHint(health)).toContain("reminder");
    clock.now += DAY - 1;
    await new SelfServiceGuide(options).declined({ scope: ctx.scope, kind: "self_remind" });
    expect(fake.sent.length).toBe(2);
    await run({ kind: "self_delete" });
    expect(fake.sent.length).toBe(4);
    clock.now++;
    await report();
    expect(fake.sent.length).toBe(6);
    clock.now += 7 * DAY;
    expect(hints()).toEqual([]);
    clock.now += 23 * DAY;
    expect(requests(settings, clock.now).size).toBe(0);
  });

  for (const kind of SELF_SERVICE_KINDS) test("one owner's choice enables only " + kind, async () => {
    const { settings, run, button, hints } = setup();
    await run({ kind });
    const enable = button(0);
    expect(enable.scopeKey).toBe(OWNER_DM);
    expect(enable.allowedUserId).toBe(OWNER_ID);
    expect(enable.requiredCaps).toBe("owner");
    const before = settings.getChat(GROUP_SCOPE)!;
    await enable.run(scopeFromKey(OWNER_DM), OWNER_ID);
    const after = settings.getChat(GROUP_SCOPE)!;
    for (const key of ["selfMuteMaxSec", "selfKick", "selfDeleteMaxMin", "selfRemind"] as const) {
      expect(after[key]).toBe(({ ...before, ...SWITCHES[kind] })[key]);
    }
    expect(hints()).toEqual([]);
  });

  test("another instance's owner, a non-owner and a departed group are refused", async () => {
    const { repos, settings, run, button } = setup();
    addOwner(repos, OWNER_ID, "other");
    await run({ kind: "self_kick" });
    const enable = button(0);
    await enable.run(scopeFromKey(dmScope(OWNER_ID, "other")), OWNER_ID);
    await enable.run(scopeFromKey(dmScope("77")), "77");
    await enable.run(scopeFromKey(OWNER_DM), "77");
    expect(settings.getChat(GROUP_SCOPE)?.selfKick).toBe(false);
    settings.setMembership(GROUP_SCOPE, false);
    await enable.run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(settings.getChat(GROUP_SCOPE)?.selfKick).toBe(false);
  });

  test("keep off suppresses hints and notices for 30 days and invalidates sibling buttons", async () => {
    const { settings, run, button, clock, fake, hints } = setup();
    const report = () => run({ kind: "self_mute" });
    await report();
    const old = button(0);
    await button(1).run(scopeFromKey(OWNER_DM), OWNER_ID);
    await old.run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(settings.getChat(GROUP_SCOPE)?.selfMuteMaxSec).toBe(0);
    fake.calls.length = 0;
    clock.now += 30 * DAY - 1;
    await report();
    expect(fake.sent.length).toBe(0);
    expect(hints()).toEqual([]);
    clock.now++;
    await report();
    expect(fake.sent.length).toBe(1);
    settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 60 });
    await button(0).run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(settings.getChat(GROUP_SCOPE)?.selfMuteMaxSec).toBe(60);
  });

  test("switch edits invalidate both buttons without resetting the daily notice window", async () => {
    const { settings, run, button, fake } = setup();
    await run({ kind: "self_remind" });
    const old = button(0);
    settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true });
    settings.updateChatConfig(GROUP_SCOPE, { selfRemind: false });
    await old.run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(settings.getChat(GROUP_SCOPE)?.selfRemind).toBe(false);
    fake.calls.length = 0;
    await run({ kind: "self_remind" });
    expect(fake.sent.length).toBe(0);
  });

  test("a full ledger never evicts a live cooldown to make room for another notice", () => {
    const rows = new Map();
    for (let i = 0; i < 300; i++) record(rows, String(i), 100)!.noticeAt = 100;
    expect(record(rows, "new", 101)).toBeUndefined();
    expect(record(rows, "new", 100 + DAY)).toBeDefined();
    expect(rows.size).toBe(300);
  });
});

describe("promise checks", () => {
  test("a saved rule gets a note and a hint, with no owner message or switch change", async () => {
    const { settings, services, executor, ctx, hints, fake } = setup();
    const llm = new FakeLlm(() => ({ text: '{"kinds":["self_mute","self_mute","self_delete"]}' }));
    settings.updateChatConfig(GROUP_SCOPE, { selfDeleteMaxMin: 60 });
    services.promiseCheck = createPromiseCheck({ settings, llm, available: () => true, allow: () => true, scrub: (v) => v });
    const owner = { ...ctx, caller: toolCtx(services, { callerId: OWNER_ID, scopeKey: GROUP_SCOPE }).caller };
    const out = await executor.execute({ id: "save", name: "memory_save", argumentsJson: JSON.stringify({ category: "rule", fact: "Members may mute themselves." }) }, owner);
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content).note).toContain("muting");
    expect(llm.calls[0]).toMatchObject({ purpose: "learning", slot: "fast", scopeKey: GROUP_SCOPE });
    expect(hints()).toMatchObject([{ count: 1, kind: "self_mute" }]);
    expect(settings.getChat(GROUP_SCOPE)?.selfMuteMaxSec).toBe(0);
    expect(fake.sent).toEqual([]);
  });

  test("no fast model, budget exhaustion, other scopes, redaction, bad answers and provider errors are harmless", async () => {
    const { settings } = setup();
    const input = { scopeKey: OWNER_DM, scopes: ["global"], text: "a rule" };
    const llm = new FakeLlm(() => ({ text: '{"kinds":["admin"]}' }));
    const defaults = { settings, llm, available: () => true, allow: () => true, scrub: (v: string) => v };
    for (const override of [{ available: () => false }, { allow: () => false }, { scrub: () => "redacted" }]) {
      expect(await createPromiseCheck({ ...defaults, ...override })(input)).toBeUndefined();
    }
    expect(await createPromiseCheck(defaults)({ ...input, scopes: [OWNER_DM] })).toBeUndefined();
    expect(llm.calls.length).toBe(0);
    let allowed = 1;
    expect(await createPromiseCheck({ ...defaults, allow: () => allowed-- > 0 })(input)).toBeUndefined();
    expect(llm.calls.length).toBe(1);
    expect(await createPromiseCheck({ ...defaults, llm: new FakeLlm(() => { throw new Error("offline"); }) })(input)).toBeUndefined();
    expect(settings.get(SELF_REQUESTS)).toBeNull();
  });
});
