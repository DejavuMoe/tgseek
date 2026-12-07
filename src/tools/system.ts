import { statSync } from "node:fs";
import { z } from "zod";
import { PACK_NAME_RE } from "../bot/stickers";
import { APP_REVISION, APP_VERSION, DEFAULT_STICKER_PACK, OPENCODE_GO_BASE_URLS, SLOT_DEFAULTS } from "../config";
import { MODEL_SLOTS, PROTOCOLS, type Provider } from "../db/repo/providers";
import type { StoredSticker } from "../db/repo/stickers";
import { PROVIDER_PRESETS, type ProviderPresetId } from "../llm/presets";
import { DEFAULT_PERSONA } from "../llm/prompts";
import { registerSecret } from "../logger";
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

const MAX_PERSONA_CHARS = 4000;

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
    "查看运行状态：运行时间、内存、数据库规模、轮询状态、模型保底，以及最近 24 小时和 7 天的模型用量（Token 消耗/配额/「公粮」）。主人问「用量」「消耗」「配额」「公粮还剩多少」「状态怎么样」时用它。",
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
      polling: runtimeInfo?.isPolling() ?? null,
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
    "管理保底模型：主模型因额度用尽、订阅失效、故障或超时失败时，请求会按顺序尝试最多三个保底模型。status 查看状态；refresh 重新扫描各供应商的免费模型并用探针挑选（会恢复自动模式，allowTraining=false 表示不选会把请求用于训练的模型）；set 手动指定（先跑探针）；off 关闭保底。",
  schema: z.object({
    action: z.enum(["status", "refresh", "set", "off"]),
    providerId: z.string().min(1).optional().describe("set 时必填"),
    modelId: z.string().min(1).optional().describe("set 时必填"),
    allowTraining: z.boolean().optional().describe("refresh：是否允许自动选择会把请求用于训练的免费模型（默认允许，但排在最后）"),
    skipProbe: z.boolean().default(false).describe("set：跳过探针（不推荐）"),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { fallback } = ctx.services;
    switch (args.action) {
      case "status":
        return fallbackView(ctx);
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
    return { ok: true, switched: true, previous: current, slot: saved, probe };
  },
});

export const sysPersonaUpdate = defineTool({
  name: "sys_persona_update",
  description:
    "查看或热更新全局人设（主人在群里或私聊都可以用）。不传参数时返回当前人设；append 在现有人设末尾追加一条规则（例如改自称：「以后自称「鱼鱼」，不再自称本鲸」），不用凭记忆重写全文；persona 整体替换；reset=true 恢复默认人设。",
  schema: z.object({
    persona: z.string().trim().min(10).max(MAX_PERSONA_CHARS).optional().describe("新的完整人设文本（整体替换）"),
    append: z.string().trim().min(2).max(500).optional().describe("追加到现有人设末尾的一条简短规则"),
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
    if ([args.persona !== undefined, args.append !== undefined, Boolean(args.reset)].filter(Boolean).length > 1) {
      throw new ToolError("persona、append、reset 一次只能用一个。");
    }
    const current = settings.get("base_persona") ?? DEFAULT_PERSONA;
    let next: string | null = null;
    if (args.reset) next = DEFAULT_PERSONA;
    else if (args.persona !== undefined) next = args.persona;
    else if (args.append !== undefined) {
      next = `${current.trimEnd()}\n${args.append}`;
      if (next.length > MAX_PERSONA_CHARS) throw new ToolError(`人设太长了（上限 ${MAX_PERSONA_CHARS} 字），请先精简或整体替换。`);
    }
    if (next !== null) settings.set("base_persona", next);
    return { updated: next !== null, persona: next ?? current };
  },
});

export const sysInspectChats = defineTool({
  name: "sys_inspect_chats",
  description:
    "跨群只读巡检：不传 chat 时列出本鲸认识的所有群组/频道/私聊；传 chat（chat_id、@用户名、t.me 链接或名称）时返回该会话的配置、最近消息、记忆和授权。",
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
          type: c.chatType,
          title: c.title,
          username: c.username ? `@${c.username}` : undefined,
          botIsMember: c.isMember,
          lastMessageAt: c.lastMessageAt ? formatLocal(c.lastMessageAt, timeZone) : null,
          messagesStored: repos.messages.countByChat(c.chatId),
        })),
      };
    }
    const cfg = await resolveChat(ctx, args.chat);
    const scopeKey = scopeOfChat(cfg).key;
    return {
      config: { ...cfg, sessionUuid: undefined },
      scopeKey,
      recentMessages: repos.messages.recent(cfg.chatId, args.messages).map((m) => ({
        msgId: m.msgId,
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

function stickerView(s: StoredSticker) {
  return {
    id: s.shortId,
    emoji: s.emoji,
    meaning: s.meaning || null,
    enabled: s.enabled,
    pack: s.packName,
    fileUniqueId: s.fileUniqueId,
  };
}

const MAX_LISTED_STICKERS = 200;

export const sysStickerManage = defineTool({
  name: "sys_sticker_manage",
  description:
    "管理本鲸贴纸库。action=sync：从 Telegram 同步贴纸包（默认 deepseek_whale_girl，已有语义不会被覆盖，并自动清理该包中已从 Telegram 移除的旧贴纸）；" +
    "list：列出贴纸（unlabeledOnly=true 只看未标注语义的）；label：给贴纸绑定或修改语义（labels 数组，sticker 填编号如 s3 或 file_unique_id，meaning 传空字符串表示清除）；" +
    "enable / disable：启用或停用 stickers 中列出的贴纸；delete：从本地库删除 stickers 中列出的贴纸（或仅传 packName 删除整个贴纸包）。主人发来或回复贴纸时，消息里会附带该贴纸的 file_unique_id。",
  schema: z.object({
    action: z.enum(["sync", "list", "label", "enable", "disable", "delete"]),
    packName: z.string().regex(PACK_NAME_RE, "贴纸包名只能包含字母、数字和下划线").optional().describe("sync / list / delete 使用的贴纸包名"),
    unlabeledOnly: z.boolean().default(false).describe("list 时只返回尚未标注语义的贴纸"),
    labels: z
      .array(
        z.object({
          sticker: z.string().trim().min(1).max(64).describe("贴纸编号（如 s3）或 file_unique_id"),
          meaning: z.string().trim().max(40).describe("简短语义，如「捧碗讨白饭」；空字符串表示清除"),
        }),
      )
      .min(1)
      .max(60)
      .optional()
      .describe("label 时必填"),
    stickers: z.array(z.string().trim().min(1).max(64)).min(1).max(200).optional().describe("enable / disable / delete 时使用：贴纸编号或 file_unique_id"),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const repo = ctx.services.repos.stickers;
    switch (args.action) {
      case "sync": {
        try {
          return { ok: true, ...(await ctx.services.stickers.syncStickerPack(args.packName ?? DEFAULT_STICKER_PACK)) };
        } catch (err) {
          const e = err as { description?: string; message?: string };
          throw new ToolError(`同步贴纸包失败：${e.description ?? e.message ?? String(err)}`);
        }
      }
      case "list": {
        const all = repo.list({ unlabeledOnly: args.unlabeledOnly, packName: args.packName });
        return {
          total: all.length,
          truncated: all.length > MAX_LISTED_STICKERS ? all.length - MAX_LISTED_STICKERS : undefined,
          stickers: all.slice(0, MAX_LISTED_STICKERS).map(stickerView),
        };
      }
      case "label": {
        if (!args.labels) throw new ToolError("label 需要 labels 参数。");
        const updated: ReturnType<typeof stickerView>[] = [];
        const notFound: string[] = [];
        for (const { sticker, meaning } of args.labels) {
          const found = repo.resolve(sticker);
          const saved = found ? repo.setMeaning(found.shortId, meaning) : null;
          if (saved) updated.push(stickerView(saved));
          else notFound.push(sticker);
        }
        return {
          updated,
          notFound: notFound.length ? notFound : undefined,
          hint: notFound.length ? "找不到的贴纸可能还没同步：先用 action=sync 同步它所在的贴纸包。" : undefined,
        };
      }
      case "enable":
      case "disable": {
        if (!args.stickers) throw new ToolError(`${args.action} 需要 stickers 参数。`);
        const changed: string[] = [];
        const notFound: string[] = [];
        for (const ref of args.stickers) {
          const found = repo.resolve(ref);
          if (found) changed.push(repo.setEnabled(found.shortId, args.action === "enable")!.shortId);
          else notFound.push(ref);
        }
        return { enabled: args.action === "enable", changed, notFound: notFound.length ? notFound : undefined };
      }
      case "delete": {
        if (args.stickers?.length) {
          const deleted: string[] = [];
          const notFound: string[] = [];
          for (const ref of args.stickers) {
            const found = repo.resolve(ref);
            if (found && repo.delete(found.shortId)) deleted.push(found.shortId);
            else notFound.push(ref);
          }
          return { deleted, notFound: notFound.length ? notFound : undefined };
        }
        if (args.packName) {
          return { pack: args.packName, deletedCount: repo.deletePack(args.packName) };
        }
        throw new ToolError("delete 需要 stickers 或 packName 参数。");
      }
    }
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
  sysStickerManage,
  sysInspectChats,
];
