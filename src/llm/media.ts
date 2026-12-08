import type { InboundImage } from "../channels/types";
import type { LlmImageMime, LlmImagePart } from "./types";

/** Images one model turn may carry, wherever they come from (a message, a fetched page). */
export const MAX_IMAGES_PER_TURN = 8;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const IMAGE_TIMEOUT_MS = 15_000;
const TOO_LARGE = "[提示：图片超过 4 MB，已跳过]";
const NO_VISION = "[提示：消息包含图片，但当前聊天模型不支持视觉识别，无法查看图片内容]";

function isImageMime(mime: string | undefined): mime is LlmImageMime {
  return mime === "image/jpeg" || mime === "image/png" || mime === "image/webp";
}

/** Image type by magic bytes; undefined for anything a vision model cannot take. */
export function imageMime(bytes: Uint8Array): LlmImageMime | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
}

/**
 * Loads the images of an incoming message (and of the message it replies to)
 * into memory for one model turn. Call only after the pipeline has decided to
 * answer. Oversized, mislabelled or failing images become a note for the model
 * instead of an error; nothing is written to disk.
 */
export async function collectInboundImages(
  candidates: readonly InboundImage[],
  opts: { supportsVision: boolean },
): Promise<{ images: LlmImagePart[]; notes: string[] }> {
  const images: LlmImagePart[] = [];
  const notes: string[] = [];
  const picked = candidates.slice(0, MAX_IMAGES_PER_TURN);
  if (!opts.supportsVision && picked.length) return { images, notes: [NO_VISION] };
  for (const candidate of picked) {
    if (!isImageMime(candidate.mime)) {
      notes.push("[提示：附件格式不受支持，已跳过]");
      continue;
    }
    if ((candidate.size ?? 0) > MAX_IMAGE_BYTES) {
      notes.push(TOO_LARGE);
      continue;
    }
    try {
      const bytes = await candidate.load(AbortSignal.timeout(IMAGE_TIMEOUT_MS));
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        notes.push(TOO_LARGE);
        continue;
      }
      const detected = imageMime(bytes);
      if (!detected || detected !== candidate.mime) notes.push("[提示：图片格式与文件内容不符，已跳过]");
      else images.push({ type: "image", mimeType: detected, base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") });
    } catch {
      notes.push("[提示：图片下载失败，已跳过]");
    }
  }
  return { images, notes };
}
