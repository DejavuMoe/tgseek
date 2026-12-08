import type { Message } from "grammy/types";
import type { LlmImageMime, LlmImagePart } from "../llm/types";

export const MAX_IMAGES_PER_TURN = 8;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const IMAGE_TIMEOUT_MS = 15_000;
const TOO_LARGE = "[提示：图片超过 4 MB，已跳过]";
const NO_VISION = "[提示：消息包含图片，但当前聊天模型不支持视觉识别，无法查看图片内容]";

type FetchFile = (filePath: string, signal: AbortSignal) => Promise<Response>;

export type CollectMessageImagesOptions = {
  supportsVision: boolean;
  getFile: (fileId: string, signal: AbortSignal) => Promise<{ file_path?: string; file_size?: number }>;
} & ({ fetchFile: FetchFile } | { fetchFile?: undefined; token: string; apiRoot?: string });

function isImageMime(mime: string | undefined): mime is LlmImageMime {
  return mime === "image/jpeg" || mime === "image/png" || mime === "image/webp";
}

export function imageMime(bytes: Buffer): LlmImageMime | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF"
    && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
}

async function readImage(response: Response, signal: AbortSignal): Promise<Buffer | undefined> {
  const body = response.body;
  if (!response.ok || !body || Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
    void body?.cancel().catch(() => {});
    if (!response.ok || !body) throw new Error("Telegram image download failed");
    return undefined;
  }
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > MAX_IMAGE_BYTES) return undefined;
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

/** Call only after the chat handler decides to answer the Telegram message. */
export async function collectMessageImages(
  msg: Message,
  opts: CollectMessageImagesOptions,
): Promise<{ images: LlmImagePart[]; notes: string[] }> {
  const images: LlmImagePart[] = [];
  const notes: string[] = [];
  const candidates: { fileId: string; mime?: LlmImageMime }[] = [];
  const reply = msg.reply_to_message;
  for (const message of [msg, reply?.forum_topic_created ? undefined : reply]) {
    if (message?.photo?.length) {
      const photo = message.photo.reduce<(typeof message.photo)[number] | undefined>((largest, size) => {
        if ((size.file_size ?? 0) > MAX_IMAGE_BYTES) return largest;
        if (!largest || size.width * size.height > largest.width * largest.height) return size;
        return largest;
      }, undefined);
      if (photo) candidates.push({ fileId: photo.file_id });
      else notes.push(TOO_LARGE);
    }
    if (message?.document && candidates.length < MAX_IMAGES_PER_TURN) {
      const { file_id, mime_type, file_size } = message.document;
      if (!isImageMime(mime_type)) notes.push("[提示：附件格式不受支持，已跳过]");
      else if ((file_size ?? 0) > MAX_IMAGE_BYTES) notes.push(TOO_LARGE);
      else candidates.push({ fileId: file_id, mime: mime_type });
    }
    if (candidates.length >= MAX_IMAGES_PER_TURN) break;
  }
  if (!opts.supportsVision && candidates.length) return { images, notes: [NO_VISION] };

  const fetchFile: FetchFile = opts.fetchFile ?? ((filePath, signal) => {
    const root = (opts.apiRoot ?? "https://api.telegram.org").replace(/\/+$/, "");
    const path = filePath.split("/");
    if (path.some((segment) => !segment || segment === "." || segment === "..")) {
      throw new Error("Invalid Telegram file path");
    }
    return fetch(`${root}/file/bot${opts.token}/${path.map(encodeURIComponent).join("/")}`, {
      signal,
      redirect: "error",
    });
  });
  for (const { fileId, mime } of candidates) {
    const signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
    try {
      const file = await opts.getFile(fileId, signal);
      signal.throwIfAborted();
      if ((file.file_size ?? 0) > MAX_IMAGE_BYTES) {
        notes.push(TOO_LARGE);
        continue;
      }
      if (!file.file_path) throw new Error("Telegram file path missing");
      const bytes = await readImage(await fetchFile(file.file_path, signal), signal);
      if (!bytes) {
        notes.push(TOO_LARGE);
        continue;
      }
      const detectedMime = imageMime(bytes);
      if (!detectedMime || (mime && detectedMime !== mime)) notes.push("[提示：图片格式与文件内容不符，已跳过]");
      else images.push({ type: "image", mimeType: detectedMime, base64: bytes.toString("base64") });
    } catch {
      notes.push("[提示：图片下载失败，已跳过]");
    }
  }
  return { images, notes };
}
