import type { Repos } from "../db/repo";
import type { ModelSlotName, Protocol, Provider } from "../db/repo/providers";
import { registerSecret, type Logger } from "../logger";
import { anthropicAdapter } from "./adapters/anthropic";
import { geminiAdapter } from "./adapters/gemini";
import { baseHeaders, requestJson } from "./adapters/http";
import { openAiAdapter } from "./adapters/openai";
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
  constructor(
    private readonly repos: Repos,
    private readonly log: Logger,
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

  generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    return this.generateWith(this.resolve(params.slot), params);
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

  async listModels(provider: Provider, signal?: AbortSignal): Promise<string[]> {
    const adapter = ADAPTERS[provider.protocol];
    const url = adapter.modelsUrl(provider);
    const raw = (await requestJson(
      "GET",
      url,
      baseHeaders(provider, null, authHeaders(provider)),
      undefined,
      signal ?? AbortSignal.timeout(15_000),
    )) as { data?: Array<{ id?: string }>; models?: Array<{ name?: string }> };
    const ids = raw.data?.map((m) => m.id) ?? raw.models?.map((m) => m.name?.replace(/^models\//, "")) ?? [];
    return ids.filter((id): id is string => typeof id === "string").slice(0, 200);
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
