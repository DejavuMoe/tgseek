import type { OutboundMediaKind } from "../channels/types";

/** What the model may ask for; `auto` picks from the file's magic bytes and name. */
export const ARTIFACT_KINDS = ["auto", "photo", "audio", "voice", "video", "animation", "document"] as const;
export type ArtifactKindRequest = (typeof ARTIFACT_KINDS)[number];

export interface ArtifactMedia {
  kind: OutboundMediaKind;
  mime: string;
}

type Family = "image" | "gif" | "video" | "audio" | "other";

const DOC_MIMES: Record<string, string> = {
  pdf: "application/pdf", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json", txt: "text/plain",
  md: "text/markdown", log: "text/plain", html: "text/html", xml: "application/xml", svg: "image/svg+xml",
  zip: "application/zip", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

function ascii(bytes: Uint8Array, from: number, to: number): string {
  const start = Math.min(from, bytes.byteLength);
  return Buffer.from(bytes.buffer, bytes.byteOffset + start, Math.max(0, Math.min(to, bytes.byteLength) - start)).toString("latin1");
}

/** `FF FE` opens a UTF-16 text file (its byte order mark), which also reads as the start of an MPEG audio frame. */
const utf16 = (second: number): boolean => second === 0xfe;

/** Content type by magic bytes; undefined when the bytes are not a recognised media format. */
function sniff(bytes: Uint8Array): { family: Family; mime: string } | undefined {
  const b0 = bytes[0];
  const b1 = bytes[1];
  if (b0 === 0xff && b1 === 0xd8 && bytes[2] === 0xff) return { family: "image", mime: "image/jpeg" };
  if (ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return { family: "image", mime: "image/png" };
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return { family: "image", mime: "image/webp" };
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") return { family: "gif", mime: "image/gif" };
  if (ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12);
    if (brand === "M4A " || brand === "M4B ") return { family: "audio", mime: "audio/mp4" };
    if (brand === "avif" || brand === "avis") return { family: "other", mime: "image/avif" };
    if (!/^(?:mp4.|isom|iso[2-9]|avc1|M4V |qt  )$/.test(brand)) return;
    return { family: "video", mime: brand === "qt  " ? "video/quicktime" : "video/mp4" };
  }
  if (b0 === 0x1a && b1 === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return { family: "video", mime: "video/webm" };
  if (ascii(bytes, 0, 4) === "OggS") return { family: "audio", mime: "audio/ogg" };
  if (ascii(bytes, 0, 3) === "ID3" || (b0 === 0xff && b1 !== undefined && (b1 & 0xe0) === 0xe0 && !utf16(b1))) return { family: "audio", mime: "audio/mpeg" };
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WAVE") return { family: "audio", mime: "audio/wav" };
  if (ascii(bytes, 0, 4) === "fLaC") return { family: "audio", mime: "audio/flac" };
}

/**
 * Picks the media kind to upload a sandbox file as. The decision rests on the
 * file's bytes (a `.png` that is not a PNG is a document); a requested kind
 * that the content cannot honour falls back to `document`.
 */
export function detectArtifactMedia(filename: string, bytes: Uint8Array, requested: ArtifactKindRequest = "auto"): ArtifactMedia {
  const found = sniff(bytes);
  const ext = filename.includes(".") ? filename.slice(filename.lastIndexOf(".") + 1).toLowerCase() : "";
  const asDocument: ArtifactMedia = { kind: "document", mime: found?.mime ?? (Object.hasOwn(DOC_MIMES, ext) ? DOC_MIMES[ext]! : "application/octet-stream") };
  if (!found || found.family === "other" || requested === "document") return asDocument;
  const { family, mime } = found;
  switch (requested) {
    case "photo": return family === "image" ? { kind: "photo", mime } : asDocument;
    case "animation": return family === "gif" || family === "video" ? { kind: "animation", mime } : asDocument;
    case "video": return family === "video" ? { kind: "video", mime } : asDocument;
    case "audio": return family === "audio" ? { kind: "audio", mime } : asDocument;
    case "voice": return family === "audio" ? { kind: "voice", mime } : asDocument;
    default:
      return { kind: family === "image" ? "photo" : family === "gif" ? "animation" : family === "video" ? "video" : "audio", mime };
  }
}
