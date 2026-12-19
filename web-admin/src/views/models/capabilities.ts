/**
 * What a provider's sub-endpoints and a model's stated multimodal abilities look like to the console (v0.6.25).
 * Nothing here reads the page or the dictionary, so the tests import it as it is.
 */
import type { EffectiveCapabilities, EndpointCaps, ExtendedCap, ModelExtendedCaps, ModelExtendedCapsPatch, ModelKind, ProviderEndpoint } from "../../lib/types";

/** A provider's sub-endpoints in the order the console lists them, each with the dictionary key of its name. */
export const PROVIDER_ENDPOINTS = [
  { key: "responses", name: "ep.name.responses" },
  { key: "decisions", name: "ep.name.decisions" },
  { key: "interactions", name: "ep.name.interactions" },
  { key: "files", name: "ep.name.files" },
  { key: "audioSpeech", name: "ep.name.audioSpeech" },
  { key: "audioTranscriptions", name: "ep.name.audioTranscriptions" },
  { key: "images", name: "ep.name.images" },
  { key: "embeddings", name: "ep.name.embeddings" },
  { key: "models", name: "ep.name.models" },
] as const satisfies ReadonlyArray<{ key: ProviderEndpoint; name: string }>;

/** Every sub-endpoint row the panel can show: Chat Completions first, which only the OpenAI protocols have. */
export type PanelEndpoint = ProviderEndpoint | "chatCompletions";
export const PANEL_ENDPOINTS = [
  { key: "chatCompletions", name: "ep.name.chatCompletions" },
  ...PROVIDER_ENDPOINTS,
] as const satisfies ReadonlyArray<{ key: PanelEndpoint; name: string }>;

/**
 * Which sub-endpoints mean anything on a protocol, as tgseek talks to it (the service's own table, v0.6.27): an
 * OpenAI-style gateway has no Interactions, the Gemini protocol has neither Responses nor Decisions, and an Anthropic
 * provider is only asked for its model list. A protocol the console does not know shows every row.
 */
export const PROTOCOL_ENDPOINTS: Readonly<Record<string, readonly PanelEndpoint[]>> = {
  openai: ["models", "chatCompletions", "responses", "decisions", "files", "audioSpeech", "audioTranscriptions", "images", "embeddings"],
  "openai-responses": ["models", "chatCompletions", "responses", "decisions", "files", "audioSpeech", "audioTranscriptions", "images", "embeddings"],
  gemini: ["models", "interactions", "files", "images", "embeddings"],
  anthropic: ["models"],
};

/** What a newer service says applies to a provider: a list of names, or a flag per name (true applies). */
export type ApplicableEndpoints = readonly string[] | Partial<Record<string, boolean | null>>;

/**
 * The rows the panel shows for a provider, in the panel's order: the service's own answer when it sends one, else
 * the console's table for the protocol.
 */
export function applicableEndpoints(provider: { protocol: string; applicableEndpointCaps?: ApplicableEndpoints | null }): PanelEndpoint[] {
  const sent = provider.applicableEndpointCaps;
  const named = Array.isArray(sent) ? new Set<string>(sent)
    : sent && typeof sent === "object" ? new Set(Object.entries(sent).filter(([, on]) => on === true).map(([key]) => key))
    : null;
  const table = PROTOCOL_ENDPOINTS[provider.protocol];
  return PANEL_ENDPOINTS.map((item) => item.key as PanelEndpoint)
    .filter((key) => (named ? named.has(key) : table ? table.includes(key) : key !== "chatCompletions"));
}

/** Where what applies to a sub-endpoint comes from: the operator's pin, a probe of the provider, or the protocol's default. */
export type EndpointSource = "pinned" | "detected" | "default";
export function endpointSource(provider: { endpointCaps?: EndpointCaps; detectedEndpointCaps?: EndpointCaps }, key: PanelEndpoint): EndpointSource {
  if (typeof provider.endpointCaps?.[key] === "boolean") return "pinned";
  return typeof provider.detectedEndpointCaps?.[key] === "boolean" ? "detected" : "default";
}

/** `PUT /api/providers/<id>` that hands every pinned sub-endpoint back to the service; null when none is pinned. */
export function resetPinsPatch(caps: EndpointCaps | undefined): { endpointCaps: EndpointCaps } | null {
  const pinned = Object.entries(caps ?? {}).filter(([, value]) => typeof value === "boolean").map(([key]) => key);
  return pinned.length ? { endpointCaps: Object.fromEntries(pinned.map((key) => [key, null])) as EndpointCaps } : null;
}

/** The manual answer for one sub-endpoint: left to the service, or pinned on or off. */
export type EndpointPin = "auto" | "on" | "off";
export function endpointPin(caps: EndpointCaps | undefined, key: PanelEndpoint): EndpointPin {
  const stored = caps?.[key];
  return stored === true ? "on" : stored === false ? "off" : "auto";
}
/** What `PUT /api/providers/<id>` takes for a pin: null clears a stored answer. */
export const endpointPinValue = (pin: EndpointPin): boolean | null => (pin === "auto" ? null : pin === "on");
/** What applies to a sub-endpoint now: supported, unsupported, or not known yet. */
export function endpointState(effective: EndpointCaps | undefined, key: PanelEndpoint): EndpointPin {
  return endpointPin(effective, key);
}

/**
 * Why a probe left a sub-endpoint undecided. The service sends one of four fixed English sentences, never a
 * provider's own text; anything else is `unknown`, so no upstream string is ever put on the page.
 */
export type EndpointProbeProblem = { kind: "auth" | "http"; status: string } | { kind: "network" | "aborted" | "unknown" };
export function endpointProbeProblem(reason: string): EndpointProbeProblem {
  const auth = /^Authentication or permission denied \(HTTP (\d{3})\)$/.exec(reason);
  if (auth) return { kind: "auth", status: auth[1]! };
  const http = /^HTTP (\d{3})$/.exec(reason);
  if (http) return { kind: "http", status: http[1]! };
  if (reason === "Endpoint request failed") return { kind: "network" };
  if (reason === "Endpoint probe aborted") return { kind: "aborted" };
  return { kind: "unknown" };
}

/** The multimodal abilities a model row states, with the dictionary keys of their name and what they mean. */
export const EXTENDED_CAPS = [
  { key: "audioIn", label: "mdrawer.ext.audioIn", hint: "mdrawer.ext.audioInHint" },
  { key: "videoIn", label: "mdrawer.ext.videoIn", hint: "mdrawer.ext.videoInHint" },
  { key: "interactions", label: "mdrawer.ext.interactions", hint: "mdrawer.ext.interactionsHint" },
  { key: "multiTurnImage", label: "mdrawer.ext.multiTurnImage", hint: "mdrawer.ext.multiTurnImageHint" },
] as const satisfies ReadonlyArray<{ key: ExtendedCap; label: string; hint: string }>;

/** A stated ability in a form: "auto" is "never stated". */
export type Stated = "auto" | "yes" | "no";
export const statedOf = (value: boolean | null | undefined): Stated => (value === true ? "yes" : value === false ? "no" : "auto");
/**
 * The abilities to send with a model: only those that differ from what is stored. The service merges them into the
 * row, and null takes a stated one back: that is what "auto" sends for an ability that was stated. `undefined` when
 * nothing changed.
 */
export function extendedCapsPatch(stored: ModelExtendedCaps | undefined, form: Record<ExtendedCap, Stated>): ModelExtendedCapsPatch | undefined {
  const patch: ModelExtendedCapsPatch = {};
  for (const { key } of EXTENDED_CAPS) {
    if (form[key] !== statedOf(stored?.[key])) patch[key] = form[key] === "auto" ? null : form[key] === "yes";
  }
  return Object.keys(patch).length ? patch : undefined;
}

/** A saved model's last live test, when it has one: whether it passed and when it ran. */
export function lastProbe(model: { lastProbedAt?: number | null; lastProbeOk?: boolean | null }): { ok: boolean; at: number } | null {
  return typeof model.lastProbedAt === "number" && typeof model.lastProbeOk === "boolean" ? { ok: model.lastProbeOk, at: model.lastProbedAt } : null;
}

/**
 * How a saved model can be tested from its row (the service's `testMode` when it sends one): `live` sends a real
 * request; `presence` only checks that the provider lists it (music and video: one test would generate a whole track
 * or clip); `none` has no test at all (a realtime or moderation model, a Gemini speech model tgseek does not wire, a
 * decision model off the OpenAI protocols). Only `live` gets a Test button: the others would answer with an error.
 */
export type ModelTestMode = "live" | "presence" | "none";
export function modelTestMode(model: { testMode?: string | null; effectiveProtocol: string; effective: Pick<EffectiveCapabilities, "kind"> }): ModelTestMode {
  if (model.testMode === "live" || model.testMode === "presence") return model.testMode;
  if (model.testMode === "none" || model.testMode === "unsupported") return "none";
  const kind: ModelKind = model.effective.kind;
  if (kind === "music" || kind === "video") return "presence";
  if (kind === "realtime" || kind === "moderation") return "none";
  // The same rule as the service's `modelTestMode` (src/llm/model-catalog.ts), for an answer that does not carry it.
  const protocol = model.effectiveProtocol;
  if (kind === "chat" || protocol === "openai" || protocol === "openai-responses") return "live";
  return protocol === "gemini" && kind !== "tts" && kind !== "decision" ? "live" : "none";
}

/** A Gemini text-to-speech model: listed by the provider, not wired in tgseek (no slot can make it speak). */
export function speechNotWired(model: { effectiveProtocol: string; effective: Pick<EffectiveCapabilities, "kind"> }): boolean {
  return model.effective.kind === "tts" && model.effectiveProtocol === "gemini";
}

/** The short tags of a model row beside its kind, each with the dictionary key of its name. */
export const MODEL_TAGS = [
  { key: "vision", label: "slots.vision" },
  { key: "audioIn", label: "mtag.audioIn" },
  { key: "videoIn", label: "mtag.videoIn" },
  { key: "multiTurnImage", label: "mtag.multiTurnImage" },
  { key: "interactions", label: "mtag.interactions" },
  { key: "notWired", label: "mtag.notWired" },
] as const;
export type ModelTag = (typeof MODEL_TAGS)[number]["key"];

type TaggedModel = {
  modelId?: string;
  effectiveProtocol: string;
  effective: Pick<EffectiveCapabilities, "kind" | "vision" | "audioIn" | "videoIn"> & { interactions?: boolean; multiTurnImage?: boolean };
  capabilities?: ModelExtendedCaps;
};
/**
 * A Gemini image model (`gemini-3-pro-image`, `gemini-nano-banana-3`) on the Gemini protocol, which has the
 * Interactions endpoint: it edits an image over several turns unless that was stated off. Other image models on the
 * same protocol (Imagen, for one) only draw, so the default follows the model name.
 */
function editsOverTurns(model: TaggedModel): boolean {
  return model.effectiveProtocol === "gemini" && model.effective.kind === "image" && /^gemini-[\w.-]*(?:image|nano-banana)/i.test(model.modelId ?? "");
}

/**
 * What a row shows besides its kind: reading images on a model that is not a chat model (a chat row says it in its
 * main line), taking audio or video as it is, editing an image over several turns, the Interactions endpoint, and
 * that a Gemini speech model is not wired. What the service works out (`effective`) wins over what was stated.
 */
export function modelTags(model: TaggedModel): ModelTag[] {
  const { effective } = model;
  const stated = (key: "interactions" | "multiTurnImage") => effective[key] ?? model.capabilities?.[key] ?? (key === "multiTurnImage" && editsOverTurns(model));
  const on: Record<ModelTag, boolean> = {
    vision: effective.kind !== "chat" && effective.vision,
    audioIn: effective.audioIn === true,
    videoIn: effective.videoIn === true,
    multiTurnImage: stated("multiTurnImage"),
    interactions: stated("interactions"),
    notWired: speechNotWired(model),
  };
  return MODEL_TAGS.map((tag) => tag.key).filter((key) => on[key]);
}

/**
 * What a model's own protocol and address say beside the protocol column: nothing (it follows its provider), the
 * same protocol pinned, a protocol of its own, and a custom endpoint when its address is its own.
 */
export function protocolOverride(model: { protocol: string | null; baseUrl: string | null }, providerProtocol: string): { protocol: "none" | "pinned" | "own"; endpoint: boolean } {
  return {
    protocol: !model.protocol ? "none" : model.protocol === providerProtocol ? "pinned" : "own",
    endpoint: Boolean(model.baseUrl),
  };
}
