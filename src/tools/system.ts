import { statSync } from "node:fs";
import { z } from "zod";
import { withPromiseNote } from "./promise-note";
import { APP_REVISION, APP_VERSION, SLOT_DEFAULTS } from "../config";
import { maskedModel, maskedUrl, ProviderUrlKeyError, MAX_EXTRA_API_KEYS, MODEL_SLOTS, PROTOCOLS, REASONING_EFFORTS, type Provider } from "../db/repo/providers";
import { collectHealthHints, cooldownEntries, describeHint } from "../features/health";
import { MAX_MANUAL_FALLBACKS } from "../llm/fallback";
import { kindMismatch, slotKind } from "../llm/model-catalog";
import type { ModelKind, ModelSlotName, ProviderModel } from "../db/repo/providers";

const KIND_WORDS: Record<ModelKind, string> = {
  chat: "a chat model", decision: "a decision model", embedding: "an embedding model",
  stt: "a speech-to-text model", tts: "a text-to-speech model", image: "an image model",
  music: "a music model", video: "a video model", realtime: "a real-time model", moderation: "a moderation model",
};

/** DU-98: refuses a model whose known kind may not serve `slot` (a model whose kind nobody knows is let through). */
function assertModelKind(repos: { providers: { getModel(providerId: string, modelId: string): ProviderModel | null } },
  provider: Provider, modelId: string, slot: ModelSlotName, where: string): void {
  const kind = kindMismatch(provider, modelId, repos.providers.getModel(provider.id, modelId), slot);
  if (kind) {
    throw new ToolError(`${provider.id}/${modelId} is ${KIND_WORDS[kind]}; ${where} takes ${KIND_WORDS[slotKind(slot)]}. If its kind is wrong, the owner can change it in the console's model catalog.`);
  }
}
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
import { scopeKeyOf } from "../scope";
import { formatLocal } from "../util/time";
import { resolveChat, scopeOfChat } from "./resolve";
import { defaultLocale, LOCALES } from "../i18n";
import { defineTool, toolBudget, type ToolContext, ToolError } from "./types";

function maskKey(key: string): string {
  if (key.length <= 10) return "****";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function providerView(p: Provider) {
  return {
    id: p.id,
    protocol: p.protocol,
    baseUrl: maskedUrl(p, p.baseUrl),
    apiKey: maskKey(p.apiKey),
    ...(p.apiKeys.length ? { extraApiKeys: p.apiKeys.length } : {}),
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
    // `reason`: the class of the failure that sent the model to rest (DU-33), never the provider's text.
    primariesCoolingDown: llm.cooldowns().map((c) => ({ model: c.target, until: formatLocal(c.until, timeZone), ...(c.reason ? { reason: c.reason } : {}) })),
  };
}

export const sysStatus = defineTool({
  name: "sys_status",
  readOnly: true,
  description:
    "View the runtime status: uptime, memory, database size, channel connection status, fallback models, set-up hints (groups not open to members, no digest model, web search off, a channel's set-up problem), and model usage over the last 24 hours and 7 days (token consumption, cost as costMicroUsd in millionths of a US dollar where the model has a known price, quota / free allowance), and today's model budgets when any is set. Use it when the owner asks about \"usage\", \"consumption\", \"cost\", \"budget\", \"quota\", \"how much free allowance is left\" or \"how are things running\".",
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
    const { budget } = ctx.services.llm;
    const keysResting = ctx.services.llm.keyCooldowns();
    return {
      version: APP_VERSION,
      revision: APP_REVISION,
      uptimeSec: Math.max(0, Math.floor((now - startedAt) / 1000)),
      startedAt,
      memoryMb: { rss: mb(rss), heapUsed: mb(heapUsed), heapTotal: mb(heapTotal) },
      db: { sizeKb: size === undefined ? null : Math.ceil(size / 1024), ...counts },
      llm: { slots: repos.providers.listSlots(), fallback, ...(keysResting.length ? { apiKeysResting: keysResting } : {}) },
      usage24h,
      usage7d,
      // Daily budgets (0 = no limit) and what today has spent against the installation-wide one.
      ...(budget?.active() ? { budgetToday: { limits: budget.limits(), spent: budget.spent() } } : {}),
      channels: runtimeInfo?.channels() ?? null,
      // Set-up gaps that make the bot look broken although nothing failed; empty when there is none.
      // Hints the operator dismissed in the console stay out of this list too (DU-42).
      hints: collectHealthHints({
        repos,
        search: ctx.services.search,
        pluginUpdates: ctx.services.pluginUpdates,
        ...(ctx.services.runtimeSettings && ctx.services.sandbox ? {
          sandbox: {
            enabled: ctx.services.runtimeSettings.values.sandboxMode !== "off",
            tmpState: () => ctx.services.sandbox!.files.tmpState(),
          },
        } : {}),
        cooldowns: () => cooldownEntries(ctx.services.llm.cooldowns?.() ?? []),
        // A reconnecting status counts only while this process has the channel registered.
        ...(runtimeInfo ? { channelRunning: (id: string) => runtimeInfo.channels().channels.some((c) => c.instanceId === id) } : {}),
      }).hints.map(describeHint),
    };
  },
});

export const sysProviderList = defineTool({
  name: "sys_provider_list",
  readOnly: true,
  description:
    "List every model provider (API keys masked) with its custom models, all configured slots and the status of the fallback models.",
  schema: z.object({}),
  ...OWNER_DM,
  async execute(_args, ctx) {
    const { repos } = ctx.services;
    const models = repos.providers.listModels();
    return {
      providers: repos.providers.list().map((p) => {
        const list = models.filter((m) => m.providerId === p.id);
        return { ...providerView(p), ...(list.length ? { models: list.map((m) => maskedModel(p, m)) } : {}) };
      }),
      slots: repos.providers.listSlots(),
      fallback: fallbackView(ctx),
    };
  },
});

export const sysProviderModels = defineTool({
  name: "sys_provider_models",
  description:
    "Manage the model catalog of a model provider: define several models for one provider (such as OpenCode Go or OpenRouter), and optionally override the API protocol (protocol), address (baseUrl) or image support (supportsVision) per model.",
  schema: z.object({
    action: z.enum(["list", "upsert", "delete"]),
    providerId: z.string().min(1),
    modelId: z.string().trim().min(1).optional().describe("Required for upsert / delete"),
    displayName: z.string().trim().max(128).optional().describe("Optional display name"),
    protocol: z.enum(PROTOCOLS).nullable().optional().describe("Per-model protocol override; null inherits the provider default"),
    baseUrl: z.url({ protocol: /^https?$/ }).nullable().optional().describe("Per-model address override; null inherits the provider default (for opencode-go, overriding the protocol picks the matching official address automatically)"),
    supportsVision: z.boolean().nullable().optional().describe("true supports images, false text only, null detects automatically"),
    priceIn: z.number().min(0).max(100_000).nullable().optional().describe("USD per million input tokens, for cost and budgets; null uses the built-in price list"),
    priceOut: z.number().min(0).max(100_000).nullable().optional().describe("USD per million output tokens; null uses the built-in price list"),
    priceCached: z.number().min(0).max(100_000).nullable().optional().describe("USD per million input tokens read from the prompt cache; null uses the built-in price list"),
    enabled: z.boolean().optional(),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { repos, llm } = ctx.services;
    const provider = repos.providers.get(args.providerId);
    if (!provider) throw new ToolError(`Provider ${args.providerId} does not exist.`);
    if (args.action === "list") {
      return { providerId: provider.id, models: repos.providers.listModels(provider.id).map((m) => maskedModel(provider, m)) };
    }
    if (!args.modelId) throw new ToolError(`${args.action} needs modelId.`);
    if (args.action === "delete") {
      const deleted = repos.providers.deleteModel(provider.id, args.modelId);
      if (!deleted) throw new ToolError(`Provider ${provider.id} has no model ${args.modelId}.`);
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
      priceIn: args.priceIn,
      priceOut: args.priceOut,
      priceCached: args.priceCached,
    });
    llm.clearCooldown(provider.id);
    return { ok: true, model: maskedModel(provider, saved), effective: llm.capabilities(provider, saved.modelId) };
  },
});

/** How long `sys_fallback_manage(refresh)` waits before leaving the scan to finish in the background. */
export const FALLBACK_REFRESH_WAIT_MS = 60_000;

export const sysFallbackManage = defineTool({
  name: "sys_fallback_manage",
  description:
    `Manage fallback models and primary-model cooldowns: when a primary model fails because its quota ran out, its subscription lapsed, it broke or it timed out, requests try the fallback chain in order (up to three models picked automatically, or up to ${MAX_MANUAL_FALLBACKS} pinned by the owner). status shows the state; refresh rescans every provider's free models and picks them with probes (restores automatic mode; allowTraining=false means models that use requests for training are not picked); set pins the chain manually: one model with providerId and modelId (always probed), or an ordered list in models (models not already pinned are probed; the list replaces the whole chain, so send it complete to add, remove or reorder); off turns fallback off; clear_cooldown lifts the cooldown of primary models at once (optionally only for providerId) to switch back to the primary model immediately.`,
  schema: z.object({
    action: z.enum(["status", "refresh", "set", "off", "clear_cooldown"]),
    providerId: z.string().min(1).optional().describe("set (one model): the provider; optional for clear_cooldown (omit to clear every cooldown)"),
    modelId: z.string().min(1).optional().describe("set (one model): the model id"),
    models: z.array(z.object({ providerId: z.string().min(1), modelId: z.string().min(1) })).min(1).max(MAX_MANUAL_FALLBACKS).optional()
      .describe(`set: the whole ordered chain, first tried first (1 to ${MAX_MANUAL_FALLBACKS} models); use instead of providerId and modelId`),
    allowTraining: z.boolean().optional().describe("refresh: whether auto selection may pick free models that train on requests (off by default; when allowed they rank last). Omit to keep the current choice."),
    skipProbe: z.boolean().default(false).describe("set: skip the probe (not recommended)"),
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
          note: cleared > 0 ? `Cleared ${cleared} cooldown records; following requests go to the primary model first right away.` : "No model is cooling down right now.",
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
        if (!finished) return { running: true, note: "The scan is still running in the background (probing free models one by one); check the result later with status.", fallback: fallbackView(ctx) };
        return fallbackView(ctx);
      }
      case "set": {
        // The fallback models stand in for chat: only chat models (DU-98), and one already in the chain is not judged
        // again; an unknown provider is left to the manager's own error.
        const inChain = new Set((fallback.status?.().backups ?? []).map((backup) => backup.providerId + "/" + backup.modelId));
        for (const ref of args.models ?? (args.providerId && args.modelId ? [{ providerId: args.providerId, modelId: args.modelId }] : [])) {
          const provider = ctx.services.repos.providers.get(ref.providerId);
          if (provider && !inChain.has(ref.providerId + "/" + ref.modelId)) assertModelKind(ctx.services.repos, provider, ref.modelId, "chat", "the fallback chain");
        }
        if (args.models) {
          let result: Awaited<ReturnType<typeof fallback.setChain>>;
          try {
            result = await fallback.setChain(args.models, { skipProbe: args.skipProbe });
          } catch (err) {
            throw new ToolError((err as Error).message);
          }
          if (result.failed) {
            return { ok: false, reason: `The connectivity probe of ${result.failed.providerId}/${result.failed.modelId} failed; the fallback chain is unchanged`, probe: result.failed.probe };
          }
          return { ok: true, fallback: fallbackView(ctx), probes: result.probes.length ? result.probes.map((entry) => entry.probe) : undefined };
        }
        if (!args.providerId || !args.modelId) throw new ToolError("set needs providerId and modelId, or models.");
        let result: Awaited<ReturnType<typeof fallback.pin>>;
        try {
          result = await fallback.pin(args.providerId, args.modelId, { skipProbe: args.skipProbe });
        } catch (err) {
          throw new ToolError((err as Error).message);
        }
        if (result.probe && !result.probe.ok) return { ok: false, reason: "The connectivity probe failed; the fallback model is unchanged", probe: result.probe };
        return { ok: true, fallback: fallbackView(ctx), probe: result.probe };
      }
      case "off":
        fallback.disable();
        return { ok: true, fallback: fallbackView(ctx), note: "Fallback models are off; use refresh to turn automatic selection back on." };
    }
  },
});

export const sysProviderUpsert = defineTool({
  name: "sys_provider_upsert",
  description:
    "Add or update a model provider. When adding, preset can fill in the protocol and address; otherwise provide protocol and baseUrl. apiKey is required except for local presets. When updating, pass only the fields to change. extraHeaders override the default request headers (such as User-Agent).",
  schema: z.object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{1,31}$/, "Only lowercase letters, digits and hyphens are allowed")
      .describe("Provider id, such as 'opencode-go' or 'openrouter'"),
    preset: z.enum(Object.keys(PROVIDER_PRESETS) as ProviderPresetId[]).optional(),
    protocol: z.enum(PROTOCOLS).optional(),
    baseUrl: z.url({ protocol: /^https?$/ }).optional().describe("API root address, such as https://opencode.ai/inference/go/openai/v1"),
    apiKey: z.string().trim().min(1).optional(),
    extraApiKeys: z.array(z.string().trim().min(8)).max(MAX_EXTRA_API_KEYS).optional()
      .describe("Further keys of the same account or plan, used in turn when one is refused or rate limited (replaces the whole set; an empty list removes them)"),
    extraHeaders: z.record(z.string(), z.string()).optional().describe("Extra/overriding request headers (replaces the whole set)"),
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
      throw new ToolError("A new provider needs protocol, baseUrl and apiKey (preset can fill in defaults).");
    }
    if (args.apiKey && args.apiKey.length < 8 && preset?.requiresApiKey !== false) {
      throw new ToolError("apiKey needs at least 8 characters, except for local presets without a key.");
    }
    if (args.enabled === false && repos.providers.listSlots().some((s) => s.providerId === args.id)) {
      throw new ToolError("This provider is still used by a model slot. Switch the slot with sys_slot_assign before disabling it.");
    }
    const next = {
      id: args.id,
      protocol,
      baseUrl,
      apiKey,
      apiKeys: args.extraApiKeys,
      extraHeaders: args.extraHeaders ?? existing?.extraHeaders ?? {},
      enabled: args.enabled ?? existing?.enabled ?? true,
    };
    registerSecret(next.apiKey);
    for (const key of next.apiKeys ?? []) registerSecret(key);
    let saved: Provider;
    try {
      saved = repos.providers.upsert(next);
    } catch (err) {
      if (err instanceof ProviderUrlKeyError) throw new ToolError(err.message);
      throw err;
    }
    if (existing) ctx.services.llm.clearCooldown(args.id);
    return {
      ok: true,
      created: !existing,
      provider: providerView(saved),
      next: "Call sys_provider_test to verify connectivity before switching a slot with sys_slot_assign.",
    };
  },
});

export const sysProviderTest = defineTool({
  name: "sys_provider_test",
  description: "Run a two-step connectivity probe against a provider and model: basic inference + a tool-calling round trip, reporting the time of each step; optionally fetch the list of available models.",
  schema: z.object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    listModels: z.boolean().default(false).describe("Whether to also fetch the provider's model list"),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    if (!ctx.services.repos.providers.get(args.providerId)) throw new ToolError(`Provider ${args.providerId} does not exist.`);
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
    "Hot-switch a logical slot (chat=conversation, guard=verification questions, digest=digests, planner=planning) to a provider and model. By default check connectivity first, or check the provider listing for music and video. A failed check leaves the slot unchanged.",
  schema: z.object({
    slot: z.enum(MODEL_SLOTS),
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(256).max(65_536).or(z.literal(0)).optional(),
    timeoutMs: z.number().int().min(5_000).max(300_000).optional(),
    reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional()
      .describe("How hard a reasoning model thinks on this slot (off / low / medium / high); null leaves it to the model. Ignored by a model that has no such setting."),
    skipProbe: z.boolean().default(false).describe("Skip the probe and switch directly (not recommended)"),
  }).refine(({ slot, maxTokens }) => maxTokens !== 0 || slot === "music" || slot === "video", {
    path: ["maxTokens"], message: "Only music and video accept a zero token budget.",
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { repos, llm } = ctx.services;
    const provider = repos.providers.get(args.providerId);
    if (!provider) throw new ToolError(`Provider ${args.providerId} does not exist.`);
    if (!provider.enabled) throw new ToolError(`Provider ${args.providerId} is disabled.`);
    const held = repos.providers.getSlot(args.slot);
    if (held?.providerId !== args.providerId || held?.modelId !== args.modelId) assertModelKind(repos, provider, args.modelId, args.slot, `the ${args.slot} slot`);
    let probe: Awaited<ReturnType<typeof llm.probe>> | undefined;
    if (!args.skipProbe && (args.slot === "music" || args.slot === "video")) {
      if (!(await llm.listModels(provider)).includes(args.modelId)) {
        return { ok: false, switched: false, reason: "The provider did not list that model. The slot is unchanged." };
      }
    } else if (!args.skipProbe) {
      probe = await llm.probe(args.providerId, args.modelId);
      const basicOk = probe.steps[0]?.ok ?? false;
      const toolsOk = probe.steps[1]?.ok ?? false;
      const needsTools = args.slot === "chat" || args.slot === "planner";
      if (!basicOk || (needsTools && !toolsOk)) {
        return { ok: false, switched: false, reason: "The connectivity probe failed; the slot is unchanged", probe };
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
      reasoningEffort: args.reasoningEffort,
    });
    const clearedCooldowns = llm.clearCooldown(args.providerId);
    return { ok: true, switched: true, clearedCooldowns, previous: current, slot: saved, probe };
  },
});

export const sysChatModel = defineTool({
  name: "sys_chat_model",
  description:
    "View or set the model this conversation answers with instead of the chat slot's model (for example a stronger model in one group, a cheaper one in another). With no arguments it returns the current choice; providerId + modelId sets it; clear=true goes back to the chat slot's model. It acts on the conversation the request came from. The slot's temperature, output limit and backups still apply.",
  schema: z.object({
    providerId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    clear: z.boolean().optional().describe("true goes back to the chat slot's model"),
  }),
  // Owner-only by capability: which model a conversation spends on is the owner's decision, wherever they ask.
  anyOf: ["system"],
  scopes: ["dm", "chat"],
  ownerDmOnly: false,
  phase: 1,
  visible: (ctx) => ctx.caller.isOwner,
  async execute(args, ctx) {
    const { repos, llm } = ctx.services;
    const current = repos.settings.getChat(ctx.scope.key);
    if (!current) throw new ToolError("This conversation is not known yet.");
    const slot = repos.providers.getSlot("chat");
    const view = (model: { providerId: string; modelId: string } | null) => ({
      conversationModel: model,
      chatSlot: slot ? { providerId: slot.providerId, modelId: slot.modelId } : null,
    });
    if (args.clear) {
      repos.settings.updateChatConfig(ctx.scope.key, { modelOverride: null });
      return { ok: true, ...view(null) };
    }
    if (!args.providerId && !args.modelId) return view(current.modelOverride);
    if (!args.providerId || !args.modelId) throw new ToolError("Setting the conversation's model needs both providerId and modelId.");
    const provider = repos.providers.get(args.providerId);
    if (!provider) throw new ToolError(`Provider ${args.providerId} does not exist.`);
    if (!provider.enabled) throw new ToolError(`Provider ${args.providerId} is disabled.`);
    assertModelKind(repos, provider, args.modelId, "chat", "a conversation");
    const probe = await llm.probe(args.providerId, args.modelId);
    if (!(probe.steps[0]?.ok ?? false) || !(probe.steps[1]?.ok ?? false)) {
      return { ok: false, switched: false, reason: "The connectivity probe failed; the conversation's model is unchanged", probe };
    }
    const model = { providerId: args.providerId, modelId: args.modelId };
    repos.settings.updateChatConfig(ctx.scope.key, { modelOverride: model });
    return { ok: true, switched: true, ...view(model) };
  },
});

export const sysPersonaUpdate = defineTool({
  name: "sys_persona_update",
  description:
    "View or hot-update the global persona (the owner can use it in groups or direct chats). The persona has three layers: identity (identity and speaking style), rules (working rules), ownerPrefs (owner preferences). " +
    "With no arguments it returns the current content of all three layers; append adds one preference to the end of ownerPrefs (e.g. a new form of address or tone) without rewriting the whole text from memory; " +
    "layer + text replaces one whole layer; reset=true restores the default persona.",
  schema: z.object({
    layer: z.enum(PERSONA_LAYERS).optional().describe("The layer to replace as a whole: identity / rules / ownerPrefs"),
    text: z.string().trim().max(MAX_PERSONA_LAYER_CHARS).optional().describe("The new full text of that layer (an empty string clears ownerPrefs)"),
    append: z.string().trim().min(2).max(500).optional().describe("One short preference to add to the end of ownerPrefs"),
    reset: z.boolean().optional().describe("true restores the default persona"),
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
      throw new ToolError("Use only one of layer/text, append and reset at a time.");
    }
    if (replace && (args.layer === undefined || args.text === undefined)) throw new ToolError("Replacing a layer needs both layer and text.");
    if (replace && args.layer !== "ownerPrefs" && args.text!.length < 10) throw new ToolError("identity and rules cannot be empty or too short.");
    if (args.reset) return { updated: true, persona: resetPersona(settings) };
    if (replace) {
      const persona = savePersona(settings, { [args.layer!]: args.text! });
      return withPromiseNote(ctx, { updated: true, persona }, args.text!, ["global"]);
    }
    if (args.append !== undefined) {
      const current = loadPersona(settings).ownerPrefs.trimEnd();
      const next = current ? `${current}\n- ${args.append}` : `- ${args.append}`;
      if (next.length > MAX_PERSONA_LAYER_CHARS) throw new ToolError(`Owner preferences are too long (limit ${MAX_PERSONA_LAYER_CHARS} characters). Trim them or replace the whole layer first.`);
      const persona = savePersona(settings, { ownerPrefs: next });
      return withPromiseNote(ctx, { updated: true, persona }, args.append, ["global"]);
    }
    return { updated: false, persona: loadPersona(settings) };
  },
});

const INSPECT_MAX_CHARS = 32_000;
const INSPECT_BUDGET = INSPECT_MAX_CHARS - 1_000;

// Reserve room for truncation metadata. Count escaped JSON, removing only whole entries.
function trimInspection(payload: object, lists: unknown[][], oldestFirst?: unknown[]): boolean {
  let excess = JSON.stringify(payload).length - INSPECT_BUDGET;
  if (excess <= 0) return false;
  for (const list of lists) {
    while (list.length && excess > 0) {
      const item = list === oldestFirst ? list.shift() : list.pop();
      excess -= JSON.stringify(item).length + (list.length ? 1 : 0);
    }
  }
  return true;
}

export const sysInspectChats = defineTool({
  name: "sys_inspect_chats",
  maxResultChars: INSPECT_MAX_CHARS,
  readOnly: true,
  description:
    "Read-only inspection across groups: without chat it lists every group/channel/direct chat the bot knows; with chat (chat_id, @username, scope key or name) it returns that conversation's settings, recent messages, memories and grants.",
  schema: z.object({
    chat: z.coerce.string().trim().min(1).max(200).optional().describe("The conversation to inspect"),
    messages: z.number().int().min(1).max(50).default(20).describe("Number of recent messages to sample"),
  }),
  ...OWNER_DM,
  async execute(args, ctx) {
    const { repos, timeZone } = ctx.services;
    if (args.chat === undefined) {
      const all = repos.settings.listChats();
      let truncated = all.length > 100;
      const chats = all.slice(0, 100).map((c) => {
        const title = /^.{0,80}/su.exec(c.title)![0];
        if (title !== c.title) truncated = true;
        return {
          chatId: c.chatId,
          scopeKey: c.scopeKey,
          type: c.chatType,
          title,
          username: c.username ? `@${c.username}` : undefined,
          botIsMember: c.isMember,
          lastMessageAt: c.lastMessageAt ? formatLocal(c.lastMessageAt, timeZone) : null,
          messagesStored: repos.messages.countByScope(c.scopeKey),
        };
      });
      const count = all.length;
      if (trimInspection({ count, chats }, [chats])) truncated = true;
      return { count, shown: chats.length, chats, ...(truncated && { truncated }) };
    }
    const cfg = await resolveChat(ctx, args.chat);
    const scopeKey = scopeOfChat(cfg).key;
    const detail = {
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
    const { recentMessages, memories, acl } = detail;
    // Keep the history when a large persona or rule set crowds it out.
    const compact = JSON.stringify(detail.config).length > 8_000 && JSON.stringify(detail).length > INSPECT_BUDGET;
    const payload = compact ? { ...detail, config: { chatId: cfg.chatId, chatType: cfg.chatType } } : detail;
    const trimmed = trimInspection(payload, [recentMessages, memories, acl], recentMessages);
    return compact || trimmed ? { ...payload, truncated: true } : payload;
  },
});

export const sysRuntimeConfig = defineTool({
  name: "sys_runtime_config",
  description:
    "View or change the runtime limits on tool-call rounds (chatMaxIterations for foreground conversations, 1–50; bgMaxIterations for background sub-agents, 5–100), or lift primary-model cooldowns at once (clearCooldown=true) to switch back to the primary model. With no arguments it returns the current values, cooldown status and recommended presets; arguments take effect at once. Owner only (in direct chats and groups).",
  schema: z.object({
    chatMaxIterations: z.number().int().min(CHAT_MAX_ITERATIONS_MIN).max(CHAT_MAX_ITERATIONS_MAX).optional()
      .describe("Maximum tool-call rounds per foreground conversation turn (1–50, recommended 15; 30–50 for deep research)"),
    bgMaxIterations: z.number().int().min(BG_MAX_ITERATIONS_MIN).max(BG_MAX_ITERATIONS_MAX).optional()
      .describe("Maximum tool-call rounds of a background sub-agent (spawn_background_task) (5–100, recommended 50)"),
    clearCooldown: z.boolean().optional()
      .describe("true lifts the cooldown of every primary model at once, so following requests switch back to the primary slot model immediately"),
    clearCooldownProvider: z.string().trim().min(1).max(64).optional()
      .describe("Lift the model cooldowns of this provider only (with clearCooldown or on its own)"),
  }),
  anyOf: ["system"],
  scopes: ["dm", "chat"],
  phase: 1,
  async execute(args, ctx) {
    const rt = ctx.services.runtimeSettings;
    if (!rt) throw new ToolError("The current runtime does not support changing the runtime configuration on the fly.");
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
      ...(c.reason ? { reason: c.reason } : {}),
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

export const sysVerifyQuestions = defineTool({
  name: "sys_verify_questions",
  description:
    "The library of join-verification questions. Questions written by the guard model are kept and asked again in random order, so a full library costs no tokens; " +
    "each is dropped after 25 uses and replaced. status shows how many each language holds; generate writes `count` more (the library stays that much larger, at most 200 per language); " +
    "rotate replaces the `count` most used and oldest questions with new ones. New questions are written in the background, a few seconds each. " +
    "Results are counts only, never a question or an answer, so the owner may use it in a group too.",
  schema: z.object({
    action: z.enum(["status", "generate", "rotate"]),
    count: z.number().int().min(1).max(50).optional().describe("generate / rotate: how many questions"),
    language: z.enum(LOCALES).optional().describe("Which language's questions; default: the installation's language"),
  }),
  // Counts only: an owner may ask in a group as well as in their direct chat (DU-93). Only in the owner's own
  // live turn: a scheduled job, a goal wakeup or a background task does not write questions on its own.
  anyOf: ["system"],
  scopes: ["dm", "chat"],
  phase: 1,
  visible: (ctx) => ctx.services.verifyPool !== undefined && ctx.caller.isOwner && !!ctx.turn && !ctx.job && !ctx.goalId && !ctx.backgroundTaskId,
  async execute(args, ctx) {
    const pool = ctx.services.verifyPool;
    if (!pool) throw new ToolError("The question library is not available.");
    const zone = ctx.services.timeZone;
    if (args.action === "status") {
      return {
        libraries: pool.status().map(({ oldestAt, newestAt, ...rest }) => ({
          ...rest,
          ...(oldestAt ? { oldestWritten: formatLocal(oldestAt, zone) } : {}),
          ...(newestAt ? { newestWritten: formatLocal(newestAt, zone) } : {}),
        })),
      };
    }
    if (args.count === undefined) throw new ToolError(`${args.action} requires count.`);
    const locale = args.language ?? defaultLocale();
    if (!pool.status()[0]?.modelReady) throw new ToolError("No model is assigned to the guard slot, so no question can be written. Verification uses the built-in question generators meanwhile.");
    const { callerKey } = toolBudget(ctx);
    // The library serves every group: asked for in a group, it is paid as if asked in the owner's direct chat,
    // so a group's own budget is not spent on it.
    const scopeKey = ctx.scope.type === "dm" || ctx.caller.id === null ? ctx.scope.key : scopeKeyOf(ctx.scope.instanceId, "dm", ctx.caller.id);
    const payer = { scopeKey, ...(callerKey ? { callerKey } : {}) };
    const { oldestAt: _oldest, newestAt: _newest, ...after } = args.action === "generate" ? pool.generate(locale, args.count, payer) : pool.rotate(locale, args.count, payer);
    return {
      ok: true,
      ...after,
      // Rotating a library that held nothing removes nothing and writes nothing.
      writing: "removed" in after && after.removed === 0 ? 0 : Math.max(0, after.target - after.size),
      note: after.target - after.size < args.count && args.action === "generate" ? "The library is at its limit of 200 questions per language." : undefined,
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
  sysChatModel,
  sysFallbackManage,
  sysPersonaUpdate,
  sysInspectChats,
  sysRuntimeConfig,
  sysVerifyQuestions,
];
