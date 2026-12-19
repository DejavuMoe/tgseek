import type { Logger } from "../logger";
import { ACL_TOOLS } from "./acl";
import { modRequest } from "./approvals";
import { BACKGROUND_TOOLS } from "./background";
import { CHAT_TOOLS } from "./chats";
import { ToolExecutor, type AnyToolSpec } from "./executor";
import { GOAL_TOOLS } from "./goals";
import { JOB_TOOLS } from "./jobs";
import { MEDIA_TOOLS } from "./media";
import { KB_TOOLS } from "./kb";
import { MEMORY_TOOLS } from "./memory";
import { MOD_TOOLS } from "./mod";
import { SEARCH_TOOLS } from "./search";
import { SELF_TOOLS } from "./self";
import { SESSION_TOOLS } from "./sessions";
export { createSkillTools, registerSkillActions } from "./skills";
import { SYSTEM_TOOLS } from "./system";
import { TASK_TOOLS } from "./tasks";

export const ALL_TOOLS: readonly AnyToolSpec[] = [
  ...MOD_TOOLS,
  modRequest,
  ...SELF_TOOLS,
  ...ACL_TOOLS,
  ...MEMORY_TOOLS,
  ...KB_TOOLS,
  ...SYSTEM_TOOLS,
  ...TASK_TOOLS,
  ...SEARCH_TOOLS,
  ...JOB_TOOLS,
  ...CHAT_TOOLS,
  ...SESSION_TOOLS,
  ...MEDIA_TOOLS,
  ...BACKGROUND_TOOLS,
  ...GOAL_TOOLS,
];

export function createToolExecutor(log: Logger): ToolExecutor {
  return new ToolExecutor(ALL_TOOLS, log);
}
