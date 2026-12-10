/**
 * Owner preference learning (LE-7). When the owner corrected the same thing
 * more than once, the review may propose one line for the persona's owner
 * preferences ("answer in Chinese unless asked otherwise").
 *
 * - A proposal needs at least two corrections by an owner as evidence; the
 *   check is on the recorded traces, not on what the model claims.
 * - `preferenceLearningMode` decides how it lands: `confirm` (the default)
 *   asks the owner, `auto` appends the line and says so, `off` proposes none.
 * - The line is appended to the `ownerPrefs` layer only. Identity and rules
 *   are never written by a model, and a preference is prompt text: it grants
 *   no tool, capability or scope.
 * - Every change is a ledger entry; undoing it removes that line again.
 */
import type { Repos } from "../db/repo";
import type { LearningEvent, LearningEvidence } from "../db/repo/learning-events";
import { normalizeFact } from "../db/repo/memories";
import { escapeHtml } from "../format/html";
import { loadPersona, MAX_PERSONA_LAYER_CHARS, savePersona } from "../llm/persona";
import type { Logger } from "../logger";
import { GLOBAL_SCOPE_KEY } from "../scope";
import type { LearnMode } from "../settings";
import { LedgerError, type LearningLedger } from "./ledger";
import { screenLearnedText, type ScreenRefusal } from "./safety";
import { jaccard, termsOf } from "./text";

/** Owner corrections a preference must rest on. */
export const PREFERENCE_MIN_CORRECTIONS = 2;
export const MAX_PREFERENCE_CHARS = 200;
/** Preference proposals per day at most. */
export const PREFERENCES_PER_DAY = 2;
const SAME_PREFERENCE = 0.6;
const DAY_MS = 86_400_000;

export type PreferenceResult =
  | { status: "applied" | "pending"; event: LearningEvent }
  | { status: "refused"; reason: ScreenRefusal | "off" | "evidence" | "known" | "daily-cap" | "full" };

export interface PreferenceLearnerDeps {
  repos: Pick<Repos, "settings" | "learningEvents" | "traces">;
  ledger: LearningLedger;
  /** The `preferenceLearningMode` runtime setting. */
  mode: () => LearnMode;
  scrub?: (text: string) => string;
  log?: Pick<Logger, "debug" | "info" | "warn">;
  now?: () => number;
}

function lineOf(text: string): string {
  return `- ${text}`;
}

/** The lines of the owner preferences, without list markers. */
function linesOf(prefs: string): string[] {
  return prefs.split(/\r?\n/).map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim()).filter(Boolean);
}

export class PreferenceLearner {
  constructor(private readonly deps: PreferenceLearnerDeps) {
    deps.ledger.registerKind("preference", {
      apply: (event) => this.applyPending(event),
      undo: (event) => this.undo(event),
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private known(text: string): boolean {
    const terms = termsOf(text);
    const key = normalizeFact(text);
    return linesOf(loadPersona(this.deps.repos.settings).ownerPrefs).some((line) => normalizeFact(line) === key || jaccard(terms, termsOf(line)) >= SAME_PREFERENCE);
  }

  /** Appends the line; throws a `LedgerError` when the layer is full. */
  private append(text: string): void {
    const current = loadPersona(this.deps.repos.settings).ownerPrefs.replace(/\s+$/, "");
    const next = current ? `${current}\n${lineOf(text)}` : lineOf(text);
    if (next.length > MAX_PERSONA_LAYER_CHARS) throw new LedgerError("the owner preferences are full", "FAILED");
    savePersona(this.deps.repos.settings, { ownerPrefs: next });
  }

  /**
   * One proposal of the review. `traceIds` are the corrections it names; the
   * ones that really are an owner's corrections must number at least two.
   */
  propose(input: { text: string; traceIds: readonly number[]; ownerId?: string | null; reason?: string; trusted?: readonly string[] }): PreferenceResult {
    const mode = this.deps.mode();
    if (mode === "off") return { status: "refused", reason: "off" };
    const now = this.now();
    const wanted = new Set(input.traceIds);
    const corrections = this.deps.repos.traces
      .recent({ kinds: ["correction"], origins: ["owner"], limit: 500 })
      .filter((trace) => wanted.has(trace.id));
    if (corrections.length < PREFERENCE_MIN_CORRECTIONS) return { status: "refused", reason: "evidence" };
    const screened = screenLearnedText(input.text.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, ""), {
      maxChars: MAX_PREFERENCE_CHARS, scrub: this.deps.scrub, trusted: input.trusted,
    });
    if (!screened.ok) return { status: "refused", reason: screened.reason };
    const text = screened.text;
    if (this.known(text)) return { status: "refused", reason: "known" };
    const recent = this.deps.repos.learningEvents.list({ kind: "preference", since: now - 30 * DAY_MS, limit: 200 });
    // A line that was proposed before (and rejected, undone or still waits) is not proposed again.
    const terms = termsOf(text);
    if (recent.some((event) => jaccard(terms, termsOf(event.summary)) >= SAME_PREFERENCE)) return { status: "refused", reason: "known" };
    if (recent.filter((event) => now - event.createdAt < DAY_MS).length >= PREFERENCES_PER_DAY) return { status: "refused", reason: "daily-cap" };
    const evidence: LearningEvidence = {
      traces: corrections.map((trace) => trace.id),
      turns: [...new Set(corrections.flatMap((trace) => (trace.turnId ? [trace.turnId] : [])))],
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
    };
    const base = {
      kind: "preference" as const, action: "append" as const, scopeKey: GLOBAL_SCOPE_KEY, summary: text, origin: "owner" as const,
      originUserId: input.ownerId ?? corrections[0]?.callerId ?? null, source: "reflection" as const, evidence, after: { text }, createdAt: now,
    };
    if (mode === "confirm") return { status: "pending", event: this.deps.ledger.record({ ...base, status: "pending" }) };
    try {
      this.append(text);
    } catch (err) {
      if (err instanceof LedgerError) return { status: "refused", reason: "full" };
      throw err;
    }
    const event = this.deps.ledger.record({ ...base, status: "applied" });
    void this.deps.ledger.notice(
      `🧠 你多次这样纠正过我，我把它记进了所有者偏好：\n<blockquote>${escapeHtml(text)}</blockquote>\n可以在管理后台 → 智能体与权限 → 人设 中修改。`,
      event.id,
    );
    this.deps.log?.info("owner preference learned", { event: event.id });
    return { status: "applied", event };
  }

  private textOf(event: LearningEvent): string {
    const text = typeof event.after?.text === "string" ? event.after.text.trim() : "";
    if (!text) throw new LedgerError("this entry holds no preference", "FAILED");
    return text;
  }

  private applyPending(event: LearningEvent): { after: Record<string, unknown> } {
    const text = this.textOf(event);
    // A line the owner wrote meanwhile is theirs: nothing is appended, and undoing this entry leaves it alone.
    const appended = !this.known(text);
    if (appended) this.append(text);
    return { after: { text, appended } };
  }

  /** Removes the line again. A line the owner has rewritten since is theirs and stays. */
  private undo(event: LearningEvent): void {
    if (event.after?.appended === false) return;
    const key = normalizeFact(this.textOf(event));
    const current = loadPersona(this.deps.repos.settings).ownerPrefs;
    const kept = current.split(/\r?\n/).filter((line) => normalizeFact(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "")) !== key);
    savePersona(this.deps.repos.settings, { ownerPrefs: kept.join("\n").replace(/\s+$/, "") });
  }
}
