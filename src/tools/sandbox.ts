import { z } from "zod";
import { SANDBOX_TIMEOUT_MAX_SEC, SANDBOX_TIMEOUT_MIN_SEC, SandboxError, type SandboxRunner } from "../sandbox/runner";
import { defineTool, type ToolContext, ToolError } from "./types";

/**
 * Owner-only sandbox tools (v0.4.2). Offered exactly like the `sys_*` tools
 * (`system` capability, owner's private chat) and only while the runtime
 * setting `sandboxEnabled` is on. `ToolExecutor` re-checks this visibility
 * before every call, and the runner refuses again when the sandbox is off.
 */
export const SANDBOX_TOOL_NAMES = ["sandbox_exec", "sandbox_read_file", "sandbox_write_file", "sandbox_list_files"] as const;

const OWNER_DM = { anyOf: ["system"], scopes: ["dm"], ownerDmOnly: true, phase: 1 } as const;

async function guarded<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SandboxError) throw new ToolError(err.message);
    const code = (err as { code?: string }).code;
    if (code === "ENOENT" || code === "EACCES" || code === "EISDIR" || code === "ENOTDIR" || code === "EEXIST") {
      throw new ToolError(`Sandbox file operation failed (${code}).`);
    }
    throw err;
  }
}

export function createSandboxTools(runner: SandboxRunner) {
  const visible = (ctx: ToolContext) => runner.enabled && ctx.caller.isOwner && ctx.caller.caps.has("system");
  const relPath = z.string().trim().min(1).max(1024);
  return [
    defineTool({
      name: "sandbox_exec",
      description:
        "在主人的沙盒工作区（<DATA_DIR>/sandbox）里执行一条 shell 命令（/bin/sh -c），返回退出码、stdout 和 stderr。环境变量是干净的最小集合，输出有长度上限并会打码敏感信息。cwd 是相对于工作区的目录。可用 git、curl、jq 等常见命令行工具。",
      schema: z.object({
        command: z.string().min(1).max(8000),
        cwd: relPath.optional().describe("相对于工作区的工作目录，默认工作区根目录"),
        timeoutSec: z.number().int().min(SANDBOX_TIMEOUT_MIN_SEC).max(SANDBOX_TIMEOUT_MAX_SEC).optional().describe("超时秒数，默认使用后台设置"),
      }),
      ...OWNER_DM,
      visible,
      execute: (args) => guarded(() => runner.exec(args.command, { cwd: args.cwd, timeoutSec: args.timeoutSec })),
    }),
    defineTool({
      name: "sandbox_read_file",
      description: "读取沙盒工作区里的一个文本文件（UTF-8，最多 64 KiB，敏感信息会打码）。path 相对于工作区。",
      schema: z.object({ path: relPath }),
      ...OWNER_DM,
      visible,
      execute: (args) => guarded(() => runner.readFile(args.path)),
    }),
    defineTool({
      name: "sandbox_write_file",
      description: "在沙盒工作区里写入一个文本文件（UTF-8，覆盖已有内容，最多 512 KiB），会自动创建上级目录。path 相对于工作区。",
      schema: z.object({ path: relPath, content: z.string().max(512 * 1024) }),
      ...OWNER_DM,
      visible,
      execute: (args) => guarded(() => runner.writeFile(args.path, args.content)),
    }),
    defineTool({
      name: "sandbox_list_files",
      description: "列出沙盒工作区里某个目录下的文件和子目录（类型和大小）。path 相对于工作区，默认根目录。",
      schema: z.object({ path: relPath.optional() }),
      ...OWNER_DM,
      visible,
      execute: (args) => guarded(() => runner.listFiles(args.path ?? ".")),
    }),
  ];
}
