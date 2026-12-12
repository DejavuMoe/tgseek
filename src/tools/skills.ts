/**
 * Owner-only self-authoring of `SKILL.md` skills (`skill_create`,
 * `skill_update`) and the approve / reject / revert buttons that follow them.
 *
 * Only an owner may see or call these tools (capability `system`, re-checked
 * by `ToolExecutor`); a skill is prompt text and never grants a tool, a
 * capability or a scope. Its script files (D11) are files: they run only in
 * the sandbox of whoever runs them, under that caller's own limits. What happens to a change depends on the runtime
 * setting `learningMode`: `auto` applies it at once and offers a revert
 * button, `confirm` stores a draft and asks the owner to approve it.
 */
import { z } from "zod";
import { withPromiseNote } from "./promise-note";
import type { ActionPort } from "../channels/action-port";
import type { ButtonRows } from "../channels/types";
import type { SkillDraft } from "../db/repo/skill-evolution";
import type { ActionTokenStore } from "../format/action-tokens";
import { escapeHtml } from "../format/html";
import { chatLocale, errorText, t, type Locale } from "../i18n";
import type { Logger } from "../logger";
import {
  fileInfos, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILE_DEPTH, MAX_SKILL_FILE_PATH, MAX_SKILL_FILES, MAX_SKILL_FILES_TOTAL_BYTES, type SkillFiles,
} from "../skills/files";
import {
  MAX_SKILL_BYTES, SkillError, skillIdSchema, skillScopeSchema, type SkillLearningMode, type SkillManager, type SkillProposalResult,
} from "../skills/manager";
import { defineTool, ToolError, type ToolContext, type ToolSpec } from "./types";

export const SKILL_ACTION_APPROVE = "skill:approve";
export const SKILL_ACTION_REJECT = "skill:reject";
export const SKILL_ACTION_REVERT = "skill:revert";

type SkillTarget = Pick<SkillManager, "proposeOrApply" | "approveDraft" | "rejectDraft" | "rollback"> & Partial<Pick<SkillManager, "get">>;

export interface SkillToolsOptions {
  skills: SkillTarget;
  /** The current `learningMode` runtime setting. */
  learningMode: () => SkillLearningMode;
  /** Button tokens; without it no buttons are sent. */
  actions?: Pick<ActionTokenStore, "issue">;
}

const contentSchema = z.string().min(1).max(MAX_SKILL_BYTES).describe(
  "The complete SKILL.md: starts with frontmatter enclosed in --- (name, description, optional triggers, scopes), followed by Markdown instructions",
);
const scopesSchema = z.array(skillScopeSchema).min(1).max(32).optional().describe(
  "Where it applies: global, chat, channel, dm or a full conversation scope key; when omitted, a new skill takes the frontmatter scopes (default global) and an update keeps them unchanged",
);
const reasonSchema = z.string().trim().max(500).optional().describe("Why this skill is being created or changed (one sentence, shown to the owner)");
const FILE_RULES =
  `relative path (letters, digits, . _ -, at most ${MAX_SKILL_FILE_DEPTH} levels, no leading dot) → UTF-8 text; at most ${MAX_SKILL_FILES} files, ` +
  `${MAX_SKILL_FILE_BYTES / 1024} KiB each, ${MAX_SKILL_FILES_TOTAL_BYTES / 1024} KiB together; a file that carries a secret is refused`;
const filePathSchema = z.string().min(1).max(MAX_SKILL_FILE_PATH);
const fileContentSchema = z.string().max(MAX_SKILL_FILE_BYTES);
const createFilesSchema = z.record(filePathSchema, fileContentSchema).optional().describe(
  `Script files the skill carries, e.g. {"convert.py": "..."}: ${FILE_RULES}. Anyone who may use the sandbox where the skill is on can run them read-only at $TGSEEK_SKILLS_DIR/<skill id>/<path>; a script grants no permission`,
);
const updateFilesSchema = z.record(filePathSchema, fileContentSchema.nullable()).optional().describe(
  `Changes to the script files: a path with text adds or replaces that file, a path with null deletes it, paths not named stay as they are (${FILE_RULES})`,
);

function sameRevision(result: SkillProposalResult): boolean {
  return result.applied && result.previousRevisionId !== null && result.previousRevisionId === result.revisionId;
}

/** What the model gets back: the outcome, never the full content. */
function summary(result: SkillProposalResult, mode: SkillLearningMode) {
  if (!result.applied) {
    return {
      ok: true, applied: false, mode, action: result.action, skillId: result.draft.skillId, draftId: result.draft.id,
      scripts: fileInfos(result.draft.files),
      note: "Saved as a draft pending approval; it takes effect only after the owner approves it (with the buttons in the chat or in the Web Admin Console under Skills → Pending drafts).",
    };
  }
  return {
    ok: true, applied: true, mode, action: result.action, skillId: result.skill.id, name: result.skill.name,
    scopes: result.skill.scopes, enabled: result.skill.enabled, revisionId: result.revisionId, scripts: result.skill.scripts,
    note: sameRevision(result) ? "The content is identical to the current version; no new version was created." : result.action === "create" ? "The skill was created and enabled." : "The skill was updated; the old version can be restored with one click.",
  };
}

function preview(text: string, max = 600): string {
  const body = text.replace(/\r\n?/g, "\n").trim();
  return body.length > max ? `${body.slice(0, max)}…` : body;
}

function draftHtml(draft: SkillDraft, locale: Locale): string {
  const action = t(locale, draft.action === "create" ? "skills.notice.draftCreate" : "skills.notice.draftUpdate");
  return [
    t(locale, "skills.notice.draft", { action, id: escapeHtml(draft.skillId) }),
    draft.reason ? t(locale, "skills.notice.reason", { reason: escapeHtml(draft.reason) }) : "",
    t(locale, "skills.notice.scopes", { scopes: escapeHtml(draft.scopes.join(", ")) }),
    Object.keys(draft.files).length
      ? t(locale, "skills.notice.files", { files: fileInfos(draft.files).map((f) => `<code>${escapeHtml(f.path)}</code> (${f.bytes} B)`).join(", ") })
      : "",
    `<pre>${escapeHtml(preview(draft.content))}</pre>`,
  ].filter(Boolean).join("\n");
}

async function notify(ctx: ToolContext, html: string, buttons: ButtonRows | undefined): Promise<void> {
  try {
    await ctx.services.port.sendHtml(ctx.scope.key, html, { ...(buttons ? { buttons } : {}), record: false });
  } catch (err) {
    ctx.log.warn("skill notice could not be sent", { err });
  }
}

/** Buttons are bound to this conversation and to the owner who asked. */
function issue(actions: SkillToolsOptions["actions"], ctx: ToolContext, kind: string, payload: Record<string, unknown>): string | undefined {
  if (!actions || !ctx.caller.id) return undefined;
  return actions.issue({ kind, scopeKey: ctx.scope.key, requiredCaps: "owner", allowedUserId: ctx.caller.id, payload });
}

async function afterProposal(opts: SkillToolsOptions, ctx: ToolContext, result: SkillProposalResult): Promise<void> {
  const locale = chatLocale(ctx.services.repos.settings, ctx.scope.key);
  if (!result.applied) {
    const approve = issue(opts.actions, ctx, SKILL_ACTION_APPROVE, { draftId: result.draft.id });
    const reject = issue(opts.actions, ctx, SKILL_ACTION_REJECT, { draftId: result.draft.id });
    const buttons = approve && reject
      ? [[{ text: t(locale, "skills.button.approve"), data: approve }, { text: t(locale, "skills.button.reject"), data: reject }]]
      : undefined;
    await notify(ctx, draftHtml(result.draft, locale), buttons);
    return;
  }
  if (result.action !== "update" || result.previousRevisionId === null || sameRevision(result)) return;
  const revert = issue(opts.actions, ctx, SKILL_ACTION_REVERT, { skillId: result.skill.id, revisionId: result.previousRevisionId });
  if (!revert) return;
  await notify(
    ctx,
    t(locale, "skills.notice.updated", { id: escapeHtml(result.skill.id), name: escapeHtml(result.skill.name) }),
    [[{ text: t(locale, "skills.button.revert"), data: revert }]],
  );
}

function run(opts: SkillToolsOptions, ctx: ToolContext, proposal: Parameters<SkillTarget["proposeOrApply"]>[0]) {
  try {
    // The tool answers the owner itself and sends its own buttons: the ledger records the change without a second notice.
    return opts.skills.proposeOrApply({
      ...proposal, silent: true, ownerId: ctx.caller.id,
      ...(ctx.turn?.turnId ? { evidence: { turnId: ctx.turn.turnId, turns: [ctx.turn.turnId] } } : {}),
    });
  } catch (err) {
    if (err instanceof SkillError) throw new ToolError(err.msg ?? err.message);
    throw err;
  }
}

/** The skill's current files with `changes` applied: text adds or replaces a file, null deletes it. */
function mergeFiles(opts: SkillToolsOptions, id: string, changes: Record<string, string | null>): SkillFiles {
  const current = opts.skills.get?.(id);
  if (!current) throw new ToolError("This skill does not exist.");
  const files: SkillFiles = { ...current.files };
  for (const [path, content] of Object.entries(changes)) {
    if (content === null) delete files[path];
    else files[path] = content;
  }
  return files;
}

/** `skill_create` and `skill_update`; owners only, in private chats and groups. */
export function createSkillTools(opts: SkillToolsOptions): ToolSpec[] {
  const ownerOnly = { anyOf: ["system"] as const, scopes: ["dm", "chat"] as const, phase: 1 as const, visible: (ctx: ToolContext) => ctx.caller.isOwner };
  const create = defineTool({
    ...ownerOnly,
    name: "skill_create",
    description:
      "(Owner only) Turn a method the owner taught you into a new SKILL.md skill. Use it only when the owner explicitly asks you to remember a procedure or method, or when you are sure it is a reusable multi-step method. " +
      "Depending on the settings it takes effect at once or is saved as a draft pending approval. A skill is only instruction text and never changes any permission.",
    schema: z.object({
      id: skillIdSchema.optional().describe("Skill id (lowercase letters, digits, hyphens); generated from name when omitted"),
      content: contentSchema,
      files: createFilesSchema,
      scopes: scopesSchema,
      reason: reasonSchema,
    }),
    execute: async (args, ctx) => {
      const mode = opts.learningMode();
      const result = run(opts, ctx, {
        skillId: args.id, content: args.content, ...(args.files ? { files: args.files } : {}), scopes: args.scopes, reason: args.reason,
        source: "agent", mode, expect: "create",
      });
      await afterProposal(opts, ctx, result);
      const saved = result.applied ? result.skill : result.draft;
      return withPromiseNote(ctx, summary(result, mode), saved.content, saved.scopes);
    },
  });
  const update = defineTool({
    ...ownerOnly,
    name: "skill_update",
    description:
      "(Owner only) Change the full SKILL.md text, the script files or the scopes of an existing skill, e.g. when the owner corrected how a skill works. content must be the complete changed file; files names only the scripts to add, replace (text) or delete (null). " +
      "Depending on the settings it takes effect at once (and can be rolled back) or is saved as a draft pending approval.",
    schema: z.object({
      id: skillIdSchema.describe("Id of the skill to change"),
      content: contentSchema.optional(),
      files: updateFilesSchema,
      scopes: scopesSchema,
      reason: reasonSchema,
    }).refine((args) => args.content !== undefined || args.scopes !== undefined || args.files !== undefined, "Provide at least one of content, files and scopes"),
    execute: async (args, ctx) => {
      const mode = opts.learningMode();
      const result = run(opts, ctx, {
        skillId: args.id, content: args.content, ...(args.files ? { files: mergeFiles(opts, args.id, args.files) } : {}), scopes: args.scopes,
        reason: args.reason, source: "agent", mode, expect: "update",
      });
      await afterProposal(opts, ctx, result);
      const saved = result.applied ? result.skill : result.draft;
      return withPromiseNote(ctx, summary(result, mode), saved.content, saved.scopes);
    },
  });
  return [create, update] as unknown as ToolSpec[];
}

/**
 * Handlers of the approve / reject / revert buttons. They are registered
 * kinds, so the tokens survive a restart; `InboundPipeline` has already
 * checked that the presser is an owner of the token's conversation.
 */
export function registerSkillActions(
  actions: Pick<ActionTokenStore, "registerKind">,
  skills: SkillTarget,
  port: Pick<ActionPort, "sendHtml" | "localeOf">,
  log?: Pick<Logger, "warn">,
): () => void {
  const reply = (scopeKey: string, html: string) =>
    port.sendHtml(scopeKey, html, { record: false }).then(() => undefined, (err: unknown) => log?.warn("skill action reply failed", { err }));
  const guarded = async (scopeKey: string, fn: (locale: Locale) => string) => {
    const locale = port.localeOf(scopeKey);
    let html: string;
    try {
      html = fn(locale);
    } catch (err) {
      if (!(err instanceof SkillError)) throw err;
      html = `⚠️ ${escapeHtml(errorText(err, locale))}`;
    }
    await reply(scopeKey, html);
  };
  const draftId = (payload: unknown) => z.object({ draftId: z.string().min(1).max(64) }).parse(payload).draftId;
  const disposers = [
    actions.registerKind(SKILL_ACTION_APPROVE, ({ scope, payload }) => guarded(scope.key, (locale) => {
      const { skill } = skills.approveDraft(draftId(payload));
      return t(locale, "skills.notice.approved", { id: escapeHtml(skill.id), name: escapeHtml(skill.name) });
    })),
    actions.registerKind(SKILL_ACTION_REJECT, ({ scope, payload }) => guarded(scope.key, (locale) => {
      const draft = skills.rejectDraft(draftId(payload));
      return t(locale, "skills.notice.rejected", { id: escapeHtml(draft.skillId) });
    })),
    actions.registerKind(SKILL_ACTION_REVERT, ({ scope, payload }) => guarded(scope.key, (locale) => {
      const target = z.object({ skillId: skillIdSchema, revisionId: z.number().int().positive() }).parse(payload);
      const { skill } = skills.rollback(target.skillId, target.revisionId);
      return t(locale, "skills.notice.reverted", { id: escapeHtml(skill.id), revision: target.revisionId });
    })),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
