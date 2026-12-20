/**
 * Retired marketplace items.
 *
 * An installed plugin or skill is a local copy: it keeps running after the
 * official marketplace drops it. The console only tells the operator that
 * nobody maintains it any more and suggests uninstalling it; nothing is
 * disabled or removed automatically.
 *
 * Two lists are merged: the one compiled into this core (so the notice shows
 * right after an image update, with no network) and the `retired` list of the
 * official marketplace index (so an item can be retired between releases).
 * Operator-added sources cannot retire anything.
 */
import { z } from "zod";
import { PLUGIN_ID_RE } from "./ids";

export const RETIREMENT_REASONS = [
  /** Dropped from the marketplace with no replacement. */
  "discontinued",
  /** Folded into another item (`replacedBy`). */
  "merged",
  /** The core does this by itself now. */
  "builtin",
] as const;

/** A skill id may be longer than a plugin id and may start with a digit (`skillIdSchema`). */
const SKILL_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const retirementSchema = z
  .object({
    id: z.string().max(64),
    kind: z.enum(["plugin", "skill"]),
    reason: z.enum(RETIREMENT_REASONS).catch("discontinued"),
    /** Id of the item to install instead. */
    replacedBy: z.string().max(64).optional(),
  })
  .refine((item) => {
    const rule = item.kind === "skill" ? SKILL_ID_RE : PLUGIN_ID_RE;
    return rule.test(item.id) && (item.replacedBy === undefined || rule.test(item.replacedBy));
  });
export type Retirement = z.output<typeof retirementSchema>;

/** What the console shows on an installed item. */
export type RetirementNotice = Pick<Retirement, "reason" | "replacedBy">;

export const MAX_RETIREMENTS = 200;
const OFFICIAL_SOURCE_ID = "official";
/** Official skill packs were installed from this repository; a skill the operator wrote under the same id is not one of them. */
const OFFICIAL_SKILL_URL = /^https:\/\/raw\.githubusercontent\.com\/DejavuMoe\/tgseek-plugins\/[^/]+\/skills\/([a-z0-9][a-z0-9-]{0,63})\/SKILL\.md$/;

/** Retired as of this core version. */
export const BUILTIN_RETIREMENTS: readonly Retirement[] = [
  { id: "release-watch", kind: "plugin", reason: "merged", replacedBy: "feed-watch" },
  { id: "rss-watch", kind: "plugin", reason: "merged", replacedBy: "feed-watch" },
  { id: "chat-notes", kind: "plugin", reason: "discontinued" },
  { id: "web-toolkit", kind: "plugin", reason: "discontinued" },
  { id: "code-review", kind: "skill", reason: "discontinued" },
  { id: "daily-briefing", kind: "skill", reason: "discontinued" },
  { id: "log-triage", kind: "skill", reason: "discontinued" },
  { id: "tech-translator", kind: "skill", reason: "discontinued" },
];

/** Reads the `retired` list of a marketplace index entry by entry; a bad entry is dropped, never the whole list. */
export function parseRetirements(input: unknown): Retirement[] {
  if (!Array.isArray(input)) return [];
  const out: Retirement[] = [];
  const seen = new Set<string>();
  for (const raw of input.slice(0, MAX_RETIREMENTS)) {
    const parsed = retirementSchema.safeParse(raw);
    if (!parsed.success) continue;
    const key = `${parsed.data.kind}:${parsed.data.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed.data);
  }
  return out;
}

export class RetirementRegistry {
  private online: readonly Retirement[] = [];

  constructor(private readonly builtin: readonly Retirement[] = BUILTIN_RETIREMENTS) {}

  /** Replaces the list read from the official marketplace index. */
  setOnline(list: readonly Retirement[]): void {
    this.online = list;
  }

  private find(kind: Retirement["kind"], id: string): RetirementNotice | null {
    // The online list is newer than the compiled-in one.
    const hit = [...this.online, ...this.builtin].find((entry) => entry.kind === kind && entry.id === id);
    return hit ? { reason: hit.reason, ...(hit.replacedBy ? { replacedBy: hit.replacedBy } : {}) } : null;
  }

  /** All retirements, with online entries taking precedence over built-ins. */
  list(): Retirement[] {
    const out: Retirement[] = [];
    const seen = new Set<string>();
    for (const entry of [...this.online, ...this.builtin]) {
      const key = `${entry.kind}:${entry.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: entry.id, kind: entry.kind, reason: entry.reason, ...(entry.replacedBy ? { replacedBy: entry.replacedBy } : {}) });
    }
    return out;
  }

  /**
   * A retired plugin that was installed from the official marketplace. A copy from an operator-added source
   * (someone else's plugin under the same id) or one uploaded by hand (the operator's own build, such as the
   * `chat-notes` example of the SDK guide) is never flagged: only the official source can speak for its items.
   */
  forPlugin(plugin: { id: string; installed: { sourceId: string | null } | null }): RetirementNotice | null {
    if (plugin.installed?.sourceId !== OFFICIAL_SOURCE_ID) return null;
    return this.find("plugin", plugin.id);
  }

  /** A retired official skill pack; a skill written or imported from elsewhere is never flagged. */
  forSkill(skill: { id: string; sourceUrl: string | null }): RetirementNotice | null {
    const official = skill.sourceUrl ? OFFICIAL_SKILL_URL.exec(skill.sourceUrl)?.[1] : undefined;
    return official === skill.id ? this.find("skill", skill.id) : null;
  }

  /** Whether a marketplace item must not be offered for a new installation. */
  isRetired(kind: Retirement["kind"], id: string): boolean {
    return this.find(kind, id) !== null;
  }
}
