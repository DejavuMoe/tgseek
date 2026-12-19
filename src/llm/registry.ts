import { SLOT_DEFAULTS } from "../config";
import { RUNTIME_SETTINGS_KEY, runtimeSettingsSchema, type NativeSearchPolicy } from "../settings";
import type { Repos } from "../db/repo";
import type { ModelRef, ModelSlotName, Protocol, Provider } from "../db/repo/providers";
import { redact, registerSecret, type Logger } from "../logger";
import { anthropicAdapter } from "./adapters/anthropic";
import { geminiAdapter } from "./adapters/gemini";
import { baseHeaders, type MeteredRequest, requestJson, sessionHeaderValue } from "./adapters/http";
import { openAiResponsesAdapter, responsesAudioFormat } from "./adapters/openai-responses";
import { openAiAdapter } from "./adapters/openai";
import { guessChatSearchDialects, knownChatSearchDialect, type ChatSearchDialect } from "./search-dialects";
import { type FallbackEvent, fallbackTargets, type ModelInfo, parseModelList } from "./fallback";
import { BudgetExhaustedError, type BudgetService } from "./budget";
import { MAX_AUTO_COOLDOWN_MS, MAX_RETRY_HINT_MS } from "./retry-hint";
import { modelCapabilities, usageCostMicroUsd, type ModelCapabilities } from "./model-catalog";
import { USAGE_ERROR_CLASSES, usageErrorClass, type UsageErrorClass } from "./error-class";
import { CacheReportingBook } from "./cache-reporting";
import { effectiveProvider } from "./presets";
import { effectiveEndpointCaps, endpointKey, noteEndpointUnsupported } from "./endpoint-caps";
import { isContextOverflowError } from "./tokens";
import {
  LlmError,
  mediaNote,
  slotToTarget,
  type LlmAudioMime,
  type LlmUsage,
  type JsonSchemaTool,
  type LlmClient,
  type LlmDelta,
  type LlmGenerateParams,
  type LlmContentPart,
  type LlmGenerateResult,
  type LlmMessage,
  type ProtocolAdapter,
  type ResolvedTarget,
} from "./types";

export const MAX_DISCOVERED_MODELS = 2_000;
export const MAX_DISCOVERY_PAGES = 5;

const ADAPTERS: Record<Protocol, ProtocolAdapter> = {
  openai: openAiAdapter,
  "openai-responses": openAiResponsesAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
};

export interface ProbeStep {
  name: "basic_inference" | "tool_calling";
  ok: boolean;
  latencyMs: number;
  detail: string;
}

export interface ProbeReport {
  providerId: string;
  modelId: string;
  ok: boolean;
  steps: ProbeStep[];
  models?: string[];
  modelsError?: string;
}

const PROBE_TOOL: JsonSchemaTool = {
  name: "ping_probe",
  description: "Connectivity probe. Call it with the nonce you were given.",
  parameters: {
    type: "object",
    properties: { nonce: { type: "string", description: "The nonce from the user message" } },
    required: ["nonce"],
  },
};

/** Statuses meaning "this model/account cannot serve now" (quota, billing, auth, access): the primary cools down longer. */
const QUOTA_STATUSES = new Set([401, 402, 403, 429]);
/** Request-shaped failures that another model would most likely reject too. */
const NO_FALLBACK_STATUSES = new Set([400, 413, 422]);
export const QUOTA_COOLDOWN_MS = 10 * 60_000;
export const TRANSIENT_COOLDOWN_MS = 60_000;
/** A model the provider account may not use (it trains on request data) rests this long; discovery replaces it meanwhile. */
export const POLICY_COOLDOWN_MS = 6 * 3_600_000;
/** Added to a wait the provider named: "resets in 1m" is rounded, and asking a moment early earns another refusal. */
const RETRY_HINT_MARGIN_MS = 30_000;

/** How long a model that just failed is passed over. A wait the provider named wins over the fixed guesses. */
export function cooldownFor(err: LlmError): number {
  if (err.retryAfterMs !== undefined) return Math.min(MAX_RETRY_HINT_MS, Math.max(TRANSIENT_COOLDOWN_MS, err.retryAfterMs + RETRY_HINT_MARGIN_MS));
  if (err.kind === "policy") return POLICY_COOLDOWN_MS;
  return err.status !== undefined && QUOTA_STATUSES.has(err.status) ? QUOTA_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS;
}
/** How a provider answers a streaming request it does not serve: the request is then made once more in one piece. */
const STREAM_REFUSAL_STATUSES = new Set([400, 404, 405, 415, 422, 501]);
/** `kv_settings` key: `{ "<provider>/<model>": <until epoch ms> }` of models that refused to stream. */
export const STREAM_REFUSALS_KEY = "llm_stream_refusals";
/** A model that refused a JSON schema is kept in the same record, under this prefix. */
const SCHEMA_REFUSAL_PREFIX = "json:";
/** A refusal is remembered this long, then streaming is tried again (the provider may have caught up). */
export const STREAM_REFUSAL_TTL_MS = 7 * 24 * 3_600_000;
/**
 * `kv_settings` key: `{ "<kind>:<target>": <until epoch ms> | { until, reason } }` of the models and API keys that are
 * passed over for now. `reason` is the class of the failure (`usageErrorClass`, DU-33), never a provider's text; a
 * bare number is a rest written before reasons were kept.
 */
export const COOLDOWNS_KEY = "llm_cooldowns";
/** Statuses that are about the key and not the model: the provider's next key is tried at once. */
const KEY_STATUSES = new Set([401, 429]);
/** A key the provider refused as invalid rests this long; one that hit its rate limit, a minute. */
export const KEY_AUTH_COOLDOWN_MS = 10 * 60_000;
export const KEY_RATE_COOLDOWN_MS = 60_000;
/** How a provider answers a schema it does not enforce: the request is then made once more in plain JSON mode. */
const SCHEMA_REFUSAL_STATUSES = new Set([400, 404, 415, 422, 501]);
/** Endpoints known to route by `prompt_cache_key`; any other might refuse the unknown field. */
const CACHE_KEY_HOSTS = /^https:\/\/api\.openai\.com\//i;
const NO_VISION_NOTE = "[An image was attached here, but the current model cannot view images.]";
const NO_DOCUMENT_NOTE = "[A PDF was attached here, but the current model cannot read documents.]";

/** A short, stable stand-in for an API key in stored state: never the key, and not reversible. */
export function keyFingerprint(apiKey: string): string {
  return new Bun.CryptoHasher("sha256").update(apiKey).digest("hex").slice(0, 12);
}

/** Why a model or a key rests (DU-33): the class of the failure that sent it to rest. */
export type CooldownReason = UsageErrorClass;
const COOLDOWN_REASONS: ReadonlySet<string> = new Set(USAGE_ERROR_CLASSES);

/** One rest: until when, and why when that is known. */
interface Rest {
  explicit?: boolean;
  until: number;
  reason?: CooldownReason;
}

/** A model passed over for now (`LlmRegistry.cooldowns`). `reason` is absent for a rest written before reasons were kept. */
export interface ModelCooldown {
  target: string;
  until: number;
  reason?: CooldownReason;
}

/**
 * The models and API keys that are passed over for a while. Kept in
 * `kv_settings`, so a restart does not send the next request straight back to
 * a provider that just refused. Only fingerprints of keys are stored, and only
 * the class of a failure, never its text.
 */
class CooldownBook {
  private map: Map<string, Rest> | null = null;

  constructor(
    private readonly repos: Repos,
    private readonly now: () => number,
  ) {}

  private entries(): Map<string, Rest> {
    if (this.map) return this.map;
    const map = new Map<string, Rest>();
    try {
      const stored: unknown = JSON.parse(this.repos.settings.get(COOLDOWNS_KEY) ?? "{}");
      if (stored && typeof stored === "object" && !Array.isArray(stored)) {
        const now = this.now();
        for (const [key, value] of Object.entries(stored)) {
          const rest = readRest(value);
          if (!rest || rest.until <= now) continue;
          const cap = rest.explicit
            ? MAX_RETRY_HINT_MS
            : rest.reason === "refusal"
              ? POLICY_COOLDOWN_MS
              : MAX_AUTO_COOLDOWN_MS;
          map.set(key, rest.until - now > cap ? { ...rest, until: now + cap } : rest);
        }
      }
    } catch {
      // A damaged record only costs one more refused request.
    }
    this.map = map;
    return map;
  }

  private save(): void {
    try {
      const out: Record<string, number | Rest> = {};
      for (const [key, rest] of this.entries()) out[key] = rest.reason || rest.explicit ? rest : rest.until;
      this.repos.settings.set(COOLDOWNS_KEY, JSON.stringify(out));
    } catch {
      // The memory still holds for this process.
    }
  }

  private rest(key: string): Rest | undefined {
    const map = this.entries();
    const rest = map.get(key);
    if (rest && rest.until <= this.now()) {
      map.delete(key);
      this.save();
      return undefined;
    }
    return rest;
  }

  until(key: string): number {
    return this.rest(key)?.until ?? 0;
  }

  reason(key: string): CooldownReason | undefined {
    return this.rest(key)?.reason;
  }

  active(key: string): boolean {
    return this.until(key) > this.now();
  }

  explicit(key: string): boolean {
    return this.rest(key)?.explicit === true;
  }

  set(key: string, until: number, reason: CooldownReason, explicit = false): void {
    const map = this.entries();
    const now = this.now();
    for (const [known, rest] of map) if (rest.until <= now) map.delete(known);
    map.set(key, { until, reason, ...(explicit ? { explicit } : {}) });
    this.save();
  }

  delete(key: string): void {
    if (this.entries().delete(key)) this.save();
  }

  /** Removes every entry of one kind whose target starts with `prefix`; returns how many. */
  clear(kind: "m" | "k", prefix: string): number {
    const map = this.entries();
    let cleared = 0;
    for (const key of [...map.keys()]) {
      if (key.startsWith(`${kind}:${prefix}`)) {
        map.delete(key);
        cleared++;
      }
    }
    if (cleared) this.save();
    return cleared;
  }

  list(kind: "m" | "k"): ModelCooldown[] {
    const now = this.now();
    return [...this.entries()]
      .filter(([key, rest]) => key.startsWith(`${kind}:`) && rest.until > now)
      .map(([key, rest]) => ({ target: key.slice(2), until: rest.until, ...(rest.reason ? { reason: rest.reason } : {}) }));
  }
}

/** One stored rest: a bare end time (before DU-33) or `{ until, reason }`; a reason that is not a known class is dropped. */
function readRest(value: unknown): Rest | null {
  if (typeof value === "number") return Number.isFinite(value) ? { until: value } : null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { until, reason, explicit } = value as Record<string, unknown>;
  if (typeof until !== "number" || !Number.isFinite(until)) return null;
  return {
    until,
    ...(typeof reason === "string" && COOLDOWN_REASONS.has(reason) ? { reason: reason as CooldownReason } : {}),
    ...(explicit === true ? { explicit: true } : {}),
  };
}

/** Aborts after `ms` without a `touch`: the longest silence a stream may have. */
function idleTimeout(ms: number): { signal: AbortSignal; touch: () => void; stop: () => void } {
  const controller = new AbortController();
  const fire = () => controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  let timer = setTimeout(fire, ms);
  return {
    signal: controller.signal,
    touch: () => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(fire, ms);
    },
    stop: () => clearTimeout(timer),
  };
}

/**
 * The one fallback table of the model slots: the slots whose model answers,
 * in order, while a slot has no model of its own. Summaries, consolidation
 * and digests (`digest`) and playbooks (`planner`) use the `chat` model;
 * `fast` (memory extraction, episode records) prefers the cheaper `digest`
 * and `guard` models; `agent` (background tasks, goals, agent jobs) prefers
 * `planner`. `chat`, `guard`, `decision` and the multimodal slots have no stand-in: join
 * verification falls back to its built-in questions, and a missing
 * multimodal slot turns its feature off.
 */
export const SLOT_FALLBACKS: Readonly<Record<ModelSlotName, readonly ModelSlotName[]>> = {
  chat: [],
  guard: [],
  decision: [],
  digest: ["chat"],
  planner: ["chat"],
  fast: ["digest", "guard", "chat"],
  agent: ["planner", "chat"],
  stt: [],
  tts: [],
  image: [],
  music: [],
  video: [],
  embedding: [],
};

/** Whether a failed slot request should be retried on the fallback model. */
export function shouldFallBack(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false; // shutdown or the caller gave up
  if (!(err instanceof LlmError)) return false; // programming errors are not provider failures
  if (err.status === undefined) return true; // network error, timeout, malformed response
  if (err.kind === "policy") return true; // about this model and the account, not about the request
  return !NO_FALLBACK_STATUSES.has(err.status);
}

/**
 * Whether a failure says the model cannot serve for now. One request it could not take (too large, malformed,
 * a document it cannot read) says nothing about the next request.
 */
function restsModel(err: LlmError): boolean {
  if (err.kind === "unsuitable") return false;
  if (err.kind === "policy" || err.status === undefined) return true;
  return !NO_FALLBACK_STATUSES.has(err.status);
}

export function authHeaders(provider: Provider): Record<string, string> {
  switch (provider.protocol) {
    case "anthropic":
      return { "x-api-key": provider.apiKey, "anthropic-version": "2023-06-01" };
    case "gemini":
      return { "x-goog-api-key": provider.apiKey };
    default:
      return { authorization: `Bearer ${provider.apiKey}` };
  }
}

/**
 * Resolves logical model slots to provider + model at call time, so slot
 * changes made through `sys_slot_assign` take effect on the next request.
 */
export class LlmRegistry implements LlmClient {
  /** Primary models (`m:provider/model`) and API keys (`k:provider#fingerprint`) skipped for now. */
  private readonly cooling: CooldownBook;
  /** Models whose answers carry a prompt-cache count, even 0 (DU-35): the low-cache hint weighs only these. */
  private readonly cacheReporting: CacheReportingBook;
  /** Set at startup: told whenever a request fails over from its primary model. */
  onFallback: ((e: FallbackEvent) => void) | null = null;
  /** Set at startup: the operator's switch of each provider's own web search (DU-36); absent: `auto` everywhere. */
  nativeSearchPolicy: ((providerId: string) => NativeSearchPolicy) | null = null;
  private readonly filesUnsupportedUntil = new Map<string, number>();
  filesEndpointSupported?: (providerId: string) => boolean | undefined;
  onFilesUnsupported?: (providerId: string) => void;
  strictLocalOnly = false;

  private filesSupport(provider: Provider) {
    const key = endpointKey(provider, "files");
    const sameRoute = () => {
      const saved = this.repos.providers.get(provider.id);
      return saved && endpointKey(saved, "files") === key;
    };
    return {
      filesEndpointSupported: provider.endpointCaps?.files
        ?? (sameRoute() ? this.filesEndpointSupported?.(provider.id) : undefined)
        ?? effectiveEndpointCaps(provider).files ?? undefined,
      onFilesUnsupported: () => {
        if (this.onFilesUnsupported) {
          if (sameRoute()) this.onFilesUnsupported(provider.id);
          else noteEndpointUnsupported(this.repos, provider.id, "files", provider);
          return;
        }
        const cache = this.filesUnsupportedUntil;
        cache.delete(key);
        cache.set(key, this.now() + 30 * 60_000);
        if (cache.size > 200) cache.delete(cache.keys().next().value!);
      },
    };
  }

  private videoReadMode() {
    try {
      const settings = JSON.parse(this.repos.settings.get(RUNTIME_SETTINGS_KEY) ?? "{}");
      return runtimeSettingsSchema.shape.openaiVideoReadMode.parse(settings.openaiVideoReadMode);
    } catch {
      // A damaged preference must never enable uploads.
      return "off" as const;
    }
  }

  /** Set at startup: the daily budgets every slot request is held to. */
  budget: Pick<BudgetService, "assert" | "active" | "limits" | "spent"> | null = null;
  /** Models that refused a streaming request, keyed `provider/model`, with the time the memory lapses. */
  private streamRefusals: Map<string, number> | null = null;
  /** Models whose provider refused a JSON schema in this process, keyed `provider/model`. */

  constructor(
    private readonly repos: Repos,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.cooling = new CooldownBook(repos, now);
    this.cacheReporting = new CacheReportingBook(repos.settings, now);
    for (const p of repos.providers.list()) for (const key of [p.apiKey, ...p.apiKeys]) registerSecret(key);
  }

  /** What the gateway knows about one model of one provider: the operator's row, then the catalog, then the family name. */
  /** How a Chat Completions model is known to take a request for its provider's own search, if it is. */
  searchDialect(provider: Pick<Provider, "id" | "baseUrl">, modelId: string): ChatSearchDialect | undefined {
    return knownChatSearchDialect(this.repos.settings, provider, modelId);
  }

  capabilities(provider: Pick<Provider, "id" | "protocol">, modelId: string): ModelCapabilities {
    return modelCapabilities(provider, modelId, this.repos.providers.getModel(provider.id, modelId));
  }

  /**
   * The model a request on `slot` is answered with: the conversation's own
   * (`model`) when its provider exists, is switched on, and the model is not
   * explicitly disabled in `provider_models`, else the slot's. `own` says which it was.
   */
  targetFor(slot: ModelSlotName, model?: ModelRef | null): { target: ResolvedTarget; own: boolean } {
    if (model) {
      const provider = this.repos.providers.get(model.providerId);
      if (provider?.enabled) {
        const saved = this.repos.providers.getModel(provider.id, model.modelId);
        if (saved && !saved.enabled) {
          this.log.warn("model override is disabled in provider catalog; falling back to slot primary", {
            slot,
            provider: model.providerId,
            model: model.modelId,
          });
          return { target: this.resolveForRequest(slot), own: false };
        }
        // The slot's settings apply to the conversation's own model too; the defaults when the slot is empty.
        let settings: Pick<ResolvedTarget, "temperature" | "maxTokens" | "timeoutMs" | "reasoningEffort"> = SLOT_DEFAULTS[slot];
        try {
          settings = this.resolveForRequest(slot);
        } catch {
          // An empty slot does not keep a conversation from its own model.
        }
        const effective = this.effectiveProvider(provider, model.modelId);
        const limit = this.capabilities(effective, model.modelId).maxOutputTokens;
        const maxTokens = limit !== null && limit > 0 ? Math.min(settings.maxTokens, limit) : settings.maxTokens;
        return {
          own: true,
          target: {
            provider: effective, modelId: model.modelId,
            temperature: settings.temperature, maxTokens, timeoutMs: settings.timeoutMs, reasoningEffort: settings.reasoningEffort ?? null,
          },
        };
      }
    }
    return { target: this.resolveForRequest(slot), own: false };
  }

  /**
   * The model a request on `slot` is sent to first right now, by the same
   * order `generate` uses. Null when none can.
   */
  answering(slot: ModelSlotName, model?: ModelRef | null): ResolvedTarget | null {
    try {
      const { target, own } = this.targetFor(slot, model);
      return this.attemptOrder(target, this.resolveFallbacks(target, slot, own))[0] ?? target;
    } catch {
      return null;
    }
  }

  /** Whether an inbound photo can be shown to the model that will answer. */
  answersWithVision(slot: ModelSlotName, model?: ModelRef | null): boolean {
    const target = this.answering(slot, model);
    return target ? this.capabilities(target.provider, target.modelId).vision : false;
  }

  answersWithAudio(slot: ModelSlotName, model?: ModelRef | null, mime?: LlmAudioMime): boolean {
    const target = this.answering(slot, model);
    return !!target && this.capabilities(target.provider, target.modelId).audioIn
      && (!mime || target.provider.protocol !== "openai-responses" || !!responsesAudioFormat(mime, target.provider.baseUrl));
  }

  answersWithVideo(slot: ModelSlotName, model?: ModelRef | null): boolean {
    const target = this.answering(slot, model);
    return !!target && !this.strictLocalOnly && this.capabilities(target.provider, target.modelId).videoIn
      && (target.provider.protocol !== "openai-responses" || this.videoReadMode() !== "off");
  }

  /** Whether an inbound PDF can be handed to the answering model as a document. */
  answersWithDocuments(slot: ModelSlotName, model?: ModelRef | null): boolean {
    const target = this.answering(slot, model);
    return target ? this.capabilities(target.provider, target.modelId).documents : false;
  }

  /** Applies any saved per-model protocol / base URL override for `(provider, modelId)`. */
  effectiveProvider(provider: Provider, modelId: string): Provider {
    const model = this.repos.providers.getModel(provider.id, modelId);
    if (!model || (!model.protocol && !model.baseUrl)) return provider;
    return { ...provider, ...effectiveProvider(provider, model) };
  }

  resolveDecisionTarget() {
    const slot = this.repos.providers.getSlot("decision");
    if (!slot) return null;
    const provider = this.repos.providers.get(slot.providerId);
    if (!provider?.enabled || this.repos.providers.getModel(provider.id, slot.modelId)?.enabled === false) return null;
    const effective = this.effectiveProvider(provider, slot.modelId);
    const caps = this.capabilities(effective, slot.modelId);
    return { provider: effective, modelId: slot.modelId, timeoutMs: slot.timeoutMs, priceIn: caps.priceIn, priceCached: caps.priceCached };
  }

  resolve(slot: ModelSlotName): ResolvedTarget {
    const s = this.repos.providers.getSlot(slot);
    if (!s) throw new LlmError(`model slot "${slot}" is not configured`);
    const provider = this.repos.providers.get(s.providerId);
    if (!provider) throw new LlmError(`provider "${s.providerId}" for slot "${slot}" does not exist`);
    if (!provider.enabled) throw new LlmError(`provider "${provider.id}" for slot "${slot}" is disabled`);
    return slotToTarget(this.effectiveProvider(provider, s.modelId), s);
  }

  /**
   * The target a request on `slot` uses: the slot's own model, or, while the
   * slot is not configured, the first configured slot of `SLOT_FALLBACKS`
   * (with that slot's settings). `resolve` and `describeSlot` stay strict.
   */
  resolveForRequest(slot: ModelSlotName): ResolvedTarget {
    return this.resolve(this.servingSlot(slot) ?? slot);
  }

  /** The slot whose model answers a request on `slot` (itself, or its first assigned stand-in); null when none is assigned. */
  servingSlot(slot: ModelSlotName): ModelSlotName | null {
    const assigned = [slot, ...SLOT_FALLBACKS[slot]].filter((next) => this.repos.providers.getSlot(next) !== null);
    // A slot whose provider is switched off or gone is passed over like an empty one; when nothing
    // works, the first assigned slot is named so that the error says what to repair.
    return assigned.find((next) => this.resolvable(next)) ?? assigned[0] ?? null;
  }

  private resolvable(slot: ModelSlotName): boolean {
    try {
      this.resolve(slot);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether a request on `slot` can be served right now, by its own model or a stand-in. */
  usable(slot: ModelSlotName): boolean {
    try {
      this.resolveForRequest(slot);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The models tried after `primary`, in order: the slot's own backups
   * (operator-chosen), the slot's model itself when the request ran on a
   * conversation's own model, then the shared chain.
   */
  resolveFallbacks(primary: ResolvedTarget, slot?: ModelSlotName, own = false): ResolvedTarget[] {
    const seen = new Set([`${primary.provider.id}/${primary.modelId}`]);
    const targets: ResolvedTarget[] = [];
    const add = (providerId: string, modelId: string): void => {
      const key = `${providerId}/${modelId}`;
      const provider = this.repos.providers.get(providerId);
      if (!provider?.enabled || seen.has(key)) return;
      const saved = this.repos.providers.getModel(provider.id, modelId);
      if (saved && !saved.enabled) return;
      seen.add(key);
      const effective = this.effectiveProvider(provider, modelId);
      const limit = this.capabilities(effective, modelId).maxOutputTokens;
      const maxTokens = limit !== null && limit > 0 ? Math.min(primary.maxTokens, limit) : primary.maxTokens;
      targets.push({ ...primary, provider: effective, modelId, maxTokens });
    };
    const serving = slot ? this.servingSlot(slot) : null;
    const row = serving ? this.repos.providers.getSlot(serving) : null;
    if (row && own) add(row.providerId, row.modelId);
    const backups = slot === "decision" ? row?.fallbacks ?? [] : fallbackTargets(this.repos, row);
    for (const backup of backups) add(backup.providerId, backup.modelId);
    return targets;
  }

  resolveFallback(primary: ResolvedTarget): ResolvedTarget | null {
    return this.resolveFallbacks(primary)[0] ?? null;
  }

  /** Forgets the cooldowns of one provider's models and keys, or of all; returns how many models were cooling. */
  clearCooldown(providerId?: string): number {
    this.cooling.clear("k", providerId === undefined ? "" : `${providerId}#`);
    return this.cooling.clear("m", providerId === undefined ? "" : `${providerId}/`);
  }

  /** The provider's keys in the order they are tried: those not resting first. */
  private keysOf(provider: Provider): string[] {
    const keys = [...new Set([provider.apiKey, ...provider.apiKeys])];
    if (keys.length < 2) return keys;
    const resting = (key: string) => this.cooling.until(`k:${provider.id}#${keyFingerprint(key)}`);
    return keys.map((key, index) => ({ key, index, until: resting(key) })).sort((a, b) => a.until - b.until || a.index - b.index).map(({ key }) => key);
  }

  /** Shared by text and media. Only a refused credential can cause a replay. */
  async withKeys<T>(target: ResolvedTarget, send: (target: ResolvedTarget) => Promise<T>, stopped: () => boolean): Promise<T> {
    const keys = this.keysOf(target.provider);
    for (let i = 0; ; i++) {
      const apiKey = keys[i] ?? target.provider.apiKey;
      const keyed = apiKey === target.provider.apiKey ? target : { ...target, provider: { ...target.provider, apiKey } };
      try {
        return await send(keyed);
      } catch (err) {
        const status = err instanceof LlmError ? err.status : undefined;
        if (keys.length < 2 || status === undefined || !KEY_STATUSES.has(status)) throw err;
        this.cooling.set(`k:${target.provider.id}#${keyFingerprint(apiKey)}`, this.now() + (status === 401 ? KEY_AUTH_COOLDOWN_MS : KEY_RATE_COOLDOWN_MS), status === 401 ? "auth" : "rate-limit");
        if (i >= keys.length - 1 || stopped()) throw err;
        this.log.warn("llm key refused; trying the provider's next key", { provider: target.provider.id, status, key: i + 1, keys: keys.length });
      }
    }
  }

  /**
   * The order in which a request tries its models; the one place that decides it, for `generate`, for what
   * the answering model can read and for the bot's self-description. Models that cannot serve the request at
   * all are left out first. Of the rest, those that may answer now come first, in the configured order; a
   * model resting for a short while is a last resort; one whose provider named a later time is not asked
   * before it. When that leaves nothing, the primary is asked: a request is never refused unsent.
   */
  private attemptOrder(primary: ResolvedTarget, fallbacks: ResolvedTarget[], needs: { documents?: boolean; nativeSearch?: boolean; tools?: boolean } = {}): ResolvedTarget[] {
    const suits = (target: ResolvedTarget): boolean => {
      const caps = this.capabilities(target.provider, target.modelId);
      if (needs.documents && !caps.documents) return false;
      if (!needs.nativeSearch) return true;
      if (caps.nativeSearch === false || this.nativeSearchPolicy?.(target.provider.id) === "off") return false;
      // A Chat Completions backup searches only when it is known how: an unknown one would answer from memory.
      return target === primary || target.provider.protocol !== "openai" || (caps.nativeSearch === true && this.searchDialect(target.provider, target.modelId) !== undefined);
    };
    const all = [primary, ...fallbacks].filter(suits);
    const now = this.now();
    const left = new Map(all.map((target) => [target, Math.max(0, this.cooling.until(`m:${target.provider.id}/${target.modelId}`) - now)]));
    const ready = all.filter((target) => left.get(target) === 0);
    const resting = all.filter((target) => {
      const ms = left.get(target) as number;
      return ms > 0 && ms <= QUOTA_COOLDOWN_MS && !this.cooling.explicit(`m:${target.provider.id}/${target.modelId}`);
    });
    let order = [...ready, ...resting];
    if (needs.tools) {
      // DU-113: a request with tools goes to a backup that takes them before one that does not (which would answer
      // without them). The slot's own model keeps its place: the operator chose it. A tool-capable model that is
      // resting after a quota error is still tried before a ready one without tools: one more refused call costs less
      // than a run that answers without the tools it needed (the scheduled run of 2026-12-17).
      const takesTools = (target: ResolvedTarget) => target === primary || this.capabilities(target.provider, target.modelId).tools;
      order = [...order.filter(takesTools), ...order.filter((target) => !takesTools(target))];
    }
    return order.length ? order : [all[0] ?? primary];
  }

  isCooling(target: ResolvedTarget): boolean {
    return this.cooling.active(`m:${target.provider.id}/${target.modelId}`);
  }

  /** Epoch ms when a cooling model may be tried again, or null when it is not cooling. */
  cooldownUntil(target: Pick<ResolvedTarget, "provider" | "modelId">): number | null {
    const until = this.cooling.until(`m:${target.provider.id}/${target.modelId}`);
    return until > this.now() ? until : null;
  }

  /**
   * Rests a model after a failed call outside `generate`: a minute, or the wait its provider named. `reason` is the
   * class of the failure (`usageErrorClass`); a named wait says how long, never why (a 503 names one too), so a
   * caller that does not know the class gets `other`.
   */
  restModel(target: ResolvedTarget, retryAfterMs?: number, reason: CooldownReason = "other"): void {
    this.cooling.set(
      `m:${target.provider.id}/${target.modelId}`,
      this.now() + cooldownFor(new LlmError("rest", undefined, undefined, { retryAfterMs })),
      reason,
      retryAfterMs !== undefined,
    );
  }

  /** Why a model rests right now (DU-33); undefined when it does not, or rests from before reasons were kept. */
  cooldownReason(target: Pick<ResolvedTarget, "provider" | "modelId">): CooldownReason | undefined {
    return this.cooling.reason(`m:${target.provider.id}/${target.modelId}`);
  }

  /**
   * How many of each provider's keys are resting, for the owner's status view. Never a key. `reasons` counts the
   * resting keys by the class of their failure (`auth`, `rate-limit`).
   */
  keyCooldowns(): Array<{ providerId: string; resting: number; keys: number; until: number; reasons: Partial<Record<CooldownReason, number>> }> {
    const out: Array<{ providerId: string; resting: number; keys: number; until: number; reasons: Partial<Record<CooldownReason, number>> }> = [];
    for (const provider of this.repos.providers.list()) {
      const keys = [...new Set([provider.apiKey, ...provider.apiKeys])];
      const rests = keys.map((key) => `k:${provider.id}#${keyFingerprint(key)}`)
        .map((key) => ({ until: this.cooling.until(key), reason: this.cooling.reason(key) }))
        .filter((rest) => rest.until > this.now());
      if (!rests.length) continue;
      const reasons: Partial<Record<CooldownReason, number>> = {};
      for (const rest of rests) if (rest.reason) reasons[rest.reason] = (reasons[rest.reason] ?? 0) + 1;
      out.push({ providerId: provider.id, resting: rests.length, keys: keys.length, until: Math.max(...rests.map((rest) => rest.until)), reasons });
    }
    return out;
  }

  /**
   * The model a slot answers with right now, for the bot's self-description:
   * model id only (never provider URLs or keys), noting a fallback that is
   * standing in while the primary cools down. Null when the slot is unusable.
   */
  describeSlot(slot: ModelSlotName, modelOverride?: ModelRef | null): string | null {
    try {
      let primary: ResolvedTarget;
      let own = false;
      if (modelOverride) {
        const resolved = this.targetFor(slot, modelOverride);
        own = resolved.own;
        primary = own ? resolved.target : this.resolve(slot);
      } else {
        primary = this.resolve(slot);
      }
      const first = this.attemptOrder(primary, this.resolveFallbacks(primary, slot, own))[0];
      const fallback = first && first !== primary ? first : null;
      return fallback ? `${primary.modelId} (the fallback model ${fallback.modelId} is standing in for now)` : primary.modelId;
    } catch {
      return null;
    }
  }

  /**
   * Models currently cooling down after a failure (for the owner's status view), with the class of the failure
   * that sent each to rest (DU-33): never a provider's text.
   */
  cooldowns(): ModelCooldown[] {
    return this.cooling.list("m");
  }

  private refusals(): Map<string, number> {
    if (this.streamRefusals) return this.streamRefusals;
    const map = new Map<string, number>();
    try {
      const stored: unknown = JSON.parse(this.repos.settings.get(STREAM_REFUSALS_KEY) ?? "{}");
      if (stored && typeof stored === "object" && !Array.isArray(stored)) {
        for (const [key, until] of Object.entries(stored)) if (typeof until === "number") map.set(key, until);
      }
    } catch {
      // A damaged record only costs one refused request per model.
    }
    this.streamRefusals = map;
    return map;
  }

  /** Whether `provider/model` refused to stream recently, so requests go straight to the blocking path. */
  streamRefused(target: string): boolean {
    const until = this.refusals().get(target);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.forgetStreamRefusal(target);
    return false;
  }

  private saveRefusals(): void {
    try {
      this.repos.settings.set(STREAM_REFUSALS_KEY, JSON.stringify(Object.fromEntries(this.refusals())));
    } catch {
      // The memory still holds for this process.
    }
  }

  private rememberStreamRefusal(target: string): void {
    const now = this.now();
    const map = this.refusals();
    for (const [key, until] of map) if (until <= now) map.delete(key);
    map.set(target, now + STREAM_REFUSAL_TTL_MS);
    this.saveRefusals();
  }

  /** Lets streaming be tried again for one model, or for all of a provider's models. */
  forgetStreamRefusal(target: string): void {
    const map = this.refusals();
    let changed = false;
    for (const key of [...map.keys()]) {
      if (key === target || key.startsWith(`${target}/`)) changed = map.delete(key) || changed;
    }
    if (changed) this.saveRefusals();
  }

  /**
   * Calls the slot's model, then tries the ordered backup chain on provider-side failures. After a failure the primary cools down (10 min for
   * quota / billing / auth errors, 1 min otherwise) and requests go to the
   * fallback first, with the primary as the last resort.
   *
   * With `onDelta` the answer is streamed. A failure before any text was sent
   * fails over as silently as without streaming; after text was sent the
   * caller gets a `reset` delta first, so a preview never mixes two answers.
   */
  async generate(request: LlmGenerateParams): Promise<LlmGenerateResult> {
    let dirty = false;
    const sink = request.onDelta;
    const params: LlmGenerateParams = sink
      ? {
          ...request,
          onDelta: (delta) => {
            dirty = delta.type !== "reset";
            sink(delta);
          },
        }
      : request;
    // A budget that is used up stops the request before any model is asked; it is never a reason to try another model.
    if (params.purpose !== "playground") {
      this.budget?.assert({ scopeKey: params.scopeKey, callerKey: params.callerKey, exempt: params.budgetExempt });
    }
    const { target: primary, own } = this.targetFor(params.slot, params.model);
    const fallbacks = this.resolveFallbacks(primary, params.slot, own);
    const keyOf = (target: ResolvedTarget) => `m:${target.provider.id}/${target.modelId}`;
    const probe = params.nativeSearch?.probe === true;
    const order = probe ? [primary] : this.attemptOrder(primary, fallbacks, {
      documents: params.requireDocuments, nativeSearch: !!params.nativeSearch, tools: (params.tools?.length ?? 0) > 0,
    });
    for (let i = 0; ; i++) {
      const target = order[i] as ResolvedTarget;
      // Other conversations share the record: only the rest this attempt saw may be lifted by its success.
      const seen = this.cooling.until(keyOf(target));
      try {
        const result = await this.generateWith(target, params, target !== primary);
        if (seen !== 0 && this.cooling.until(keyOf(target)) === seen) this.cooling.delete(keyOf(target));
        return result;
      } catch (err) {
        if (params.abortSignal?.aborted || !(err instanceof LlmError)) throw err;
        const next = order[i + 1];
        // A provider edited while the request ran is asked afresh next time.
        const unchanged = this.repos.providers.get(target.provider.id)?.updatedAt === target.provider.updatedAt;
        // A refused way of asking for search says nothing about the model's health.
        if (unchanged && !probe && restsModel(err)) this.cooling.set(keyOf(target), this.now() + cooldownFor(err), usageErrorClass(err), err.retryAfterMs !== undefined);
        if (!next || (target === primary && !shouldFallBack(err))) throw err;
        if (dirty) params.onDelta?.({ type: "reset" });
        if (target === primary && unchanged) {
          const status = err.status;
          const event: FallbackEvent = {
            slot: params.slot,
            from: { providerId: primary.provider.id, modelId: primary.modelId },
            to: { providerId: next.provider.id, modelId: next.modelId },
            reason: status !== undefined ? `HTTP ${status}` : "provider request failed",
            status,
          };
          this.log.warn("llm request failing over to the fallback model", { ...event });
          this.onFallback?.(event);
        }
      }
    }
  }

  async generateWith(
    target: ResolvedTarget,
    params: Omit<LlmGenerateParams, "slot"> & { slot?: ModelSlotName; quiet?: boolean },
    isFallback = false,
  ): Promise<LlmGenerateResult> {
    const checkBudget = (pending?: { tokens: number; costMicroUsd: number }) => {
      if (params.purpose !== "playground") {
        this.budget?.assert({ scopeKey: params.scopeKey, callerKey: params.callerKey, exempt: params.budgetExempt, pending });
      }
    };
    checkBudget();
    const adapter = ADAPTERS[target.provider.protocol];
    if (!adapter) throw new LlmError(`unsupported protocol "${target.provider.protocol}"`);
    const started = performance.now();
    let completed: Omit<LlmGenerateResult, "latencyMs"> | undefined;
    let timedOut = false;
    const providerTarget = `${target.provider.id}/${target.modelId}`;
    const sink = params.jsonMode || params.jsonSchema || params.nativeSearch ? undefined : params.onDelta;
    let emitted = false;
    const emit = (delta: LlmDelta): void => {
      emitted = true;
      try {
        sink?.(delta);
      } catch (err) {
        // A preview that cannot be shown must not cost the answer.
        this.log.debug("llm delta consumer failed", { err });
      }
    };
    /** One request: streamed with the slot timeout as the longest silence, or in one piece with it as the deadline. */
    const once = async (request: Omit<MeteredRequest, "signal" | "onActivity">, streamed: boolean): Promise<Omit<LlmGenerateResult, "latencyMs">> => {
      const idle = streamed ? idleTimeout(target.timeoutMs) : null;
      const timeout = idle?.signal ?? AbortSignal.timeout(target.timeoutMs);
      const signal = params.abortSignal ? AbortSignal.any([timeout, params.abortSignal]) : timeout;
      try {
        // Recheck on each attempt, including key rotation and a retry without streaming.
        if (request.onFilesUnsupported && target.provider.endpointCaps?.files !== true
          && (effectiveEndpointCaps(target.provider).files === false
            || (this.filesUnsupportedUntil.get(endpointKey(target.provider, "files")) ?? 0) > this.now())) {
          request = { ...request, filesEndpointSupported: false };
        }
        return idle ? await adapter.stream({ ...request, signal, onActivity: idle.touch }, emit) : await adapter.generate({ ...request, signal });
      } catch (err) {
        if (timeout.aborted) timedOut = true;
        throw err;
      } finally {
        idle?.stop();
      }
    };
    const attempt = (request: Omit<MeteredRequest, "signal" | "onActivity">, streamed: boolean) =>
      this.withKeys(request.target, (keyed) => {
        // Settle reported usage from an interrupted stream or paused search before spending again.
        if (partial) {
          recordUsage(partial, false, "other");
          partial = undefined;
          checkBudget();
        }
        timedOut = false;
        return once(keyed === request.target ? request : { ...request, target: keyed }, streamed);
      }, () => emitted || !!params.abortSignal?.aborted);
    const savedModel = this.repos.providers.getModel(target.provider.id, target.modelId);
    const caps = modelCapabilities(target.provider, target.modelId, savedModel);
    const toolsAllowed = caps.tools || (params.purpose === "probe" && params.tools?.[0] === PROBE_TOOL);
    const hasAv = params.messages.some(m => m.role === "user" && Array.isArray(m.content)
      && m.content.some(p => p.type === "audio" || p.type === "video"));
    const hasToolImages = params.messages.some((message) => message.role === "user" && message.toolImages);
    if (params.requireDocuments && !caps.documents) throw new LlmError("This model cannot read documents.", undefined, undefined, { kind: "unsuitable" });
    if (params.nativeSearch && caps.nativeSearch === false) throw new LlmError("Native search is disabled for this model.", undefined, undefined, { kind: "unsuitable" });
    if (params.nativeSearch && this.nativeSearchPolicy?.(target.provider.id) === "off") {
      throw new LlmError("Native search is switched off for this provider.", undefined, undefined, { kind: "unsuitable" });
    }
    let failure: UsageErrorClass = "other";
    let partial: LlmUsage | undefined;
    const supportsVision = caps.vision;
    // A model edit starts a fresh observation period, even when it reasserts support.
    const modelKey = `${SCHEMA_REFUSAL_PREFIX}${providerTarget}:${savedModel?.updatedAt ?? 0}`;
    const schemaKey = params.jsonSchema && `${modelKey}:${keyFingerprint(JSON.stringify(params.jsonSchema))}`;
    const wantsSchema = schemaKey && caps.jsonSchema && !this.streamRefused(modelKey) && !this.streamRefused(schemaKey);
    const recordUsage = (billed: LlmUsage | undefined, ok: boolean, errorClass: UsageErrorClass | "" = "") => {
      try {
        this.repos.usage.record({
          createdAt: this.now(),
          slot: params.slot ?? "probe",
          purpose: params.purpose ?? (params.slot ? "other" : "probe"),
          scopeKey: params.scopeKey,
          callerKey: params.callerKey,
          costMicroUsd: usageCostMicroUsd(caps, billed, target.provider.protocol),
          providerId: target.provider.id,
          modelId: target.modelId,
          latencyMs: Math.round(performance.now() - started),
          ok,
          errorClass: ok ? "" : errorClass,
          isFallback,
          ...billed,
          // Everything that was sent, on every protocol: Anthropic reports what it read from and wrote to the cache apart.
          ...(billed ? { inputTokens: billed.promptTokens ?? billed.inputTokens } : {}),
        });
        // A provider that says how much came from its cache, 0 included, is one whose cache share means something.
        if (ok && typeof billed?.cachedTokens === "number") this.cacheReporting.note(target.provider.id, target.modelId);
      } catch {
        // Telemetry must never change the inference result.
      }
    };
    try {
      let imagesDropped = false;
      const effectiveTarget = params.temperature !== undefined ? { ...target, temperature: params.temperature } : target;
      const request: Omit<MeteredRequest, "signal" | "onActivity"> = {
        target: effectiveTarget,
        caps,
        ...(hasAv && caps.videoIn && target.provider.protocol === "openai-responses" ? {
          openaiVideoReadMode: this.videoReadMode(),
          strictLocalOnly: this.strictLocalOnly,
          ...this.filesSupport(target.provider),
          warn: (message: string) => this.log.warn(message, { provider: target.provider.id }),
        } : {}),
        sessionKey: params.sessionKey,
        messages: params.messages.map((message) => {
          if (message.role === "user" && message.toolImages && !supportsVision) {
            imagesDropped = true;
            return { role: "user", content: "[The current model has no vision, so the images the tool downloaded cannot be viewed.]" };
          }
          if (message.role === "user" && typeof message.content !== "string") {
            // A backup model may lack what the primary had: it is told what it cannot see, and gets the text it can read.
            const blind = !supportsVision && message.content.some((part) => part.type === "image");
            const unread = !caps.documents && message.content.some((part) => part.type === "document");
            if (!blind && !unread && !hasAv) return message;
            if (blind) imagesDropped = true;
            const parts: LlmContentPart[] = [];
            for (const part of message.content) {
              if (part.type === "image" && blind) parts.push({ type: "text", text: NO_VISION_NOTE });
              else if (part.type === "document" && unread) parts.push({ type: "text", text: part.fallbackText || NO_DOCUMENT_NOTE });
              else if (part.type === "audio" && !caps.audioIn) parts.push(mediaNote(part));
              else if (part.type === "video" && (!caps.videoIn || this.strictLocalOnly || (isFallback && (part.fileId || part.fileUri)))) {
                parts.push(mediaNote(part));
              } else parts.push(part);
            }
            return { ...message, content: parts };
          }
          if (message.role !== "assistant" || !message.providerTarget || message.providerTarget === providerTarget) return message;
          // Signed or encrypted reasoning is tied to the model that produced it.
          return {
            ...message, providerBlocks: undefined, providerData: undefined,
            toolCalls: message.toolCalls?.map((call) => ({ ...call, providerData: undefined })),
          };
        }),
        tools: toolsAllowed ? params.tools : undefined,
        toolChoice: toolsAllowed ? params.toolChoice : undefined,
        onUsage: (usage) => { partial = usage; },
        beforeContinuation: (usage) => {
          partial = usage;
          const cost = usageCostMicroUsd(caps, usage, target.provider.protocol);
          checkBudget({ tokens: (usage.promptTokens ?? usage.inputTokens) + usage.outputTokens, costMicroUsd: cost ?? 0 });
        },
        jsonMode: params.jsonMode || params.jsonSchema !== undefined,
        jsonSchema: wantsSchema ? params.jsonSchema : undefined,
        reasoningEffort: caps.reasoning ? (params.reasoningEffort ?? target.reasoningEffort ?? undefined) : undefined,
        cacheKey: CACHE_KEY_HOSTS.test(target.provider.baseUrl) && params.sessionKey ? sessionHeaderValue(keyFingerprint(params.sessionKey)) : undefined,
        // On Chat Completions the search is asked for in the way found for this model.
        nativeSearch: params.nativeSearch && target.provider.protocol === "openai"
          ? { ...params.nativeSearch, dialect: (params.nativeSearch.probe ? params.nativeSearch.dialect : undefined) ?? this.searchDialect(target.provider, target.modelId) ?? guessChatSearchDialects(target.provider.baseUrl, target.modelId)[0] }
          : params.nativeSearch,
      };
      let streamed = caps.streaming && sink !== undefined && !this.streamRefused(providerTarget);
      let result: Omit<LlmGenerateResult, "latencyMs">;
      try {
        try {
          result = await attempt(request, streamed);
        } catch (err) {
          // A provider that does not enforce this schema says so before it answers: plain JSON mode, and the caller validates.
          const refused = request.jsonSchema !== undefined && !emitted && !params.abortSignal?.aborted && err instanceof LlmError
            && err.status !== undefined && SCHEMA_REFUSAL_STATUSES.has(err.status) && !isContextOverflowError(err);
          if (!refused || !schemaKey) throw err;
          timedOut = false;
          result = await attempt({ ...request, jsonSchema: undefined }, streamed);
          const unsupported = /\bjson[_ -]?schema["'\x60 ]*(?:(?:is )?(?:not supported|unsupported)|is unavailable)|(?:does not support|unsupported) ["'\x60 ]*json[_ -]?schema\b/i.test(err.message);
          this.rememberStreamRefusal(unsupported ? modelKey : schemaKey);
          this.log.info("model refused JSON schema; retried with plain JSON", { provider: target.provider.id, model: target.modelId, status: err.status, unsupported });
        }
      } catch (err) {
        // A provider or gateway that does not stream this model says so before it sends anything.
        const refusal = streamed && !emitted && !params.abortSignal?.aborted && err instanceof LlmError
          && err.status !== undefined && STREAM_REFUSAL_STATUSES.has(err.status) && !isContextOverflowError(err);
        if (!refusal) throw err;
        streamed = false;
        timedOut = false;
        result = await attempt(request, false);
        this.rememberStreamRefusal(providerTarget);
        this.log.info("model does not stream; its answers come in one piece from now on", { provider: target.provider.id, model: target.modelId, status: err.status });
      }
      if (hasToolImages || hasAv) {
        for (const message of params.messages) {
          if (message.role !== "user" || typeof message.content === "string") continue;
          for (const part of message.content) {
            if ((part.type === "audio" || part.type === "video" || (message.toolImages && part.type === "image")) && part.base64) {
              result.text = result.text.replaceAll(part.base64, `[${part.type} data]`);
            }
          }
        }
      }
      if (!toolsAllowed && result.toolCalls.length) result = { ...result, toolCalls: [] };
      completed = result;
      const latencyMs = Math.round(performance.now() - started);
      this.log.debug("llm call", {
        slot: params.slot,
        provider: target.provider.id,
        model: target.modelId,
        latencyMs,
        toolCalls: result.toolCalls.length,
        usage: result.usage,
        finish: result.finishReason,
        streamed,
      });
      const dropped = !toolsAllowed && (params.tools?.length ?? 0) > 0;
      if (dropped) this.log.warn("model takes no tools; the request went without them", { slot: params.slot, provider: target.provider.id, model: target.modelId });
      return { ...result, latencyMs, providerTarget, ...(imagesDropped ? { imagesDropped: true } : {}), ...(isFallback ? { fallback: true } : {}), ...(dropped ? { toolsDropped: true } : {}) };
    } catch (err) {
      if ((hasToolImages && supportsVision) || hasAv) {
        // A provider error can echo a rejected payload.
        const kind = hasAv ? "media" : "image";
        const status = err instanceof LlmError ? err.status : undefined;
        const message = isContextOverflowError(err) ? "context_length_exceeded"
          : status === undefined ? `provider ${kind} request failed` : `upstream HTTP ${status}: ${kind} request failed`;
        // What the failure says about the model outlives the replaced text.
        err = err instanceof LlmError ? new LlmError(message, status, undefined, { retryAfterMs: err.retryAfterMs, kind: err.kind }) : new Error(message);
      }
      // Probes report their own failures; a failed candidate is not an incident.
      this.log[params.quiet ? "debug" : "warn"]("llm call failed", {
        slot: params.slot,
        provider: target.provider.id,
        model: target.modelId,
        latencyMs: Math.round(performance.now() - started),
        err,
      });
      failure = usageErrorClass(err, { timedOut, aborted: params.abortSignal?.aborted === true });
      if (timedOut && !(err instanceof LlmError)) throw new LlmError("provider request timed out");
      throw err;
    } finally {
      recordUsage(completed?.usage ?? partial, completed !== undefined, failure);
    }
  }

  async listModels(provider: Provider, signal?: AbortSignal): Promise<string[]> {
    return (await this.listModelInfo(provider, signal)).map((m) => m.id);
  }

  /** The model list with pricing / capability metadata where the provider publishes it. */
  async listModelInfo(provider: Provider, signal?: AbortSignal): Promise<ModelInfo[]> {
    const url = new URL(ADAPTERS[provider.protocol].modelsUrl(provider));
    const headers = baseHeaders(provider, null, authHeaders(provider));
    const deadline = signal ?? AbortSignal.timeout(15_000);
    const models: ModelInfo[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
      const raw = await requestJson("GET", url.href, headers, undefined, deadline, provider.id);
      models.push(...parseModelList(raw, seen, MAX_DISCOVERED_MODELS));
      if (models.length >= MAX_DISCOVERED_MODELS || !raw || typeof raw !== "object") break;
      const gemini = provider.protocol === "gemini";
      const cursor = gemini && "nextPageToken" in raw ? raw.nextPageToken
        : provider.protocol === "anthropic" && "has_more" in raw && raw.has_more === true && "last_id" in raw ? raw.last_id : null;
      if (typeof cursor !== "string" || !cursor || cursors.has(cursor)) break;
      cursors.add(cursor);
      url.searchParams.set(gemini ? "pageToken" : "after_id", cursor);
    }
    return models;
  }

  /** Two-step connectivity probe (§5.4): plain inference, then a full tool-call round trip. */
  async probe(
    providerId: string,
    modelId: string,
    opts: { listModels?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ProbeReport> {
    const provider = this.repos.providers.get(providerId);
    if (!provider) throw new LlmError(`provider "${providerId}" does not exist`);
    const target: ResolvedTarget = {
      provider: this.effectiveProvider(provider, modelId),
      modelId,
      temperature: 0,
      maxTokens: 512,
      timeoutMs: opts.timeoutMs ?? 45_000,
    };
    const sessionKey = `probe${Bun.randomUUIDv7().replace(/-/g, "")}`;
    const steps: ProbeStep[] = [];

    // Step 1: basic inference.
    const t1 = performance.now();
    try {
      const r = await this.generateWith(target, {
        quiet: true,
        abortSignal: opts.signal,
        purpose: "probe",
        sessionKey,
        messages: [
          { role: "system", content: "You are a connectivity probe. Follow the instruction exactly." },
          { role: "user", content: "Reply with the single word PONG and nothing else." },
        ],
      });
      const matched = /pong/i.test(r.text);
      steps.push({
        name: "basic_inference",
        ok: true,
        latencyMs: Math.round(performance.now() - t1),
        detail: matched ? "reply matched PONG" : `endpoint ok, unexpected reply: ${redact(r.text).slice(0, 80)}`,
      });
    } catch (err) {
      if (err instanceof BudgetExhaustedError) throw err;
      steps.push({
        name: "basic_inference",
        ok: false,
        latencyMs: Math.round(performance.now() - t1),
        detail: (err as Error).message,
      });
    }

    // Step 2: tool calling round trip (only meaningful if step 1 reached the model).
    if (steps[0]?.ok) {
      const t2 = performance.now();
      const nonce = Math.random().toString(36).slice(2, 10);
      try {
        const messages: LlmMessage[] = [
          { role: "system", content: "You are a connectivity probe. Use the provided tool when asked." },
          { role: "user", content: `Call the ping_probe tool with nonce "${nonce}", then reply with the word DONE.` },
        ];
        const first = await this.generateWith(target, { quiet: true, abortSignal: opts.signal, purpose: "probe", sessionKey, messages, tools: [PROBE_TOOL] });
        const call = first.toolCalls.find((c) => c.name === "ping_probe");
        if (!call) throw new LlmError(`model did not call ping_probe (reply: ${redact(first.text).slice(0, 80)})`);
        let echoed = "";
        try {
          echoed = String((JSON.parse(call.argumentsJson) as { nonce?: unknown }).nonce ?? "");
        } catch {
          echoed = "";
        }
        messages.push({
          role: "assistant", content: first.text, toolCalls: [call], reasoning: first.reasoning,
          providerTarget: first.providerTarget, providerBlocks: first.providerBlocks, providerData: first.providerData,
        });
        messages.push({
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: JSON.stringify({ status: "pong", nonce }),
        });
        const second = await this.generateWith(target, { quiet: true, abortSignal: opts.signal, purpose: "probe", sessionKey, messages, tools: [PROBE_TOOL] });
        steps.push({
          name: "tool_calling",
          ok: true,
          latencyMs: Math.round(performance.now() - t2),
          detail: `tool call ok (nonce ${echoed === nonce ? "matched" : "mismatched"}), follow-up reply: ${redact(second.text).slice(0, 60) || "(empty)"}`,
        });
      } catch (err) {
        if (err instanceof BudgetExhaustedError) throw err;
        steps.push({
          name: "tool_calling",
          ok: false,
          latencyMs: Math.round(performance.now() - t2),
          detail: (err as Error).message,
        });
      }
    }

    // What the probe saw is kept on the operator's row for the model, when there is one.
    const toolStep = steps[1];
    if (toolStep?.ok) this.repos.providers.setModelFlag(providerId, modelId, "supportsTools", true);
    else if (toolStep && /^model did not call/.test(toolStep.detail)) this.repos.providers.setModelFlag(providerId, modelId, "supportsTools", false);
    const report: ProbeReport = { providerId, modelId, ok: steps.length === 2 && steps.every((s) => s.ok), steps };
    if (opts.listModels) {
      try {
        report.models = await this.listModels(provider, opts.signal);
      } catch (err) {
        report.modelsError = (err as Error).message;
      }
    }
    return report;
  }
}
