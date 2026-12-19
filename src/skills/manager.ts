/**
 * Native `SKILL.md` skills with progressive disclosure.
 *
 * A skill is one Markdown file with a small YAML frontmatter (`name`,
 * `description`, optional `triggers` and `scopes`) and free instructions as
 * its body. The `skills` table is the source of truth; every saved skill is
 * mirrored to `<DATA_DIR>/skills/<id>/SKILL.md`.
 *
 * The conversation prompt only carries a compact catalog of the skills active
 * in a scope (one line each, strict character budget). When a skill is
 * relevant the model calls the built-in read-only tool `skill_read` and gets
 * the bounded file content. Skill text is operator-authored instructions, but
 * it never changes permissions: tools are still pruned and re-checked in code.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type {
  SkillDraft, SkillDraftsRepo, SkillDraftStatus, SkillRevision, SkillRevisionSource, SkillRevisionsRepo,
} from "../db/repo/skill-evolution";
import type { Skill, SkillsRepo } from "../db/repo/skills";
import { msg, td } from "../i18n";
import type { Logger } from "../logger";
import { isValidScopeKey, parseScopeKey } from "../scope";
import { defineTool, ToolError, type ToolContext, type ToolSpec } from "../tools/types";
import { swapDirectory, type DirectorySwap } from "../util/swap";
import { SkillError } from "./errors";
import {
  fileInfos, sameFiles, SKILL_SCRIPTS_DIR, validateSkillFiles, type SkillFileInfo, type SkillFiles,
} from "./files";

export { SkillError } from "./errors";

export const SKILL_FILE = "SKILL.md";
export const MAX_SKILL_BYTES = 64 * 1024;
export const MAX_SKILLS = 200;
/** Characters of the catalog injected into one prompt. */
export const SKILL_CATALOG_BUDGET = 1_500;
/** Characters `skill_read` returns at most. */
export const SKILL_READ_LIMIT = 12_000;
export const SKILL_TRUNCATION_MARKER = "\n\n[… skill truncated: the rest of SKILL.md was not loaded]";
const DESCRIPTION_LINE = 160;
/** Longest skill a plugin may ship, and how many of them. */
export const MAX_PLUGIN_SKILL_BYTES = 16 * 1024;
export const MAX_PLUGIN_SKILLS = 10;
const PLUGIN_SKILL_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** A skill that lives only while its plugin runs (SDK 2.2); it is never written to the database or to disk. */
export interface PluginSkillInput {
  id: string;
  name: string;
  description: string;
  content: string;
  triggers?: readonly string[];
}

export interface PluginSkillView {
  id: string;
  pluginId: string;
  name: string;
  description: string;
  triggers: string[];
  bytes: number;
}

interface PluginSkill {
  pluginId: string;
  skill: Skill;
  triggers: string[];
  appliesIn: (scopeKey: string) => boolean;
}

export const skillIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
/** `global`, a scope type or a full scope key. */
export const skillScopeSchema = z.string().max(256).refine((value) =>
  value === "global" || value === "chat" || value === "channel" || value === "dm" || (isValidScopeKey(value) && value !== "global"));

export interface SkillFrontmatter {
  name: string;
  description: string;
  triggers: string[];
  scopes: string[];
}

export interface ParsedSkill {
  meta: SkillFrontmatter;
  /** Markdown after the frontmatter. */
  body: string;
}

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

function inlineList(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(",").map((item) => unquote(item)).filter(Boolean);
}

/**
 * Parses the frontmatter subset `SKILL.md` uses: `key: value` scalars (plain,
 * single- or double-quoted), `key: [a, b]` inline lists and `key:` followed by
 * `- item` lines. Unknown keys are ignored. Throws `SkillError` when the file
 * has no frontmatter, no `name` or no `description`.
 */
export function parseSkillMarkdown(text: string): ParsedSkill {
  const source = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(source);
  if (!match) throw new SkillError(msg("skills.error.frontmatter"), 400, "SKILL_FRONTMATTER");
  const fields = new Map<string, string | string[]>();
  let listKey: string | null = null;
  for (const rawLine of (match[1] ?? "").split("\n")) {
    const line = rawLine.trimEnd();
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const item = /^\s+-\s*(.*)$/.exec(line) ?? (listKey ? /^-\s*(.*)$/.exec(line) : null);
    if (item && listKey) {
      const list = fields.get(listKey);
      if (Array.isArray(list)) list.push(unquote(item[1] ?? ""));
      continue;
    }
    const pair = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1]!.toLowerCase();
    const value = pair[2] ?? "";
    listKey = null;
    if (value.trim() === "") {
      fields.set(key, []);
      listKey = key;
    } else if (value.trim().startsWith("[") && value.trim().endsWith("]")) {
      fields.set(key, inlineList(value));
    } else {
      fields.set(key, unquote(value));
    }
  }
  const scalar = (key: string) => {
    const value = fields.get(key);
    return typeof value === "string" ? value.trim() : Array.isArray(value) ? value.join(" ").trim() : "";
  };
  const list = (key: string) => {
    const value = fields.get(key);
    if (Array.isArray(value)) return value.map((v) => v.trim()).filter(Boolean);
    return typeof value === "string" && value.trim() ? value.split(",").map((v) => v.trim()).filter(Boolean) : [];
  };
  const name = scalar("name");
  const description = scalar("description");
  if (!name) throw new SkillError(msg("skills.error.nameRequired"), 400, "SKILL_NAME_REQUIRED");
  if (!description) throw new SkillError(msg("skills.error.descriptionRequired"), 400, "SKILL_DESCRIPTION_REQUIRED");
  if (name.length > 128 || description.length > 1_024) throw new SkillError(msg("skills.error.fieldTooLong"), 400, "SKILL_FIELD_TOO_LONG");
  return {
    meta: { name, description, triggers: list("triggers").slice(0, 32), scopes: list("scopes").slice(0, 32) },
    body: source.slice(match[0].length),
  };
}

/** A lowercase id derived from a skill's name (`Release Notes` → `release-notes`). */
export function skillIdFromName(name: string): string {
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return /^[a-z0-9]/.test(slug) ? slug : `skill-${Bun.hash(name).toString(16).slice(0, 8)}`;
}

/** Whether a skill whose scopes are `scopes` applies in the conversation `scopeKey`. */
export function skillAppliesTo(scopes: readonly string[], scopeKey: string): boolean {
  const scope = parseScopeKey(scopeKey);
  return scopes.some((entry) => entry === "global" || entry === scopeKey || (scope !== null && entry === scope.type));
}

export interface SkillView {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  scopes: string[];
  enabled: boolean;
  sourceUrl: string | null;
  bytes: number;
  /** The skill's script files: path and size only (SK-1). */
  scripts: SkillFileInfo[];
  updatedAt: number;
  /** How often the skill was read for a turn, and when last (the console's skill list). */
  useCount: number;
  lastUsedAt: number | null;
}

export interface SkillDetail extends SkillView {
  content: string;
  /** Script files: relative path → text. */
  files: SkillFiles;
}

/** One enabled skill's scripts, as the sandbox mirrors them for a conversation (SK-2). */
export interface SkillScriptSet {
  id: string;
  files: SkillFiles;
}

export interface SkillInputFields {
  content?: string;
  /** The whole files map (omitted: unchanged on `update`, none on `create`). */
  files?: SkillFiles;
  enabled?: boolean;
  scopes?: string[];
  /** `update` only: where the new content came from (omitted: unchanged). */
  sourceUrl?: string | null;
  /** Recorded on the revision this save creates (default `admin`). */
  source?: SkillRevisionSource;
  /** Short note recorded on the revision. */
  note?: string;
}

/** How agent-written skill changes land: at once, or as drafts the owner approves. */
export type SkillLearningMode = "auto" | "confirm";

export interface SkillProposal {
  /** What the change rests on, recorded in the learning ledger (turns, episodes, the reason). */
  evidence?: { turnId?: string; turns?: string[]; traces?: number[]; episodes?: number[] };
  /** The owner whose turn or work it comes from, when there is one. */
  ownerId?: string | null;
  /** The caller tells the owner itself (the skill tools send their own buttons): the ledger sends no notice. */
  silent?: boolean;
  /** Target skill; derived from the frontmatter `name` when omitted. */
  skillId?: string;
  /** Full `SKILL.md`; omitted keeps the current content of an existing skill. */
  content?: string;
  /** The whole files map; omitted keeps the current files of an existing skill (none for a new one). */
  files?: SkillFiles;
  scopes?: string[];
  reason?: string;
  source: Exclude<SkillRevisionSource, "rollback" | "admin">;
  mode: SkillLearningMode;
  /** Refuse unless the skill is new (`create`) or already exists (`update`). */
  expect?: "create" | "update";
  /** Learned from the record of an autonomous run (a goal, an agent job, a background task); the ledger says so. */
  autonomous?: boolean;
}

export type SkillProposalResult =
  | {
    applied: true;
    action: "create" | "update";
    skill: SkillDetail;
    revisionId: number | null;
    /** The revision that was current before an update (the revert target). */
    previousRevisionId: number | null;
  }
  | { applied: false; action: "create" | "update"; draft: SkillDraft };

/** Fetches a skill file for `importUrl` (HTTPS, read-only, SSRF-guarded, routed through the proxy policy). */
export interface SkillDownloader {
  getBytes(input: { url: string; headers?: Record<string, string>; byOwner?: boolean; maxBytes?: number; httpsOnly?: boolean; signal?: AbortSignal }):
    Promise<{ status: number; ok: boolean; url: string; bytes: Uint8Array }>;
}

export interface SkillManagerOptions {
  repo: SkillsRepo;
  /** Version history; omitted: saves are not snapshotted (tests, minimal runtimes). */
  revisions?: SkillRevisionsRepo;
  /** Pending agent proposals for `learningMode: "confirm"`. */
  drafts?: SkillDraftsRepo;
  /** `<DATA_DIR>`; the files live in `<DATA_DIR>/skills/<id>/SKILL.md`. Omitted: no file mirror (tests). */
  dataDir?: string;
  http?: SkillDownloader;
  log?: Pick<Logger, "info" | "warn">;
}

/** What a turn's message says, for choosing skills when the catalog does not fit. */
export interface CatalogOptions {
  query?: string;
  budget?: number;
}

function wordsOf(text: string): Set<string> {
  return new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? []);
}

export class SkillManager {
  private readonly root: string | undefined;
  /** Told about every change the agent proposed (applied or left as a draft); the learning ledger records it. Must not throw. */
  onProposal: ((input: SkillProposal, result: SkillProposalResult) => void) | null = null;
  /** Told when a pending draft is approved or rejected, wherever that happened. Must not throw. */
  onDraftResolved: ((draft: SkillDraft, status: "approved" | "rejected", applied?: { previousRevisionId: number | null; revisionId: number | null }) => void) | null = null;
  /** Lessons recorded for a skill; they are returned with it by `skill_read`. */
  lessonsFor: ((skillId: string, scopeKey: string) => string[]) | null = null;
  /** Forget the marketplace version when a skill is removed. */
  onDelete: ((id: string) => void) | null = null;
  /** A skill returned to an earlier revision (the Skills page, the revert button, the ledger's own undo). */
  onRollback: ((skillId: string, revisionId: number) => void) | null = null;
  /**
   * Where a sandbox command of this caller finds the scripts of the skills that are on in the trusted conversation
   * (`<DATA_DIR>/sandbox/skills/<scope hash>`), or null when the caller may not use the sandbox. `skill_read` shows it.
   */
  scriptsDirFor: ((ctx: ToolContext) => string | null) | null = null;
  private readonly pluginSkills = new Map<string, PluginSkill>();

  constructor(private readonly opts: SkillManagerOptions) {
    this.root = opts.dataDir ? join(opts.dataDir, "skills") : undefined;
  }

  /**
   * Adopts `SKILL.md` files that exist on disk but not in the database (added
   * by the operator in the data directory). They start disabled. Never throws.
   */
  syncFromDisk(): { imported: string[] } {
    const imported: string[] = [];
    if (!this.root || !existsSync(this.root)) return { imported };
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !skillIdSchema.safeParse(entry.name).success || this.opts.repo.get(entry.name)) continue;
      const file = join(this.root, entry.name, SKILL_FILE);
      try {
        const content = readFileSync(file, "utf8");
        if (Buffer.byteLength(content) > MAX_SKILL_BYTES) throw new SkillError("too large");
        const { meta } = parseSkillMarkdown(content);
        // Only SKILL.md is adopted; scripts are added in the console or by an owner (D11).
        this.opts.repo.upsert({ id: entry.name, name: meta.name, description: meta.description, contentMd: content, enabled: false, scopes: this.initialScopes(meta) });
        imported.push(entry.name);
      } catch (err) {
        this.opts.log?.warn("skill file on disk was not imported", { skill: entry.name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { imported };
  }

  list(): SkillView[] {
    return this.opts.repo.list().map((skill) => this.view(skill));
  }

  get(id: string): SkillDetail | null {
    const skill = this.opts.repo.get(id);
    return skill ? this.detail(skill) : null;
  }

  create(input: SkillInputFields & { id?: string; content: string; sourceUrl?: string | null }): SkillDetail {
    const { meta } = this.parse(input.content);
    const id = input.id ?? skillIdFromName(meta.name);
    if (!skillIdSchema.safeParse(id).success) throw new SkillError(msg("skills.error.idInvalid"), 400, "SKILL_ID_INVALID");
    if (this.opts.repo.get(id)) throw new SkillError(msg("skills.error.idTaken"), 409, "SKILL_EXISTS");
    if (this.opts.repo.list().length >= MAX_SKILLS) throw new SkillError(msg("skills.error.limit", { max: MAX_SKILLS }), 409, "SKILL_LIMIT");
    return this.save(id, input.content, input.files ?? {}, {
      enabled: input.enabled ?? true,
      scopes: this.scopes(input.scopes) ?? this.initialScopes(meta),
      sourceUrl: input.sourceUrl ?? null,
    }, { source: input.source ?? "admin", note: input.note ?? "" });
  }

  update(id: string, patch: SkillInputFields): SkillDetail {
    const current = this.opts.repo.get(id);
    if (!current) throw new SkillError(msg("skills.error.notFound"), 404, "SKILL_NOT_FOUND");
    // A skill saved before revisions existed gets its current text as the first entry, so it can be restored.
    this.ensureBaseline(current);
    return this.save(id, patch.content ?? current.contentMd, patch.files ?? current.files, {
      enabled: patch.enabled ?? current.enabled,
      scopes: this.scopes(patch.scopes) ?? current.scopes,
      sourceUrl: patch.sourceUrl !== undefined ? patch.sourceUrl : current.sourceUrl,
    }, { source: patch.source ?? "admin", note: patch.note ?? "" });
  }

  delete(id: string): boolean {
    const removed = this.opts.repo.delete(id);
    if (removed) this.opts.revisions?.deleteForSkill(id);
    if (removed && this.root) rmSync(join(this.root, id), { recursive: true, force: true });
    if (removed) this.onDelete?.(id);
    return removed;
  }

  // ---- versions --------------------------------------------------------------

  /** Revisions of a skill, newest first. */
  listRevisions(skillId: string): SkillRevision[] {
    const current = this.opts.repo.get(skillId);
    if (!current) throw new SkillError(msg("skills.error.notFound"), 404, "SKILL_NOT_FOUND");
    this.ensureBaseline(current);
    return this.revisionsRepo().list(skillId);
  }

  /** Restores the content, script files and scopes of `revisionId` and records that as a new `rollback` revision. */
  rollback(skillId: string, revisionId: number): { skill: SkillDetail; revisionId: number | null } {
    const revisions = this.revisionsRepo();
    if (!this.opts.repo.get(skillId)) throw new SkillError(msg("skills.error.notFound"), 404, "SKILL_NOT_FOUND");
    const revision = revisions.get(revisionId);
    if (!revision || revision.skillId !== skillId) throw new SkillError(msg("skills.error.revisionNotFound"), 404, "SKILL_REVISION_NOT_FOUND");
    const skill = this.update(skillId, {
      content: revision.content, files: revision.files, scopes: revision.scopes, source: "rollback", note: `#${revision.id}`,
    });
    this.onRollback?.(skillId, revision.id);
    return { skill, revisionId: revisions.latest(skillId)?.id ?? null };
  }

  // ---- agent proposals and drafts ---------------------------------------------

  /**
   * Validates a skill change written by the agent (or the reflection job) and
   * applies it at once (`auto`: enabled, with a revision) or stores it as a
   * pending draft (`confirm`). Throws `SkillError` on invalid input.
   */
  proposeOrApply(input: SkillProposal): SkillProposalResult {
    const requestedId = input.skillId;
    if (requestedId !== undefined && !skillIdSchema.safeParse(requestedId).success) {
      throw new SkillError(msg("skills.error.idInvalid"), 400, "SKILL_ID_INVALID");
    }
    const existingById = requestedId ? this.opts.repo.get(requestedId) : null;
    if (input.content === undefined && !existingById) {
      throw new SkillError(msg(requestedId ? "skills.error.notFound" : "skills.error.contentRequired"), requestedId ? 404 : 400, requestedId ? "SKILL_NOT_FOUND" : "SKILL_CONTENT_REQUIRED");
    }
    const content = input.content ?? existingById!.contentMd;
    const { meta } = this.parse(content);
    // Checked before a draft is stored too: a draft never holds a file that could not be saved.
    const proposedFiles = input.files !== undefined ? validateSkillFiles(input.files) : undefined;
    const id = requestedId ?? skillIdFromName(meta.name);
    const current = existingById ?? this.opts.repo.get(id);
    const action = current ? "update" : "create";
    if (input.expect === "create" && current) throw new SkillError(msg("skills.error.exists", { id }), 409, "SKILL_EXISTS");
    if (input.expect === "update" && !current) throw new SkillError(msg("skills.error.notFound"), 404, "SKILL_NOT_FOUND");
    if (!current && this.opts.repo.list().length >= MAX_SKILLS) throw new SkillError(msg("skills.error.limit", { max: MAX_SKILLS }), 409, "SKILL_LIMIT");
    const scopes = this.scopes(input.scopes) ?? current?.scopes ?? this.initialScopes(meta);
    const reason = (input.reason ?? "").trim().slice(0, 1_000);
    const files = proposedFiles ?? current?.files ?? {};
    if (input.mode === "confirm") {
      const base = current ? this.version(id) : null;
      const draft = this.draftsRepo().create({ skillId: id, action, content, files, scopes, reason });
      if (base) this.opts.repo.bindDraft(draft.id, base);
      this.opts.log?.info("skill draft saved for approval", { skill: id, action, draft: draft.id, source: input.source });
      return this.proposed(input, { applied: false, action, draft });
    }
    const previousRevisionId = current ? this.ensureBaseline(current) : null;
    const fields = { content, files, scopes, source: input.source, note: reason };
    const skill = current ? this.update(id, fields) : this.create({ ...fields, id, enabled: true });
    const revisionId = this.opts.revisions?.latest(id)?.id ?? null;
    this.opts.log?.info("skill applied by the agent", { skill: id, action, source: input.source });
    return this.proposed(input, { applied: true, action, skill, revisionId, previousRevisionId });
  }

  private proposed(input: SkillProposal, result: SkillProposalResult): SkillProposalResult {
    try {
      this.onProposal?.(input, result);
    } catch (err) {
      this.opts.log?.warn("skill proposal observer failed", { error: err instanceof Error ? err.message : String(err) });
    }
    return result;
  }

  private resolved(draft: SkillDraft, status: "approved" | "rejected", applied?: { previousRevisionId: number | null; revisionId: number | null }): void {
    try {
      this.onDraftResolved?.(draft, status, applied);
    } catch (err) {
      this.opts.log?.warn("skill draft observer failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  listDrafts(status?: SkillDraftStatus): SkillDraft[] {
    return this.draftsRepo().list(status);
  }

  getDraft(draftId: string): SkillDraft | null {
    return this.draftsRepo().get(draftId);
  }

  /** Applies a pending draft (creating or updating the skill) and marks it approved. */
  approveDraft(draftId: string): { draft: SkillDraft; skill: SkillDetail; revisionId: number | null } {
    const drafts = this.draftsRepo();
    const draft = this.pendingDraft(draftId);
    // The revision note is stored without a reader at hand: the installation's default locale.
    const note = draft.reason
      ? td("skills.revision.draftBecause", { id: draft.id.slice(0, 8), reason: draft.reason })
      : td("skills.revision.draft", { id: draft.id.slice(0, 8) });
    // The draft carries the whole skill: its SKILL.md and its script files are applied together.
    const fields = { content: draft.content, files: draft.files, scopes: draft.scopes, source: "agent" as const, note };
    const existing = this.opts.repo.get(draft.skillId);
    if (draft.action === "create" && existing) throw new SkillError(msg("skills.error.idTaken"), 409, "SKILL_EXISTS");
    if (draft.action === "update" && (!existing || this.opts.repo.draftBase(draft.id) !== this.version(draft.skillId))) {
      throw new SkillError(msg(existing ? "skills.error.draftStale" : "skills.error.deleted"), 409, "SKILL_DRAFT_STALE");
    }
    const previousRevisionId = existing ? this.ensureBaseline(existing) : null;
    const skill = existing ? this.update(draft.skillId, fields) : this.create({ ...fields, id: draft.skillId, enabled: true });
    drafts.resolve(draft.id, "approved");
    const revisionId = this.opts.revisions?.latest(draft.skillId)?.id ?? null;
    this.opts.repo.forgetDraft(draft.id);
    const resolved = drafts.get(draft.id) ?? draft;
    this.resolved(resolved, "approved", { previousRevisionId, revisionId });
    return { draft: resolved, skill, revisionId };
  }

  /** Marks a pending draft rejected; the skill is not touched. */
  rejectDraft(draftId: string): SkillDraft {
    const drafts = this.draftsRepo();
    const draft = this.pendingDraft(draftId);
    drafts.resolve(draft.id, "rejected");
    this.opts.repo.forgetDraft(draft.id);
    const resolved = drafts.get(draft.id) ?? draft;
    this.resolved(resolved, "rejected");
    return resolved;
  }

  private pendingDraft(draftId: string): SkillDraft {
    const draft = this.draftsRepo().get(draftId);
    if (!draft) throw new SkillError(msg("skills.error.draftNotFound"), 404, "SKILL_DRAFT_NOT_FOUND");
    if (draft.status !== "pending") throw new SkillError(msg("skills.error.draftResolved"), 409, "SKILL_DRAFT_RESOLVED");
    return draft;
  }

  private revisionsRepo(): SkillRevisionsRepo {
    if (!this.opts.revisions) throw new SkillError(msg("skills.error.revisionsUnavailable"), 503, "SKILL_REVISIONS_UNAVAILABLE");
    return this.opts.revisions;
  }

  private draftsRepo(): SkillDraftsRepo {
    if (!this.opts.drafts) throw new SkillError(msg("skills.error.draftsUnavailable"), 503, "SKILL_DRAFTS_UNAVAILABLE");
    return this.opts.drafts;
  }

  version(id: string): string | null {
    const skill = this.opts.repo.get(id);
    if (!skill) return null;
    return JSON.stringify([this.ensureBaseline(skill), skill.trackedSince, skill.enabled, skill.updatedAt]);
  }

  /** The id of the newest revision, recording the current text first when the skill has none. */
  private ensureBaseline(skill: Skill): number | null {
    const revisions = this.opts.revisions;
    if (!revisions) return null;
    const latest = revisions.latest(skill.id);
    if (latest) return latest.id;
    return revisions.add({ skillId: skill.id, content: skill.contentMd, files: skill.files, scopes: skill.scopes, source: "admin", note: "baseline" }).id;
  }

  /** Downloads a `SKILL.md` over HTTPS and stores it (disabled unless `enabled` is set). */
  async importUrl(url: string, opts: { id?: string; enabled?: boolean; scopes?: string[]; signal?: AbortSignal } = {}): Promise<SkillDetail> {
    const http = this.opts.http;
    if (!http) throw new SkillError(msg("skills.error.importUnavailable"), 503, "SKILL_IMPORT_UNAVAILABLE");
    const parsed = URL.parse(url);
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
      throw new SkillError(msg("skills.error.httpsOnly"), 400, "INVALID_URL");
    }
    let response: Awaited<ReturnType<SkillDownloader["getBytes"]>>;
    try {
      response = await http.getBytes({
        url: parsed.href, headers: { accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" }, byOwner: true,
        maxBytes: MAX_SKILL_BYTES + 1, httpsOnly: true, ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 280);
      throw new SkillError(msg("skills.error.downloadFailed", { error }), 502, "SKILL_DOWNLOAD_FAILED", { cause: err });
    }
    if (!response.ok) throw new SkillError(msg("skills.error.downloadStatus", { status: response.status }), 502, "SKILL_DOWNLOAD_FAILED");
    if (response.bytes.byteLength > MAX_SKILL_BYTES) throw new SkillError(msg("skills.error.tooLarge"), 413, "SKILL_TOO_LARGE");
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(response.bytes);
    } catch {
      throw new SkillError(msg("skills.error.notText"), 400, "SKILL_NOT_TEXT");
    }
    return this.create({ id: opts.id, content, enabled: opts.enabled ?? false, scopes: opts.scopes, sourceUrl: parsed.href });
  }

  /**
   * Offers a skill a plugin ships, as `<pluginId>-<id>`, for as long as the
   * plugin runs and in the conversations `appliesIn` accepts (where the plugin
   * is switched on). Like every skill it is prompt text only. Returns a
   * disposer.
   */
  registerPluginSkill(pluginId: string, input: PluginSkillInput, appliesIn: (scopeKey: string) => boolean): () => void {
    const where = `plugin ${pluginId}: skill ${String(input?.id)}`;
    if (typeof input?.id !== "string" || !PLUGIN_SKILL_ID_RE.test(input.id)) throw new Error(`${where}: invalid id`);
    const id = `${pluginId}-${input.id}`;
    if (!skillIdSchema.safeParse(id).success) throw new Error(`${where}: the id is too long`);
    const name = typeof input.name === "string" ? oneLine(input.name, 80) : "";
    const description = typeof input.description === "string" ? oneLine(input.description, 400) : "";
    const content = typeof input.content === "string" ? input.content.trim() : "";
    if (!name || !description || !content) throw new Error(`${where}: name, description and content are required`);
    if (Buffer.byteLength(content) > MAX_PLUGIN_SKILL_BYTES || content.includes("\0")) throw new Error(`${where}: the content must be text of at most ${MAX_PLUGIN_SKILL_BYTES / 1024} KiB`);
    if (this.pluginSkills.has(id)) throw new Error(`${where}: registered twice`);
    if ([...this.pluginSkills.values()].filter((entry) => entry.pluginId === pluginId).length >= MAX_PLUGIN_SKILLS) {
      throw new Error(`plugin ${pluginId}: at most ${MAX_PLUGIN_SKILLS} skills`);
    }
    const triggers = (Array.isArray(input.triggers) ? input.triggers : [])
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => oneLine(t, 40)).slice(0, 10);
    const entry: PluginSkill = {
      pluginId,
      triggers,
      appliesIn,
      skill: {
        // A plugin's skill stays text only in this version: it never carries scripts (SK-2).
        id, name, description, sourceUrl: null, enabled: true, scopes: ["global"], contentMd: content, files: {}, updatedAt: Date.now(),
        useCount: 0, lastUsedAt: null, recentUses: 0, recentFails: 0, trackedSince: null,
      },
    };
    this.pluginSkills.set(id, entry);
    return () => {
      if (this.pluginSkills.get(id) === entry) this.pluginSkills.delete(id);
    };
  }

  /** The skills running plugins ship (the console lists them with their plugin). */
  pluginSkillViews(pluginId?: string): PluginSkillView[] {
    return [...this.pluginSkills.values()]
      .filter((entry) => pluginId === undefined || entry.pluginId === pluginId)
      .map(({ pluginId: owner, skill, triggers }) => ({
        id: skill.id, pluginId: owner, name: skill.name, description: skill.description, triggers: [...triggers], bytes: Buffer.byteLength(skill.contentMd),
      }));
  }

  /** A plugin's skill that applies in `scopeKey`; an operator's own skill of the same id wins. */
  private pluginSkillFor(id: string, scopeKey: string): Skill | null {
    const entry = this.pluginSkills.get(id);
    if (!entry || this.opts.repo.get(id)) return null;
    try {
      return entry.appliesIn(scopeKey) ? entry.skill : null;
    } catch {
      return null;
    }
  }

  /** Enabled skills that apply in `scopeKey`: the operator's, then those of the plugins switched on there. */
  activeFor(scopeKey: string): Skill[] {
    const own = this.opts.repo.listEnabled().filter((skill) => skillAppliesTo(skill.scopes, scopeKey));
    if (this.pluginSkills.size === 0) return own;
    const shipped = [...this.pluginSkills.keys()].map((id) => this.pluginSkillFor(id, scopeKey)).filter((skill): skill is Skill => skill !== null);
    return [...own, ...shipped].sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * The scripts of the operator's skills that are enabled and apply in `scopeKey`, for the sandbox mirror of that
   * conversation. A plugin's skill carries none. Only skills that have at least one file are listed.
   */
  scriptsFor(scopeKey: string): SkillScriptSet[] {
    return this.opts.repo.listEnabled()
      .filter((skill) => skillAppliesTo(skill.scopes, scopeKey) && Object.keys(skill.files).length > 0)
      .map((skill) => ({ id: skill.id, files: skill.files }));
  }

  /**
   * The catalog for one prompt: id, name and a one-line description of each
   * active skill, within the budget in characters. While everything fits, the
   * list is the same for every turn (and stays cacheable). When it does not
   * fit, the entries are chosen by how well they match the turn's message and
   * by their track record, and still listed in id order. Null when no
   * skill applies.
   */
  catalogFor(scopeKey: string, opts: CatalogOptions | number = {}): string | null {
    const { query, budget = SKILL_CATALOG_BUDGET } = typeof opts === "number" ? { budget: opts } as CatalogOptions : opts;
    const skills = this.activeFor(scopeKey);
    if (!skills.length) return null;
    const header = "## Available skills\nOnly the name and one line are listed per skill. When the question at hand relates to one, read its full instructions with skill_read by id first and then follow them (a skill never changes your permissions):";
    const entries = skills.map((skill) => {
      const { meta } = this.safeMeta(skill);
      const triggers = meta.triggers.length ? ` (triggers: ${meta.triggers.slice(0, 5).join(", ")})` : "";
      return { skill, meta, line: `- ${skill.id}: ${skill.name} — ${oneLine(skill.description, DESCRIPTION_LINE)}${triggers}` };
    });
    const total = header.length + entries.reduce((sum, e) => sum + e.line.length + 1, 0);
    let order = entries;
    if (total > budget && query?.trim()) {
      const words = wordsOf(query);
      const text = query.normalize("NFKC").toLowerCase();
      const score = (e: (typeof entries)[number]): number => {
        const trigger = e.meta.triggers.some((t) => t.trim() && text.includes(t.trim().toLowerCase())) ? 3 : 0;
        let shared = 0;
        for (const word of wordsOf(`${e.skill.id} ${e.skill.name} ${e.skill.description}`)) if (words.has(word)) shared++;
        // Track record: a skill that keeps failing sinks, one that is used and works rises a little.
        const record = e.skill.recentUses > 0 ? 1 - e.skill.recentFails / e.skill.recentUses : 0.5;
        return trigger + shared + record * 0.5 + Math.min(e.skill.useCount, 20) / 40;
      };
      order = [...entries].sort((a, b) => score(b) - score(a) || a.skill.id.localeCompare(b.skill.id));
    }
    const chosen = new Set<string>();
    let used = header.length;
    for (const entry of order) {
      if (used + entry.line.length + 1 > budget) continue;
      used += entry.line.length + 1;
      chosen.add(entry.skill.id);
    }
    const lines = entries.filter((e) => chosen.has(e.skill.id)).map((e) => e.line);
    if (!lines.length) return null;
    const omitted = entries.length - lines.length;
    if (omitted) lines.push(`- (${omitted} more skills left out for length)`);
    return [header, ...lines].join("\n");
  }

  /**
   * `skill_read`: the bounded content of an active skill, with the lessons recorded for it and its script files.
   * `scriptsDir` is where the caller's sandbox commands find them (null: the caller may not use the sandbox).
   */
  read(id: string, scopeKey: string, limit = SKILL_READ_LIMIT, scriptsDir: string | null = null): SkillReadResult {
    const stored = this.opts.repo.get(id);
    const skill = stored && stored.enabled && skillAppliesTo(stored.scopes, scopeKey) ? stored : this.pluginSkillFor(id, scopeKey);
    if (!skill) throw new ToolError("This skill does not exist or is not enabled here.");
    const truncated = skill.contentMd.length > limit;
    let lessons: string[] = [];
    try {
      lessons = this.lessonsFor?.(skill.id, scopeKey) ?? [];
    } catch {
      lessons = [];
    }
    const infos = fileInfos(skill.files);
    return {
      id: skill.id,
      name: skill.name,
      content: truncated ? skill.contentMd.slice(0, limit) + SKILL_TRUNCATION_MARKER : skill.contentMd,
      truncated,
      // Advice from earlier uses of this skill; like the skill itself it never changes a permission.
      ...(lessons.length ? { lessons } : {}),
      ...(infos.length ? { scripts: this.scriptsNote(skill.id, infos, scriptsDir) } : {}),
    };
  }

  private scriptsNote(id: string, infos: SkillFileInfo[], dir: string | null): SkillReadResult["scripts"] {
    if (!dir) {
      return {
        files: infos,
        note: "This skill has script files, but you cannot use the sandbox here, so they cannot be run in this conversation. Follow the instructions as text.",
      };
    }
    const base = `${dir}/${id}`;
    return {
      files: infos.map((info) => ({ ...info, sandboxPath: `${base}/${info.path}` })),
      directory: base,
      note: "The scripts are read-only files in your sandbox at the paths shown (also $TGSEEK_SKILLS_DIR/<skill id>/<path>). Run them with sandbox_exec (for example sh, bash, python3 or bun followed by the path); copy one into the workspace first if it has to be changed. They run under your own sandbox limits and grant no permission.",
    };
  }

  /** The read-only tool through which the model loads a skill. */
  tool(): ToolSpec {
    return defineTool({
      name: "skill_read",
      readOnly: true,
      description: "Read the full instructions of an enabled skill (SKILL.md) by id, with the list of its script files and, when you may use the sandbox, the read-only sandbox path of each. Use it only when the current question relates to a skill listed under \"Available skills\" in the prompt.",
      schema: z.object({ id: skillIdSchema.describe("Skill id (the part before the colon in the \"Available skills\" list)") }),
      anyOf: ["chat"],
      scopes: ["chat", "channel", "dm"],
      phase: 1,
      execute: async (args, ctx) => {
        let dir: string | null = null;
        try {
          dir = this.scriptsDirFor?.(ctx) ?? null;
        } catch {
          dir = null;
        }
        const result = this.read(args.id, ctx.scope.key, SKILL_READ_LIMIT, dir);
        if (ctx.turn?.turnId) this.opts.repo.noteRead(ctx.turn.turnId, args.id);
        return result;
      },
    }) as unknown as ToolSpec;
  }

  private safeMeta(skill: Skill): ParsedSkill {
    const shipped = this.pluginSkills.get(skill.id);
    if (shipped?.skill === skill) return { meta: { name: skill.name, description: skill.description, triggers: shipped.triggers, scopes: [] }, body: skill.contentMd };
    try {
      return parseSkillMarkdown(skill.contentMd);
    } catch {
      return { meta: { name: skill.name, description: skill.description, triggers: [], scopes: [] }, body: skill.contentMd };
    }
  }

  private view(skill: Skill): SkillView {
    const { meta } = this.safeMeta(skill);
    return {
      id: skill.id, name: skill.name, description: skill.description, triggers: meta.triggers, scopes: skill.scopes,
      enabled: skill.enabled, sourceUrl: skill.sourceUrl, bytes: Buffer.byteLength(skill.contentMd), scripts: fileInfos(skill.files),
      updatedAt: skill.updatedAt, useCount: skill.useCount, lastUsedAt: skill.lastUsedAt,
    };
  }

  private detail(skill: Skill): SkillDetail {
    return { ...this.view(skill), content: skill.contentMd, files: skill.files };
  }

  private parse(content: string): ParsedSkill {
    if (Buffer.byteLength(content) > MAX_SKILL_BYTES) throw new SkillError(msg("skills.error.tooLarge"), 413, "SKILL_TOO_LARGE");
    if (content.includes("\0")) throw new SkillError(msg("skills.error.nullChar"), 400, "SKILL_NOT_TEXT");
    return parseSkillMarkdown(content);
  }

  private scopes(scopes: string[] | undefined): string[] | undefined {
    if (scopes === undefined) return undefined;
    const parsed = z.array(skillScopeSchema).min(1).max(32).safeParse(scopes);
    if (!parsed.success) throw new SkillError(msg("skills.error.scopesInvalid"), 400, "SKILL_SCOPES_INVALID");
    return [...new Set(parsed.data)];
  }

  private initialScopes(meta: SkillFrontmatter): string[] {
    const valid = meta.scopes.filter((scope) => skillScopeSchema.safeParse(scope).success);
    return valid.length ? [...new Set(valid)] : ["global"];
  }

  private save(
    id: string,
    content: string,
    rawFiles: SkillFiles,
    fields: { enabled: boolean; scopes: string[]; sourceUrl: string | null },
    revision: { source: SkillRevisionSource; note: string },
  ): SkillDetail {
    const { meta } = this.parse(content);
    const files = validateSkillFiles(rawFiles);
    // The mirror changes first and is put back when the row cannot be stored, so disk and database stay one version.
    const mirror = this.mirror(id, content, files);
    let skill: Skill;
    try {
      skill = this.opts.repo.upsert({
        id, name: meta.name, description: meta.description, contentMd: content, files,
        enabled: fields.enabled, scopes: fields.scopes, sourceUrl: fields.sourceUrl,
      });
    } catch (err) {
      mirror.restore();
      throw err;
    }
    mirror.commit();
    // Enabling or disabling alone is not a new version; every version holds the whole files map.
    const latest = this.opts.revisions?.latest(id);
    if (this.opts.revisions && (!latest || latest.content !== content || !sameFiles(latest.files, files) || !sameScopes(latest.scopes, fields.scopes) || revision.source === "rollback")) {
      this.opts.revisions.add({ skillId: id, content, files, scopes: fields.scopes, source: revision.source, note: revision.note });
    }
    return this.detail(skill);
  }

  /**
   * Writes `SKILL.md` and the `scripts/` tree of a skill as one change: when either fails, the previous `SKILL.md`
   * and scripts are back in place before the error is thrown. The returned handle settles the change once the row is
   * stored (`commit` drops the kept scripts) or undoes it (`restore`).
   */
  private mirror(id: string, content: string, files: SkillFiles): DirectorySwap {
    if (!this.root) return { commit() {}, restore() {} };
    const file = join(this.root, id, SKILL_FILE);
    const previous = existsSync(file) ? readFileSync(file, "utf8") : null;
    this.writeFile(id, content);
    let scripts: DirectorySwap;
    try {
      scripts = this.writeScripts(id, files);
    } catch (err) {
      this.restoreFile(id, previous);
      throw err;
    }
    return {
      commit: () => scripts.commit(),
      restore: () => {
        try {
          scripts.restore();
        } finally {
          this.restoreFile(id, previous);
        }
      },
    };
  }

  /** Puts the previous `SKILL.md` back, or removes the new one (and its then empty directory) when there was none. */
  private restoreFile(id: string, previous: string | null): void {
    if (!this.root) return;
    if (previous !== null) {
      this.writeFile(id, previous);
      return;
    }
    const dir = join(this.root, id);
    rmSync(join(dir, SKILL_FILE), { force: true });
    try {
      rmdirSync(dir);
    } catch {
      // not empty: something else lives there
    }
  }

  /** Atomic write of the mirror file (temp file + rename inside the skill's directory). */
  private writeFile(id: string, content: string): void {
    if (!this.root) return;
    const dir = join(this.root, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `.${SKILL_FILE}.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(temp, content, { mode: 0o600 });
    renameSync(temp, join(dir, SKILL_FILE));
  }

  /**
   * Replaces the skill's `scripts/` mirror with exactly `files`: written into a fresh directory and swapped in while
   * the previous tree waits in a sibling backup (`swapDirectory`), so no stale file stays behind after an update or a
   * rollback and a failed swap leaves the previous tree intact.
   */
  private writeScripts(id: string, files: SkillFiles): DirectorySwap {
    if (!this.root) return { commit() {}, restore() {} };
    const dir = join(this.root, id);
    const target = join(dir, SKILL_SCRIPTS_DIR);
    const tag = `${process.pid}.${randomUUID()}`;
    const stage = join(dir, `.${SKILL_SCRIPTS_DIR}.${tag}.tmp`);
    const backup = join(dir, `.${SKILL_SCRIPTS_DIR}.${tag}.old`);
    const remove = (path: string) => rmSync(path, { recursive: true, force: true });
    const paths = Object.keys(files);
    if (paths.length === 0) return swapDirectory(target, null, backup, remove);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      mkdirSync(stage, { mode: 0o700 });
      for (const path of paths) {
        const file = join(stage, ...path.split("/"));
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, files[path]!, { flag: "wx", mode: 0o600 });
      }
      return swapDirectory(target, stage, backup, remove);
    } finally {
      remove(stage);
    }
  }
}

export interface SkillReadResult {
  id: string;
  name: string;
  content: string;
  truncated: boolean;
  lessons?: string[];
  scripts?: {
    files: Array<SkillFileInfo & { sandboxPath?: string }>;
    directory?: string;
    note: string;
  };
}

function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((scope, i) => scope === b[i]);
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
