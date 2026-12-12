import { z } from "zod";
import { ENGAGEMENT_MODES, FOLLOWUP_WINDOW_MAX_SEC, FOLLOWUP_WINDOW_MIN_SEC, SELF_MUTE_LIMIT_SEC, STREAMING_MODES } from "../db/repo/settings";
import { LOCALES } from "../i18n";
import { HHMM_RE } from "../util/time";
import { describeUser, platformOf } from "./resolve";
import { defineTool, idArg, ToolError, type ToolContext } from "./types";

/** Shorter restrictions are rounded up; longer ones are permanent on most platforms. */
const MIN_RESTRICT_SEC = 30;
const MAX_RESTRICT_SEC = 366 * 86_400;
/** Most platforms only let a bot delete recent messages. */
const DELETE_WINDOW_MS = 48 * 3_600_000;

/**
 * Hard target protection (§6.4): never act on an owner, the bot itself or an
 * administrator of the current group. The live member status wins over the
 * 5 minute admin cache.
 */
async function assertModeratable(ctx: ToolContext, targetId: string): Promise<void> {
  const { owners, port, admins } = ctx.services;
  const { instanceId, chatId } = ctx.scope;
  if (owners.isOwner(instanceId, targetId)) throw new ToolError("Refused: moderation actions cannot target the owner.");
  if (port.identity(instanceId)?.id === targetId) throw new ToolError("Refused: moderation actions cannot target the bot itself.");
  let liveStatus: string | null = null;
  try {
    liveStatus = (await port.directory(instanceId)?.getMember?.(chatId, targetId))?.status ?? null;
  } catch {
    liveStatus = null;
  }
  if (liveStatus === "owner" || liveStatus === "admin") {
    throw new ToolError("Refused: the target is this group's creator or an admin.");
  }
  if (liveStatus === null && (await admins.isAdmin(ctx.scope, targetId))) {
    throw new ToolError("Refused: the target is this group's creator or an admin.");
  }
}

const describeTarget = (ctx: ToolContext, userId: string) => describeUser(ctx, userId);

export const modRestrict = defineTool({
  name: "mod_restrict",
  description:
    "Mute a member in the current group for a while, or unmute them. durationSeconds=0 unmutes at once; more than 366 days counts as permanent. Cannot target the group creator, admins, the owner or the bot itself.",
  schema: z.object({
    targetUserId: idArg("targetUserId").describe("Platform user_id of the target user"),
    durationSeconds: z
      .number()
      .int()
      .min(0)
      .max(31_536_000)
      .describe("Mute duration in seconds; 0 unmutes at once; e.g. 3600 for 1 hour, 86400 for 1 day"),
    reason: z.string().max(200).optional().describe("Optional short reason for the action"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    await assertModeratable(ctx, args.targetUserId);
    const { chatId, moderation } = ctx.services.port.moderation(ctx.scope.key);
    if (args.durationSeconds === 0) {
      await moderation.unmute(chatId, args.targetUserId);
      return { ok: true, action: "unrestricted", target: describeTarget(ctx, args.targetUserId) };
    }
    // A grant may bound how long its holder mutes (AD-2): the bound is read from the rules now and applied here.
    const bound = await ctx.services.auth.boundFor(ctx.caller.id, ctx.scope, "mod_restrict", "maxMuteSec");
    const asked = Math.max(MIN_RESTRICT_SEC, args.durationSeconds);
    const shortened = bound !== null && asked > bound;
    const seconds = shortened ? Math.max(MIN_RESTRICT_SEC, bound) : asked;
    const permanent = seconds > MAX_RESTRICT_SEC;
    await moderation.mute(chatId, args.targetUserId, permanent ? undefined : Date.now() + seconds * 1000);
    return {
      ok: true,
      action: "restricted",
      target: describeTarget(ctx, args.targetUserId),
      durationSeconds: permanent ? "permanent" : seconds,
      ...(shortened ? { shortenedToGrantLimit: true, grantLimitSeconds: bound, note: "The caller's permission allows no longer mute: say how long the mute really is." } : {}),
      reason: args.reason ?? null,
    };
  },
});

/** The limit a group set for `self_mute`; 0 where members may not mute themselves. */
const selfMuteLimit = (ctx: ToolContext): number =>
  ctx.scope.type === "chat" ? ctx.services.repos.settings.getChat(ctx.scope.key)?.selfMuteMaxSec ?? 0 : 0;

/**
 * A member mutes themselves. The target is the trusted speaker of the turn and
 * nothing else: the tool takes no user argument, so it cannot be turned on
 * another member. It needs no `mod`; the group switches it on with a limit
 * (`selfMuteMaxSec`, off by default). It is offered only in the turn of the
 * member's own message, never to a job, a goal or a background task.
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
  visible: (ctx) => ctx.caller.id !== null && !ctx.job && !ctx.goalId && !ctx.backgroundTaskId && selfMuteLimit(ctx) > 0,
  async execute(args, ctx) {
    const callerId = ctx.caller.id;
    const limit = selfMuteLimit(ctx);
    if (callerId === null || limit <= 0) throw new ToolError("Members cannot mute themselves in this group.");
    // The same protection as for any target; worded for the speaker, who is the one asking.
    try {
      await assertModeratable(ctx, callerId);
    } catch (err) {
      if (err instanceof ToolError) throw new ToolError("Refused: the speaker is the bot's owner or this group's creator or an admin, and those are never muted.");
      throw err;
    }
    const seconds = Math.max(MIN_RESTRICT_SEC, Math.min(args.durationSeconds, limit));
    const { chatId, moderation } = ctx.services.port.moderation(ctx.scope.key);
    await moderation.mute(chatId, callerId, Date.now() + seconds * 1000);
    return {
      ok: true,
      action: "self_muted",
      target: describeTarget(ctx, callerId),
      durationSeconds: seconds,
      ...(seconds < args.durationSeconds ? { shortenedToGroupLimit: true, groupLimitSeconds: limit } : {}),
    };
  },
});

export const modKickBan = defineTool({
  name: "mod_kick_ban",
  description:
    "Remove a member from the current group (they can rejoin later), or ban them permanently. Optionally also clear their message history in this group (when banning a spam or flooding account, set revokeMessages=true, or also call mod_delete_batch when specific messages must be deleted; never leave it false and then claim messages were deleted). Cannot target the group creator, admins, the owner or the bot itself.",
  schema: z.object({
    targetUserId: idArg("targetUserId").describe("Platform user_id of the target user"),
    permanentBan: z.boolean().default(false).describe("false kicks (they can rejoin); true bans permanently"),
    revokeMessages: z.boolean().default(false).describe("Whether the platform also deletes all of this user's past messages in this group"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    await assertModeratable(ctx, args.targetUserId);
    const { port, repos } = ctx.services;
    const scopeKey = ctx.scope.key;
    // A grant that lets its holder delete only recent messages does not let them clear a member's history (AD-2).
    if (args.revokeMessages && (await ctx.services.auth.boundFor(ctx.caller.id, ctx.scope, "mod_kick_ban", "deleteWindowMin")) !== null) {
      throw new ToolError("Refused: the caller's permission covers only recent messages, so a member's whole message history cannot be cleared. Remove or ban the member with revokeMessages=false.");
    }
    const { chatId, moderation } = port.moderation(scopeKey);
    if (!args.permanentBan && !args.revokeMessages) {
      await moderation.kick(chatId, args.targetUserId);
    } else {
      await moderation.ban(chatId, args.targetUserId, { revokeMessages: args.revokeMessages });
      if (!args.permanentBan) await moderation.unban(chatId, args.targetUserId);
    }
    if (args.revokeMessages) {
      repos.messages.deleteMany(scopeKey, repos.messages.userMessageIdsSince(scopeKey, args.targetUserId, 0));
    }
    return {
      ok: true,
      action: args.permanentBan ? "banned" : "kicked",
      target: describeTarget(ctx, args.targetUserId),
      revokedMessages: args.revokeMessages,
    };
  },
});

export const modDeleteBatch = defineTool({
  name: "mod_delete_batch",
  description:
    "Delete specific messages in the current group in bulk (by msg_id). Most platforms do not let a bot delete messages older than 48 hours; those are skipped and reported as such.",
  schema: z.object({
    msgIds: z.array(idArg("msg_id")).min(1).max(200).describe("Array of msg_id values of this group's messages to delete"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    const { port, repos, owners } = ctx.services;
    const scopeKey = ctx.scope.key;
    const ids = [...new Set(args.msgIds)];
    const known = repos.messages.createdAtOf(scopeKey, ids);
    const now = Date.now();
    const tooOld = ids.filter((id) => {
      const at = known.get(id);
      return at !== undefined && now - at > DELETE_WINDOW_MS;
    });
    // A grant may cover only recent messages (AD-2). A message whose age is unknown is not covered.
    const windowMin = await ctx.services.auth.boundFor(ctx.caller.id, ctx.scope, "mod_delete_batch", "deleteWindowMin");
    const outsideGrant = windowMin === null ? [] : ids.filter((id) => {
      const at = known.get(id);
      return !tooOld.includes(id) && (at === undefined || now - at > windowMin * 60_000);
    });
    // Delegated moderators may not erase the owner's messages.
    const protectedIds = ctx.caller.isOwner
      ? []
      : ids.filter((id) => owners.isOwner(ctx.scope.instanceId, repos.messages.get(scopeKey, id)?.senderId));
    const skip = new Set([...tooOld, ...outsideGrant, ...protectedIds]);
    const toDelete = ids.filter((id) => !skip.has(id));
    const result = toDelete.length ? await port.deleteMessages(scopeKey, toDelete) : { submitted: [], failed: [], errors: [] };
    repos.messages.deleteMany(scopeKey, result.submitted);
    return {
      requested: ids.length,
      submittedForDeletion: result.submitted.length,
      skippedOlderThan48h: tooOld.length,
      ...(windowMin === null ? {} : { skippedOutsideGrantWindow: outsideGrant.length, grantWindowMinutes: windowMin }),
      skippedOwnerMessages: protectedIds.length,
      failed: result.failed.length,
      errors: result.errors.slice(0, 3),
      note: "The platform silently skips messages that no longer exist or that the bot may not delete",
    };
  },
});

export const modPassVerify = defineTool({
  name: "mod_pass_verify",
  description: "Manually pass a member who is waiting for join verification (restore their right to post or approve their join request) and withdraw the verification question.",
  schema: z.object({ targetUserId: idArg("targetUserId").describe("Platform user_id of the member waiting for verification") }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    const passed = await ctx.services.verification.passManually(ctx.scope.key, args.targetUserId);
    if (!passed) throw new ToolError("This user has no join verification in progress.");
    return { ok: true, target: describeTarget(ctx, args.targetUserId) };
  },
});

export const modInspectUser = defineTool({
  name: "mod_inspect_user",
  readOnly: true,
  description:
    "View a group member's public profile (nickname, username, bio, avatar) and have the review model judge whether it is a spam/promotion account (\"click to join my group\" or \"check my profile\" on the avatar, QR codes, promotional links in the bio, etc.). " +
    "Without user_id it checks the person the current message replies to. It only returns the verdict and takes no action; once an account is confirmed as spam, call mod_kick_ban if needed.",
  schema: z.object({
    user_id: idArg("user_id").optional().describe("Platform user_id of the target user; when omitted, the sender of the replied-to message"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  visible: (ctx) => ctx.services.profiles !== undefined,
  async execute(args, ctx) {
    const profiles = ctx.services.profiles;
    if (!profiles) throw new ToolError("The profile check is not enabled.");
    const userId = args.user_id ?? ctx.turn?.replyToUserId;
    if (!userId) throw new ToolError("Provide user_id, or give the instruction as a reply to a message from the person to check.");
    const result = await profiles.inspect({ directory: ctx.services.port.directory(ctx.scope.instanceId) }, userId);
    if (!result.supported) throw new ToolError(`Cannot check the profile: ${result.reason}`);
    if (!result.found) throw new ToolError("The platform returned no profile for this user (the user does not exist or the bot may not view it).");
    const { profile, assessment } = result;
    return {
      userId: profile.userId,
      displayName: profile.displayName,
      username: profile.username,
      bio: profile.bio,
      hasAvatar: profile.hasAvatar,
      avatarInspected: result.avatarInspected,
      spam: assessment?.spam ?? null,
      confidence: assessment?.confidence ?? null,
      signals: assessment?.signals ?? [],
      summary: assessment?.summary ?? null,
      ...(assessment ? {} : { note: "The review model gave no verdict (no model configured, the model failed, or it returned an invalid format). Do not take action based on this." }),
      ...(result.notes.length ? { notes: result.notes } : {}),
    };
  },
});

export const modConfigChat = defineTool({
  name: "mod_config_chat",
  description:
    "View or change this group's settings: join verification on/off and timeout, the avatar/bio spam check on join, wake keywords, whether a member's next messages after an answer count as addressed to the bot (engagement), random reply probability and cooldown, quiet hours, the language of the bot's own notices, whether answers are shown while they are written, and whether members may have the bot mute them at their own request. With no fields it only returns the current settings. " +
    "When someone makes a vague request like \"learn to chime in\", \"talk more\", \"talk less\" or \"keep it down at night\": first call it once without arguments to see the current values, then pick concrete values and apply them directly (for chiming in, randomReplyProb 0.05–0.15 and randomCooldownSec 300–900 are typical; for starting topics when the group goes quiet, create an active_chat job with job_manage instead), and finally say exactly what you changed. " +
    "Quiet hours only pause random replies and proactive topics; when @-mentioned, replied to, or a wake keyword matches, the bot answers as usual.",
  schema: z.object({
    verifyEnabled: z.boolean().optional().describe("Whether join verification is on"),
    verifyTimeoutSec: z.number().int().min(30).max(3600).optional().describe("Verification timeout in seconds (30-3600)"),
    profileCheckEnabled: z.boolean().optional().describe("Whether new members' avatar and bio are checked by the review model on join; high-confidence spam accounts are kicked/rejected at once"),
    wakeKeywords: z
      .array(z.string().trim().min(1).max(32))
      .max(20)
      .optional()
      .describe("List of wake keywords (replaces the whole list); an empty array clears it"),
    engagement: z
      .enum(ENGAGEMENT_MODES)
      .optional()
      .describe("followup (default): after an answer, the same member's next messages are answered without an @-mention for a short while; strict: only an @-mention, a reply to the bot or a wake keyword"),
    followupWindowSec: z
      .number()
      .int()
      .min(FOLLOWUP_WINDOW_MIN_SEC)
      .max(FOLLOWUP_WINDOW_MAX_SEC)
      .optional()
      .describe(`How long after an answer a follow-up still counts, in seconds (${FOLLOWUP_WINDOW_MIN_SEC}-${FOLLOWUP_WINDOW_MAX_SEC})`),
    randomReplyProb: z.number().min(0).max(0.5).optional().describe("Probability of a random reply when not addressed (0-0.5); 0 turns it off"),
    randomCooldownSec: z.number().int().min(30).max(86_400).optional().describe("Minimum seconds between two random replies"),
    quietHours: z
      .object({
        enabled: z.boolean(),
        start: z.string().regex(HHMM_RE, "Format is HH:MM"),
        end: z.string().regex(HHMM_RE, "Format is HH:MM"),
      })
      .optional()
      .describe("Quiet hours (local time): no random replies and no proactive topics during them; @-mentions and replies are answered as usual"),
    locale: z
      .enum(LOCALES)
      .nullable()
      .optional()
      .describe("Language of the bot's own notices in this group (status lines, verification, error notices); null follows the default. It does not change the language of answers."),
    streaming: z.enum(STREAMING_MODES).optional().describe("auto (default): an answer is shown while it is written where the platform allows it; off: only the finished answer is sent"),
    selfMuteMaxSec: z
      .number()
      .int()
      .min(0)
      .max(SELF_MUTE_LIMIT_SEC)
      .optional()
      .describe(
        `Lets every member who may talk to the bot ask it to mute themselves (self_mute, e.g. a "mute me" game), without giving anyone the mod capability: the longest such mute in seconds (30-${SELF_MUTE_LIMIT_SEC}). 0 (default) turns it off. A member can only ever mute themselves this way, never someone else.`,
      ),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const patch = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    const cfg =
      Object.keys(patch).length > 0
        ? repos.settings.updateChatConfig(ctx.scope.key, patch)
        : repos.settings.getChat(ctx.scope.key);
    if (!cfg) throw new ToolError("This group's settings were not found.");
    return {
      updated: Object.keys(patch),
      config: {
        verifyEnabled: cfg.verifyEnabled,
        verifyTimeoutSec: cfg.verifyTimeoutSec,
        profileCheckEnabled: cfg.profileCheckEnabled,
        wakeKeywords: cfg.wakeKeywords,
        engagement: cfg.engagement,
        followupWindowSec: cfg.followupWindowSec,
        randomReplyProb: cfg.randomReplyProb,
        randomCooldownSec: cfg.randomCooldownSec,
        quietHours: cfg.quietHours,
        locale: cfg.locale,
        streaming: cfg.streaming,
        selfMuteMaxSec: cfg.selfMuteMaxSec,
      },
    };
  },
});

export const userResolve = defineTool({
  name: "user_resolve",
  readOnly: true,
  description: "Look up a platform user_id by @username or nickname in the local index of known users.",
  schema: z.object({ query: z.string().trim().min(1).max(64).describe("@username or part of a nickname") }),
  anyOf: ["mod", "acl"],
  scopes: ["chat", "channel", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const users = ctx.services.repos.acl.searchUsers(platformOf(ctx), args.query, 5, ctx.scope.key);
    if (users.length === 0) {
      return {
        found: [],
        hint: "This username is not recorded locally yet. Give the instruction as a reply to one of their messages, or provide the platform user_id directly.",
      };
    }
    return {
      found: users.map((u) => ({
        userId: u.userId,
        username: u.username,
        displayName: u.displayName,
        isBot: u.isBot,
        seenInThisChat: u.lastSeenScope === ctx.scope.key,
      })),
    };
  },
});

export const modPinMessage = defineTool({
  name: "mod_pin_message",
  description:
    "Pin a message in the current group, unpin a message, or unpin all of this group's pinned messages (action=pin / unpin / unpin_all). " +
    "For pin or unpin without message_id, the message the current message replies to is used first (on Telegram, unpin without message_id unpins the most recent pinned message).",
  schema: z.object({
    action: z.enum(["pin", "unpin", "unpin_all"]).describe("pin=pin; unpin=unpin; unpin_all=unpin every pinned message in this group"),
    message_id: idArg("message_id").optional().describe("msg_id of the target message; for pin/unpin, the replied-to message's msg_id when omitted"),
    silent: z.boolean().default(true).describe("Whether to pin silently without notifying members (default true)"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    const { chatId, moderation } = ctx.services.port.moderation(ctx.scope.key);
    const targetMsgId = args.message_id ?? ctx.turn?.replyToMessageId;
    if (args.action === "pin") {
      if (!moderation.pin) throw new ToolError("The current chat platform or channel plugin does not support pinning messages.");
      if (!targetMsgId) throw new ToolError("Provide message_id, or give the instruction as a reply to the message to pin.");
      await moderation.pin(chatId, targetMsgId, args.silent);
      return { ok: true, action: "pinned", messageId: targetMsgId, silent: args.silent };
    }
    if (args.action === "unpin") {
      if (!moderation.unpin) throw new ToolError("The current chat platform or channel plugin does not support unpinning.");
      await moderation.unpin(chatId, targetMsgId);
      return { ok: true, action: "unpinned", ...(targetMsgId ? { messageId: targetMsgId } : {}) };
    }
    if (!moderation.unpinAll) throw new ToolError("The current chat platform or channel plugin does not support unpinning everything at once (upgrade the channel plugin first, or unpin messages one by one).");
    await moderation.unpinAll(chatId);
    return { ok: true, action: "unpinned_all" };
  },
});

export const MOD_TOOLS = [modRestrict, selfMute, modKickBan, modDeleteBatch, modPassVerify, modInspectUser, modPinMessage, modConfigChat, userResolve];
