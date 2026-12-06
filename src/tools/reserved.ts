import { z } from "zod";
import { JOB_KINDS } from "../db/repo/jobs";
import { defineTool, ToolError } from "./types";

/**
 * Phase 2/3 tool contracts (§8.1). They are registered with the executor so
 * names and schemas are fixed now, but `phase > 1` keeps them out of every
 * model request until their implementations land.
 */

const notYet = async (): Promise<never> => {
  throw new ToolError("该功能将在后续版本启用。");
};

export const digestGenerate = defineTool({
  name: "digest_generate",
  description: "按时间跨度汇总指定群聊或频道的富文本日报/周报。",
  schema: z.object({
    targetChatId: z.number().int().optional().describe("仅主人可指定其他会话；默认当前会话"),
    period: z.enum(["day", "week"]).default("day"),
  }),
  anyOf: ["task", "system"],
  scopes: ["chat", "channel", "dm"],
  phase: 2,
  execute: notYet,
});

export const channelPublish = defineTool({
  name: "channel_publish",
  description: "以 Telegram HTML 格式向已授权频道发帖，可控制链接预览卡片。",
  schema: z.object({
    channelId: z.number().int(),
    html: z.string().min(1).max(16_000),
    linkPreview: z
      .object({
        disabled: z.boolean().optional(),
        url: z.url().optional(),
        preferLargeMedia: z.boolean().optional(),
        showAboveText: z.boolean().optional(),
      })
      .optional(),
  }),
  anyOf: ["task", "system"],
  scopes: ["channel", "dm"],
  phase: 2,
  execute: notYet,
});

export const webFetchClean = defineTool({
  name: "web_fetch_clean",
  description: "抓取 RSS 或网页正文并清洗（禁止访问内网地址，响应上限 2MB）。",
  schema: z.object({ url: z.url({ protocol: /^https?$/ }), mode: z.enum(["article", "rss"]).default("article") }),
  anyOf: ["task", "system"],
  scopes: ["chat", "channel", "dm"],
  phase: 2,
  execute: notYet,
});

export const jobManage = defineTool({
  name: "job_manage",
  description: "创建、列出、暂停、恢复或删除持久化定时任务。",
  schema: z.object({
    action: z.enum(["create", "list", "pause", "resume", "delete"]),
    jobId: z.string().optional(),
    jobKind: z.enum(JOB_KINDS).optional(),
    cronExpr: z.string().optional(),
    runAt: z.string().optional().describe("ISO 8601 时间，一次性任务使用"),
    instruction: z.string().max(2000).optional(),
  }),
  anyOf: ["task", "system"],
  scopes: ["chat", "channel", "dm"],
  phase: 3,
  execute: notYet,
});

export const RESERVED_TOOLS = [digestGenerate, channelPublish, webFetchClean, jobManage];
