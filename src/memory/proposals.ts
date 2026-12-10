/**
 * Owner rule proposals (ME-5). A rule the write path picked up from an
 * owner's direct chat is saved to `global` unpinned, where nothing reads it.
 * The owner is told and can pin it with one button (it then applies in every
 * conversation) or discard it. Nothing becomes a standing rule without that
 * click: learned changes to how the agent serves its owner are confirmed (E18).
 */
import { z } from "zod";
import type { ActionPort } from "../channels/action-port";
import type { Repos } from "../db/repo";
import type { Memory } from "../db/repo/memories";
import type { ActionTokenStore } from "../format/action-tokens";
import { escapeHtml } from "../format/html";
import type { Logger } from "../logger";
import { GLOBAL_SCOPE_KEY } from "../scope";

export const MEMORY_ACTION_PIN = "memory.pin-rule";
export const MEMORY_ACTION_DISMISS = "memory.dismiss-rule";
/** Matches `MAX_GLOBAL_PINNED` of the memory tools. */
const GLOBAL_PINNED_CAP = 10;

const payloadSchema = z.object({ memoryId: z.number().int().positive() });

export interface RuleProposalDeps {
  repos: Pick<Repos, "memories">;
  actions: Pick<ActionTokenStore, "issue" | "registerKind">;
  port: Pick<ActionPort, "sendHtml">;
  log?: Pick<Logger, "warn" | "debug">;
}

/** Sends the owner the proposal for one unpinned global rule, in the direct chat it came from. */
export async function proposeOwnerRule(deps: RuleProposalDeps, dmScopeKey: string, ownerId: string, memory: Memory): Promise<void> {
  if (memory.scopeKey !== GLOBAL_SCOPE_KEY || memory.pinned) return;
  const spec = { scopeKey: dmScopeKey, requiredCaps: "owner" as const, allowedUserId: ownerId, payload: { memoryId: memory.id } };
  const pin = deps.actions.issue({ ...spec, kind: MEMORY_ACTION_PIN });
  const dismiss = deps.actions.issue({ ...spec, kind: MEMORY_ACTION_DISMISS });
  const html = `📝 我从刚才的对话里记下了一条全局约定（尚未生效）：\n<blockquote>${escapeHtml(memory.fact)}</blockquote>\n置顶后它会在所有会话中生效。`;
  try {
    await deps.port.sendHtml(dmScopeKey, html, {
      buttons: [[{ text: "📌 置顶生效", data: pin }, { text: "🗑 丢弃", data: dismiss }]],
      record: false,
    });
  } catch (err) {
    deps.log?.warn("rule proposal could not be sent", { err });
  }
}

/**
 * Handlers of the two buttons. They are registered kinds, so the tokens
 * survive a restart; `InboundPipeline` has already checked that the presser
 * is the owner the token was issued to.
 */
export function registerRuleProposalActions(deps: RuleProposalDeps): () => void {
  const { memories } = deps.repos;
  const reply = (scopeKey: string, html: string) =>
    deps.port.sendHtml(scopeKey, html, { record: false }).then(() => undefined, (err: unknown) => deps.log?.warn("rule proposal reply failed", { err }));
  const disposers = [
    deps.actions.registerKind(MEMORY_ACTION_PIN, async ({ scope, payload }) => {
      const { memoryId } = payloadSchema.parse(payload);
      const memory = memories.get(GLOBAL_SCOPE_KEY, memoryId);
      if (!memory) return reply(scope.key, "⚠️ 这条约定已经不存在了。");
      if (memory.pinned) return reply(scope.key, "📌 这条约定已经置顶生效。");
      if (memories.countPinned(GLOBAL_SCOPE_KEY) >= GLOBAL_PINNED_CAP) {
        return reply(scope.key, `⚠️ 全局约定最多 ${GLOBAL_PINNED_CAP} 条，请先删除或合并一条。`);
      }
      memories.update(GLOBAL_SCOPE_KEY, memoryId, { pinned: true, confidence: 1 });
      return reply(scope.key, `📌 已置顶，在所有会话中生效：${escapeHtml(memory.fact)}`);
    }),
    deps.actions.registerKind(MEMORY_ACTION_DISMISS, async ({ scope, payload }) => {
      const { memoryId } = payloadSchema.parse(payload);
      const memory = memories.get(GLOBAL_SCOPE_KEY, memoryId);
      // Only a proposal is discarded here; a rule the owner pinned meanwhile is theirs to delete.
      if (memory?.pinned) return reply(scope.key, "📌 这条约定已经置顶生效，没有丢弃。需要删除时请直接告诉我。");
      if (memory) memories.delete(GLOBAL_SCOPE_KEY, memoryId);
      return reply(scope.key, "🗑 已丢弃这条约定。");
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
