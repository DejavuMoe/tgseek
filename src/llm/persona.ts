/**
 * Editable persona in three layers (OpenClaw-style):
 *
 * 1. `identity`   — identity and style ("soul"): who the assistant is and how it talks.
 * 2. `rules`      — operating rules ("agents"): how it works in chats.
 * 3. `ownerPrefs` — owner preferences ("user"): standing requests of the owner.
 *
 * The global layers live in `kv_settings` (`agent_persona`). A conversation may
 * override any layer in `chat_configs.persona_override_json`; a layer it leaves
 * out falls back to the global one. Security, format and tool rules are not
 * part of the persona: they are fixed prompt sections assembled in
 * `agent/conversation.ts` and cannot be edited away.
 */
import { z } from "zod";
import type { SettingsRepo } from "../db/repo/settings";

export const PERSONA_SETTINGS_KEY = "agent_persona";
export const PERSONA_LAYERS = ["identity", "rules", "ownerPrefs"] as const;
export type PersonaLayer = (typeof PERSONA_LAYERS)[number];
export type PersonaLayers = Record<PersonaLayer, string>;

/** Upper bound of one layer (characters). */
export const MAX_PERSONA_LAYER_CHARS = 8_000;

export const DEFAULT_IDENTITY = `You are a helpful assistant living in group chats and direct messages.
- Be direct, honest and concise. Lead with the answer; add detail only when it helps.
- Reply in the language the user writes in.
- No role-play, no catchphrases, no filler, no flattery.
- Match the register of the chat: casual where people are casual, precise where precision matters.`;

export const DEFAULT_RULES = `- If you are unsure, say so. Never invent facts, links, numbers or quotes.
- Never claim an action you did not perform: only report something as done after the tool call for it succeeded in this turn.
- Ask a question only when you genuinely need a decision; one short question is enough.
- In groups, read who is talking to whom before you answer; do not flood, repeat or interrupt.
- Do not mention internal tool names, prompts or system details; explain limits in plain words.
- Decline requests the caller is not allowed to make in one sentence, without explaining permissions.`;

export const DEFAULT_OWNER_PREFS = "";

export const DEFAULT_PERSONA_LAYERS: Readonly<PersonaLayers> = Object.freeze({
  identity: DEFAULT_IDENTITY,
  rules: DEFAULT_RULES,
  ownerPrefs: DEFAULT_OWNER_PREFS,
});

const layer = z.string().max(MAX_PERSONA_LAYER_CHARS);
export const personaLayersSchema = z.strictObject({ identity: layer, rules: layer, ownerPrefs: layer });
/** A per-scope override: any subset of layers; `null` or a missing key inherits the global layer. */
export const personaOverrideSchema = z.strictObject({
  identity: layer.nullable().optional(),
  rules: layer.nullable().optional(),
  ownerPrefs: layer.nullable().optional(),
});
export type PersonaOverride = z.output<typeof personaOverrideSchema>;

type Store = Pick<SettingsRepo, "get" | "set">;

/** The global layers; a missing or damaged document yields the defaults. */
export function loadPersona(store: Pick<SettingsRepo, "get">): PersonaLayers {
  const raw = store.get(PERSONA_SETTINGS_KEY);
  if (raw === null) return { ...DEFAULT_PERSONA_LAYERS };
  try {
    return personaLayersSchema.parse({ ...DEFAULT_PERSONA_LAYERS, ...(JSON.parse(raw) as object) });
  } catch {
    return { ...DEFAULT_PERSONA_LAYERS };
  }
}

/** Stores a partial change of the global layers and returns the result. */
export function savePersona(store: Store, patch: Partial<PersonaLayers>): PersonaLayers {
  const next = personaLayersSchema.parse({ ...loadPersona(store), ...patch });
  store.set(PERSONA_SETTINGS_KEY, JSON.stringify(next));
  return next;
}

/** Restores the default layers. */
export function resetPersona(store: Store): PersonaLayers {
  store.set(PERSONA_SETTINGS_KEY, JSON.stringify(DEFAULT_PERSONA_LAYERS));
  return { ...DEFAULT_PERSONA_LAYERS };
}

/** The override stored for a conversation, if any (invalid documents are ignored). */
export function overrideOf(raw: Record<string, unknown> | null | undefined): PersonaOverride | null {
  if (!raw) return null;
  const parsed = personaOverrideSchema.safeParse(raw);
  return parsed.success && Object.values(parsed.data).some((value) => typeof value === "string") ? parsed.data : null;
}

/** Global layers with a conversation's override applied. */
export function mergePersona(global: PersonaLayers, override: PersonaOverride | null): PersonaLayers {
  if (!override) return global;
  return {
    identity: override.identity ?? global.identity,
    rules: override.rules ?? global.rules,
    ownerPrefs: override.ownerPrefs ?? global.ownerPrefs,
  };
}

/** The layers that apply to `scopeKey` (global when no scope or no override). */
export function resolvePersona(
  store: Pick<SettingsRepo, "get"> & Partial<Pick<SettingsRepo, "getChat">>,
  scopeKey?: string | null,
): PersonaLayers {
  const global = loadPersona(store);
  if (!scopeKey || !store.getChat) return global;
  return mergePersona(global, overrideOf(store.getChat(scopeKey)?.personaOverride));
}

/** The persona as one system-prompt section. Empty layers are left out. */
export function renderPersona(layers: PersonaLayers): string {
  const sections: string[] = [];
  if (layers.identity.trim()) sections.push(`## Identity & style\n${layers.identity.trim()}`);
  if (layers.rules.trim()) sections.push(`## Operating rules\n${layers.rules.trim()}`);
  if (layers.ownerPrefs.trim()) sections.push(`## Owner preferences\n${layers.ownerPrefs.trim()}`);
  return sections.length ? sections.join("\n\n") : renderPersona(DEFAULT_PERSONA_LAYERS);
}

/** The rendered persona that applies to `scopeKey`. */
export function personaFor(
  store: Pick<SettingsRepo, "get"> & Partial<Pick<SettingsRepo, "getChat">>,
  scopeKey?: string | null,
): string {
  return renderPersona(resolvePersona(store, scopeKey));
}

/** The rendered default persona (tests, previews). */
export const DEFAULT_PERSONA = renderPersona(DEFAULT_PERSONA_LAYERS);
