/**
 * Owner-only self-authoring of `SKILL.md` skills (`skill_create`,
 * `skill_update`) and the approve / reject / revert buttons that follow them.
 *
 * Only an owner may see or call these tools (capability `system`, re-checked
 * by `ToolExecutor`); a skill is prompt text and never grants a tool, a
 * capability or a scope. What happens to a change depends on the runtime
 * setting `learningMode`: `auto` applies it at once and offers a revert
 * button, `confirm` stores a draft and asks the owner to approve it.
 */
import { z } from "zod";
import type { ActionPort } from "../channels/action-port";
import type { ButtonRows } from "../channels/types";
import type { SkillDraft } from "../db/repo/skill-evolution";
import type { ActionTokenStore } from "../format/action-tokens";
import { escapeHtml } from "../format/html";
import type { Logger } from "../logger";
import {
  MAX_SKILL_BYTES, SkillError, skillIdSchema, skillScopeSchema, type SkillLearningMode, type SkillManager, type SkillProposalResult,
} from "../skills/manager";
import { defineTool, ToolError, type ToolContext, type ToolSpec } from "./types";

export const SKILL_ACTION_APPROVE = "skill:approve";
export const SKILL_ACTION_REJECT = "skill:reject";
export const SKILL_ACTION_REVERT = "skill:revert";

type SkillTarget = Pick<SkillManager, "proposeOrApply" | "approveDraft" | "rejectDraft" | "rollback">;

export interface SkillToolsOptions {
  skills: SkillTarget;
  /** The current `learningMode` runtime setting. */
  learningMode: () => SkillLearningMode;
  /** Button tokens; without it no buttons are sent. */
  actions?: Pick<ActionTokenStore, "issue">;
}

const contentSchema = z.string().min(1).max(MAX_SKILL_BYTES).describe(
  "完整的 SKILL.md：以 --- 包围的 frontmatter（name、description，可选 triggers、scopes）开头，后面是 Markdown 说明",
);
const scopesSchema = z.array(skillScopeSchema).min(1).max(32).optional().describe(
  "生效范围：global、chat、channel、dm 或完整会话作用域键；省略时新技能取 frontmatter 的 scopes（默认 global），更新时保持不变",
);
const reasonSchema = z.string().trim().max(500).optional().describe("为什么新建或修改这个技能（一句话，给主人看）");

function sameRevision(result: SkillProposalResult): boolean {
  return result.applied && result.previousRevisionId !== null && result.previousRevisionId === result.revisionId;
}

/** What the model gets back: the outcome, never the full content. */
function summary(result: SkillProposalResult, mode: SkillLearningMode) {
  if (!result.applied) {
    return {
      ok: true, applied: false, mode, action: result.action, skillId: result.draft.skillId, draftId: result.draft.id,
      note: "已保存为待审批草稿，主人批准后才会生效（可在对话按钮或 Web 控制台「技能 → 待审批草稿」处理）。",
    };
  }
  return {
    ok: true, applied: true, mode, action: result.action, skillId: result.skill.id, name: result.skill.name,
    scopes: result.skill.scopes, enabled: result.skill.enabled, revisionId: result.revisionId,
    note: sameRevision(result) ? "内容与当前版本相同，未产生新版本。" : result.action === "create" ? "技能已创建并启用。" : "技能已更新，旧版本可一键回滚。",
  };
}

function preview(text: string, max = 600): string {
  const body = text.replace(/\r\n?/g, "\n").trim();
  return body.length > max ? `${body.slice(0, max)}…` : body;
}

function draftHtml(draft: SkillDraft): string {
  const verb = draft.action === "create" ? "新建" : "更新";
  return [
    `📝 <b>技能草稿待审批</b>：${verb} <code>${escapeHtml(draft.skillId)}</code>`,
    draft.reason ? `原因：${escapeHtml(draft.reason)}` : "",
    `作用域：${escapeHtml(draft.scopes.join(", "))}`,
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
  if (!result.applied) {
    const approve = issue(opts.actions, ctx, SKILL_ACTION_APPROVE, { draftId: result.draft.id });
    const reject = issue(opts.actions, ctx, SKILL_ACTION_REJECT, { draftId: result.draft.id });
    const buttons = approve && reject ? [[{ text: "✅ 批准", data: approve }, { text: "❌ 拒绝", data: reject }]] : undefined;
    await notify(ctx, draftHtml(result.draft), buttons);
    return;
  }
  if (result.action !== "update" || result.previousRevisionId === null || sameRevision(result)) return;
  const revert = issue(opts.actions, ctx, SKILL_ACTION_REVERT, { skillId: result.skill.id, revisionId: result.previousRevisionId });
  if (!revert) return;
  await notify(
    ctx,
    `🧠 已更新技能 <code>${escapeHtml(result.skill.id)}</code>（${escapeHtml(result.skill.name)}）。如不合适可一键回滚到上一版本。`,
    [[{ text: "↩️ 回滚", data: revert }]],
  );
}

function run(opts: SkillToolsOptions, ctx: ToolContext, proposal: Parameters<SkillTarget["proposeOrApply"]>[0]) {
  try {
    return opts.skills.proposeOrApply(proposal);
  } catch (err) {
    if (err instanceof SkillError) throw new ToolError(err.message);
    throw err;
  }
}

/** `skill_create` and `skill_update`; owners only, in private chats and groups. */
export function createSkillTools(opts: SkillToolsOptions): ToolSpec[] {
  const ownerOnly = { anyOf: ["system"] as const, scopes: ["dm", "chat"] as const, phase: 1 as const, visible: (ctx: ToolContext) => ctx.caller.isOwner };
  const create = defineTool({
    ...ownerOnly,
    name: "skill_create",
    description:
      "（仅主人）把主人教给你的做法沉淀为一个新的 SKILL.md 技能。只在主人明确要求记住某个流程/做法，或你确认这是可复用的多步骤方法时使用。" +
      "按设置直接生效或存为待审批草稿。技能只是说明文字，不会改变任何权限。",
    schema: z.object({
      id: skillIdSchema.optional().describe("技能 id（小写字母、数字、连字符）；省略时由 name 生成"),
      content: contentSchema,
      scopes: scopesSchema,
      reason: reasonSchema,
    }),
    execute: async (args, ctx) => {
      const mode = opts.learningMode();
      const result = run(opts, ctx, {
        skillId: args.id, content: args.content, scopes: args.scopes, reason: args.reason, source: "agent", mode, expect: "create",
      });
      await afterProposal(opts, ctx, result);
      return summary(result, mode);
    },
  });
  const update = defineTool({
    ...ownerOnly,
    name: "skill_update",
    description:
      "（仅主人）修改一个已有技能的 SKILL.md 全文或作用域，例如主人纠正了某个技能的做法。content 必须是修改后的完整文件。" +
      "按设置直接生效（可回滚）或存为待审批草稿。",
    schema: z.object({
      id: skillIdSchema.describe("要修改的技能 id"),
      content: contentSchema.optional(),
      scopes: scopesSchema,
      reason: reasonSchema,
    }).refine((args) => args.content !== undefined || args.scopes !== undefined, "content 和 scopes 至少提供一个"),
    execute: async (args, ctx) => {
      const mode = opts.learningMode();
      const result = run(opts, ctx, {
        skillId: args.id, content: args.content, scopes: args.scopes, reason: args.reason, source: "agent", mode, expect: "update",
      });
      await afterProposal(opts, ctx, result);
      return summary(result, mode);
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
  port: Pick<ActionPort, "sendHtml">,
  log?: Pick<Logger, "warn">,
): () => void {
  const reply = (scopeKey: string, html: string) =>
    port.sendHtml(scopeKey, html, { record: false }).then(() => undefined, (err: unknown) => log?.warn("skill action reply failed", { err }));
  const guarded = async (scopeKey: string, fn: () => string) => {
    let html: string;
    try {
      html = fn();
    } catch (err) {
      if (!(err instanceof SkillError)) throw err;
      html = `⚠️ ${escapeHtml(err.message)}`;
    }
    await reply(scopeKey, html);
  };
  const draftId = (payload: unknown) => z.object({ draftId: z.string().min(1).max(64) }).parse(payload).draftId;
  const disposers = [
    actions.registerKind(SKILL_ACTION_APPROVE, ({ scope, payload }) => guarded(scope.key, () => {
      const { skill } = skills.approveDraft(draftId(payload));
      return `✅ 已批准，技能 <code>${escapeHtml(skill.id)}</code>（${escapeHtml(skill.name)}）已生效。`;
    })),
    actions.registerKind(SKILL_ACTION_REJECT, ({ scope, payload }) => guarded(scope.key, () => {
      const draft = skills.rejectDraft(draftId(payload));
      return `❌ 已拒绝技能 <code>${escapeHtml(draft.skillId)}</code> 的草稿。`;
    })),
    actions.registerKind(SKILL_ACTION_REVERT, ({ scope, payload }) => guarded(scope.key, () => {
      const target = z.object({ skillId: skillIdSchema, revisionId: z.number().int().positive() }).parse(payload);
      const { skill } = skills.rollback(target.skillId, target.revisionId);
      return `↩️ 技能 <code>${escapeHtml(skill.id)}</code> 已回滚到修订 #${target.revisionId}。`;
    })),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
