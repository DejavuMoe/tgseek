import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CommandRouter } from "../src/agent/commands";
import { buildChatPrompt, type PromptInput } from "../src/agent/conversation";
import { InboundPipeline } from "../src/agent/inbound";
import { buildRuntimeSnapshot } from "../src/agent/runtime-snapshot";
import { createSnapshotFor, type SnapshotDeps } from "../src/agent/wiring";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { InboundMessage } from "../src/channels/types";
import { ActionTokenStore } from "../src/format/action-tokens";
import { KbIndex } from "../src/kb/index";
import { runAgentLoop, type ToolRunner } from "../src/llm/agent-loop";
import {
  looksLikeMemberActionClaim,
  looksLikeOwnActionClaim,
  looksLikeToolDenial,
  looksLikeUnperformedActionClaim,
} from "../src/llm/guards";
import { savePersona } from "../src/llm/persona";
import { agentJobRules, SECURITY_RULES } from "../src/llm/prompts";
import { LlmRegistry } from "../src/llm/registry";
import { messageTextOf } from "../src/llm/types";
import { KnowledgeBase } from "../src/memory/kb";
import { ProfileStore } from "../src/memory/profile";
import { PluginHooks } from "../src/plugins/hooks";
import { PluginScopes } from "../src/plugins/scopes";
import { SandboxRunner } from "../src/sandbox/runner";
import { CAPABILITIES, GLOBAL_SCOPE_KEY, scopeFromKey, type Capability } from "../src/scope";
import { RuntimeSettings } from "../src/settings";
import { ALL_TOOLS, createToolExecutor } from "../src/tools";
import { ToolExecutor, type AnyToolSpec, type ToolFailure } from "../src/tools/executor";
import { WITHHELD_LABELS } from "../src/tools/groups";
import { createPluginScopeTool, type SwitchablePlugin } from "../src/tools/plugins";
import { createSandboxTools } from "../src/tools/sandbox";
import { ToolError, type ToolContext } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { SearchService } from "../src/web/search";
import {
  addOwner, BOT, FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope,
  INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, toolCtx,
} from "./helpers";
import { fullPermissions } from "./plugin-bundles";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

const GROUP = scopeFromKey(GROUP_SCOPE);
const MEMBER = "7";
const OTHER_GROUP_ID = "-100777";
const OTHER_GROUP = groupScope(OTHER_GROUP_ID);

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await Bun.sleep(10);
  }
}

function basePromptInput(over: Partial<PromptInput> = {}): PromptInput {
  const now = Date.UTC(2026, 11, 19, 4, 0);
  return {
    persona: "Test assistant",
    now,
    timeZone: "UTC",
    scope: GROUP,
    chatTitle: "Test Group",
    me: BOT,
    caller: { id: MEMBER, name: "Alice", isOwner: false, isAdmin: false },
    caps: new Set<Capability>(["chat"]),
    wake: "mention",
    isOwnerDm: false,
    memories: [],
    history: [],
    annotations: [],
    trigger: {
      scopeKey: GROUP_SCOPE,
      messageId: "1",
      senderId: MEMBER,
      senderName: "Alice",
      replyToId: null,
      kind: "text",
      content: "hello",
      createdAt: now,
    },
    ...over,
  };
}

// ===========================================================================
// Section 1: Conversation modelOverride in runtime.model & Platform/Capabilities
// ===========================================================================

describe("W1-2 §1: modelOverride in runtime.model & platform awareness", () => {
  test("buildChatPrompt includes Platform line and plain-text guidance when richFormat is plain", () => {
    const weixinMsgs = buildChatPrompt(basePromptInput({
      platform: {
        name: "weixin",
        richFormat: "plain",
        supportsEdit: false,
        supportsButtons: false,
        maxMessageLength: 2048,
      },
    }));
    const weixinEnv = messageTextOf(weixinMsgs[1]!.content);
    expect(weixinEnv).toContain("- Platform: weixin");
    expect(weixinEnv).toContain("format: plain");
    expect(weixinEnv).toContain("renders plain text only");
    expect(weixinEnv).toContain(":::details");
    expect(weixinEnv).toContain("title (url)");

    const tgMsgs = buildChatPrompt(basePromptInput({
      platform: {
        name: "telegram",
        richFormat: "html",
        supportsEdit: true,
        supportsButtons: true,
        maxMessageLength: 4096,
      },
    }));
    const tgEnv = messageTextOf(tgMsgs[1]!.content);
    expect(tgEnv).toContain("- Platform: telegram");
    expect(tgEnv).toContain("format: html");
    expect(tgEnv).not.toContain("renders plain text only");
  });

  test("InboundPipeline passes chat modelOverride to runtime() and platform capabilities into ## Environment", async () => {
    const repos = freshRepos();
    addOwner(repos);
    repos.providers.upsert({
      id: "p1", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", extraHeaders: {}, enabled: true,
    });
    repos.providers.upsertModel({
      providerId: "p1", modelId: "default-chat", displayName: "Default", protocol: null, baseUrl: null, supportsVision: true, enabled: true,
    });
    repos.providers.upsertModel({
      providerId: "p1", modelId: "override-chat", displayName: "Override", protocol: null, baseUrl: null, supportsVision: true, enabled: true,
    });
    repos.providers.assignSlot({
      slot: "chat", providerId: "p1", modelId: "default-chat", temperature: 0.7, maxTokens: 4096, timeoutMs: 30_000, fallbacks: [],
    });
    const registry = new LlmRegistry(repos, silentLog);

    const fake = new FakeChannel(INSTANCE, "weixin", { ...BOT, platform: "weixin" });
    fake.capabilities = {
      richFormat: "plain",
      maxMessageLength: 2000,
      supportsThreads: false,
      supportsEdit: false,
      supportsDelete: false,
      supportsFiles: true,
      supportsTyping: false,
      supportsButtons: false,
      supportsModeration: false,
    };
    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { admins, auth, tools: executor });
    const llm = new FakeLlm(() => ({ text: "ok" }));
    const shutdown = new AbortController();
    cleanup.push(() => shutdown.abort());

    repos.settings.ensureChat({ instanceId: INSTANCE, platform: "weixin", chatId: GROUP_ID, chatType: "group", title: "WeChat Group" });
    repos.settings.updateChatConfig(GROUP_SCOPE, { modelOverride: { providerId: "p1", modelId: "override-chat" } });
    repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);

    const seenOverrides: Array<unknown> = [];
    const pipeline = new InboundPipeline({
      timeZone: "UTC",
      repos,
      port,
      llm,
      auth,
      admins,
      executor,
      services,
      verification: {
        startJoinRequestVerification: async () => {},
        startMemberVerification: async () => "none",
        cancelOnLeave: async () => {},
        handleAnswer: async () => {},
      },
      tasks: new TaskTracker(),
      shutdown: shutdown.signal,
      log: silentLog,
      compactor: null,
      runtime: (opts) => {
        seenOverrides.push(opts?.modelOverride ?? null);
        return { version: "v0.6.20", model: registry.describeSlot("chat", opts?.modelOverride) };
      },
    });

    const msg: InboundMessage = {
      instanceId: INSTANCE,
      platform: "weixin",
      chatId: GROUP_ID,
      chatType: "group",
      chatTitle: "WeChat Group",
      messageId: "101",
      sender: { id: MEMBER, name: "Alice", isBot: false },
      kind: "text",
      text: "@tgseek_bot which model are you?",
      mentionsSelf: true,
      timestampMs: Date.now(),
    };
    await pipeline.handle({ type: "message", message: msg });
    await waitFor(() => llm.calls.length === 1, "model call");

    expect(seenOverrides).toEqual([{ providerId: "p1", modelId: "override-chat" }]);
    const env = messageTextOf(llm.calls[0]!.messages[1]!.content);
    expect(env).toContain("chat model: override-chat");
    expect(env).toContain("- Platform: weixin");
    expect(env).toContain("renders plain text only");
  });
});

// ===========================================================================
// Section 2: Enriched runtimeSnapshot & Explicit Prompt Layer Precedence
// ===========================================================================

describe("W1-2 §2: enriched runtimeSnapshot & explicit prompt layer precedence", () => {
  test("buildRuntimeSnapshot renders searchStatus, enabledPlugins, activeGoals byOwner, and sandboxBusy", () => {
    const busySnap = buildRuntimeSnapshot({
      callerIsOwner: true,
      sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 120, mountEnabled: false },
      sandboxBusy: true,
      searchStatus: { ready: false, mode: "native", problem: "native_unknown" },
      enabledPlugins: ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10", "p11", "p12", "p13"],
      activeGoals: [
        { id: "goal_00000001", title: "Owner Watch", byOwner: true },
        { id: "goal_00000002", title: "Member Watch", byOwner: false },
      ],
    });
    expect(busySnap).toContain("- Web search: currently unavailable (native_unknown).");
    expect(busySnap).toContain("Plugins enabled in this conversation: p1, p2");
    expect(busySnap).toContain("and more (13 in total)");
    expect(busySnap).not.toContain("p13");
    expect(busySnap).toContain('"Owner Watch" (goal_00000001, owner)');
    expect(busySnap).toContain('"Member Watch" (goal_00000002, member)');
    expect(busySnap).toContain("currently running in this workspace");

    // When search is ready and sandbox is unavailable, neither unavailable/busy notice appears.
    const readySnap = buildRuntimeSnapshot({
      callerIsOwner: false,
      sandbox: { available: false, isOwner: false, networkAllowed: false, timeoutMaxSec: 20, mountEnabled: false },
      sandboxBusy: true,
      searchStatus: { ready: true, mode: "backend", problem: null },
      enabledPlugins: [],
    });
    expect(readySnap).not.toContain("Web search: currently unavailable");
    expect(readySnap).not.toContain("currently running in this workspace");
    expect(readySnap).not.toContain("Plugins enabled in this conversation");
  });

  test("createSnapshotFor wires search status, enabled plugins, goal ownership, sandboxBusy, and scoped kbPaths", () => {
    const repos = freshRepos();
    const dir = mkdtempSync(join(tmpdir(), "tgseek-w12-snap-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const settings = new RuntimeSettings(repos.settings);
    const kb = new KnowledgeBase(dir);
    kb.write(GLOBAL_SCOPE_KEY, "rules.md", "# Rules");
    kb.write(GLOBAL_SCOPE_KEY, "global/guide.md", "# Global Guide");
    kb.write(GROUP_SCOPE, "local.md", "# Local");
    kb.write(GROUP_SCOPE, "global/local.md", "# Local in global dir");
    repos.kb.bind("rules.md", GROUP_SCOPE, OWNER_ID);
    repos.kb.bind("global/guide.md", GROUP_SCOPE, OWNER_ID);
    repos.goals.create({ scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Ops Goal", objective: "ops" });
    repos.goals.create({ scopeKey: GROUP_SCOPE, ownerId: MEMBER, byOwner: false, title: "User Goal", objective: "user" });

    const search = new SearchService({
      settings: () => ({ ...settings.values.search, mode: "backend", backend: "brave", secret: null }),
      llm: {
        resolveForRequest: () => { throw new Error("no chat model"); },
        generate: async () => { throw new Error("unused"); },
      },
    });

    const snapshotFor = createSnapshotFor({
      settings,
      sandbox: {
        canUse: (actor) => actor?.caller.isOwner === true,
        snapshots: { workspaceBusy: true },
      },
      multimodal: { configured: () => false },
      vault: { configured: false },
      playbooks: { list: () => [] },
      goals: { store: repos.goals },
      background: { list: () => [] } as unknown as SnapshotDeps["background"],
      kb,
      kbIndex: new KbIndex({ repos, files: kb, embedder: () => null, scrub: (t) => t, tasks: new TaskTracker(), signal: new AbortController().signal }),
      activePlugins: () => 2,
      search,
      enabledPluginsFor: (scopeKey) => (scopeKey === GROUP_SCOPE ? ["rss-watch", "weather"] : []),
    });

    const ownerSnap = snapshotFor({ scope: GROUP, caller: { id: OWNER_ID, isOwner: true, caps: new Set(CAPABILITIES) }, isOwnerDm: false });
    expect(ownerSnap).toContain("- Web search: currently unavailable (no_key).");
    expect(ownerSnap).toContain("Plugins enabled in this conversation: rss-watch, weather.");
    expect(ownerSnap).toContain('"Ops Goal"');
    expect(ownerSnap).toContain(", owner)");
    expect(ownerSnap).toContain('"User Goal"');
    expect(ownerSnap).toContain(", member)");
    expect(ownerSnap).toContain("currently running in this workspace");
    // Global KB files keep their true unprefixed paths with an explicit scope="global" label,
    // including global files whose own path starts with "global/". Conversation files stay plain.
    expect(ownerSnap).toContain('rules.md (shared: kb_read scope="global")');
    expect(ownerSnap).not.toContain("global/rules.md");
    expect(ownerSnap).toContain('global/guide.md (shared: kb_read scope="global")');
    expect(ownerSnap).toMatch(/(?:^|, )local\.md(?:,| \()/);
    expect(ownerSnap).not.toContain('local.md (shared: kb_read scope="global")');
    expect(ownerSnap).toMatch(/(?:^|, )global\/local\.md(?:,| \()/);
    expect(ownerSnap).not.toContain('global/local.md (shared: kb_read scope="global")');
  });

  test("SECURITY_RULES declares explicit layer precedence and agentJobRules states [SKIP]/[FAIL] override persona wording rules", () => {
    expect(SECURITY_RULES).toContain(
      "Security boundaries & live runtime state > Owner's global rules > Persona & output format > Learned lessons & conversation memories",
    );
    const rules = agentJobRules({
      title: "Daily Digest",
      runsIn: "owner DM",
      postsTo: "Ops",
      elsewhere: true,
      requires: [],
    });
    expect(rules).toContain("[SKIP]");
    expect(rules).toContain("[FAIL]");
    expect(rules).toMatch(/override.*persona/i);
    expect(rules).toMatch(/never shown verbatim/i);
  });
});

// ===========================================================================
// Section 3: Separate unavailable vs permission & Structured Tool Errors
// ===========================================================================

describe("W1-2 §3: unavailable vs permission in withheld() & structured tool errors", () => {
  function setupExecutor() {
    const repos = freshRepos();
    addOwner(repos);
    const fake = new FakeChannel();
    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const settings = new RuntimeSettings(repos.settings);
    const dir = mkdtempSync(join(tmpdir(), "tgseek-w12-exec-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const runner = new SandboxRunner({ dataDir: dir, settings: () => settings.values });
    const executor = createToolExecutor(silentLog);
    for (const spec of createSandboxTools(runner)) executor.register(spec);
    const services = makeServices(repos, port, { admins, auth, tools: executor, runtimeSettings: settings });
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
    return { repos, settings, executor, services };
  }

  test("withheld() lists permission denials only; unavailableKinds() lists disabled/unconfigured features", () => {
    const { repos, settings, executor, services } = setupExecutor();
    const memberCtx = toolCtx(services, { callerId: MEMBER, caps: ["chat"], scopeKey: GROUP_SCOPE, chatTitle: "Group" });
    const ownerGroupCtx = toolCtx(services, { callerId: OWNER_ID, caps: CAPABILITIES, scopeKey: GROUP_SCOPE, chatTitle: "Group" });
    const codeMemberCtx = toolCtx(services, { callerId: MEMBER, caps: ["chat", "code"], scopeKey: GROUP_SCOPE, chatTitle: "Group" });

    // Member with chat only: moderation/automation/admin/sandbox are permission denials; self_* and web_search are disabled/unconfigured.
    expect(executor.withheld(memberCtx)).toEqual(["moderation", "automation", "admin", "sandbox"]);
    expect(executor.unavailableKinds(memberCtx)).toEqual(["self_mute", "self_kick", "self_delete", "self_remind", "web_search"]);

    // Turning on self_mute removes it from unavailableKinds (and never touches withheld).
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 300 });
    expect(executor.unavailableKinds(memberCtx)).not.toContain("self_mute");
    expect(executor.withheld(memberCtx)).not.toContain("self_mute");

    // Owner with sandboxMode=off: nothing permission-withheld, sandbox/web_search/self_* are unavailable.
    expect(settings.values.sandboxMode).toBe("off");
    expect(executor.withheld(ownerGroupCtx)).toEqual([]);
    expect(executor.unavailableKinds(ownerGroupCtx)).toContain("sandbox");
    expect(executor.unavailableKinds(ownerGroupCtx)).toContain("web_search");

    // Member with code capability when sandboxMode=off: sandbox is unavailable, NOT a permission denial.
    expect(executor.withheld(codeMemberCtx)).not.toContain("sandbox");
    expect(executor.unavailableKinds(codeMemberCtx)).toContain("sandbox");

    // When web_search IS configured but owner-only, a member sees web_search in withheld(), NOT unavailableKinds().
    const ownerOnlySearch = {
      available: (isOwner: boolean) => isOwner,
      status: () => ({ mode: "backend" as const, provider: "brave" as const }),
      search: async () => ({ source: "brave" as const, results: [] }),
    };
    const memberWithOwnerSearch: ToolContext = { ...memberCtx, services: { ...memberCtx.services, search: ownerOnlySearch } };
    expect(executor.withheld(memberWithOwnerSearch)).toContain("web_search");
    expect(executor.unavailableKinds(memberWithOwnerSearch)).not.toContain("web_search");
  });

  test("buildChatPrompt separates unavailable features from withheld permission refusals & SECURITY_RULES allows truth", () => {
    const msgs = buildChatPrompt(basePromptInput({
      withheld: ["moderation", "admin"],
      unavailable: ["web_search", "self_delete"],
    }));
    const env = messageTextOf(msgs[1]!.content);
    const withheldLine = env.split("\n").find((l) => l.startsWith("- Not available to the speaker here:"))!;
    const unavailableLine = env.split("\n").find((l) => l.startsWith("- Disabled or not configured here (not a permission denial):"))!;
    expect(withheldLine).toContain(WITHHELD_LABELS.moderation);
    expect(withheldLine).not.toContain(WITHHELD_LABELS.web_search);
    expect(unavailableLine).toContain(WITHHELD_LABELS.web_search);
    expect(unavailableLine).toContain(WITHHELD_LABELS.self_delete);
    expect(unavailableLine).toContain("not configured or is turned off");
    expect(SECURITY_RULES).toContain("disabled or not configured");
  });

  test("ToolExecutor.execute gives accurate owner diagnostics, zero-probe member refusals, structured error metadata, and untrustedInput trace hygiene", async () => {
    const { executor, services } = setupExecutor();
    const call = (name: string, args: unknown = {}) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });

    const ownerGroup = toolCtx(services, { callerId: OWNER_ID, caps: CAPABILITIES, scopeKey: GROUP_SCOPE });
    const ownerDm = toolCtx(services, { callerId: OWNER_ID, caps: CAPABILITIES, scopeKey: OWNER_DM });
    const member = toolCtx(services, { callerId: MEMBER, caps: ["chat"], scopeKey: GROUP_SCOPE });

    // Owner calling owner_dm_only tool in group gets accurate reason (both in explain() and execute()).
    expect(executor.explain(ownerGroup).excluded.owner_dm_only).toContain("sys_inspect_chats");
    const dmOnly = await executor.execute(call("sys_inspect_chats", {}), ownerGroup);
    expect(dmOnly).toMatchObject({
      isError: true,
      refused: "not_visible",
      errorCode: "owner_dm_only",
      retryable: false,
      content: "Tool sys_inspect_chats is only available in the owner's direct chat.",
    });

    // Owner calling unavailable sandbox tool gets accurate reason with code.
    const unavail = await executor.execute(call("sandbox_exec", { command: "echo hi" }), ownerDm);
    expect(unavail).toMatchObject({
      isError: true,
      refused: "not_visible",
      errorCode: "unavailable",
      retryable: false,
      content: "Tool sandbox_exec is currently unavailable (sandbox_off).",
    });

    // Non-owner keeps zero-probe refusal for both!
    for (const toolName of ["sys_inspect_chats", "sandbox_exec"]) {
      const refused = await executor.execute(call(toolName, {}), member);
      expect(refused).toMatchObject({
        isError: true,
        refused: "not_visible",
        errorCode: "not_visible",
        retryable: false,
        content: `Tool ${toolName} does not exist or the current user may not use it.`,
      });
    }

    // Invalid JSON and invalid arguments return structured errorCode & retryable.
    const badJson = await executor.execute({ id: "c2", name: "memory_save", argumentsJson: "{bad" }, member);
    expect(badJson).toMatchObject({ isError: true, errorCode: "invalid_json", retryable: false });

    const badArgs = await executor.execute(call("memory_save", { fact: "" }), member);
    expect(badArgs).toMatchObject({ isError: true, errorCode: "invalid_arguments", retryable: false });
    expect(badArgs.content).toContain("Argument validation failed:");

    // ToolError and unexpected throw carry structured metadata.
    const customSpec: AnyToolSpec = {
      name: "test_fail_tool",
      description: "fails",
      schema: z.object({ mode: z.enum(["domain", "crash"]) }),
      anyOf: ["chat"],
      scopes: ["chat", "dm"],
      execute: async ({ mode }) => {
        if (mode === "domain") throw new ToolError("domain refusal");
        throw new Error("boom");
      },
    };
    executor.register(customSpec);
    const domainErr = await executor.execute(call("test_fail_tool", { mode: "domain" }), member);
    expect(domainErr).toMatchObject({ isError: true, errorCode: "tool_error", retryable: false, content: "domain refusal" });
    const crashErr = await executor.execute(call("test_fail_tool", { mode: "crash" }), member);
    expect(crashErr).toMatchObject({ isError: true, errorCode: "execution_failed", retryable: true });
    expect(crashErr.content).toContain("Execution failed: boom");

    // reportFailure on ctx.untrustedInput === true NEVER claims callerIsOwner: true!
    const failures: ToolFailure[] = [];
    executor.onFailure((f) => failures.push(f));
    await executor.execute(call("test_fail_tool", { mode: "domain" }), {
      ...ownerGroup,
      goalId: "goal_deadbeef",
      untrustedInput: true,
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.callerIsOwner).toBe(false);
    expect(failures[0]!.origin).toBe("autonomous");
  });
});

// ===========================================================================
// Section 4: Guards & Agent Loop Improvements
// ===========================================================================

describe("W1-2 §4: guards & agent loop improvements", () => {
  test("ZH_VERBS expansion & looksLikeOwnActionClaim with custom persona selfNames", () => {
    for (const verb of ["撤回", "解禁", "解封", "压缩", "转码", "下载", "安装"]) {
      expect(looksLikeUnperformedActionClaim(`已${verb}完成。`)).toBe(true);
    }
    // Custom self-references caught when selfNames supplied, ignored otherwise.
    expect(looksLikeOwnActionClaim("鱼鱼刚刚删除了那条消息。", ["鱼鱼"])).toBe(true);
    expect(looksLikeOwnActionClaim("鱼鱼已帮你解封了。", ["鱼鱼"])).toBe(true);
    expect(looksLikeOwnActionClaim("鱼鱼已经帮你把视频压缩好了。", ["鱼鱼"])).toBe(true);
    expect(looksLikeOwnActionClaim("鱼鱼刚下载并安装了依赖。", ["鱼鱼"])).toBe(true);
    // Negated or third-party must NOT match.
    expect(looksLikeOwnActionClaim("鱼鱼还没删除那条消息。", ["鱼鱼"])).toBe(false);
    expect(looksLikeOwnActionClaim("管理员刚刚删除了那条消息。", ["鱼鱼"])).toBe(false);
    // Backwards-compatible 1-arg call still works.
    expect(looksLikeOwnActionClaim("我已经删除了那条消息。")).toBe(true);
    expect(looksLikeOwnActionClaim("我已帮你解封。")).toBe(true);
  });

  test("looksLikeMemberActionClaim skips objective third-party / historical reports while keeping direct claims", () => {
    const reports = [
      "管理员昨天把广告号封禁了",
      "原帖已被删除",
      "他去年已被封禁",
      "系统已将其踢出",
      "他去年已被封禁。",
      "管理员把消息删除了。",
      "管理员已把那几条消息删除了。",
      "原帖已被删除。",
      "原帖的消息已被删除。",
      "群主刚刚把他禁言了。",
      "版主已将他踢出群。",
      "系统已封禁该账号。",
      "对方已撤回那条消息。",
      "平台已删除原消息。",
      "他昨天就被禁言了。",
      "他之前已被封禁。",
      "此前已被踢出群。",
      "他曾经被禁言过。",
      "该用户已被管理员封禁。",
      "上周就被踢出群了。",
    ];
    for (const text of reports) {
      expect([text, looksLikeMemberActionClaim(text)]).toEqual([text, false]);
    }

    const directClaims = [
      "按管理员要求已封禁该用户",
      "之前那条消息已删除",
      "管理员说：我已经把你封禁了",
      "已封禁该用户",
      "消息已删除",
      "我刚禁言了张三",
      "已把这条消息删除",
      "根据群主要求已把该用户禁言",
      "替管理员已封禁该用户",
      "已把管理员封禁了",
      "对方发的这条消息已删除",
      "去年那条消息已删除",
      "该用户已被永久封禁。",
      "已封禁。",
      "已禁言。",
      "已踢出。",
      "已把这条消息删除。",
      "我刚禁言了。",
      "消息已删除。",
    ];
    for (const text of directClaims) {
      expect([text, looksLikeMemberActionClaim(text)]).toEqual([text, true]);
    }
  });

  test("looksLikeToolDenial scans first 2000 + last 2000 chars of long (>4000 char) replies", () => {
    const filler = "诊断细节：一切正常。\n".repeat(450); // > 4500 chars
    expect(filler.length).toBeGreaterThan(4_000);
    expect(looksLikeToolDenial(`抱歉，我没有读取文件的工具。\n${filler}`)).toBe(true);
    expect(looksLikeToolDenial(`${filler}\n抱歉，本轮对话没有提供读取文件的工具。`)).toBe(true);
    expect(looksLikeToolDenial(`${filler}\nEverything completed normally.`)).toBe(false);
  });

  test("correctDenial still fires after an unrelated write tool (e.g. memory_save) ran, without repeating acted groups", async () => {
    const repos = freshRepos();
    addOwner(repos);
    const { port } = makePort(repos, new FakeChannel());
    const executor = new ToolExecutor(ALL_TOOLS, silentLog);
    const services = makeServices(repos, port, { tools: executor });
    const ownerGroup = toolCtx(services, { callerId: OWNER_ID, caps: CAPABILITIES, scopeKey: GROUP_SCOPE });

    const ran: string[] = [];
    const baseRunner = executor.runner(ownerGroup, undefined, { lane: "w12-acted-denial" });
    const spyRunner: ToolRunner = {
      definitions: () => baseRunner.definitions(),
      readOnly: (n) => baseRunner.readOnly?.(n) ?? false,
      correctDenial: (reply, req, called) => baseRunner.correctDenial!(reply, req, called),
      run: async (c, l) => {
        ran.push(c.name);
        return baseRunner.run(c, l);
      },
    };

    // Round 0: calls memory_save (write tool in core -> acted=true).
    // Round 1: falsely claims it has no tool to delete messages (moderation group untouched!).
    // Round 2: after correction attaches moderation, model finishes cleanly.
    const llm = new FakeLlm((_p, n) => {
      if (n === 0) return { toolCalls: [{ id: "m1", name: "memory_save", argumentsJson: JSON.stringify({ fact: "rule" }) }] };
      if (n === 1) return { text: "我已经记住了规则，但我没有删除消息的工具。" };
      return { text: "已处理。" };
    });
    const res = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat",
      sessionKey: "s1",
      request: "记住这条规则，并且删除消息",
      messages: [{ role: "user", content: "记住这条规则，并且删除消息" }],
      tools: spyRunner,
    });
    expect(res.denialCorrected).toBe(true);
    expect(res.llmCalls).toBe(3);
    expect(ran).toEqual(["memory_save"]);
    const retryTools = (llm.calls[2]!.tools ?? []).map((t) => t.name);
    expect(retryTools).toContain("mod_delete_batch");
    expect(String(llm.calls[2]!.messages.at(-1)!.content)).toContain("Do not repeat");

    // If a moderation tool ALREADY ran in this turn, denying moderation must NOT re-trigger correction.
    const modAlready = new FakeLlm((_p, n) => {
      if (n === 0) return { toolCalls: [{ id: "d1", name: "mod_restrict", argumentsJson: JSON.stringify({ targetUserId: MEMBER, durationSeconds: 60 }) }] };
      return { text: "我没有删除消息的工具。" };
    });
    const res2 = await runAgentLoop(modAlready, {
      purpose: "chat",
      slot: "chat",
      sessionKey: "s2",
      request: "禁言并删除消息",
      messages: [{ role: "user", content: "禁言并删除消息" }],
      tools: executor.runner(ownerGroup, undefined, { lane: "w12-mod-acted" }),
    });
    expect(res2.denialCorrected).toBeUndefined();
    expect(res2.llmCalls).toBe(2);
  });

  test("runAgentLoop uses JOB_LIMIT_NOTICE only for purpose === 'job' && slot === 'agent', not playbook planner loops", async () => {
    const readTool = {
      definitions: () => [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }],
      readOnly: () => true,
      run: async () => ({ content: "partial", isError: false }),
    };

    const agentLlm = new FakeLlm((p) =>
      p.toolChoice === "none" ? { text: "[FAIL] Ran out of rounds before fetching data." } : { toolCalls: [{ id: "t1", name: "read", argumentsJson: "{}" }] },
    );
    const agentRes = await runAgentLoop(agentLlm, {
      purpose: "job",
      slot: "agent",
      sessionKey: "job-agent-1",
      maxIterations: 2,
      messages: [{ role: "user", content: "collect data" }],
      tools: readTool,
    });
    expect(agentRes.hitIterationLimit).toBe(true);
    const agentWrapUp = String(agentLlm.calls.at(-1)!.messages.at(-1)!.content);
    expect(agentWrapUp).toContain("[FAIL]");
    expect(agentWrapUp).toContain("scheduled job");

    // Plugin playbook analysis loops run with purpose: "job", slot: "planner" where [FAIL] is NOT intercepted.
    const plannerLlm = new FakeLlm((p) =>
      p.toolChoice === "none" ? { text: "Partial summary." } : { toolCalls: [{ id: "t1", name: "read", argumentsJson: "{}" }] },
    );
    const plannerRes = await runAgentLoop(plannerLlm, {
      purpose: "job",
      slot: "planner",
      sessionKey: "playbook-1",
      maxIterations: 2,
      messages: [{ role: "user", content: "analyze data" }],
      tools: readTool,
    });
    expect(plannerRes.hitIterationLimit).toBe(true);
    const plannerWrapUp = String(plannerLlm.calls.at(-1)!.messages.at(-1)!.content);
    expect(plannerWrapUp).not.toContain("[FAIL]");
    expect(plannerWrapUp).toContain("tool rounds of this turn are used up");
  });

  test("InboundPipeline passes custom persona self-name into agent-loop own-action guard", async () => {
    const repos = freshRepos();
    addOwner(repos);
    savePersona(repos.settings, { identity: "你叫「鱼鱼」，平时自称「鱼鱼」，禁止使用「我」。" });
    const fake = new FakeChannel();
    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { admins, auth, tools: executor });
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
    repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);

    // Round 0: read-only tool call (memory_search).
    // Round 1: hallucinated own-action claim using persona self-name "鱼鱼" (no "我"!).
    // Round 2: guard retries and model answers truthfully.
    const llm = new FakeLlm((_p, i) => {
      if (i === 0) return { toolCalls: [{ id: "s1", name: "memory_search", argumentsJson: JSON.stringify({ keyword: "x" }) }] };
      if (i === 1) return { text: "鱼鱼已经帮你把记忆更新保存好了。" };
      return { text: "鱼鱼只查询了记录，还没有保存。" };
    });
    const shutdown = new AbortController();
    cleanup.push(() => shutdown.abort());
    let guardFired = false;
    const pipeline = new InboundPipeline({
      timeZone: "UTC",
      repos,
      port,
      llm,
      auth,
      admins,
      executor,
      services,
      verification: {
        startJoinRequestVerification: async () => {},
        startMemberVerification: async () => "none",
        cancelOnLeave: async () => {},
        handleAnswer: async () => {},
      },
      tasks: new TaskTracker(),
      shutdown: shutdown.signal,
      log: silentLog,
      compactor: null,
      onTurnDone: (info) => { guardFired = info.guardFired; },
    });

    await pipeline.handle({
      type: "message",
      message: {
        instanceId: INSTANCE,
        platform: PLATFORM,
        chatId: GROUP_ID,
        chatType: "group",
        chatTitle: "Group",
        messageId: "201",
        sender: { id: OWNER_ID, name: "Owner", isBot: false },
        kind: "text",
        text: "@tgseek_bot 更新一下记忆",
        mentionsSelf: true,
        timestampMs: Date.now(),
      },
    });
    await waitFor(() => llm.calls.length === 3, "guard retry on custom persona name");
    expect(guardFired).toBe(true);
  });
});

// ===========================================================================
// Section 5: plugin_scope Owner-DM Target Support
// ===========================================================================

describe("W1-2 §5: plugin_scope owner target support", () => {
  const PLUGINS: SwitchablePlugin[] = [
    { id: "observer", name: "Chat Observer", description: "Reads messages.", uses: ["observe:message"] },
    { id: "tooly", name: "Tooly", description: "Adds a tool.", uses: [] },
  ];

  function setupPluginScope() {
    const repos = freshRepos();
    addOwner(repos);
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Alpha Group", username: "alphagrp" });
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OTHER_GROUP_ID, chatType: "group", title: "Beta Group", username: "betagrp" });
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-100999", chatType: "channel", title: "News Channel", username: "newsch" });
    repos.settings.ensureChat({ instanceId: "other-inst", platform: PLATFORM, chatId: "-555", chatType: "group", title: "Foreign Group" });
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "999", chatType: "private", title: "Other Member DM" });
    const scopes = new PluginScopes(repos.pluginScopes);
    scopes.declare("observer", fullPermissions({ automation: ["observe:message"] }));
    scopes.declare("tooly", fullPermissions({ tools: ["demo_tool"] }));
    const executor = new ToolExecutor([createPluginScopeTool({ scopes, running: () => PLUGINS })], silentLog);
    const services = makeServices(repos, makePort(repos).port, { tools: executor });
    const run = async (ctx: ToolContext, args: Record<string, unknown>) => {
      const out = await executor.execute({ id: "p1", name: "plugin_scope", argumentsJson: JSON.stringify(args) }, ctx);
      return out.isError ? { error: out.content } : (JSON.parse(out.content) as Record<string, unknown>);
    };
    return { repos, scopes, services, run };
  }

  test("owner in DM can inspect and switch plugins for a target group by scope_key, @username, title or chat_id", async () => {
    const { scopes, services, run } = setupPluginScope();
    const ownerDm = toolCtx(services, { callerId: OWNER_ID, scopeKey: OWNER_DM });

    const enabled = await run(ownerDm, { action: "enable", plugin: "observer", target: "@betagrp" });
    expect(enabled).toMatchObject({ ok: true, scopeKey: OTHER_GROUP, plugin: { id: "observer", enabledHere: true, decidedHere: true } });
    expect(scopes.isEnabled("observer", OTHER_GROUP)).toBe(true);
    expect(scopes.isEnabled("observer", OWNER_DM)).toBe(false);

    const listed = await run(ownerDm, { action: "list", target: "Beta Group" });
    expect(listed).toMatchObject({
      scopeKey: OTHER_GROUP,
      plugins: expect.arrayContaining([expect.objectContaining({ id: "observer", enabledHere: true })]),
    });

    const disabled = await run(ownerDm, { action: "disable", plugin: "observer", target: OTHER_GROUP_ID });
    expect(disabled).toMatchObject({ ok: true, scopeKey: OTHER_GROUP, plugin: { id: "observer", enabledHere: false } });
    expect(scopes.isEnabled("observer", OTHER_GROUP)).toBe(false);

    const reset = await run(ownerDm, { action: "default", plugin: "observer", target: OTHER_GROUP });
    expect(reset).toMatchObject({ ok: true, scopeKey: OTHER_GROUP, plugin: { id: "observer", decidedHere: false } });

    // Broadcast channels are refused as target.
    const channelErr = await run(ownerDm, { action: "enable", plugin: "observer", target: "@newsch" });
    expect(channelErr.error).toBeDefined();
  });

  test("target is refused outside owner DM, across channel instances, and for another member's private DM", async () => {
    const { scopes, services, run } = setupPluginScope();
    const ownerGroup = toolCtx(services, { callerId: OWNER_ID, caps: CAPABILITIES, scopeKey: GROUP_SCOPE, isOwner: true });
    const ownerDm = toolCtx(services, { callerId: OWNER_ID, caps: CAPABILITIES, scopeKey: OWNER_DM, isOwner: true });
    expect(ownerGroup.isOwnerDm).toBe(false);
    expect(ownerDm.isOwnerDm).toBe(true);
    const modCtx = toolCtx(services, { callerId: MEMBER, caps: ["chat", "mod"], scopeKey: GROUP_SCOPE, isOwner: false });

    // (a) Owner in a public group MUST NOT inspect or toggle another group's plugins (prevents state leak in group).
    const ownerGroupList = await run(ownerGroup, { action: "list", target: OTHER_GROUP });
    expect(ownerGroupList.error).toContain("Managing plugins for another conversation is only available in the owner's direct chat.");
    const ownerGroupEnable = await run(ownerGroup, { action: "enable", plugin: "observer", target: OTHER_GROUP });
    expect(ownerGroupEnable.error).toContain("Managing plugins for another conversation is only available in the owner's direct chat.");
    expect(scopes.isEnabled("observer", OTHER_GROUP)).toBe(false);

    // (b) Owner in DM MUST NOT inspect or toggle a group on a foreign channel instance.
    const foreignGroup = "other-inst:chat:-555";
    const foreignList = await run(ownerDm, { action: "list", target: foreignGroup });
    expect(foreignList.error).toContain("Can only manage plugins for groups on the same channel instance.");
    const foreignEnable = await run(ownerDm, { action: "enable", plugin: "observer", target: foreignGroup });
    expect(foreignEnable.error).toContain("Can only manage plugins for groups on the same channel instance.");
    expect(scopes.isEnabled("observer", foreignGroup)).toBe(false);

    // (c) Owner in DM MUST NOT target another member's private DM.
    const memberDm = `${INSTANCE}:dm:999`;
    const memberDmList = await run(ownerDm, { action: "list", target: memberDm });
    expect(memberDmList.error).toBeDefined();
    const memberDmEnable = await run(ownerDm, { action: "enable", plugin: "observer", target: memberDm });
    expect(memberDmEnable.error).toBeDefined();
    expect(scopes.isEnabled("observer", memberDm)).toBe(false);

    // Non-owner moderator in a group is also refused.
    const modDenied = await run(modCtx, { action: "enable", plugin: "observer", target: OTHER_GROUP });
    expect(modDenied.error).toContain("Managing plugins for another conversation is only available in the owner's direct chat.");
    expect(scopes.isEnabled("observer", OTHER_GROUP)).toBe(false);
    expect(scopes.isEnabled("observer", GROUP_SCOPE)).toBe(false);
  });
});

// ===========================================================================
// Section 6: Limited-mod accessFor() Paths (Buttons & Commands)
// ===========================================================================

describe("W1-2 §6: limited-mod accessFor() in button callbacks & plugin commands", () => {
  test("button callbacks use auth.accessFor(): limited-mod cannot press general mod buttons, can press chat buttons, full mod can press mod buttons", async () => {
    const repos = freshRepos();
    addOwner(repos);
    const fake = new FakeChannel();
    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const actions = new ActionTokenStore({ repo: repos.actionTokens });
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { admins, auth, tools: executor });
    const shutdown = new AbortController();
    cleanup.push(() => shutdown.abort());

    // Spy on auth.accessFor vs capabilitiesFor
    let accessForCalls = 0;
    const origAccessFor = auth.accessFor.bind(auth);
    auth.accessFor = async (uid, scope) => {
      accessForCalls++;
      return origAccessFor(uid, scope);
    };

    const pipeline = new InboundPipeline({
      timeZone: "UTC",
      repos,
      port,
      llm: new FakeLlm(() => ({ text: "ok" })),
      auth,
      admins,
      executor,
      services,
      actions,
      verification: {
        startJoinRequestVerification: async () => {},
        startMemberVerification: async () => "none",
        cancelOnLeave: async () => {},
        handleAnswer: async () => {},
      },
      tasks: new TaskTracker(),
      shutdown: shutdown.signal,
      log: silentLog,
      compactor: null,
    });

    // Limited mod: ONLY mod_delete_batch (holds chat cap + named mod tool, NOT full mod cap)
    repos.acl.grant(GROUP_SCOPE, "user", MEMBER, ["chat", "mod"], OWNER_ID, { mod: { only: ["mod_delete_batch"] } });
    // Full mod: user 8
    repos.acl.grant(GROUP_SCOPE, "user", "8", ["chat", "mod"], OWNER_ID);

    const ran: string[] = [];
    const generalModBtn = actions.issue({
      kind: "general_mod",
      scopeKey: GROUP_SCOPE,
      requiredCaps: ["mod"],
      payload: null,
      handler: (c) => { ran.push(`general:${c.fromId}`); },
    });
    const chatBtn = actions.issue({
      kind: "chat_btn",
      scopeKey: GROUP_SCOPE,
      requiredCaps: ["chat"],
      payload: null,
      handler: (c) => { ran.push(`chat:${c.fromId}`); },
    });

    const press = async (data: string, userId: string) => {
      const before = fake.callsOf("answerAction").length;
      await pipeline.handle({
        type: "action",
        action: {
          instanceId: INSTANCE,
          platform: PLATFORM,
          actionId: "cb-1",
          chatId: GROUP_ID,
          chatType: "group",
          user: { id: userId, name: `u${userId}`, isBot: false },
          data,
          timestampMs: Date.now(),
        },
      });
      return fake.callsOf("answerAction").slice(before)[0]?.args;
    };

    // Limited mod MUST be denied general mod button (zero privilege escalation!)
    const deniedGeneral = await press(generalModBtn, MEMBER);
    expect(deniedGeneral?.[2]).toBe(true);
    expect(ran).toEqual([]);
    expect(accessForCalls).toBeGreaterThanOrEqual(1);

    // Limited mod IS allowed a button requiring only ["chat"]
    const okChat = await press(chatBtn, MEMBER);
    expect(okChat?.[2]).toBe(false);
    expect(ran).toEqual([`chat:${MEMBER}`]);

    // Full mod IS allowed general mod button
    const okGeneral = await press(generalModBtn, "8");
    expect(okGeneral?.[2]).toBe(false);
    expect(ran).toEqual([`chat:${MEMBER}`, "general:8"]);
  });

  test("plugin command declaring anyOf: ['mod'] is refused & hidden from /help for limited-mod, allowed for full mod", async () => {
    const repos = freshRepos();
    addOwner(repos);
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
    repos.settings.updateChatConfig(GROUP_SCOPE, { locale: "en" });
    const fake = new FakeChannel();
    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const pluginScopes = new PluginScopes(repos.pluginScopes);
    const hooks = new PluginHooks({ scopes: pluginScopes, log: silentLog });
    pluginScopes.declare("modplug", fullPermissions({ automation: ["command:modcmd"] }));

    const invocations: string[] = [];
    hooks.registerCommand({
      pluginId: "modplug",
      name: "modcmd",
      description: "Moderator command",
      anyOf: ["mod"],
      scopes: ["chat"],
      ownerDmOnly: false,
      run: async (inv) => { invocations.push(inv.caller.id ?? "anon"); },
    });

    const commands = new CommandRouter({
      repos,
      port,
      profiles: new ProfileStore(repos),
      hooks,
      log: silentLog,
    });
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { admins, auth, tools: executor });
    const shutdown = new AbortController();
    cleanup.push(() => shutdown.abort());
    const tasks = new TaskTracker();
    const pipeline = new InboundPipeline({
      timeZone: "UTC",
      repos,
      port,
      commands,
      llm: new FakeLlm(() => ({ text: "ok" })),
      auth,
      admins,
      executor,
      services,
      verification: {
        startJoinRequestVerification: async () => {},
        startMemberVerification: async () => "none",
        cancelOnLeave: async () => {},
        handleAnswer: async () => {},
      },
      tasks,
      shutdown: shutdown.signal,
      log: silentLog,
      compactor: null,
    });

    // Limited mod (mod_delete_batch only) vs Full mod
    repos.acl.grant(GROUP_SCOPE, "user", MEMBER, ["chat", "mod"], OWNER_ID, { mod: { only: ["mod_delete_batch"] } });
    repos.acl.grant(GROUP_SCOPE, "user", "8", ["chat", "mod"], OWNER_ID);

    const sendCmd = async (userId: string, text: string, messageId: string) => {
      await pipeline.handle({
        type: "message",
        message: {
          instanceId: INSTANCE,
          platform: PLATFORM,
          chatId: GROUP_ID,
          chatType: "group",
          chatTitle: "Group",
          messageId,
          sender: { id: userId, name: `u${userId}`, isBot: false },
          kind: "text",
          text,
          timestampMs: Date.now(),
        },
      });
      await waitFor(() => tasks.size === 0, `command ${text} settles`);
    };

    // Limited mod runs /help -> does NOT see /modcmd
    await sendCmd(MEMBER, "/help", "301");
    const limitedHelp = fake.callsOf("send").at(-1)!.args[1] as { text: string };
    expect(limitedHelp.text).not.toContain("/modcmd");

    // Limited mod runs /modcmd -> denied (zero escalation)
    await sendCmd(MEMBER, "/modcmd", "302");
    expect(invocations).toEqual([]);

    // Limited mod runs /me -> sees their limited tool
    await sendCmd(MEMBER, "/me", "303");
    const limitedMe = fake.callsOf("send").at(-1)!.args[1] as { text: string };
    expect(limitedMe.text).toContain("mod_delete_batch");

    // Full mod runs /help -> DOES see /modcmd, and can run it
    await sendCmd("8", "/help", "304");
    const fullHelp = fake.callsOf("send").at(-1)!.args[1] as { text: string };
    expect(fullHelp.text).toContain("/modcmd");

    await sendCmd("8", "/modcmd", "305");
    expect(invocations).toEqual(["8"]);
  });
});
