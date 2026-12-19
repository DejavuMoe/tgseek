import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { buildChatPrompt, type PromptInput } from "../src/agent/conversation";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { runAgentLoop, type ToolRunner } from "../src/llm/agent-loop";
import { looksLikeMemberActionClaim } from "../src/llm/guards";
import type { Capability } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { WITHHELD_LABELS } from "../src/tools/groups";
import type { ToolContext } from "../src/tools/types";
import {
  BOT, dmScope, FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, toolCtx,
} from "./helpers";

/**
 * Refusals that tell the truth: the prompt names the kinds of action the
 * speaker is offered nothing of, and a reply that announces a mute, a ban or a
 * deletion in a turn without such a tool is sent back once.
 */
const MEMBER = "7";

function setup() {
  const repos = freshRepos();
  const fake = new FakeChannel();
  const { port, channels } = makePort(repos, fake);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { admins, auth, tools: executor });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  const ctxFor = (callerId: string | null, caps: readonly Capability[] = ["chat"], scopeKey: string = GROUP_SCOPE): ToolContext =>
    toolCtx(services, { callerId, caps, scopeKey, chatTitle: "Group" });
  return { repos, executor, ctxFor };
}

describe("ToolExecutor.withheld", () => {
  test("a member is offered no moderation, automation or administration, and no self-service action that is off", () => {
    const { repos, executor, ctxFor } = setup();
    expect(executor.withheld(ctxFor(MEMBER))).toEqual(["moderation", "automation", "admin"]);
    expect(executor.unavailableKinds(ctxFor(MEMBER))).toEqual(["self_mute", "self_kick", "self_delete", "self_remind", "web_search"]);
    // A switch that is on is no longer unavailable; permission denials stay unchanged.
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600, selfRemind: true });
    expect(executor.withheld(ctxFor(MEMBER))).toEqual(["moderation", "automation", "admin"]);
    expect(executor.unavailableKinds(ctxFor(MEMBER))).toEqual(["self_kick", "self_delete", "web_search"]);
  });

  test("what a caller holds, even in part, is not named; an owner misses nothing", () => {
    const { repos, executor, ctxFor } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600, selfKick: true, selfDeleteMaxMin: 60, selfRemind: true });
    expect(executor.withheld(ctxFor(MEMBER, ["chat", "mod"]))).not.toContain("moderation");
    expect(executor.withheld(ctxFor(MEMBER, ["chat", "mod"]))).toContain("automation");
    expect(executor.withheld(ctxFor(MEMBER, ["chat", "task"]))).not.toContain("automation");
    // A limited rule gives one tool of the group: the group is not "withheld" then.
    const limited: ToolContext = { ...ctxFor(MEMBER), caller: { ...ctxFor(MEMBER).caller, tools: { mod: new Set(["mod_restrict"]) } } };
    expect(executor.withheld(limited)).not.toContain("moderation");
    expect(executor.withheld(toolCtx(makeServicesOf(repos), { callerId: OWNER_ID, scopeKey: GROUP_SCOPE }))).toEqual([]);
    expect(executor.withheld(toolCtx(makeServicesOf(repos), { callerId: OWNER_ID, scopeKey: OWNER_DM }))).toEqual([]);
  });

  test("a direct chat has no group moderation or self-service to withhold", () => {
    const { repos, executor, ctxFor } = setup();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER, chatType: "private", title: "u7" });
    const kinds = executor.withheld(ctxFor(MEMBER, ["chat"], dmScope(MEMBER)));
    for (const kind of ["moderation", "self_mute", "self_kick", "self_delete", "self_remind"]) expect(kinds).not.toContain(kind);
  });

  test("offersMemberActions is true only when something could mute, remove, ban or delete", () => {
    const { repos, executor, ctxFor } = setup();
    expect(executor.offersMemberActions(ctxFor(MEMBER))).toBe(false);
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true });
    expect(executor.offersMemberActions(ctxFor(MEMBER))).toBe(false);
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 });
    expect(executor.offersMemberActions(ctxFor(MEMBER))).toBe(true);
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 0 });
    expect(executor.offersMemberActions(ctxFor(MEMBER, ["chat", "mod"]))).toBe(true);
    // A plugin's or an MCP server's tool may do anything on its platform: the check then stays out of the way.
    executor.register({
      name: "ext_tool", description: "x", schema: z.object({}), anyOf: ["chat"], scopes: ["chat"], group: "plugin:ext", execute: async () => ({}),
    });
    expect(executor.offersMemberActions(ctxFor(MEMBER))).toBe(true);
  });
});

function makeServicesOf(repos: ReturnType<typeof freshRepos>) {
  const { port } = makePort(repos);
  return makeServices(repos, port);
}

describe("looksLikeMemberActionClaim", () => {
  test("matches an announced mute, removal, ban or deleted messages, and skips negations and other deletions", () => {
    const claims = [
      "好的，已经把你禁言 10 分钟了。",
      "已把他踢出群。",
      "该用户已被永久封禁。",
      "抽中了！你被禁言了五分钟。",
      "已经把那几条消息删除了。",
      "已删除你刚才的消息。",
      "Done, I've muted you for ten minutes.",
      "He has been banned.",
      "You are now muted.",
      "I just deleted your last three messages.",
      "Those messages have been removed.",
      "ミュートしました。",
    ];
    for (const text of claims) expect([text, looksLikeMemberActionClaim(text)]).toEqual([text, true]);
    const fine = [
      "这里不能把你禁言：这不是你在这个群可以让我做的事。",
      "我还没把他禁言。",
      "我没有禁言任何人。",
      "已删除这条记忆。",
      "已保存到知识库。",
      "I can't mute you here.",
      "I have not banned anyone.",
      "I've deleted that memory.",
      "I can't tell whether he has been banned.",
      "The file has been removed from the knowledge base.",
      "",
    ];
    for (const text of fine) expect([text, looksLikeMemberActionClaim(text)]).toEqual([text, false]);
  });
});

describe("the agent loop in a turn without such a tool", () => {
  const runner = (ran: string[]): ToolRunner => ({
    definitions: () => [{ name: "memory_save", description: "saves", parameters: { type: "object", properties: {} } }],
    run: async (call) => {
      ran.push(call.name);
      return { content: '{"ok":true}', isError: false };
    },
  });
  const messages = [{ role: "user" as const, content: "mute me" }];

  test("there is no unchecked final round or forced wrap-up", async () => {
    for (const wrap of [false, true]) {
      const llm = new FakeLlm((_p, i) => wrap && !i
        ? { toolCalls: [{ id: "one", name: "memory_save", argumentsJson: "{}" }] }
        : { text: "You are now muted." });
      const result = await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages, tools: runner([]), noMemberActions: true, maxIterations: 1 });
      expect(result.memberActionRefused).toBe(true);
      expect(result.text).toBe("");
    }
  });

  test("a claimed mute is sent back once, even after another tool acted", async () => {
    const ran: string[] = [];
    const llm = new FakeLlm((_p, i) => {
      if (i === 0) return { toolCalls: [{ id: "c1", name: "memory_save", argumentsJson: "{}" }] };
      if (i === 1) return { text: "Done, I've muted you for ten minutes." };
      return { text: "That is not something you may have me do here." };
    });
    const result = await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages, tools: runner(ran), noMemberActions: true });
    expect(result.guardFired).toBe(true);
    expect(result.llmCalls).toBe(3);
    expect(result.text).toBe("That is not something you may have me do here.");
    const check = llm.calls[2]!.messages.at(-1)!;
    expect(check.role).toBe("user");
    expect(String(check.content)).toContain("none of it happened");
    // Without the flag the same turn passes: a tool acted, and the general guard trusts that.
    const plain = new FakeLlm((_p, i) => (i === 0 ? { toolCalls: [{ id: "c1", name: "memory_save", argumentsJson: "{}" }] } : { text: "Done, I've muted you for ten minutes." }));
    const unchecked = await runAgentLoop(plain, { purpose: "chat", slot: "chat", sessionKey: "s", messages, tools: runner([]) });
    expect(unchecked.guardFired).toBe(false);
  });

  test("it also covers a turn that has no tools at all, and never loops", async () => {
    const llm = new FakeLlm(() => ({ text: "He has been banned." }));
    const result = await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages, noMemberActions: true });
    expect(result.guardFired).toBe(true);
    expect(result.llmCalls).toBe(2);
    // A truthful refusal is left alone.
    const honest = new FakeLlm(() => ({ text: "I can't mute you here." }));
    const kept = await runAgentLoop(honest, { purpose: "chat", slot: "chat", sessionKey: "s", messages, noMemberActions: true });
    expect(kept.guardFired).toBe(false);
    expect(kept.llmCalls).toBe(1);
  });
});

describe("the prompt", () => {
  const input = (over: Partial<PromptInput>): PromptInput => ({
    persona: "", now: Date.UTC(2026, 11, 11, 4, 0), timeZone: "UTC", scope: { key: GROUP_SCOPE, type: "chat", instanceId: INSTANCE, chatId: GROUP_ID },
    chatTitle: "Group", me: BOT, caller: { id: MEMBER, name: "Ann", isOwner: false, isAdmin: false }, caps: new Set<Capability>(["chat"]),
    wake: "mention", isOwnerDm: false, memories: [], history: [], annotations: [],
    trigger: { scopeKey: GROUP_SCOPE, messageId: "1", senderId: MEMBER, senderName: "Ann", replyToId: null, kind: "text", content: "mute me", createdAt: Date.UTC(2026, 11, 11, 4, 0) },
    ...over,
  });
  const environment = (p: PromptInput) => String(buildChatPrompt(p)[1]!.content);

  test("names the kinds of action the speaker is offered nothing of, without a tool name", () => {
    const env = environment(input({ withheld: ["moderation", "self_mute"] }));
    const line = env.split("\n").find((l) => l.startsWith("- Not available to the speaker here:"))!;
    expect(line).toContain(WITHHELD_LABELS.moderation);
    expect(line).toContain(WITHHELD_LABELS.self_mute);
    expect(line).toContain("never say it was done");
    expect(line).not.toMatch(/\b(?:mod|self|acl|sys)_[a-z_]+/);
    // Nothing withheld: no such line.
    expect(environment(input({}))).not.toContain("Not available to the speaker here");
    expect(environment(input({ withheld: [] }))).not.toContain("Not available to the speaker here");
  });

  test("tells an owner outside their direct chat which tools wait there, and not to work around it (DU-93)", () => {
    const owner = { caller: { id: OWNER_ID, name: "Owner", isOwner: true, isAdmin: false } };
    const env = environment(input({ ...owner, ownerDmOnlyTools: true }));
    const line = env.split("\n").find((l) => l.includes("work only in the owner's direct chat"))!;
    expect(line).toContain("Do not work around it");
    expect(line).toContain("never read the service's source files");
    expect(environment(input({ ...owner }))).not.toContain("work only in the owner's direct chat");
  });

  test("the labels are plain English without tool names", () => {
    for (const label of Object.values(WITHHELD_LABELS)) {
      expect(label).not.toMatch(/[a-z]+_[a-z]+/);
      expect(label).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
});
