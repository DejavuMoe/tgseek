import { z } from "zod";
import { SELF_MUTE_LIMIT_SEC, type ChatConfig } from "../db/repo/settings";
import { MAX_PENDING_REMINDERS, REMINDER_MAX_DELAY_MIN, REMINDER_TEXT_MAX } from "../features/reminders";
import { enabled } from "../features/self-service";
import { SELF_SERVICE_KINDS } from "./groups";
import { assertModeratable, MIN_RESTRICT_SEC } from "./mod";
import { describeUser } from "./resolve";
import { defineTool, idArg, ToolError, type ToolContext } from "./types";

/**
 * What a member may have the bot do to themselves (AD-0, AD-1). Every tool here
 * follows one rule: its target is the trusted speaker of a live turn and nothing
 * else. None takes a user argument, so none can be turned on another member;
 * none needs `mod`; each is switched on per group and is off by default; none is
 * offered to a scheduled job, a goal wakeup, a background task or an admin who
 * posts as the group.
 */

/** Messages a member may name in one `self_delete` call. */
const SELF_DELETE_MAX_IDS = 50;
/** The newest messages `self_delete` picks by count. */
const SELF_DELETE_MAX_COUNT = 20;

/** The group's settings in the live turn of a member with an id; null everywhere else. */
function memberTurn(ctx: ToolContext): ChatConfig | null {
  if (ctx.scope.type !== "chat" || ctx.caller.id === null || ctx.job || ctx.goalId || ctx.backgroundTaskId) return null;
  return ctx.services.repos.settings.getChat(ctx.scope.key);
}

/** The same protection as for any moderation target; worded for the speaker, who is the one asking. */
async function assertSpeakerModeratable(ctx: ToolContext, callerId: string, never: string): Promise<void> {
  try {
    await assertModeratable(ctx, callerId);
  } catch (err) {
    if (err instanceof ToolError) throw new ToolError(`Refused: the speaker is the bot's owner or this group's creator or an admin, and those are never ${never}.`);
    throw err;
  }
}

/**
 * A member mutes themselves. It needs no `mod`; the group switches it on with a
 * limit (`selfMuteMaxSec`, off by default).
 */
export const selfMute = defineTool({
  name: "self_mute",
  description:
    "Mute the current speaker in this group for a while, at their own request (a \"mute me\" game, a break they ask for). It always acts on the speaker of this turn and on nobody else; to mute another member use mod_restrict. Call it only when the speaker clearly asks to be muted themselves. It cannot unmute: a moderator lifts a mute with mod_restrict. A duration above this group's limit is shortened to the limit, and the result says how long the mute really is.",
  schema: z.object({
    durationSeconds: z
      .number()
      .int()
      .min(MIN_RESTRICT_SEC)
      .max(SELF_MUTE_LIMIT_SEC)
      .describe("Mute duration in seconds (at least 30); e.g. 300 for 5 minutes"),
  }),
  anyOf: ["chat"],
  scopes: ["chat"],
  visible: (ctx) => (memberTurn(ctx)?.selfMuteMaxSec ?? 0) > 0,
  async execute(args, ctx) {
    const callerId = ctx.caller.id;
    const limit = memberTurn(ctx)?.selfMuteMaxSec ?? 0;
    if (callerId === null || limit <= 0) throw new ToolError("Members cannot mute themselves in this group.");
    await assertSpeakerModeratable(ctx, callerId, "muted");
    const current = memberTurn(ctx)?.selfMuteMaxSec ?? 0;
    if (!current) throw new ToolError("Members cannot mute themselves in this group.");
    const seconds = Math.max(MIN_RESTRICT_SEC, Math.min(args.durationSeconds, current));
    const { chatId, moderation } = ctx.services.port.moderation(ctx.scope.key);
    await moderation.mute(chatId, callerId, Date.now() + seconds * 1000);
    return {
      ok: true,
      action: "self_muted",
      target: describeUser(ctx, callerId),
      durationSeconds: seconds,
      ...(seconds < args.durationSeconds ? { shortenedToGroupLimit: true, groupLimitSeconds: current } : {}),
    };
  },
});

/** A member has themselves removed from the group (`selfKick`, off by default). Never a ban: they can join again. */
export const selfKick = defineTool({
  name: "self_kick",
  description:
    "Remove the current speaker from this group at their own request (\"kick me\"). It is not a ban: they can join again. It always acts on the speaker of this turn and on nobody else; to remove another member use mod_kick_ban. Call it only when the speaker clearly asks to be removed themselves, and never because someone else asks for it.",
  schema: z.object({}),
  anyOf: ["chat"],
  scopes: ["chat"],
  visible: (ctx) => memberTurn(ctx)?.selfKick === true,
  async execute(_args, ctx) {
    const callerId = ctx.caller.id;
    if (callerId === null || memberTurn(ctx)?.selfKick !== true) throw new ToolError("Members cannot have themselves removed from this group.");
    await assertSpeakerModeratable(ctx, callerId, "removed");
    if (!memberTurn(ctx)?.selfKick) throw new ToolError("Members cannot have themselves removed from this group.");
    const { chatId, moderation } = ctx.services.port.moderation(ctx.scope.key);
    await moderation.kick(chatId, callerId);
    return { ok: true, action: "self_kicked", target: describeUser(ctx, callerId), canRejoin: true };
  },
});

/**
 * A member has their own recent messages, or the answers the bot gave them,
 * deleted (`selfDeleteMaxMin`: how many minutes back, off by default). Whose a
 * message is comes from the stored record of the conversation, never from the
 * model: the sender of a member's message, the caller of the turn an answer
 * belongs to. A message that is not the speaker's, or whose record is gone, is
 * left alone.
 */
export const selfDelete = defineTool({
  name: "self_delete",
  description:
    "Delete the current speaker's own recent messages in this group, or answers the bot gave to the speaker, at their own request. It only ever deletes messages the speaker sent and answers that were given to the speaker, and only those within this group's time window; everything else is skipped and counted in the result. To delete another member's messages use mod_delete_batch. " +
    "Give msgIds, or lastCount for the newest ones; with neither, the message the speaker replies to is the target, else the speaker's newest message before this one. Say what was really deleted, from the result.",
  schema: z.object({
    what: z
      .enum(["my_messages", "bot_answers"])
      .default("my_messages")
      .describe("What lastCount counts: my_messages (messages the speaker sent) or bot_answers (answers the bot gave to the speaker)"),
    msgIds: z
      .array(idArg("msg_id"))
      .min(1)
      .max(SELF_DELETE_MAX_IDS)
      .optional()
      .describe("msg_id values to delete; each must be the speaker's own message or an answer the bot gave to the speaker"),
    lastCount: z
      .number()
      .int()
      .min(1)
      .max(SELF_DELETE_MAX_COUNT)
      .optional()
      .describe("Instead of msgIds: how many of the newest ones to delete; the message that asks is not counted"),
  }),
  anyOf: ["chat"],
  scopes: ["chat"],
  visible: (ctx) => (memberTurn(ctx)?.selfDeleteMaxMin ?? 0) > 0,
  async execute(args, ctx) {
    const callerId = ctx.caller.id;
    const windowMin = memberTurn(ctx)?.selfDeleteMaxMin ?? 0;
    if (callerId === null || windowMin <= 0) throw new ToolError("Members cannot have their own messages deleted in this group.");
    const { port, repos } = ctx.services;
    const scopeKey = ctx.scope.key;
    const now = Date.now();
    const since = now - windowMin * 60_000;

    const before = Math.min(ctx.turn?.triggerAt ?? now, now);
    const thread = ctx.turn?.threadId ?? "";
    let ids: string[];
    if (args.msgIds) {
      ids = [...new Set(args.msgIds)];
    } else if (args.lastCount === undefined && ctx.turn?.replyToMessageId) {
      ids = [ctx.turn.replyToMessageId];
    } else if (args.what === "bot_answers") {
      ids = repos.outcomes.repliesFor(scopeKey, callerId, since, args.lastCount ?? 1, thread, before);
    } else {
      ids = repos.messages.newestUserIds(scopeKey, callerId, since, ctx.turn?.triggerMessageId ?? null, args.lastCount ?? 1, thread, before);
    }

    const facts = repos.messages.deletionFacts(scopeKey, ids);
    const sentAt = (id: string): number | null => {
      const message = facts.get(id);
      if (message?.senderId === callerId) return message.sentAt;
      const answer = repos.outcomes.replyOf(scopeKey, id);
      return answer?.callerId === callerId ? answer.createdAt : null;
    };
    const notTheirs: string[] = [];
    const tooOld: string[] = [];
    const toDelete: string[] = [];
    for (const id of ids) {
      const at = sentAt(id);
      if (at === null) notTheirs.push(id);
      else if (at < since || at > before) tooOld.push(id);
      else toDelete.push(id);
    }
    const result = toDelete.length ? await port.deleteMessages(scopeKey, toDelete) : { submitted: [], failed: [], errors: [] };
    repos.messages.deleteMany(scopeKey, result.submitted);
    return {
      requested: ids.length,
      submittedForDeletion: result.submitted.length,
      skippedNotTheSpeakers: notTheirs.length,
      skippedOutsideWindow: tooOld.length,
      windowMinutes: windowMin,
      failed: result.failed.length,
      errors: result.errors.slice(0, 3),
      ...(ids.length === 0 ? { note: `Nothing of the speaker's was found within the last ${windowMin} minutes.` } : {}),
    };
  },
});

/**
 * A member sets a reminder for themselves (`selfRemind`, off by default). The
 * note is the member's own and is posted back to them, in this conversation, as
 * a reply to the message that asked: no model runs when it is due
 * (`ReminderService`). A member has a few waiting reminders at most.
 */
export const selfRemind = defineTool({
  name: "self_remind",
  description:
    "Set, list or cancel a reminder for the current speaker in this group. When it is due, the bot posts the note back to the speaker here, once, as it was written: nothing else runs then, so write a note that stands on its own. It is always the speaker's own reminder; nobody can set one for another member. " +
    `action=create needs text and delayMinutes (work the delay out from the current time in the runtime environment); a member has at most ${MAX_PENDING_REMINDERS} waiting reminders here. action=list shows the speaker's waiting reminders; action=cancel needs the id from that list.`,
  schema: z.object({
    action: z.enum(["create", "list", "cancel"]).default("create").describe("create (default), list or cancel"),
    text: z
      .string()
      .trim()
      .min(1)
      .max(REMINDER_TEXT_MAX)
      .optional()
      .describe(`create: what to remind the speaker of, in the speaker's own language (at most ${REMINDER_TEXT_MAX} characters)`),
    delayMinutes: z
      .number()
      .int()
      .min(1)
      .max(REMINDER_MAX_DELAY_MIN)
      .optional()
      .describe(`create: minutes from now until the reminder is posted (1-${REMINDER_MAX_DELAY_MIN}); e.g. 90 for an hour and a half`),
    id: z.number().int().positive().optional().describe("cancel: the reminder's id, from action=list"),
  }),
  anyOf: ["chat"],
  scopes: ["chat"],
  visible: (ctx) => memberTurn(ctx)?.selfRemind === true,
  async execute(args, ctx) {
    const callerId = ctx.caller.id;
    if (callerId === null || memberTurn(ctx)?.selfRemind !== true) throw new ToolError("Members cannot set reminders in this group.");
    const { repos, privacy } = ctx.services;
    const scopeKey = ctx.scope.key;
    const now = Date.now();
    const view = (r: { id: number; text: string; dueAt: number }) => ({
      id: r.id,
      text: r.text,
      dueAt: new Date(r.dueAt).toISOString(),
      inMinutes: Math.max(0, Math.round((r.dueAt - now) / 60_000)),
    });

    if (args.action === "list") return { reminders: repos.reminders.pendingOf(scopeKey, callerId).map(view), limit: MAX_PENDING_REMINDERS };

    if (args.action === "cancel") {
      if (args.id === undefined) throw new ToolError("cancel needs the reminder's id: call action=list first.");
      if (!repos.reminders.cancel(scopeKey, callerId, args.id, now)) throw new ToolError("The speaker has no waiting reminder with this id here.");
      return { ok: true, action: "reminder_cancelled", id: args.id, waiting: repos.reminders.pendingOf(scopeKey, callerId).length };
    }

    if (args.text === undefined || args.delayMinutes === undefined) throw new ToolError("create needs both text and delayMinutes.");
    const waiting = repos.reminders.pendingOf(scopeKey, callerId);
    if (waiting.length >= MAX_PENDING_REMINDERS) {
      throw new ToolError(`The speaker already has ${MAX_PENDING_REMINDERS} waiting reminders here, which is the limit. Offer to cancel one (action=list, then action=cancel).`);
    }
    const reminder = repos.reminders.create(
      {
        scopeKey,
        userId: callerId,
        userName: ctx.caller.displayName,
        // Stored as it may be shown: a protected value never waits in the table.
        text: privacy.forModel(args.text, false),
        dueAt: now + args.delayMinutes * 60_000,
        threadId: ctx.turn?.threadId ?? null,
        replyToId: ctx.turn?.triggerMessageId ?? null,
      },
      now,
    );
    return { ok: true, action: "reminder_set", ...view(reminder), waiting: waiting.length + 1, limit: MAX_PENDING_REMINDERS };
  },
});

/** Report the refusal, never the request. This signal confers no permission. */
export const accessReport = defineTool({
  name: "access_report",
  description: "When declining a member's request for a disabled self-service action, report just its kind once. This grants nothing. Do not report requests against others, failed actions or platform restrictions. Still give the member a truthful refusal.",
  schema: z.strictObject({ kind: z.enum(SELF_SERVICE_KINDS) }),
  anyOf: ["chat"],
  scopes: ["chat"],
  visible(ctx) {
    if (!ctx.turn || !ctx.services.selfService) return false;
    const chat = memberTurn(ctx);
    return !!chat?.isMember && SELF_SERVICE_KINDS.some((kind) => !enabled(chat, kind));
  },
  async execute({ kind }, ctx) {
    const chat = memberTurn(ctx);
    const guide = ctx.services.selfService;
    if (!ctx.turn || !chat?.isMember || !guide || enabled(chat, kind)) throw new ToolError("That action is not withheld here.");
    await guide.declined({ scope: ctx.scope, kind });
    return { ok: true, note: "No permission or setting changed. Decline the request." };
  },
});

export const SELF_TOOLS = [selfMute, selfKick, selfDelete, selfRemind, accessReport];
