/**
 * The rules of the model slots as the console knows them: which slots exist and in what order, which kind of model
 * each takes, which protocol can serve it, and the settings a slot's form starts from. Nothing here reads the page
 * or the dictionary, so the tests import it as it is and hold it against the service's own lists.
 */
import type { EffectiveCapabilities, GenerationSlotName, ModelKind, MultimodalSlotName, SlotName } from "../../lib/types";

export const SLOT_ORDER = ["chat", "guard", "digest", "planner", "fast", "agent"] as const;
/** Text slots that may stay empty: while empty, the first assigned slot of their stand-in list answers for them. */
export const OPTIONAL_TEXT_SLOTS: readonly SlotName[] = ["fast", "agent"];
/** Who answers an empty slot, in order: `SLOT_FALLBACKS` in src/llm/registry.ts. */
export const SLOT_STAND_INS: Readonly<Partial<Record<SlotName, readonly SlotName[]>>> = {
  digest: ["chat"], planner: ["chat"], fast: ["digest", "guard", "chat"], agent: ["planner", "chat"],
};
/** The optional slots with an endpoint of their own, in the service's order (`MULTIMODAL_SLOTS` in src/db/repo/providers.ts). */
export const MULTIMODAL_SLOT_ORDER = ["stt", "tts", "image", "music", "video", "embedding"] as const satisfies readonly MultimodalSlotName[];
export function isMultimodalSlot(slot: SlotName): slot is MultimodalSlotName {
  return MULTIMODAL_SLOT_ORDER.some((name) => name === slot);
}
/**
 * Music and video (v0.6.26): one request makes a whole track or clip. Nothing stands in for them, a live test would
 * generate one for real, and only owners use them until a group lets its members.
 */
export const GENERATION_SLOTS = ["music", "video"] as const satisfies readonly GenerationSlotName[];
export function isGenerationSlot(slot: SlotName): slot is GenerationSlotName {
  return GENERATION_SLOTS.some((name) => name === slot);
}
/** Every slot, in the order the console lists them: the text slots, the decision slot, then speech, media and search. */
export const SLOT_ROWS: readonly SlotName[] = [...SLOT_ORDER, "decision", ...MULTIMODAL_SLOT_ORDER];
/**
 * A slot whose model answers on an endpoint of its own, not on a chat endpoint: it may stay empty, and takes no
 * reasoning effort and (speech-to-text aside) no sampling settings.
 */
export function isEndpointSlot(slot: SlotName): boolean {
  return slot === "decision" || isMultimodalSlot(slot);
}
/** The Decisions endpoint exists only on the OpenAI protocols (`DecisionClient` in src/llm/decisions.ts). */
export function servesDecisions(protocol: string): boolean {
  return protocol === "openai" || protocol === "openai-responses";
}
/** Music and video are generated over the Gemini protocol only (`speaks` in src/llm/multimodal.ts). */
export function servesGeneration(protocol: string): boolean {
  return protocol === "gemini";
}

/** The kind of model a slot takes (same rule as `slotKind` in src/llm/model-catalog.ts). */
export function slotModelKind(slot: string): ModelKind {
  return slot === "decision" || MULTIMODAL_SLOT_ORDER.some((name) => name === slot) ? slot as ModelKind : "chat";
}
/**
 * Whether a model may go on a slot (the service's `kindServes`): its kind is the slot's, nobody knows its kind, or it is
 * a chat model on the speech-to-text slot of the Gemini protocol, which transcribes with chat models.
 */
export function fitsSlot(model: { effective: Pick<EffectiveCapabilities, "kind" | "kindKnown">; effectiveProtocol?: string }, slot: string): boolean {
  const { kind, kindKnown } = model.effective;
  return !kindKnown || kind === slotModelKind(slot) || (slot === "stt" && model.effectiveProtocol === "gemini" && kind === "chat");
}
/**
 * OPS-02: a speech, image or embedding slot holding a model whose kind nobody knows. The service lets it through
 * (the operator may know better than the catalog), so the console says the kind is unverified instead of staying silent.
 */
export function kindUncertain(model: { effective: Pick<EffectiveCapabilities, "kindKnown"> }, slot: string): boolean {
  return slotModelKind(slot) !== "chat" && !model.effective.kindKnown;
}
/**
 * The model a slot's form starts with among `models`: one known to be of the slot's kind, else the first the slot
 * may take. A media slot then opens on its own model, not on a model whose kind nobody knows.
 */
export function firstFitting<M extends { effective: Pick<EffectiveCapabilities, "kind" | "kindKnown">; effectiveProtocol?: string }>(models: readonly M[], slot: string): M | undefined {
  const wanted = slotModelKind(slot);
  return models.find((model) => model.effective.kindKnown && model.effective.kind === wanted) ?? models.find((model) => fitsSlot(model, slot));
}

/** What a slot's form starts from and falls back to when a field is left blank: `SLOT_DEFAULTS` in src/config.ts, the timeout in seconds. */
export const SLOT_FORM_DEFAULTS: Record<SlotName, { temperature: number; maxTokens: number; timeoutSec: number }> = {
  chat: { temperature: 0.7, maxTokens: 16384, timeoutSec: 120 },
  guard: { temperature: 0.9, maxTokens: 4096, timeoutSec: 60 },
  digest: { temperature: 0.3, maxTokens: 16384, timeoutSec: 120 },
  planner: { temperature: 0.4, maxTokens: 16384, timeoutSec: 120 },
  fast: { temperature: 0.2, maxTokens: 8192, timeoutSec: 45 },
  agent: { temperature: 0.5, maxTokens: 16384, timeoutSec: 120 },
  decision: { temperature: 0, maxTokens: 512, timeoutSec: 15 },
  stt: { temperature: 0, maxTokens: 4096, timeoutSec: 30 },
  tts: { temperature: 0, maxTokens: 4096, timeoutSec: 60 },
  image: { temperature: 0, maxTokens: 4096, timeoutSec: 120 },
  // A track or a clip takes minutes; neither has a token budget (the form never shows or sends one for them).
  music: { temperature: 0.7, maxTokens: 0, timeoutSec: 300 },
  video: { temperature: 0.7, maxTokens: 0, timeoutSec: 240 },
  embedding: { temperature: 0, maxTokens: 4096, timeoutSec: 10 },
};
