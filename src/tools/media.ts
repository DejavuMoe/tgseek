/**
 * Cross-platform interaction tools: reactions and polls. Each is offered only
 * where the conversation's channel implements the matching `ChannelPort`
 * method, and every outgoing text goes through `ActionPort` (privacy scrub,
 * validation, history recording).
 */
import { z } from "zod";
import { mediaJobsFor } from "../agent/media-jobs";
import { ChannelUnsupportedError, OutboundValidationError, POLL_LIMITS } from "../channels/action-port";
import { ANONYMOUS_ADMIN_ACTOR, defineTool, idArg, toolBudget, ToolError } from "./types";

/** Expected delivery problems become messages the model can act on. */
async function delivered<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ChannelUnsupportedError) throw new ToolError(`The current chat platform does not support this action: ${err.message}`);
    if (err instanceof OutboundValidationError) throw new ToolError(`The arguments do not meet the requirements: ${err.message}`);
    throw err;
  }
}

export const chatReact = defineTool({
  name: "chat_react",
  description:
    "Add (or remove) the bot's emoji reaction on a message. Without message_id it applies to the message the current message replies to, or to the current message itself when it is not a reply. " +
    "Pass one emoji in emoji (such as 👍, ❤️, 🔥); pass null or an empty string to remove the bot's reaction. Platforms support different emoji sets.",
  schema: z.object({
    message_id: idArg("message_id").optional().describe("msg_id of the target message; when omitted, the replied-to message or the current message"),
    emoji: z.string().trim().max(64).nullable().describe("The emoji, e.g. 👍; null or an empty string removes the reaction"),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx) => ctx.services.port.supports(ctx.scope.key, "react"),
  async execute(args, ctx) {
    const messageId = args.message_id ?? ctx.turn?.replyToMessageId ?? ctx.turn?.triggerMessageId;
    if (!messageId) throw new ToolError("Provide message_id, or give the instruction as a reply to the message to react to.");
    const emoji = args.emoji?.trim() ? args.emoji.trim() : null;
    await delivered(() => ctx.services.port.react(ctx.scope.key, messageId, emoji));
    return emoji ? { ok: true, action: "reacted", messageId, emoji } : { ok: true, action: "removed", messageId };
  },
});

export const chatSendPoll = defineTool({
  name: "chat_send_poll",
  description:
    "Start a poll (type=regular) or a quiz (type=quiz, needs correct_option_index) in the current group. " +
    `The question has at most ${POLL_LIMITS.questionChars} characters; ${POLL_LIMITS.minOptions}–${POLL_LIMITS.maxOptions} options of at most ${POLL_LIMITS.optionChars} characters each.`,
  schema: z.object({
    question: z.string().trim().min(1).max(POLL_LIMITS.questionChars).describe("The poll question"),
    options: z
      .array(z.string().trim().min(1).max(POLL_LIMITS.optionChars))
      .min(POLL_LIMITS.minOptions)
      .max(POLL_LIMITS.maxOptions)
      .describe("The list of options"),
    type: z.enum(["regular", "quiz"]).default("regular").describe("regular=ordinary poll; quiz=quiz (exactly one correct answer)"),
    is_anonymous: z.boolean().optional().describe("Whether the poll is anonymous (default: the platform default)"),
    allows_multiple_answers: z.boolean().optional().describe("Whether multiple answers are allowed (not for a quiz)"),
    correct_option_index: z.number().int().min(0).optional().describe("Index of the quiz's correct option (from 0)"),
    explanation: z.string().trim().max(POLL_LIMITS.explanationChars).optional().describe("Explanation shown when a quiz answer is wrong"),
    open_period_sec: z.number().int().min(5).max(600).optional().describe("Seconds before the poll closes automatically (5–600)"),
  }),
  anyOf: ["chat"],
  scopes: ["chat"],
  phase: 1,
  visible: (ctx) => ctx.services.port.supports(ctx.scope.key, "sendPoll"),
  async execute(args, ctx) {
    if (args.type === "quiz" && args.correct_option_index === undefined) throw new ToolError("A quiz needs correct_option_index.");
    if (args.correct_option_index !== undefined && args.correct_option_index >= args.options.length) {
      throw new ToolError("correct_option_index is outside the range of options.");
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
  activity: "media",
  description: "Generate an image here or edit a replied-to image using its session_id. Use send_original for an uncompressed file. Never retry automatically.",
  schema: z.object({
    prompt: z.string().trim().min(1).max(8_000),
    caption: z.string().trim().max(1_000).optional(),
    session_id: idArg("session_id").optional(),
    resolution: z.enum(["1K", "2K", "4K"]).optional(),
    aspect_ratio: z.string().regex(/^[1-9]\d{0,2}:[1-9]\d{0,2}$/).optional(),
    send_original: z.boolean().optional(),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx) => ctx.services.multimodal?.configured("image", ctx.scope.key) === true
    && (ctx.services.port.supports(ctx.scope.key, "sendMedia", "photo") || ctx.services.port.supports(ctx.scope.key, "sendMedia", "document")),
  async execute(args, ctx) {
    const { multimodal, privacy, port } = ctx.services;
    if (!multimodal) throw new ToolError("Configure the image slot in the model settings first.");
    const scopeKey = ctx.scope.key;
    const kind = args.send_original || !port.supports(scopeKey, "sendMedia", "photo") ? "document" : "photo";
    if (!port.supports(scopeKey, "sendMedia", kind)) throw new ToolError("This channel cannot deliver the requested image format.");
    const referenceImages = (ctx.turn as { images?: readonly { mimeType: string; base64: string }[] } | undefined)?.images;
    const { repos } = ctx.services;
    return mediaJobsFor(repos).run(ctx, "image", (signal) => multimodal.generateImage(privacy.forModel(args.prompt, false), {
      signal, subject: toolBudget(ctx), scopeKey, sessionId: args.session_id, referenceImages,
      resolution: args.resolution, aspectRatio: args.aspect_ratio,
    }), async ({ bytes, mime, providerId, modelId, transport, interactionId, thoughtSignature }) => {
      const extension = mime === "image/jpeg" ? "jpg" : mime.split("/")[1];
      const messageId = await port.sendMedia(scopeKey, { kind, bytes, mime, filename: `image.${extension}`, caption: args.caption },
        { threadId: ctx.turn?.threadId, replyTo: ctx.turn?.triggerMessageId });
      try {
        const session = repos.mediaSessions.create({
          scopeKey, ownerUserId: ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR, messageId, mediaKind: "image",
          providerId, modelId, transport, interactionId, thoughtSignature, parentId: args.session_id ?? null,
          meta: { sizeBytes: bytes.length, mimeType: mime, resolution: args.resolution, aspectRatio: args.aspect_ratio },
        });
        return { ok: true, messageId, session_id: session.id };
      } catch {
        ctx.log.warn("delivered image session could not be saved");
        return { ok: true, messageId };
      }
    });
  },
});

export const mediaGenerateSpeech = defineTool({
  name: "media_generate_speech",
  activity: "media",
  description: "Turn text into a voice message and send it to the current conversation.",
  schema: z.object({
    text: z.string().trim().min(1).max(4_096),
    voice: z.string().trim().min(1).max(80).optional().describe("Leave it out unless the user asked for a particular voice: the operator's own voice is used."),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx) => ctx.services.multimodal?.configured("tts", ctx.scope.key) === true && ctx.services.port.supports(ctx.scope.key, "sendMedia", "voice"),
  async execute(args, ctx) {
    const { multimodal, privacy, port } = ctx.services;
    if (!multimodal) throw new ToolError("Configure the tts slot in the model settings first.");
    const signal = ctx.limits?.signal;
    const { bytes, mime, extension } = await multimodal.synthesize(privacy.forModel(args.text, false), {
      voice: args.voice, format: "opus", signal, subject: toolBudget(ctx),
    });
    signal?.throwIfAborted();
    const messageId = await delivered(() => port.sendMedia(
      ctx.scope.key, { kind: "voice", bytes, mime, filename: `voice.${extension}` },
      { threadId: ctx.turn?.threadId, replyTo: ctx.turn?.triggerMessageId },
    ));
    return { ok: true, messageId };
  },
});

export const MEDIA_TOOLS = [chatReact, chatSendPoll, mediaGenerateImage, mediaGenerateSpeech];
