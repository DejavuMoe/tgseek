/** Form checks that mirror what the service accepts for providers and models, so mistakes show on the field. */
import type { ModelKind } from "../../lib/types";

/** Provider ids: lowercase letters, digits and hyphens, starting with a letter or digit, at most 32. */
export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** HTTP header names (RFC 9110 token characters). */
export const HEADER_NAME_RE = /^[!#$%&'*+.^_~0-9A-Za-z|-]+$/;

/**
 * What is wrong with an endpoint address: `invalid` when it is not an http(s) URL, `parts` when it carries
 * a user name, password, query or fragment (the service refuses those). Blank is for the caller to judge.
 */
export function endpointProblem(value: string): "" | "invalid" | "parts" {
  if (!value) return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "invalid";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "invalid";
  return url.username || url.password || url.search || url.hash ? "parts" : "";
}

/**
 * An endpoint an operator may have pasted as the end of a base address: the list of `ENDPOINT_TAIL` in
 * src/llm/adapters/http.ts, and the endpoints of the kinds beyond chat (image edits, decisions, interactions, videos, rerank).
 */
const ENDPOINT_TAIL = /\/(?:chat\/completions|responses|audio\/speech|audio\/transcriptions|embeddings|images\/generations|images\/edits|decisions|interactions|videos|rerank|messages|models)\/*$/i;

/** The endpoint path at the end of a base address (`/audio/speech`), or "" when there is none (DU-98). */
export function endpointTail(value: string): string {
  const match = endpointProblem(value) === "" && value ? ENDPOINT_TAIL.exec(new URL(value).pathname) : null;
  return match ? match[0].replace(/\/+$/, "") : "";
}

/** The base address without that endpoint path. */
export function withoutTail(value: string): string {
  const tail = endpointTail(value);
  return tail ? value.replace(/\/+$/, "").slice(0, -tail.length) : value;
}

/**
 * What a model is for, read from its name. Same rules as `mediaKindOf` in src/llm/model-catalog.ts; the service
 * decides, this only lets a new model's form show the fields its kind needs before it is saved.
 */
export function kindFromName(modelId: string): ModelKind {
  const id = modelId.toLowerCase();
  // Speech recognition first: a recognition model's name may say "speech" too (TeleSpeechASR, granite-speech).
  if (/whisper|transcri|speech-?to-?text|granite-speech|(?:^|[^a-z])stt(?:[^a-z]|$)|asr(?:[^a-z]|$)/.test(id)) return "stt";
  if (/(?:^|[^a-z])tts(?:[^a-z]|$)|speech|(?:^|[^a-z])voice(?:[^a-z]|$)/.test(id)) return "tts";
  if (/embed|(?:^|[^a-z])(?:bge|e5|gte)(?:[^a-z]|$)/.test(id)) return "embedding";
  if (/dall-e|gpt-image|chatgpt-image|imagen|stable-diffusion|sdxl|seedream|cogview|kolors|wanx|(?:^|[^a-z])(?:flux|image)(?:[^a-z]|$)/.test(id)) return "image";
  // The kinds beyond those (same rules as `extendedKindOf` in src/web-admin/routes.ts).
  if (/(?:^|[^a-z])realtime(?:[^a-z]|$)/.test(id)) return "realtime";
  if (/moderation/.test(id)) return "moderation";
  if (/(?:^|[^a-z])(?:sora|veo|kling)(?:[^a-z]|$)|text-?to-?video|video-generation|(?:^|[^a-z0-9])[ti]2v(?:[^a-z0-9]|$)/.test(id)) return "video";
  if (/(?:^|[^a-z])(?:music|musicgen|lyria|suno)(?:[^a-z]|$)|text-?to-?music/.test(id)) return "music";
  return "chat";
}
