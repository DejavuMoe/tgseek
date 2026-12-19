/**
 * What a provider's sub-endpoints and a model's stated multimodal abilities look like to the console (v0.6.25).
 * Nothing here reads the page or the dictionary, so the tests import it as it is.
 */
import type { EndpointCaps, ExtendedCap, ModelExtendedCaps, ModelExtendedCapsPatch, ProviderEndpoint } from "../../lib/types";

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

/** The manual answer for one sub-endpoint: left to the service, or pinned on or off. */
export type EndpointPin = "auto" | "on" | "off";
export function endpointPin(caps: EndpointCaps | undefined, key: ProviderEndpoint): EndpointPin {
  const stored = caps?.[key];
  return stored === true ? "on" : stored === false ? "off" : "auto";
}
/** What `PUT /api/providers/<id>` takes for a pin: null clears a stored answer. */
export const endpointPinValue = (pin: EndpointPin): boolean | null => (pin === "auto" ? null : pin === "on");
/** What applies to a sub-endpoint now: supported, unsupported, or not known yet. */
export function endpointState(effective: EndpointCaps | undefined, key: ProviderEndpoint): EndpointPin {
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
