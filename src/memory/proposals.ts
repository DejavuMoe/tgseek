/**
 * Owner rule proposals. A rule the write path picked up from an
 * owner's direct chat is saved to `global` unpinned, where nothing reads it.
 * The owner is told and can pin it with one button (it then applies in every
 * conversation) or discard it. Nothing becomes a standing rule without that
 * click: learned changes to how the agent serves its owner are confirmed.
 */
import { z } from "zod";
import type { ActionPort } from "../channels/action-port";
import type { Repos } from "../db/repo";
import type { Memory } from "../db/repo/memories";
import type { ActionTokenStore } from "../format/action-tokens";
import { escapeHtml } from "../format/html";
import { chatLocale, t, type Key, type Params } from "../i18n";
import type { Logger } from "../logger";
import { callerKeyOf } from "../llm/budget";
import { GLOBAL_SCOPE_KEY } from "../scope";
import { GLOBAL_RULE_CAP, type GlobalRuleWriter } from "./rule-merge";

export const MEMORY_ACTION_PIN = "memory.pin-rule";
export const MEMORY_ACTION_DISMISS = "memory.dismiss-rule";
const GLOBAL_PINNED_CAP = GLOBAL_RULE_CAP;

const payloadSchema = z.object({ memoryId: z.number().int().positive() });

export interface RuleProposalDeps {
  repos: Pick<Repos, "memories" | "settings">;
  /** Merges when the rules are full (DU-96); set once the learning ledger exists. */
  writer?: Pick<GlobalRuleWriter, "pin">;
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
  const locale = chatLocale(deps.repos.settings, dmScopeKey);
  const html = t(locale, "learning.rule.proposal", { fact: escapeHtml(memory.fact) });
  try {
    await deps.port.sendHtml(dmScopeKey, html, {
      buttons: [[{ text: t(locale, "learning.rule.pinButton"), data: pin }, { text: t(locale, "learning.button.discard"), data: dismiss }]],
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
  const reply = (scopeKey: string, key: Key, params?: Params) =>
    deps.port
      .sendHtml(scopeKey, t(chatLocale(deps.repos.settings, scopeKey), key, params), { record: false })
      .then(() => undefined, (err: unknown) => deps.log?.warn("rule proposal reply failed", { err }));
  const disposers = [
    deps.actions.registerKind(MEMORY_ACTION_PIN, async ({ scope, payload, fromId }) => {
      const { memoryId } = payloadSchema.parse(payload);
      const memory = memories.get(GLOBAL_SCOPE_KEY, memoryId);
      if (!memory) return reply(scope.key, "learning.rule.gone");
      if (memory.pinned) return reply(scope.key, "learning.rule.alreadyPinned");
      if (deps.writer) {
        // The owner pressed it: a full set of rules is merged, not refused (DU-96).
        const written = await deps.writer.pin(memory, fromId, { scopeKey: scope.key, callerKey: callerKeyOf(scope.instanceId, fromId), exempt: true });
        if (written.status === "persona") return reply(scope.key, "learning.rule.inPersona");
        if (written.status === "full") return reply(scope.key, "learning.rule.full", { max: GLOBAL_PINNED_CAP });
        if (written.status === "merged") return reply(scope.key, "learning.rule.merged", { fact: escapeHtml(written.memory.fact) });
        if (written.status === "made-room") {
          return reply(scope.key, "learning.rule.madeRoom", { fact: escapeHtml(memory.fact), merged: escapeHtml(written.merged.fact) });
        }
        return reply(scope.key, "learning.rule.pinned", { fact: escapeHtml(memory.fact) });
      }
      if (memories.countPinned(GLOBAL_SCOPE_KEY) >= GLOBAL_PINNED_CAP) {
        return reply(scope.key, "learning.rule.full", { max: GLOBAL_PINNED_CAP });
      }
      memories.update(GLOBAL_SCOPE_KEY, memoryId, { pinned: true, confidence: 1 });
      return reply(scope.key, "learning.rule.pinned", { fact: escapeHtml(memory.fact) });
    }),
    deps.actions.registerKind(MEMORY_ACTION_DISMISS, async ({ scope, payload }) => {
      const { memoryId } = payloadSchema.parse(payload);
      const memory = memories.get(GLOBAL_SCOPE_KEY, memoryId);
      // Only a proposal is discarded here; a rule the owner pinned meanwhile is theirs to delete.
      if (memory?.pinned) return reply(scope.key, "learning.rule.keptPinned");
      if (memory) memories.delete(GLOBAL_SCOPE_KEY, memoryId);
      return reply(scope.key, "learning.rule.dismissed");
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
