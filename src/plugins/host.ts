/**
 * What the core lends to the plugin runtime besides the kernel services
 * (SDK 2.2). The runtime (`src/sdk/runtime.ts`) reaches conversations,
 * the model, history, memory, learning, skills and the provider registries
 * only through this object, and every member here is already narrowed to what
 * a plugin may do: there is no repository, no LLM registry and no channel
 * adapter in it.
 *
 * A member that is absent (a minimal kernel in a test) makes the matching
 * `PluginApi` call fail with a clear message instead of doing something else.
 */
import type { ActionPort } from "../channels/action-port";
import { normalizeFact } from "../db/repo/memories";
import type { MessagesRepo, StoredMessage } from "../db/repo/messages";
import type { InstalledPluginsRepo } from "../db/repo/plugins";
import type { UsageRepo } from "../db/repo/usage";
import type { ActionTokenStore } from "../format/action-tokens";
import type { KbSyncService } from "../kb/sync";
import type { LearningPipeline } from "../learning/pipeline";
import { startOfLocalDay } from "../learning/safety";
import { usageErrorClass, type UsageErrorClass } from "../llm/error-class";
import type { PluginMediaProviders } from "../llm/plugin-media";
import { estimateTokens } from "../llm/tokens";
import { LlmError, type LlmClient, type LlmMessage } from "../llm/types";
import { redact } from "../logger";
import { isStalePastEvent, type AutoExtractService } from "../memory/auto-extract";
import type { RecallHit, RecallOptions } from "../memory/search";
import { GLOBAL_SCOPE_KEY, isProfileScopeKey, parseScopeKey } from "../scope";
import { PluginBudgetError, PluginLlmError, PluginToolError } from "../sdk/errors";
import type { PluginLlmErrorClass } from "../sdk/contract/errors";
import type {
  PluginLearningSignal,
  PluginLlmBudget,
  PluginLlmRequest,
  PluginLlmResult,
  PluginMemoryEntry,
  PluginMemorySave,
  PluginMemorySaveResult,
  PluginMessage,
} from "../sdk/types";
import type { SkillManager } from "../skills/manager";
import type { SearchService } from "../web/search";
import type { PluginHooks } from "./hooks";
import type { PluginScopes } from "./scopes";

/** Model tokens a plugin may use per day unless the operator set another budget. */
export const DEFAULT_PLUGIN_LLM_DAILY_TOKENS = 200_000;
/** Longest input of one plugin model call, in characters (system text plus messages). */
export const PLUGIN_LLM_MAX_INPUT_CHARS = 48_000;
export const PLUGIN_LLM_MAX_MESSAGES = 40;
export const PLUGIN_HISTORY_MAX = 50;
export const PLUGIN_MEMORY_FACT_CHARS = 500;
const PURPOSE_RE = /^[a-z][a-z0-9-]{0,31}$/;

export interface PluginHost {
  scopes: PluginScopes;
  hooks: PluginHooks;
  /** Delivery to a conversation: scrubbed, chunked, with the platform's own formatting. */
  port?: Pick<ActionPort, "sendRichMarkdown" | "sendMedia" | "editRichMarkdown">;
  /** Button tokens of the kind `plugin:<id>`. */
  actions?: Pick<ActionTokenStore, "issue" | "registerKind">;
  llm?: PluginLlmGateway;
  history?: PluginHistoryReader;
  memory?: PluginMemoryBridge;
  learning?: Pick<LearningPipeline, "onPluginSignal">;
  skills?: Pick<SkillManager, "registerPluginSkill">;
  search?: Pick<SearchService, "registerProvider">;
  kbImporters?: Pick<KbSyncService, "registerImporter">;
  /** Speech, transcription and image backends (`provider:tts` / `provider:stt` / `provider:image`, SDK 2.6.0). */
  media?: Pick<PluginMediaProviders, "register">;
}

// ---------------------------------------------------------------- model

export interface PluginLlmGatewayDeps {
  llm: LlmClient;
  usage: Pick<UsageRepo, "countPurpose">;
  plugins: Pick<InstalledPluginsRepo, "get">;
  timeZone: string;
  /** Removes server details from what a plugin sends to a model. */
  forModel?: (text: string) => string;
  now?: () => number;
}

/**
 * Model calls on a plugin's behalf: the `fast` slot (or its stand-in), no
 * tools, usage recorded under `plugin:<id>` and counted against the plugin's
 * daily budget. Calls of one plugin run one after another, so two of them
 * cannot both slip under the limit.
 */
export class PluginLlmGateway {
  private readonly lanes = new Map<string, Promise<unknown>>();
  /** Tokens charged by estimate today, for calls whose usage the provider did not report or the log did not take. */
  private readonly estimated = new Map<string, { day: number; tokens: number }>();

  constructor(private readonly deps: PluginLlmGatewayDeps) {}

  private day(): number {
    return startOfLocalDay((this.deps.now ?? Date.now)(), this.deps.timeZone);
  }

  budget(pluginId: string): PluginLlmBudget {
    return this.budgetForDay(pluginId, this.day());
  }

  private budgetForDay(pluginId: string, day: number): PluginLlmBudget {
    const stored = this.deps.plugins.get(pluginId)?.llmDailyTokens;
    const limit = stored === null || stored === undefined ? DEFAULT_PLUGIN_LLM_DAILY_TOKENS : Math.max(0, stored);
    const extra = this.estimated.get(pluginId);
    const used = this.deps.usage.countPurpose(`plugin:${pluginId}`, day).tokens + (extra?.day === day ? extra.tokens : 0);
    return { limit, used, remaining: Math.max(0, limit - used) };
  }

  /** `stillAllowed` is asked when the call's turn comes: the plugin may have been stopped or switched off while it waited. */
  generate(pluginId: string, request: PluginLlmRequest, signal: AbortSignal, stillAllowed?: () => boolean): Promise<PluginLlmResult> {
    const previous = this.lanes.get(pluginId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => {
      if (signal.aborted || stillAllowed?.() === false) throw new PluginToolError("The plugin is not active here any more.");
      return this.run(pluginId, request, signal);
    });
    const settled = run.catch(() => undefined);
    this.lanes.set(pluginId, settled);
    void settled.then(() => {
      if (this.lanes.get(pluginId) === settled) this.lanes.delete(pluginId);
    });
    return run;
  }

  private async run(pluginId: string, request: PluginLlmRequest, signal: AbortSignal): Promise<PluginLlmResult> {
    if (typeof request?.purpose !== "string" || !PURPOSE_RE.test(request.purpose)) throw new PluginToolError("llm.generate needs a purpose such as \"summary\"");
    if (!Array.isArray(request.messages) || request.messages.length === 0 || request.messages.length > PLUGIN_LLM_MAX_MESSAGES) {
      throw new PluginToolError(`llm.generate needs between 1 and ${PLUGIN_LLM_MAX_MESSAGES} messages`);
    }
    const clean = (text: string) => {
      const masked = redact(text);
      return this.deps.forModel ? this.deps.forModel(masked) : masked;
    };
    const messages: LlmMessage[] = [];
    let chars = 0;
    let inputEstimate = 0;
    if (request.system !== undefined) {
      if (typeof request.system !== "string") throw new PluginToolError("llm.generate: system must be text");
      const content = clean(request.system);
      messages.push({ role: "system", content });
      chars += request.system.length;
      inputEstimate += estimateTokens(content);
    }
    for (const message of request.messages) {
      if ((message?.role !== "user" && message?.role !== "assistant") || typeof message.content !== "string") {
        throw new PluginToolError("llm.generate: a message needs the role \"user\" or \"assistant\" and text content");
      }
      const content = clean(message.content);
      messages.push({ role: message.role, content });
      chars += message.content.length;
      inputEstimate += estimateTokens(content);
    }
    if (chars > PLUGIN_LLM_MAX_INPUT_CHARS) throw new PluginToolError(`llm.generate: the input is longer than ${PLUGIN_LLM_MAX_INPUT_CHARS} characters`);
    const startedDay = this.day();
    const before = this.budgetForDay(pluginId, startedDay);
    // What is left must at least cover what the call sends (CJK-aware via estimateTokens).
    if (before.remaining <= 0 || before.remaining < inputEstimate) throw new PluginBudgetError(pluginId, before.limit, before.used);
    const abortSignal = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
    let result: Awaited<ReturnType<LlmClient["generate"]>>;
    try {
      result = await this.deps.llm.generate({
        slot: "fast",
        sessionKey: `plugin:${pluginId}:${request.purpose}`,
        purpose: `plugin:${pluginId}`,
        ...(request.scopeKey ? { scopeKey: request.scopeKey } : {}),
        messages,
        abortSignal,
      });
    } catch (err) {
      // What a provider answered may quote the request it got, credentials included: the plugin learns
      // only the HTTP status and/or sanitized error class. The details are in the service's own log.
      if (abortSignal.aborted) throw new PluginToolError("The model call was stopped.");
      throw pluginLlmError(err);
    }
    // A call the usage log holds nothing for is charged by estimate, so it cannot be free.
    const day = this.day();
    if (this.budgetForDay(pluginId, day).used <= (day === startedDay ? before.used : 0)) {
      const extra = this.estimated.get(pluginId);
      const tokens = inputEstimate + estimateTokens(result.text);
      this.estimated.set(pluginId, { day, tokens: (extra?.day === day ? extra.tokens : 0) + tokens });
    }
    return {
      text: redact(result.text),
      usage: { inputTokens: result.usage?.promptTokens ?? result.usage?.inputTokens ?? 0, outputTokens: result.usage?.outputTokens ?? 0 },
      budget: this.budget(pluginId),
    };
  }
}

/**
 * A failed model call as a plugin may see it (SDK 2.6.0): a typed class, a retry hint, the HTTP status and the
 * usage class as a fixed label. Built from those alone, so nothing a provider answered reaches plugin code.
 */
export function pluginLlmError(err: unknown): PluginLlmError {
  const raw = (err as { status?: unknown } | null)?.status;
  const status = typeof raw === "number" && Number.isInteger(raw) ? raw : undefined;
  const usage = usageErrorClass(err);
  // A failure that is not the provider's own (`LlmError`) is classified by the status it carries, when it has one.
  const byStatus = usage === "other" && status !== undefined ? usageErrorClass(new LlmError("model call failed", status)) : usage;
  return new PluginLlmError(pluginLlmErrorClass(byStatus, err), {
    ...(status === undefined ? {} : { status }),
    ...(usage === "other" ? {} : { reason: usage }),
  });
}

function pluginLlmErrorClass(usage: UsageErrorClass, err: unknown): PluginLlmErrorClass {
  switch (usage) {
    case "rate-limit": return "rate-limit";
    case "timeout": return "timeout";
    case "auth": return "auth";
    case "bad-request": case "too-long": case "refusal": return "bad-request";
    case "server": case "network": return "server";
    case "budget": return "budget";
    case "not-found": case "unsuitable": return "unavailable";
    default:
      // The registry's own refusal when no model is set up for the slot (and none stands in for it).
      return err instanceof LlmError && err.status === undefined && /\bis not configured\b/.test(err.message) ? "unavailable" : "other";
  }
}

// ---------------------------------------------------------------- history

/** A stored message as a plugin may read it: text with registered secrets masked, attachment metadata only. */
export function toPluginMessage(message: StoredMessage, extra: Partial<Pick<PluginMessage, "replyToUserId">> & { isBot?: boolean } = {}): PluginMessage {
  return {
    scopeKey: message.scopeKey,
    messageId: message.messageId,
    ...(message.threadId ? { threadId: message.threadId } : {}),
    sender: { id: message.senderId, name: redact(message.senderName), ...(extra.isBot ? { isBot: true } : {}) },
    text: redact(message.content),
    ...(message.replyToId ? { replyToMessageId: message.replyToId } : {}),
    ...(extra.replyToUserId ? { replyToUserId: extra.replyToUserId } : {}),
    attachments: (message.attachments ?? []).map((a) => ({
      kind: a.kind,
      ...(a.name ? { filename: redact(a.name) } : {}),
      ...(a.mime ? { mime: a.mime } : {}),
      ...(typeof a.size === "number" ? { size: a.size } : {}),
    })),
    at: message.createdAt,
  };
}

export type PluginHistoryReader = (scopeKey: string, limit: number) => PluginMessage[];

export function createHistoryReader(messages: Pick<MessagesRepo, "recent"> & Partial<Pick<MessagesRepo, "get">>): PluginHistoryReader {
  return (scopeKey, limit) => {
    const n = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), PLUGIN_HISTORY_MAX) : 20;
    const rows = messages.recent(scopeKey, n);
    const senderById = new Map<string, string | null>(rows.map((m) => [m.messageId, m.senderId]));
    const resolveReplySender = (replyToId: string | null): string | undefined => {
      if (!replyToId) return undefined;
      if (!senderById.has(replyToId)) {
        const fetched = messages.get?.(scopeKey, replyToId);
        senderById.set(replyToId, fetched ? fetched.senderId : null);
      }
      return senderById.get(replyToId) ?? undefined;
    };
    return rows.map((m) => {
      const replyToUserId = resolveReplySender(m.replyToId);
      return toPluginMessage(m, replyToUserId ? { replyToUserId } : undefined);
    });
  };
}

// ---------------------------------------------------------------- memory

export interface PluginMemoryBridge {
  search(scopeKey: string, query: string, limit: number): Promise<PluginMemoryEntry[]>;
  save(pluginId: string, scopeKey: string, fact: string, options: PluginMemorySave): Promise<PluginMemorySaveResult>;
}

export interface PluginMemoryBridgeDeps {
  recall: (query: Pick<RecallOptions, "scopeKey" | "query" | "limit">) => Promise<RecallHit[]>;
  writer: Pick<AutoExtractService, "writeFromPlugin">;
}

/**
 * Memory for plugins: recall over one conversation, and saving through the
 * shared write path. The caller (the runtime) has already checked that the
 * scope is a conversation the plugin is switched on in, so a profile scope or
 * `global` never gets here.
 */
export function createMemoryBridge(deps: PluginMemoryBridgeDeps): PluginMemoryBridge {
  return {
    async search(scopeKey, query, limit) {
      const text = typeof query === "string" ? query.trim().slice(0, 400) : "";
      if (!text) return [];
      const hits = await deps.recall({ scopeKey, query: text, limit: Math.min(Math.max(Math.trunc(limit) || 5, 1), 20) });
      return hits.map(({ memory }) => ({
        id: memory.id,
        fact: redact(memory.fact),
        category: memory.category,
        about: memory.targetUserId,
        source: memory.source,
        createdAt: memory.createdAt,
      }));
    },
    async save(pluginId, scopeKey, fact, options) {
      const text = typeof fact === "string" ? fact.replace(/\s+/g, " ").trim() : "";
      if (!text) return { status: "refused", reason: "the fact is empty" };
      if (text.length > PLUGIN_MEMORY_FACT_CHARS) return { status: "refused", reason: `the fact is longer than ${PLUGIN_MEMORY_FACT_CHARS} characters` };
      const days = options.expiresInDays;
      if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= 365)) return { status: "refused", reason: "expiresInDays must be between 1 and 365" };
      const category = options.category ?? "fact";
      const result = await deps.writer.writeFromPlugin({
        pluginId,
        scopeKey,
        fact: text,
        category,
        targetUserId: typeof options.about === "string" && options.about ? options.about : null,
        ...(days !== undefined ? { expiresInDays: days } : {}),
      });
      const stored = result.saved[0] ?? result.updated[0];
      if (stored) return { status: "saved", id: stored.id };
      if (result.pending > 0) return { status: "pending" };
      if (result.duplicates > 0) return { status: "duplicate" };
      if (redact(text) !== text) return { status: "refused", reason: "the text holds a protected value" };
      if (isStalePastEvent(text, category, Date.now())) return { status: "refused", reason: "the event date is already in the past" };
      if (!normalizeFact(text)) return { status: "refused", reason: "the fact has no searchable text" };
      if (!parseScopeKey(scopeKey) || scopeKey === GLOBAL_SCOPE_KEY || isProfileScopeKey(scopeKey)) {
        return { status: "refused", reason: "invalid conversation scope" };
      }
      return { status: "refused", reason: "the conversation's memory is full" };
    },
  };
}

export type { PluginLearningSignal };
