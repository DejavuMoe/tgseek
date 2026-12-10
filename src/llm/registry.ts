import type { Repos } from "../db/repo";
import type { ModelSlotName, Protocol, Provider } from "../db/repo/providers";
import { registerSecret, type Logger } from "../logger";
import { anthropicAdapter } from "./adapters/anthropic";
import { geminiAdapter } from "./adapters/gemini";
import { baseHeaders, requestJson } from "./adapters/http";
import { openAiResponsesAdapter } from "./adapters/openai-responses";
import { openAiAdapter } from "./adapters/openai";
import { backupAllowed, type FallbackEvent, loadFallbackState, type ModelInfo, parseModelList } from "./fallback";
import { modelSupportsVision, OPENCODE_GO_BASE_URLS, PROVIDER_PRESETS } from "./presets";
import { isContextOverflowError } from "./tokens";
import {
  LlmError,
  slotToTarget,
  type AdapterRequest,
  type JsonSchemaTool,
  type LlmClient,
  type LlmDelta,
  type LlmGenerateParams,
  type LlmGenerateResult,
  type LlmMessage,
  type ProtocolAdapter,
  type ResolvedTarget,
} from "./types";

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
/** How a provider answers a streaming request it does not serve: the request is then made once more in one piece. */
const STREAM_REFUSAL_STATUSES = new Set([400, 404, 405, 415, 422, 501]);
/** `kv_settings` key: `{ "<provider>/<model>": <until epoch ms> }` of models that refused to stream. */
export const STREAM_REFUSALS_KEY = "llm_stream_refusals";
/** A refusal is remembered this long, then streaming is tried again (the provider may have caught up). */
export const STREAM_REFUSAL_TTL_MS = 7 * 24 * 3_600_000;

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
 * `planner`. `chat`, `guard` and the multimodal slots have no stand-in: join
 * verification falls back to its built-in questions, and a missing
 * multimodal slot turns its feature off.
 */
export const SLOT_FALLBACKS: Readonly<Record<ModelSlotName, readonly ModelSlotName[]>> = {
  chat: [],
  guard: [],
  digest: ["chat"],
  planner: ["chat"],
  fast: ["digest", "guard", "chat"],
  agent: ["planner", "chat"],
  stt: [],
  tts: [],
  image: [],
  embedding: [],
};

/** Whether a failed slot request should be retried on the fallback model. */
export function shouldFallBack(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false; // shutdown or the caller gave up
  if (!(err instanceof LlmError)) return false; // programming errors are not provider failures
  if (err.status === undefined) return true; // network error, timeout, malformed response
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
  /** Primary targets currently skipped in favour of the fallback, keyed `provider/model`. */
  private readonly cooldownUntil = new Map<string, number>();
  /** Set at startup: told whenever a request fails over from its primary model. */
  onFallback: ((e: FallbackEvent) => void) | null = null;
  /** Models that refused a streaming request, keyed `provider/model`, with the time the memory lapses. */
  private streamRefusals: Map<string, number> | null = null;

  constructor(
    private readonly repos: Repos,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    for (const p of repos.providers.list()) registerSecret(p.apiKey);
  }

  /** Applies any saved per-model protocol / base URL override for `(provider, modelId)`. */
  effectiveProvider(provider: Provider, modelId: string): Provider {
    const model = this.repos.providers.getModel(provider.id, modelId);
    if (!model || (!model.protocol && !model.baseUrl)) return provider;
    const protocol = model.protocol ?? provider.protocol;
    const baseUrl =
      model.baseUrl ??
      (model.protocol && provider.id === "opencode-go" ? OPENCODE_GO_BASE_URLS[model.protocol] : provider.baseUrl);
    return { ...provider, protocol, baseUrl };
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

  resolveFallbacks(primary: ResolvedTarget): ResolvedTarget[] {
    const state = loadFallbackState(this.repos);
    if (state.mode === "off") return [];
    const seen = new Set([`${primary.provider.id}/${primary.modelId}`]);
    const targets: ResolvedTarget[] = [];
    for (const backup of state.backups) {
      const { providerId, modelId } = backup;
      const key = `${providerId}/${modelId}`;
      const provider = this.repos.providers.get(providerId);
      // A training model picked before the policy changed is skipped until the next discovery replaces it.
      if (!provider?.enabled || seen.has(key) || !backupAllowed(state, backup)) continue;
      seen.add(key);
      targets.push({ ...primary, provider: this.effectiveProvider(provider, modelId), modelId });
    }
    return targets;
  }

  resolveFallback(primary: ResolvedTarget): ResolvedTarget | null {
    return this.resolveFallbacks(primary)[0] ?? null;
  }

  clearCooldown(providerId?: string): number {
    let cleared = 0;
    for (const key of this.cooldownUntil.keys()) {
      if (providerId === undefined || key.startsWith(`${providerId}/`)) {
        this.cooldownUntil.delete(key);
        cleared++;
      }
    }
    return cleared;
  }

  /**
   * The model a slot answers with right now, for the bot's self-description:
   * model id only (never provider URLs or keys), noting a fallback that is
   * standing in while the primary cools down. Null when the slot is unusable.
   */
  describeSlot(slot: ModelSlotName): string | null {
    try {
      const primary = this.resolve(slot);
      const cooling = (this.cooldownUntil.get(`${primary.provider.id}/${primary.modelId}`) ?? 0) > this.now();
      const fallback = cooling ? this.resolveFallback(primary) : null;
      return fallback ? `${primary.modelId} (the fallback model ${fallback.modelId} is standing in for now)` : primary.modelId;
    } catch {
      return null;
    }
  }

  /** Primaries currently cooling down after a failure (for the owner's status view). */
  cooldowns(): Array<{ target: string; until: number }> {
    const now = this.now();
    for (const [key, until] of this.cooldownUntil) {
      if (until <= now) this.cooldownUntil.delete(key);
    }
    return [...this.cooldownUntil].map(([target, until]) => ({ target, until }));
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
    const primary = this.resolveForRequest(params.slot);
    const fallbacks = this.resolveFallbacks(primary);
    const fallback = fallbacks[0];
    if (!fallback) return this.generateWith(primary, params);
    const primaryKey = `${primary.provider.id}/${primary.modelId}`;
    const cooling = (this.cooldownUntil.get(primaryKey) ?? 0) > this.now();
    const order = cooling ? [...fallbacks, primary] : [primary, ...fallbacks];
    for (let i = 0; ; i++) {
      const target = order[i] as ResolvedTarget;
      try {
        const result = await this.generateWith(target, params, target !== primary);
        if (target === primary && cooling) this.cooldownUntil.delete(primaryKey);
        return result;
      } catch (err) {
        if (i === order.length - 1 || params.abortSignal?.aborted || !(err instanceof LlmError)) throw err;
        if (target === primary && !shouldFallBack(err)) throw err;
        if (dirty) params.onDelta?.({ type: "reset" });
        if (target === primary) {
          const current = this.repos.providers.get(primary.provider.id);
          if (current?.updatedAt !== primary.provider.updatedAt) continue;
          const status = err.status;
          this.cooldowns();
          this.cooldownUntil.set(primaryKey, this.now() + (status !== undefined && QUOTA_STATUSES.has(status) ? QUOTA_COOLDOWN_MS : TRANSIENT_COOLDOWN_MS));
          const event: FallbackEvent = {
            slot: params.slot,
            from: { providerId: primary.provider.id, modelId: primary.modelId },
            to: { providerId: fallback.provider.id, modelId: fallback.modelId },
            reason: status !== undefined ? `HTTP ${status}` : (err as Error).message.slice(0, 80),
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
    const adapter = ADAPTERS[target.provider.protocol];
    if (!adapter) throw new LlmError(`unsupported protocol "${target.provider.protocol}"`);
    const started = performance.now();
    let completed: Omit<LlmGenerateResult, "latencyMs"> | undefined;
    let timedOut = false;
    const providerTarget = `${target.provider.id}/${target.modelId}`;
    const sink = params.jsonMode || params.nativeSearch ? undefined : params.onDelta;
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
    const attempt = async (request: Omit<AdapterRequest, "signal" | "onActivity">, streamed: boolean): Promise<Omit<LlmGenerateResult, "latencyMs">> => {
      const idle = streamed ? idleTimeout(target.timeoutMs) : null;
      const timeout = idle?.signal ?? AbortSignal.timeout(target.timeoutMs);
      const signal = params.abortSignal ? AbortSignal.any([timeout, params.abortSignal]) : timeout;
      try {
        return idle ? await adapter.stream({ ...request, signal, onActivity: idle.touch }, emit) : await adapter.generate({ ...request, signal });
      } catch (err) {
        if (timeout.aborted) timedOut = true;
        throw err;
      } finally {
        idle?.stop();
      }
    };
    const hasToolImages = params.messages.some((message) => message.role === "user" && message.toolImages);
    const supportsVision = hasToolImages && modelSupportsVision(
      Object.hasOwn(PROVIDER_PRESETS, target.provider.id) ? target.provider.id : target.provider.protocol,
      target.modelId,
      this.repos.providers.getModel(target.provider.id, target.modelId)?.supportsVision ?? undefined,
    );
    try {
      const request: Omit<AdapterRequest, "signal" | "onActivity"> = {
        target,
        sessionKey: params.sessionKey,
        messages: params.messages.map((message) => {
          if (message.role === "user" && message.toolImages && !supportsVision) {
            return { role: "user", content: "[The current model has no vision, so the images the tool downloaded cannot be viewed.]" };
          }
          if (message.role !== "assistant" || !message.providerTarget || message.providerTarget === providerTarget) return message;
          // Signed or encrypted reasoning is tied to the model that produced it.
          return { ...message, providerBlocks: undefined, providerData: undefined };
        }),
        tools: params.tools,
        toolChoice: params.toolChoice,
        jsonMode: params.jsonMode,
        nativeSearch: params.nativeSearch,
      };
      let streamed = sink !== undefined && !this.streamRefused(providerTarget);
      let result: Omit<LlmGenerateResult, "latencyMs">;
      try {
        result = await attempt(request, streamed);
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
      if (hasToolImages) {
        for (const message of params.messages) {
          if (message.role !== "user" || !message.toolImages || typeof message.content === "string") continue;
          for (const part of message.content) {
            if (part.type === "image" && part.base64) result.text = result.text.replaceAll(part.base64, "[image data]");
          }
        }
      }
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
      return { ...result, latencyMs, providerTarget };
    } catch (err) {
      if (supportsVision) {
        // A provider error can echo a rejected image payload.
        const status = err instanceof LlmError ? err.status : undefined;
        const message = status === undefined ? "provider image request failed" : `upstream HTTP ${status}: image request failed`;
        err = err instanceof LlmError ? new LlmError(message, status) : new Error(message);
      }
      // Probes report their own failures; a failed candidate is not an incident.
      this.log[params.quiet ? "debug" : "warn"]("llm call failed", {
        slot: params.slot,
        provider: target.provider.id,
        model: target.modelId,
        latencyMs: Math.round(performance.now() - started),
        err,
      });
      if (timedOut && !(err instanceof LlmError)) throw new LlmError("provider request timed out");
      throw err;
    } finally {
      try {
        this.repos.usage.record({
          createdAt: this.now(),
          slot: params.slot ?? "probe",
          purpose: params.purpose ?? (params.slot ? "other" : "probe"),
          scopeKey: params.scopeKey,
          providerId: target.provider.id,
          modelId: target.modelId,
          latencyMs: Math.round(performance.now() - started),
          ok: completed !== undefined,
          isFallback,
          ...completed?.usage,
        });
      } catch {
        // Telemetry must never change the inference result.
      }
    }
  }

  private fetchModelList(provider: Provider, signal?: AbortSignal): Promise<unknown> {
    const adapter = ADAPTERS[provider.protocol];
    return requestJson(
      "GET",
      adapter.modelsUrl(provider),
      baseHeaders(provider, null, authHeaders(provider)),
      undefined,
      signal ?? AbortSignal.timeout(15_000),
      provider.id,
    );
  }

  async listModels(provider: Provider, signal?: AbortSignal): Promise<string[]> {
    return parseModelList(await this.fetchModelList(provider, signal))
      .map((m) => m.id)
      .slice(0, 200);
  }

  /** The model list with pricing / capability metadata where the provider publishes it. */
  async listModelInfo(provider: Provider, signal?: AbortSignal): Promise<ModelInfo[]> {
    return parseModelList(await this.fetchModelList(provider, signal));
  }

  /** Two-step connectivity probe (§5.4): plain inference, then a full tool-call round trip. */
  async probe(
    providerId: string,
    modelId: string,
    opts: { listModels?: boolean; timeoutMs?: number } = {},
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
        detail: matched ? "reply matched PONG" : `endpoint ok, unexpected reply: ${r.text.slice(0, 80)}`,
      });
    } catch (err) {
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
        const first = await this.generateWith(target, { quiet: true, sessionKey, messages, tools: [PROBE_TOOL] });
        const call = first.toolCalls.find((c) => c.name === "ping_probe");
        if (!call) throw new LlmError(`model did not call ping_probe (reply: ${first.text.slice(0, 80)})`);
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
        const second = await this.generateWith(target, { quiet: true, sessionKey, messages, tools: [PROBE_TOOL] });
        steps.push({
          name: "tool_calling",
          ok: true,
          latencyMs: Math.round(performance.now() - t2),
          detail: `tool call ok (nonce ${echoed === nonce ? "matched" : "mismatched"}), follow-up reply: ${second.text.slice(0, 60) || "(empty)"}`,
        });
      } catch (err) {
        steps.push({
          name: "tool_calling",
          ok: false,
          latencyMs: Math.round(performance.now() - t2),
          detail: (err as Error).message,
        });
      }
    }

    const report: ProbeReport = { providerId, modelId, ok: steps.length === 2 && steps.every((s) => s.ok), steps };
    if (opts.listModels) {
      try {
        report.models = await this.listModels(provider);
      } catch (err) {
        report.modelsError = (err as Error).message;
      }
    }
    return report;
  }
}
