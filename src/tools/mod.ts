import { z } from "zod";
import { BASIC_MEMBER, MUTED } from "../bot/verification";
import { HHMM_RE } from "../util/time";
import { defineTool, ToolError, type ToolContext } from "./types";

/** Telegram treats restrictions under 30 s or over 366 days as permanent. */
const MIN_RESTRICT_SEC = 30;
const MAX_RESTRICT_SEC = 366 * 86_400;
/** Bots may only delete messages younger than 48 hours. */
const DELETE_WINDOW_MS = 48 * 3_600_000;

const TgId = z.number().int().positive();

/**
 * Hard target protection (§6.4): never act on the owner, the bot itself or a
 * Telegram admin/creator of the current group. The live `getChatMember`
 * status wins over the 5 minute admin cache.
 */
async function assertModeratable(ctx: ToolContext, targetId: number): Promise<void> {
  const { ownerId, port, admins } = ctx.services;
  if (targetId === ownerId) throw new ToolError("拒绝执行：不能对主人执行群管操作。");
  if (targetId === port.identity.id) throw new ToolError("拒绝执行：不能对机器人自身执行群管操作。");
  let liveStatus: string | null = null;
  try {
    liveStatus = (await port.getChatMember(ctx.scope.chatId, targetId)).status;
  } catch {
    liveStatus = null;
  }
  if (liveStatus === "creator" || liveStatus === "administrator") {
    throw new ToolError("拒绝执行：目标是本群群主或管理员。");
  }
  if (liveStatus === null && (await admins.isAdmin(ctx.scope.chatId, targetId))) {
    throw new ToolError("拒绝执行：目标是本群群主或管理员。");
  }
}

function describeTarget(ctx: ToolContext, tgId: number): string {
  const u = ctx.services.repos.acl.getUser(tgId);
  return u ? `${u.displayName}${u.username ? ` (@${u.username})` : ""}` : `tg_id ${tgId}`;
}

export const modRestrict = defineTool({
  name: "mod_restrict",
  description:
    "在当前群禁言指定成员一段时间，或解除禁言。durationSeconds=0 表示立即解除禁言；超过 366 天视为永久。不能用于群主、管理员、主人或机器人自身。",
  schema: z.object({
    targetTgId: TgId.describe("目标用户的数字 Telegram ID"),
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
    await assertModeratable(ctx, args.targetTgId);
    const { port } = ctx.services;
    const chatId = ctx.scope.chatId;
    if (args.durationSeconds === 0) {
      const perms = (await port.getChat(chatId)).permissions ?? BASIC_MEMBER;
      await port.restrict(chatId, args.targetTgId, perms);
      return { ok: true, action: "unrestricted", target: describeTarget(ctx, args.targetTgId) };
    }
    const seconds = Math.max(MIN_RESTRICT_SEC, args.durationSeconds);
    const permanent = seconds > MAX_RESTRICT_SEC;
    const until = permanent ? undefined : Math.floor(Date.now() / 1000) + seconds;
    await port.restrict(chatId, args.targetTgId, MUTED, until);
    return {
      ok: true,
      action: "restricted",
      target: describeTarget(ctx, args.targetTgId),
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
    targetTgId: TgId.describe("目标用户的数字 Telegram ID"),
    permanentBan: z.boolean().default(false).describe("false 为踢出（可重新进群）；true 为永久封禁"),
    revokeMessages: z.boolean().default(false).describe("是否让 Telegram 一并删除该用户在本群的全部历史消息"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    await assertModeratable(ctx, args.targetTgId);
    const { port, repos } = ctx.services;
    const chatId = ctx.scope.chatId;
    await port.ban(chatId, args.targetTgId, { revokeMessages: args.revokeMessages });
    if (!args.permanentBan) await port.unban(chatId, args.targetTgId);
    if (args.revokeMessages) {
      repos.messages.deleteMany(chatId, repos.messages.userMessageIdsSince(chatId, args.targetTgId, 0));
    }
    return {
      ok: true,
      action: args.permanentBan ? "banned" : "kicked",
      target: describeTarget(ctx, args.targetTgId),
      revokedMessages: args.revokeMessages,
    };
  },
});

export const modDeleteBatch = defineTool({
  name: "mod_delete_batch",
  description:
    "批量删除当前群的指定消息（按 msg_id）。超过 48 小时的消息 Telegram 不允许机器人删除，会被跳过并如实报告。",
  schema: z.object({
    msgIds: z.array(z.number().int().positive()).min(1).max(200).describe("要删除的本群消息 msg_id 数组"),
  }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    const { port, repos, ownerId } = ctx.services;
    const chatId = ctx.scope.chatId;
    const ids = [...new Set(args.msgIds)];
    const known = repos.messages.createdAtOf(chatId, ids);
    const now = Date.now();
    const tooOld = ids.filter((id) => {
      const at = known.get(id);
      return at !== undefined && now - at > DELETE_WINDOW_MS;
    });
    // Delegated moderators may not erase the owner's messages.
    const protectedIds = ctx.caller.isOwner
      ? []
      : ids.filter((id) => repos.messages.get(chatId, id)?.senderId === ownerId);
    const skip = new Set([...tooOld, ...protectedIds]);
    const toDelete = ids.filter((id) => !skip.has(id));
    const result = toDelete.length ? await port.deleteMessages(chatId, toDelete) : { submitted: [], failed: [], errors: [] };
    repos.messages.deleteMany(chatId, result.submitted);
    return {
      requested: ids.length,
      submittedForDeletion: result.submitted.length,
      skippedOlderThan48h: tooOld.length,
      skippedOwnerMessages: protectedIds.length,
      failed: result.failed.length,
      errors: result.errors.slice(0, 3),
      note: "Telegram 会静默跳过已不存在或无权删除的消息",
    };
  },
});

export const modPassVerify = defineTool({
  name: "mod_pass_verify",
  description: "手动放行正在等待入群验证的成员（恢复发言权限或批准入群申请），并撤回验证题。",
  schema: z.object({ targetTgId: TgId.describe("等待验证的成员数字 Telegram ID") }),
  anyOf: ["mod"],
  scopes: ["chat"],
  phase: 1,
  async execute(args, ctx) {
    const passed = await ctx.services.verification.passManually(ctx.scope.chatId, args.targetTgId);
    if (!passed) throw new ToolError("该用户当前没有进行中的入群验证。");
    return { ok: true, target: describeTarget(ctx, args.targetTgId) };
  },
});

export const modConfigChat = defineTool({
  name: "mod_config_chat",
  description:
    "查看或修改本群配置：入群验证开关与超时、唤醒关键词、随机接话概率与冷却、免打扰时段。不传任何字段时仅返回当前配置。" +
    "有人提「学会主动插话」「多说点话」「少说点」「晚上别吵」这类模糊要求时：先不带参数调用一次看当前值，再给出具体数值并直接改好（主动插话常用 randomReplyProb 0.05–0.15、randomCooldownSec 300–900；想要冷场时主动开话题另用 job_manage 建 active_chat 任务），最后说清改了什么。" +
    "免打扰时段只暂停随机插话和冷场主动开话题，被 @、被回复或命中唤醒词时照常回答。",
  schema: z.object({
    verifyEnabled: z.boolean().optional().describe("是否开启入群验证"),
    verifyTimeoutSec: z.number().int().min(30).max(3600).optional().describe("验证超时秒数（30-3600）"),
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
        ? repos.settings.updateChatConfig(ctx.scope.chatId, patch)
        : repos.settings.getChat(ctx.scope.chatId);
    if (!cfg) throw new ToolError("找不到本群配置。");
    return {
      updated: Object.keys(patch),
      config: {
        verifyEnabled: cfg.verifyEnabled,
        verifyTimeoutSec: cfg.verifyTimeoutSec,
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
  description: "按 @用户名 或昵称在本地已知用户索引中查找数字 Telegram ID。",
  schema: z.object({ query: z.string().trim().min(1).max(64).describe("@username 或昵称片段") }),
  anyOf: ["mod", "acl"],
  scopes: ["chat", "channel", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const users = ctx.services.repos.acl.searchUsers(args.query, 5, ctx.scope.chatId);
    if (users.length === 0) {
      return {
        found: [],
        hint: "本地尚未记录该用户名，请直接「回复」他的一条消息再下达指令，或直接提供数字 TG ID。",
      };
    }
    return {
      found: users.map((u) => ({
        tgId: u.tgId,
        username: u.username,
        displayName: u.displayName,
        isBot: u.isBot,
        seenInThisChat: u.lastSeenChatId === ctx.scope.chatId,
      })),
    };
  },
});

export const MOD_TOOLS = [modRestrict, modKickBan, modDeleteBatch, modPassVerify, modConfigChat, userResolve];
