/**
 * Test playground for the Web Admin Console: one model turn against a slot or
 * a provider/model pair, with the persona, the skills catalog and tools as
 * options, returning the text, the tool calls, token usage and latency.
 *
 * Nothing here acts on a chat. The only real tool is the read-only
 * `skill_read`; any other tool is a mock the operator declares with a canned
 * result, so a playground run can never moderate, send or change anything.
 */
import { z } from "zod";
import { SLOT_DEFAULTS } from "../config";
import { TEXT_MODEL_SLOTS, type ModelSlotName, type ProvidersRepo } from "../db/repo/providers";
import type { SettingsRepo } from "../db/repo/settings";
import { errorParam, LocalizedError, msg, type Msg } from "../i18n";
import { redact } from "../logger";
import { isValidScopeKey } from "../scope";
import { FORMAT_RULES, SECURITY_RULES } from "./prompts";
import { personaFor } from "./persona";
import type { JsonSchemaTool, LlmMessage, LlmToolCall, LlmUsage, ResolvedTarget } from "./types";
import type { LlmRegistry } from "./registry";

export const PLAYGROUND_MAX_ROUNDS = 4;
const MAX_RESULT_CHARS = 4_000;

const toolNameSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);

export const playgroundInputSchema = z.strictObject({
  /** A configured model slot … */
  slot: z.enum(TEXT_MODEL_SLOTS).optional(),
  /** … or a provider and model (slot settings default to the `chat` slot's). */
  providerId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).optional(),
  modelId: z.string().trim().min(1).max(128).optional(),
  message: z.string().trim().min(1).max(16_000),
  /** Extra system text appended after the persona. */
  system: z.string().max(16_000).optional(),
  /** Include the persona (default true); `scopeKey` selects a conversation's override. */
  persona: z.boolean().default(true),
  /** Include the catalog of skills active in `scopeKey` and offer `skill_read`. */
  skills: z.boolean().default(false),
  scopeKey: z.string().max(256).refine(isValidScopeKey).optional(),
  /** Mock tools: the model may call them; the playground answers with `result` and runs nothing. */
  tools: z.array(z.strictObject({
    name: toolNameSchema,
    description: z.string().max(2_000).default(""),
    parameters: z.record(z.string(), z.unknown()).default({ type: "object", properties: {} }),
    result: z.unknown().optional(),
  })).max(16).default([]),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(32_000).optional(),
  timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
});
export type PlaygroundInput = z.input<typeof playgroundInputSchema>;

export interface PlaygroundToolCall {
  round: number;
  name: string;
  arguments: unknown;
  /** `skill` (real, read-only), `mock` (canned result) or `unknown` (refused). */
  kind: "skill" | "mock" | "unknown";
  isError: boolean;
  result: string;
}

export interface PlaygroundResult {
  text: string;
  model: { providerId: string; modelId: string; protocol: string; slot: ModelSlotName | null };
  toolCalls: PlaygroundToolCall[];
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
  rounds: number;
  latencyMs: number;
  /** Latency of each model call. */
  callLatencyMs: number[];
  finishReason?: string;
  /** The system prompt that was sent (persona + skills + extra). */
  systemPrompt: string;
}

/** A playground run the console asked for that cannot go ahead; worded for the operator. */
export class PlaygroundError extends LocalizedError {
  override name = "PlaygroundError";
  constructor(message: string | Msg, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

export interface PlaygroundDeps {
  llm: Pick<LlmRegistry, "resolve" | "generateWith" | "effectiveProvider">;
  repos: { providers: Pick<ProvidersRepo, "get" | "getSlot">; settings: Pick<SettingsRepo, "get" | "getChat"> };
  skills?: { catalogFor(scopeKey: string): string | null; read(id: string, scopeKey: string): unknown } | null;
}

function parseArgs(call: LlmToolCall): unknown {
  try {
    return call.argumentsJson.trim() ? JSON.parse(call.argumentsJson) : {};
  } catch {
    return call.argumentsJson;
  }
}

function bounded(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return redact(text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}…` : text);
}

export class Playground {
  constructor(private readonly deps: PlaygroundDeps) {}

  private target(input: z.output<typeof playgroundInputSchema>): { target: ResolvedTarget; slot: ModelSlotName | null } {
    const { llm, repos } = this.deps;
    let target: ResolvedTarget;
    let slot: ModelSlotName | null = null;
    if (input.providerId || input.modelId) {
      if (!input.providerId || !input.modelId) throw new PlaygroundError(msg("llm.playground.targetIncomplete"), 400, "PLAYGROUND_TARGET");
      const provider = repos.providers.get(input.providerId);
      if (!provider) throw new PlaygroundError(msg("llm.playground.providerNotFound"), 404, "PROVIDER_NOT_FOUND");
      const base = repos.providers.getSlot("chat") ?? { ...SLOT_DEFAULTS.chat };
      target = {
        provider: llm.effectiveProvider(provider, input.modelId), modelId: input.modelId,
        temperature: base.temperature, maxTokens: base.maxTokens, timeoutMs: base.timeoutMs,
      };
    } else {
      slot = input.slot ?? "chat";
      try {
        target = llm.resolve(slot);
      } catch (err) {
        const reason = errorParam(err);
        throw new PlaygroundError(typeof reason === "object" ? reason : String(reason), 409, "SLOT_NOT_CONFIGURED");
      }
    }
    return {
      slot,
      target: {
        ...target,
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      },
    };
  }

  async run(raw: unknown, signal?: AbortSignal): Promise<PlaygroundResult> {
    const parsed = playgroundInputSchema.safeParse(raw);
    if (!parsed.success) throw new PlaygroundError(msg("llm.playground.invalidInput"), 400, "PLAYGROUND_INPUT");
    const input = parsed.data;
    const { target, slot } = this.target(input);
    const scopeKey = input.scopeKey ?? "global";
    const skills = input.skills ? this.deps.skills ?? null : null;
    const system = [
      input.persona ? personaFor(this.deps.repos.settings, input.scopeKey ?? null) : null,
      input.persona ? FORMAT_RULES : null,
      skills?.catalogFor(scopeKey) ?? null,
      input.persona ? SECURITY_RULES : null,
      input.system?.trim() || null,
    ].filter((part): part is string => Boolean(part)).join("\n\n");

    const mocks = new Map(input.tools.map((tool) => [tool.name, tool]));
    const definitions: JsonSchemaTool[] = input.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
    if (skills) {
      if (mocks.has("skill_read")) throw new PlaygroundError(msg("llm.playground.toolName"), 400, "PLAYGROUND_TOOL_NAME");
      definitions.push({
        name: "skill_read",
        description: "Read the full instructions of an enabled skill (SKILL.md) by id.",
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      });
    }

    const messages: LlmMessage[] = [
      ...(system ? [{ role: "system" as const, content: system }] : []),
      { role: "user", content: input.message },
    ];
    const toolCalls: PlaygroundToolCall[] = [];
    const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    const addUsage = (u?: LlmUsage) => {
      if (!u) return;
      usage.inputTokens += u.inputTokens;
      usage.outputTokens += u.outputTokens;
      usage.cachedTokens += u.cachedTokens ?? 0;
    };
    const callLatencyMs: number[] = [];
    const started = performance.now();
    const model = { providerId: target.provider.id, modelId: target.modelId, protocol: target.provider.protocol, slot };
    for (let round = 0; round < PLAYGROUND_MAX_ROUNDS; round++) {
      signal?.throwIfAborted();
      const response = await this.deps.llm.generateWith(target, {
        slot: slot ?? "chat",
        purpose: "playground",
        quiet: true,
        sessionKey: "playground",
        messages,
        ...(definitions.length ? { tools: definitions, toolChoice: "auto" as const } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      });
      callLatencyMs.push(response.latencyMs);
      addUsage(response.usage);
      const last = round === PLAYGROUND_MAX_ROUNDS - 1;
      if (!response.toolCalls.length || !definitions.length || last) {
        return {
          text: redact(response.text), model, toolCalls, usage, rounds: round + 1,
          latencyMs: Math.round(performance.now() - started), callLatencyMs,
          ...(response.finishReason ? { finishReason: response.finishReason } : {}),
          systemPrompt: redact(system),
        };
      }
      messages.push({
        role: "assistant", content: response.text, toolCalls: response.toolCalls, reasoning: response.reasoning,
        providerTarget: response.providerTarget, providerBlocks: response.providerBlocks, providerData: response.providerData,
      });
      for (const call of response.toolCalls) {
        const args = parseArgs(call);
        let entry: PlaygroundToolCall;
        if (skills && call.name === "skill_read") {
          try {
            const id = z.object({ id: z.string().max(64) }).parse(args).id;
            entry = { round, name: call.name, arguments: args, kind: "skill", isError: false, result: bounded(skills.read(id, scopeKey)) };
          } catch (err) {
            entry = { round, name: call.name, arguments: args, kind: "skill", isError: true, result: bounded(err instanceof Error ? err.message : String(err)) };
          }
        } else if (mocks.has(call.name)) {
          entry = { round, name: call.name, arguments: args, kind: "mock", isError: false, result: bounded(mocks.get(call.name)!.result ?? { ok: true }) };
        } else {
          entry = { round, name: call.name, arguments: args, kind: "unknown", isError: true, result: `The tool ${call.name} does not exist.` };
        }
        toolCalls.push(entry);
        messages.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: entry.result, isError: entry.isError });
      }
    }
    throw new PlaygroundError(msg("llm.playground.unfinished"), 500);
  }
}
