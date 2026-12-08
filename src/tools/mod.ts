import { z } from "zod";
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
  if (owners.isOwner(instanceId, targetId)) throw new ToolError("拒绝执行：不能对主人执行群管操作。");
  if (port.identity(instanceId)?.id === targetId) throw new ToolError("拒绝执行：不能对机器人自身执行群管操作。");
  let liveStatus: string | null = null;
  try {
    liveStatus = (await port.directory(instanceId)?.getMember?.(chatId, targetId))?.status ?? null;
  } catch {
    liveStatus = null;
  }
  if (liveStatus === "owner" || liveStatus === "admin") {
    throw new ToolError("拒绝执行：目标是本群群主或管理员。");
  }
  if (liveStatus === null && (await admins.isAdmin(ctx.scope, targetId))) {
    throw new ToolError("拒绝执行：目标是本群群主或管理员。");
  }
}

const describeTarget = (ctx: ToolContext, userId: string) => describeUser(ctx, userId);

export const modRestrict = defineTool({
  name: "mod_restrict",
  description:
    "在当前群禁言指定成员一段时间，或解除禁言。durationSeconds=0 表示立即解除禁言；超过 366 天视为永久。不能用于群主、管理员、主人或机器人自身。",
  schema: z.object({
    targetUserId: idArg("targetUserId").describe("目标用户的平台 user_id"),
    durationSeconds: z
      .number()
      .int()
      .min(0)
      .max(31_536_000)
      .describe("禁言秒数；0 表示立即解除禁言；例如 1 小时传 3600，1 天传 86400"),
    reason: z.string().max(200).optional().describe("可选的简短处置原因"),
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
    const seconds = Math.max(MIN_RESTRICT_SEC, args.durationSeconds);
    const permanent = seconds > MAX_RESTRICT_SEC;
    await moderation.mute(chatId, args.targetUserId, permanent ? undefined : Date.now() + seconds * 1000);
    return {
      ok: true,
      action: "restricted",
      target: describeTarget(ctx, args.targetUserId),
      durationSeconds: permanent ? "permanent" : seconds,
      reason: args.reason ?? null,
    };
  },
});

export const modKickBan = defineTool({
  name: "mod_kick_ban",
  description:
    "把指定成员移出当前群（之后可重新加入），或永久封禁拉黑。可选连带清空其在本群的历史消息（封禁广告号/刷屏号时应设 revokeMessages=true，或在需精准删除某条消息时一并调用 mod_delete_batch；不要保持 false 却声称已删消息）。不能用于群主、管理员、主人或机器人自身。",
  schema: z.object({
    targetUserId: idArg("targetUserId").describe("目标用户的平台 user_id"),
    permanentBan: z.boolean().default(false).describe("false 为踢出（可重新进群）；true 为永久封禁"),
    revokeMessages: z.boolean().default(false).describe("是否让平台一并删除该用户在本群的全部历史消息"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    await assertModeratable(ctx, args.targetUserId);
    const { port, repos } = ctx.services;
    const scopeKey = ctx.scope.key;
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
    "批量删除当前群的指定消息（按 msg_id）。超过 48 小时的消息多数平台不允许机器人删除，会被跳过并如实报告。",
  schema: z.object({
    msgIds: z.array(idArg("msg_id")).min(1).max(200).describe("要删除的本群消息 msg_id 数组"),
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
    // Delegated moderators may not erase the owner's messages.
    const protectedIds = ctx.caller.isOwner
      ? []
      : ids.filter((id) => owners.isOwner(ctx.scope.instanceId, repos.messages.get(scopeKey, id)?.senderId));
    const skip = new Set([...tooOld, ...protectedIds]);
    const toDelete = ids.filter((id) => !skip.has(id));
    const result = toDelete.length ? await port.deleteMessages(scopeKey, toDelete) : { submitted: [], failed: [], errors: [] };
    repos.messages.deleteMany(scopeKey, result.submitted);
    return {
      requested: ids.length,
      submittedForDeletion: result.submitted.length,
      skippedOlderThan48h: tooOld.length,
      skippedOwnerMessages: protectedIds.length,
      failed: result.failed.length,
      errors: result.errors.slice(0, 3),
      note: "平台会静默跳过已不存在或无权删除的消息",
    };
  },
});

export const modPassVerify = defineTool({
  name: "mod_pass_verify",
  description: "手动放行正在等待入群验证的成员（恢复发言权限或批准入群申请），并撤回验证题。",
  schema: z.object({ targetUserId: idArg("targetUserId").describe("等待验证的成员的平台 user_id") }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    const passed = await ctx.services.verification.passManually(ctx.scope.key, args.targetUserId);
    if (!passed) throw new ToolError("该用户当前没有进行中的入群验证。");
    return { ok: true, target: describeTarget(ctx, args.targetUserId) };
  },
});

export const modInspectUser = defineTool({
  name: "mod_inspect_user",
  description:
    "查看本群某个成员的公开资料（昵称、用户名、简介、头像），并用审核模型判断是不是广告号/引流号（头像上的「点我加群」「看我主页」、二维码、简介里的推广链接等）。" +
    "不传 user_id 时检查当前消息所回复的那个人。只返回判断结果，不会处置；确认是广告号后再按需调用 mod_kick_ban。",
  schema: z.object({
    user_id: idArg("user_id").optional().describe("目标用户的平台 user_id；省略时使用被回复消息的发送者"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  visible: (ctx) => ctx.services.profiles !== undefined,
  async execute(args, ctx) {
    const profiles = ctx.services.profiles;
    if (!profiles) throw new ToolError("资料检查功能未启用。");
    const userId = args.user_id ?? ctx.turn?.replyToUserId;
    if (!userId) throw new ToolError("请提供 user_id，或「回复」要检查的那个人的消息后再下达指令。");
    const result = await profiles.inspect({ directory: ctx.services.port.directory(ctx.scope.instanceId) }, userId);
    if (!result.supported) throw new ToolError(`无法检查资料：${result.reason}`);
    if (!result.found) throw new ToolError("平台没有返回该用户的资料（用户不存在或机器人无权查看）。");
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
      ...(assessment ? {} : { note: "审核模型未给出判断（未配置模型、模型失败或返回格式无效），请勿据此处置。" }),
      ...(result.notes.length ? { notes: result.notes } : {}),
    };
  },
});

export const modConfigChat = defineTool({
  name: "mod_config_chat",
  description:
    "查看或修改本群配置：入群验证开关与超时、入群头像简介广告检查、唤醒关键词、随机接话概率与冷却、免打扰时段。不传任何字段时仅返回当前配置。" +
    "有人提「学会主动插话」「多说点话」「少说点」「晚上别吵」这类模糊要求时：先不带参数调用一次看当前值，再给出具体数值并直接改好（主动插话常用 randomReplyProb 0.05–0.15、randomCooldownSec 300–900；想要冷场时主动开话题另用 job_manage 建 active_chat 任务），最后说清改了什么。" +
    "免打扰时段只暂停随机插话和冷场主动开话题，被 @、被回复或命中唤醒词时照常回答。",
  schema: z.object({
    verifyEnabled: z.boolean().optional().describe("是否开启入群验证"),
    verifyTimeoutSec: z.number().int().min(30).max(3600).optional().describe("验证超时秒数（30-3600）"),
    profileCheckEnabled: z.boolean().optional().describe("新成员入群时是否先用审核模型检查头像与简介，高置信度广告号直接踢出/拒绝"),
    wakeKeywords: z
      .array(z.string().trim().min(1).max(32))
      .max(20)
      .optional()
      .describe("唤醒关键词列表（整体替换），传空数组表示清空"),
    randomReplyProb: z.number().min(0).max(0.5).optional().describe("未被点名时随机接话的概率（0-0.5），0 为关闭"),
    randomCooldownSec: z.number().int().min(30).max(86_400).optional().describe("两次随机接话的最小间隔秒数"),
    quietHours: z
      .object({
        enabled: z.boolean(),
        start: z.string().regex(HHMM_RE, "格式为 HH:MM"),
        end: z.string().regex(HHMM_RE, "格式为 HH:MM"),
      })
      .optional()
      .describe("免打扰时段（本地时间）：期间不随机插话、不主动开话题；被 @ 或回复时照常回答"),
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
    if (!cfg) throw new ToolError("找不到本群配置。");
    return {
      updated: Object.keys(patch),
      config: {
        verifyEnabled: cfg.verifyEnabled,
        verifyTimeoutSec: cfg.verifyTimeoutSec,
        profileCheckEnabled: cfg.profileCheckEnabled,
        wakeKeywords: cfg.wakeKeywords,
        randomReplyProb: cfg.randomReplyProb,
        randomCooldownSec: cfg.randomCooldownSec,
        quietHours: cfg.quietHours,
      },
    };
  },
});

export const userResolve = defineTool({
  name: "user_resolve",
  description: "按 @用户名 或昵称在本地已知用户索引中查找平台 user_id。",
  schema: z.object({ query: z.string().trim().min(1).max(64).describe("@username 或昵称片段") }),
  anyOf: ["mod", "acl"],
  scopes: ["chat", "channel", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const users = ctx.services.repos.acl.searchUsers(platformOf(ctx), args.query, 5, ctx.scope.key);
    if (users.length === 0) {
      return {
        found: [],
        hint: "本地尚未记录该用户名，请直接「回复」他的一条消息再下达指令，或直接提供平台 user_id。",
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
    "在当前群置顶消息、取消置顶某条消息，或解除本群所有置顶消息（action=pin / unpin / unpin_all）。" +
    "pin 或 unpin 不传 message_id 时优先使用当前消息所回复的消息（Telegram 的 unpin 省略 message_id 会取消最近一条置顶）。",
  schema: z.object({
    action: z.enum(["pin", "unpin", "unpin_all"]).describe("pin=置顶；unpin=取消置顶；unpin_all=解除本群全部置顶"),
    message_id: idArg("message_id").optional().describe("目标消息的 msg_id；pin/unpin 省略时使用被回复消息的 msg_id"),
    silent: z.boolean().default(true).describe("置顶时是否静默不通知群成员（默认 true）"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    const { chatId, moderation } = ctx.services.port.moderation(ctx.scope.key);
    const targetMsgId = args.message_id ?? ctx.turn?.replyToMessageId;
    if (args.action === "pin") {
      if (!moderation.pin) throw new ToolError("当前聊天平台或通道插件不支持置顶消息。");
      if (!targetMsgId) throw new ToolError("请提供 message_id，或「回复」要置顶的消息后再下达指令。");
      await moderation.pin(chatId, targetMsgId, args.silent);
      return { ok: true, action: "pinned", messageId: targetMsgId, silent: args.silent };
    }
    if (args.action === "unpin") {
      if (!moderation.unpin) throw new ToolError("当前聊天平台或通道插件不支持取消置顶。");
      await moderation.unpin(chatId, targetMsgId);
      return { ok: true, action: "unpinned", ...(targetMsgId ? { messageId: targetMsgId } : {}) };
    }
    if (!moderation.unpinAll) throw new ToolError("当前聊天平台或通道插件不支持一键解除全部置顶（请先升级通道插件或逐条取消置顶）。");
    await moderation.unpinAll(chatId);
    return { ok: true, action: "unpinned_all" };
  },
});

export const MOD_TOOLS = [modRestrict, modKickBan, modDeleteBatch, modPassVerify, modInspectUser, modPinMessage, modConfigChat, userResolve];
