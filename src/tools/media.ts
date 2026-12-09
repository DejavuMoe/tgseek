/**
 * Cross-platform interaction tools: reactions and polls. Each is offered only
 * where the conversation's channel implements the matching `ChannelPort`
 * method, and every outgoing text goes through `ActionPort` (privacy scrub,
 * validation, history recording).
 */
import { z } from "zod";
import { ChannelUnsupportedError, OutboundValidationError, POLL_LIMITS } from "../channels/action-port";
import { defineTool, idArg, ToolError } from "./types";

/** Expected delivery problems become messages the model can act on. */
async function delivered<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ChannelUnsupportedError) throw new ToolError(`当前聊天平台不支持这个操作：${err.message}`);
    if (err instanceof OutboundValidationError) throw new ToolError(`参数不符合要求：${err.message}`);
    throw err;
  }
}

export const chatReact = defineTool({
  name: "chat_react",
  description:
    "给一条消息加上（或移除）机器人的表情回应。省略 message_id 时作用于当前消息所回复的消息，没有回复时作用于当前消息本身。" +
    "emoji 传一个表情（如 👍、❤️、🔥），传 null 或空字符串表示移除机器人的回应。不同平台支持的表情集合不同。",
  schema: z.object({
    message_id: idArg("message_id").optional().describe("目标消息的 msg_id；省略时使用被回复的消息或当前消息"),
    emoji: z.string().trim().max(64).nullable().describe("表情，例如 👍；null 或空字符串表示移除回应"),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx) => ctx.services.port.supports(ctx.scope.key, "react"),
  async execute(args, ctx) {
    const messageId = args.message_id ?? ctx.turn?.replyToMessageId ?? ctx.turn?.triggerMessageId;
    if (!messageId) throw new ToolError("请提供 message_id，或「回复」要回应的消息后再下达指令。");
    const emoji = args.emoji?.trim() ? args.emoji.trim() : null;
    await delivered(() => ctx.services.port.react(ctx.scope.key, messageId, emoji));
    return emoji ? { ok: true, action: "reacted", messageId, emoji } : { ok: true, action: "removed", messageId };
  },
});

export const chatSendPoll = defineTool({
  name: "chat_send_poll",
  description:
    "在当前群发起一个投票（type=regular）或测验（type=quiz，需给出 correct_option_index）。" +
    `问题最多 ${POLL_LIMITS.questionChars} 字，选项 ${POLL_LIMITS.minOptions}–${POLL_LIMITS.maxOptions} 个，每个最多 ${POLL_LIMITS.optionChars} 字。`,
  schema: z.object({
    question: z.string().trim().min(1).max(POLL_LIMITS.questionChars).describe("投票问题"),
    options: z
      .array(z.string().trim().min(1).max(POLL_LIMITS.optionChars))
      .min(POLL_LIMITS.minOptions)
      .max(POLL_LIMITS.maxOptions)
      .describe("选项列表"),
    type: z.enum(["regular", "quiz"]).default("regular").describe("regular=普通投票；quiz=测验（有唯一正确答案）"),
    is_anonymous: z.boolean().optional().describe("是否匿名投票（默认按平台默认值）"),
    allows_multiple_answers: z.boolean().optional().describe("是否允许多选（测验不可多选）"),
    correct_option_index: z.number().int().min(0).optional().describe("测验的正确选项序号（从 0 开始）"),
    explanation: z.string().trim().max(POLL_LIMITS.explanationChars).optional().describe("测验答错时展示的解释"),
    open_period_sec: z.number().int().min(5).max(600).optional().describe("投票自动关闭前的秒数（5–600）"),
  }),
  anyOf: ["chat"],
  scopes: ["chat"],
  phase: 1,
  visible: (ctx) => ctx.services.port.supports(ctx.scope.key, "sendPoll"),
  async execute(args, ctx) {
    if (args.type === "quiz" && args.correct_option_index === undefined) throw new ToolError("测验需要提供 correct_option_index。");
    if (args.correct_option_index !== undefined && args.correct_option_index >= args.options.length) {
      throw new ToolError("correct_option_index 超出了选项范围。");
    }
    const messageId = await delivered(() =>
      ctx.services.port.sendPoll(
        ctx.scope.key,
        {
          question: args.question,
          options: args.options,
          type: args.type,
          ...(args.is_anonymous !== undefined ? { isAnonymous: args.is_anonymous } : {}),
          ...(args.allows_multiple_answers !== undefined ? { allowsMultipleAnswers: args.allows_multiple_answers } : {}),
          ...(args.correct_option_index !== undefined ? { correctOptionIndex: args.correct_option_index } : {}),
          ...(args.explanation ? { explanation: args.explanation } : {}),
          ...(args.open_period_sec !== undefined ? { openPeriodSec: args.open_period_sec } : {}),
        },
        { ...(ctx.turn?.threadId ? { threadId: ctx.turn.threadId } : {}) },
      ),
    );
    return { ok: true, messageId, type: args.type, options: args.options.length };
  },
});

export const mediaGenerateImage = defineTool({
  name: "media_generate_image",
  description: "根据描述生成一张图片并发送到当前会话，可附加说明文字。",
  schema: z.object({
    prompt: z.string().trim().min(1).max(8_000),
    caption: z.string().trim().max(1_000).optional(),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx) => ctx.services.multimodal?.configured("image") === true && ctx.services.port.supports(ctx.scope.key, "sendMedia", "photo"),
  async execute(args, ctx) {
    const { multimodal, privacy, port } = ctx.services;
    if (!multimodal) throw new ToolError("请先在模型设置中配置 image 槽位。");
    const signal = ctx.limits?.signal;
    const { bytes, mime } = await multimodal.generateImage(privacy.forModel(args.prompt, false), { signal });
    signal?.throwIfAborted();
    const extension = mime === "image/jpeg" ? "jpg" : mime.split("/")[1];
    const messageId = await delivered(() => port.sendMedia(
      ctx.scope.key, { kind: "photo", bytes, mime, filename: `image.${extension}`, caption: args.caption },
      { threadId: ctx.turn?.threadId, replyTo: ctx.turn?.triggerMessageId },
    ));
    return { ok: true, messageId };
  },
});

export const mediaGenerateSpeech = defineTool({
  name: "media_generate_speech",
  description: "把文字转成语音消息并发送到当前会话。",
  schema: z.object({
    text: z.string().trim().min(1).max(4_096),
    voice: z.string().trim().min(1).max(80).optional(),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx) => ctx.services.multimodal?.configured("tts") === true && ctx.services.port.supports(ctx.scope.key, "sendMedia", "voice"),
  async execute(args, ctx) {
    const { multimodal, privacy, port } = ctx.services;
    if (!multimodal) throw new ToolError("请先在模型设置中配置 tts 槽位。");
    const signal = ctx.limits?.signal;
    const { bytes, mime } = await multimodal.synthesize(privacy.forModel(args.text, false), {
      voice: args.voice, format: "opus", signal,
    });
    signal?.throwIfAborted();
    const messageId = await delivered(() => port.sendMedia(
      ctx.scope.key, { kind: "voice", bytes, mime, filename: "voice.ogg" },
      { threadId: ctx.turn?.threadId, replyTo: ctx.turn?.triggerMessageId },
    ));
    return { ok: true, messageId };
  },
});

export const MEDIA_TOOLS = [chatReact, chatSendPoll, mediaGenerateImage, mediaGenerateSpeech];
