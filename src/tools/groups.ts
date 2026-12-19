import { z } from "zod";
import { CAPABILITIES } from "../scope";
import { defineTool, ToolError, type ToolSpec, type ToolSurface } from "./types";

/**
 * Tool groups. A turn with many tools starts with the `core` group and
 * a catalog of the others; the model attaches a group with `tool_load` when it
 * needs one. Grouping decides only what is sent with a request: who may call a
 * tool is decided before it (capabilities, scopes, `visible`) and again when
 * the tool runs, so a group never lists a tool its caller may not use.
 */
export const CORE_GROUP = "core";

/** The core's own groups, in the order they are attached and listed. */
export const TOOL_GROUPS = ["core", "memory", "knowledge", "moderation", "admin", "automation", "history", "media", "sandbox"] as const;
export type CoreToolGroup = (typeof TOOL_GROUPS)[number];

export const TOOL_LOAD = "tool_load";

/** While a caller's tools number at most this, all of them are attached and nothing is deferred. */
export const DEFER_ABOVE = 24;
/** A lane's attached groups are forgotten after this long without a turn. */
export const LANE_GROUPS_IDLE_MS = 30 * 60_000;
/** Lanes remembered at once; the one used longest ago goes first. */
export const MAX_SURFACE_LANES = 2_000;
/** Tool names listed per group in the catalog. */
const CATALOG_NAMES = 40;

/** What each deferred group is for, as the catalog tells the model. */
const GROUP_NOTES: Record<Exclude<CoreToolGroup, "core">, string> = {
  memory: "list, correct or delete saved memories and session records",
  knowledge: "browse, read, write, import and share knowledge-base documents",
  moderation: "mute, kick, ban, delete or pin messages, join verification, the group's settings",
  admin: "model providers, the persona, runtime settings, secrets, access rules, skills, plugins",
  automation: "scheduled jobs, goals, background tasks, digests, posts to a channel",
  history: "look up chats, query or export stored message history",
  media: "polls, image, speech, music and video generation, the images of a web page",
  sandbox: "run commands and work with files in the sandbox",
};

const BY_NAME: Readonly<Record<string, CoreToolGroup>> = {
  access_report: "core",
  context_inspect: "core",
  memory_save: "core",
  memory_search: "core",
  memory_profile: "core",
  web_search: "core",
  web_fetch_clean: "core",
  kb_search: "core",
  chat_history_search: "core",
  session_search: "core",
  skill_read: "core",
  spawn_background_task: "core",
  schedule_followup: "core",
  chat_react: "core",
  user_resolve: "core",
  // A member asking the moderators (AD-6): one call away, and offered only where a group switched it on.
  mod_request: "core",
  [TOOL_LOAD]: "core",
  memory_list: "memory",
  memory_update: "memory",
  memory_delete: "memory",
  session_forget: "memory",
  kb_list: "knowledge",
  kb_read: "knowledge",
  kb_write: "knowledge",
  kb_import: "knowledge",
  kb_share: "knowledge",
  skill_create: "admin",
  skill_update: "admin",
  plugin_scope: "admin",
  job_manage: "automation",
  goal_manage: "automation",
  manage_background_task: "automation",
  digest_generate: "automation",
  channel_publish: "automation",
  chat_lookup: "history",
  chat_history_query: "history",
  chat_history_export: "history",
  chat_send_poll: "media",
  media_generate_music: "media",
  media_generate_video: "media",
  media_generate_image: "media",
  media_generate_speech: "media",
  web_inspect_images: "media",
};

const BY_PREFIX: ReadonlyArray<readonly [string, CoreToolGroup]> = [
  // What a member does to themselves is one call away: these are few and switched on per group.
  ["self_", "core"],
  ["mod_", "moderation"],
  ["sys_", "admin"],
  ["acl_", "admin"],
  ["sandbox_", "sandbox"],
];

/** The tools a member uses on themselves, each behind its own switch of the group. */
export const SELF_SERVICE_KINDS = ["self_mute", "self_kick", "self_delete", "self_remind"] as const;
export type SelfServiceKind = (typeof SELF_SERVICE_KINDS)[number];

/**
 * Kinds of action a prompt names when the speaker is offered none of it here: a tool group, or
 * one self-service tool. A fixed list: the prompt never lists the tools or the rules behind it.
 */
export const WITHHELD_KINDS = ["moderation", ...SELF_SERVICE_KINDS, "automation", "admin", "web_search", "sandbox"] as const;
export type WithheldKind = (typeof WITHHELD_KINDS)[number];

export const WITHHELD_LABELS: Record<WithheldKind, string> = {
  moderation: "moderating other members (muting, removing or banning them, deleting their messages, pinning, this group's settings)",
  self_mute: "muting the speaker at their own request",
  self_kick: "removing the speaker from the group at their own request",
  self_delete: "deleting the speaker's own messages or your answers to them",
  self_remind: "setting a reminder for the speaker",
  automation: "scheduled jobs, goals and digests",
  admin: "access rules and the service's settings",
  web_search: "searching the public web",
  sandbox: "running commands or working with files in the sandbox",
};

/** Self-service tools that act on a member or on messages (a reminder does neither). */
const SELF_ACTING: readonly string[] = ["self_mute", "self_kick", "self_delete"];

/**
 * Whether a tool could mute, remove or ban a member or delete messages: a moderation tool, a
 * self-service tool that does, or a tool of a plugin or an MCP server, whose reach the core does not know.
 */
export function mayActOnMembers(spec: Pick<ToolSpec, "name" | "group">): boolean {
  const group = toolGroupOf(spec);
  return spec.name === "mod_restrict" || spec.name === "mod_kick_ban" || spec.name === "mod_delete_batch" || SELF_ACTING.includes(spec.name) || group.includes(":");
}

/** The group a core tool name belongs to, or null when the name is not one the table knows. */
export function knownToolGroup(name: string): CoreToolGroup | null {
  return BY_NAME[name] ?? BY_PREFIX.find(([prefix]) => name.startsWith(prefix))?.[1] ?? null;
}

/**
 * The group of a tool: its own `group` (an MCP server's or a plugin's tools),
 * else the table above. A tool nobody placed stays in `core`: it is never
 * deferred by accident.
 */
export function toolGroupOf(spec: Pick<ToolSpec, "name" | "group">): string {
  return spec.group ?? knownToolGroup(spec.name) ?? CORE_GROUP;
}

/** Sort key: the core's groups in their fixed order, then the others by name. */
export function groupRank(group: string): string {
  const index = (TOOL_GROUPS as readonly string[]).indexOf(group);
  return index >= 0 ? `0${String(index).padStart(2, "0")}` : `1${group}`;
}

export interface DeferredGroup {
  group: string;
  tools: string[];
}

const TOOL_LOAD_DESCRIPTION =
  "Attaches a group of tools to this conversation. To keep requests small, only the most used tools are attached at first; the groups listed below hold everything else the current user may use here. Before you say that something cannot be done, check whether a group below has a tool for it: if one does, load that group and then call the tool. A loaded group stays attached for the rest of this conversation. Loading a group changes nothing by itself.";

/** `tool_load` as the model sees it in one turn: the fixed text and the groups this caller can still attach. */
export function describeToolLoad(deferred: readonly DeferredGroup[]): string {
  const lines = deferred.map(({ group, tools }) => {
    const note = (GROUP_NOTES as Record<string, string | undefined>)[group];
    const names = tools.length > CATALOG_NAMES ? `${tools.slice(0, CATALOG_NAMES).join(", ")} and ${tools.length - CATALOG_NAMES} more` : tools.join(", ");
    return `- ${group}${note ? ` (${note})` : ""}: ${names}`;
  });
  return `${TOOL_LOAD_DESCRIPTION}\nGroups:\n${lines.join("\n")}`;
}

/**
 * The tool that attaches a group. It is offered only in a turn that has
 * deferred groups (`ToolContext.toolSurface`), reads nothing and grants
 * nothing: the groups it can attach are computed from the caller's own
 * visible tools.
 */
export const TOOL_LOAD_SPEC = defineTool({
  name: TOOL_LOAD,
  description: TOOL_LOAD_DESCRIPTION,
  schema: z.object({
    group: z.string().trim().min(1).max(120).describe("A group name from the list in this tool's description."),
  }),
  anyOf: CAPABILITIES,
  scopes: ["dm", "chat", "channel"],
  readOnly: true,
  visible: (ctx) => (ctx.toolSurface?.deferred().length ?? 0) > 0,
  async execute({ group }, ctx) {
    const surface: ToolSurface | undefined = ctx.toolSurface;
    const tools = surface?.load(group);
    if (!surface || !tools) {
      const open = surface?.deferred().map((item) => item.group) ?? [];
      throw new ToolError(
        open.length
          ? `There is no group "${group}" for the current user here. Groups that can be loaded: ${open.join(", ")}.`
          : "Every tool the current user may use here is already attached.",
      );
    }
    return { loaded: group, tools, note: "These tools are attached now. Call the one you need." };
  },
});

// i18n-exempt-begin: words people and models use for each kind of tool
/**
 * Words that point to a group of tools, in the languages the guards know (DU-113). Used only to choose which of the
 * caller's own groups to check after a reply claimed a tool was missing; never to grant or offer anything else.
 */
const TOPIC_WORDS: Readonly<Record<Exclude<CoreToolGroup, "core">, RegExp>> = {
  sandbox: /\b(?:files?|folders?|director(?:y|ies)|commands?|shell|scripts?|terminal|sandbox|workspace|execute|python|bash|\w+\.(?:md|txt|json|csv|log|py|js|ts|sh|ya?ml|html?))\b|文件|目录|文件夹|命令|脚本|沙箱|终端|工作区|执行代码|运行代码|ファイル|コマンド|スクリプト/iu,
  memory: /\b(?:memor(?:y|ies)|remember|forget)\b|记忆|记住|忘记|忘掉|記憶|覚え/iu,
  knowledge: /\b(?:knowledge[- ]base|documents?|docs)\b|知识库|文档|ナレッジ|ドキュメント/iu,
  moderation: /\b(?:mute|ban|kick|pin|unpin|delete (?:the |his |her |their )?messages?)\b|禁言|封禁|踢出|移出|置顶|删除消息|撤回|ミュート|キック|BAN/iu,
  admin: /\b(?:settings?|persona|providers?|plugins?|skills?|access rules?)\b|设置|人设|插件|技能|权限规则|設定|プラグイン/iu,
  automation: /\b(?:schedul\w*|cron|jobs?|reminders?|goals?|background tasks?|digest|publish|post (?:it )?to (?:the )?channel)\b|定时|计划任务|提醒|目标|后台任务|摘要|日报|早报|发布|频道|スケジュール|リマインダー/iu,
  history: /\b(?:chat history|message history|chat logs?|export)\b|聊天记录|历史记录|消息记录|导出|履歴/iu,
  media: /\b(?:images?|pictures?|photos?|draw|polls?|voice|speech|audio|music|songs?|videos?|clips?)\b|图片|图像|画一?张|投票|音乐|歌曲|作曲|视频|影片|语音|朗读|画像|音声/iu,
};
// i18n-exempt-end

/**
 * The groups among `groups` that `text` is about: a core group by its words, a plugin's or MCP server's group
 * (`plugin:<id>`, `mcp:<id>`) by its id.
 */
export function groupsForTopic(text: string, groups: readonly string[]): string[] {
  const lower = text.toLowerCase();
  return groups.filter((group) => {
    if (group === CORE_GROUP) return false;
    const words = (TOPIC_WORDS as Record<string, RegExp | undefined>)[group];
    if (words) return words.test(text);
    const id = group.includes(":") ? group.slice(group.indexOf(":") + 1) : group;
    return id.length >= 3 && lower.includes(id.toLowerCase());
  });
}

/** The one correction a turn gets when its reply said a tool was missing that the caller has here (DU-113). */
export function denialCorrectionNotice(tools: readonly string[]): string {
  const names = tools.slice(0, CATALOG_NAMES).join(", ");
  return `[system check] Your last reply says you have no tool or permission for this. The system checked: the current user may use these tools here, and they are attached now: ${names}. If one of them does what was asked, call it now and finish the request. If none of them fits, give your answer again without claiming a tool is missing.`;
}
