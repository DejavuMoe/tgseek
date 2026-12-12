import { z } from "zod";
import type { Capability, GrantableCapability } from "../scope";

/**
 * Grants narrower than a capability (AD-2). An access rule may limit a
 * capability it carries (`acl_rules.limits_json`):
 *
 * - `only`: the rule gives these tools of the capability and nothing else.
 *   Its holder does **not** hold the capability: everything else the
 *   capability stands for (managing memories and documents of the
 *   conversation, the reach of what is learned, passing the grant on) stays
 *   out of reach.
 * - bounds on what a tool may do: the longest mute, the age of the messages
 *   that may be deleted.
 *
 * A rule without limits means the whole capability, as before. Among several
 * rules that apply to a caller the widest wins, per tool.
 */
export const LIMITABLE_CAPABILITIES = ["mod"] as const satisfies readonly GrantableCapability[];
export type LimitableCapability = (typeof LIMITABLE_CAPABILITIES)[number];

/** Tools a limited rule may name at most. */
export const MAX_ONLY_TOOLS = 24;
export const MUTE_BOUND_MIN_SEC = 30;
export const MUTE_BOUND_MAX_SEC = 366 * 86_400;
/** The widest delete window a rule can state: what platforms let a bot delete at all. */
export const DELETE_WINDOW_MAX_MIN = 2_880;

export interface CapabilityLimits {
  /** Only these tools of the capability. */
  only?: string[];
  /** Longest mute in seconds (`mod_restrict`). */
  maxMuteSec?: number;
  /** Only messages of the last N minutes may be deleted (`mod_delete_batch`; no clearing of a member's history). */
  deleteWindowMin?: number;
}

export type RuleLimits = Partial<Record<LimitableCapability, CapabilityLimits>>;

/** The tools each bound applies to. */
export const BOUND_TOOLS = {
  maxMuteSec: ["mod_restrict"],
  deleteWindowMin: ["mod_delete_batch", "mod_kick_ban"],
} as const satisfies Record<Exclude<keyof CapabilityLimits, "only">, readonly string[]>;
export type BoundName = keyof typeof BOUND_TOOLS;

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

export const capabilityLimitsSchema = z.strictObject({
  only: z.array(z.string().regex(TOOL_NAME_RE)).min(1).max(MAX_ONLY_TOOLS).optional(),
  maxMuteSec: z.number().int().min(MUTE_BOUND_MIN_SEC).max(MUTE_BOUND_MAX_SEC).optional(),
  deleteWindowMin: z.number().int().min(1).max(DELETE_WINDOW_MAX_MIN).optional(),
});

export const ruleLimitsSchema = z.strictObject({ mod: capabilityLimitsSchema.optional() });

/** Limits that grant no tool at all: what a stored value that cannot be read is taken for. */
const NOTHING: CapabilityLimits = { only: [] };

function tidy(limits: CapabilityLimits): CapabilityLimits | null {
  const out: CapabilityLimits = {};
  if (limits.only) out.only = [...new Set(limits.only)].sort();
  if (limits.maxMuteSec !== undefined) out.maxMuteSec = limits.maxMuteSec;
  if (limits.deleteWindowMin !== undefined) out.deleteWindowMin = limits.deleteWindowMin;
  return Object.keys(out).length ? out : null;
}

/**
 * Reads `acl_rules.limits_json`. NULL means no limits. A value that cannot be
 * read fails closed: every capability that can be limited is limited to no
 * tool, so a damaged row never widens a grant.
 */
export function parseRuleLimits(json: string | null | undefined): RuleLimits {
  if (json === null || json === undefined) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return Object.fromEntries(LIMITABLE_CAPABILITIES.map((cap) => [cap, NOTHING]));
  }
  const parsed = ruleLimitsSchema.safeParse(raw);
  if (!parsed.success) return Object.fromEntries(LIMITABLE_CAPABILITIES.map((cap) => [cap, NOTHING]));
  return normalizeRuleLimits(parsed.data);
}

/** Drops empty entries and sorts tool lists, so equal limits are stored equally. */
export function normalizeRuleLimits(limits: RuleLimits | null | undefined): RuleLimits {
  const out: RuleLimits = {};
  for (const cap of LIMITABLE_CAPABILITIES) {
    const entry = limits?.[cap] && tidy(limits[cap]);
    if (entry) out[cap] = entry;
  }
  return out;
}

/** The stored form: NULL when nothing is limited. */
export function serializeRuleLimits(limits: RuleLimits): string | null {
  const tidyLimits = normalizeRuleLimits(limits);
  return Object.keys(tidyLimits).length ? JSON.stringify(tidyLimits) : null;
}

/** Whether a rule limits `capability` in any way (a tool list or a bound). */
export function isLimited(limits: RuleLimits, capability: Capability): boolean {
  return (limits as Partial<Record<Capability, CapabilityLimits>>)[capability] !== undefined;
}

/** A rule as the access computation reads it. */
interface LimitedRule {
  capabilities: readonly Capability[];
  limits: RuleLimits;
}

const limitsOf = (rule: LimitedRule, capability: Capability): CapabilityLimits | undefined =>
  (rule.limits as Partial<Record<Capability, CapabilityLimits>>)[capability];

/** What the rules that apply to one caller give them. */
export interface RuleAccess {
  /** Capabilities held in full (some rule carries them without a tool list). */
  full: Set<Capability>;
  /** For a capability not held in full: the tools the rules name. */
  tools: Map<Capability, Set<string>>;
}

export function accessOf(rules: readonly LimitedRule[]): RuleAccess {
  const full = new Set<Capability>();
  const tools = new Map<Capability, Set<string>>();
  for (const rule of rules) {
    for (const capability of rule.capabilities) {
      const only = limitsOf(rule, capability)?.only;
      if (!only) {
        full.add(capability);
        continue;
      }
      const names = tools.get(capability) ?? new Set<string>();
      for (const name of only) names.add(name);
      tools.set(capability, names);
    }
  }
  for (const capability of full) tools.delete(capability);
  for (const [capability, names] of tools) if (names.size === 0) tools.delete(capability);
  return { full, tools };
}

/**
 * The bound that applies to a caller's use of `tool`, from the rules that let
 * them use it: the widest of them, and none (null) as soon as one such rule
 * states no bound. Rules that do not carry the tool say nothing about it.
 */
export function boundOf(rules: readonly LimitedRule[], capability: LimitableCapability, tool: string, bound: BoundName): number | null {
  let widest: number | null = null;
  for (const rule of rules) {
    if (!rule.capabilities.includes(capability)) continue;
    const limits = limitsOf(rule, capability);
    if (limits?.only && !limits.only.includes(tool)) continue;
    const value = limits?.[bound];
    if (value === undefined) return null;
    widest = widest === null ? value : Math.max(widest, value);
  }
  return widest;
}
