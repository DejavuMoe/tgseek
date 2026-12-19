import { SLOT_DEFAULTS } from "../config";
import type { Repos } from "../db/repo";
import type { ModelKind, ModelRef } from "../db/repo/providers";
import { msg } from "../i18n";
import { type Logger, redact } from "../logger";
import type { MemoryEmbedder } from "../memory/search";
import { ToolError } from "../tools/types";
import { pinPublicDestination } from "../web/ssrf";
import { baseHeaders, joinUrl, llmFetchOptions } from "./adapters/http";
import { boundedJson } from "./endpoint-caps";
import { audioMime, imageMime, MAX_AUDIO_BYTES, MAX_IMAGE_BYTES, videoMime } from "./media";
import { fetchGeminiMedia, requestInteraction, type InteractionInput, type InteractionRequest } from "./interactions";
import { authHeaders, type LlmRegistry } from "./registry";
import { type BudgetSubject, BudgetExhaustedError } from "./budget";
import { estimateTokens } from "./tokens";
import { kindMismatch, usageCostMicroUsd } from "./model-catalog";
import { retryAfterHeadersMs } from "./retry-hint";
import { usageErrorClass, type UsageErrorClass } from "./error-class";
import { LlmError } from "./types";
import type { LlmUsage, MultimodalSlotName, ResolvedTarget } from "./types";
import { PLUGIN_MEDIA_KINDS, type PluginMediaBackend, type PluginMediaKind, type PluginMediaProviderInfo, type PluginMediaProviders } from "./plugin-media";

/** Only endpoints with a real test request may report a successful live probe. */
export const MEDIA_PROBE_SLOTS = [...PLUGIN_MEDIA_KINDS, "embedding"] as const;

export const MAX_TRANSCRIPTION_BYTES = 10 * 1024 * 1024;
/** Token counts a media call reports, and for speech the characters it read aloud. */
type MediaUsage = Partial<LlmUsage> & { chars?: number };
/** How long a failed embedding call waits before its one retry. */
const EMBED_RETRY_MS = 400;
const EMBED_BATCH_MAX_ITEMS = 16;
const EMBED_BATCH_MAX_CHARS = 24_000;
const EMBED_BATCH_UNSUPPORTED = new Set([400, 404, 422]);
export const MAX_GENERATED_MUSIC_BYTES = 32 * 1024 * 1024;
export const MAX_GENERATED_VIDEO_BYTES = 48 * 1024 * 1024;
export const MAX_GENERATED_BYTES = 16 * 1024 * 1024;
/** Longest wait for a plugin's speech, transcription or image backend (DU-31). */
export const PLUGIN_MEDIA_TIMEOUT_MS = 60_000;
/** Longest transcript and rewritten image prompt a plugin backend may hand back. */
const PLUGIN_TRANSCRIPT_CHARS = 20_000;
const PLUGIN_REVISED_PROMPT_CHARS = 4_000;
const MAX_PLUGIN_INFLIGHT = 256;
/**
 * Set only by `probe` (the operator's connection test behind the console session) on a call to a plugin backend that
 * has no conversation: not exported, so nothing else can ask for it.
 */
const OPERATOR_TEST = Symbol("operatorTest");
/** The MIME types a plugin may name for each audio format; the answer always carries the canonical one. */
const AUDIO_MIME_ALIASES: Record<"mp3" | "opus" | "wav", readonly string[]> = {
  mp3: ["audio/mpeg", "audio/mp3"],
  opus: ["audio/ogg", "audio/opus"],
  wav: ["audio/wav", "audio/x-wav", "audio/wave"],
};
const AUDIO_FORMATS = { mp3: "audio/mpeg", opus: "audio/ogg", wav: "audio/wav" } as const;
const AUDIO_EXTENSIONS = { mp3: "mp3", opus: "ogg", wav: "wav" } as const;
type AudioFormat = keyof typeof AUDIO_FORMATS;
/** The voice asked of a speech model when neither the request nor the operator names one. */
const DEFAULT_VOICE = "alloy";
/** A refusal that is about what was asked (a voice or a format the service does not have), not about the service. */
const REFUSED_REQUEST = new Set([400, 415, 422]);

/** Moved to the model catalog with the stored kind (DU-98); kept here for its callers. */
export { mediaKindOf } from "./model-catalog";
const INPUT_MIMES: Record<string, string> = {
  mp3: "audio/mpeg", mpga: "audio/mpeg", mpeg: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg",
  wav: "audio/wav", webm: "audio/webm", m4a: "audio/mp4", mp4: "audio/mp4", flac: "audio/flac", aac: "audio/aac",
};

const TYPED_ARRAY_LENGTH = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get as (this: unknown) => number;

/**
 * The host's own copy of bytes a plugin handed back, or why they are refused. The length is read from the array itself
 * (a proxy or a subclass cannot answer for it), and the copy is what is checked and passed on.
 */
function pluginBytes(bytes: unknown, limit: number): Uint8Array | "empty" | "too-large" {
  try {
    if (!(bytes instanceof Uint8Array)) return "empty";
    const length = TYPED_ARRAY_LENGTH.call(bytes);
    if (length === 0) return "empty";
    if (length > limit) return "too-large";
    const copy = new Uint8Array(length);
    copy.set(bytes);
    return copy.byteLength === length ? copy : "empty";
  } catch {
    return "empty";
  }
}

/** The audio format of a file by its first bytes: an Ogg container, a RIFF/WAVE file or MPEG audio (with or without ID3). */
export function audioFormatOf(bytes: Uint8Array): "mp3" | "opus" | "wav" | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 4 && b.toString("latin1", 0, 4) === "OggS") return "opus";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WAVE") return "wav";
  if (b.length >= 3 && b.toString("latin1", 0, 3) === "ID3") return "mp3";
  if (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) return "mp3";
  return undefined;
}

function wavDuration(bytes: Buffer): number | undefined {
  const end = bytes.readUInt32LE(4) + 8;
  if (end > bytes.length) return;
  let bytesPerSecond: number | undefined;
  let dataSize: number | undefined;
  for (let offset = 12; offset + 8 <= end;) {
    const id = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8;
    if (offset + size > end) return;
    if (id === "fmt " && bytesPerSecond === undefined) {
      if (size < 16) return;
      let audioFormat = bytes.readUInt16LE(offset);
      if (audioFormat === 0xfffe) {
        if (size < 40) return;
        const guid = bytes.toString("hex", offset + 24, offset + 40);
        if (guid === "0100000000001000800000aa00389b71") audioFormat = 1;
        else if (guid === "0300000000001000800000aa00389b71") audioFormat = 3;
        else return;
      }
      const channels = bytes.readUInt16LE(offset + 2);
      const sampleRate = bytes.readUInt32LE(offset + 4);
      const byteRate = bytes.readUInt32LE(offset + 8);
      const blockAlign = bytes.readUInt16LE(offset + 12);
      const bitsPerSample = bytes.readUInt16LE(offset + 14);
      const supportedBits = audioFormat === 1 ? [8, 16, 24, 32] : audioFormat === 3 ? [32, 64] : [];
      if (!supportedBits.includes(bitsPerSample) || !channels || !sampleRate
        || blockAlign !== channels * (bitsPerSample / 8) || byteRate !== sampleRate * blockAlign) return;
      bytesPerSecond = sampleRate * blockAlign;
    }
    if (id === "data" && dataSize === undefined) dataSize = size;
    if (bytesPerSecond !== undefined && dataSize !== undefined) return dataSize / bytesPerSecond;
    offset += size + (size & 1); // RIFF pads odd-sized chunks to a word boundary.
  }
}

const MP3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_RATES = [44100, 48000, 32000];

function mp3Duration(bytes: Buffer): number | undefined {
  let offset = 0;
  if (bytes.toString("latin1", 0, 3) === "ID3") {
    if (bytes.length < 10) return;
    let size = 0;
    for (const digit of bytes.subarray(6, 10)) {
      if (digit > 127) return;
      size = size * 128 + digit;
    }
    const footer = bytes[3] === 4 && (bytes[5]! & 0x10) !== 0;
    offset = 10 + size + (footer ? 10 : 0);
  }
  let samples = 0;
  let sampleRate = 0;
  while (offset < bytes.length) {
    if (bytes.length - offset === 128 && bytes.toString("latin1", offset, offset + 3) === "TAG") break;
    if (offset + 4 > bytes.length) return;
    const header = bytes.readUInt32BE(offset);
    const version = (header >>> 19) & 3;
    if ((header >>> 21) !== 0x7ff || version === 1 || ((header >>> 17) & 3) !== 1) return; // Layer III only.
    const kbps = (version === 3 ? MP3_KBPS_V1 : MP3_KBPS_V2)[(header >>> 12) & 15];
    const baseRate = MP3_RATES[(header >>> 10) & 3];
    if (!kbps || !baseRate) return;
    const rate = baseRate / (version === 3 ? 1 : version === 2 ? 2 : 4);
    if (sampleRate && rate !== sampleRate) return;
    sampleRate = rate;
    const frameSamples = version === 3 ? 1152 : 576;
    const padding = (header >>> 9) & 1;
    offset += Math.floor(frameSamples * kbps * 1000 / (8 * rate)) + padding;
    if (offset > bytes.length) return;
    samples += frameSamples;
  }
  // Sum samples before dividing so exact 3 s and 300 s boundaries stay inclusive.
  return sampleRate ? samples / sampleRate : undefined;
}

function bareMime(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase().split(";")[0]!.trim() : "";
}

interface ChosenPlugin<K extends PluginMediaKind> {
  pluginId: string;
  backend: PluginMediaBackend<K>;
}

interface GeminiResult {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean; inlineData?: { data?: string; mimeType?: string } }[] } }[];
  predictions?: { bytesBase64Encoded?: string }[];
}

const rejectionMessages = {
  unsupported_format: "llm.media.unsupportedFormat",
  content_blocked: "llm.media.contentBlocked",
  invalid_parameter: "llm.media.invalidParameter",
  model_unavailable: "llm.media.modelUnavailable",
  session_expired: "llm.media.sessionExpired",
} as const;

/** Read only known error fields. Never interpolate a provider's text, even in diagnostics. */
function rejection(error: unknown): { reason: keyof typeof rejectionMessages; incompatible?: 1 } | undefined {
  if (!error || typeof error !== "object") return;
  const { code, status, type, param, message, details } = error as Record<string, unknown>;
  const codes = [code, status, type].filter((v) => typeof v === "string").map((v) => v.toLowerCase());
  const fields: unknown[] = [...codes, param, message];
  if (Array.isArray(details)) for (const detail of details) {
    fields.push(detail?.reason, detail?.field, detail?.type, detail?.code, detail?.param, detail?.message);
    if (Array.isArray(detail?.fieldViolations)) for (const violation of detail.fieldViolations) {
      fields.push(violation?.field, violation?.description);
    }
  }
  const text = fields.filter((v) => typeof v === "string").join("\n").toLowerCase();
  if (/\b(?:content[_ -](?:blocked|filter(?:ed)?|policy_violation)|safety(?:_violation)?|recitation|prohibited[_ -]content|blocklist|blocked[_ -]content)\b/.test(text)) return { reason: "content_blocked" };
  if (/\b(?:(?:invalid_)?previous_interaction_id|(?:invalid|expired)[_ -]session|session[_ -](?:invalid|expired|not_found))\b/.test(text) || param === "session") return { reason: "session_expired" };
  if (/\b(?:invalid[_ -])?(?:duration(?:_sec|_seconds)?|resolution|aspect[_ ]?ratio|invalid_parameter)\b/.test(text)) return { reason: "invalid_parameter" };
  if (/\b(?:invalid[_ -]model(?:_id)?|model[_ -](?:not[_ -]found|unavailable|invalid|not supported))\b/.test(text) || param === "model") return { reason: "model_unavailable" };
  // Only a rejection of the route or its wire fields permits a second transport.
  const routeRejected = codes.some((v) => ["unsupported_endpoint", "unsupported_protocol", "interactions_not_supported"].includes(v));
  const fieldRejected = codes.some((v) => ["unknown_field", "unsupported_field", "unsupported_parameter"].includes(v))
    && (param === "response_format" || param === "response_modalities");
  const unknownField = typeof message === "string" && /^(?:invalid json payload received\. )?(?:unknown (?:field|name)|unsupported (?:field|parameter))[: ]+["']?response_(?:format|modalities)["']?(?:: cannot find field)?\.?$/i.test(message);
  if (routeRejected || fieldRejected || unknownField) {
    return { reason: "unsupported_format", incompatible: 1 };
  }
  if (/\b(?:(?:invalid_|unsupported_)?response_format|response_modalities|unsupported[_ -](?:format|field|parameter)|unknown[_ -]field)\b/.test(text)) return { reason: "unsupported_format" };
}

async function mediaHttpError(response: Response, signal: AbortSignal) {
  const { status } = response;
  const retryAfter = retryAfterHeadersMs(response.headers, Date.now());
  let diagnostic;
  if (status === 400 || status === 422) {
    const body = await boundedJson(response, signal, 8192);
    diagnostic = rejection(body?.error);
  } else void response.body?.cancel().catch(() => {});
  return waiting(new ToolError(msg("llm.media.httpFailed", {
    status, ...diagnostic, detail: diagnostic ? msg(rejectionMessages[diagnostic.reason]) : "",
  })), retryAfter);
}

async function readBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new ToolError(response.ok ? msg("llm.media.tooLarge") : msg("llm.media.httpFailed", { status: response.status, detail: "" }));
  }
  if (!response.body) throw new ToolError(msg("llm.media.noData"));
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new ToolError(msg("llm.media.tooLarge"));
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks, length));
}

function geminiEndpoint(target: ResolvedTarget, method: string): string {
  return `models/${encodeURIComponent(target.modelId.replace(/^models\//, ""))}:${method}`;
}

/** Which protocols an optional slot can be served over. */
function speaks(slot: MultimodalSlotName, protocol: string): boolean {
  if (slot === "music" || slot === "video") return protocol === "gemini";
  return protocol === "openai" || protocol === "openai-responses" || protocol === "gemini";
}

function embedderModel({ provider, modelId }: ResolvedTarget): string {
  return JSON.stringify([provider.id, provider.protocol, Bun.hash(provider.baseUrl).toString(16), modelId]);
}

/**
 * Optional slots use their own endpoints and never fail over to a text model.
 * A captured embedder stays bound to a single model. After a failure the next
 * lookup can select a backup with its own index key, even across a restart.
 */
/** The wait a provider named in the headers of a refusal, kept beside the error that reports it. */
const namedWaits = new WeakMap<ToolError, number>();
function waiting(err: ToolError, retryAfterMs: number | undefined): ToolError {
  if (retryAfterMs !== undefined) namedWaits.set(err, retryAfterMs);
  return err;
}

/** The class of the failure behind a timeout or a generic media error, kept beside the error that reports it (DU-33). */
const failureClasses = new WeakMap<ToolError, UsageErrorClass>();
const nonRetryable = new WeakSet<ToolError>();
function classed(err: ToolError, failure: UsageErrorClass): ToolError {
  failureClasses.set(err, failure);
  return err;
}

/**
 * Why a media call failed, as a usage error class (DU-33): what the call itself saw when it was kept, else read from
 * the status of a refusal (a 429 is a rate limit, a 503 a server error, whatever wait it named). Never the provider's text.
 */
export function mediaFailureClass(err: unknown): UsageErrorClass {
  if (!(err instanceof ToolError)) return usageErrorClass(err);
  const kept = failureClasses.get(err);
  if (kept) return kept;
  const key = err.msg?.key;
  if (key === "llm.media.timeout") return "timeout";
  const status = Number(err.msg?.params?.status);
  if ((key === "llm.media.httpFailed" || key === "llm.media.speechRefused") && Number.isInteger(status) && status >= 400) {
    return usageErrorClass(new LlmError("media request failed", status));
  }
  return "other";
}

export interface EmbeddingStatus {
  state: "ready" | "cooling" | "provider_disabled" | "unconfigured";
  model: string | null;
  coolingUntil: number | null;
}

interface GenerationOptions {
  subject?: BudgetSubject;
  signal?: AbortSignal;
  sessionId?: string;
  scopeKey?: string;
  callerId?: string | null;
  durationSec?: number;
  useAttachedImages?: boolean;
}

function referenceImages(refs: readonly { mimeType: string; base64: string }[]) {
  return refs.map(({ base64, mimeType }): InteractionInput => {
    if (typeof base64 !== "string" || base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw new ToolError(msg("llm.media.tooLarge"));
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length > MAX_IMAGE_BYTES || !mimeType || imageMime(bytes) !== mimeType) throw new ToolError(msg("llm.media.noImage"));
    return { type: "image", mime_type: mimeType, data: base64 };
  });
}

function geminiVoice(value: string | undefined): string {
  const voice = value?.trim();
  if (!voice) return "Kore";
  const mapped: Record<string, string> = {
    alloy: "Kore", nova: "Kore", shimmer: "Kore", echo: "Charon", onyx: "Charon", fable: "Puck",
  };
  if (mapped[voice.toLowerCase()]) return mapped[voice.toLowerCase()]!;
  return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(voice) ? voice : "Kore";
}

function pcmWav(bytes: Uint8Array, sampleRate: number, channels: number): Uint8Array {
  const output = new Uint8Array(44 + bytes.byteLength);
  const view = new DataView(output.buffer);
  output.set(Buffer.from("RIFF"), 0);
  view.setUint32(4, 36 + bytes.byteLength, true);
  output.set(Buffer.from("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  output.set(Buffer.from("data"), 36);
  view.setUint32(40, bytes.byteLength, true);
  output.set(bytes, 44);
  return output;
}

function geminiSpeechAudio(raw: GeminiResult): { bytes: Uint8Array; mime: string; extension: string } {
  const inline = raw.candidates?.[0]?.content?.parts?.find((part) => part.inlineData?.data)?.inlineData;
  if (!inline || typeof inline.data !== "string") throw new ToolError(msg("llm.media.noAudio"));
  const bytes = Buffer.from(inline.data, "base64");
  if (!bytes.length || bytes.length > MAX_GENERATED_BYTES) throw new ToolError(msg("llm.media.tooLarge"));
  const mime = bareMime(inline.mimeType);
  if (mime === "audio/l16" || mime === "audio/pcm") {
    const params = new Map((inline.mimeType ?? "").split(";").slice(1).map((part) => {
      const [key, value] = part.trim().split("=", 2);
      return [key?.toLowerCase(), value] as const;
    }));
    const sampleRate = Number(params.get("rate") ?? 24000);
    const channels = Number(params.get("channels") ?? 1);
    if (bytes.length > MAX_GENERATED_BYTES - 44 || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000
      || !Number.isInteger(channels) || channels < 1 || channels > 2 || bytes.length % (channels * 2) !== 0) {
      throw new ToolError(msg("llm.media.noAudio"));
    }
    return { bytes: pcmWav(bytes, sampleRate, channels), mime: "audio/wav", extension: "wav" };
  }
  const formats: Record<string, { mime: string; extension: string }> = {
    "audio/wav": { mime: "audio/wav", extension: "wav" },
    "audio/mpeg": { mime: "audio/mpeg", extension: "mp3" },
    "audio/mp3": { mime: "audio/mpeg", extension: "mp3" },
    "audio/ogg": { mime: "audio/ogg", extension: "ogg" },
    "audio/opus": { mime: "audio/ogg", extension: "ogg" },
  };
  const format = formats[mime];
  if (!format || audioFormatOf(bytes) !== (format.extension === "ogg" ? "opus" : format.extension === "wav" ? "wav" : "mp3")) {
    throw new ToolError(msg("llm.media.noAudio"));
  }
  return { bytes, ...format };
}

export class MultimodalClient {
  /** A thought signature must accompany the original output. Keep at most two originals in RAM for quick replies without attachments. */
  private readonly recentMedia = new Map<string, { bytes: Uint8Array; mime: string; timer: ReturnType<typeof setTimeout> }>();
  /** When each embedding model's failure was last logged: one line a minute says why, without flooding the log. */
  private readonly embedFailureLoggedAt = new Map<string, number>();
  private readonly batchUnsupported = new Set<string>();
  private readonly pluginInflight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly llm: LlmRegistry,
    private readonly repos: Pick<Repos, "providers" | "usage" | "mediaSessions">,
    private readonly log?: Pick<Logger, "warn">,
    /**
     * The operator's own choices: the voice a speech request uses when it names none (`ttsVoice`), and the plugin
     * chosen for a slot (`mediaPlugins`) among the backends running plugins registered (`plugins`).
     */
    private readonly defaults: {
      voice?: () => string;
      plugins?: Pick<PluginMediaProviders, "get" | "list">;
      pluginFor?: (kind: PluginMediaKind) => string | null | undefined;
    } = {},
  ) {}

  /** The speech, transcription or image backends running plugins offer (DU-31). */
  listPluginProviders(kind: PluginMediaKind): PluginMediaProviderInfo[] {
    return this.defaults.plugins?.list(kind) ?? [];
  }

  /**
   * The plugin backend a call goes to: the one named (`plugin`, a console test of one backend) or the one the
   * operator chose for the slot. A chosen plugin that is not running leaves the slot to its model; a named one fails.
   */
  private chosenPlugin<K extends PluginMediaKind>(kind: K, named?: string): ChosenPlugin<K> | undefined {
    const pluginId = named ?? this.defaults.pluginFor?.(kind) ?? undefined;
    if (!pluginId) return undefined;
    const backend = this.defaults.plugins?.get(kind, pluginId);
    if (backend) return { pluginId, backend };
    if (named !== undefined) throw new ToolError(msg("llm.media.providerUnavailable", { slot: kind }));
    return undefined;
  }

  /** Speech models that refused Opus and answered MP3: asked for MP3 from then on. */
  private readonly mp3Only = new Set<string>();

  /**
   * Whether the slot can serve now, as a call for the conversation `scopeKey` would find it. A plugin chosen for the
   * slot and running overrides the slot's model (`chosenPlugin`), so then the answer is whether the plugin is switched
   * on there: a plugin that is off in that conversation never reports the slot as available, and the call is refused
   * the same way. Only with no chosen plugin does the slot's own model decide.
   */
  configured(slot: MultimodalSlotName, scopeKey?: string): boolean {
    const kind = PLUGIN_MEDIA_KINDS.find((name) => name === slot);
    if (kind) {
      const plugin = this.chosenPlugin(kind);
      if (plugin) return scopeKey === undefined || plugin.backend.enabledIn?.(scopeKey) !== false;
    }
    try {
      return this.resolve(slot) !== null;
    } catch {
      return false;
    }
  }

  /**
   * One real request to the slot's model. With `model`, to that model of a provider instead: the test of a row in the
   * model list, which may be a speech or an embedding model no slot uses yet.
   */
  async probe(kind: Exclude<ModelKind, "chat">, signal?: AbortSignal, model?: ModelRef): Promise<{ ok: true; latencyMs: number }> {
    const slot = MEDIA_PROBE_SLOTS.find((name) => name === kind);
    if (kind === "music" || kind === "video") throw new ToolError(msg("llm.media.noProbe", { slot: kind }));
    if (!slot) throw new ToolError(msg("llm.media.failed", { slot: kind }));
    let target: ResolvedTarget | undefined;
    if (model) {
      const resolved = this.resolveRef(slot, model);
      if (!resolved) throw new ToolError(msg("llm.media.providerUnavailable", { slot }));
      if (!speaks(slot, resolved.provider.protocol)) throw new ToolError(msg("llm.media.protocolUnsupported", { slot, protocol: resolved.provider.protocol }));
      const mismatch = this.wrongKind(slot, resolved);
      if (mismatch) throw new ToolError(msg("llm.media.wrongKind", { model: `${resolved.provider.id}/${resolved.modelId}`, kind: mismatch, slot }));
      target = resolved;
    } else if (slot === "embedding" || !this.chosenPlugin(slot)) {
      this.require(slot);
    }
    const started = performance.now();
    switch (slot) {
      case "stt": {
        // One second of silent 8 kHz mono PCM exercises the audio endpoint without uploading user media.
        const wav = Buffer.alloc(44 + 16_000);
        wav.write("RIFF");
        wav.writeUInt32LE(wav.length - 8, 4);
        wav.write("WAVEfmt ", 8);
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(8000, 24);
        wav.writeUInt32LE(16_000, 28);
        wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34);
        wav.write("data", 36);
        wav.writeUInt32LE(wav.length - 44, 40);
        await this.transcribe(wav, { mime: "audio/wav", filename: "silence.wav", signal, target, [OPERATOR_TEST]: true });
        break;
      }
      case "tts":
        await this.synthesize("Model connection test.", { format: "opus", signal, target, [OPERATOR_TEST]: true });
        break;
      case "image":
        await this.generateImage("A simple blue circle on a white background.", { signal, target, [OPERATOR_TEST]: true });
        break;
      case "embedding":
        if (target) await this.embedOnce(target, ["Model connection test."], signal);
        else if (!await this.embed("Model connection test.", signal)) throw new ToolError(msg("llm.media.noVector"));
        break;
    }
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  }

  private wrongKind(slot: MultimodalSlotName, target: ResolvedTarget): ModelKind | null {
    return kindMismatch(target.provider, target.modelId, this.repos.providers.getModel(target.provider.id, target.modelId), slot);
  }

  private resolveRef(slot: MultimodalSlotName, ref: ModelRef): ResolvedTarget | null {
    const provider = this.repos.providers.get(ref.providerId);
    if (!provider?.enabled) return null;
    const saved = this.repos.providers.getModel(provider.id, ref.modelId);
    if (saved && !saved.enabled) return null;
    const slotRow = this.repos.providers.getSlot(slot);
    const settings = slotRow ?? SLOT_DEFAULTS[slot];
    return {
      provider: this.llm.effectiveProvider(provider, ref.modelId),
      modelId: ref.modelId,
      temperature: settings.temperature,
      maxTokens: settings.maxTokens,
      timeoutMs: settings.timeoutMs,
      reasoningEffort: slotRow?.reasoningEffort ?? null,
    };
  }

  private resolve(slot: MultimodalSlotName): ResolvedTarget | null {
    if (!this.repos.providers.getSlot(slot)) return null;
    let target: ResolvedTarget;
    try {
      target = this.llm.resolve(slot);
    } catch {
      const backup = this.backups(slot)[0];
      if (backup) return backup;
      throw new ToolError(msg("llm.media.providerUnavailable", { slot }));
    }
    const protocol = target.provider.protocol;
    if (!speaks(slot, protocol)) throw new ToolError(msg("llm.media.protocolUnsupported", { slot, protocol }));
    const mismatch = this.wrongKind(slot, target);
    if (mismatch) {
      const backup = this.backups(slot)[0];
      if (backup) {
        this.log?.warn("multimodal slot model has wrong kind; using backup", {
          slot,
          model: `${target.provider.id}/${target.modelId}`,
          kind: mismatch,
          backup: `${backup.provider.id}/${backup.modelId}`,
        });
        return backup;
      }
      throw new ToolError(msg("llm.media.wrongKind", { model: `${target.provider.id}/${target.modelId}`, kind: mismatch, slot }));
    }
    return target;
  }

  /** The slot's own backup models that can be asked: their provider exists, is switched on, speaks a protocol the slot knows and matches its kind. */
  private backups(slot: MultimodalSlotName): ResolvedTarget[] {
    const out: ResolvedTarget[] = [];
    for (const ref of this.repos.providers.getSlot(slot)?.fallbacks ?? []) {
      const target = this.resolveRef(slot, ref);
      if (target && speaks(slot, target.provider.protocol) && !this.wrongKind(slot, target)) out.push(target);
    }
    return out;
  }

  /** Current state of the embedding slot, distinguishing a cooling model or disabled provider from an unconfigured slot. */
  embeddingStatus(): EmbeddingStatus {
    const slot = this.repos.providers.getSlot("embedding");
    if (!slot) return { state: "unconfigured", model: null, coolingUntil: null };
    let target: ResolvedTarget | null;
    try {
      target = this.resolve("embedding");
    } catch {
      const provider = this.repos.providers.get(slot.providerId);
      if (provider && !provider.enabled) {
        return { state: "provider_disabled", model: `${slot.providerId}/${slot.modelId}`, coolingUntil: null };
      }
      return { state: "unconfigured", model: null, coolingUntil: null };
    }
    if (!target) return { state: "unconfigured", model: null, coolingUntil: null };
    if (!this.llm.isCooling(target)) {
      return { state: "ready", model: `${target.provider.id}/${target.modelId}`, coolingUntil: null };
    }
    const backups = this.backups("embedding");
    const readyBackup = backups.find((backup) => !this.llm.isCooling(backup));
    if (readyBackup) {
      return { state: "ready", model: `${readyBackup.provider.id}/${readyBackup.modelId}`, coolingUntil: null };
    }
    const candidates = [target, ...backups];
    const expiries = candidates
      .map((candidate) => this.llm.cooldownUntil(candidate))
      .filter((until): until is number => until !== null);
    return {
      state: "cooling",
      model: `${target.provider.id}/${target.modelId}`,
      coolingUntil: expiries.length ? Math.min(...expiries) : null,
    };
  }

  /** Runs `operation` on the slot's model, then on each backup while it fails. A request the caller gave up on is not tried again. */
  private async withBackups<T>(
    slot: MultimodalSlotName, primary: ResolvedTarget, signal: AbortSignal | undefined,
    operation: (target: ResolvedTarget) => Promise<T>, only = false, accepted?: () => boolean,
  ): Promise<T> {
    try {
      return await operation(primary);
    } catch (err) {
      let last = err;
      if (err instanceof ToolError && nonRetryable.has(err)) throw err;
      // A model that was named (a connection test) is the only one asked.
      for (const target of only ? [] : this.backups(slot)) {
        if (signal?.aborted || accepted?.() || !(last instanceof ToolError)) break;
        const reason = last.msg?.params?.reason;
        if (reason === "content_blocked" || reason === "invalid_parameter" || reason === "session_expired") break;
        if ((slot === "music" || slot === "video" || slot === "image")
          && (last.msg?.key === "llm.media.timeout" || [400, 422].includes(Number(last.msg?.params?.status)))) break;
        if (target.provider.id === primary.provider.id && target.modelId === primary.modelId) continue;
        try {
          return await operation(target);
        } catch (next) {
          last = next;
        }
      }
      throw last;
    }
  }

  private require(slot: MultimodalSlotName): ResolvedTarget {
    const target = this.resolve(slot);
    if (!target) throw new ToolError(msg("llm.media.slotMissing", { slot }));
    return target;
  }

  private async run<T>(
    slot: MultimodalSlotName,
    target: ResolvedTarget,
    { signal, subject = {} }: { signal?: AbortSignal; subject?: BudgetSubject },
    operation: (signal: AbortSignal, usage: MediaUsage) => Promise<T>,
  ): Promise<{ value: T; latencyMs: number }> {
    this.llm.budget?.assert(subject);
    const started = performance.now();
    const timeout = AbortSignal.timeout(target.timeoutMs);
    const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const usage: MediaUsage = {};
    let ok = false;
    let failure: UsageErrorClass = "other";
    try {
      deadline.throwIfAborted();
      const value = await operation(deadline, usage);
      deadline.throwIfAborted();
      ok = true;
      return { value, latencyMs: Math.round(performance.now() - started) };
    } catch (err) {
      if (err instanceof ToolError && err.msg?.key === "llm.media.httpFailed" && !signal?.aborted) {
        failure = mediaFailureClass(err);
        throw err;
      }
      failure = signal?.aborted ? "cancelled" : timeout.aborted ? "timeout" : mediaFailureClass(err);
      if (deadline.aborted) throw classed(new ToolError(msg("llm.media.timeout")), failure);
      if (err instanceof ToolError) throw err;
      // HTTP bodies, URLs and fetch errors can contain credentials or private media.
      throw classed(new ToolError(msg("llm.media.failed", { slot })), failure);
    } finally {
      try {
        const { chars, ...tokens } = usage;
        const capabilities = this.llm.capabilities(target.provider, target.modelId);
        this.repos.usage.record({
          slot, purpose: slot === "embedding" ? "embedding" : "media", providerId: target.provider.id, modelId: target.modelId, ok, errorClass: ok ? "" : failure,
          scopeKey: subject.scopeKey ?? undefined, callerKey: subject.callerKey ?? undefined,
          // A speech model priced per character costs what it read aloud (DU-91); otherwise its tokens are priced.
          costMicroUsd: chars !== undefined && capabilities.pricePerMChars !== null ? Math.max(0, Math.round(chars * capabilities.pricePerMChars))
            : tokens.inputTokens === undefined && tokens.outputTokens === undefined ? null
            : usageCostMicroUsd(capabilities, { inputTokens: 0, outputTokens: 0, ...tokens }, target.provider.protocol),
          latencyMs: Math.round(performance.now() - started), ...tokens,
        });
      } catch {
        // Telemetry must never change the inference result.
      }
    }
  }

  private post(target: ResolvedTarget, path: string, body: object, signal: AbortSignal, geminiMedia = false): Promise<Response> {
    const multipart = body instanceof FormData;
    const payload = multipart ? body : JSON.stringify(body);
    return this.llm.withKeys(target, async ({ provider }) => {
      const headers = baseHeaders(provider, null, {
        ...authHeaders(provider),
        ...(path === "audio/speech" ? { accept: "audio/*" } : {}),
      });
      if (multipart) delete headers["content-type"]; // Fetch supplies the multipart boundary.
      const response = geminiMedia && typeof payload === "string"
        ? await fetchGeminiMedia(provider, path, headers, payload, signal)
        : await fetch(joinUrl(provider.baseUrl, path), {
          ...llmFetchOptions(provider.id), method: "POST", headers, signal, redirect: "error", body: payload,
        });
      if (response.status !== 401 && response.status !== 429) return response;
      await response.body?.cancel();
      throw new LlmError("media request refused", response.status, undefined, { retryAfterMs: retryAfterHeadersMs(response.headers, Date.now()) });
    }, () => signal.aborted).catch((err) => {
      if (err instanceof LlmError && err.status) throw waiting(new ToolError(msg("llm.media.httpFailed", { status: err.status, detail: "" })), err.retryAfterMs);
      throw err;
    });
  }

  private async json<T>(
    target: ResolvedTarget, path: string, body: object, signal: AbortSignal, usage: Partial<LlmUsage>, limit = 1024 * 1024,
    request?: { accepted: boolean; geminiMedia?: boolean },
  ): Promise<T> {
    const response = await this.post(target, path, body, signal, request?.geminiMedia);
    if (!response.ok) throw await mediaHttpError(response, signal);
    // Even a malformed success may have been billed. Never generate twice on a backup.
    if (request) request.accepted = true;
    const raw = JSON.parse(new TextDecoder().decode(await readBytes(response, limit))) as T & {
      usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number;
        total_input_tokens?: number; total_output_tokens?: number; total_cached_tokens?: number };
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number };
    };
    const input = raw?.usage?.prompt_tokens ?? raw?.usage?.input_tokens ?? raw?.usage?.total_input_tokens ?? raw?.usageMetadata?.promptTokenCount;
    const output = raw?.usage?.completion_tokens ?? raw?.usage?.output_tokens ?? raw?.usage?.total_output_tokens ?? raw?.usageMetadata?.candidatesTokenCount;
    const cached = raw?.usage?.total_cached_tokens ?? raw?.usageMetadata?.cachedContentTokenCount;
    if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0) usage.inputTokens = input;
    if (typeof output === "number" && Number.isSafeInteger(output) && output >= 0) usage.outputTokens = output;
    if (typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0) usage.cachedTokens = cached;
    return raw;
  }

  async transcribe(audio: Uint8Array, opts: {
    subject?: BudgetSubject; mime?: string; filename?: string; language?: string; signal?: AbortSignal; target?: ResolvedTarget;
    /** A plugin's transcription backend to use instead of the slot (its plugin id). */
    plugin?: string;
    [OPERATOR_TEST]?: true;
  }): Promise<{ text: string; latencyMs: number; language?: string } | null> {
    const plugin = opts.target ? undefined : this.chosenPlugin("stt", opts.plugin);
    const primary = plugin ? null : opts.target ?? this.resolve("stt");
    if (!plugin && !primary) return null;
    if (!audio.byteLength || audio.byteLength > MAX_TRANSCRIPTION_BYTES) throw new ToolError(msg("llm.media.audioSize"));
    const filename = opts.filename?.split(/[\\/]/).pop()?.trim().slice(-120);
    const extension = filename?.split(".").pop()?.toLowerCase() ?? "";
    const mime = opts.mime?.toLowerCase().split(";")[0]?.trim();
    const audioMime = mime?.startsWith("audio/") ? mime : Object.hasOwn(INPUT_MIMES, extension) ? INPUT_MIMES[extension]! : "audio/wav";
    if (plugin) {
      const language = typeof opts.language === "string" && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(opts.language) ? opts.language : undefined;
      const request = {
        bytes: Uint8Array.from(audio), mime: audioMime,
        ...(filename ? { filename } : {}), ...(language ? { language } : {}),
      };
      const { value, latencyMs } = await this.viaPlugin("stt", plugin, opts, {}, (signal) => plugin.backend.call(request, signal), (raw) => {
        const result = raw as { text?: unknown; language?: unknown } | null;
        if (typeof result?.text !== "string") throw new ToolError(msg("llm.media.noTranscript"));
        const heard = typeof result.language === "string" && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(result.language) ? result.language : undefined;
        // A transcript is untrusted text: registered secrets are masked before anyone reads it.
        return { text: redact(result.text).trim().slice(0, PLUGIN_TRANSCRIPT_CHARS), ...(heard ? { language: heard } : {}) };
      });
      return { ...value, latencyMs };
    }
    return this.withBackups("stt", primary!, opts.signal, async (target) => {
      const { value: text, latencyMs } = await this.run("stt", target, opts, async (signal, usage) => {
        if (target.provider.protocol === "gemini") {
          const raw = await this.json<GeminiResult>(target, geminiEndpoint(target, "generateContent"), {
            contents: [{ role: "user", parts: [
              { text: "Transcribe the audio verbatim in its original language. Return only the transcript." },
              { inlineData: { mimeType: audioMime, data: Buffer.from(audio).toString("base64") } },
            ] }],
            generationConfig: { maxOutputTokens: target.maxTokens, temperature: target.temperature },
          }, signal, usage, Math.ceil(MAX_GENERATED_BYTES * 4 / 3) + 128 * 1024);
          const parts = raw.candidates?.[0]?.content?.parts;
          if (!parts) throw new ToolError(msg("llm.media.noTranscript"));
          return parts.filter((part) => !part.thought && typeof part.text === "string").map((part) => part.text).join("");
        }
        const form = new FormData();
        const defaultExtension = Object.keys(INPUT_MIMES).find((ext) => INPUT_MIMES[ext] === audioMime) ?? "wav";
        form.set("model", target.modelId);
        form.set("file", new Blob([Uint8Array.from(audio)], { type: audioMime }),
          filename?.includes(".") ? filename : `${filename || "audio"}.${defaultExtension}`);
        const raw = await this.json<{ text?: string }>(target, "audio/transcriptions", form, signal, usage);
        if (typeof raw.text !== "string") throw new ToolError(msg("llm.media.noTranscript"));
        return raw.text;
      });
      return { text: redact(text).trim(), latencyMs };
    }, !!opts.target);
  }

  /**
   * Speech for `text`. Services differ in the voices and formats they have (an OpenAI voice name means nothing to a
   * service with its own voices; some answer MP3 only), so a request the service refuses as a request is asked again:
   * first in MP3, then with the operator's voice when the one asked for was another. The answer says which format came.
   */
  async synthesize(text: string, opts: {
    subject?: BudgetSubject; voice?: string; format?: AudioFormat; speed?: number; signal?: AbortSignal; target?: ResolvedTarget;
    /** A plugin's speech backend to use instead of the slot (its plugin id). */
    plugin?: string;
    [OPERATOR_TEST]?: true;
  } = {}): Promise<{ bytes: Uint8Array; mime: string; extension: string }> {
    const wanted = opts.format ?? "mp3";
    const speed = typeof opts.speed === "number" && opts.speed >= 0.25 && opts.speed <= 4 ? opts.speed : undefined;
    const plugin = opts.target ? undefined : this.chosenPlugin("tts", opts.plugin);
    if (plugin) return this.synthesizeWithPlugin(plugin, text, wanted, { ...opts, speed });
    const own = this.defaults.voice?.().trim() || DEFAULT_VOICE;
    const voices = [...new Set([opts.voice?.trim() || own, own])];
    return this.withBackups("tts", opts.target ?? this.require("tts"), opts.signal, async (target) => {
      const key = `${target.provider.id}/${target.modelId}`;
      if (target.provider.protocol === "gemini") {
        const { value: audio } = await this.run("tts", target, opts, async (signal, usage) => {
          const spoken = redact(text);
          const raw = await this.json<GeminiResult>(target, geminiEndpoint(target, "generateContent"), {
            contents: [{ role: "user", parts: [{ text: spoken }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: geminiVoice(opts.voice ?? this.defaults.voice?.()) } } },
            },
          }, signal, usage);
          usage.inputTokens = estimateTokens(spoken);
          usage.chars = [...spoken].length;
          return geminiSpeechAudio(raw);
        });
        return audio;
      }
      const formats = [...new Set<AudioFormat>(this.mp3Only.has(key) ? ["mp3"] : [wanted, "mp3"])];
      let refused: unknown;
      for (const voice of voices) {
        for (const format of formats) {
          try {
            const { value: bytes } = await this.run("tts", target, opts, async (signal, usage) => {
              const response = await this.post(target, "audio/speech", {
                model: target.modelId, input: text, voice, response_format: format, ...(speed !== undefined ? { speed } : {}),
              }, signal);
              if (!response.ok) throw await mediaHttpError(response, signal);
              const bytes = await readBytes(response, MAX_GENERATED_BYTES);
              if (!bytes.length) throw new ToolError(msg("llm.media.noAudio"));
              // A speech endpoint reports no usage: the text spoken is counted as input, so speech adds to the daily budgets,
              // and its characters are what a price per million characters is charged on.
              usage.inputTokens = estimateTokens(text);
              usage.chars = [...text].length;
              return bytes;
            });
            if (format !== wanted) this.mp3Only.add(key);
            return { bytes, mime: AUDIO_FORMATS[format], extension: AUDIO_EXTENSIONS[format] };
          } catch (err) {
            const status = err instanceof ToolError && err.msg?.key === "llm.media.httpFailed" ? Number(err.msg.params?.status) : 0;
            if (err instanceof ToolError && err.msg?.params?.reason) throw err;
            if (!REFUSED_REQUEST.has(status) || opts.signal?.aborted) throw err;
            refused = waiting(new ToolError(msg("llm.media.speechRefused", { status, voice })), namedWaits.get(err as ToolError));
          }
        }
      }
      throw refused;
    }, !!opts.target);
  }

  private mediaSession(kind: "image" | "music" | "video", opts: GenerationOptions) {
    const scopeKey = opts.subject?.scopeKey ?? opts.scopeKey;
    const session = opts.sessionId && scopeKey ? this.repos.mediaSessions.getById(opts.sessionId, scopeKey) : null;
    let pinned: ResolvedTarget | undefined;
    if (opts.sessionId !== undefined) {
      const fresh = kind === "music" ? "a fresh track" : kind === "image" ? "a fresh image" : "a fresh video";
      if (!session || !opts.callerId || session.ownerUserId !== opts.callerId
        || session.scopeKey !== scopeKey || session.mediaKind !== kind || (opts.scopeKey && opts.scopeKey !== scopeKey)) {
        throw new ToolError(`This ${kind} session is missing or expired in this conversation. Generate ${fresh}.`);
      }
      const original = this.resolveRef(kind, session);
      // Operators can assign an unlisted model directly to the slot without a provider_models row.
      const slot = this.repos.providers.getSlot(kind);
      const assigned = slot && [slot, ...slot.fallbacks].some((ref) =>
        ref.providerId === session.providerId && ref.modelId === session.modelId);
      if (!original || this.wrongKind(kind, original)
        || (!assigned && !this.repos.providers.getModel(session.providerId, session.modelId))) {
        throw new ToolError(`The original provider or ${kind} model is disabled or unavailable. Generate ${fresh}.`);
      }
      if (original.provider.protocol !== "gemini" || !["interactions", "generateContent"].includes(session.transport)) {
        throw new ToolError(`This ${kind} provider does not support editing. Generate ${fresh}.`);
      }
      pinned = original;
    }
    return { scopeKey, session, pinned };
  }

  private rememberMedia(key: string, bytes: Uint8Array, mime: string) {
    const drop = (id: string) => {
      clearTimeout(this.recentMedia.get(id)?.timer);
      this.recentMedia.delete(id);
    };
    drop(key);
    if (this.recentMedia.size >= 2) drop(this.recentMedia.keys().next().value!);
    const timer = setTimeout(() => this.recentMedia.delete(key), 10 * 60_000);
    timer.unref();
    this.recentMedia.set(key, { bytes, mime, timer });
  }

  async generateMusic(prompt: string, opts: GenerationOptions & {
    lyrics?: string; instrumental?: boolean;
    referenceAudio?: { base64: string; mimeType: string; durationSec?: number };
    referenceImages?: readonly { mimeType: string; base64: string }[];
    useAttachedImages?: boolean;
  } = {}) {
    const input: InteractionInput[] = [];
    const audio = opts.referenceAudio;
    if (audio) {
      if (audio.base64.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4) throw new ToolError("Reference audio exceeds 10 MiB.");
      const bytes = Buffer.from(audio.base64, "base64");
      const mime = audioMime(bytes);
      if ((mime !== "audio/mpeg" && mime !== "audio/wav") || audio.mimeType !== mime) {
        throw new ToolError("Provide instrumental MP3 or WAV audio up to 10 MiB.");
      }
      const measured = mime === "audio/wav" ? wavDuration(bytes) : mp3Duration(bytes);
      if (measured === undefined) {
        throw new ToolError("Could not determine the instrumental reference duration. Attach a complete MP3 or WAV file.");
      }
      for (const seconds of [measured, audio.durationSec]) {
        if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 3 || seconds > 300)) {
          throw new ToolError("The instrumental reference duration must be 3 to 300 seconds.");
        }
      }
      input.push({ type: "audio", mime_type: mime, data: audio.base64 });
    }
    if (opts.useAttachedImages) {
      const refs = (opts.referenceImages ?? []).slice(0, 4);
      if (!refs.length) throw new ToolError("Attach at least one image to use it as music inspiration.");
      const images = referenceImages(refs);
      if (images.some((image) => image.type === "image" && image.mime_type === "image/gif")) {
        throw new ToolError("Lyria 3.5 image references must be JPEG, PNG or WebP.");
      }
      input.push(...images);
    }
    const text = [redact(prompt), opts.durationSec && `Duration: ${opts.durationSec} seconds.`,
      opts.instrumental && "Instrumental only, no vocals.", opts.lyrics && `Lyrics:\n${redact(opts.lyrics)}`].filter(Boolean).join("\n");
    input.push({ type: "text", text });
    const { revisedPrompt, ...result } = await this.generateTrackOrVideo("music", opts, { input, response_modalities: ["text", "audio"] });
    return { ...result, lyrics: revisedPrompt };
  }

  async generateVideo(prompt: string, opts: GenerationOptions & {
    resolution?: "360p" | "720p" | "1080p" | "4k" | "4K"; aspectRatio?: "16:9" | "9:16";
    referenceImages?: readonly { mimeType: string; base64: string }[]; firstFrameIndex?: number; lastFrameIndex?: number;
  } = {}) {
    const refs = opts.referenceImages ?? [];
    if (refs.length > 6) throw new ToolError("Use at most six reference images.");
    const { firstFrameIndex: first, lastFrameIndex: last } = opts;
    if (opts.aspectRatio !== undefined && !["16:9", "9:16"].includes(opts.aspectRatio)) throw new ToolError("Choose 16:9 or 9:16 for video.");
    if (opts.resolution !== undefined && !["360p", "720p", "1080p", "4k", "4K"].includes(opts.resolution)) throw new ToolError("Choose 360p, 720p, 1080p or 4k.");
    if (first !== undefined && last !== undefined && opts.durationSec !== undefined && opts.durationSec > 10) {
      throw new ToolError("Choose 3 to 10 seconds when using both first and last frames.");
    }
    for (const index of [first, last]) {
      if (index !== undefined && (!Number.isInteger(index) || index < 0 || index >= refs.length)) {
        throw new ToolError("Frame index is outside the supplied reference images (counting from zero).");
      }
    }
    if (first !== undefined && first === last) throw new ToolError("Choose different first and last frame indices.");
    // Omni takes keyframes in input order. Identify them explicitly when mixing in other references.
    const images = referenceImages(refs);
    const input = images.filter((_, index) => index !== first && index !== last);
    if (first !== undefined) input.unshift(images[first]!);
    if (last !== undefined) input.push(images[last]!);
    const text = [first !== undefined && "Use the first image as the first frame.",
      last !== undefined && "Use the last image as the last frame.", redact(prompt)].filter(Boolean).join("\n");
    input.push({ type: "text", text });
    return this.generateTrackOrVideo("video", opts, {
      input, response_modalities: ["video"],
      videoConfig: { duration: opts.durationSec === undefined ? undefined : `${opts.durationSec}s`,
        resolution: opts.resolution, aspect_ratio: opts.aspectRatio },
    });
  }

  private async generateTrackOrVideo(kind: "music" | "video", opts: GenerationOptions, request: InteractionRequest) {
    const { scopeKey, session, pinned } = this.mediaSession(kind, opts);
    const music = kind === "music";
    const [min, max] = music ? [30, 300] as const : [3, 15] as const;
    if (opts.durationSec !== undefined && (!Number.isInteger(opts.durationSec) || opts.durationSec < min || opts.durationSec > max)) {
      throw new ToolError(`Choose a duration of ${min} to ${max} whole seconds.`);
    }
    if (session && !music && (!session.interactionId || session.transport !== "interactions")) {
      throw new ToolError("This video has no interaction to continue. Generate a fresh video.");
    }
    const maxBytes = music ? MAX_GENERATED_MUSIC_BYTES : MAX_GENERATED_VIDEO_BYTES;
    const limit = Math.ceil(maxBytes / 3) * 4 + 256 * 1024;
    const state = { accepted: false, geminiMedia: true };
    const primary = pinned ?? this.require(kind);
    if (music && opts.useAttachedImages && !/(?:^|\/)lyria-3(?:\.|-|$)/i.test(primary.modelId.replace(/^models\//, ""))) {
      throw new ToolError("Attached image references require a Lyria 3 model, not Lyria 4.");
    }
    const needsLyria4 = music && (!!session || request.input.some((item) => item.type === "audio"));
    const singleTurn = (target: ResolvedTarget) => needsLyria4 && /(?:^|\/)lyria-(?!4(?:\.\d+)?(?:$|[-:@]))/i.test(target.modelId);
    return this.withBackups(kind, primary, opts.signal, async (target) => {
      const providerId = target.provider.id;
      const modelId = target.modelId;
      if (singleTurn(target)) throw new ToolError("Audio references and track edits require Lyria 4. Generate a new track from text with this model.");
      const key = (signature: string) => JSON.stringify([kind, scopeKey, opts.callerId, providerId, modelId, signature]);
      const { value } = await this.run(kind, target, opts, async (signal, usage) => {
        const cached = music && session?.thoughtSignature && this.recentMedia.get(key(session.thoughtSignature));
        const { bytes, revisedPrompt, transport, interactionId, thoughtSignature } = await requestInteraction(this.repos, target, {
          ...request, previous_interaction_id: session?.interactionId ?? undefined,
        }, (path, body) => this.json(target, path, body, signal, usage, limit, state), session ? {
          media: cached ? { type: "audio", mime_type: cached.mime, data: Buffer.from(cached.bytes).toString("base64") } : undefined,
          thoughtSignature: session.thoughtSignature ?? undefined,
        } : undefined);
        if (!bytes) throw new ToolError(msg("llm.media.noData"));
        if (bytes.length > maxBytes) throw new ToolError(msg("llm.media.tooLarge"));
        // The inbound sniffers have smaller file limits. Only the header is needed after the output size check.
        const header = bytes.subarray(0, 256);
        const mime = music ? audioMime(header) : videoMime(header);
        const allowed = music ? ["audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4"] : ["video/mp4", "video/webm", "video/quicktime"];
        if (!mime || !allowed.includes(mime)) {
          throw new ToolError(music ? "Expected MP3, WAV, OGG or M4A audio." : "Expected MP4, WebM or MOV video.");
        }
        return { bytes, mime, revisedPrompt, transport, interactionId, thoughtSignature, providerId, modelId };
      });
      if (music && scopeKey && value.thoughtSignature) this.rememberMedia(key(value.thoughtSignature), value.bytes, value.mime);
      return value;
    }, !!pinned || singleTurn(primary), () => state.accepted);
  }

  async generateImage(prompt: string, opts: {
    subject?: BudgetSubject; size?: string; quality?: string; aspectRatio?: string; signal?: AbortSignal; target?: ResolvedTarget;
    sessionId?: string; scopeKey?: string; callerId?: string | null; resolution?: "1K" | "2K" | "4K";
    referenceImages?: readonly { mimeType: string; base64: string }[];
    /** A plugin's image backend to use instead of the slot (its plugin id). */
    plugin?: string;
    [OPERATOR_TEST]?: true;
  } = {}): Promise<{
    bytes: Uint8Array; mime: string; revisedPrompt?: string; interactionId?: string; thoughtSignature?: string;
    transport: string; providerId: string; modelId: string;
  }> {
    const safePrompt = redact(prompt);
    const { scopeKey, session, pinned: original } = this.mediaSession("image", opts);
    const pinned = original ?? opts.target;
    const refs = opts.referenceImages ?? [];
    if (refs.length > 4) throw new ToolError("Use at most four reference images.");
    const images = referenceImages(refs);
    const plugin = pinned ? undefined : this.chosenPlugin("image", opts.plugin);
    if (plugin) {
      const result = await this.generateImageWithPlugin(plugin, prompt, opts);
      return { ...result, transport: "plugin", providerId: `plugin:${plugin.pluginId}`, modelId: plugin.backend.id };
    }
    const request = { accepted: false, geminiMedia: false };
    return this.withBackups("image", pinned ?? this.require("image"), opts.signal, async (target) => {
      const imageKey = (id?: string | null, signature?: string | null) =>
        JSON.stringify(["image", scopeKey, opts.callerId, target.provider.id, target.modelId, id, signature]);
      const { value } = await this.run("image", target, opts, async (signal, usage) => {
        let data: string | undefined;
        let revisedPrompt: string | undefined;
        let bytes: Uint8Array | undefined;
        const limit = Math.ceil(MAX_GENERATED_BYTES * 4 / 3) + 128 * 1024;
        let transport = "images/generations";
        let interactionId: string | undefined;
        let thoughtSignature: string | undefined;
        const gemini = target.provider.protocol === "gemini";
        request.geminiMedia = gemini && !/^imagen-/i.test(target.modelId.replace(/^models\//, ""));
        if (request.geminiMedia) {
          // Only the original model output can carry its signature. All attachments are user input.
          const cached = session && this.recentMedia.get(imageKey(session.interactionId, session.thoughtSignature));
          const result = await requestInteraction(this.repos, target, {
            input: [{ type: "text", text: safePrompt }, ...images],
            response_modalities: ["text", "image"],
            previous_interaction_id: session?.interactionId ?? undefined,
            imageConfig: opts.resolution || opts.aspectRatio ? { image_size: opts.resolution, aspect_ratio: opts.aspectRatio } : undefined,
          }, (path, body) => this.json(target, path, body, signal, usage, limit, request),
          session ? {
            media: cached ? { type: "image", mime_type: cached.mime, data: Buffer.from(cached.bytes).toString("base64") } : undefined,
            thoughtSignature: session.thoughtSignature ?? undefined,
          } : undefined);
          ({ bytes, revisedPrompt, transport, interactionId, thoughtSignature } = result);
        } else if (gemini) {
          transport = "predict";
          const raw = await this.json<GeminiResult>(target, geminiEndpoint(target, transport),
            { instances: [{ prompt: safePrompt }], parameters: { sampleCount: 1 } }, signal, usage, limit, request);
          data = raw.predictions?.[0]?.bytesBase64Encoded;
        } else {
          const imageRequest = refs.length ? (() => {
            const form = new FormData();
            form.set("model", target.modelId);
            form.set("prompt", safePrompt);
            if (opts.size !== undefined) form.set("size", opts.size);
            if (opts.quality !== undefined) form.set("quality", opts.quality);
            for (const [index, image] of images.entries()) {
              if (image.type !== "image") continue;
              if (image.mime_type === "image/gif") throw new ToolError("OpenAI image edits accept JPEG, PNG or WebP references only.");
              const bytes = Buffer.from(image.data, "base64");
              const extension = image.mime_type === "image/jpeg" ? "jpg" : image.mime_type.split("/")[1];
              form.append("image[]", new Blob([Uint8Array.from(bytes)], { type: image.mime_type }), `reference-${index}.${extension}`);
            }
            if (/^dall-e-/i.test(target.modelId)) form.set("response_format", "b64_json");
            return form;
          })() : {
            model: target.modelId, prompt: safePrompt, size: opts.size, quality: opts.quality,
            // GPT Image always returns base64 and rejects this legacy parameter.
            ...(!/^(?:gpt-image-|chatgpt-image-)/i.test(target.modelId) ? { response_format: "b64_json" } : {}),
          };
          const raw = await this.json<{ data?: { b64_json?: string; url?: string; revised_prompt?: string }[] }>(target,
            refs.length ? "images/edits" : "images/generations", imageRequest, signal, usage, limit, request);
          const image = raw.data?.[0];
          data = image?.b64_json;
          revisedPrompt = typeof image?.revised_prompt === "string" ? redact(image.revised_prompt) : undefined;
          if (!data && typeof image?.url === "string") bytes = await this.downloadImage(image.url, target.provider.id, signal);
        }
        if (!bytes && typeof data === "string") bytes = Buffer.from(data, "base64");
        const mime = bytes && bytes.length <= MAX_GENERATED_BYTES ? imageMime(bytes) : undefined;
        if (!bytes || !mime) throw new ToolError(msg("llm.media.noImage"));
        return { bytes, mime, revisedPrompt, transport, interactionId, thoughtSignature, providerId: target.provider.id, modelId: target.modelId };
      });
      if (scopeKey && (value.interactionId || value.thoughtSignature)) {
        this.rememberMedia(imageKey(value.interactionId, value.thoughtSignature), value.bytes, value.mime);
      }
      return value;
    }, !!pinned, () => request.accepted);
  }

  /** Speech from a plugin's backend: the voice is one it lists (else the operator's, else none), the audio is checked by its bytes. */
  private async synthesizeWithPlugin(plugin: ChosenPlugin<"tts">, text: string, wanted: AudioFormat, opts: { subject?: BudgetSubject; voice?: string; speed?: number; signal?: AbortSignal; [OPERATOR_TEST]?: true }) {
    const listed = plugin.backend.voices;
    const own = this.defaults.voice?.().trim();
    const voice = [opts.voice?.trim(), own].find((candidate): candidate is string => !!candidate && (!listed || listed.includes(candidate)));
    const spoken = redact(text);
    const { speed } = opts;
    const request = { text: spoken, format: wanted, ...(voice ? { voice } : {}), ...(speed === undefined ? {} : { speed }) };
    const usage: MediaUsage = { inputTokens: estimateTokens(spoken), chars: [...spoken].length };
    const { value } = await this.viaPlugin("tts", plugin, opts, usage, (signal) => plugin.backend.call(request, signal), (raw) => {
      const result = raw as { bytes?: unknown; mime?: unknown; format?: unknown } | null;
      const bytes = pluginBytes(result?.bytes, MAX_GENERATED_BYTES);
      if (bytes === "too-large") throw new ToolError(msg("llm.media.tooLarge"));
      if (bytes === "empty") throw new ToolError(msg("llm.media.noAudio"));
      const format = typeof result?.format === "string" && Object.hasOwn(AUDIO_FORMATS, result.format) ? result.format as AudioFormat : undefined;
      // The format it names, the MIME type it names and the bytes themselves must all agree.
      if (!format || audioFormatOf(bytes) !== format || !AUDIO_MIME_ALIASES[format].includes(bareMime(result?.mime))) {
        throw new ToolError(msg("llm.media.noAudio"));
      }
      return { bytes, mime: AUDIO_FORMATS[format], extension: AUDIO_EXTENSIONS[format] };
    });
    return value;
  }

  /** An image from a plugin's backend: GIF, JPEG, PNG or WebP by its bytes, as it says, within the size cap. */
  private async generateImageWithPlugin(plugin: ChosenPlugin<"image">, prompt: string, opts: { subject?: BudgetSubject; size?: string; aspectRatio?: string; signal?: AbortSignal; [OPERATOR_TEST]?: true }) {
    const size = typeof opts.size === "string" && /^\d{2,5}x\d{2,5}$/.test(opts.size) ? opts.size : undefined;
    const aspectRatio = typeof opts.aspectRatio === "string" && /^\d{1,3}:\d{1,3}$/.test(opts.aspectRatio) ? opts.aspectRatio : undefined;
    const request = { prompt: redact(prompt), ...(size ? { size } : {}), ...(aspectRatio ? { aspectRatio } : {}) };
    const { value } = await this.viaPlugin("image", plugin, opts, {}, (signal) => plugin.backend.call(request, signal), (raw) => {
      const result = raw as { bytes?: unknown; mime?: unknown; revisedPrompt?: unknown } | null;
      const bytes = pluginBytes(result?.bytes, MAX_GENERATED_BYTES);
      if (bytes === "too-large") throw new ToolError(msg("llm.media.tooLarge"));
      if (bytes === "empty") throw new ToolError(msg("llm.media.noImage"));
      const mime = imageMime(bytes);
      const named = bareMime(result?.mime) === "image/jpg" ? "image/jpeg" : bareMime(result?.mime);
      if (!mime || named !== mime) throw new ToolError(msg("llm.media.noImage"));
      const revisedPrompt = typeof result?.revisedPrompt === "string" && result.revisedPrompt.trim()
        ? redact(result.revisedPrompt.trim()).slice(0, PLUGIN_REVISED_PROMPT_CHARS)
        : undefined;
      return { bytes, mime, ...(revisedPrompt === undefined ? {} : { revisedPrompt }) };
    });
    return value;
  }

  /**
   * One call to a plugin's backend: refused where the plugin is switched off, checked against the daily budgets,
   * bounded in time (a plugin that ignores its signal is not waited for), its answer checked by `check`, and recorded
   * in the usage log as `plugin:<id>` with the backend's id as the model. What the plugin threw never reaches the
   * caller: only the fixed messages of the media errors do.
   */
  private async viaPlugin<K extends PluginMediaKind, T>(
    kind: K,
    { pluginId, backend }: ChosenPlugin<K>,
    { signal, subject = {}, [OPERATOR_TEST]: operatorTest }: { signal?: AbortSignal; subject?: BudgetSubject; [OPERATOR_TEST]?: true },
    usage: MediaUsage,
    call: (signal: AbortSignal) => Promise<unknown>,
    check: (raw: unknown) => T,
  ): Promise<{ value: T; latencyMs: number }> {
    // A plugin acts only where it is switched on, so a call needs a trusted conversation: without one it is refused.
    // The one exception is the operator's own connection test (`probe`), which runs behind the console session.
    if (!subject.scopeKey && !operatorTest) throw new ToolError(msg("llm.media.providerUnavailable", { slot: kind }));
    if (subject.scopeKey && backend.enabledIn?.(subject.scopeKey) === false) throw new ToolError(msg("llm.media.providerUnavailable", { slot: kind }));
    this.llm.budget?.assert(subject);
    const started = performance.now();
    const timeout = AbortSignal.timeout(PLUGIN_MEDIA_TIMEOUT_MS);
    const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const inflightKey = JSON.stringify([kind, subject.scopeKey ?? "", subject.callerKey ?? ""]);
    if (this.pluginInflight.has(inflightKey)) {
      const duplicate = classed(new ToolError(msg("llm.media.timeout")), "timeout");
      nonRetryable.add(duplicate);
      throw duplicate;
    }
    if (this.pluginInflight.size >= MAX_PLUGIN_INFLIGHT) {
      const saturated = classed(new ToolError(msg("llm.media.timeout")), "timeout");
      nonRetryable.add(saturated);
      throw saturated;
    }
    let ok = false;
    let failure: UsageErrorClass = "other";
    try {
      let raw: unknown;
      let onAbort: (() => void) | undefined;
      try {
        deadline.throwIfAborted();
        const operation = Promise.resolve().then(() => call(deadline));
        this.pluginInflight.set(inflightKey, operation);
        void operation.then(() => this.pluginInflight.get(inflightKey) === operation && this.pluginInflight.delete(inflightKey),
          () => this.pluginInflight.get(inflightKey) === operation && this.pluginInflight.delete(inflightKey));
        raw = await new Promise<unknown>((resolve, reject) => {
          onAbort = () => reject(deadline.reason);
          deadline.addEventListener("abort", onAbort, { once: true });
          operation.then(resolve, reject);
        });
        deadline.throwIfAborted();
      } catch {
        failure = signal?.aborted ? "cancelled" : timeout.aborted ? "timeout" : "other";
        if (deadline.aborted) {
          const timeoutError = classed(new ToolError(msg("llm.media.timeout")), failure);
          if (failure === "timeout") nonRetryable.add(timeoutError);
          throw timeoutError;
        }
        // A plugin's own words (an error it threw) are not passed on.
        throw classed(new ToolError(msg("llm.media.failed", { slot: kind })), failure);
      } finally {
        if (onAbort) deadline.removeEventListener("abort", onAbort);
      }
      const value = check(raw);
      ok = true;
      return { value, latencyMs: Math.round(performance.now() - started) };
    } finally {
      try {
        const { chars: _chars, ...tokens } = usage;
        this.repos.usage.record({
          slot: kind, purpose: "media", providerId: `plugin:${pluginId}`, modelId: backend.id, ok, errorClass: ok ? "" : failure,
          scopeKey: subject.scopeKey ?? undefined, callerKey: subject.callerKey ?? undefined,
          // A plugin's backend has no known price: its calls count against the token budgets only.
          costMicroUsd: null, latencyMs: Math.round(performance.now() - started), ...tokens,
        });
      } catch {
        // Telemetry must never change the result.
      }
    }
  }

  private async downloadImage(rawUrl: string, providerId: string, signal: AbortSignal): Promise<Uint8Array> {
    let next = new URL(rawUrl);
    for (let redirects = 0; ; redirects++) {
      const { url, host, serverName } = await pinPublicDestination(next, signal);
      // The asset URL is provider output. Never forward provider credentials to it.
      const response = await fetch(url, {
        ...llmFetchOptions(providerId), headers: { host }, tls: { serverName }, signal, redirect: "manual",
      });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) return readBytes(response, MAX_GENERATED_BYTES);
      await response.body?.cancel();
      if (redirects >= 3) throw new ToolError(msg("llm.media.tooManyRedirects"));
      next = new URL(location, next);
    }
  }

  async embed(text: string, signal?: AbortSignal): Promise<Float32Array | null> {
    const tried = new Set<string>();
    while (true) {
      const embedder = this.memoryEmbedder(signal);
      if (!embedder || tried.has(embedder.model) || signal?.aborted) return null;
      tried.add(embedder.model);
      const value = await embedder.embed(text, undefined, signal);
      if (value) return value;
    }
  }

  /** Capture the target and its index key together, even if the slot changes mid-request. */
  memoryEmbedder(signal?: AbortSignal): MemoryEmbedder | undefined {
    let target: ResolvedTarget | null;
    try {
      target = this.resolve("embedding");
    } catch {
      return undefined;
    }
    if (!target) return undefined;
    const resolved = this.llm.isCooling(target)
      ? this.backups("embedding").find((backup) => !this.llm.isCooling(backup))
      : target;
    if (!resolved) return undefined;
    return {
      model: embedderModel(resolved),
      embed: async (text, subject, callSignal) => {
        const combined = signal && callSignal ? AbortSignal.any([signal, callSignal]) : callSignal ?? signal;
        return (await this.embedWith(resolved, [text], combined, subject))?.[0] ?? null;
      },
      embedBatch: (texts, subject) => this.batchWith(resolved, texts, signal, subject),
    };
  }

  async embedBatch(texts: readonly string[], subject?: BudgetSubject): Promise<Array<Float32Array | null>> {
    return this.memoryEmbedder()?.embedBatch!(texts, subject) ?? texts.map(() => null);
  }

  private async batchWith(target: ResolvedTarget, texts: readonly string[], signal?: AbortSignal, subject?: BudgetSubject) {
    const result = Array<Float32Array | null>(texts.length).fill(null);
    const pending = texts.flatMap((text, i) => text.trim() ? [i] : []);
    for (let start = 0; start < pending.length;) {
      let end = start;
      let chars = 0;
      while (end < pending.length && end - start < EMBED_BATCH_MAX_ITEMS) {
        chars += texts[pending[end]!]!.length;
        if (end > start && chars > EMBED_BATCH_MAX_CHARS) break;
        end++;
      }
      const indices = pending.slice(start, end);
      const chunk = indices.map((i) => texts[i]!);
      const vectors = chunk.length === 1 && pending.length > 1
        ? await this.embedSingles(target, chunk, signal, subject)
        : await this.embedWith(target, chunk, signal, subject);
      if (!vectors) break;
      indices.forEach((i, j) => { result[i] = vectors[j] ?? null; });
      if (vectors.length < indices.length) break; // A single-item fallback stopped partway through.
      start = end;
    }
    return result;
  }

  private async embedSingles(target: ResolvedTarget, texts: string[], signal?: AbortSignal, subject?: BudgetSubject) {
    const vectors: Array<Float32Array | null> = [];
    let lastError: unknown;
    for (const text of texts) {
      try {
        vectors.push(...await this.embedRequest(target, [text], signal, subject));
      } catch (err) {
        if (signal?.aborted || err instanceof BudgetExhaustedError) return vectors;
        const status = Number(err instanceof ToolError ? err.msg?.params?.status : 0);
        const rejected = status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
        if (!rejected && !(err instanceof ToolError && err.msg?.key === "llm.media.noVector")) {
          this.restEmbedding(target, err);
          return vectors;
        }
        lastError = err;
        vectors.push(null);
      }
    }
    // One oversized input can be bad on its own. A whole rejected fallback chunk points to the model.
    if (texts.length > 1 && !vectors.some(Boolean)) {
      this.restEmbedding(target, lastError);
      return null;
    }
    return vectors;
  }

  private async embedWith(target: ResolvedTarget, texts: string[], abort?: AbortSignal, subject?: BudgetSubject) {
    if (abort?.aborted || !texts[0]?.trim()) return null;
    const model = texts.length > 1 ? embedderModel(target) : null;
    if (model && this.batchUnsupported.has(model)) return this.embedSingles(target, texts, abort, subject);
    try {
      return await this.embedRequest(target, texts, abort, subject);
    } catch (err) {
      if (abort?.aborted || err instanceof BudgetExhaustedError) return null;
      const status = Number(err instanceof ToolError ? err.msg?.params?.status : 0);
      const invalid = err instanceof ToolError && err.msg?.key === "llm.media.noVector";
      const unsupported = EMBED_BATCH_UNSUPPORTED.has(status);
      if (model && (unsupported || status === 413 || invalid)) {
        const vectors = await this.embedSingles(target, texts, abort, subject);
        // A bad input or an interrupted fallback doesn't establish that arrays are unsupported.
        if (unsupported && vectors?.length === texts.length && vectors.every(Boolean)) {
          if (this.batchUnsupported.size >= 500) this.batchUnsupported.delete(this.batchUnsupported.values().next().value!);
          this.batchUnsupported.add(model);
        }
        return vectors;
      }
      this.restEmbedding(target, err);
      return null;
    }
  }

  private async embedRequest(target: ResolvedTarget, texts: string[], abort?: AbortSignal, subject?: BudgetSubject) {
    for (let attempt = 0; ; attempt++) {
      abort?.throwIfAborted();
      try {
        return await this.embedOnce(target, texts, abort, subject);
      } catch (err) {
        const key = err instanceof ToolError ? err.msg?.key : undefined;
        const status = Number(err instanceof ToolError ? err.msg?.params?.status : 0);
        // A dropped connection ("llm.media.failed") and a request timeout (408) are hiccups of the same kind.
        const transient = key === "llm.media.timeout" || key === "llm.media.failed"
          || (key === "llm.media.httpFailed" && (status >= 500 || status === 408));
        if (!transient || attempt > 0 || abort?.aborted) throw err;
        await Bun.sleep(EMBED_RETRY_MS);
      }
    }
  }

  private restEmbedding(target: ResolvedTarget, err: unknown): void {
    const wait = err instanceof ToolError ? namedWaits.get(err) : undefined;
    this.llm.restModel(target, wait, mediaFailureClass(err));
    this.noteEmbeddingFailure(target, err, wait);
  }

  /** Says why an embedding call failed, at most once a minute per model. The reason is one of the fixed messages (a status at most). */
  private noteEmbeddingFailure(target: ResolvedTarget, err: unknown, wait?: number): void {
    const model = `${target.provider.id}/${target.modelId}`;
    const now = Date.now();
    if (now - (this.embedFailureLoggedAt.get(model) ?? 0) < 60_000) return;
    this.embedFailureLoggedAt.set(model, now);
    this.log?.warn(wait === undefined ? "embedding request failed; the model rests for a minute" : "embedding request failed; the model rests as long as its provider asked", {
      model, reason: err instanceof ToolError ? err.message : "unexpected error", ...(wait === undefined ? {} : { retryAfterSec: Math.ceil(wait / 1000) }),
    });
  }

  private async embedOnce(target: ResolvedTarget, texts: string[], abort?: AbortSignal, subject?: BudgetSubject): Promise<Float32Array[]> {
    const { value } = await this.run("embedding", target, { signal: abort, subject }, async (signal, usage) => {
      const batch = texts.length > 1;
      const invalid = () => new ToolError(msg("llm.media.noVector"));
      const vector = (values: unknown) => {
        if (!Array.isArray(values) || !values.length || !values.every((v) => typeof v === "number" && Number.isFinite(Math.fround(v)))) {
          throw invalid();
        }
        return Float32Array.from(values);
      };
      try {
        if (target.provider.protocol === "gemini") {
          const content = (text: string) => ({ parts: [{ text }] });
          const model = `models/${target.modelId.replace(/^models\//, "")}`;
          const response = await this.json<{ embedding?: { values?: unknown }; embeddings?: { values?: unknown }[] }>(
            target, geminiEndpoint(target, batch ? "batchEmbedContents" : "embedContent"),
            batch ? { requests: texts.map((text) => ({ model, content: content(text) })) } : { content: content(texts[0]!) },
            signal, usage, batch ? MAX_GENERATED_BYTES : undefined);
          const entries = batch ? response?.embeddings : [response?.embedding];
          if (!Array.isArray(entries) || entries.length !== texts.length) throw invalid();
          return entries.map((entry) => vector(entry?.values));
        }
        const response = await this.json<{ data?: { index?: number; embedding?: unknown }[] }>(target, "embeddings", {
          model: target.modelId, input: batch ? texts : texts[0],
        }, signal, usage, batch ? MAX_GENERATED_BYTES : undefined);
        const data = response?.data;
        if (!Array.isArray(data) || data.length !== texts.length) throw invalid();
        const vectors: Float32Array[] = [];
        for (const [position, entry] of data.entries()) {
          const index = typeof entry?.index === "number" ? entry.index : position;
          if (!Number.isInteger(index) || index < 0 || index >= data.length || vectors[index]) throw invalid();
          vectors[index] = vector(entry?.embedding);
        }
        return vectors;
      } catch (err) {
        if (batch && err instanceof SyntaxError) throw invalid();
        throw err;
      }
    });
    return value;
  }
}
