import type { Logger } from "../logger";
import { ACL_TOOLS } from "./acl";
import { ToolExecutor, type AnyToolSpec } from "./executor";
import { MEMORY_TOOLS } from "./memory";
import { MOD_TOOLS } from "./mod";
import { RESERVED_TOOLS } from "./reserved";
import { SYSTEM_TOOLS } from "./system";

export const ALL_TOOLS: readonly AnyToolSpec[] = [
  ...MOD_TOOLS,
  ...ACL_TOOLS,
  ...MEMORY_TOOLS,
  ...SYSTEM_TOOLS,
  ...RESERVED_TOOLS,
];

export function createToolExecutor(log: Logger): ToolExecutor {
  return new ToolExecutor(ALL_TOOLS, log);
}
