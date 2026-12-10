import { z } from "zod";
import { defineTool, ToolError } from "./types";

const ACCESS = { anyOf: ["chat", "task", "system"], scopes: ["dm", "chat"], phase: 1 } as const;

const spawnBackgroundTask = defineTool({
  name: "spawn_background_task",
  description: "Hand slow multi-step work to a separate background task. The instruction must carry the context it needs; the task is bound by the current speaker's permissions and replies in this conversation when done. Returns the task ID at once.",
  schema: z.object({
    title: z.string().trim().min(1).max(120),
    instruction: z.string().trim().min(1).max(8_000),
    timeoutSec: z.number().int().optional().describe("Default 600 seconds; adjustable between 30 and 1800 seconds"),
  }),
  ...ACCESS,
  // Starting one needs `task`, `code` or ownership (`system`): the same rule the runtime snapshot tells the model.
  anyOf: ["task", "code", "system"],
  // A scheduled job has its own frozen tool allowlist. It cannot delegate around that boundary.
  visible: (ctx) => !!ctx.services.background && !ctx.job && !ctx.backgroundTaskId,
  async execute(args, ctx) {
    const taskId = ctx.services.background!.spawn(args, ctx);
    return { taskId, status: "running", message: `Background task ${taskId} started; it will reply here when done.` };
  },
});

const manageBackgroundTask = defineTool({
  name: "manage_background_task",
  description: "List background tasks, view their status and progress, or cancel an unfinished one. Regular members can manage only this conversation's tasks; the owner can manage them across conversations.",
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
    if (!id) throw new ToolError("Provide the background task ID (task_id).");
    const task = manager.get(id, scopeKey);
    if (!task) throw new ToolError("Background task not found.");
    if (action === "status") {
      // The instruction and the step log can carry what the starter's own tools returned (a turn handed
      // over at its soft deadline passes its tool work on): only the starter and an owner read them.
      if (ctx.caller.isOwner || (task.caller.id !== null && task.caller.id === ctx.caller.id)) return task;
      const { prompt: _prompt, steps: _steps, ...shared } = task;
      return shared;
    }
    if (!manager.cancel(id, scopeKey)) throw new ToolError("This background task has already finished.");
    return { taskId: id, status: "cancelled" };
  },
});

export const BACKGROUND_TOOLS = [spawnBackgroundTask, manageBackgroundTask] as const;
