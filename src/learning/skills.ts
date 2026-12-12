/**
 * Skill lifecycle. A skill stays a plain `SKILL.md`; this module adds
 * what happens to it over time:
 *
 * - Creation: when an owner's finished work used five or more tool
 *   calls in one turn, without a tool error and without being corrected, and
 *   a similar task is already among that owner's episodes, the agent drafts a
 *   skill from the two (`considerEpisode`). Not after the first time. A script
 *   that work wrote in the sandbox and then ran successfully is read from the
 *   owner's workspace, screened like learned text and attached to the draft
 *   (SK-3).
 * - Refinement: a corrected or failed owner turn that read a skill may propose
 *   a revision of it (`proposeRevision`, called by the learning pass).
 * - Retirement: a skill nobody used for 90 days, or whose uses keep failing,
 *   is disabled with a notice to the owner (`retireStale`). Nothing is deleted.
 * - Every change the agent proposes, here or through the skill tools and the
 *   reflection, is written to the learning ledger with its evidence and can be
 *   approved, rejected or undone there.
 *
 * `learningMode` decides how a change lands: `auto` applies it, `confirm`
 * stores a draft for the owner, `off` stops the agent from proposing any.
 * A skill is prompt text and its scripts are files: none of this grants a
 * tool, a capability or a scope.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import type { Episode, NewEpisode } from "../db/repo/episodes";
import type { LearningEvent, LearningEvidence, LearningEventSource } from "../db/repo/learning-events";
import type { SessionTurn } from "../db/repo/session-events";
import type { SkillDraft } from "../db/repo/skill-evolution";
import type { Skill } from "../db/repo/skills";
import { escapeHtml } from "../format/html";
import { t } from "../i18n";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { generateStructured } from "../llm/structured";
import type { LlmClient, ModelSlotName } from "../llm/types";
import { containsRegisteredSecret, redact, type Logger } from "../logger";
import { renderStretch } from "../memory/episodes";
import { parseScopeKey } from "../scope";
import type { LearningMode } from "../settings";
import {
  isSkillFilePath, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, MAX_SKILL_FILES_TOTAL_BYTES, type SkillFiles,
} from "../skills/files";
import { MAX_SKILL_BYTES, SkillError, type SkillManager, type SkillProposal, type SkillProposalResult } from "../skills/manager";
import type { TaskTracker } from "../util/tasks";
import { LedgerError, type LearningLedger } from "./ledger";
import { looksLikeInstruction, screenLearnedFile, type LearningBudget } from "./safety";
import { jaccard, termsOf } from "./text";

/** Minimum tool calls a turn needs before its work may become a skill. */
export const SKILL_MIN_TOOL_CALLS = 5;
/** Skills the agent drafts by itself per day at most. */
export const AUTO_SKILLS_PER_DAY = 2;
/** A revision of one skill is proposed at most once in this long. */
export const REVISION_COOLDOWN_MS = 86_400_000;
/** Retirement: no use for this long, or this share of at least `FAILING_MIN_USES` recent uses failed. */
export const UNUSED_SKILL_MS = 90 * 86_400_000;
export const FAILING_MIN_USES = 5;
export const FAILING_SHARE = 0.6;
/** How alike two episodes must be to count as the same kind of task. */
export const SIMILAR_TASK_TEXT = 0.35;
export const SIMILAR_TASK_TOOLS = 0.5;
export const SAME_TASK_TEXT = 0.6;
const SLOT: ModelSlotName = "digest";
const DAY_MS = 86_400_000;
const DRAFT_INPUT_CHARS = 8_000;
const CATALOG_CHARS = 3_000;
/** Characters of the attached scripts shown to the drafting model (each, and together). */
const SCRIPT_PROMPT_CHARS = 3_000;
const SCRIPTS_PROMPT_CHARS = 8_000;
/** The sandbox tools whose arguments name a file the work wrote. */
const SCRIPT_WRITE_TOOLS = new Set(["sandbox_write_file", "sandbox_edit_file"]);
const DRAFT_PREFIX = "draft:";

const SkillDraftSchema = z.object({
  worthSkill: z.boolean().catch(false),
  coveredBy: z.string().trim().max(64).nullish().catch(null),
  content: z.string().max(MAX_SKILL_BYTES).nullish().catch(null),
  reason: z.string().trim().max(500).default(""),
});

export const SKILL_DRAFT_PROMPT = `You look at work a chat assistant did for its owner more than once and decide whether the method is worth keeping as a skill (a SKILL.md the assistant reads before it does that kind of task again).
The input holds the records of the similar pieces of work, the transcript of the latest one, and the catalog of the skills that already exist.
Answer with one JSON object and nothing else:
{"worthSkill":true,"coveredBy":null,"content":"---\\nname: short-kebab-case-name\\ndescription: one line saying when to use it\\n---\\n# Title\\n\\n1. First step ...","reason":"one sentence: what repeated"}
Rules:
- "worthSkill" is true only when the pieces of work follow the same multi-step method and that method would save steps or mistakes next time. Two unrelated tasks, or a task one tool call solves, are not a skill.
- When an existing skill already covers the method, set "coveredBy" to its id and "worthSkill" to false.
- "content" is a complete SKILL.md: frontmatter between --- lines with name and description, then the steps in order, the tools to call with the arguments that worked, and what to check at the end. Describe the method, not this one occasion: no names of people, no private data, no secrets, no chat text word for word.
- A skill is instruction text for how to do a task. It never states who may do something and never changes a permission.
- When the input lists scripts, they are attached to the skill as read-only files. In the steps, run each one from $TGSEEK_SKILLS_DIR/<name>/<path> with sandbox_exec (<name> is the name in the frontmatter) instead of writing its code again; do not copy the scripts into "content".
- Write the skill in the language the owner wrote in.
${UNTRUSTED_DATA_RULE}`;

export interface SkillLifecycleDeps {
  repos: Pick<Repos, "skills" | "episodes" | "outcomes" | "learningEvents">;
  skills: Pick<SkillManager, "get" | "list" | "update" | "rollback" | "proposeOrApply" | "approveDraft" | "rejectDraft">;
  ledger: LearningLedger;
  llm: LlmClient;
  slotAvailable: (slot: ModelSlotName) => boolean;
  budget: Pick<LearningBudget, "allow">;
  /** The `learningMode` runtime setting. */
  mode: () => LearningMode;
  tasks?: TaskTracker;
  scrub?: (text: string) => string;
  /** Reads a script the owner's work wrote, from the owner's sandbox workspace (`SandboxRunner.readOwnerScript`). */
  scripts?: { readOwnerScript(relPath: string, maxBytes: number): { path: string; content: string } | null };
  log?: Pick<Logger, "debug" | "info" | "warn">;
  signal?: AbortSignal;
  now?: () => number;
}

function eventSource(input: Pick<SkillProposal, "source" | "autonomous">): LearningEventSource {
  if (input.autonomous) return "autonomous";
  return input.source === "reflection" ? "reflection" : input.source === "learning" ? "skill-lifecycle" : "tool";
}

function toolNames(episode: Pick<Episode, "tools">): Set<string> {
  return new Set(episode.tools.map((tool) => tool.name));
}

/** Earlier episodes that are the same kind of task as `episode`, most alike first. */
export function similarEpisodes(episode: Pick<Episode, "title" | "request" | "tools">, others: readonly Episode[], limit = 3): Episode[] {
  const terms = termsOf(`${episode.title} ${episode.request}`);
  const tools = toolNames(episode);
  return others
    .map((other) => ({
      other,
      text: jaccard(terms, termsOf(`${other.title} ${other.request}`)),
      tools: jaccard(tools, toolNames(other)),
    }))
    .filter((s) => s.text >= SAME_TASK_TEXT || (s.text >= SIMILAR_TASK_TEXT && s.tools >= SIMILAR_TASK_TOOLS))
    .sort((a, b) => b.text + b.tools - (a.text + a.tools))
    .slice(0, limit)
    .map((s) => s.other);
}

/** One argument of a stored tool call; the stored JSON may have been cut, so a plain field is also found by pattern. */
function argOf(args: string, key: string): string | null {
  try {
    const value: unknown = JSON.parse(args);
    if (value && typeof value === "object" && typeof (value as Record<string, unknown>)[key] === "string") return (value as Record<string, string>)[key]!;
  } catch {
    // cut at the stored length
  }
  const match = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(args);
  if (!match) return null;
  try {
    return JSON.parse(match[1]!) as string;
  } catch {
    return null;
  }
}

function exitedCleanly(result: string): boolean {
  try {
    const value = JSON.parse(result) as { exitCode?: unknown; timedOut?: unknown };
    return value.exitCode === 0 && value.timedOut !== true;
  } catch {
    return /"exitCode"\s*:\s*0\b/.test(result) && !/"timedOut"\s*:\s*true/.test(result);
  }
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether a shell command names the workspace file `path` (by its path or its file name). */
function commandRuns(command: string, path: string): boolean {
  const name = path.split("/").at(-1)!;
  return [path, name].some((candidate) =>
    new RegExp(`(?:^|[\\s'"=(/;&|])${escapeRe(candidate)}(?=$|[\\s'";)&|])`).test(command));
}

/**
 * The workspace files the turns wrote with `sandbox_write_file` / `sandbox_edit_file` and afterwards ran with a
 * `sandbox_exec` that exited with status 0 (SK-3), in the order they were written. Paths of the external mount are
 * not workspace files and are left out.
 */
export function scriptsWrittenAndRun(turns: readonly SessionTurn[]): string[] {
  const written = new Map<string, number>();
  const ran = new Set<string>();
  let order = 0;
  for (const turn of turns) {
    let pending: { name: string | null; args: string } | null = null;
    for (const event of turn.events) {
      if (event.kind === "tool_call") {
        pending = { name: event.toolName, args: event.content };
        continue;
      }
      if (event.kind !== "tool_result") continue;
      const name = event.toolName ?? pending?.name ?? null;
      const args = pending?.args ?? "";
      pending = null;
      if (event.meta.isError === true || !name) continue;
      order++;
      if (SCRIPT_WRITE_TOOLS.has(name)) {
        const raw = argOf(args, "path")?.trim().replace(/^(?:\.\/)+/, "");
        if (raw && !raw.startsWith("@workspace") && !raw.startsWith("/")) written.set(raw, order);
      } else if (name === "sandbox_exec" && exitedCleanly(event.content)) {
        const command = argOf(args, "command") ?? "";
        for (const [path, at] of written) if (at < order && commandRuns(command, path)) ran.add(path);
      }
    }
  }
  return [...written.keys()].filter((path) => ran.has(path));
}

/** The path a workspace script gets in the skill: its own when that is a valid skill path, else its file name. */
function skillPathOf(workspacePath: string): string | null {
  if (isSkillFilePath(workspacePath)) return workspacePath;
  const name = workspacePath.split("/").at(-1) ?? "";
  return isSkillFilePath(name) ? name : null;
}

export class SkillLifecycle {
  /** Drafts being resolved through the ledger right now: their resolution is not settled a second time. */
  private readonly resolving = new Map<string, { previousRevisionId: number | null; revisionId: number | null } | null>();
  /** Set while the ledger's own undo rolls a skill back, so `onRollback` leaves that entry to it. */
  private undoing = false;

  constructor(private readonly deps: SkillLifecycleDeps) {
    deps.ledger.registerKind("skill", {
      apply: (event) => this.applyPending(event),
      undo: (event) => this.undo(event),
      reject: (event) => this.rejectPending(event),
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private scrub(text: string): string {
    const once = redact(text);
    return this.deps.scrub ? this.deps.scrub(once) : once;
  }

  /** How agent-written changes land right now; null while skill learning is off. */
  private mode(): "auto" | "confirm" | null {
    const mode = this.deps.mode();
    return mode === "off" ? null : mode;
  }

  /** Whether model-written skill text may be stored at all. */
  private safe(content: string): boolean {
    return !containsRegisteredSecret(content) && this.scrub(content) === content && !looksLikeInstruction(content);
  }

  /** The proposed script files that pass the screening of learned text; the others are left out. */
  private screenFiles(files: SkillFiles, context: { untrusted?: readonly string[]; trusted?: readonly string[] } = {}): SkillFiles {
    const kept: SkillFiles = {};
    for (const [path, content] of Object.entries(files)) {
      if (!isSkillFilePath(path)) continue;
      const screened = screenLearnedFile(content, { maxBytes: MAX_SKILL_FILE_BYTES, scrub: this.deps.scrub, ...context });
      if (screened.ok) kept[path] = content;
      else this.deps.log?.info("skill script was refused", { path, reason: screened.reason });
    }
    return kept;
  }

  /**
   * The scripts the owner's work wrote and ran successfully, read from the owner's workspace and screened (SK-3):
   * a file that carries a secret, that redaction would change, that reads as an instruction to the agent or that
   * was copied from what another tool returned is not attached.
   */
  collectScripts(turns: readonly SessionTurn[]): SkillFiles {
    const reader = this.deps.scripts;
    if (!reader) return {};
    const untrusted: string[] = [];
    const trusted: string[] = [];
    for (const turn of turns) {
      for (const event of turn.events) {
        if (event.kind === "user") trusted.push(event.content);
        // What the sandbox printed is the work's own; what other tools returned (pages, files, answers) is not.
        if (event.kind === "tool_result" && !(event.toolName ?? "").startsWith("sandbox_")) untrusted.push(event.content);
      }
    }
    const candidates: SkillFiles = {};
    let total = 0;
    for (const workspacePath of scriptsWrittenAndRun(turns)) {
      if (Object.keys(candidates).length >= MAX_SKILL_FILES) break;
      const target = skillPathOf(workspacePath);
      if (!target || Object.hasOwn(candidates, target)) continue;
      let file: { content: string } | null = null;
      try {
        file = reader.readOwnerScript(workspacePath, MAX_SKILL_FILE_BYTES);
      } catch (err) {
        this.deps.log?.debug("skill script could not be read", { path: workspacePath, err });
      }
      if (!file) continue;
      const bytes = Buffer.byteLength(file.content, "utf8");
      if (total + bytes > MAX_SKILL_FILES_TOTAL_BYTES) continue;
      candidates[target] = file.content;
      total += bytes;
    }
    return this.screenFiles(candidates, { untrusted, trusted });
  }

  // ---- ledger ----------------------------------------------------------------

  /** `SkillManager.onProposal`: every change the agent proposed gets its ledger entry. */
  onProposal(input: SkillProposal, result: SkillProposalResult): void {
    const reason = (input.reason ?? "").trim();
    const evidence: LearningEvidence = { ...(input.evidence ?? {}), ...(reason ? { reason } : {}) };
    const base = {
      kind: "skill" as const, scopeKey: "global", origin: "owner" as const, originUserId: input.ownerId ?? null,
      source: eventSource(input), evidence,
    };
    if (!result.applied) {
      const { draft } = result;
      // The skill tools send the draft with their own buttons; everything else is announced by the ledger.
      this.deps.ledger.record({
        ...base, action: draft.action === "create" ? "create" : "update", status: "pending", targetId: `${DRAFT_PREFIX}${draft.id}`,
        summary: `${draft.skillId}${reason ? `: ${reason}` : ""}`, after: { draftId: draft.id, skillId: draft.skillId },
      }, { silent: input.silent === true });
      return;
    }
    // Saving the text a skill already has is not a change.
    if (result.action === "update" && result.previousRevisionId !== null && result.previousRevisionId === result.revisionId) return;
    const event = this.deps.ledger.record({
      ...base, action: result.action, status: "applied", targetId: result.skill.id,
      summary: `${result.skill.id}${reason ? `: ${reason}` : ` (${result.skill.name})`}`,
      before: result.action === "update" ? { skillId: result.skill.id, revisionId: result.previousRevisionId } : null,
      after: { skillId: result.skill.id, revisionId: result.revisionId },
    });
    if (input.silent) return;
    const created = result.action === "create";
    const key = reason
      ? created ? "learning.skill.createdBecause" : "learning.skill.revisedBecause"
      : created ? "learning.skill.created" : "learning.skill.revised";
    const params = { id: escapeHtml(result.skill.id), name: escapeHtml(result.skill.name), reason: escapeHtml(reason) };
    void this.deps.ledger.notice((locale) => t(locale, key, params), event.id);
  }

  /** `SkillManager.onDraftResolved`: a draft approved or rejected on the Skills page or with the skill buttons. */
  onDraftResolved(draft: SkillDraft, status: "approved" | "rejected", applied?: { previousRevisionId: number | null; revisionId: number | null }): void {
    if (this.resolving.has(draft.id)) {
      this.resolving.set(draft.id, applied ?? null);
      return;
    }
    const event = this.deps.repos.learningEvents.latestFor("skill", `${DRAFT_PREFIX}${draft.id}`, "pending");
    if (!event) return;
    this.deps.repos.learningEvents.resolve(event.id, "pending", status === "approved" ? "applied" : "rejected", "admin", {
      ...(status === "approved"
        ? { targetId: draft.skillId, after: { skillId: draft.skillId, revisionId: applied?.revisionId ?? null, previousRevisionId: applied?.previousRevisionId ?? null } }
        : {}),
      at: this.now(),
    });
  }

  private draftIdOf(event: LearningEvent): string | null {
    const id = event.after?.draftId;
    return typeof id === "string" && id ? id : null;
  }

  private applyPending(event: LearningEvent): { targetId: string; after: Record<string, unknown> } {
    const skillId = typeof event.after?.skillId === "string" ? event.after.skillId : "";
    if (event.action === "disable") {
      if (!skillId || !this.deps.skills.get(skillId)) throw new LedgerError("the skill no longer exists", "FAILED");
      this.deps.skills.update(skillId, { enabled: false });
      return { targetId: skillId, after: { skillId, enabled: false } };
    }
    const draftId = this.draftIdOf(event);
    if (!draftId) throw new LedgerError("this entry names no draft", "FAILED");
    this.resolving.set(draftId, null);
    try {
      const { skill, revisionId } = this.deps.skills.approveDraft(draftId);
      const previousRevisionId = this.resolving.get(draftId)?.previousRevisionId ?? null;
      return { targetId: skill.id, after: { skillId: skill.id, revisionId, previousRevisionId } };
    } catch (err) {
      if (err instanceof SkillError) throw new LedgerError(err.msg ?? err.message, "FAILED", err.status, { cause: err });
      throw err;
    } finally {
      this.resolving.delete(draftId);
    }
  }

  private rejectPending(event: LearningEvent): void {
    const draftId = this.draftIdOf(event);
    if (!draftId) return;
    this.resolving.set(draftId, null);
    try {
      this.deps.skills.rejectDraft(draftId);
    } catch (err) {
      // A draft that is gone or was resolved elsewhere needs no rejection.
      if (!(err instanceof SkillError)) throw err;
    } finally {
      this.resolving.delete(draftId);
    }
  }

  /**
   * `SkillManager.onRollback`: a revision taken back on the Skills page or with the revert button is the same as
   * undoing its ledger entry, so the entry says so. The ledger's own undo settles its entry itself.
   */
  onRollback(skillId: string, revisionId: number): void {
    if (this.undoing) return;
    const event = this.deps.repos.learningEvents.latestFor("skill", skillId, "applied");
    if (!event || event.action !== "update") return;
    if (Number(event.before?.revisionId ?? event.after?.previousRevisionId) !== revisionId) return;
    this.deps.repos.learningEvents.resolve(event.id, "applied", "undone", "admin", { at: this.now() });
  }

  /** Takes a skill change back: a new skill is disabled, a changed one returns to its earlier text, a disabled one is enabled. */
  private undo(event: LearningEvent): void {
    const skillId = typeof event.after?.skillId === "string" ? event.after.skillId : event.targetId ?? "";
    if (!skillId || !this.deps.skills.get(skillId)) throw new LedgerError("the skill no longer exists", "FAILED");
    try {
      if (event.action === "create") {
        this.deps.skills.update(skillId, { enabled: false });
      } else if (event.action === "update") {
        const revisionId = Number(event.before?.revisionId ?? event.after?.previousRevisionId);
        if (!Number.isSafeInteger(revisionId) || revisionId <= 0) throw new LedgerError("the earlier version is not known", "FAILED");
        this.undoing = true;
        try {
          this.deps.skills.rollback(skillId, revisionId);
        } finally {
          this.undoing = false;
        }
      } else if (event.action === "disable") {
        this.deps.skills.update(skillId, { enabled: true });
      } else {
        throw new LedgerError(`a skill ${event.action} cannot be undone`, "UNSUPPORTED", 501);
      }
    } catch (err) {
      if (err instanceof SkillError) throw new LedgerError(err.msg ?? err.message, "FAILED", err.status, { cause: err });
      throw err;
    }
  }

  /**
   * A skill change the agent wrote without being asked (the learning pass, the
   * reflection, repeated work). Null while skill learning is off or the text
   * was refused; the owner is told through the ledger (`onProposal`).
   */
  propose(
    input: Omit<SkillProposal, "mode" | "source" | "silent">, source: "learning" | "reflection" = "learning", opts: { confirmOnly?: boolean } = {},
  ): SkillProposalResult | null {
    const configured = this.mode();
    if (!configured) return null;
    // Autonomous work waits for a person whatever the mode says (`off` still stops it).
    const mode = opts.confirmOnly ? "confirm" : configured;
    if (input.content !== undefined && !this.safe(input.content)) {
      this.deps.log?.info("skill text was refused (secret, server detail or instruction)", { skill: input.skillId });
      return null;
    }
    // Model-proposed scripts pass the screening of learned text; one that fails it is not attached.
    const files = input.files !== undefined ? this.screenFiles(input.files) : undefined;
    return this.deps.skills.proposeOrApply({ ...input, ...(files !== undefined ? { files } : {}), reason: this.scrub(input.reason ?? ""), source, mode });
  }

  // ---- refinement --------------------------------------------------------------

  /** A corrected or failed owner turn that read the skill proposes its revision. At most one per skill and day. */
  proposeRevision(
    input: { skillId: string; content: string; reason?: string; evidence?: LearningEvidence; ownerId?: string | null; autonomous?: boolean },
  ): SkillProposalResult | null {
    const skill = this.deps.skills.get(input.skillId);
    if (!skill || skill.content === input.content) return null;
    // A draft that waits for the owner is filed under its draft id, so the skill is looked up in the entry itself.
    const recent = this.deps.repos.learningEvents
      .list({ kind: "skill", since: this.now() - REVISION_COOLDOWN_MS + 1, limit: 200 })
      .some((event) => event.source !== "tool" && (event.targetId === input.skillId || event.after?.skillId === input.skillId));
    if (recent) return null;
    const { reason: _reason, ...evidence } = input.evidence ?? {};
    return this.propose(
      { skillId: input.skillId, content: input.content, reason: input.reason, evidence, ownerId: input.ownerId, expect: "update", ...(input.autonomous ? { autonomous: true } : {}) },
      "learning", { confirmOnly: input.autonomous === true },
    );
  }

  // ---- creation ----------------------------------------------------------

  /** Queues the check for a freshly written episode. Never throws. */
  onEpisode(episode: NewEpisode & { id: number }, turns: readonly SessionTurn[]): void {
    if (!this.mode()) return;
    const run = () => this.considerEpisode(episode, turns).then(() => undefined);
    const failed = (err: unknown) => this.deps.log?.debug("skill drafting failed", { episode: episode.id, err });
    if (this.deps.tasks) this.deps.tasks.spawn(run, failed);
    else void run().catch(failed);
  }

  /**
   * Drafts a skill from an owner's episode after a successful multi-step task recurs.
   * Returns why nothing was drafted, or the proposal.
   */
  async considerEpisode(
    episode: NewEpisode & { id: number }, turns: readonly SessionTurn[],
  ): Promise<{ skipped: string } | { proposal: SkillProposalResult }> {
    if (!this.mode()) return { skipped: "off" };
    const authority = episode.authority as { owner?: boolean };
    if (authority.owner !== true || !episode.callerId) return { skipped: "not-owner" };
    const instanceId = parseScopeKey(episode.scopeKey)?.instanceId;
    if (!instanceId) return { skipped: "no-instance" };
    const { outcomes, episodes, learningEvents } = this.deps.repos;
    const qualifying = outcomes
      .byTurns(turns.map((turn) => turn.turnId))
      .filter((o) => o.origin === "owner" && o.status === "ok" && o.toolCalls >= SKILL_MIN_TOOL_CALLS && o.toolErrors === 0 && o.feedback >= 0 && !o.retried);
    if (qualifying.length === 0) return { skipped: "no-qualifying-turn" };
    const earlier = episodes
      .recentOfCaller(instanceId, episode.callerId)
      .filter((other) => other.id !== episode.id && (other.authority as { owner?: boolean }).owner === true && other.outcome !== "failed");
    const similar = similarEpisodes(episode, earlier);
    if (similar.length === 0) return { skipped: "first-time" };
    const now = this.now();
    const recent = learningEvents.list({ kind: "skill", since: now - 30 * DAY_MS, limit: 200 });
    const cluster = new Set([episode.id, ...similar.map((e) => e.id)]);
    if (recent.some((event) => (event.evidence.episodes ?? []).some((id) => cluster.has(id)))) return { skipped: "already-proposed" };
    const today = recent.filter((event) => event.source === "skill-lifecycle" && event.action === "create" && now - event.createdAt < DAY_MS).length;
    if (today >= AUTO_SKILLS_PER_DAY) return { skipped: "daily-cap" };
    if (!this.deps.slotAvailable(SLOT)) return { skipped: "no-model" };
    if (!this.deps.budget.allow()) return { skipped: "budget" };

    const record = (e: Pick<Episode, "title" | "request" | "actions" | "result">, label: string) =>
      `### ${label}\nTitle: ${e.title}\nRequest: ${e.request}\nWhat was done: ${e.actions}\nResult: ${e.result}`;
    let catalog = "";
    for (const skill of this.deps.skills.list()) {
      const line = `- ${skill.id}: ${skill.name} — ${skill.description.replace(/\s+/g, " ").slice(0, 160)}\n`;
      if (catalog.length + line.length > CATALOG_CHARS) break;
      catalog += line;
    }
    // Scripts the latest work wrote and ran: attached to the draft as files once they passed the screening (SK-3).
    const scripts = this.collectScripts(turns);
    let shown = 0;
    const scriptLines = Object.entries(scripts).map(([path, content]) => {
      const room = Math.max(0, Math.min(SCRIPT_PROMPT_CHARS, SCRIPTS_PROMPT_CHARS - shown));
      shown += Math.min(room, content.length);
      return `### ${path}\n${content.length > room ? `${content.slice(0, room)}\n[… cut]` : content}`;
    });
    const input = [
      `## Similar pieces of work (${similar.length + 1})`,
      record(episode, "The latest one"),
      ...similar.map((e, i) => record(e, `Earlier ${i + 1}`)),
      `## Transcript of the latest one\n${renderStretch(turns, DRAFT_INPUT_CHARS)}`,
      ...(scriptLines.length ? [`## Scripts the latest one wrote and ran (attached to the skill)\n${scriptLines.join("\n\n")}`] : []),
      `## Existing skills\n${catalog || "(none)"}`,
    ].join("\n\n");
    let plan: z.infer<typeof SkillDraftSchema>;
    try {
      const answer = await generateStructured(this.deps.llm, {
        slot: SLOT,
        purpose: "learning",
        scopeKey: episode.scopeKey,
        sessionKey: "skill-draft",
        messages: [
          { role: "system", content: SKILL_DRAFT_PROMPT },
          { role: "user", content: this.scrub(input) },
        ],
        abortSignal: this.deps.signal,
      }, SkillDraftSchema);
      if (!answer.ok) return { skipped: "invalid-output" };
      plan = answer.value;
    } catch (err) {
      this.deps.log?.debug("skill draft: model unavailable", { err });
      return { skipped: "model-error" };
    }
    if (!plan.worthSkill || !plan.content?.trim()) return { skipped: plan.coveredBy ? "covered" : "not-worth" };
    try {
      const proposal = this.propose({
        content: plan.content, reason: plan.reason || `repeated task: ${episode.title}`, expect: "create", ownerId: episode.callerId,
        ...(Object.keys(scripts).length ? { files: scripts } : {}),
        evidence: { episodes: [...cluster], turns: qualifying.map((o) => o.turnId) },
      });
      if (!proposal) return { skipped: "refused" };
      this.deps.log?.info("skill drafted from repeated work", { episode: episode.id, similar: similar.map((e) => e.id), applied: proposal.applied });
      return { proposal };
    } catch (err) {
      if (err instanceof SkillError) return { skipped: `refused:${err.code ?? "invalid"}` };
      throw err;
    }
  }

  // ---- retirement ---------------------------------------------------------------

  /** Why a skill should be retired, or null. */
  staleReason(skill: Skill, now = this.now()): "unused" | "failing" | null {
    if (!skill.enabled) return null;
    if (skill.recentUses >= FAILING_MIN_USES && skill.recentFails / skill.recentUses >= FAILING_SHARE) return "failing";
    const since = Math.max(skill.lastUsedAt ?? 0, skill.trackedSince ?? skill.updatedAt, skill.updatedAt);
    return now - since >= UNUSED_SKILL_MS ? "unused" : null;
  }

  /** The nightly check: disables (or proposes to disable) skills that are unused or keep failing. Returns how many it touched. */
  retireStale(now = this.now()): number {
    const mode = this.mode();
    if (!mode) return 0;
    let touched = 0;
    for (const skill of this.deps.repos.skills.listEnabled()) {
      const reason = this.staleReason(skill, now);
      if (!reason) continue;
      const pending = this.deps.repos.learningEvents.latestFor("skill", skill.id, "pending");
      if (pending?.action === "disable") continue;
      const base = {
        kind: "skill" as const, action: "disable" as const, scopeKey: "global", targetId: skill.id, origin: "owner" as const,
        source: "skill-lifecycle" as const, summary: `${skill.id}: ${reason === "unused" ? "not used for 90 days" : "its recent uses keep failing"}`,
        evidence: { reason: reason === "unused" ? "not used for 90 days" : `${skill.recentFails} of the last ${skill.recentUses} uses failed or were corrected` },
        before: { skillId: skill.id, enabled: true }, after: { skillId: skill.id, enabled: false }, createdAt: now,
      };
      if (mode === "confirm") {
        this.deps.ledger.record({ ...base, status: "pending" });
      } else {
        this.deps.skills.update(skill.id, { enabled: false });
        const event = this.deps.ledger.record({ ...base, status: "applied" });
        const params = { id: escapeHtml(skill.id), name: escapeHtml(skill.name), uses: skill.recentUses, fails: skill.recentFails };
        const key = reason === "unused" ? "learning.skill.disabledUnused" : "learning.skill.disabledFailing";
        void this.deps.ledger.notice((locale) => t(locale, key, params), event.id);
      }
      touched++;
    }
    return touched;
  }
}
