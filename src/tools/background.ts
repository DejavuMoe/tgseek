import { z } from "zod";
import { defineTool, ToolError } from "./types";

const ACCESS = { anyOf: ["chat", "task", "system"], scopes: ["dm", "chat"], phase: 1 } as const;

const spawnBackgroundTask = defineTool({
  name: "spawn_background_task",
  description: "把耗时的多步工作交给独立后台任务。指令需包含必要背景；任务受当前发言者的权限约束，完成后会回复原会话。立即回报任务 ID。",
  schema: z.object({
    title: z.string().trim().min(1).max(120),
    instruction: z.string().trim().min(1).max(8_000),
    timeoutSec: z.number().int().optional().describe("默认 600 秒，可在 30 至 1800 秒之间调整"),
  }),
  ...ACCESS,
  // A scheduled job has its own frozen tool allowlist. It cannot delegate around that boundary.
  visible: (ctx) => !!ctx.services.background && !ctx.job && !ctx.backgroundTaskId,
  async execute(args, ctx) {
    const taskId = ctx.services.background!.spawn(args, ctx);
    return { taskId, status: "running", message: `后台任务 ${taskId} 已启动，完成后会在这里回复。` };
  },
});

const manageBackgroundTask = defineTool({
  name: "manage_background_task",
  description: "列出或查看后台任务的状态和进度，或取消未完成的任务。普通成员只能管理当前会话的任务；主人可以跨会话管理。",
  schema: z.object({
    action: z.enum(["list", "status", "cancel"]),
    task_id: z.string().regex(/^bg_[0-9a-f]{8}$/).optional(),
  }),
  ...ACCESS,
  maxResultChars: 32_000,
  visible: (ctx) => !!ctx.services.background,
  async execute({ action, task_id: id }, ctx) {
    const manager = ctx.services.background!;
    const scopeKey = ctx.caller.isOwner ? undefined : ctx.scope.key;
    if (action === "list") {
      return { tasks: manager.list(scopeKey).map(({ id, status, title }) => ({ id, status, title })) };
    }
    if (!id) throw new ToolError("请提供后台任务 ID（task_id）。");
    const task = manager.get(id, scopeKey);
    if (!task) throw new ToolError("未找到此后台任务。");
    if (action === "status") return task;
    if (!manager.cancel(id, scopeKey)) throw new ToolError("此后台任务已经结束。");
    return { taskId: id, status: "cancelled" };
  },
});

export const BACKGROUND_TOOLS = [spawnBackgroundTask, manageBackgroundTask] as const;
