/**
 * Asking a moderator instead of a flat refusal (AD-6).
 *
 * In a group that switched it on (`allowModRequests`, off by default), a
 * member who may talk to the bot can ask the group's moderators for one of a
 * few bounded actions: pin or unpin a message, delete up to five messages, or
 * mute a member for at most an hour. `mod_request` only posts the request as
 * an approval card (`ApprovalService`); nothing happens until someone holding
 * `mod` there presses Approve. The member gains no moderation right.
 *
 * The approval runs the action as the approver, through the same moderation
 * tools and under the approver's own live limits (a limited grant's tools and
 * bounds, `src/auth/limits.ts`): an approver who may mute for two minutes
 * cannot approve a five-minute mute. The target is checked again when it is
 * approved (never an owner, an admin or the bot), and every approved action is
 * a `moderation_actions` record naming the approver and the requester.
 */
import { z } from "zod";
import type { ApprovalDecision, ApprovalExecutor, ApprovalRefusal, ApprovalService } from "../agent/approvals";
import { ChannelUnsupportedError } from "../channels/action-port";
import { LocalizedError, msg, t } from "../i18n";
import type { Logger } from "../logger";
import { assertModeratable, modDeleteBatch, modPinMessage, modRestrict } from "./mod";
import { describeUser } from "./resolve";
import { defineTool, holdsTool, idArg, ToolError, type ToolContext, type ToolServices } from "./types";

export const MOD_REQUEST_ACTIONS = ["pin", "unpin", "delete", "mute"] as const;
export type ModRequestAction = (typeof MOD_REQUEST_ACTIONS)[number];
export const MOD_REQUEST_MAX_MESSAGES = 5;
export const MOD_REQUEST_MUTE_MIN_SEC = 60;
export const MOD_REQUEST_MUTE_MAX_SEC = 3_600;
const MOD_REQUEST_MUTE_DEFAULT_SEC = 600;

/** The moderation tool an approved request runs as, for the approver's own grant. */
const TOOL_OF: Record<ModRequestAction, string> = {
  pin: "mod_pin_message",
  unpin: "mod_pin_message",
  delete: "mod_delete_batch",
  mute: "mod_restrict",
};

const payloadSchema = z.strictObject({
  action: z.enum(MOD_REQUEST_ACTIONS),
  messageIds: z.array(z.string().min(1).max(128)).max(MOD_REQUEST_MAX_MESSAGES),
  targetUserId: z.string().min(1).max(128).optional(),
  durationSec: z.number().int().min(MOD_REQUEST_MUTE_MIN_SEC).max(MOD_REQUEST_MUTE_MAX_SEC).optional(),
  reason: z.string().max(200),
});
type ModRequestPayload = z.output<typeof payloadSchema>;

/** Work that nobody started in a live message: a scheduled job, a goal, a background task, an event. */
function unattended(ctx: ToolContext): boolean {
  return !ctx.turn || !!ctx.job || !!ctx.goalId || !!ctx.backgroundTaskId || !!ctx.untrustedInput;
}

export const modRequest = defineTool({
  name: "mod_request",
  description:
    "Ask this group's moderators to do something the speaker may not do themselves: pin or unpin a message, delete up to 5 messages, or mute a member for 1 to 60 minutes. " +
    "It only posts the request with Approve and Decline buttons; nothing happens until a moderator approves it, so never say the action was done. " +
    "Use it when a member asks for one of these actions and gives a reason. To mute themselves, a member uses self_mute where offered.",
  schema: z.object({
    action: z.enum(MOD_REQUEST_ACTIONS).describe("pin, unpin or delete a message, or mute a member"),
    messageId: idArg("messageId").optional().describe("msg_id of the message (pin, unpin, delete); the replied-to message when omitted"),
    messageIds: z.array(idArg("messageIds")).min(1).max(MOD_REQUEST_MAX_MESSAGES).optional().describe("delete only: up to 5 msg_id values"),
    targetUserId: idArg("targetUserId").optional().describe("mute only: platform user_id of the member to mute"),
    durationSec: z.number().int().min(MOD_REQUEST_MUTE_MIN_SEC).max(MOD_REQUEST_MUTE_MAX_SEC).optional()
      .describe(`mute only: seconds (${MOD_REQUEST_MUTE_MIN_SEC}-${MOD_REQUEST_MUTE_MAX_SEC}, default ${MOD_REQUEST_MUTE_DEFAULT_SEC})`),
    reason: z.string().trim().min(1).max(200).describe("Why, in the requester's words (shown to the moderators)"),
  }),
  anyOf: ["chat"],
  scopes: ["chat"],
  phase: 1,
  visible: (ctx) => {
    const { approvals, repos } = ctx.services;
    // A moderator acts with the moderation tools; only someone without `mod` asks.
    if (!approvals || ctx.caller.id === null || ctx.caller.caps.has("mod") || unattended(ctx)) return false;
    return repos.settings.getChat(ctx.scope.key)?.allowModRequests === true && approvals.supportsButtons(ctx.scope.key);
  },
  unavailableReason: (ctx) => (ctx.services.repos.settings.getChat(ctx.scope.key)?.allowModRequests === true ? null : "mod_requests_off"),
  async execute(args, ctx) {
    const { approvals, repos } = ctx.services;
    const callerId = ctx.caller.id;
    if (!approvals || callerId === null || unattended(ctx)) {
      throw new ToolError("A moderation request can only be made by a member in a live conversation.");
    }
    if (ctx.caller.caps.has("mod")) throw new ToolError("The caller moderates this group: use the moderation tools instead.");
    if (repos.settings.getChat(ctx.scope.key)?.allowModRequests !== true) {
      throw new ToolError("This group does not take moderation requests from members.");
    }
    const replied = ctx.turn?.replyToMessageId;
    let messageIds: string[] = [];
    let targetUserId: string | undefined;
    let durationSec: number | undefined;
    if (args.action === "mute") {
      targetUserId = args.targetUserId;
      if (!targetUserId) throw new ToolError("Provide targetUserId: the member to mute.");
      if (targetUserId === callerId) {
        throw new ToolError("Refused: a member does not ask the moderators to mute themselves. Use self_mute if it is offered here.");
      }
      // Never ask for something no approval could allow: an owner, an admin, the bot.
      await assertModeratable(ctx, targetUserId);
      durationSec = args.durationSec ?? MOD_REQUEST_MUTE_DEFAULT_SEC;
    } else {
      const ids = args.action === "delete" ? [...(args.messageIds ?? []), ...(args.messageId ? [args.messageId] : [])] : args.messageId ? [args.messageId] : [];
      messageIds = [...new Set(ids.length ? ids : replied ? [replied] : [])];
      if (!messageIds.length) throw new ToolError("Provide messageId, or make the request as a reply to the message.");
      if (messageIds.length > MOD_REQUEST_MAX_MESSAGES) throw new ToolError(`Refused: at most ${MOD_REQUEST_MAX_MESSAGES} messages per request.`);
    }
    if (!approvals.takeRequestSlot(ctx.scope.key, callerId)) {
      throw new ToolError("Refused: this member made 3 moderation requests in the last 10 minutes. They can ask again later.");
    }
    const target = targetUserId ? describeUser(ctx, targetUserId) : "";
    const payload: ModRequestPayload = {
      action: args.action, messageIds, reason: args.reason,
      ...(targetUserId ? { targetUserId } : {}),
      ...(durationSec ? { durationSec } : {}),
    };
    const submitted = await approvals.submit({
      kind: "mod_action",
      scopeKey: ctx.scope.key,
      requiredCaps: ["mod"],
      requester: { id: callerId, name: ctx.caller.displayName },
      action: (locale) => args.action === "mute"
        ? t(locale, "approval.mod.mute", { target, seconds: durationSec ?? MOD_REQUEST_MUTE_DEFAULT_SEC })
        : t(locale, `approval.mod.${args.action}`, { messages: messageIds.join(", ") }),
      reason: args.reason,
      payload,
      ...(ctx.turn?.threadId ? { threadId: ctx.turn.threadId } : {}),
      ...(ctx.turn?.triggerMessageId ? { replyTo: ctx.turn.triggerMessageId } : {}),
    });
    if (!submitted.ok) {
      throw new ToolError(submitted.reason === "no_buttons"
        ? "This chat platform cannot show approval buttons, so no request was made."
        : "The request could not be posted; nothing was asked or done.");
    }
    return {
      status: "awaiting_approval",
      approvalId: submitted.approvalId,
      message: "The request was posted in this group for a moderator to approve or decline with buttons. Nothing has been done yet.",
    };
  },
});

export interface ModRequestApprovalDeps {
  services: () => ToolServices;
  /** Hides secrets and server details in what is recorded. */
  scrub: (text: string) => string;
  log: Logger;
}

/** Runs an approved member request as the approver (`mod_action`); returns a disposer. */
export function registerModRequestApprovals(approvals: Pick<ApprovalService, "handle">, deps: ModRequestApprovalDeps): () => void {
  const approverCtx = ({ scope, approver }: ApprovalDecision<ModRequestPayload>): ToolContext => ({
    caller: { id: approver.id, displayName: approver.name, caps: approver.caps, tools: approver.tools, isOwner: approver.isOwner },
    scope,
    chatTitle: "",
    isOwnerDm: false,
    services: deps.services(),
    log: deps.log,
  });
  const executor: ApprovalExecutor<ModRequestPayload> = {
    parse: (payload) => payloadSchema.parse(payload),
    async check(decision): Promise<ApprovalRefusal | null> {
      const { payload, scope, approver } = decision;
      if (scope.type !== "chat") return { key: "approval.closed.unsupported" };
      const ctx = approverCtx(decision);
      // Switched off after the card was posted: a pending request closes instead of running.
      if (ctx.services.repos.settings.getChat(scope.key)?.allowModRequests !== true) return { key: "approval.closed.unsupported" };
      const tool = TOOL_OF[payload.action];
      const limited: ApprovalRefusal = { key: "approval.refused.limit", keep: true };
      // The approver's own grant must cover the tool the action runs as.
      if (!holdsTool(ctx.caller, tool, ["mod"])) return limited;
      const { auth, port } = ctx.services;
      const requireChat = approver.caps.has("chat");
      if (payload.action === "mute") {
        const bound = await auth.boundFor(approver.id, scope, "mod_restrict", "maxMuteSec", requireChat);
        if (bound === undefined || (bound !== null && bound < (payload.durationSec ?? MOD_REQUEST_MUTE_DEFAULT_SEC))) return limited;
        if (!payload.targetUserId) return { key: "approval.closed.target" };
        try {
          await assertModeratable(ctx, payload.targetUserId);
        } catch {
          return { key: "approval.closed.target" };
        }
      } else if (payload.action === "delete") {
        if ((await auth.boundFor(approver.id, scope, "mod_delete_batch", "deleteWindowMin", requireChat)) === undefined) return limited;
      }
      try {
        const { moderation } = port.moderation(scope.key);
        if (payload.action === "pin" && !moderation.pin) return { key: "approval.closed.unsupported" };
        if (payload.action === "unpin" && !moderation.unpin) return { key: "approval.closed.unsupported" };
      } catch (err) {
        if (err instanceof ChannelUnsupportedError) return { key: "approval.closed.unsupported" };
        throw err;
      }
      return null;
    },
    async run(decision): Promise<string> {
      const { payload, scope, approver, requester } = decision;
      const ctx = approverCtx(decision);
      const { repos } = ctx.services;
      const detail = deps.scrub(`by ${approver.name} (${approver.id}); approved request from ${requester.name} (${requester.id}): ${payload.reason}`);
      const record = (outcome: "done" | "failed", error = "") => repos.moderation.record({
        scopeKey: scope.key,
        rule: "mod_request",
        action: payload.action,
        targetId: payload.targetUserId ?? null,
        targetName: payload.targetUserId ? describeUser(ctx, payload.targetUserId) : "",
        messageId: payload.messageIds[0] ?? null,
        detail,
        outcome,
        error: deps.scrub(error),
      });
      let result: { requested: number; submittedForDeletion: number } | undefined;
      try {
        if (payload.action === "mute") {
          await modRestrict.execute({ targetUserId: payload.targetUserId!, durationSeconds: payload.durationSec ?? MOD_REQUEST_MUTE_DEFAULT_SEC, reason: payload.reason }, ctx);
        } else if (payload.action === "delete") {
          result = await modDeleteBatch.execute({ msgIds: payload.messageIds }, ctx) as { requested: number; submittedForDeletion: number };
        } else {
          await modPinMessage.execute({ action: payload.action, message_id: payload.messageIds[0], silent: true }, ctx);
        }
      } catch (err) {
        record("failed", err instanceof Error ? err.message : String(err));
        throw err;
      }
      if (result && result.submittedForDeletion === 0) {
        // Nothing went: the card and the record both say it failed.
        record("failed", `0/${result.requested} deleted`);
        throw new LocalizedError(msg("approval.mod.deleteNone", { requested: result.requested }));
      }
      if (result && result.submittedForDeletion < result.requested) {
        // Some went: the card shows the count and the record keeps it as a partial failure, never a clean "done".
        record("failed", `partial: ${result.submittedForDeletion}/${result.requested} deleted`);
        return `${result.submittedForDeletion}/${result.requested}`;
      }
      record("done");
      return "";
    },
  };
  return approvals.handle("mod_action", executor);
}
