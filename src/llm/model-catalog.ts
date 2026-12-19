import { z } from "zod";
import type { SettingsRepo } from "../db/repo/settings";
import { MULTIMODAL_SLOTS, type ModelKind, type ModelMeta, type ModelSlotName, type Protocol, type ProviderModel } from "../db/repo/providers";
import { catalogModelId, MAX_CATALOG_OVERLAY_ROWS, parseModelsDevCatalog } from "./model-catalog-parse";
import { MODEL_CATALOG, MODEL_CATALOG_DATE, type CatalogRow } from "./model-catalog.data";

export { MODEL_CATALOG_DATE };
export const MODEL_CATALOG_URL = "https://models.dev/api.json";
export const MAX_CATALOG_RESPONSE_BYTES = 16 * 1024 * 1024;
const OVERLAY_KEY = "model_catalog_overlay";
const MAX_OVERLAY_BYTES = 256 * 1024;

type Overlay = { fetchedAt: string; rows: Record<string, CatalogRow> };
let overlay: Overlay | undefined;
let active = MODEL_CATALOG;

function activate(snapshot?: Overlay): void {
  overlay = snapshot;
  active = snapshot ? { ...MODEL_CATALOG, ...snapshot.rows } : MODEL_CATALOG;
}

export function clearCatalogOverlayInMemory(): void {
  pending = undefined;
  activate();
}

const numberOrNull = z.number().nonnegative().nullable();
const storedRow = z.tuple([numberOrNull, numberOrNull, numberOrNull, numberOrNull, numberOrNull, z.string().regex(/^[vdtrsef]*$/)]);

export function loadCatalogOverlay(settings: Pick<SettingsRepo, "get">): void {
  clearCatalogOverlayInMemory();
  const raw = settings.get(OVERLAY_KEY);
  if (!raw || Buffer.byteLength(raw) > MAX_OVERLAY_BYTES) return;
  try {
    const { fetchedAt, rows } = z.strictObject({ fetchedAt: z.iso.date(), rows: z.record(catalogModelId, storedRow) }).parse(JSON.parse(raw));
    const count = Object.keys(rows).length;
    if (count && count <= MAX_CATALOG_OVERLAY_ROWS) activate({ fetchedAt, rows });
  } catch {
    // A damaged snapshot must not prevent startup or displace the bundled catalog.
  }
}

export function resetCatalogOverlay(settings: Pick<SettingsRepo, "delete">): void {
  settings.delete(OVERLAY_KEY);
  clearCatalogOverlayInMemory();
}

export function catalogStatus(_settings?: Pick<SettingsRepo, "get">) {
  return {
    bundledDate: MODEL_CATALOG_DATE, bundledCount: Object.keys(MODEL_CATALOG).length,
    overlayDate: overlay?.fetchedAt ?? null, overlayCount: overlay ? Object.keys(overlay.rows).length : 0,
    sourceUrl: MODEL_CATALOG_URL,
  };
}

type RefreshResult = ReturnType<typeof catalogStatus> & { added: number; updated: number };
let pending: Promise<RefreshResult> | undefined;

export function refreshModelCatalog({ fetchText, settings, now = Date.now }: {
  fetchText: (url: string) => Promise<string>;
  settings: Pick<SettingsRepo, "set">;
  now?: () => number;
}): Promise<RefreshResult> {
  if (pending) return pending;
  const request: Promise<RefreshResult> = fetchText(MODEL_CATALOG_URL).then((text) => {
    // A reset while the request was in flight supersedes even a successful download.
    if (pending !== request) throw new Error("Catalog refresh cancelled");
    if (Buffer.byteLength(text) > MAX_CATALOG_RESPONSE_BYTES) throw new Error("Catalog response too large");
    const rows = parseModelsDevCatalog(JSON.parse(text));
    const snapshot = { fetchedAt: new Date(now()).toISOString().slice(0, 10), rows };
    const raw = JSON.stringify(snapshot);
    if (Buffer.byteLength(raw) > MAX_OVERLAY_BYTES) throw new Error("Catalog snapshot too large");
    let added = 0;
    let updated = 0;
    for (const [id, row] of Object.entries(rows)) {
      const previous = active[id];
      if (!Object.hasOwn(active, id)) added++;
      else if (row.some((cell, i) => cell !== previous?.[i])) updated++;
    }
    settings.set(OVERLAY_KEY, raw);
    activate(snapshot);
    return { ...catalogStatus(), added, updated };
  }).finally(() => {
    if (pending === request) pending = undefined;
  });
  pending = request;
  return request;
}

/**
 * What a model can do and costs, as far as anybody said. The answer comes
 * from, in falling priority:
 *
 * 1. the operator's row for the model (`provider_models`: a manual edit, what
 *    the provider's own listing said, or what a probe observed);
 * 2. the last successful refresh, then the bundled catalog of the first-party providers (`model-catalog.data.ts`);
 * 3. the name of the model family, for models nobody listed.
 *
 * A capability decides what is sent (a photo, a PDF, a reasoning effort, a
 * JSON schema): it never grants anything, so a wrong guess costs one refused
 * request and nothing else.
 */
export interface ModelCapabilities {
  audioIn: boolean;
  videoIn: boolean;
  vision: boolean;
  documents: boolean;
  tools: boolean;
  streaming: boolean;
  /** A reasoning effort can be set for this model. */
  reasoning: boolean;
  /** The provider enforces a JSON schema for this model. */
  jsonSchema: boolean;
  /** The model answers with fixed sampling and refuses a temperature. */
  fixedSampling: boolean;
  /** Null: the stored row does not say; the protocol decides. */
  nativeSearch: boolean | null;
  /** USD per million tokens; null when no price is known. */
  priceIn: number | null;
  priceOut: number | null;
  priceCached: number | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  /** What the model is for: the operator's word, else its name, else a chat model (DU-98). */
  kind: ModelKind;
  /** Whether `kind` is known (stated, said by the name, or a model of the active chat catalog) rather than assumed. */
  kindKnown: boolean;
  /** USD per million characters a speech model reads aloud; null when not stated (DU-91). */
  pricePerMChars: number | null;
  /** Whether the active catalog knows this model (by its exact id). */
  listed: boolean;
}

/**
 * What a model is for, read from its name: the optional slots have their own endpoints, and a connection test that
 * sends a chat request to a speech or an embedding model says nothing about it. Null: a text model as far as the name tells.
 */
export function mediaKindOf(modelId: string): Exclude<ModelKind, "chat"> | null {
  const id = classificationId(modelId);
  if (/(?:^|[^a-z])(?:realtime|live)(?:[^a-z]|$)/.test(id)) return "realtime";
  if (/moderation/.test(id)) return "moderation";
  if (/(?:^|[-_/:])(?:luna|rerank(?:er)?)(?:$|[-_.:])/.test(id)) return "decision";
  if (/(?:^|[-_/:])lyria(?:$|[-_.:])/.test(id)) return "music";
  if (/(?:^|[-_/:])(?:gemini-omni|veo|sora)(?:$|[-_.:])/.test(id)) return "video";
  // Speech recognition first: a recognition model's name may say "speech" too (TeleSpeechASR, granite-speech).
  if (/whisper|transcri|diarize|speech-?to-?text|granite-speech|(?:^|[^a-z])stt(?:[^a-z]|$)|asr(?:[^a-z]|$)/.test(id)) return "stt";
  if (/(?:^|[^a-z])tts(?:[^a-z]|$)|speech|(?:^|[^a-z])voice(?:[^a-z]|$)/.test(id)) return "tts";
  if (/embed|(?:^|[^a-z])(?:bge|e5|gte)(?:[^a-z]|$)/.test(id)) return "embedding";
  if (/nano-?banana|dall-e|gpt-image|chatgpt-image|imagen|stable-diffusion|sdxl|seedream|cogview|kolors|wanx|(?:^|[^a-z])(?:flux|image)(?:[^a-z]|$)/.test(id)) return "image";
  return null;
}

export function modelTestMode(kind: ModelKind, protocol: Protocol): "live" | "presence" | "none" {
  if (kind === "music" || kind === "video") return "presence";
  if (kind === "realtime" || kind === "moderation") return "none";
  if (kind === "chat" || protocol === "openai" || protocol === "openai-responses") return "live";
  return protocol === "gemini" && kind !== "tts" && kind !== "decision" ? "live" : "none";
}

/** The kind of model a slot takes: the text slots take chat models, each optional slot its own kind. */
export function slotKind(slot: ModelSlotName): ModelKind {
  return slot === "decision" ? slot : MULTIMODAL_SLOTS.find((name) => name === slot) ?? "chat";
}

/**
 * Whether a model of `kind` may serve `slot`: a model of the slot's own kind, or a chat model on the `stt` slot of
 * the Gemini protocol, which transcribes through `generateContent` with a chat model (it has no speech models).
 */
export function kindServes(kind: ModelKind, slot: ModelSlotName, protocol: Protocol | string): boolean {
  return kind === slotKind(slot) || (slot === "stt" && protocol === "gemini" && kind === "chat");
}

/**
 * The kind of a model that may not serve `slot`, or null when it may: one whose kind nobody knows (an unlisted name
 * that says nothing) is let through, since the operator can state it (DU-98).
 */
export function kindMismatch(
  provider: { id: string; protocol: Protocol | string },
  modelId: string,
  row: ProviderModel | null | undefined,
  slot: ModelSlotName,
): ModelKind | null {
  const { kind, kindKnown } = modelCapabilities(provider, modelId, row);
  return !kindKnown || kindServes(kind, slot, row?.protocol ?? provider.protocol) ? null : kind;
}

/** Providers whose models read images unless their name says otherwise. */
const VISION_BY_DEFAULT = new Set(["opencode-go", "openai", "openai-responses", "anthropic", "gemini", "openrouter", "xai"]);
/** The preset providers that are text-only unless a model's name says otherwise (`test/model-gateway.test.ts` keeps both lists in step with the presets). */
const TEXT_BY_DEFAULT = new Set(["deepseek", "groq", "ollama"]);

/** What the vision default is asked about: a preset provider by its id, any other by its protocol. */
export function visionHint(provider: { id: string; protocol: string }): string {
  return VISION_BY_DEFAULT.has(provider.id) || TEXT_BY_DEFAULT.has(provider.id) ? provider.id : provider.protocol;
}

/** The id a catalog row is filed under: lower case, no vendor prefix, no tag, no snapshot date. */
export function catalogId(modelId: string): string {
  const base = (modelId.trim().toLowerCase().split("/").at(-1) ?? "").split(":")[0] ?? "";
  return base.replace(/@\d{8}$/, "");
}

const DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
const PROVIDER_TAG = /:[a-z0-9._-]+$/i;

/** Keep the provider prefix and spelling intact when grouping dated releases. */
export function modelSnapshotInfo(modelId: string): { baseId: string; snapshotTag: string | null } {
  const tag = modelId.match(PROVIDER_TAG)?.[0] ?? "";
  const name = modelId.slice(0, modelId.length - tag.length);
  const suffix = name.match(/(?:[-@]\d{8}|-\d{4}-\d{2}-\d{2}|-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/)?.[0];
  // 1024 is a common dimension even though it also looks like October 24.
  if (!suffix || suffix === "-1024" || suffix === name) return { baseId: modelId, snapshotTag: null };
  return { baseId: name.slice(0, -suffix.length) + tag, snapshotTag: suffix.slice(1) };
}

function classificationId(modelId: string): string {
  return modelSnapshotInfo(modelId).baseId.replace(PROVIDER_TAG, "").toLowerCase();
}

/** The catalog row of this exact model (a snapshot date is ignored); undefined for a model the catalog does not list. */
export function catalogRow(modelId: string): CatalogRow | undefined {
  const id = catalogId(modelId);
  if (!id) return undefined;
  return (Object.hasOwn(active, id) ? active[id] : undefined)
    ?? (DATE_SUFFIX.test(id) && Object.hasOwn(active, id.replace(DATE_SUFFIX, "")) ? active[id.replace(DATE_SUFFIX, "")] : undefined);
}

const NO_VISION_NAME = /(?:^|[-_])(?:transcribe|whisper|diarize|audio|speech|realtime|live|stt|asr|lyria|veo|sora|moderation|rerank|luna|embedding|image-generation|tts|text-only)(?:$|[-_.:])/;

/**
 * The nearest listed relative: the longest catalog id this id starts with, at
 * a separator. It answers for capabilities (a family shares them) but never
 * for a price.
 */
function familyRow(modelId: string): CatalogRow | undefined {
  const id = catalogId(modelId).replace(DATE_SUFFIX, "");
  if (mediaKindOf(modelId) !== null || NO_VISION_NAME.test(id)) return undefined;
  let best: string | undefined;
  for (const known of Object.keys(active)) {
    if (id.length > known.length && id.startsWith(known) && /[-.:_]/.test(id[known.length] ?? "") && (!best || known.length > best.length)) best = known;
  }
  return best ? active[best] : undefined;
}

function nameSaysDocuments(modelId: string): boolean {
  const model = catalogId(modelId);
  // The providers read a PDF as text plus page images, so a model without image input is out.
  if (!model || /^o[13]-mini(?:$|[-:])/.test(model) || NO_VISION_NAME.test(model)
    || /(?:^|[-_])(?:image|search)(?:$|[-_:.])/.test(model)) return false;
  return /^(?:claude-3[.-][5-9]|claude-[a-z]+-[4-9]|claude-[4-9]|gemini-(?:1\.5|[2-9])|gpt-(?:4o|4\.1|[5-9])|o[34])(?:$|[-.:])/.test(model);
}

function nameSaysVision(providerIdOrProtocol: string, modelId: string): boolean {
  const model = catalogId(modelId);
  if (!model || /^(?:deepseek-(?:chat|reasoner|r1|v[234])|gpt-3\.5|o[13]-mini)(?:$|[-:])/.test(model)
    || /^(?:gpt-4|gpt-4-\d{4}(?:-preview)?|gpt-4-turbo-preview)(?:$|:)/.test(model)
    || NO_VISION_NAME.test(model)) return false;
  if (/(?:^|[-_.])(?:vision|llava|bakllava|moondream|pixtral|internvl\d*|vl)(?:$|[-_.:])/.test(model)
    || /^(?:gpt-4o|gpt-4\.1|gpt-[5-9]|claude-[34]|claude-(?:sonnet|opus|haiku|fable|mythos)-[4-9]|gemini-(?:1\.5|[2-9])|gemma-?[3-9]|llama-?4|qwen[\d.]+-?vl)(?:$|[-.:])/.test(model)) return true;
  return VISION_BY_DEFAULT.has(providerIdOrProtocol.trim().toLowerCase());
}

/** Models that take no temperature, by name, for those the catalog does not list. */
function nameSaysFixedSampling(protocol: Protocol | string, modelId: string): boolean {
  const model = catalogId(modelId);
  if (protocol === "anthropic") return /^claude-(?:fable|mythos)|^claude-opus-(?:4-[7-9]|[5-9])|^claude-(?:sonnet|haiku)-[5-9]/.test(model);
  return /^(?:o[134]|gpt-5)(?:$|[-.])/.test(model);
}

const has = (row: CatalogRow | undefined, letter: string): boolean | undefined => (row ? row[5].includes(letter) : undefined);

/** The capabilities and prices of one model; `row` is the operator's entry for it, when there is one. */
export function modelCapabilities(
  provider: { id: string; protocol: Protocol | string },
  modelId: string,
  row?: Partial<ModelMeta> & Partial<Pick<ProviderModel, "supportsVision" | "contextWindow" | "maxOutputTokens" | "capabilities">> | null,
  listedVision?: boolean | null,
): ModelCapabilities {
  const kind = row?.kind ?? mediaKindOf(modelId) ?? "chat";
  const exact = catalogRow(modelId);
  const family = exact ?? (kind === "chat" ? familyRow(modelId) : undefined);
  const id = classificationId(modelId);
  const live = kind === "realtime" && /(?:^|\/)gemini-4-live$/.test(id);
  const vision = row?.supportsVision ?? listedVision ?? (
    kind === "chat" ? has(family, "v") ?? nameSaysVision(visionHint(provider), modelId)
    : kind === "decision" ? /(?:^|[-_/:])gpt-[5-9](?:\.\d+)?-luna(?:$|[-_.:])/.test(id)
    : kind === "realtime" ? live
    : kind === "moderation" ? /(?:^|\/)omni-moderation-latest$/.test(id)
    : kind === "music" ? /(?:^|\/)lyria-(?:3\.5|3-clip-preview)$/.test(id)
    : (kind === "image" || kind === "video") && /nano-?banana|gemini-omni|gpt-image|gemini-\d+(?:\.\d+)?-[a-z0-9.-]*-image/.test(id)
  );
  const nativeAv = kind === "chat" && (
    (provider.protocol === "gemini" && /(?:^|\/)gemini-(?:(?:1\.5|[23](?:\.\d+)?)-(?:flash|pro)|4-(?:carbon|hydrogen|neon))(?:-|$)/.test(id))
    || (provider.protocol === "openai-responses" && /(?:^|\/)gpt-6\.3-astra(?:-|$)/.test(id))
  );
  return {
    audioIn: row?.capabilities?.audioIn ?? (nativeAv || live || kind === "stt"
      || (kind === "realtime" && /(?:^|\/)gemini-4-live-translate$/.test(id))
      || (kind === "music" && /(?:^|\/)lyria-4$/.test(id))),
    videoIn: row?.capabilities?.videoIn ?? (nativeAv || live || (kind === "video" && /(?:^|\/)gemini-omni-1\.2-flash$/.test(id))),
    vision,
    documents: row?.supportsDocuments ?? (kind === "chat" && (has(family, "d") ?? nameSaysDocuments(modelId))),
    tools: row?.supportsTools ?? (kind === "chat" && (has(family, "t") ?? true)),
    streaming: row?.supportsStreaming ?? true,
    reasoning: row?.supportsReasoning ?? has(family, "e") ?? false,
    jsonSchema: row?.supportsJsonSchema ?? (kind === "decision" || has(family, "s") === true),
    fixedSampling: has(family, "f") ?? nameSaysFixedSampling(provider.protocol, modelId),
    nativeSearch: row?.nativeSearch ?? null,
    priceIn: row?.priceIn ?? exact?.[0] ?? null,
    priceOut: row?.priceOut ?? exact?.[1] ?? null,
    priceCached: row?.priceCached ?? (row?.priceIn == null ? (exact?.[2] ?? null) : null),
    contextWindow: row?.contextWindow ?? exact?.[3] ?? null,
    maxOutputTokens: row?.maxOutputTokens ?? exact?.[4] ?? null,
    kind,
    kindKnown: Boolean(row?.kind) || kind !== "chat" || family !== undefined,
    pricePerMChars: row?.pricePerMChars ?? null,
    listed: exact !== undefined,
  };
}

export function modelSupportsVision(providerIdOrProtocol: string, modelId: string, override?: boolean | null, listedVision?: boolean | null): boolean {
  return override ?? listedVision ?? modelCapabilities({ id: providerIdOrProtocol, protocol: providerIdOrProtocol }, modelId).vision;
}

/** Whether the model reads a PDF as a native document part. */
export function modelSupportsDocuments(providerIdOrProtocol: string, modelId: string, override?: boolean): boolean {
  return override ?? modelCapabilities({ id: providerIdOrProtocol, protocol: providerIdOrProtocol }, modelId).documents;
}

/** What the tokens of one call cost, in millionths of a US dollar; null when the model has no known price. */
export function usageCostMicroUsd(
  caps: Pick<ModelCapabilities, "priceIn" | "priceOut" | "priceCached">,
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; promptTokens?: number; cacheWriteTokens?: number } | undefined,
  protocol?: Protocol | string,
): number | null {
  if (!usage || caps.priceIn === null || caps.priceOut === null) return null;
  const cached = Math.max(0, usage.cachedTokens ?? 0);
  // Adapters that report the whole prompt as input include the cached part; Anthropic reports it apart.
  const fresh = usage.promptTokens === undefined ? Math.max(0, usage.inputTokens - cached) : Math.max(0, usage.inputTokens);
  const written = Math.max(0, usage.cacheWriteTokens ?? 0);
  // Without a cache price, Anthropic's rule (a tenth of the input price) is used there and the full input price elsewhere.
  const cachedPrice = caps.priceCached ?? (protocol === "anthropic" ? caps.priceIn * 0.1 : caps.priceIn);
  // A price per million tokens times tokens is millionths of a dollar. A cache write costs a quarter more than input.
  const micro = fresh * caps.priceIn + written * caps.priceIn * 1.25 + cached * cachedPrice + Math.max(0, usage.outputTokens) * caps.priceOut;
  return Math.max(0, Math.round(micro));
}
