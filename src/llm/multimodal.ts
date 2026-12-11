import type { Repos } from "../db/repo";
import { msg } from "../i18n";
import { redact } from "../logger";
import type { MemoryEmbedder } from "../memory/search";
import { ToolError } from "../tools/types";
import { pinPublicDestination } from "../web/ssrf";
import { baseHeaders, joinUrl, llmFetchOptions } from "./adapters/http";
import { imageMime } from "./media";
import { authHeaders, type LlmRegistry } from "./registry";
import type { LlmUsage, MultimodalSlotName, ResolvedTarget } from "./types";

export const MAX_TRANSCRIPTION_BYTES = 10 * 1024 * 1024;
const MAX_GENERATED_BYTES = 16 * 1024 * 1024;
const AUDIO_FORMATS = { mp3: "audio/mpeg", opus: "audio/ogg", wav: "audio/wav" } as const;
const INPUT_MIMES: Record<string, string> = {
  mp3: "audio/mpeg", mpga: "audio/mpeg", mpeg: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg",
  wav: "audio/wav", webm: "audio/webm", m4a: "audio/mp4", mp4: "audio/mp4", flac: "audio/flac", aac: "audio/aac",
};

interface GeminiResult {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean; inlineData?: { data?: string } }[] } }[];
  predictions?: { bytesBase64Encoded?: string }[];
  embedding?: { values?: unknown };
}

async function readBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new ToolError(response.ok ? msg("llm.media.tooLarge") : msg("llm.media.httpFailed", { status: response.status }));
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
  return protocol === "openai" || protocol === "openai-responses" || (protocol === "gemini" && slot !== "tts");
}

function embedderModel({ provider, modelId }: ResolvedTarget): string {
  return JSON.stringify([provider.id, provider.protocol, Bun.hash(provider.baseUrl).toString(16), modelId]);
}

/**
 * Optional slots use their own endpoints and never fail over to a text model.
 * Speech, transcription and images may name backup models of their own (the
 * slot's `fallbacks`, MG-8), tried in order when the first one fails. An
 * embedding has no backup: its vectors belong to the model that made them.
 */
export class MultimodalClient {
  constructor(private readonly llm: LlmRegistry, private readonly repos: Pick<Repos, "providers" | "usage">) {}

  configured(slot: MultimodalSlotName): boolean {
    try {
      return this.resolve(slot) !== null;
    } catch {
      return false;
    }
  }

  async probe(slot: MultimodalSlotName, signal?: AbortSignal): Promise<{ ok: true; latencyMs: number }> {
    this.require(slot);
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
        await this.transcribe(wav, { mime: "audio/wav", filename: "silence.wav", signal });
        break;
      }
      case "tts":
        await this.synthesize("Model connection test.", { format: "opus", signal });
        break;
      case "image":
        await this.generateImage("A simple blue circle on a white background.", { signal });
        break;
      case "embedding":
        if (!await this.embed("Model connection test.", signal)) throw new ToolError(msg("llm.media.noVector"));
        break;
    }
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  }

  private resolve(slot: MultimodalSlotName): ResolvedTarget | null {
    if (!this.repos.providers.getSlot(slot)) return null;
    let target: ResolvedTarget;
    try {
      target = this.llm.resolve(slot);
    } catch {
      throw new ToolError(msg("llm.media.providerUnavailable", { slot }));
    }
    const protocol = target.provider.protocol;
    if (!speaks(slot, protocol)) throw new ToolError(msg("llm.media.protocolUnsupported", { slot, protocol }));
    return target;
  }

  /** The slot's own backup models that can be asked: their provider exists, is switched on and speaks a protocol the slot knows. */
  private backups(slot: MultimodalSlotName): ResolvedTarget[] {
    if (slot === "embedding") return [];
    const out: ResolvedTarget[] = [];
    for (const ref of this.repos.providers.getSlot(slot)?.fallbacks ?? []) {
      const { target, own } = this.llm.targetFor(slot, ref);
      if (own && speaks(slot, target.provider.protocol)) out.push(target);
    }
    return out;
  }

  /** Runs `operation` on the slot's model, then on each backup while it fails. A request the caller gave up on is not tried again. */
  private async withBackups<T>(slot: MultimodalSlotName, primary: ResolvedTarget, signal: AbortSignal | undefined, operation: (target: ResolvedTarget) => Promise<T>): Promise<T> {
    try {
      return await operation(primary);
    } catch (err) {
      let last = err;
      for (const target of this.backups(slot)) {
        if (signal?.aborted || !(last instanceof ToolError)) break;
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
    signal: AbortSignal | undefined,
    operation: (signal: AbortSignal, usage: Partial<LlmUsage>) => Promise<T>,
  ): Promise<{ value: T; latencyMs: number }> {
    const started = performance.now();
    const timeout = AbortSignal.timeout(target.timeoutMs);
    const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const usage: Partial<LlmUsage> = {};
    let ok = false;
    try {
      deadline.throwIfAborted();
      const value = await operation(deadline, usage);
      deadline.throwIfAborted();
      ok = true;
      return { value, latencyMs: Math.round(performance.now() - started) };
    } catch (err) {
      if (deadline.aborted) throw new ToolError(msg("llm.media.timeout"));
      if (err instanceof ToolError) throw err;
      // HTTP bodies, URLs and fetch errors can contain credentials or private media.
      throw new ToolError(msg("llm.media.failed", { slot }));
    } finally {
      try {
        this.repos.usage.record({
          slot, purpose: slot === "embedding" ? "embedding" : "media", providerId: target.provider.id, modelId: target.modelId, ok,
          latencyMs: Math.round(performance.now() - started), ...usage,
        });
      } catch {
        // Telemetry must never change the inference result.
      }
    }
  }

  private post(target: ResolvedTarget, path: string, body: object, signal: AbortSignal): Promise<Response> {
    const headers = baseHeaders(target.provider, null, {
      ...authHeaders(target.provider),
      ...(path === "audio/speech" ? { accept: "audio/*" } : {}),
    });
    const multipart = body instanceof FormData;
    if (multipart) delete headers["content-type"]; // Fetch supplies the multipart boundary.
    return fetch(joinUrl(target.provider.baseUrl, path), {
      ...llmFetchOptions(target.provider.id), method: "POST", headers, signal, redirect: "error",
      body: multipart ? body : JSON.stringify(body),
    });
  }

  private async json<T>(
    target: ResolvedTarget, path: string, body: object, signal: AbortSignal, usage: Partial<LlmUsage>, limit = 1024 * 1024,
  ): Promise<T> {
    const response = await this.post(target, path, body, signal);
    const raw = JSON.parse(new TextDecoder().decode(await readBytes(response, limit))) as T & {
      usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number };
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number };
    };
    const input = raw.usage?.prompt_tokens ?? raw.usage?.input_tokens ?? raw.usageMetadata?.promptTokenCount;
    const output = raw.usage?.completion_tokens ?? raw.usage?.output_tokens ?? raw.usageMetadata?.candidatesTokenCount;
    const cached = raw.usageMetadata?.cachedContentTokenCount;
    if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0) usage.inputTokens = input;
    if (typeof output === "number" && Number.isSafeInteger(output) && output >= 0) usage.outputTokens = output;
    if (typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0) usage.cachedTokens = cached;
    return raw;
  }

  async transcribe(audio: Uint8Array, opts: { mime?: string; filename?: string; signal?: AbortSignal }) {
    const primary = this.resolve("stt");
    if (!primary) return null;
    if (!audio.byteLength || audio.byteLength > MAX_TRANSCRIPTION_BYTES) throw new ToolError(msg("llm.media.audioSize"));
    const filename = opts.filename?.split(/[\\/]/).pop()?.trim().slice(-120);
    const extension = filename?.split(".").pop()?.toLowerCase() ?? "";
    const mime = opts.mime?.toLowerCase().split(";")[0]?.trim();
    const audioMime = mime?.startsWith("audio/") ? mime : Object.hasOwn(INPUT_MIMES, extension) ? INPUT_MIMES[extension]! : "audio/wav";
    return this.withBackups("stt", primary, opts.signal, async (target) => {
      const { value: text, latencyMs } = await this.run("stt", target, opts.signal, async (signal, usage) => {
        if (target.provider.protocol === "gemini") {
          const raw = await this.json<GeminiResult>(target, geminiEndpoint(target, "generateContent"), {
            contents: [{ role: "user", parts: [
              { text: "Transcribe the audio verbatim in its original language. Return only the transcript." },
              { inlineData: { mimeType: audioMime, data: Buffer.from(audio).toString("base64") } },
            ] }],
            generationConfig: { maxOutputTokens: target.maxTokens, temperature: target.temperature },
          }, signal, usage);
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
    });
  }

  async synthesize(text: string, opts: { voice?: string; format?: keyof typeof AUDIO_FORMATS; signal?: AbortSignal } = {}) {
    const format = opts.format ?? "mp3";
    return this.withBackups("tts", this.require("tts"), opts.signal, async (target) => {
      const { value: bytes } = await this.run("tts", target, opts.signal, async (signal) => {
        const response = await this.post(target, "audio/speech", {
          model: target.modelId, input: text, voice: opts.voice ?? "alloy", response_format: format,
        }, signal);
        const bytes = await readBytes(response, MAX_GENERATED_BYTES);
        if (!bytes.length) throw new ToolError(msg("llm.media.noAudio"));
        return bytes;
      });
      return { bytes, mime: AUDIO_FORMATS[format] };
    });
  }

  async generateImage(prompt: string, opts: { size?: string; quality?: string; signal?: AbortSignal } = {}) {
    return this.withBackups("image", this.require("image"), opts.signal, async (target) => {
      const { value } = await this.run("image", target, opts.signal, async (signal, usage) => {
        let data: string | undefined;
        let revisedPrompt: string | undefined;
        let bytes: Uint8Array | undefined;
        const limit = Math.ceil(MAX_GENERATED_BYTES * 4 / 3) + 8192;
        if (target.provider.protocol === "gemini") {
          const imagen = /^imagen-/i.test(target.modelId.replace(/^models\//, ""));
          const raw = await this.json<GeminiResult>(target, geminiEndpoint(target, imagen ? "predict" : "generateContent"), imagen
            ? { instances: [{ prompt }], parameters: { sampleCount: 1 } }
            : { contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseModalities: ["TEXT", "IMAGE"] } },
          signal, usage, limit);
          data = raw.predictions?.[0]?.bytesBase64Encoded
            ?? raw.candidates?.[0]?.content?.parts?.find((part) => !part.thought && part.inlineData?.data)?.inlineData?.data;
        } else {
          const raw = await this.json<{ data?: { b64_json?: string; url?: string; revised_prompt?: string }[] }>(target,
            "images/generations", {
              model: target.modelId, prompt, size: opts.size, quality: opts.quality,
              // GPT Image always returns base64 and rejects this legacy parameter.
              ...(!/^(?:gpt-image-|chatgpt-image-)/i.test(target.modelId) ? { response_format: "b64_json" } : {}),
            }, signal, usage, limit);
          const image = raw.data?.[0];
          data = image?.b64_json;
          revisedPrompt = typeof image?.revised_prompt === "string" ? redact(image.revised_prompt) : undefined;
          if (!data && typeof image?.url === "string") bytes = await this.downloadImage(image.url, target.provider.id, signal);
        }
        if (!bytes && typeof data === "string") bytes = Buffer.from(data, "base64");
        const mime = bytes && bytes.length <= MAX_GENERATED_BYTES ? imageMime(bytes) : undefined;
        if (!bytes || !mime) throw new ToolError(msg("llm.media.noImage"));
        return { bytes, mime, ...(revisedPrompt === undefined ? {} : { revisedPrompt }) };
      });
      return value;
    });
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
    return this.memoryEmbedder(signal)?.embed(text) ?? null;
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
    const resolved = target;
    return { model: embedderModel(resolved), embed: (text) => this.embedWith(resolved, text, signal) };
  }

  private async embedWith(target: ResolvedTarget, text: string, abort?: AbortSignal): Promise<Float32Array | null> {
    if (!text.trim()) return null;
    try {
      const { value } = await this.run("embedding", target, abort, async (signal, usage) => {
        const values = target.provider.protocol === "gemini"
          ? (await this.json<GeminiResult>(target, geminiEndpoint(target, "embedContent"), {
              content: { parts: [{ text }] },
            }, signal, usage)).embedding?.values
          : (await this.json<{ data?: { embedding?: unknown }[] }>(target, "embeddings", {
              model: target.modelId, input: text,
            }, signal, usage)).data?.[0]?.embedding;
        if (!Array.isArray(values) || !values.length || !values.every((v) => typeof v === "number" && Number.isFinite(Math.fround(v)))) {
          throw new ToolError(msg("llm.media.noVector"));
        }
        return Float32Array.from(values);
      });
      return value;
    } catch {
      return null;
    }
  }
}
