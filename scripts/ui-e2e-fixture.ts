import assert from "node:assert/strict";
import { join } from "node:path";
import type { APIRequestContext } from "playwright";
import { loadMasterKeys, openStorage } from "../src/bootstrap";
import { DB_FILE_NAME, SLOT_DEFAULTS } from "../src/config";
import { closeDatabase } from "../src/db/client";
import { MODEL_SLOTS } from "../src/db/repo/providers";
import { KnowledgeBase } from "../src/memory/kb";
import { PluginBundleStore } from "../src/plugins/esm-loader";
import { OFFICIAL_SOURCE } from "../src/plugins/marketplace";
import { pluginManifestSchema } from "../src/plugins/permissions";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { ensureAdminBootstrap } from "../src/web-admin/auth";
import { channelPlugin, INGRESS_KEY } from "../test/fixtures/loopback-channel";
import { pluginPackage } from "../test/plugin-bundles";

export const USERNAME = "ui-operator";
export const PASSWORD = "ui-fixture-passphrase-0042";
/** The key of both model providers: no answer the console receives may carry it. */
export const PROVIDER_KEY = "local-fixture-model-key";
export const TASK_TITLE = "后台巡检任务 — Long background research " + "长标题与多行结果".repeat(10);
export const ENDED_JOB_TITLE = "已结束的一次性提醒";
export const PERSONA_REPEAT_RULE = "Never invent facts, links or numbers.";
export const ENDED_GOAL_TITLE = "已完成的跟进";
export const JOB_TITLE = "例行检查 — Scheduled review " + "检查文档与运行状态".repeat(12);
export const GOAL_TITLE = "持续巡检 — Follow release notes " + "确认更新与渠道状态".repeat(12);
export const CHANNEL_NAMES = ["浏览器验证频道 Alpha", "浏览器验证频道 Beta"] as const;
export const OWNER_NAMES = ["负责人 Alpha", "负责人 Beta"] as const;
export const GROUP_TITLE = "浏览器验证群组 Alpha " + "很长的群组名称".repeat(14);
export const LONG_MODEL = "deepseek-v4.1-flash-instruct-" + "multilingual-reasoning-".repeat(6) + "preview";
/** Extreme text without any break opportunity: a 120-character model id, a CJK title without spaces and a long URL. */
export const UNBROKEN_MODEL = "deepseek" + "0123456789abcdef".repeat(7);
export const UNBROKEN_TITLE = "无空格超长中文群组标题用于验证移动端换行与溢出".repeat(5);
export const UNBROKEN_URL = "https://example.invalid/" + "reports/" + "a1b2c3d4e5f6a7b8c9d0".repeat(5) + "?token=" + "f".repeat(24);
export const MODEL_IDS = ["deepseek-v4.1-flash", LONG_MODEL, "whisper-large-v3", "deepseek-v4-pro", "multilingual-embedding-v3", UNBROKEN_MODEL] as const;
/** DU-91/98: a speech model whose name says nothing, its kind stated, priced per million characters, its address pasted with the endpoint. */
export const SPEECH_MODEL = "aria-studio-v2";
/** v0.6.26: a provider on the Gemini protocol with one music and one video model, each known by its name. */
export const MEDIA_PROVIDER = "gemini";
export const MUSIC_MODEL = "lyria-4";
export const VIDEO_MODEL = "gemini-omni-1.2";
export const SKILL_NAME = "浏览器验证技能";
export const MEMORY_FACT = "浏览器验证记忆 — Store operating notes before the next review.";
export const URL_FACT = "运行手册链接：" + UNBROKEN_URL;
export const SECRET_NAME = "browser-fixture-api-key";
/** A secret still granted to a plugin that is not installed (DU-100): the vault marks it and offers a clean-up. */
export const GONE_SECRET_NAME = "browser-fixture-old-grant";
export const GONE_PLUGIN_ID = "uninstalled-fixture";
export const MEMBER_ID = "91008";
export const KB_PATHS = [
  "guides/channels/" + "long-operating-instructions-".repeat(6) + "alpha.md",
  "guides/automation/后台任务与定时调度.md",
  "operations/playground/模型供应商运行手册.md",
];
/** v0.6.1 memory layers: a person with a very long name, their profile, retired memories and work records. */
export const PERSON_ID = "91009";
export const PERSON_NAME = "浏览器验证人物资料成员" + "超长显示名称".repeat(8);
export const PROFILE_FACT = "请叫我小王 — Address me as Wang in every conversation.";
export const PRIVATE_FACT = "私聊里提醒我 " + UNBROKEN_URL;
export const RETIRED_FACT = "旧的运行手册地址（已被替换）— Old runbook location " + "superseded".repeat(4);
/** What the assistant answered in the seeded transcript turn. */
export const TRANSCRIPT_REPLY = "两个渠道都正常，报告已经整理好。";
export const EPISODE_TITLE = "整理渠道巡检报告 — Compile the channel review " + "并汇总结论".repeat(10);
export const RETIRED_SKILL_NAME = "代码审查（已停止维护）";
/** An official plugin the catalog retired, as an installation from the marketplace left it. */
export const RETIRED_PLUGIN_ID = "chat-notes";
/** v0.6.4 knowledge-base sources: their importer's plugin is not installed, so both show as unavailable. */
export const KB_SOURCE_NAME = "产品手册同步 — Product handbook sync " + "很长的来源名称".repeat(8);
export const KB_SOURCE_GROUP = "群组常见问题同步 — Group FAQ";
export const PURPOSES = ["chat", "extract", "learning", "kb-import", "plugin:e2e-chan", "custom-purpose-" + "x".repeat(40)] as const;
/** v0.6.2 learning: ledger entries in every status, lessons of each reach and eight weeks of turn outcomes. */
export const LEARNING_PENDING = "建议新增经验：群里报告故障时先确认影响范围 — Confirm the impact before " + "suggesting a fix. ".repeat(4).trim();
export const LEARNING_FACT = "更新了运行手册地址 — Runbook moved to " + UNBROKEN_URL;
export const LESSON_TEXT = "回答运维问题时先给结论，再列检查步骤 — Lead with the conclusion, then list the checks.";
export const MEMBER_LESSON = "这位成员喜欢先看命令再看解释 — Show the command first, then explain it.";
export const RETIRED_LESSON = "旧经验：总是附上完整日志（已被替换）— Always attach the full log.";

const OWNER_ID = "9001";
const TASK_PROMPT = "ui-e2e background fixture";
const TASK_STEPS = 30;
export const TASK_SUMMARY = ("后台巡检结果包含中文说明与长链接：https://example.invalid/reports/" + "details".repeat(26) + "\n").repeat(10).slice(0, 2_000).trimEnd().padEnd(2_000, "。");

export async function seedStorage(dataDir: string, baseUrl: string): Promise<void> {
  const config = { dataDir, dbPath: join(dataDir, DB_FILE_NAME) };
  const { db, repos } = openStorage(config);
  try {
    const keys = loadMasterKeys(config, repos);
    ensureAdminBootstrap(repos.adminAuth);
    repos.adminAuth.update({
      username: USERNAME, passwordHash: await Bun.password.hash(PASSWORD, { algorithm: "argon2id" }),
      bootstrapTokenHash: null, mustSetup: false,
    });
    new RuntimeSettings(repos.settings).update({ detectPublicIp: false, autoExtractEnabled: false, reflectionEnabled: false });
    repos.settings.set("marketplace.sources", JSON.stringify([{ ...OFFICIAL_SOURCE, enabled: false }]));

    for (const id of ["opencode-go", "deepseek"]) {
      repos.providers.upsert({
        id, protocol: "openai", baseUrl, apiKey: PROVIDER_KEY, extraHeaders: {}, enabled: true,
        // v0.6.25: the first provider has one sub-endpoint pinned on and one pinned off; the rest is left to the service.
        ...(id === "opencode-go" && { endpointCaps: { responses: true, files: false } }),
      });
    }
    for (const [index, modelId] of MODEL_IDS.entries()) {
      const providerId = index < 3 ? "opencode-go" : "deepseek";
      repos.providers.upsertModel({ providerId, modelId, displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true });
      repos.usage.record({ slot: "chat", providerId, modelId, inputTokens: 120, outputTokens: 55, latencyMs: 410 });
    }
    repos.providers.upsertModel({
      providerId: "opencode-go", modelId: SPEECH_MODEL, displayName: "", protocol: null, baseUrl: baseUrl.replace(/\/+$/, "") + "/audio/speech",
      supportsVision: null, enabled: true, kind: "tts", pricePerMChars: 15,
      // v0.6.25: one multimodal ability is stated; the others were never stated.
      capabilities: { interactions: false },
    });
    // v0.6.26: the music and video slots stay unassigned; the console assigns each from this provider and clears it again.
    repos.providers.upsert({ id: MEDIA_PROVIDER, protocol: "gemini", baseUrl, apiKey: PROVIDER_KEY, extraHeaders: {}, enabled: true });
    for (const modelId of [MUSIC_MODEL, VIDEO_MODEL]) {
      repos.providers.upsertModel({ providerId: MEDIA_PROVIDER, modelId, displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true });
    }
    // v0.6.25: two saved models were tested before: one passed a few minutes ago, the one with the long name failed.
    repos.providers.recordModelProbe("opencode-go", MODEL_IDS[0], true, Date.now() - 3 * 60_000);
    repos.providers.recordModelProbe("opencode-go", LONG_MODEL, false, Date.now() - 2 * 3_600_000);
    const assignments = {
      chat: MODEL_IDS[0], guard: LONG_MODEL, digest: MODEL_IDS[3], planner: LONG_MODEL,
      stt: MODEL_IDS[2], tts: MODEL_IDS[3], image: UNBROKEN_MODEL, embedding: MODEL_IDS[4],
    };
    // `fast` and `agent` stay unassigned: the console shows them answering with a stand-in.
    for (const slot of MODEL_SLOTS) {
      if (!Object.hasOwn(assignments, slot)) continue;
      const modelId = assignments[slot as keyof typeof assignments];
      const providerId = MODEL_IDS.indexOf(modelId) < 3 ? "opencode-go" : "deepseek";
      repos.providers.assignSlot({ slot, providerId, modelId, ...SLOT_DEFAULTS[slot] });
    }
    // A manual chain of three, two of them with very long model names.
    const chain = [["deepseek", MODEL_IDS[3]], ["opencode-go", LONG_MODEL], ["deepseek", UNBROKEN_MODEL]] as const;
    repos.settings.set("llm_fallback", JSON.stringify({
      mode: "manual", providerId: chain[0][0], modelId: chain[0][1],
      backups: chain.map(([providerId, modelId]) => ({ providerId, modelId, training: null })),
    }));

    for (const [index, id] of ["alpha", "beta"].entries()) {
      repos.channels.create({ id, pluginId: "e2e-chan", platform: "e2e", name: CHANNEL_NAMES[index]!, config: { nativeTool: false } });
      repos.owners.add({
        channelInstanceId: id, platform: "e2e", platformUserId: index === 0 ? OWNER_ID : "9002",
        displayName: OWNER_NAMES[index]!, verifiedVia: "web_admin",
      });
    }
    const group = repos.settings.ensureChat({ instanceId: "alpha", platform: "e2e", chatId: "7001", chatType: "group", title: GROUP_TITLE });
    const other = repos.settings.ensureChat({ instanceId: "beta", platform: "e2e", chatId: "7002", chatType: "group", title: UNBROKEN_TITLE });
    repos.acl.upsertUser({ platform: "e2e", userId: MEMBER_ID, displayName: "浏览器验证成员", isBot: false, lastSeenScope: group.scopeKey });
    repos.acl.setRule("global", "user", "alpha:" + MEMBER_ID, ["chat"], OWNER_ID);
    repos.acl.setRule(other.scopeKey, "role", "everyone", ["chat"], OWNER_ID);
    const agentJob = repos.jobs.create({
      title: JOB_TITLE, scopeKey: group.scopeKey, jobKind: "agent", cronExpr: null,
      runAt: Date.now() + 86_400_000, instructionPrompt: "Review the operating notes.", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    // DU-94: what the job's model calls used this week shows in its row.
    const ranAt = Date.now() - 7_200_000;
    repos.usage.record({ slot: "agent", purpose: "job", providerId: "opencode-go", modelId: MODEL_IDS[0], inputTokens: 1800, outputTokens: 420, latencyMs: 900, jobId: agentJob.id, createdAt: ranAt + 1000 });
    repos.taskStates.recordOutcome({ jobId: agentJob.id, startedAt: ranAt, finishedAt: ranAt + 5000, status: "success" });
    const paused = repos.jobs.create({
      title: "已暂停的状态报告", scopeKey: other.scopeKey, jobKind: "digest", cronExpr: "0 4 * * 1",
      runAt: null, instructionPrompt: "", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    repos.jobs.setEnabled(paused.id, false);
    // DU-95: a one-time job that ran is ended, not paused; one that ended more than a week ago is archived.
    for (const [title, ago] of [[ENDED_JOB_TITLE, 3_600_000], ["归档的一次性提醒", 9 * 86_400_000]] as const) {
      const once = repos.jobs.create({
        title, scopeKey: group.scopeKey, jobKind: "agent", cronExpr: null,
        runAt: Date.now() - ago, instructionPrompt: "Say hello once.", allowedTools: [], params: {}, createdBy: OWNER_ID,
      });
      repos.jobs.recordRun(once.id, Date.now() - ago, null);
      repos.jobs.setEnabled(once.id, false);
    }
    for (const [scopeKey, title] of [[group.scopeKey, GOAL_TITLE], [other.scopeKey, "跟进知识库变更 — Keep nested guides current"]] as const) {
      repos.goals.create({
        scopeKey, ownerId: OWNER_ID, byOwner: true, title, status: "active",
        objective: "检查新版本与文档并确认运行情况。 " + "Verify the release, catalog and notes. ".repeat(30),
        cadenceMin: 60, nextWakeAt: Date.now() + 3_600_000,
      });
    }
    repos.goals.create({
      scopeKey: group.scopeKey, ownerId: OWNER_ID, byOwner: true, title: ENDED_GOAL_TITLE, status: "completed",
      objective: "Follow up once.", cadenceMin: 0, nextWakeAt: null,
    });
    const vault = new SecretsVault(repos.secrets, { key: keys.vault });
    for (const name of [SECRET_NAME, "browser-fixture-webhook"]) {
      vault.set({
        name, kind: "api_key", value: "synthetic-" + name,
        allowedConsumers: ["channel:alpha", "channel:beta"], description: "浏览器验证凭据 — " + "operator instructions ".repeat(20) + UNBROKEN_URL,
      });
    }
    vault.set({ name: GONE_SECRET_NAME, kind: "api_key", value: "synthetic-old-grant", allowedConsumers: ["channel:alpha", "plugin:" + GONE_PLUGIN_ID] });
    repos.skills.upsert({
      id: "browser-fixture-skill", name: SKILL_NAME, description: "Review the operating notes.", scopes: ["global"],
      contentMd: "---\nname: " + SKILL_NAME + "\ndescription: Review the operating notes.\n---\n\nCheck the notes.",
    });
    for (const scopeKey of ["global", group.scopeKey]) {
      repos.memories.save({ scopeKey, targetUserId: null, fact: MEMORY_FACT, createdBy: OWNER_ID });
      repos.memories.save({ scopeKey, targetUserId: null, fact: URL_FACT, createdBy: OWNER_ID });
    }
    repos.summaries.upsert({ scopeKey: group.scopeKey, summary: "浏览器验证摘要", lastMsgId: "1", msgCount: 1 });
    const kb = new KnowledgeBase(dataDir);
    for (const path of KB_PATHS) kb.write("global", path, "# 浏览器知识库笔记\n\nLocal fixture for wrapping and scroll checks.");
    // The second guide's folder is shared with the group; the group also has a note of its own.
    repos.kb.bind("guides/automation/", group.scopeKey, "console");
    kb.write(group.scopeKey, "faq/常见问题.md", "# 常见问题\n\n## 退款\n\n在订单页提交申请。");

    // Usage by purpose: known ones, a plugin and an unknown purpose that shows its raw name.
    for (const [index, purpose] of PURPOSES.entries()) {
      repos.usage.record({ slot: "chat", purpose, providerId: "opencode-go", modelId: MODEL_IDS[0], inputTokens: 900 - index * 120, outputTokens: 210, latencyMs: 380 });
    }
    // Failures with their classes (DU-99), and spending of the global scope and of a profile, which are no conversations.
    for (const errorClass of ["timeout", "timeout", "rate-limit"]) {
      repos.usage.record({ slot: "embedding", purpose: "embedding", providerId: "opencode-go", modelId: MODEL_IDS[0], ok: false, errorClass, latencyMs: 9000 });
    }
    repos.usage.record({ slot: "fast", purpose: "compaction", providerId: "opencode-go", modelId: MODEL_IDS[0], ok: false, errorClass: "too-long", latencyMs: 1200 });
    repos.usage.record({ slot: "chat", purpose: "learning", scopeKey: "global", providerId: "opencode-go", modelId: MODEL_IDS[0], inputTokens: 400, outputTokens: 80, latencyMs: 500 });

    // A self-stated profile with a shared and a private entry, and one retired entry; a second person without a name.
    repos.acl.upsertUser({ platform: "e2e", userId: PERSON_ID, displayName: PERSON_NAME, isBot: false, lastSeenScope: group.scopeKey });
    const profile = "alpha:user:" + PERSON_ID;
    repos.memories.save({ scopeKey: profile, targetUserId: PERSON_ID, fact: PROFILE_FACT, createdBy: PERSON_ID, category: "preference", source: "auto", visibility: "everywhere" });
    repos.memories.save({ scopeKey: profile, targetUserId: PERSON_ID, fact: PRIVATE_FACT, createdBy: PERSON_ID, source: "tool", visibility: "private" });
    const oldProfile = repos.memories.save({ scopeKey: profile, targetUserId: PERSON_ID, fact: "以前的称呼：老王", createdBy: PERSON_ID, source: "auto", visibility: "everywhere" });
    repos.memories.retire(profile, oldProfile.id, "superseded");
    repos.memories.save({ scopeKey: "beta:user:9002", targetUserId: "9002", fact: "Prefers short answers.", createdBy: "9002", visibility: "private" });

    // Retired memories in the group (each reason once) and in the global rules.
    for (const [index, reason] of (["superseded", "merged", "evicted", "unused", "forgotten"] as const).entries()) {
      const old = repos.memories.save({ scopeKey: group.scopeKey, targetUserId: null, fact: index === 0 ? RETIRED_FACT : "已归档的记忆 " + reason, createdBy: OWNER_ID, source: "auto" });
      repos.memories.retire(group.scopeKey, old.id, reason, { by: reason === "superseded" || reason === "merged" ? 1 : null });
    }
    // DU-96: a global rule that the default persona already says is marked in the list.
    repos.memories.save({ scopeKey: "global", targetUserId: null, fact: PERSONA_REPEAT_RULE, createdBy: OWNER_ID, category: "rule", pinned: true, source: "tool" });
    const oldRule = repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "旧的全局规则", createdBy: OWNER_ID, source: "admin" });
    repos.memories.retire("global", oldRule.id, "merged", { by: 1 });

    // Work records: a finished, a partial and a failed stretch of work in the group.
    const now = Date.now();
    for (const [index, outcome] of (["done", "partial", "failed"] as const).entries()) {
      repos.episodes.insert({
        scopeKey: group.scopeKey, threadId: "", laneKey: group.scopeKey + ":" + OWNER_ID, callerId: index === 2 ? MEMBER_ID : OWNER_ID, authority: {},
        title: index === 0 ? EPISODE_TITLE : "工作记录 " + outcome, request: "汇总本周的渠道巡检结果并给出建议。" + UNBROKEN_URL,
        // The first record is a long one, as a model writes it: the tally of tools, then the account of the work.
        actions: index === 0
          ? "kb_search ×3, chat_history_search ×2 — " + "先按关键词检索了两个渠道最近一周的巡检记录，再核对错误日志里重复出现的告警，最后把结论按渠道整理成表。".repeat(4)
          : "检查了两个渠道的状态和最近的错误日志。\n整理了结论。", result: outcome === "failed" ? "没有拿到日志，任务未完成。" : "已发出巡检报告。",
        outcome, tools: [{ name: "kb_search", calls: 3, errors: 0 }, { name: "chat_history_search_" + "with_long_name_".repeat(3), calls: 2, errors: index }],
        turnCount: 2 + index, firstEventId: index * 10 + 1, lastEventId: index * 10 + 5, startedAt: now - (index + 2) * 3_600_000, endedAt: now - (index + 1) * 3_600_000,
      });
    }

    // The transcript: two turns of the owner's lane in the group, one with a tool call, its result and a long reply.
    for (const [index, turnId] of ["turn-fixture-1", "turn-fixture-2"].entries()) {
      const at = now - (index + 1) * 1_800_000;
      const event = (seq: number, kind: "user" | "assistant" | "tool_call" | "tool_result", content: string, toolName?: string, meta?: Record<string, unknown>) => repos.sessionEvents.append({
        scopeKey: group.scopeKey, laneKey: group.scopeKey + ":" + OWNER_ID, turnId, callerId: OWNER_ID, seq, kind, content, toolName, tokensEst: Math.ceil(content.length / 3), createdAt: at + seq * 1_000, ...(meta ? { meta } : {}),
      });
      event(0, "user", index === 0 ? "看一下两个渠道本周的巡检结果。" : "把上周的结论再发一遍。" + UNBROKEN_URL);
      if (index === 0) {
        event(1, "tool_call", JSON.stringify({ query: "渠道 巡检 本周", limit: 5 }), "kb_search");
        event(2, "tool_result", JSON.stringify({ results: [{ path: "guides/automation/巡检.md", text: "巡检每天 9 点运行。".repeat(20) }] }, null, 2), "kb_search", { ms: 1_840 });
      }
      event(3, "assistant", index === 0 ? TRANSCRIPT_REPLY : "上周的结论如下。\n" + "渠道 A 正常，渠道 B 有两次超时。".repeat(12), undefined, { ms: 12_300 + index * 40_000 });
    }

    // Learning: eight weeks of turns in the group, some corrected, asked again, failed or with tool errors.
    const lane = group.scopeKey + ":" + OWNER_ID;
    for (let week = 0; week < 8; week++) {
      for (let i = 0; i < 10; i++) {
        const turnId = "ui-turn-" + week + "-" + i;
        const endedAt = now - week * 7 * 86_400_000 - (i + 1) * 3_600_000;
        repos.outcomes.record({
          turnId, scopeKey: group.scopeKey, laneKey: lane, callerId: OWNER_ID, origin: "owner", triggerMessageId: null,
          status: i === 9 && week % 2 === 0 ? "failed" : "ok", toolCalls: 2, toolErrors: i === 8 ? 1 : 0, hitLimit: false, guardFired: false,
          lessons: [], skills: [], startedAt: endedAt - 30_000, endedAt,
        });
        if (i <= week % 4) repos.outcomes.setFeedback(turnId, -1, "message");
        if (i === 7 && week < 4) repos.outcomes.markRetried(turnId);
      }
    }
    // Lessons: global advice and a tool lesson (mirrored to global/LESSONS.md on start), then the group's own reaches and a retired one.
    const lessonOf = (kind: "global" | "chat" | "member" | "tool" | "skill", scopeKey: string, text: string, subject?: string) =>
      repos.lessons.add({ kind, scopeKey, subject, text, origin: "owner", source: kind === "tool" ? "reflection" : "admin" }).lesson;
    lessonOf("global", "global", LESSON_TEXT);
    lessonOf("tool", "global", "搜索知识库时先用具体的关键词 — Search with specific terms first.", "kb_search");
    const chatLesson = lessonOf("chat", group.scopeKey, "这个群的回答保持简短，附上链接 — Keep answers short here and link the source.");
    lessonOf("member", group.scopeKey, MEMBER_LESSON, MEMBER_ID);
    lessonOf("skill", group.scopeKey, "使用技能时附上报告链接：" + UNBROKEN_URL, "browser-fixture-skill");
    const oldLesson = lessonOf("chat", group.scopeKey, RETIRED_LESSON);
    repos.lessons.retire(oldLesson.id, "replaced", { by: chatLesson.id });
    // Ledger: two entries wait for an owner, the others are in effect, discarded, expired or undone.
    const ledger = { origin: "owner", originUserId: OWNER_ID, source: "turn" } as const;
    repos.learningEvents.record({
      ...ledger, kind: "lesson", action: "add", status: "pending", scopeKey: group.scopeKey, summary: LEARNING_PENDING,
      after: { text: LEARNING_PENDING }, evidence: { turns: ["ui-turn-0-0", "ui-turn-0-1"], traces: [1], reason: "成员两次纠正了排查顺序。" },
    });
    repos.learningEvents.record({
      ...ledger, kind: "preference", action: "add", status: "pending", scopeKey: "global", source: "reflection",
      summary: "所有者偏好：回答用简体中文 — Answer in Simplified Chinese.", after: { text: "回答用简体中文。" },
    });
    repos.learningEvents.record({
      ...ledger, kind: "fact", action: "update", status: "applied", scopeKey: group.scopeKey, summary: LEARNING_FACT,
      before: { fact: "运行手册在旧的维基页面。" }, after: { fact: LEARNING_FACT }, evidence: { turnId: "ui-turn-0-2" },
    });
    repos.learningEvents.record({
      kind: "profile", action: "add", status: "applied", scopeKey: "alpha:user:" + PERSON_ID, origin: "member", originUserId: PERSON_ID, source: "turn",
      summary: PROFILE_FACT, after: { fact: PROFILE_FACT },
    });
    repos.learningEvents.record({
      ...ledger, kind: "skill", action: "create", status: "applied", scopeKey: "global", source: "reflection",
      summary: "新建技能 browser-fixture-skill — " + UNBROKEN_URL, evidence: { episodes: [1, 2] },
    });
    repos.learningEvents.record({ ...ledger, kind: "lesson", action: "add", status: "rejected", scopeKey: group.scopeKey, summary: "建议的经验没有被采纳", resolvedBy: "expired" });
    repos.learningEvents.record({ ...ledger, kind: "lesson", action: "add", status: "undone", scopeKey: group.scopeKey, summary: RETIRED_LESSON, resolvedBy: "admin" });

    // An official skill pack the catalog no longer maintains: it keeps working, the console suggests deleting it.
    repos.skills.upsert({
      id: "code-review", name: RETIRED_SKILL_NAME, description: "Review a change for bugs.", scopes: ["global"],
      sourceUrl: "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/skills/code-review/SKILL.md",
      contentMd: "---\nname: code-review\ndescription: Review a change for bugs.\n---\n\nReview the change.",
    });

    // The same for a plugin installed from the official marketplace before it was retired (left switched off).
    const retired = pluginPackage({ id: RETIRED_PLUGIN_ID });
    const manifest = pluginManifestSchema.parse(retired.manifest);
    const store = new PluginBundleStore(dataDir);
    store.saveBundle(RETIRED_PLUGIN_ID, retired.sha256, retired.bundle);
    store.saveManifest(RETIRED_PLUGIN_ID, manifest);
    repos.plugins.upsert(RETIRED_PLUGIN_ID, false, {}, {
      version: manifest.version, schemaVersion: manifest.schemaVersion, kind: manifest.kind, risk: manifest.risk, sourceId: OFFICIAL_SOURCE.id,
      sha256: retired.sha256, bundlePath: store.relativeBundlePath(RETIRED_PLUGIN_ID, retired.sha256), manifest, permissions: { ...manifest.permissions },
    });

    // v0.6.4: the retired plugin was switched on in the group by the console; two knowledge-base sources whose
    // importer's plugin is not installed (one failed on its last run, one synced with a few documents).
    repos.pluginScopes.set(RETIRED_PLUGIN_ID, group.scopeKey, true, "admin");
    const handbook = repos.kbSources.create({
      pluginId: "kb-sync", importerId: "notion", name: KB_SOURCE_NAME, scopeKey: "global", folder: "handbook",
      config: { pageUrl: UNBROKEN_URL }, intervalMinutes: 360, enabled: true, createdBy: "admin",
    });
    repos.kbSources.recordRun(handbook.id, { at: now - 3_600_000, ok: false, error: "KB_IMPORTER_UNAVAILABLE", stats: { added: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, notes: [] } });
    const faq = repos.kbSources.create({
      pluginId: "kb-sync", importerId: "git", name: KB_SOURCE_GROUP, scopeKey: group.scopeKey, folder: "faq-sync",
      config: {}, intervalMinutes: 1440, enabled: false, createdBy: "admin",
    });
    repos.kbSources.recordRun(faq.id, { at: now - 7_200_000, ok: true, stats: { added: 3, updated: 1, unchanged: 12, removed: 0, skipped: 1, notes: ["a.md: too large"] } });
    for (const name of ["intro", "refunds", "shipping"]) repos.kbSources.putDoc(faq.id, { path: name + ".md", kbPath: "sources/faq-sync/" + name + ".md", hash: name, contentHash: name });
  } finally {
    closeDatabase(db);
  }
}

/** The real agent loop records two progress steps per tool call. */
export function startModelFixture() {
  return Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/embeddings") return Response.json({ data: [{ embedding: [1, 0, 0.5] }] });
      if (path !== "/v1/chat/completions") return new Response(null, { status: 404 });
      const { messages } = await request.json() as { messages: Array<{ role: string; content: unknown }> };
      const userMessage = messages.findLastIndex((message) => message.role === "user");
      const prompt = messages[userMessage]?.content;
      const calls = messages.slice(userMessage + 1).filter((message) => message.role === "tool").length;
      const inTask = prompt === TASK_PROMPT;
      const tool = inTask && calls < TASK_STEPS / 2 ? { name: "kb_list", arguments: "{}" }
        : !inTask && calls === 0 && JSON.stringify(prompt).includes("[ui-e2e-spawn]")
          ? { name: "spawn_background_task", arguments: JSON.stringify({ title: TASK_TITLE, instruction: TASK_PROMPT }) }
          : null;
      return Response.json({
        model: MODEL_IDS[0],
        choices: [{
          index: 0, finish_reason: tool ? "tool_calls" : "stop",
          message: {
            role: "assistant", content: tool ? null : inTask ? TASK_SUMMARY : "已收到。",
            ...(tool && { tool_calls: [{ id: "call_ui_" + calls, type: "function", function: tool }] }),
          },
        }],
        usage: { prompt_tokens: 12, completion_tokens: 6 },
      });
    },
  });
}

/** The channel plugin's description in Chinese (DU-103): the console shows it instead of the English one. */
export const CHANNEL_PLUGIN_DESCRIPTION_ZH = "用于界面测试的回环通道。";

export async function seedBackgroundTask(request: APIRequestContext, csrfToken: string): Promise<void> {
  const headers = { "x-csrf-token": csrfToken };
  const multipart = {
    manifest: JSON.stringify({ ...channelPlugin.manifest, descriptions: { "zh-CN": CHANNEL_PLUGIN_DESCRIPTION_ZH } }),
    bundle: { name: "bundle.mjs", mimeType: "text/javascript", buffer: Buffer.from(channelPlugin.bundle) },
    bundleSha256: channelPlugin.sha256,
  };
  const preview = await request.post("/api/plugins/upload?preview=1", { headers, multipart, failOnStatusCode: true });
  const { preview: { permissionsHash } } = await preview.json();
  await request.post("/api/plugins/upload", { headers, multipart: { ...multipart, approved: "true", permissionsHash }, failOnStatusCode: true });
  await request.post("/api/plugins/e2e-chan/enable", { headers, failOnStatusCode: true });
  for (const id of ["alpha", "beta"]) await request.post("/api/channels/" + id + "/start", { headers, failOnStatusCode: true });
  const ingress = await request.post("/webhooks/channel/alpha", {
    headers: { "x-e2e-key": INGRESS_KEY }, data: { userId: OWNER_ID, seq: 1, text: "[ui-e2e-spawn]" }, failOnStatusCode: true,
  });
  assert.deepEqual(await ingress.json(), { accepted: true });

  const deadline = Date.now() + 15_000;
  type Task = { status: string; title: string; resultSummary: string; steps: string[]; error: string | null };
  let task: Task | undefined;
  do {
    const response = await request.get("/api/background-tasks", { failOnStatusCode: true });
    const { tasks } = await response.json() as { tasks: Task[] };
    task = tasks.find(({ title }) => title === TASK_TITLE);
    if (task?.status === "done" || task?.status === "failed") break;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  assert.equal(task?.status, "done", "Background fixture did not finish: " + JSON.stringify(task));
  assert.equal(task.resultSummary, TASK_SUMMARY);
  assert.equal(task.steps.length, TASK_STEPS);
}
