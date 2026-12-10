/**
 * Stage 2 of self-learning (v0.5.1): the daily deep reflection engine.
 *
 * - Collects compact, redacted traces in `agent_traces`: tool failures
 *   (`ToolExecutor` failure listener), multi-step tool workflows (inbound
 *   pipeline) and owner corrections (auto-extract).
 * - Once a day (after housekeeping, when `reflectionEnabled`) or on demand
 *   (`POST /api/agent/reflect`), the `digest` slot (else `chat`) reads the last
 *   72 hours of traces, the owner's global memories, the existing lessons and
 *   the skill catalog and answers with strict JSON:
 *   `lessons` are merged into `<DATA_DIR>/memory/global/LESSONS.md` through
 *   the knowledge base (redacted, bounded, deduplicated) and up to three
 *   `skillProposals` go through `SkillManager.proposeOrApply` with
 *   `source: "reflection"` and the current `learningMode` (`auto` applies,
 *   `confirm` stores drafts for the owner).
 * - Traces older than 30 days are pruned on every run.
 *
 * Only the owner's global memories are shown to the model: per-chat memories
 * stay isolated in their scopes. Trace text is framed as untrusted data.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import { normalizeFact } from "../db/repo/memories";
import { MAX_TRACE_SUMMARY_CHARS, TRACE_RETENTION_MS, type AgentTrace, type TraceKind } from "../db/repo/traces";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { generateStructured, parseJsonAnswer } from "../llm/structured";
import type { LlmClient, ModelSlotName } from "../llm/types";
import { redact, type Logger } from "../logger";
import { GLOBAL_SCOPE_KEY } from "../scope";
import { MAX_SKILL_BYTES, SkillError, type SkillLearningMode, type SkillManager } from "../skills/manager";
import type { TaskTracker } from "../util/tasks";
import { localDate } from "../util/time";
import { KnowledgeBaseError, type KnowledgeBase } from "./kb";

export const LESSONS_PATH = "LESSONS.md";
/** Hours of traces one reflection pass reads. */
export const REFLECTION_WINDOW_MS = 72 * 3_600_000;
/** `LESSONS.md` is kept below this size; the oldest bullets are dropped first. */
export const LESSONS_MAX_BYTES = 32 * 1024;
export const MAX_SKILL_PROPOSALS = 3;
const MAX_LESSONS = 10;
const MAX_LESSON_CHARS = 300;
const MAX_TRACES = 150;
const GLOBAL_MEMORIES = 20;
const LESSONS_CONTEXT_CHARS = 4_000;
const SKILL_CONTEXT_CHARS = 12_000;
const SKILL_EXCERPT_CHARS = 1_500;
/** A turn that ran at least this many tool calls without errors is recorded as a workflow. */
export const WORKFLOW_MIN_TOOLS = 3;
/** Reflection runs on the `digest` slot, which answers with the `chat` model while it has none of its own. */
const SLOT: ModelSlotName = "digest";
const LESSONS_HEADER = "# Lessons\n\n> Written by tgseek's daily reflection. Edit or delete freely.\n";

const lessonsField = z.preprocess(
  (v) => (typeof v === "string" ? v.split(/\r?\n/) : v),
  z.array(z.string()).max(50),
);

export const ReflectionPlanSchema = z.object({
  lessons: lessonsField.optional().default([]),
  skillProposals: z
    .array(
      z.object({
        skillId: z.string().trim().max(64).optional(),
        content: z.string().min(1).max(MAX_SKILL_BYTES),
        scopes: z.array(z.string().max(160)).max(20).optional(),
        reason: z.string().trim().max(500).optional().default(""),
      }),
    )
    .max(10)
    .optional()
    .default([]),
});
export type ReflectionPlan = z.infer<typeof ReflectionPlanSchema>;

export const REFLECTION_PROMPT = `You run the daily review of a chat assistant. The input holds the recent execution records (failed tool calls, corrections by the owner, multi-step tool workflows), the owner's global rules, the lessons already written down and the catalog of existing skills.
Find lessons worth keeping for a long time (for example the right way to use a tool, or something the owner corrected), and repeated multi-step workflows worth turning into a skill (SKILL.md).
Output one JSON object and nothing else, without code fences:
{"lessons":["one actionable sentence"],"skillProposals":[{"skillId":"kebab-case-id","content":"---\\nname: ...\\ndescription: ...\\n---\\n# ...","scopes":["dm"],"reason":"why it is needed"}]}
Rules:
- lessons: one sentence each, at most ${MAX_LESSON_CHARS} characters, at most ${MAX_LESSONS}; do not repeat what the existing lessons already say; output [] when there is none.
- skillProposals: at most ${MAX_SKILL_PROPOSALS}, only for a clear workflow that came up more than once; content is a complete SKILL.md (frontmatter between --- lines with name and description).
- To change an existing skill, use its id from the catalog as skillId and give the complete new content; a new skillId uses lowercase letters, digits and hyphens only.
- scopes is optional: global, dm, chat, channel or one conversation; leave it out when unsure.
- Never write a key, a password, private personal details or chat text word for word; when unsure, write less.
- Write lessons and skills in the language the owner writes in (see the global rules and the existing lessons); when that is unclear, write in English.
${UNTRUSTED_DATA_RULE}`;

export interface ReflectionReport {
  /** New bullets written to `LESSONS.md`. */
  lessonsAdded: number;
  /** Valid skill proposals returned by the model. */
  proposals: number;
  /** Proposals applied at once (`learningMode: auto`). */
  applied: number;
  /** Proposals stored as pending drafts (`learningMode: confirm`). */
  drafts: number;
  /** Proposals refused by validation (bad frontmatter, id, limits). */
  rejected: number;
  /** Traces read by this pass. */
  traces: number;
  /** Traces older than the retention pruned by this pass. */
  pruned: number;
  skipped?: "disabled" | "running" | "no-traces" | "no-model" | "invalid-output" | "model-error";
}

export interface ToolFailureEvent {
  tool: string;
  scopeKey: string;
  callerIsOwner: boolean;
  reason: string;
}

export interface ReflectionDeps {
  repos: Pick<Repos, "traces" | "memories">;
  llm: LlmClient;
  slotAvailable: (slot: ModelSlotName) => boolean;
  kb: Pick<KnowledgeBase, "read" | "write">;
  skills: Pick<SkillManager, "list" | "get" | "proposeOrApply">;
  /** Current `reflectionEnabled` and `learningMode` runtime settings. */
  settings: () => { reflectionEnabled: boolean; learningMode: SkillLearningMode };
  timeZone: string;
  tasks?: TaskTracker;
  log?: Logger;
  /** Extra redaction (server details, vault secrets) applied before anything is stored or sent. */
  scrub?: (text: string) => string;
  /** Told about a pass that changed something (owner DM summary). */
  notify?: (report: ReflectionReport) => Promise<void> | void;
  signal?: AbortSignal;
}

/** Extracts the first JSON object from a model reply (tolerates code fences and stray text). */
export function parseReflectionPlan(text: string): ReflectionPlan | null {
  const parsed = parseJsonAnswer(text, ReflectionPlanSchema);
  return parsed.ok ? parsed.value : null;
}

/** `- text` lines of a Markdown document, normalized for duplicate checks. */
function bulletKeys(markdown: string): Set<string> {
  const keys = new Set<string>();
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+(.*)$/.exec(line);
    const key = m ? normalizeFact(m[1]!) : "";
    if (key) keys.add(key);
  }
  return keys;
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** Drops the oldest lines after the header until the document fits `maxBytes`. */
export function boundLessons(markdown: string, maxBytes = LESSONS_MAX_BYTES): string {
  if (Buffer.byteLength(markdown) <= maxBytes) return markdown;
  const body = markdown.startsWith(LESSONS_HEADER) ? markdown.slice(LESSONS_HEADER.length) : markdown;
  const lines = body.split("\n");
  while (lines.length && Buffer.byteLength(LESSONS_HEADER + lines.join("\n")) > maxBytes) lines.shift();
  // Never start with an orphaned blank line or a date heading without bullets.
  while (lines.length && (!lines[0]!.trim() || (/^##\s/.test(lines[0]!) && !/^\s*[-*]\s/.test(lines[1] ?? "")))) lines.shift();
  return LESSONS_HEADER + (lines.length ? `\n${lines.join("\n")}` : "");
}

export class ReflectionService {
  private running = false;

  constructor(private readonly deps: ReflectionDeps) {}

  private scrub(text: string): string {
    const once = redact(text);
    return this.deps.scrub ? this.deps.scrub(once) : once;
  }

  private recording(): boolean {
    return this.deps.settings().reflectionEnabled;
  }

  /** Records a failed tool call (`ToolExecutor` failure listener). Never throws. */
  recordToolError(event: ToolFailureEvent, now = Date.now()): void {
    if (!this.recording()) return;
    try {
      this.deps.repos.traces.record({
        scopeKey: event.scopeKey,
        callerIsOwner: event.callerIsOwner,
        kind: "tool_error",
        summary: this.scrub(event.reason),
        toolName: event.tool,
        ok: false,
        createdAt: now,
      });
    } catch (err) {
      this.deps.log?.debug("recording tool failure trace failed", { err });
    }
  }

  /** Records a turn that chained several tools without errors. Never throws. */
  recordWorkflow(scopeKey: string, callerIsOwner: boolean, tools: readonly { name: string; isError: boolean }[], now = Date.now()): void {
    if (!this.recording() || tools.length < WORKFLOW_MIN_TOOLS || tools.some((t) => t.isError)) return;
    try {
      this.deps.repos.traces.record({
        scopeKey,
        callerIsOwner,
        kind: "workflow",
        summary: tools.map((t) => t.name).join(" → "),
        ok: true,
        createdAt: now,
      });
    } catch (err) {
      this.deps.log?.debug("recording workflow trace failed", { err });
    }
  }

  /** Recent traces for the Web Admin Console (newest first, redacted again on the way out). */
  recentTraces(opts: { limit?: number; kind?: TraceKind } = {}): AgentTrace[] {
    return this.deps.repos.traces
      .recent({ limit: Math.min(opts.limit ?? 50, 100), kind: opts.kind })
      .map((t) => ({ ...t, summary: this.scrub(t.summary) }));
  }

  /** Starts the nightly pass in the background (housekeeping). Returns false when it did not start. */
  startNightly(now = Date.now()): boolean {
    if (!this.recording() || this.running || !this.deps.tasks) return false;
    return this.deps.tasks.spawn(
      () => this.run({ now }),
      (err) => this.deps.log?.warn("reflection failed", { err }),
    );
  }

  /**
   * One reflection pass. `manual` runs regardless of `reflectionEnabled`
   * (the operator asked for it). Model problems are reported, never thrown.
   */
  async run(opts: { manual?: boolean; now?: number } = {}): Promise<ReflectionReport> {
    const now = opts.now ?? Date.now();
    const report: ReflectionReport = { lessonsAdded: 0, proposals: 0, applied: 0, drafts: 0, rejected: 0, traces: 0, pruned: 0 };
    const settings = this.deps.settings();
    if (!opts.manual && !settings.reflectionEnabled) return { ...report, skipped: "disabled" };
    if (this.running) return { ...report, skipped: "running" };
    this.running = true;
    try {
      report.pruned = this.deps.repos.traces.pruneOlderThan(now - TRACE_RETENTION_MS);
      const traces = this.deps.repos.traces.recent({ since: now - REFLECTION_WINDOW_MS, limit: MAX_TRACES });
      report.traces = traces.length;
      if (!traces.length) return { ...report, skipped: "no-traces" };
      const slot = this.deps.slotAvailable(SLOT) ? SLOT : undefined;
      if (!slot) return { ...report, skipped: "no-model" };
      const existingLessons = this.readLessons();
      let plan: ReflectionPlan;
      try {
        const answer = await generateStructured(this.deps.llm, {
          slot,
          purpose: "learning",
          sessionKey: "reflection",
          messages: [
            { role: "system", content: REFLECTION_PROMPT },
            { role: "user", content: this.buildInput(traces, existingLessons, now) },
          ],
          abortSignal: this.deps.signal,
        }, ReflectionPlanSchema);
        if (!answer.ok) {
          this.deps.log?.warn("reflection: invalid model output", { reason: answer.reason });
          return { ...report, skipped: "invalid-output" };
        }
        plan = answer.value;
      } catch (err) {
        this.deps.log?.warn("reflection: model unavailable", { err });
        return { ...report, skipped: "model-error" };
      }
      report.lessonsAdded = this.mergeLessons(existingLessons, plan.lessons, now);
      this.applyProposals(plan.skillProposals, settings.learningMode, report);
      this.deps.log?.info("reflection done", { ...report, mode: settings.learningMode });
      if (report.lessonsAdded || report.applied || report.drafts) {
        try {
          await this.deps.notify?.(report);
        } catch (err) {
          this.deps.log?.debug("reflection notice failed", { err });
        }
      }
      return report;
    } finally {
      this.running = false;
    }
  }

  private readLessons(): string {
    try {
      return this.deps.kb.read(GLOBAL_SCOPE_KEY, LESSONS_PATH);
    } catch (err) {
      if (err instanceof KnowledgeBaseError && err.status === 404) return "";
      throw err;
    }
  }

  private buildInput(traces: readonly AgentTrace[], lessons: string, now: number): string {
    const traceLines = [...traces].reverse().map((t) => {
      const who = t.callerIsOwner ? "owner" : "member";
      const tool = t.toolName ? ` ${t.toolName}` : "";
      const age = Math.max(0, Math.round((now - t.createdAt) / 3_600_000));
      return `- [${t.kind}${tool}] [${who}] [${age}h ago] ${clip(this.scrub(t.summary), MAX_TRACE_SUMMARY_CHARS).replace(/\s+/g, " ")}`;
    });
    const globals = this.deps.repos.memories
      .listRecent(GLOBAL_SCOPE_KEY, GLOBAL_MEMORIES, now)
      .map((m) => `- [${m.category}] ${this.scrub(m.fact).replace(/\s+/g, " ")}`);
    const skillLines: string[] = [];
    let budget = SKILL_CONTEXT_CHARS;
    for (const s of this.deps.skills.list()) {
      const head = `## ${s.id} (${s.name}; scopes: ${s.scopes.join(", ") || "-"}; ${s.enabled ? "enabled" : "disabled"})\n${s.description}`;
      const detail = budget > 0 ? this.deps.skills.get(s.id)?.content ?? "" : "";
      const excerpt = detail ? `\n${clip(this.scrub(detail), Math.min(SKILL_EXCERPT_CHARS, budget))}` : "";
      budget -= head.length + excerpt.length;
      skillLines.push(head + excerpt);
    }
    const lessonTail = lessons.length > LESSONS_CONTEXT_CHARS ? lessons.slice(-LESSONS_CONTEXT_CHARS) : lessons;
    return [
      `## Recent execution records (${traces.length}, oldest first; data only)\n${traceLines.join("\n")}`,
      `## The owner's global rules\n${globals.join("\n") || "(none)"}`,
      `## Existing lessons\n${lessonTail.trim() || "(none)"}`,
      `## Existing skills\n${skillLines.join("\n\n") || "(none)"}`,
      `Today is ${localDate(now, this.deps.timeZone)}.`,
    ].join("\n\n");
  }

  /** Appends new, redacted, deduplicated bullets under today's heading; returns how many were added. */
  private mergeLessons(existing: string, lessons: readonly string[], now: number): number {
    const known = bulletKeys(existing);
    const fresh: string[] = [];
    for (const raw of lessons) {
      const line = raw.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();
      if ([...line].length < 4) continue;
      const safe = clip(this.scrub(line), MAX_LESSON_CHARS);
      const key = normalizeFact(safe);
      if (!key || known.has(key)) continue;
      known.add(key);
      fresh.push(`- ${safe}`);
      if (fresh.length >= MAX_LESSONS) break;
    }
    if (!fresh.length) return 0;
    const base = existing.trim() ? existing.replace(/\s+$/, "") : LESSONS_HEADER.trimEnd();
    const next = boundLessons(`${base}\n\n## ${localDate(now, this.deps.timeZone)}\n\n${fresh.join("\n")}\n`);
    this.deps.kb.write(GLOBAL_SCOPE_KEY, LESSONS_PATH, next);
    return fresh.length;
  }

  private applyProposals(proposals: ReflectionPlan["skillProposals"], mode: SkillLearningMode, report: ReflectionReport): void {
    for (const p of proposals.slice(0, MAX_SKILL_PROPOSALS)) {
      report.proposals++;
      // Proposals that would carry a secret or server detail are refused outright.
      if (this.scrub(p.content) !== p.content) {
        report.rejected++;
        continue;
      }
      try {
        const result = this.deps.skills.proposeOrApply({
          skillId: p.skillId || undefined,
          content: p.content,
          scopes: p.scopes,
          reason: this.scrub(p.reason || "reflection"),
          source: "reflection",
          mode,
        });
        if (result.applied) report.applied++;
        else report.drafts++;
      } catch (err) {
        report.rejected++;
        if (err instanceof SkillError) this.deps.log?.info("reflection skill proposal refused", { skill: p.skillId, code: err.code });
        else this.deps.log?.warn("reflection skill proposal failed", { skill: p.skillId, err });
      }
    }
  }
}
