import { describe, expect, test } from "bun:test";
import { buildChatPrompt, runConversationTurn } from "../src/agent/conversation";
import { buildRuntimeSnapshot } from "../src/agent/runtime-snapshot";
import { SLOT_DEFAULTS } from "../src/config";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { MAX_TOOL_ITERATIONS, runAgentLoop } from "../src/llm/agent-loop";
import type { LlmClient, LlmMessage } from "../src/llm/types";
import { AUTO_EXTRACT_PROMPT } from "../src/memory/auto-extract";
import { DEFAULT_RUNTIME_SETTINGS, RuntimeSettings } from "../src/settings";
import { sysRuntimeConfig } from "../src/tools/system";
import { BOT, freshRepos, GROUP_SCOPE, INSTANCE, OWNER_ID, silentLog } from "./helpers";
import { GLOBAL_SCOPE_KEY, scopeFromKey } from "../src/scope";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSnapshotFor, registerCoreTools, type SnapshotDeps } from "../src/agent/wiring";
import { SandboxJobManager } from "../src/sandbox/jobs";
import { ActionTokenStore } from "../src/format/action-tokens";
import { KbIndex } from "../src/kb/index";
import { KnowledgeBase } from "../src/memory/kb";
import { SandboxRunner } from "../src/sandbox/runner";
import { SecretsVault } from "../src/secrets";
import { SkillManager } from "../src/skills/manager";
import { ALL_TOOLS, createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";

describe("v0.5.4 runtime self-awareness, memory hygiene & configurable budgets", () => {
  test("buildRuntimeSnapshot states exact owner vs member sandbox network and precedence", () => {
    const ownerSnap = buildRuntimeSnapshot({
      callerIsOwner: true,
      sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 600, mountEnabled: true },
      chatMaxIterations: 15,
      bgMaxIterations: 50,
      canSpawnBackground: true,
      multimodalSlots: ["stt", "image"],
      vaultConfigured: true,
      playbookCount: 4,
      activePlugins: 7,
      webAdminEnabled: true,
      activeGoals: [{ id: "g1", title: "DMIT 补货监控" }],
      runningTasks: [{ id: "bg_1", title: "接口调研" }],
      kbPaths: ["global/LESSONS.md", "scope/notes.md"],
    });
    expect(ownerSnap).toContain("## Live runtime state (facts with the highest priority)");
    expect(ownerSnap).toContain("the owner sandbox has direct network access by default");
    expect(ownerSnap).toContain("up to 15 rounds in a chat turn / up to 50 rounds in a background task");
    expect(ownerSnap).toContain("DMIT 补货监控");
    expect(ownerSnap).toContain("global/LESSONS.md");
    expect(ownerSnap).toContain("stt, image");

    const memberSnap = buildRuntimeSnapshot({
      callerIsOwner: false,
      sandbox: { available: true, isOwner: false, networkAllowed: false, timeoutMaxSec: 20, mountEnabled: false },
      chatMaxIterations: 15,
      bgMaxIterations: 50,
      canSpawnBackground: false,
      multimodalSlots: [],
      vaultConfigured: true,
    });
    expect(memberSnap).toContain("member network: off by default");
    expect(memberSnap).not.toContain("secrets vault");
  });

  test("the sandbox line names the proxy route, the command limits and what this kernel lacks", () => {
    const base = { chatMaxIterations: 15, bgMaxIterations: 50, canSpawnBackground: false, multimodalSlots: [], vaultConfigured: false };
    const limits = { maxProcs: 512, maxCpuSec: 1200, maxMemMiB: 2048 };
    const oldKernel = { procVisible: false, proxyKernelEnforced: false, signalScope: false };
    const owner = buildRuntimeSnapshot({
      ...base, callerIsOwner: true,
      sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 120, mountEnabled: false, network: "proxy", limits, kernel: oldKernel },
    });
    expect(owner).toContain("the owner sandbox reaches the network through the web proxy");
    expect(owner).toContain("- Sandbox limits: network access goes only through the web proxy");
    expect(owner).toContain("the proxy rule is checked by the launcher only");
    expect(owner).toContain("/proc of other processes is closed");
    expect(owner).toContain("signals between processes and Unix sockets are unavailable on this kernel");
    expect(owner).toContain("512 processes and threads at once, use 1200 s of CPU time and hold 2048 MiB of private memory");

    const blocked = buildRuntimeSnapshot({
      ...base, callerIsOwner: true,
      sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 120, mountEnabled: false, network: "blocked",
        kernel: { procVisible: true, proxyKernelEnforced: true, signalScope: true } },
    });
    expect(blocked).toContain("the owner sandbox has no network access now");
    expect(blocked).toContain("network access is closed now");
    expect(blocked).not.toContain("/proc of other processes is closed");
    expect(blocked).not.toContain("signals between processes");

    const member = buildRuntimeSnapshot({
      ...base, callerIsOwner: false,
      sandbox: { available: true, isOwner: false, networkAllowed: false, timeoutMaxSec: 20, mountEnabled: false, network: "proxy",
        limits: { maxProcs: 64, maxCpuSec: 60, maxMemMiB: 512 }, kernel: { procVisible: true, proxyKernelEnforced: true, signalScope: true } },
    });
    expect(member).toContain("member network: off by default");
    expect(member).not.toContain("web proxy");
    expect(member).toContain("/proc and /dev/shm are closed; the shared toolbox is read-only");
    expect(member).toContain("64 processes and threads at once");

    // Without a launcher report nothing is claimed about the kernel or the limits.
    const unknown = buildRuntimeSnapshot({
      ...base, callerIsOwner: true,
      sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 120, mountEnabled: false },
    });
    expect(unknown).not.toContain("Sandbox limits");
  });

  test("the toolbox line lists what is installed, bounded, and tells an owner how to add more (TB-3)", () => {
    const base = { chatMaxIterations: 15, bgMaxIterations: 50, canSpawnBackground: false, multimodalSlots: [], vaultConfigured: false };
    const GIB = 1024 ** 3;
    const toolbox = { totalBytes: 1.5 * GIB, maxBytes: 10 * GIB, count: 17, tools: [{ name: "ruff", version: "0.6.4", kind: "uv" }, { name: "typescript", version: "5.6.2", kind: "npm" }, { name: "tree", version: "", kind: "deb" }] };
    const owner = buildRuntimeSnapshot({ ...base, callerIsOwner: true, sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 120, mountEnabled: false, toolbox } });
    expect(owner).toContain("- Toolbox (tools that stay installed across restarts and are shared with members; 1.5 of 10 GiB used): installed: ruff 0.6.4 (uv), typescript 5.6.2 (npm), tree (deb), and 14 more (`tgseek-pkg list` shows all).");
    expect(owner).toContain("`tgseek-pkg install <package>`");
    expect(owner).toContain("Check `tgseek-pkg list` before installing again");
    expect(owner).not.toContain("over its size cap");

    const full = buildRuntimeSnapshot({ ...base, callerIsOwner: true, sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 120, mountEnabled: false, toolbox: { ...toolbox, totalBytes: 11 * GIB, count: 3 } } });
    expect(full).toContain("over its size cap: installing is refused until something is removed in the console (nothing is removed automatically)");
    expect(full).not.toContain("more (");

    // A member runs what is there and is not told how to install.
    const member = buildRuntimeSnapshot({ ...base, callerIsOwner: false, sandbox: { available: true, isOwner: false, networkAllowed: false, timeoutMaxSec: 20, mountEnabled: false, toolbox } });
    expect(member).toContain("- Toolbox (shared tools on PATH, read-only for this member; 1.5 of 10 GiB used): installed: ruff 0.6.4 (uv)");
    expect(member).not.toContain("tgseek-pkg install");

    const empty = buildRuntimeSnapshot({ ...base, callerIsOwner: true, sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 120, mountEnabled: false, toolbox: { totalBytes: 0, maxBytes: 10 * GIB, count: 0, tools: [] } } });
    expect(empty).toContain("nothing installed yet");
    // Nothing is said when the sandbox reports no toolbox, or is not available.
    expect(buildRuntimeSnapshot({ ...base, callerIsOwner: true, sandbox: { available: false, isOwner: true, networkAllowed: true, timeoutMaxSec: 120, mountEnabled: false, toolbox } })).not.toContain("Toolbox");
  });

  test("buildChatPrompt injects runtimeSnapshot in group chats (not only owner DM)", () => {
    const scope = scopeFromKey(GROUP_SCOPE)!;
    const msgs = buildChatPrompt({
      persona: "TestBot",
      now: Date.now(),
      timeZone: "UTC",
      scope,
      chatTitle: "Ops",
      me: BOT,
      caller: { id: OWNER_ID, name: "Owner", isOwner: true, isAdmin: true },
      caps: new Set(["chat", "mod", "task", "system", "code"]),
      wake: "mention",
      isOwnerDm: false,
      memories: [],
      history: [],
      trigger: {
        scopeKey: GROUP_SCOPE,
        messageId: "m1",
        senderId: OWNER_ID,
        senderName: "Owner",
        replyToId: null,
        kind: "text",
        content: "hi",
        createdAt: Date.now(),
      },
      annotations: [],
      runtimeSnapshot: buildRuntimeSnapshot({
        callerIsOwner: true,
        sandbox: { available: true, isOwner: true, networkAllowed: true, timeoutMaxSec: 600, mountEnabled: false },
        chatMaxIterations: 20,
        bgMaxIterations: 60,
      }),
    });
    const combined = msgs.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(combined).toContain("the owner sandbox has direct network access by default");
    expect(combined).toContain("up to 20 rounds in a chat turn / up to 60 rounds in a background task");
  });

  test("runAgentLoop defaults to 15 rounds and injects softHandoffHint before the final round", async () => {
    expect(MAX_TOOL_ITERATIONS).toBe(15);
    expect(DEFAULT_RUNTIME_SETTINGS.chatMaxIterations).toBe(15);
    expect(DEFAULT_RUNTIME_SETTINGS.bgMaxIterations).toBe(50);

    const seenMessages: LlmMessage[][] = [];
    let call = 0;
    const llm: LlmClient = {
      async generate(params) {
        call++;
        seenMessages.push([...params.messages]);
        if (call <= 2) {
          return {
            text: "",
            toolCalls: [{ id: `tc_${call}`, name: "ping", argumentsJson: "{}" }],
            finishReason: "tool_calls",
            latencyMs: 1,
          };
        }
        return { text: "handed off", toolCalls: [], finishReason: "stop", latencyMs: 1 };
      },
    };

    const res = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat",
      sessionKey: "s1",
      maxIterations: 3,
      softHandoffHint: "LAST_ROUND_HANDOFF",
      messages: [{ role: "user", content: "research" }],
      tools: {
        definitions: () => [{ name: "ping", description: "ping", parameters: { type: "object", properties: {} } }],
        run: async () => ({ content: "pong", isError: false }),
      },
    });
    expect(res.text).toBe("handed off");
    expect(res.hitIterationLimit).toBe(false);
    // Round 0 and 1 should not have hint; round 2 (final round) must have softHandoffHint
    expect(seenMessages[0]!.some((m) => m.content === "LAST_ROUND_HANDOFF")).toBe(false);
    expect(seenMessages[1]!.some((m) => m.content === "LAST_ROUND_HANDOFF")).toBe(false);
    expect(seenMessages[2]!.some((m) => m.content === "LAST_ROUND_HANDOFF")).toBe(true);
  });

  test("sys_runtime_config reads and updates chatMaxIterations and bgMaxIterations", async () => {
    const db = openDatabase(":memory:");
    migrate(db);
    try {
      const repos = createRepos(db);
      const runtimeSettings = new RuntimeSettings(repos.settings);
      let clearedArg: string | undefined = "sentinel";
      let cooling = [{ target: "opencode-go/deepseek-v4.1-flash", until: Date.now() + 600_000 }];
      const llmMock = {
        clearCooldown: (providerId?: string) => {
          clearedArg = providerId;
          const n = cooling.length;
          cooling = [];
          return n;
        },
        cooldowns: () => cooling,
      };
      const ctx = {
        caller: { id: OWNER_ID, displayName: "Owner", caps: new Set(["system" as const]), isOwner: true },
        scope: scopeFromKey(GROUP_SCOPE)!,
        chatTitle: "Ops",
        isOwnerDm: false,
        services: { runtimeSettings, llm: llmMock, timeZone: "UTC" } as any,
        log: silentLog,
      };
      const initial = await sysRuntimeConfig.execute({}, ctx) as any;
      expect(initial.updated).toBe(false);
      expect(initial.chatMaxIterations).toBe(15);
      expect(initial.bgMaxIterations).toBe(50);
      expect(initial.coolingDown).toHaveLength(1);

      const updated = await sysRuntimeConfig.execute({ chatMaxIterations: 30, bgMaxIterations: 80, clearCooldown: true }, ctx) as any;
      expect(updated.updated).toBe(true);
      expect(updated.clearedCooldowns).toBe(1);
      expect(updated.coolingDown).toEqual([]);
      expect(clearedArg).toBeUndefined();
      expect(updated.chatMaxIterations).toBe(30);
      expect(updated.bgMaxIterations).toBe(80);
      expect(runtimeSettings.values.chatMaxIterations).toBe(30);
      expect(runtimeSettings.values.bgMaxIterations).toBe(80);
    } finally {
      db.close();
    }
  });

  test("AUTO_EXTRACT_PROMPT forbids persisting transient system capabilities/limits", () => {
    expect(AUTO_EXTRACT_PROMPT).toContain("whether the sandbox is on or has network access");
    expect(AUTO_EXTRACT_PROMPT).toContain("turn limits and other system limits");
    // Model-facing text is English (AGENTS.md §5): no CJK literals in the prompt.
    expect(AUTO_EXTRACT_PROMPT).not.toMatch(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u);
  });

  test("SLOT_DEFAULTS gives reasoning-friendly maxTokens and runConversationTurn reports length truncation honestly", async () => {
    expect(SLOT_DEFAULTS.chat.maxTokens).toBe(16_384);
    expect(SLOT_DEFAULTS.digest.maxTokens).toBe(16_384);
    expect(SLOT_DEFAULTS.planner.maxTokens).toBe(16_384);
    expect(SLOT_DEFAULTS.guard.maxTokens).toBe(4096);

    let step = 0;
    const llm: LlmClient = {
      async generate() {
        step++;
        if (step === 1) {
          return { text: "", toolCalls: [{ id: "tc1", name: "ping", argumentsJson: "{}" }], finishReason: "tool_calls", latencyMs: 1 };
        }
        return { text: "", toolCalls: [], finishReason: "length", latencyMs: 1 };
      },
    };
    const { reply, result } = await runConversationTurn(
      { llm, log: silentLog },
      {
        sessionKey: "s-len",
        messages: [{ role: "user", content: "draw svg" }],
        tools: {
          definitions: () => [{ name: "ping", description: "ping", parameters: { type: "object", properties: {} } }],
          run: async () => ({ content: "ok", isError: false }),
        },
      },
    );
    expect(result.truncatedByLength).toBe(true);
    expect(reply).toContain("finish=length");
    expect(reply).not.toBe("✅ 已处理。");
  });
});

describe("shared wiring of the service and the prompt evaluation (src/agent/wiring.ts)", () => {
  test("registerCoreTools adds the vault, sandbox and skill tools after ALL_TOOLS, in the order the service offers them", () => {
    const repos = freshRepos();
    const settings = new RuntimeSettings(repos.settings);
    const executor = createToolExecutor(silentLog);
    const sandbox = new SandboxRunner({ dataDir: tmpdir(), settings: () => settings.values });
    registerCoreTools(executor, {
      vault: new SecretsVault(repos.secrets),
      sandbox,
      jobs: new SandboxJobManager({ runner: sandbox }),
      skills: new SkillManager({ repo: repos.skills, revisions: repos.skillRevisions, drafts: repos.skillDrafts }),
      actions: new ActionTokenStore(),
      settings,
    });
    expect(executor.specs().map((s) => s.name)).toEqual([
      ...ALL_TOOLS.map((s) => s.name),
      "sys_secret_manage",
      "sandbox_exec", "sandbox_read_file", "sandbox_write_file", "sandbox_list_files", "sandbox_edit_file", "sandbox_send_file",
      "sandbox_history", "sandbox_snapshot", "sandbox_job_start", "sandbox_job_tail", "sandbox_job_list", "sandbox_job_stop",
      "skill_read", "skill_create", "skill_update", "context_inspect",
    ]);
  });

  test("createSnapshotFor: shared files only as the conversation may read them, active goals, running tasks", () => {
    const repos = freshRepos();
    const dir = mkdtempSync(join(tmpdir(), "tgseek-wiring-"));
    try {
      const settings = new RuntimeSettings(repos.settings);
      const kb = new KnowledgeBase(dir);
      kb.write(GLOBAL_SCOPE_KEY, "rules.md", "# Rules");
      kb.write(GLOBAL_SCOPE_KEY, "private.md", "# Private");
      kb.write(GROUP_SCOPE, "group.md", "# Group");
      repos.kb.bind("rules.md", GROUP_SCOPE, OWNER_ID);
      repos.goals.create({ scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "补货监控", objective: "watch" });
      repos.goals.create({ scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "paused", objective: "x", status: "paused" });
      const tasks = [
        { id: "bg_1", title: "接口调研", status: "running" },
        { id: "bg_2", title: "finished", status: "done" },
      ];
      const snapshotFor = createSnapshotFor({
        settings,
        sandbox: { canUse: (actor) => actor?.caller.isOwner === true },
        multimodal: { configured: (slot) => slot === "stt" },
        vault: { configured: true },
        playbooks: { list: () => [] },
        goals: { store: repos.goals },
        background: { list: () => tasks } as unknown as SnapshotDeps["background"],
        kb,
        kbIndex: new KbIndex({ repos, files: kb, embedder: () => null, scrub: (t) => t, tasks: new TaskTracker(), signal: new AbortController().signal }),
        activePlugins: () => 3,
      });
      const s = settings.values;
      const common = {
        chatMaxIterations: s.chatMaxIterations, bgMaxIterations: s.bgMaxIterations, multimodalSlots: ["stt" as const],
        vaultConfigured: true, playbookCount: 0, activePlugins: 3, webAdminEnabled: true,
      };
      const group = scopeFromKey(GROUP_SCOPE);
      expect(snapshotFor({ scope: group, caller: { id: "7", isOwner: false, caps: new Set(["chat"]) }, isOwnerDm: false })).toBe(buildRuntimeSnapshot({
        ...common,
        callerIsOwner: false,
        sandbox: { available: false, isOwner: false, networkAllowed: s.sandboxCodeAllowNetwork, timeoutMaxSec: s.sandboxCodeTimeoutSec, mountEnabled: false },
        canSpawnBackground: false,
        activeGoals: [{ id: repos.goals.list({ status: "active" })[0]!.id, title: "补货监控", byOwner: true }],
        runningTasks: [{ id: "bg_1", title: "接口调研" }],
        globalKbPaths: ["rules.md"],
        kbPaths: ["group.md"],
      }));
      const ownerDm = scopeFromKey(`${INSTANCE}:dm:${OWNER_ID}`);
      const owner = snapshotFor({ scope: ownerDm, caller: { id: OWNER_ID, isOwner: true, caps: new Set(["chat", "system"]) }, isOwnerDm: true });
      expect(owner).toContain("Sandbox: on for the owner");
      expect(owner).toContain('private.md (shared: kb_read scope="global")');
      expect(owner).toContain('rules.md (shared: kb_read scope="global")');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
