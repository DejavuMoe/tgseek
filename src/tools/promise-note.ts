import { callerKeyOf } from "../llm/budget";
import type { ToolContext } from "./types";

/** Add a warning to an already successful save, preserving a skill's approval note. */
export async function withPromiseNote<T extends { ok?: boolean; note?: string; updated?: boolean }>(
  ctx: ToolContext, result: T, text: string, scopes: readonly string[],
): Promise<T> {
  if (!ctx.services.promiseCheck || ctx.job || ctx.goalId || ctx.backgroundTaskId) return result;
  const note = await ctx.services.promiseCheck({
    text, scopes, scopeKey: ctx.scope.key, callerKey: callerKeyOf(ctx.scope.instanceId, ctx.caller.id),
  });
  if (!note) return result;
  const { note: previous, ...saved } = result;
  return { note: [previous, note].filter(Boolean).join(" "), ...saved } as T;
}
