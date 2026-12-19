import type { Repos } from "../db/repo";
import type { Provider } from "../db/repo/providers";
import { redact } from "../logger";
import { ToolError } from "../tools/types";
import { joinUrl, llmFetchOptions } from "./adapters/http";
import { effectiveEndpointCaps, noteEndpointUnsupported } from "./endpoint-caps";
import type { ResolvedTarget } from "./types";

export type InteractionInput = { type: "text"; text: string }
  | { type: "image" | "audio"; mime_type: string; data: string };

export interface InteractionRequest {
  input: InteractionInput[];
  response_modalities: ("text" | "image" | "audio" | "video")[];
  generation_config?: Record<string, unknown>;
  previous_interaction_id?: string;
  videoConfig?: { duration?: string; resolution?: "360p" | "720p" | "1080p" | "4K" | "4k"; aspect_ratio?: "16:9" | "9:16" };
  imageConfig?: { image_size?: "1K" | "2K" | "4K"; aspect_ratio?: string };
}

interface Part {
  type?: string;
  text?: string;
  thought?: boolean;
  data?: string;
  mime_type?: string;
  inline_data?: { data?: string; mime_type?: string };
  inlineData?: { data?: string; mimeType?: string };
  thought_signature?: string;
  thoughtSignature?: string;
}

interface MediaResponse {
  id?: string;
  interaction_id?: string;
  outputs?: Part[];
  steps?: { type: string; content?: Part[] }[];
  candidates?: { content?: { parts?: Part[] } }[];
  usage?: { total_input_tokens?: number; total_output_tokens?: number; total_cached_tokens?: number };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number };
}

function native(provider: Provider) {
  return new URL(provider.baseUrl).hostname === "generativelanguage.googleapis.com";
}

export function geminiBetaUrl(base: string, path: string): string {
  const url = new URL(joinUrl(base, "interactions"));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid Gemini endpoint");
  }
  url.pathname = url.pathname.replace(/\/(?:v\d+(?:beta|alpha)?\/)?interactions$/i, "/v1beta/" + path);
  return url.href;
}

/** Only the operator's configured gateway is called here, including self-hosted gateways. */
export async function fetchGeminiMedia(provider: Provider, path: string, headers: Record<string, string>, body: string, signal: AbortSignal) {
  const endpoint = geminiBetaUrl(provider.baseUrl, path);
  if (path === "interactions" && native(provider)) headers["api-revision"] ??= "2026-05-20";
  return fetch(endpoint, { ...llmFetchOptions(provider.id), method: "POST", headers, body, signal, redirect: "error" });
}

function extract(parts: Part[], interactionId?: string) {
  const visible = parts.filter((p) => !p.thought && p.type !== "thought");
  const media = visible.find((p) => p.inline_data?.data || p.inlineData?.data || p.data);
  const data = media?.inline_data?.data ?? media?.inlineData?.data ?? media?.data;
  const text = visible.flatMap((p) => typeof p.text === "string" ? [p.text] : []).join("\n");
  const signed = media?.thoughtSignature || media?.thought_signature ? media
    : visible.find((p) => p.thoughtSignature || p.thought_signature);
  const thoughtSignature = signed?.thoughtSignature ?? signed?.thought_signature;
  return {
    bytes: typeof data === "string" ? Buffer.from(data, "base64") : undefined,
    mime: media?.inline_data?.mime_type ?? media?.inlineData?.mimeType ?? media?.mime_type,
    revisedPrompt: text ? redact(text).slice(0, 4000) : undefined,
    interactionId: typeof interactionId === "string" && interactionId && interactionId.length <= 4096 ? interactionId : undefined,
    thoughtSignature: typeof thoughtSignature === "string" && thoughtSignature && thoughtSignature.length <= 128 * 1024 ? thoughtSignature : undefined,
  };
}

/** Uses the caller's metered JSON transport, including its shared deadline, key rotation and body limit. */
export async function requestInteraction(
  repos: Pick<Repos, "providers">, { provider, modelId }: ResolvedTarget, request: InteractionRequest,
  post: (path: string, body: object) => Promise<MediaResponse>,
  replay?: { media?: InteractionInput; thoughtSignature?: string },
) {
  const model = modelId.replace(/^models\//, "");
  const { imageConfig, input, response_modalities, generation_config, previous_interaction_id } = request;
  const videoConfig = request.videoConfig && { ...request.videoConfig, resolution: request.videoConfig.resolution?.toLowerCase() };
  const video = response_modalities.includes("video");
  const music = response_modalities.includes("audio");
  const savedModel = repos.providers.getModel(provider.id, modelId);
  if ((!replay || previous_interaction_id) && savedModel?.capabilities.interactions !== false
    && effectiveEndpointCaps(provider).interactions !== false) {
    // Lyria defaults to MP3. audio/mpeg describes content, not a Google output format.
    const format = !native(provider) ? {
      response_modalities,
      generation_config: videoConfig ? { ...generation_config, video_config: videoConfig }
        : imageConfig ? { ...generation_config, image_config: imageConfig } : generation_config,
    } : music ? {} : {
      response_format: video ? { type: "video", ...videoConfig }
        : response_modalities.map((type) => type === "image" ? { type, ...imageConfig } : { type }),
      generation_config,
    };
    try {
      const raw = await post("interactions", { model, input, ...format, previous_interaction_id });
      const parts = raw.steps?.flatMap((step) => step.type === "model_output" ? step.content ?? [] : []) ?? raw.outputs ?? [];
      return { transport: "interactions", usage: raw.usage, ...extract(parts, raw.interaction_id ?? raw.id) } as const;
    } catch (err) {
      if (video || (previous_interaction_id && !replay?.media)
        || !(err instanceof ToolError) || err.msg?.key !== "llm.media.httpFailed") throw err;
      const status = Number(err.msg.params?.status);
      const missing = [404, 405, 501].includes(status);
      if (!missing && !(status === 400 && err.msg.params?.incompatible === 1)) throw err;
      // A music model can be missing on Interactions while the same provider still serves Omni.
      if (!music && missing) noteEndpointUnsupported(repos, provider.id, "interactions", provider);
    }
  }
  if (video) throw new ToolError("Video generation requires a provider with Interactions support.");
  if (music && (previous_interaction_id || replay) && !replay?.media) {
    throw new ToolError("The original audio is no longer available for this edit. Generate a fresh track.");
  }
  if (!music && (previous_interaction_id || replay) && !replay?.media && !input.some((item) => item.type === "image")) {
    throw new ToolError("Reply with the original image attached to continue editing on this provider.");
  }
  const part = (item: InteractionInput) => item.type === "text" ? { text: item.text }
    : { inlineData: { mimeType: item.mime_type, data: item.data } };
  const raw = await post(`models/${encodeURIComponent(model)}:generateContent`, {
    contents: [
      ...(replay?.media ? [{ role: "model", parts: [{ ...part(replay.media), thoughtSignature: replay.thoughtSignature }] }] : []),
      { role: "user", parts: input.map(part) },
    ],
    generationConfig: {
      ...generation_config, responseModalities: response_modalities.map((m) => m.toUpperCase()),
      imageConfig: imageConfig && { imageSize: imageConfig.image_size, aspectRatio: imageConfig.aspect_ratio },
    },
  });
  return { transport: "generateContent", usage: raw.usageMetadata, ...extract(raw.candidates?.[0]?.content?.parts ?? []) } as const;
}
