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
import { BOT, GROUP_SCOPE, OWNER_ID, silentLog } from "./helpers";
import { scopeFromKey } from "../src/scope";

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
