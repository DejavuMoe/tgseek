import type { Logger } from "../logger";
import type { JsonSchemaTool, LlmClient, LlmMessage, LlmToolCall, ModelSlotName } from "./types";

/** Hard cap on tool rounds per user trigger (§5.3). */
export const MAX_TOOL_ITERATIONS = 5;
/** Hard cap on tool calls executed from a single model response. */
export const MAX_CALLS_PER_ROUND = 8;

export interface ToolRunOutcome {
  content: string;
  isError: boolean;
}

/** What the loop needs from the tool executor: visible definitions and a guarded runner. */
export interface ToolRunner {
  definitions(): JsonSchemaTool[];
  run(call: LlmToolCall): Promise<ToolRunOutcome>;
}

export interface AgentLoopOptions {
  slot: ModelSlotName;
  sessionKey: string;
  messages: LlmMessage[];
  tools?: ToolRunner;
  signal?: AbortSignal;
  maxIterations?: number;
  log?: Logger;
}

export interface AgentLoopResult {
  text: string;
  toolRuns: Array<{ name: string; isError: boolean }>;
  llmCalls: number;
  hitIterationLimit: boolean;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
}

const LIMIT_NOTICE =
  "[系统提示] 本轮工具调用次数已达上限，请不要再调用任何工具，直接用文字向用户说明目前已完成和未完成的部分。";

export async function runAgentLoop(llm: LlmClient, opts: AgentLoopOptions): Promise<AgentLoopResult> {
  const max = opts.maxIterations ?? MAX_TOOL_ITERATIONS;
  const messages = [...opts.messages];
  const definitions = opts.tools?.definitions() ?? [];
  const tools = definitions.length > 0 ? definitions : undefined;
  const result: AgentLoopResult = {
    text: "",
    toolRuns: [],
    llmCalls: 0,
    hitIterationLimit: false,
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
  };
  const addUsage = (u?: { inputTokens: number; outputTokens: number; cachedTokens?: number }) => {
    if (!u) return;
    result.usage.inputTokens += u.inputTokens;
    result.usage.outputTokens += u.outputTokens;
    result.usage.cachedTokens += u.cachedTokens ?? 0;
  };

  for (let round = 0; round < max; round++) {
    opts.signal?.throwIfAborted();
    const response = await llm.generate({
      slot: opts.slot,
      sessionKey: opts.sessionKey,
      messages,
      tools,
      toolChoice: tools ? "auto" : undefined,
      abortSignal: opts.signal,
    });
    result.llmCalls++;
    addUsage(response.usage);
    if (response.toolCalls.length === 0 || !opts.tools || !tools) {
      result.text = response.text;
      return result;
    }

    messages.push({
      role: "assistant",
      content: response.text,
      toolCalls: response.toolCalls,
      reasoning: response.reasoning,
      providerTarget: response.providerTarget,
      providerBlocks: response.providerBlocks,
      providerData: response.providerData,
    });
    for (const [i, call] of response.toolCalls.entries()) {
      const outcome: ToolRunOutcome =
        i < MAX_CALLS_PER_ROUND
          ? await opts.tools.run(call)
          : { content: `单轮最多执行 ${MAX_CALLS_PER_ROUND} 个工具调用，本调用已被跳过。`, isError: true };
      result.toolRuns.push({ name: call.name, isError: outcome.isError });
      messages.push({
        role: "tool",
        toolCallId: call.id,
        toolName: call.name,
        content: outcome.content,
        isError: outcome.isError,
      });
    }
  }

  // Iteration budget exhausted: force a plain-text wrap-up. Tool definitions stay
  // attached (some APIs reject tool_use history without them) but are disabled.
  result.hitIterationLimit = true;
  opts.log?.warn("agent loop hit iteration limit", { slot: opts.slot, toolRuns: result.toolRuns.length });
  messages.push({ role: "user", content: LIMIT_NOTICE });
  opts.signal?.throwIfAborted();
  const final = await llm.generate({
    slot: opts.slot,
    sessionKey: opts.sessionKey,
    messages,
    tools,
    toolChoice: "none",
    abortSignal: opts.signal,
  });
  result.llmCalls++;
  addUsage(final.usage);
  result.text = final.text;
  return result;
}
