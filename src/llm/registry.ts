import type { Repos } from "../db/repo";
import type { ModelSlotName, Protocol, Provider } from "../db/repo/providers";
import { registerSecret, type Logger } from "../logger";
import { anthropicAdapter } from "./adapters/anthropic";
import { geminiAdapter } from "./adapters/gemini";
import { baseHeaders, requestJson } from "./adapters/http";
import { openAiAdapter } from "./adapters/openai";
import { type FallbackEvent, loadFallbackState, type ModelInfo, parseModelList } from "./fallback";
import {
  LlmError,
  slotToTarget,
  type JsonSchemaTool,
  type LlmClient,
  type LlmGenerateParams,
  type LlmGenerateResult,
  type LlmMessage,
  type ProtocolAdapter,
  type ResolvedTarget,
} from "./types";

const ADAPTERS: Record<Protocol, ProtocolAdapter> = {
  openai: openAiAdapter,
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

/** Whether a failed slot request should be retried on the fallback model. */
export function shouldFallBack(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false; // shutdown or the caller gave up
  if (!(err instanceof LlmError)) return false; // programming errors are not provider failures
  if (err.status === undefined) return true; // network error, timeout, malformed response
  return !NO_FALLBACK_STATUSES.has(err.status);
}

function authHeaders(provider: Provider): Record<string, string> {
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

  constructor(
    private readonly repos: Repos,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    for (const p of repos.providers.list()) registerSecret(p.apiKey);
  }

  resolve(slot: ModelSlotName): ResolvedTarget {
    const s = this.repos.providers.getSlot(slot);
    if (!s) throw new LlmError(`model slot "${slot}" is not configured`);
    const provider = this.repos.providers.get(s.providerId);
    if (!provider) throw new LlmError(`provider "${s.providerId}" for slot "${slot}" does not exist`);
    if (!provider.enabled) throw new LlmError(`provider "${provider.id}" for slot "${slot}" is disabled`);
    return slotToTarget(provider, s);
  }

  /** The fallback target for a slot request, or null (none configured, disabled, or same as the primary). */
  resolveFallback(primary: ResolvedTarget): ResolvedTarget | null {
    const state = loadFallbackState(this.repos);
    if (state.mode === "off" || !state.providerId || !state.modelId) return null;
    const provider = this.repos.providers.get(state.providerId);
    if (!provider?.enabled) return null;
    if (provider.id === primary.provider.id && state.modelId === primary.modelId) return null;
    // Keep the slot's own sampling, length and timeout settings.
    return { ...primary, provider, modelId: state.modelId };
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
      return fallback ? `${primary.modelId}（暂时由备用模型 ${fallback.modelId} 顶班）` : primary.modelId;
    } catch {
      return null;
    }
  }

  /** Primaries currently cooling down after a failure (for the owner's status view). */
  cooldowns(): Array<{ target: string; until: number }> {
    const now = this.now();
    return [...this.cooldownUntil].filter(([, until]) => until > now).map(([target, until]) => ({ target, until }));
  }

  /**
   * Calls the slot's model; on a provider-side failure retries once on the
   * fallback model (§5.5). After a failure the primary cools down (10 min for
   * quota / billing / auth errors, 1 min otherwise) and requests go to the
   * fallback first, with the primary as the last resort.
   */
  async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    const primary = this.resolve(params.slot);
    const fallback = this.resolveFallback(primary);
    if (!fallback) return this.generateWith(primary, params);
    const primaryKey = `${primary.provider.id}/${primary.modelId}`;
    const cooling = (this.cooldownUntil.get(primaryKey) ?? 0) > this.now();
    const order = cooling ? [fallback, primary] : [primary, fallback];
    for (let i = 0; ; i++) {
      const target = order[i] as ResolvedTarget;
      try {
        const result = await this.generateWith(target, params);
        if (target === primary && cooling) this.cooldownUntil.delete(primaryKey);
        return result;
      } catch (err) {
        if (i === order.length - 1 || !shouldFallBack(err, params.abortSignal)) throw err;
        if (target === primary) {
          const status = (err as LlmError).status;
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
    params: Omit<LlmGenerateParams, "slot"> & { slot?: ModelSlotName },
  ): Promise<LlmGenerateResult> {
    const adapter = ADAPTERS[target.provider.protocol];
    if (!adapter) throw new LlmError(`unsupported protocol "${target.provider.protocol}"`);
    const signals = [AbortSignal.timeout(target.timeoutMs)];
    if (params.abortSignal) signals.push(params.abortSignal);
    const started = performance.now();
    try {
      const result = await adapter.generate({
        target,
        sessionKey: params.sessionKey,
        messages: params.messages,
        tools: params.tools,
        toolChoice: params.toolChoice,
        jsonMode: params.jsonMode,
        signal: AbortSignal.any(signals),
      });
      const latencyMs = Math.round(performance.now() - started);
      this.log.debug("llm call", {
        slot: params.slot,
        provider: target.provider.id,
        model: target.modelId,
        latencyMs,
        toolCalls: result.toolCalls.length,
        usage: result.usage,
        finish: result.finishReason,
      });
      return { ...result, latencyMs };
    } catch (err) {
      this.log.warn("llm call failed", {
        slot: params.slot,
        provider: target.provider.id,
        model: target.modelId,
        latencyMs: Math.round(performance.now() - started),
        err,
      });
      throw err;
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
      provider,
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
        const first = await this.generateWith(target, { sessionKey, messages, tools: [PROBE_TOOL] });
        const call = first.toolCalls.find((c) => c.name === "ping_probe");
        if (!call) throw new LlmError(`model did not call ping_probe (reply: ${first.text.slice(0, 80)})`);
        let echoed = "";
        try {
          echoed = String((JSON.parse(call.argumentsJson) as { nonce?: unknown }).nonce ?? "");
        } catch {
          echoed = "";
        }
        messages.push({ role: "assistant", content: first.text, toolCalls: [call], reasoning: first.reasoning });
        messages.push({
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: JSON.stringify({ status: "pong", nonce }),
        });
        const second = await this.generateWith(target, { sessionKey, messages, tools: [PROBE_TOOL] });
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
