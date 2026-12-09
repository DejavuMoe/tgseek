import { statSync } from "node:fs";
import { z } from "zod";
import { APP_REVISION, APP_VERSION, SLOT_DEFAULTS } from "../config";
import { MODEL_SLOTS, PROTOCOLS, type Provider } from "../db/repo/providers";
import { OPENCODE_GO_BASE_URLS, PROVIDER_PRESETS, type ProviderPresetId } from "../llm/presets";
import { loadPersona, MAX_PERSONA_LAYER_CHARS, PERSONA_LAYERS, resetPersona, savePersona } from "../llm/persona";
import { registerSecret } from "../logger";
import {
  BG_MAX_ITERATIONS_DEFAULT,
  BG_MAX_ITERATIONS_MAX,
  BG_MAX_ITERATIONS_MIN,
  CHAT_MAX_ITERATIONS_DEFAULT,
  CHAT_MAX_ITERATIONS_MAX,
  CHAT_MAX_ITERATIONS_MIN,
} from "../settings";
import { formatLocal } from "../util/time";
import { resolveChat, scopeOfChat } from "./resolve";
import { defineTool, type ToolContext, ToolError } from "./types";

function maskKey(key: string): string {
  if (key.length <= 10) return "****";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function providerView(p: Provider) {
  return {
    id: p.id,
    protocol: p.protocol,
    baseUrl: p.baseUrl,
    apiKey: maskKey(p.apiKey),
    extraHeaders: Object.keys(p.extraHeaders),
    enabled: p.enabled,
  };
}


const OWNER_DM = { anyOf: ["system"], scopes: ["dm"], ownerDmOnly: true, phase: 1 } as const;

function fallbackView(ctx: ToolContext) {
  const { fallback, llm, timeZone } = ctx.services;
  const s = fallback.status();
  const when = (ms: number | null) => (ms ? formatLocal(ms, timeZone) : null);
  return {
    mode: s.mode,
    backups: s.backups,
    model: s.providerId && s.modelId ? `${s.providerId}/${s.modelId}` : null,
    usesRequestsForTraining: s.training,
    allowTrainingModels: s.allowTraining,
    selectedAt: when(s.selectedAt),
    lastCheckedAt: when(s.checkedAt),
    note: s.note || undefined,
    lastCandidates: s.candidates.length ? s.candidates : undefined,
    primariesCoolingDown: llm.cooldowns().map((c) => ({ model: c.target, until: formatLocal(c.until, timeZone) })),
  };
}

export const sysStatus = defineTool({
  name: "sys_status",
  description:
    "查看运行状态：运行时间、内存、数据库规模、通道连接状态、模型保底，以及最近 24 小时和 7 天的模型用量（Token 消耗/配额/「公粮」）。主人问「用量」「消耗」「配额」「公粮还剩多少」「状态怎么样」时用它。",
  schema: z.object({}),
  ...OWNER_DM,
  async execute(_args, ctx) {
    const { repos, runtimeInfo } = ctx.services;
    const now = Date.now();
    const startedAt = runtimeInfo?.startedAt ?? Math.round(now - process.uptime() * 1000);
    const { rss, heapUsed, heapTotal } = process.memoryUsage();
    const mb = (bytes: number) => Math.round(bytes / 2 ** 20 * 10) / 10;
    const size = repos.db.filename === ":memory:" ? undefined : statSync(repos.db.filename, { throwIfNoEntry: false })?.size;
    const counts = repos.db.query<Record<string, number>, []>(`
      SELECT
        (SELECT COUNT(*) FROM chat_configs) AS chats,
        (SELECT COUNT(*) FROM messages) AS messages,
        (SELECT COUNT(*) FROM memories) AS memories,
        (SELECT COUNT(*) FROM scheduled_jobs WHERE enabled = 1) AS enabledJobs,
        (SELECT COUNT(*) FROM scheduled_jobs WHERE enabled = 0) AS disabledJobs,
        (SELECT COUNT(*) FROM pending_verifications) AS pendingVerifications
    `).get();
    const { lastCandidates: _candidates, ...fallback } = fallbackView(ctx);
    const { byModel: _models24h, ...usage24h } = repos.usage.summarize(now - 86_400_000);
    const { byModel: _models7d, ...usage7d } = repos.usage.summarize(now - 7 * 86_400_000);
    return {
      version: APP_VERSION,
      revision: APP_REVISION,
      uptimeSec: Math.max(0, Math.floor((now - startedAt) / 1000)),
      startedAt,
      memoryMb: { rss: mb(rss), heapUsed: mb(heapUsed), heapTotal: mb(heapTotal) },
      db: { sizeKb: size === undefined ? null : Math.ceil(size / 1024), ...counts },
      llm: { slots: repos.providers.listSlots(), fallback },
      usage24h,
      usage7d,
      channels: runtimeInfo?.channels() ?? null,
    };
  },
});

export const sysProviderList = defineTool({
  name: "sys_provider_list",
  description:
    "列出所有模型供应商（API Key 已打码）及其下已定义的自定义模型、chat/guard/digest/planner 四个槽位当前绑定的供应商和模型，以及保底模型的状态。",
  schema: z.object({}),
  ...OWNER_DM,
  async execute(_args, ctx) {
    const { repos } = ctx.services;
    const models = repos.providers.listModels();
    return {
      providers: repos.providers.list().map((p) => {
        const list = models.filter((m) => m.providerId === p.id);
        return { ...providerView(p), ...(list.length ? { models: list } : {}) };
      }),
      slots: repos.providers.listSlots(),
      fallback: fallbackView(ctx),
    };
  },
});

export const sysProviderModels = defineTool({
  name: "sys_provider_models",
  description:
    "管理某个模型供应商下的模型目录：为同一供应商（如 OpenCode Go、OpenRouter）定义多个模型，并可按模型单独覆盖接口协议（protocol）、地址（baseUrl）或看图能力（supportsVision）。",
  schema: z.object({
    action: z.enum(["list", "upsert", "delete"]),
    providerId: z.string().min(1),
    modelId: z.string().trim().min(1).optional().describe("upsert / delete 时必填"),
    displayName: z.string().trim().max(128).optional().describe("可选显示名"),
    protocol: z.enum(PROTOCOLS).nullable().optional().describe("按模型覆盖协议；null 继承供应商默认"),
    baseUrl: z.url({ protocol: /^https?$/ }).nullable().optional().describe("按模型覆盖地址；null 继承供应商默认（opencode-go 覆盖协议时会自动匹配对应官方地址）"),
    supportsVision: z.boolean().nullable().optional().describe("true 支持看图，false 仅文本，null 自动识别"),
    enabled: z.boolean().optional(),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { repos, llm } = ctx.services;
    const provider = repos.providers.get(args.providerId);
    if (!provider) throw new ToolError(`供应商 ${args.providerId} 不存在。`);
    if (args.action === "list") {
      return { providerId: provider.id, models: repos.providers.listModels(provider.id) };
    }
    if (!args.modelId) throw new ToolError(`${args.action} 需要 modelId。`);
    if (args.action === "delete") {
      const deleted = repos.providers.deleteModel(provider.id, args.modelId);
      if (!deleted) throw new ToolError(`供应商 ${provider.id} 下没有模型 ${args.modelId}。`);
      llm.clearCooldown(provider.id);
      return { ok: true, deleted: args.modelId };
    }
    const existing = repos.providers.getModel(provider.id, args.modelId);
    const saved = repos.providers.upsertModel({
      providerId: provider.id,
      modelId: args.modelId,
      displayName: args.displayName ?? existing?.displayName ?? "",
      protocol: args.protocol !== undefined ? args.protocol : (existing?.protocol ?? null),
      baseUrl: args.baseUrl !== undefined ? args.baseUrl : (existing?.baseUrl ?? null),
      supportsVision: args.supportsVision !== undefined ? args.supportsVision : (existing?.supportsVision ?? null),
      enabled: args.enabled ?? existing?.enabled ?? true,
    });
    llm.clearCooldown(provider.id);
    return { ok: true, model: saved };
  },
});

/** How long `sys_fallback_manage(refresh)` waits before leaving the scan to finish in the background. */
export const FALLBACK_REFRESH_WAIT_MS = 60_000;

export const sysFallbackManage = defineTool({
  name: "sys_fallback_manage",
  description:
    "管理保底模型与主模型冷却：主模型因额度用尽、订阅失效、故障或超时失败时，请求会按顺序尝试最多三个保底模型。status 查看状态；refresh 重新扫描各供应商的免费模型并用探针挑选（会恢复自动模式，allowTraining=false 表示不选会把请求用于训练的模型）；set 手动指定（先跑探针）；off 关闭保底；clear_cooldown 立即解除冷却中的主模型（可选传 providerId 只清该供应商）以立刻切回主模型。",
  schema: z.object({
    action: z.enum(["status", "refresh", "set", "off", "clear_cooldown"]),
    providerId: z.string().min(1).optional().describe("set 时必填；clear_cooldown 时可选（不填则清空全部冷却）"),
    modelId: z.string().min(1).optional().describe("set 时必填"),
    allowTraining: z.boolean().optional().describe("refresh：是否允许自动选择会把请求用于训练的免费模型（默认允许，但排在最后）"),
    skipProbe: z.boolean().default(false).describe("set：跳过探针（不推荐）"),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { fallback, llm } = ctx.services;
    switch (args.action) {
      case "status":
        return fallbackView(ctx);
      case "clear_cooldown": {
        const cleared = llm.clearCooldown(args.providerId);
        return {
          ok: true,
          cleared,
          fallback: fallbackView(ctx),
          note: cleared > 0 ? `已解除 ${cleared} 条冷却记录，后续请求将立即优先走主模型。` : "当前没有处于冷却中的模型。",
        };
      }
      case "refresh": {
        // Probing several slow models can outlast the conversation timeout; the scan keeps going regardless.
        const run = fallback.refresh({ force: true, allowTraining: args.allowTraining });
        run.catch((err) => ctx.log.warn("fallback refresh failed", { err }));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finished = await Promise.race([
          run.then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), FALLBACK_REFRESH_WAIT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
        if (!finished) return { running: true, note: "扫描还在后台进行（逐个探测免费模型），稍后用 status 查看结果。", fallback: fallbackView(ctx) };
        return fallbackView(ctx);
      }
      case "set": {
        if (!args.providerId || !args.modelId) throw new ToolError("set 需要 providerId 和 modelId。");
        let result: Awaited<ReturnType<typeof fallback.pin>>;
        try {
          result = await fallback.pin(args.providerId, args.modelId, { skipProbe: args.skipProbe });
        } catch (err) {
          throw new ToolError((err as Error).message);
        }
        if (result.probe && !result.probe.ok) return { ok: false, reason: "连通性探针未通过，保底模型保持不变", probe: result.probe };
        return { ok: true, fallback: fallbackView(ctx), probe: result.probe };
      }
      case "off":
        fallback.disable();
        return { ok: true, fallback: fallbackView(ctx), note: "已关闭保底模型；用 refresh 可以重新开启自动选择。" };
    }
  },
});

export const sysProviderUpsert = defineTool({
  name: "sys_provider_upsert",
  description:
    "新增或更新模型供应商。新增时可用 preset 补齐协议和地址，否则需提供 protocol、baseUrl；除本地预设外需要 apiKey。更新时只传需要修改的字段。extraHeaders 会覆盖默认请求头（如 User-Agent）。",
  schema: z.object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{1,31}$/, "只能包含小写字母、数字和连字符")
      .describe("供应商 id，如 'opencode-go'、'openrouter'"),
    preset: z.enum(Object.keys(PROVIDER_PRESETS) as ProviderPresetId[]).optional(),
    protocol: z.enum(PROTOCOLS).optional(),
    baseUrl: z.url({ protocol: /^https?$/ }).optional().describe("API 根地址，如 https://opencode.ai/inference/go/openai/v1"),
    apiKey: z.string().trim().min(1).optional(),
    extraHeaders: z.record(z.string(), z.string()).optional().describe("附加/覆盖的请求头（整体替换）"),
    enabled: z.boolean().optional(),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const existing = repos.providers.get(args.id);
    const preset = args.preset ? PROVIDER_PRESETS[args.preset] : undefined;
    const protocol = args.protocol ?? existing?.protocol ?? preset?.protocol;
    const presetUrl = preset?.id === "opencode-go" && protocol ? OPENCODE_GO_BASE_URLS[protocol] : preset?.baseUrl;
    const baseUrl = args.baseUrl ?? existing?.baseUrl ?? presetUrl;
    const apiKey = args.apiKey ?? existing?.apiKey ?? (preset?.requiresApiKey === false ? preset.id : undefined);
    if (!protocol || !baseUrl || !apiKey) {
      throw new ToolError("新增供应商需要 protocol、baseUrl 和 apiKey（可用 preset 补齐默认值）。");
    }
    if (args.apiKey && args.apiKey.length < 8 && preset?.requiresApiKey !== false) {
      throw new ToolError("apiKey 至少需要 8 个字符，本地免密预设除外。");
    }
    if (args.enabled === false && repos.providers.listSlots().some((s) => s.providerId === args.id)) {
      throw new ToolError("该供应商仍被模型槽位使用，请先用 sys_slot_assign 切换槽位再禁用。");
    }
    const next = {
      id: args.id,
      protocol,
      baseUrl,
      apiKey,
      extraHeaders: args.extraHeaders ?? existing?.extraHeaders ?? {},
      enabled: args.enabled ?? existing?.enabled ?? true,
    };
    registerSecret(next.apiKey);
    const saved = repos.providers.upsert(next);
    if (existing) ctx.services.llm.clearCooldown(args.id);
    return {
      ok: true,
      created: !existing,
      provider: providerView(saved),
      next: "建议调用 sys_provider_test 验证连通性后再用 sys_slot_assign 切换槽位。",
    };
  },
});

export const sysProviderTest = defineTool({
  name: "sys_provider_test",
  description: "对指定供应商与模型执行两步连通性探针：基础推理 + Tool Calling 回路，并报告各步耗时；可选拉取可用模型列表。",
  schema: z.object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    listModels: z.boolean().default(false).describe("是否同时拉取供应商的模型列表"),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    if (!ctx.services.repos.providers.get(args.providerId)) throw new ToolError(`供应商 ${args.providerId} 不存在。`);
    const report = await ctx.services.llm.probe(args.providerId, args.modelId, { listModels: args.listModels });
    if (report.ok) ctx.services.llm.clearCooldown(args.providerId);
    if (report.models && report.models.length > 60) {
      return { ...report, models: report.models.slice(0, 60), modelsTruncated: report.models.length };
    }
    return report;
  },
});

export const sysSlotAssign = defineTool({
  name: "sys_slot_assign",
  description:
    "把逻辑槽位（chat=对话、guard=验证出题、digest=摘要、planner=规划）热切换到指定供应商与模型。默认先跑连通性探针，探针失败则不切换。",
  schema: z.object({
    slot: z.enum(MODEL_SLOTS),
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(256).max(65_536).optional(),
    timeoutMs: z.number().int().min(5_000).max(300_000).optional(),
    skipProbe: z.boolean().default(false).describe("跳过探针直接切换（不推荐）"),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { repos, llm } = ctx.services;
    const provider = repos.providers.get(args.providerId);
    if (!provider) throw new ToolError(`供应商 ${args.providerId} 不存在。`);
    if (!provider.enabled) throw new ToolError(`供应商 ${args.providerId} 已禁用。`);
    let probe: Awaited<ReturnType<typeof llm.probe>> | undefined;
    if (!args.skipProbe) {
      probe = await llm.probe(args.providerId, args.modelId);
      const basicOk = probe.steps[0]?.ok ?? false;
      const toolsOk = probe.steps[1]?.ok ?? false;
      const needsTools = args.slot === "chat" || args.slot === "planner";
      if (!basicOk || (needsTools && !toolsOk)) {
        return { ok: false, switched: false, reason: "连通性探针未通过，槽位保持不变", probe };
      }
    }
    const current = repos.providers.getSlot(args.slot);
    const defaults = SLOT_DEFAULTS[args.slot];
    const saved = repos.providers.assignSlot({
      slot: args.slot,
      providerId: args.providerId,
      modelId: args.modelId,
      temperature: args.temperature ?? current?.temperature ?? defaults.temperature,
      maxTokens: args.maxTokens ?? current?.maxTokens ?? defaults.maxTokens,
      timeoutMs: args.timeoutMs ?? current?.timeoutMs ?? defaults.timeoutMs,
    });
    const clearedCooldowns = llm.clearCooldown(args.providerId);
    return { ok: true, switched: true, clearedCooldowns, previous: current, slot: saved, probe };
  },
});

export const sysPersonaUpdate = defineTool({
  name: "sys_persona_update",
  description:
    "查看或热更新全局人设（主人在群里或私聊都可以用）。人设分三层：identity（身份与说话风格）、rules（工作规则）、ownerPrefs（主人偏好）。" +
    "不传参数时返回三层当前内容；append 在 ownerPrefs 末尾追加一条偏好（例如改称呼、改语气），不用凭记忆重写全文；" +
    "layer + text 整体替换某一层；reset=true 恢复默认人设。",
  schema: z.object({
    layer: z.enum(PERSONA_LAYERS).optional().describe("要整体替换的层：identity / rules / ownerPrefs"),
    text: z.string().trim().max(MAX_PERSONA_LAYER_CHARS).optional().describe("该层的新全文（可为空字符串以清空 ownerPrefs）"),
    append: z.string().trim().min(2).max(500).optional().describe("追加到 ownerPrefs 末尾的一条简短偏好"),
    reset: z.boolean().optional().describe("true 恢复默认人设"),
  }),
  // Owner-only by capability: `system` is never grantable. No secrets or other-chat data here, so groups are fine.
  anyOf: ["system"],
  scopes: ["dm", "chat"],
  ownerDmOnly: false,
  phase: 1,
  visible: (ctx) => ctx.caller.isOwner,
  async execute(args, ctx) {
    const { settings } = ctx.services.repos;
    const replace = args.layer !== undefined || args.text !== undefined;
    if ([replace, args.append !== undefined, Boolean(args.reset)].filter(Boolean).length > 1) {
      throw new ToolError("layer/text、append、reset 一次只能用一个。");
    }
    if (replace && (args.layer === undefined || args.text === undefined)) throw new ToolError("整体替换需要同时给出 layer 和 text。");
    if (replace && args.layer !== "ownerPrefs" && args.text!.length < 10) throw new ToolError("identity 和 rules 不能清空或过短。");
    if (args.reset) return { updated: true, persona: resetPersona(settings) };
    if (replace) return { updated: true, persona: savePersona(settings, { [args.layer!]: args.text! }) };
    if (args.append !== undefined) {
      const current = loadPersona(settings).ownerPrefs.trimEnd();
      const next = current ? `${current}\n- ${args.append}` : `- ${args.append}`;
      if (next.length > MAX_PERSONA_LAYER_CHARS) throw new ToolError(`主人偏好太长了（上限 ${MAX_PERSONA_LAYER_CHARS} 字），请先精简或整体替换。`);
      return { updated: true, persona: savePersona(settings, { ownerPrefs: next }) };
    }
    return { updated: false, persona: loadPersona(settings) };
  },
});

export const sysInspectChats = defineTool({
  name: "sys_inspect_chats",
  description:
    "跨群只读巡检：不传 chat 时列出机器人认识的所有群组/频道/私聊；传 chat（chat_id、@用户名、作用域键或名称）时返回该会话的配置、最近消息、记忆和授权。",
  schema: z.object({
    chat: z.coerce.string().trim().min(1).max(200).optional().describe("要查看的会话"),
    messages: z.number().int().min(1).max(50).default(20).describe("抽样的最近消息条数"),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { repos, timeZone } = ctx.services;
    if (args.chat === undefined) {
      const chats = repos.settings.listChats();
      return {
        count: chats.length,
        chats: chats.slice(0, 100).map((c) => ({
          chatId: c.chatId,
          scopeKey: c.scopeKey,
          type: c.chatType,
          title: c.title,
          username: c.username ? `@${c.username}` : undefined,
          botIsMember: c.isMember,
          lastMessageAt: c.lastMessageAt ? formatLocal(c.lastMessageAt, timeZone) : null,
          messagesStored: repos.messages.countByScope(c.scopeKey),
        })),
      };
    }
    const cfg = await resolveChat(ctx, args.chat);
    const scopeKey = scopeOfChat(cfg).key;
    return {
      config: { ...cfg, sessionUuid: undefined },
      scopeKey,
      recentMessages: repos.messages.recent(scopeKey, args.messages).map((m) => ({
        msgId: m.messageId,
        at: formatLocal(m.createdAt, timeZone),
        from: m.senderName,
        senderId: m.senderId,
        text: m.content.slice(0, 300),
      })),
      memories: repos.memories.listRecent(scopeKey, 20).map((m) => ({ id: m.id, fact: m.fact })),
      acl: repos.acl.list(scopeKey),
    };
  },
});

export const sysRuntimeConfig = defineTool({
  name: "sys_runtime_config",
  description:
    "查看或修改运行时工具调用轮次上限（chatMaxIterations 前台对话轮次 1–50、bgMaxIterations 后台子代理轮次 5–100），或立即解除主模型冷却（clearCooldown=true）以切回主模型。不传参数时返回当前值、冷却状态与推荐档位；传参数时立即生效。仅主人可用（私聊与群聊均可）。",
  schema: z.object({
    chatMaxIterations: z.number().int().min(CHAT_MAX_ITERATIONS_MIN).max(CHAT_MAX_ITERATIONS_MAX).optional()
      .describe("前台对话每轮最多工具调用轮次（1–50，推荐 15，深度调研可设 30–50）"),
    bgMaxIterations: z.number().int().min(BG_MAX_ITERATIONS_MIN).max(BG_MAX_ITERATIONS_MAX).optional()
      .describe("后台子代理（spawn_background_task）最多工具调用轮次（5–100，推荐 50）"),
    clearCooldown: z.boolean().optional()
      .describe("true 立即解除所有主模型的冷却限制，让后续请求立刻切回主槽位模型"),
    clearCooldownProvider: z.string().trim().min(1).max(64).optional()
      .describe("只解除指定供应商的模型冷却（搭配 clearCooldown 使用或单独传入）"),
  }),
  anyOf: ["system"],
  scopes: ["dm", "chat"],
  phase: 1,
  async execute(args, ctx) {
    const rt = ctx.services.runtimeSettings;
    if (!rt) throw new ToolError("当前运行环境不支持动态修改运行配置。");
    const patch: Record<string, number> = {};
    if (args.chatMaxIterations !== undefined) patch.chatMaxIterations = args.chatMaxIterations;
    if (args.bgMaxIterations !== undefined) patch.bgMaxIterations = args.bgMaxIterations;
    const values = Object.keys(patch).length > 0 ? rt.update(patch) : rt.values;
    let clearedCooldowns = 0;
    if (args.clearCooldown || args.clearCooldownProvider) {
      clearedCooldowns = ctx.services.llm.clearCooldown(args.clearCooldownProvider);
    }
    const coolingDown = ctx.services.llm.cooldowns().map((c) => ({
      model: c.target,
      until: formatLocal(c.until, ctx.services.timeZone),
    }));
    return {
      updated: Object.keys(patch).length > 0,
      clearedCooldowns: args.clearCooldown || args.clearCooldownProvider ? clearedCooldowns : undefined,
      coolingDown,
      chatMaxIterations: values.chatMaxIterations,
      bgMaxIterations: values.bgMaxIterations,
      recommended: {
        chatMaxIterations: { default: CHAT_MAX_ITERATIONS_DEFAULT, presets: [8, 15, 30, 50] },
        bgMaxIterations: { default: BG_MAX_ITERATIONS_DEFAULT, presets: [30, 50, 80, 100] },
      },
      sandboxMode: values.sandboxMode,
    };
  },
});

export const SYSTEM_TOOLS = [
  sysStatus,
  sysProviderList,
  sysProviderUpsert,
  sysProviderModels,
  sysProviderTest,
  sysSlotAssign,
  sysFallbackManage,
  sysPersonaUpdate,
  sysInspectChats,
  sysRuntimeConfig,
];
