import { afterEach, describe, expect, test } from "bun:test";
import { ApprovalService, APPROVAL_APPROVE, type ApprovalExecutor } from "../src/agent/approvals";
import { InboundPipeline } from "../src/agent/inbound";
import { createApprovals } from "../src/agent/wiring";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { ButtonRows } from "../src/channels/types";
import { ActionTokenStore } from "../src/format/action-tokens";
import { t } from "../src/i18n";
import { redact } from "../src/logger";
import { PrivacyGuard } from "../src/privacy";
import { McpManager, MCP_UNATTENDED_REFUSAL } from "../src/mcp/manager";
import { mcpServerConfigSchema } from "../src/mcp/types";
import { scopeFromKey, type Capability } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import type { ToolExecutor } from "../src/tools/executor";
import type { Caller, ToolContext, ToolServices } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import {
  dmScope, FakeChannel, FakeLlm, sender, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, TEST_KEY, toolCtx,
} from "./helpers";

const MEMBER = "7";
const MOD = "8";
const TARGET = "9";
const LIMITED = "10";
const OTHER = "11";
const ADMIN = "51";

const cleanup: (() => unknown)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

type Press = "expired" | "denied" | "ran";

/**
 * A button press checked the way `InboundPipeline.onAction` checks it: the token must exist, belong to the
 * conversation it is pressed in, and the presser must hold its `requiredCaps`, read again just before it runs.
 */
async function press(
  actions: ActionTokenStore, auth: Pick<AuthService, "accessFor" | "isOwner">, token: string,
  opts: { fromId: string; scopeKey: string; messageId?: string },
): Promise<Press> {
  const found = actions.get(token);
  if (!found) return "expired";
  const scope = scopeFromKey(opts.scopeKey);
  if (found.scopeKey !== scope.key || (found.allowedUserId !== undefined && found.allowedUserId !== opts.fromId)) return "denied";
  const required = found.requiredCaps;
  const ok = required === "owner"
    ? auth.isOwner(scope.instanceId, opts.fromId)
    : (await auth.accessFor(opts.fromId, scope).then((access) => required.every((cap) => access.caps.has(cap))));
  if (!ok) return "denied";
  if (actions.get(token) !== found) return "expired";
  await found.run(scope, opts.fromId, { fromName: `user${opts.fromId}`, ...(opts.messageId ? { messageId: opts.messageId } : {}) });
  return "ran";
}

/** The two buttons of the last card the fake channel received. */
function lastCard(fake: FakeChannel): { approve: string; decline: string; text: string } {
  const card = [...fake.sent].reverse().find((message) => (message.opts?.buttons as ButtonRows | undefined)?.length);
  if (!card) throw new Error("no card was sent");
  const [approve, decline] = (card.opts!.buttons as ButtonRows)[0]!;
  return { approve: approve!.data!, decline: decline!.data!, text: card.text };
}

function base() {
  const repos = freshRepos();
  const fake = new FakeChannel();
  fake.admins = [{ id: "50", status: "owner" }, { id: ADMIN, status: "admin" }];
  const { port, channels } = makePort(repos, fake);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  cleanup.push(() => repos.db.close());
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: (key) => owners.isOwnerDm(key), detectPublicIp: false });
  const vault = new SecretsVault(repos.secrets, { key: TEST_KEY, privacy });
  const scrub = (text: string) => privacy.hideServerDetails(redact(text));
  return { repos, fake, port, channels, admins, owners, auth, actions, vault, scrub };
}

/**
 * The real entry point of a button: the channel's `action` event through `InboundPipeline.handle`, which looks the
 * token up, checks its conversation and `requiredCaps`, and runs it. Returns the toast the pipeline answered with.
 */
function pipelineFor(b: ReturnType<typeof base>, services: ToolServices, executor: ToolExecutor) {
  const shutdown = new AbortController();
  cleanup.push(() => shutdown.abort());
  const pipeline = new InboundPipeline({
    timeZone: "Asia/Shanghai", repos: b.repos, port: b.port, llm: new FakeLlm(async () => ({ text: "ok" })), auth: b.auth, admins: b.admins,
    executor, services, tasks: new TaskTracker(), shutdown: shutdown.signal, log: silentLog, actions: b.actions, compactor: null,
    verification: {
      startMemberVerification: async () => undefined, startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined, handleAnswer: async () => undefined,
    },
  });
  return async (data: string, fromId: string, scopeKey: string, messageId = "900"): Promise<string | undefined> => {
    const scope = scopeFromKey(scopeKey);
    const before = b.fake.callsOf("answerAction").length;
    await pipeline.handle({
      type: "action",
      action: {
        instanceId: INSTANCE, platform: PLATFORM, chatId: scope.chatId, chatType: scope.type === "dm" ? "private" : "group",
        actionId: "cb", timestampMs: Date.now(), data, user: sender(fromId), messageId,
      },
    });
    const answers = b.fake.callsOf("answerAction");
    expect(answers.length).toBe(before + 1);
    return answers.at(-1)!.args[1] as string | undefined;
  };
}

const DENIED = t("zh-CN", "chat.action.denied");
const EXPIRED = t("zh-CN", "chat.action.expired");
const lastEdit = (fake: FakeChannel) => (fake.callsOf("edit").at(-1)!.args[2] as { text: string }).text;

// ---------------------------------------------------------------------------------------------------------------------

describe("ApprovalService", () => {
  function core(opts: { ttlMs?: number; slow?: boolean } = {}) {
    const b = base();
    b.repos.acl.grant(GROUP_SCOPE, "user", MEMBER, ["chat"], OWNER_ID);
    b.repos.acl.grant(GROUP_SCOPE, "user", MOD, ["chat", "mod"], OWNER_ID);
    const runs: unknown[] = [];
    const executor: ApprovalExecutor<{ n: number }> = {
      parse: (payload) => payload as { n: number },
      check: async () => null,
      run: async (decision) => {
        runs.push(decision.payload);
        if (opts.slow) await Bun.sleep(20);
        return "ok";
      },
    };
    const make = (actions: ActionTokenStore) => {
      const approvals = new ApprovalService({
        actions, port: b.port, settings: b.repos.settings, auth: b.auth, scrub: (text) => text, log: silentLog,
        ...(opts.ttlMs ? { ttlMs: opts.ttlMs } : {}),
      });
      approvals.register();
      approvals.handle("mcp_tool", executor);
      return approvals;
    };
    const approvals = make(b.actions);
    const submit = (scopeKey = GROUP_SCOPE, requiredCaps: readonly Capability[] | "owner" = ["mod"]) => approvals.submit({
      kind: "mcp_tool", scopeKey, requiredCaps, requester: { id: MEMBER, name: "Member" },
      action: () => "Do the thing", details: '{"n":1}', payload: { n: 1 },
    });
    return { ...b, runs, approvals, submit, make };
  }

  test("paired single-use tokens: Approve revokes Decline, and a double press runs the action once", async () => {
    const c = core({ slow: true });
    const submitted = await c.submit();
    expect(submitted.ok).toBe(true);
    const { approve, decline } = lastCard(c.fake);
    expect(c.actions.get(approve)).toMatchObject({ kind: APPROVAL_APPROVE, scopeKey: GROUP_SCOPE, requiredCaps: ["mod"] });
    // Both presses pass the pipeline's checks before either has finished.
    const outcomes = await Promise.all([
      press(c.actions, c.auth, approve, { fromId: MOD, scopeKey: GROUP_SCOPE, messageId: "500" }),
      press(c.actions, c.auth, approve, { fromId: MOD, scopeKey: GROUP_SCOPE, messageId: "500" }),
    ]);
    expect(outcomes.filter((o) => o === "ran").length).toBeGreaterThanOrEqual(1);
    expect(c.runs).toEqual([{ n: 1 }]);
    expect(c.actions.get(approve)).toBeUndefined();
    expect(c.actions.get(decline)).toBeUndefined();
    expect(c.repos.actionTokens.get(approve)).toBeNull();
    expect(c.repos.actionTokens.get(decline)).toBeNull();
    expect(await press(c.actions, c.auth, decline, { fromId: MOD, scopeKey: GROUP_SCOPE })).toBe("expired");
    expect(await press(c.actions, c.auth, approve, { fromId: MOD, scopeKey: GROUP_SCOPE })).toBe("expired");
    expect(c.runs).toHaveLength(1);
    // The card says who approved it, with the buttons taken away.
    const edit = c.fake.callsOf("edit").at(-1)!;
    expect(edit.args[1]).toBe("500");
    expect((edit.args[2] as { text: string }).text).toContain(t("zh-CN", "approval.state.approved", { name: `user${MOD}` }));
    expect(edit.args[3]).toEqual({ buttons: [] });
  });

  test("Decline runs nothing and closes both buttons", async () => {
    const c = core();
    await c.submit();
    const { approve, decline } = lastCard(c.fake);
    expect(await press(c.actions, c.auth, decline, { fromId: MOD, scopeKey: GROUP_SCOPE, messageId: "500" })).toBe("ran");
    expect(await press(c.actions, c.auth, approve, { fromId: MOD, scopeKey: GROUP_SCOPE })).toBe("expired");
    expect(c.runs).toEqual([]);
    expect((c.fake.callsOf("edit").at(-1)!.args[2] as { text: string }).text).toContain(t("zh-CN", "approval.state.declined", { name: `user${MOD}` }));
  });

  test("a request survives a restart: a new token store and service read the buttons from action_tokens", async () => {
    const c = core();
    await c.submit();
    const { approve, decline } = lastCard(c.fake);
    const restartedActions = new ActionTokenStore({ repo: c.repos.actionTokens });
    c.make(restartedActions);
    expect(await press(restartedActions, c.auth, approve, { fromId: MOD, scopeKey: GROUP_SCOPE })).toBe("ran");
    expect(c.runs).toEqual([{ n: 1 }]);
    expect(restartedActions.get(decline)).toBeUndefined();
    expect(c.repos.actionTokens.get(decline)).toBeNull();
  });

  test("an unauthorized presser, an expired token and another conversation are refused", async () => {
    const c = core();
    await c.submit();
    const { approve } = lastCard(c.fake);
    // The pipeline refuses a member, and the service refuses one that reaches it anyway.
    expect(await press(c.actions, c.auth, approve, { fromId: MEMBER, scopeKey: GROUP_SCOPE })).toBe("denied");
    await c.actions.get(approve)!.run(scopeFromKey(GROUP_SCOPE), MEMBER, {});
    expect(c.runs).toEqual([]);
    expect(c.fake.sentTexts.at(-1)).toContain(t("zh-CN", "approval.refused.authority"));
    expect(c.actions.get(approve)).toBeDefined();
    // Pressed in another conversation: the pipeline refuses, and the service ignores a mismatched scope.
    expect(await press(c.actions, c.auth, approve, { fromId: OWNER_ID, scopeKey: OWNER_DM })).toBe("denied");
    await c.actions.get(approve)!.run(scopeFromKey(OWNER_DM), OWNER_ID, {});
    expect(c.runs).toEqual([]);
    expect(c.actions.get(approve)).toBeDefined();

    const short = core({ ttlMs: 5 });
    await short.submit();
    const lapsed = lastCard(short.fake);
    await Bun.sleep(20);
    expect(await press(short.actions, short.auth, lapsed.approve, { fromId: MOD, scopeKey: GROUP_SCOPE })).toBe("expired");
    expect(short.runs).toEqual([]);
  });

  test("a platform without buttons gets no card and nothing runs", async () => {
    const c = core();
    c.fake.capabilities = { ...c.fake.capabilities, supportsButtons: false };
    expect(await c.submit()).toEqual({ ok: false, reason: "no_buttons" });
    expect(c.fake.sent).toHaveLength(0);
    expect(c.runs).toEqual([]);
    expect(c.approvals.supportsButtons(GROUP_SCOPE)).toBe(false);
  });

  test("a member's request slots: three in ten minutes", () => {
    let now = 1_000_000;
    const c = core();
    const approvals = new ApprovalService({ actions: c.actions, port: c.port, settings: c.repos.settings, auth: c.auth, scrub: (s) => s, now: () => now });
    expect([1, 2, 3, 4].map(() => approvals.takeRequestSlot(GROUP_SCOPE, MEMBER))).toEqual([true, true, true, false]);
    expect(approvals.takeRequestSlot(GROUP_SCOPE, OTHER)).toBe(true);
    now += 10 * 60_000;
    expect(approvals.takeRequestSlot(GROUP_SCOPE, MEMBER)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

/** A Streamable HTTP MCP server with one write tool; records every call. */
function mockMcp(output: string) {
  const calls: { method: string; params?: unknown }[] = [];
  const remote = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { id, method, params } = await req.json() as { id?: number; method: string; params?: unknown };
      calls.push({ method, params });
      if (method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } }, { headers: { "Mcp-Session-Id": "s1" } });
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "write", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
      }
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: output }] } });
    },
  });
  cleanup.push(() => remote.stop(true));
  return { url: remote.url.href, calls, toolCalls: () => calls.filter((c) => c.method === "tools/call") };
}

describe("MCP tools on askTools", () => {
  async function mcpSetup(over: Record<string, unknown> = {}, output = "written") {
    const b = base();
    const { vault } = b;
    const executor = createToolExecutor(silentLog);
    const services = makeServices(b.repos, b.port, { channels: b.channels, admins: b.admins, auth: b.auth, tools: executor });
    const manager = new McpManager(b.repos.mcpServers, executor, { vault, allowDangerousPlugins: false, log: silentLog });
    cleanup.push(() => manager.close());
    const { approvals } = createApprovals({
      actions: b.actions, port: b.port, settings: b.repos.settings, auth: b.auth, mcp: manager, services: () => services, log: silentLog, scrub: b.scrub,
    });
    services.approvals = approvals;
    const remote = mockMcp(output);
    const config = mcpServerConfigSchema.parse({
      id: "sample", name: "Sample", url: remote.url, allowPrivateNetwork: true, enabled: true, askTools: ["write"], ...over,
    });
    const view = await manager.create(config);
    expect(view.status).toBe("connected");
    expect(view.tools).toEqual([expect.objectContaining({ remoteName: "write", askRequired: true, registered: true })]);
    // The setting is kept in `options_json`.
    expect(b.repos.mcpServers.get("sample")?.options.askTools).toEqual(["write"]);
    const toolName = view.tools[0]!.name;
    const ownerCtx: ToolContext = { ...toolCtx(services), turn: { triggerMessageId: "77" } };
    const groupCtx = async (callerId: string): Promise<ToolContext> => {
      const ctx = toolCtx(services, { callerId, scopeKey: GROUP_SCOPE, chatTitle: "Group" });
      const access = await b.auth.accessFor(callerId, ctx.scope);
      return { ...ctx, caller: { ...ctx.caller, caps: access.caps, tools: access.tools }, turn: { triggerMessageId: "78" } };
    };
    const call = (ctx: ToolContext, text = "hello") =>
      executor.execute({ id: "c1", name: toolName, argumentsJson: JSON.stringify({ text, scope_key: "elsewhere" }) }, ctx);
    const pressReal = pipelineFor(b, services, executor);
    return { ...b, executor, manager, remote, ownerCtx, groupCtx, call, pressReal };
  }

  test("a call posts a card and runs nothing; Approve runs it once with the frozen arguments", async () => {
    const s = await mcpSetup();
    expect(s.executor.getVisibleTools(s.ownerCtx).find((tool) => tool.name === "mcp_sample_write")?.description).toContain("approval");
    const out = await s.call(s.ownerCtx);
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content)).toMatchObject({ status: "awaiting_approval", message: "Approval requested from an authorized operator via buttons." });
    expect(s.remote.toolCalls()).toHaveLength(0);
    const card = lastCard(s.fake);
    expect(card.text).toContain("write");
    expect(s.actions.get(card.approve)?.requiredCaps).toBe("owner");
    expect(await press(s.actions, s.auth, card.approve, { fromId: OWNER_ID, scopeKey: OWNER_DM, messageId: "600" })).toBe("ran");
    expect(s.remote.toolCalls()).toEqual([{ method: "tools/call", params: { name: "write", arguments: { text: "hello" } } }]);
    expect((s.fake.callsOf("edit").at(-1)!.args[2] as { text: string }).text).toContain("written");
    expect(await press(s.actions, s.auth, card.approve, { fromId: OWNER_ID, scopeKey: OWNER_DM })).toBe("expired");
    expect(await press(s.actions, s.auth, card.decline, { fromId: OWNER_ID, scopeKey: OWNER_DM })).toBe("expired");
    expect(s.remote.toolCalls()).toHaveLength(1);
  });

  test("vault values in MCP arguments and output are masked on both cards", async () => {
    const secret = "approval-test-mcp-credential";
    const s = await mcpSetup({}, `written ${secret}`);
    s.vault.set({ name: "approval_mcp", kind: "token", value: secret });
    expect((await s.call(s.ownerCtx, `input ${secret}`)).isError).toBe(false);
    const card = lastCard(s.fake);
    expect(card.text).toContain("input ");
    expect(card.text).not.toContain(secret);
    expect(await s.pressReal(card.approve, OWNER_ID, OWNER_DM)).toBeUndefined();
    const edited = lastEdit(s.fake);
    expect(edited).toContain("input ");
    expect(edited).toContain("written ");
    expect(edited).not.toContain(secret);
  });

  test("Decline runs nothing", async () => {
    const s = await mcpSetup();
    await s.call(s.ownerCtx);
    const card = lastCard(s.fake);
    expect(await press(s.actions, s.auth, card.decline, { fromId: OWNER_ID, scopeKey: OWNER_DM, messageId: "600" })).toBe("ran");
    expect(await press(s.actions, s.auth, card.approve, { fromId: OWNER_ID, scopeKey: OWNER_DM })).toBe("expired");
    expect(s.remote.toolCalls()).toHaveLength(0);
  });

  test("a server switched off, or a tool switched off, before the press closes the request without running", async () => {
    const s = await mcpSetup();
    await s.call(s.ownerCtx);
    const first = lastCard(s.fake);
    await s.manager.update("sample", { disabledTools: ["write"] });
    expect(await press(s.actions, s.auth, first.approve, { fromId: OWNER_ID, scopeKey: OWNER_DM, messageId: "600" })).toBe("ran");
    expect(s.remote.toolCalls()).toHaveLength(0);
    expect((s.fake.callsOf("edit").at(-1)!.args[2] as { text: string }).text).toContain(t("zh-CN", "approval.closed.mcpGone"));
    expect(s.actions.get(first.approve)).toBeUndefined();

    await s.manager.update("sample", { disabledTools: [] });
    await s.call(s.ownerCtx);
    const second = lastCard(s.fake);
    await s.manager.update("sample", { enabled: false });
    expect(await press(s.actions, s.auth, second.approve, { fromId: OWNER_ID, scopeKey: OWNER_DM, messageId: "601" })).toBe("ran");
    expect(s.remote.toolCalls()).toHaveLength(0);
  });

  test("an unattended run cannot ask: it fails closed without a card", async () => {
    const s = await mcpSetup();
    const sentBefore = s.fake.sent.length;
    for (const ctx of [
      { ...s.ownerCtx, job: { id: "j1", title: "nightly" } },
      { ...s.ownerCtx, goalId: "g1" },
      { ...s.ownerCtx, backgroundTaskId: "b1" },
      { ...s.ownerCtx, turn: undefined },
    ] as ToolContext[]) {
      const out = await s.call(ctx);
      expect(out.isError).toBe(true);
      expect(out.content).toContain(MCP_UNATTENDED_REFUSAL);
    }
    expect(s.fake.sent.length).toBe(sentBefore);
    expect(s.remote.toolCalls()).toHaveLength(0);
  });

  test("through the real pipeline: the owner approves or declines in their direct chat; another user is refused", async () => {
    const s = await mcpSetup();
    await s.call(s.ownerCtx);
    const first = lastCard(s.fake);
    // Someone else pressing a button of the owner's direct chat: the pipeline refuses before anything runs.
    expect(await s.pressReal(first.approve, MEMBER, dmScope(MEMBER))).toBe(DENIED);
    expect(s.remote.toolCalls()).toHaveLength(0);
    expect(await s.pressReal(first.approve, OWNER_ID, OWNER_DM)).toBeUndefined();
    expect(s.remote.toolCalls()).toHaveLength(1);
    expect(lastEdit(s.fake)).toContain("written");
    expect(await s.pressReal(first.decline, OWNER_ID, OWNER_DM)).toBe(EXPIRED);

    await s.call(s.ownerCtx);
    const second = lastCard(s.fake);
    expect(await s.pressReal(second.decline, OWNER_ID, OWNER_DM)).toBeUndefined();
    expect(await s.pressReal(second.approve, OWNER_ID, OWNER_DM)).toBe(EXPIRED);
    expect(s.remote.toolCalls()).toHaveLength(1);
  });

  test("a tool ordinary members may call is approved by an owner, never by a member (not even the one who asked)", async () => {
    const s = await mcpSetup({ capabilities: ["chat"], scopes: ["chat"], ownerDmOnly: false });
    s.repos.acl.grant(GROUP_SCOPE, "user", MEMBER, ["chat"], OWNER_ID);
    const out = await s.call(await s.groupCtx(MEMBER));
    expect(JSON.parse(out.content)).toMatchObject({ status: "awaiting_approval" });
    const card = lastCard(s.fake);
    expect(s.actions.get(card.approve)?.requiredCaps).toBe("owner");
    expect(await s.pressReal(card.approve, MEMBER, GROUP_SCOPE)).toBe(DENIED);
    // Reaching the gate anyway changes nothing: it re-checks the approver.
    await s.actions.get(card.approve)!.run(scopeFromKey(GROUP_SCOPE), MEMBER, {});
    expect(s.remote.toolCalls()).toHaveLength(0);
    expect(await s.pressReal(card.approve, OWNER_ID, GROUP_SCOPE)).toBeUndefined();
    expect(s.remote.toolCalls()).toHaveLength(1);
  });

  test("a server that grants mod or task in a group: a moderator without task approves through the real pipeline", async () => {
    const s = await mcpSetup({ capabilities: ["mod", "task"], scopes: ["chat"], ownerDmOnly: false });
    s.repos.acl.grant(GROUP_SCOPE, "user", MOD, ["chat", "mod"], OWNER_ID);
    s.repos.acl.grant(GROUP_SCOPE, "user", MEMBER, ["chat"], OWNER_ID);
    await s.call(await s.groupCtx(MOD));
    const card = lastCard(s.fake);
    expect(s.actions.get(card.approve)?.requiredCaps).toEqual(["mod"]);
    expect(await s.pressReal(card.approve, MEMBER, GROUP_SCOPE)).toBe(DENIED);
    expect(s.remote.toolCalls()).toHaveLength(0);
    expect(await s.pressReal(card.approve, MOD, GROUP_SCOPE)).toBeUndefined();
    expect(s.remote.toolCalls()).toEqual([{ method: "tools/call", params: { name: "write", arguments: { text: "hello" } } }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("mod_request (AD-6)", () => {
  function modSetup(opts: { allow?: boolean } = {}) {
    const b = base();
    b.repos.acl.grant(GROUP_SCOPE, "user", MEMBER, ["chat"], OWNER_ID);
    b.repos.acl.grant(GROUP_SCOPE, "user", OTHER, ["chat"], OWNER_ID);
    b.repos.acl.grant(GROUP_SCOPE, "user", MOD, ["chat", "mod"], OWNER_ID);
    b.repos.acl.grant(GROUP_SCOPE, "user", LIMITED, ["chat", "mod"], OWNER_ID, { mod: { maxMuteSec: 120 } });
    if (opts.allow !== false) b.repos.settings.updateChatConfig(GROUP_SCOPE, { allowModRequests: true });
    const executor: ToolExecutor = createToolExecutor(silentLog);
    const services: ToolServices = makeServices(b.repos, b.port, { channels: b.channels, admins: b.admins, auth: b.auth, tools: executor });
    const { approvals } = createApprovals({
      actions: b.actions, port: b.port, settings: b.repos.settings, auth: b.auth, services: () => services, log: silentLog, scrub: b.scrub,
    });
    services.approvals = approvals;
    const ctxOf = async (callerId: string): Promise<ToolContext> => {
      const ctx = toolCtx(services, { callerId, scopeKey: GROUP_SCOPE, chatTitle: "Group" });
      const access = await b.auth.accessFor(callerId, ctx.scope);
      const caller: Caller = { ...ctx.caller, caps: access.caps, tools: access.tools };
      return { ...ctx, caller, turn: { triggerMessageId: "300" } };
    };
    const visible = async (callerId: string) => executor.getVisibleTools(await ctxOf(callerId)).map((tool) => tool.name);
    const request = async (callerId: string, args: Record<string, unknown>) => {
      const out = await executor.execute({ id: "r1", name: "mod_request", argumentsJson: JSON.stringify(args) }, await ctxOf(callerId));
      return { ...out, json: out.isError ? null : (JSON.parse(out.content) as Record<string, unknown>) };
    };
    const mutes = () => b.fake.callsOf("mute");
    const pressReal = pipelineFor(b, services, executor);
    return { ...b, executor, services, approvals, visible, request, mutes, ctxOf, pressReal };
  }

  test("offered only where the group switched it on, and never to someone who moderates", async () => {
    const off = modSetup({ allow: false });
    expect(await off.visible(MEMBER)).not.toContain("mod_request");
    expect(off.repos.settings.getChat(GROUP_SCOPE)?.allowModRequests).toBe(false);
    const on = modSetup();
    expect(on.repos.settings.getChat(GROUP_SCOPE)?.allowModRequests).toBe(true);
    expect(await on.visible(MEMBER)).toContain("mod_request");
    expect(await on.visible(MOD)).not.toContain("mod_request");
    expect(await on.visible(OWNER_ID)).not.toContain("mod_request");
    // Never in a direct chat, never in an unattended run.
    const member = await on.ctxOf(MEMBER);
    expect(on.executor.getVisibleTools({ ...member, job: { id: "j", title: "x" } }).map((tool) => tool.name)).not.toContain("mod_request");
    // A platform without buttons: no request can be made.
    on.fake.capabilities = { ...on.fake.capabilities, supportsButtons: false };
    expect(await on.visible(MEMBER)).not.toContain("mod_request");
  });

  test("a moderator turns it on with mod_config_chat", async () => {
    const s = modSetup({ allow: false });
    const out = await s.executor.execute({ id: "c", name: "mod_config_chat", argumentsJson: '{"allowModRequests":true}' }, await s.ctxOf(MOD));
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content).config.allowModRequests).toBe(true);
    expect(s.repos.settings.getChat(GROUP_SCOPE)?.allowModRequests).toBe(true);
  });

  test("a member's mute request waits for a moderator, who mutes and is recorded with the requester", async () => {
    const s = modSetup();
    const out = await s.request(MEMBER, { action: "mute", targetUserId: TARGET, durationSec: 300, reason: "spam" });
    expect(out.json).toMatchObject({ status: "awaiting_approval" });
    expect(s.mutes()).toHaveLength(0);
    const card = lastCard(s.fake);
    expect(card.text).toContain("spam");
    expect(s.actions.get(card.approve)?.requiredCaps).toEqual(["mod"]);
    // The member cannot approve: the pipeline refuses, and so does the service.
    expect(await press(s.actions, s.auth, card.approve, { fromId: MEMBER, scopeKey: GROUP_SCOPE })).toBe("denied");
    await s.actions.get(card.approve)!.run(scopeFromKey(GROUP_SCOPE), MEMBER, {});
    expect(s.mutes()).toHaveLength(0);
    expect(await press(s.actions, s.auth, card.approve, { fromId: MOD, scopeKey: GROUP_SCOPE, messageId: "700" })).toBe("ran");
    expect(s.mutes()).toHaveLength(1);
    expect(s.mutes()[0]!.args.slice(0, 2)).toEqual([GROUP_ID, TARGET]);
    const until = s.mutes()[0]!.args[2] as number;
    expect(until - Date.now()).toBeGreaterThan(290_000);
    expect(until - Date.now()).toBeLessThanOrEqual(300_000);
    const [row] = s.repos.moderation.list(GROUP_SCOPE);
    expect(row).toMatchObject({ rule: "mod_request", action: "mute", targetId: TARGET, outcome: "done" });
    expect(row!.detail).toContain(MOD);
    expect(row!.detail).toContain(`approved request from u${MEMBER} (${MEMBER}): spam`);
    expect(await press(s.actions, s.auth, card.approve, { fromId: MOD, scopeKey: GROUP_SCOPE })).toBe("expired");
    expect(s.mutes()).toHaveLength(1);
  });

  test("an admin or owner target is refused when asked and again when approved", async () => {
    const s = modSetup();
    for (const target of [ADMIN, OWNER_ID]) {
      const out = await s.request(MEMBER, { action: "mute", targetUserId: target, reason: "loud" });
      expect(out.isError).toBe(true);
      expect(out.content).toContain("Refused");
    }
    const self = await s.request(MEMBER, { action: "mute", targetUserId: MEMBER, reason: "me" });
    expect(self.isError).toBe(true);
    expect(self.content).toContain("self_mute");
    expect(s.fake.sent.filter((m) => m.opts?.buttons)).toHaveLength(0);

    await s.request(MEMBER, { action: "mute", targetUserId: TARGET, durationSec: 120, reason: "spam" });
    const card = lastCard(s.fake);
    // The target became an admin before anyone approved.
    s.fake.memberStatus.set(TARGET, "admin");
    expect(await press(s.actions, s.auth, card.approve, { fromId: MOD, scopeKey: GROUP_SCOPE, messageId: "701" })).toBe("ran");
    expect(s.mutes()).toHaveLength(0);
    expect((s.fake.callsOf("edit").at(-1)!.args[2] as { text: string }).text).toContain(t("zh-CN", "approval.closed.target"));
  });

  test("an approver limited to 120 s cannot approve a 300 s mute; a full moderator still can", async () => {
    const s = modSetup();
    await s.request(MEMBER, { action: "mute", targetUserId: TARGET, durationSec: 300, reason: "spam" });
    const card = lastCard(s.fake);
    expect(await press(s.actions, s.auth, card.approve, { fromId: LIMITED, scopeKey: GROUP_SCOPE, messageId: "702" })).toBe("ran");
    expect(s.mutes()).toHaveLength(0);
    expect(s.fake.sentTexts.at(-1)).toContain(t("zh-CN", "approval.refused.limit"));
    // The request stays open for someone whose grant covers it.
    expect(s.actions.get(card.approve)).toBeDefined();
    expect(await press(s.actions, s.auth, card.approve, { fromId: MOD, scopeKey: GROUP_SCOPE, messageId: "702" })).toBe("ran");
    expect(s.mutes()).toHaveLength(1);
  });

  test("a member may make three requests in ten minutes; the fourth is refused", async () => {
    const s = modSetup();
    for (const id of ["1", "2", "3"]) {
      const out = await s.request(MEMBER, { action: "delete", messageId: id, reason: "spam" });
      expect(out.isError).toBe(false);
    }
    const fourth = await s.request(MEMBER, { action: "delete", messageId: "4", reason: "spam" });
    expect(fourth.isError).toBe(true);
    expect(fourth.content).toContain("3 moderation requests");
    // Another member has slots of their own.
    expect((await s.request(OTHER, { action: "pin", messageId: "5", reason: "rules" })).isError).toBe(false);
  });
  test("through the real pipeline: a member is refused, a moderator approves or declines", async () => {
    const s = modSetup();
    await s.request(MEMBER, { action: "mute", targetUserId: TARGET, durationSec: 300, reason: "spam" });
    const first = lastCard(s.fake);
    expect(await s.pressReal(first.approve, MEMBER, GROUP_SCOPE)).toBe(DENIED);
    expect(await s.pressReal(first.approve, OTHER, GROUP_SCOPE)).toBe(DENIED);
    expect(s.mutes()).toHaveLength(0);
    expect(await s.pressReal(first.approve, MOD, GROUP_SCOPE)).toBeUndefined();
    expect(s.mutes()).toHaveLength(1);
    expect(lastEdit(s.fake)).toContain(t("zh-CN", "approval.state.approved", { name: `user${MOD}` }));
    expect(await s.pressReal(first.decline, MOD, GROUP_SCOPE)).toBe(EXPIRED);

    await s.request(MEMBER, { action: "mute", targetUserId: TARGET, durationSec: 120, reason: "again" });
    const second = lastCard(s.fake);
    expect(await s.pressReal(second.decline, MOD, GROUP_SCOPE)).toBeUndefined();
    expect(lastEdit(s.fake)).toContain(t("zh-CN", "approval.state.declined", { name: `user${MOD}` }));
    expect(await s.pressReal(second.approve, MOD, GROUP_SCOPE)).toBe(EXPIRED);
    expect(s.mutes()).toHaveLength(1);
  });

  test("switching allowModRequests off before the press closes the pending card without acting", async () => {
    const s = modSetup();
    await s.request(MEMBER, { action: "mute", targetUserId: TARGET, durationSec: 300, reason: "spam" });
    const card = lastCard(s.fake);
    s.repos.settings.updateChatConfig(GROUP_SCOPE, { allowModRequests: false });
    expect(await s.pressReal(card.approve, MOD, GROUP_SCOPE)).toBeUndefined();
    expect(s.mutes()).toHaveLength(0);
    expect(s.fake.callsOf("unmute")).toHaveLength(0);
    expect(lastEdit(s.fake)).toContain(t("zh-CN", "approval.state.closed", { reason: t("zh-CN", "approval.closed.unsupported") }));
    expect(s.actions.get(card.approve)).toBeUndefined();
    expect(s.repos.moderation.list(GROUP_SCOPE)).toEqual([]);
  });

  test("a registered vault value in a member's reason is masked on both cards", async () => {
    const secret = "approval-test-mod-credential";
    const s = modSetup();
    s.vault.set({ name: "approval_mod", kind: "token", value: secret });
    await s.request(MEMBER, { action: "delete", messageId: "1", reason: `private ${secret}` });
    const card = lastCard(s.fake);
    expect(card.text).toContain("private ");
    expect(card.text).not.toContain(secret);
    expect(await s.pressReal(card.approve, MOD, GROUP_SCOPE)).toBeUndefined();
    expect(lastEdit(s.fake)).toContain("private ");
    expect(lastEdit(s.fake)).not.toContain(secret);
  });

  test.each(["en", "zh-CN"] as const)("a delete that removes nothing fails on the card and in the record (%s)", async (locale) => {
    const s = modSetup();
    s.repos.settings.updateChatConfig(GROUP_SCOPE, { locale });
    s.fake.handlers.deleteMessage = () => false;
    await s.request(MEMBER, { action: "delete", messageIds: ["1", "2"], reason: "spam" });
    const card = lastCard(s.fake);
    expect(await s.pressReal(card.approve, MOD, GROUP_SCOPE)).toBeUndefined();
    const text = lastEdit(s.fake);
    expect(text).toContain(t(locale, "approval.result.failed", { reason: t(locale, "approval.mod.deleteNone", { requested: 2 }) }));
    expect(text).toContain("0/2");
    expect(text).not.toContain(t(locale, "approval.result.doneEmpty"));
    const [row] = s.repos.moderation.list(GROUP_SCOPE);
    expect(row).toMatchObject({ rule: "mod_request", action: "delete", outcome: "failed", error: "0/2 deleted" });
  });

  test("a delete that removes some messages shows the count and is recorded as a partial failure", async () => {
    const s = modSetup();
    s.fake.handlers.deleteMessage = (_chatId: string, id: string) => id !== "2";
    await s.request(MEMBER, { action: "delete", messageIds: ["1", "2"], reason: "spam" });
    const card = lastCard(s.fake);
    expect(await s.pressReal(card.approve, MOD, GROUP_SCOPE)).toBeUndefined();
    expect(lastEdit(s.fake)).toContain(t("zh-CN", "approval.result.done", { outcome: "1/2" }));
    const [row] = s.repos.moderation.list(GROUP_SCOPE);
    expect(row).toMatchObject({ rule: "mod_request", action: "delete", outcome: "failed", error: "partial: 1/2 deleted" });
  });

  test("a delete that removes every message is recorded as done", async () => {
    const s = modSetup();
    await s.request(MEMBER, { action: "delete", messageIds: ["1", "2"], reason: "spam" });
    expect(await s.pressReal(lastCard(s.fake).approve, MOD, GROUP_SCOPE)).toBeUndefined();
    expect(lastEdit(s.fake)).toContain(t("zh-CN", "approval.result.doneEmpty"));
    expect(s.repos.moderation.list(GROUP_SCOPE)[0]).toMatchObject({ outcome: "done", error: "" });
  });
});
