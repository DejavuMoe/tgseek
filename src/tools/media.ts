/**
 * Cross-platform interaction tools: reactions and polls. Each is offered only
 * where the conversation's channel implements the matching `ChannelPort`
 * method, and every outgoing text goes through `ActionPort` (privacy scrub,
 * validation, history recording).
 */
import { z } from "zod";
import { mediaJobsFor } from "../agent/media-jobs";
import { ChannelUnsupportedError, OutboundValidationError, POLL_LIMITS } from "../channels/action-port";
import type { MediaSessionInput } from "../db/repo/media-sessions";
import { escapeHtml } from "../format/html";
import { ANONYMOUS_ADMIN_ACTOR, type ToolContext, defineTool, idArg, toolBudget, ToolError } from "./types";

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

function saveSession(
  ctx: ToolContext, mediaKind: "image" | "music" | "video", messageId: string, parentId: string | undefined,
  { providerId, modelId, transport, interactionId, thoughtSignature }: Pick<MediaSessionInput, "providerId" | "modelId" | "transport" | "interactionId" | "thoughtSignature">,
  meta: MediaSessionInput["meta"],
) {
  try {
    const session = ctx.services.repos.mediaSessions.create({
      scopeKey: ctx.scope.key, ownerUserId: ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR, messageId, mediaKind,
      providerId, modelId, transport, interactionId, thoughtSignature, parentId: parentId ?? null, meta,
    });
    return { ok: true, messageId, session_id: session.id };
  } catch {
    ctx.log.warn("delivered media session could not be saved", { mediaKind });
    return { ok: true, messageId };
  }
}

function canGenerate(ctx: ToolContext, kind: "music" | "video") {
  const { caller, scope, services } = ctx;
  const flag = kind === "music" ? "allowMemberMusic" : "allowMemberVideo";
  return (caller.isOwner || (scope.type === "chat" && caller.caps.has("chat") && services.repos.settings.getChat(scope.key)?.[flag] === true))
    && services.multimodal?.configured(kind, scope.key) === true
    && services.port.supports(scope.key, "sendMedia", kind === "music" ? "audio" : "video");
}

export const mediaGenerateMusic = defineTool({
  name: "media_generate_music",
  activity: "media",
  description: "Generate music here (~30–300 seconds, depending on model). For shorter requests explain the 30-second minimum and ask before local synthesis. Only Lyria 4 supports editing your track with session_id or using instrumental audio references (MP3/WAV, 3–300 seconds). Never name or imitate real recording artists. Never retry automatically.",
  schema: z.object({
    prompt: z.string().trim().min(1).max(4000),
    title: z.string().trim().max(120).optional(),
    lyrics: z.string().trim().max(4000).optional(),
    instrumental: z.boolean().optional(),
    duration_sec: z.number().int().min(30).max(300).optional(),
    session_id: idArg("session_id").optional(),
    use_reference_audio: z.boolean().optional(),
    use_attached_images: z.boolean().optional(),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 3,
  visible: (ctx) => canGenerate(ctx, "music"),
  async execute(args, ctx) {
    const { multimodal, port, privacy, repos } = ctx.services;
    if (!multimodal || !canGenerate(ctx, "music")) throw new ToolError("Music generation is unavailable to you here.");
    const referenceAudio = args.use_reference_audio ? ctx.turn?.audio?.[0] : undefined;
    if (args.use_reference_audio && !referenceAudio) throw new ToolError("Attach an instrumental MP3 or WAV reference first.");
    const useAttachedImages = args.use_attached_images === true;
    const referenceImages = useAttachedImages ? ctx.turn?.images : undefined;
    if (useAttachedImages && !referenceImages?.length) throw new ToolError("Attach at least one image to use it as music inspiration.");
    const scopeKey = ctx.scope.key;
    const threadId = ctx.turn?.threadId;
    return mediaJobsFor(repos).run(ctx, "music", (signal) => multimodal.generateMusic(privacy.forModel(args.prompt, false), {
      signal, subject: toolBudget(ctx), scopeKey, callerId: ctx.caller.id, sessionId: args.session_id,
      referenceAudio, durationSec: args.duration_sec, instrumental: args.instrumental,
      referenceImages, useAttachedImages,
      lyrics: args.lyrics && privacy.forModel(args.lyrics, false),
    }), async (media) => {
      const { bytes, mime, lyrics } = media;
      const extension = mime === "audio/mpeg" ? "mp3" : mime === "audio/mp4" ? "m4a" : mime.split("/")[1];
      const messageId = await port.sendMedia(scopeKey, {
        kind: "audio", bytes, mime, filename: `music.${extension}`, title: args.title, performer: "Lyria", caption: args.title,
      }, { threadId, replyTo: ctx.turn?.triggerMessageId });
      const result = saveSession(ctx, "music", messageId, args.session_id, media, { sizeBytes: bytes.length, mimeType: mime });
      if (lyrics?.trim()) {
        const clean = escapeHtml(privacy.forModel(lyrics.trim(), false));
        await port.sendHtml(scopeKey, `<blockquote expandable>${clean}</blockquote>`, { threadId, replyTo: messageId, markdown: false })
          .catch(() => ctx.log.warn("could not send lyrics for delivered music"));
      }
      return result;
    }, "upload_audio");
  },
});

export const mediaGenerateVideo = defineTool({
  name: "media_generate_video",
  activity: "media",
  description: "Generate a video with up to six attached images or edit or extend your own video with session_id. Frame indices start at zero. Choose 3–15 seconds, or 3–10 with both first and last frames. Never retry automatically.",
  schema: z.object({
    prompt: z.string().trim().min(1).max(4000),
    duration_sec: z.number().int().min(3).max(15).optional(),
    resolution: z.enum(["360p", "720p", "1080p", "4k", "4K"]).optional(),
    aspect_ratio: z.enum(["16:9", "9:16"]).optional(),
    first_frame_index: z.number().int().min(0).max(5).optional(),
    last_frame_index: z.number().int().min(0).max(5).optional(),
    session_id: idArg("session_id").optional(),
    caption: z.string().trim().max(1000).optional(),
  }).refine((a) => a.first_frame_index === undefined || a.last_frame_index === undefined || (a.duration_sec ?? 0) <= 10,
    { path: ["duration_sec"], message: "Choose 3 to 10 seconds when using both first and last frames." }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 3,
  visible: (ctx) => canGenerate(ctx, "video"),
  async execute(args, ctx) {
    const { multimodal, port, privacy, repos } = ctx.services;
    if (!multimodal || !canGenerate(ctx, "video")) throw new ToolError("Video generation is unavailable to you here.");
    const scopeKey = ctx.scope.key;
    return mediaJobsFor(repos).run(ctx, "video", (signal) => multimodal.generateVideo(privacy.forModel(args.prompt, false), {
      signal, subject: toolBudget(ctx), scopeKey, callerId: ctx.caller.id, sessionId: args.session_id,
      referenceImages: ctx.turn?.images, durationSec: args.duration_sec, resolution: args.resolution,
      aspectRatio: args.aspect_ratio, firstFrameIndex: args.first_frame_index, lastFrameIndex: args.last_frame_index,
    }), async (media) => {
      const { bytes, mime } = media;
      const extension = mime === "video/quicktime" ? "mov" : mime.split("/")[1];
      const messageId = await port.sendMedia(scopeKey, {
        kind: "video", bytes, mime, filename: `video.${extension}`, caption: args.caption, durationSec: args.duration_sec,
      }, { threadId: ctx.turn?.threadId, replyTo: ctx.turn?.triggerMessageId });
      return saveSession(ctx, "video", messageId, args.session_id, media, {
        sizeBytes: bytes.length, mimeType: mime, resolution: args.resolution?.toLowerCase(), aspectRatio: args.aspect_ratio,
      });
    }, "upload_video");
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
    const referenceImages = ctx.turn?.images;
    const { repos } = ctx.services;
    return mediaJobsFor(repos).run(ctx, "image", (signal) => multimodal.generateImage(privacy.forModel(args.prompt, false), {
      signal, subject: toolBudget(ctx), scopeKey, callerId: ctx.caller.id, sessionId: args.session_id, referenceImages,
      resolution: args.resolution, aspectRatio: args.aspect_ratio,
    }), async (media) => {
      const { bytes, mime } = media;
      const extension = mime === "image/jpeg" ? "jpg" : mime.split("/")[1];
      const messageId = await port.sendMedia(scopeKey, { kind, bytes, mime, filename: `image.${extension}`, caption: args.caption },
        { threadId: ctx.turn?.threadId, replyTo: ctx.turn?.triggerMessageId });
      return saveSession(ctx, "image", messageId, args.session_id, media,
        { sizeBytes: bytes.length, mimeType: mime, resolution: args.resolution, aspectRatio: args.aspect_ratio });
    }, "upload_photo");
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

export const MEDIA_TOOLS = [chatReact, chatSendPoll, mediaGenerateImage, mediaGenerateSpeech, mediaGenerateMusic, mediaGenerateVideo];
