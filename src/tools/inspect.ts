import { z } from "zod";
import { APP_REVISION, APP_VERSION } from "../config";
import { chatAccess } from "../auth/chat-access";
import { withLiveChannelStates, type LiveChannelHealth } from "../channels/manager";
import type { RegistryHealth } from "../channels/registry";
import { collectHealthHints, cooldownEntries } from "../features/health";
import { anyRuleOn, readGroupRules } from "../features/group-rules";
import { chatLocale } from "../i18n";
import type { RuntimeSandboxSnapshot } from "../agent/runtime-snapshot";
import { MULTIMODAL_SLOTS } from "../db/repo/providers";
import { mediaSlotState } from "../llm/media";
import { redact } from "../logger";
import type { ToolExecutor } from "./executor";
import { CORE_GROUP, TOOL_GROUPS, toolGroupOf, WITHHELD_LABELS } from "./groups";
import { defineTool, holdsTool, type ToolContext } from "./types";

/**
 * `context_inspect`: the assistant looks at its own situation in the conversation a request came from (where it
 * is, who is asking and what that person holds, which tools are offered or withheld here, the model, search,
 * skills, plugins and sandbox that apply). Read only. Everything is taken from the trusted context and the
 * services, never from model output, and nothing from another conversation, a key, an address or a vault value
 * is in the result. The `system` block (version, channel states, model slots, cooldowns, health hints) is for an
 * owner in their own direct chat only: the same reach as `sys_status`.
 */

export const INSPECT_SECTIONS = ["all", "conversation", "capabilities", "tools", "runtime", "system"] as const;
export type InspectSection = (typeof INSPECT_SECTIONS)[number];

/** Tool names listed per group and error text kept per channel, so one answer stays small. */
const NAMES_PER_GROUP = 30;
const ERROR_CHARS = 200;

export interface ContextInspectDeps {
  /** The registry the tool list of a caller is read from (visibility, withheld kinds, owner-only tools). */
  executor: Pick<ToolExecutor, "visibleSpecs" | "specs" | "withheld" | "unavailableKinds">;
  /** The skills enabled in a conversation (`SkillManager.activeFor`). */
  skills: { activeFor(scopeKey: string): ReadonlyArray<{ id: string }> };
  /** What the sandbox is for this caller (`wiring.ts` `sandboxSnapshot`): availability, tier and limits. */
  sandbox: (ctx: ToolContext) => RuntimeSandboxSnapshot;
}

const DM_ONLY_NOTE = "The system section is available only to an owner in their own direct chat.";

function conversationOf(ctx: ToolContext) {
  const { repos } = ctx.services;
  const scopeKey = ctx.scope.key;
  const chat = repos.settings.getChat(scopeKey);
  const group = ctx.scope.type === "chat";
  const rulesJson = group ? repos.moderation?.rulesJson(scopeKey) : null;
  return {
    scopeKey,
    platform: chat?.platform ?? ctx.scope.instanceId,
    chatType: ctx.scope.type,
    locale: chatLocale(repos.settings, scopeKey),
    ...(group
      ? {
          spamReview: chat?.spamReview ?? "off",
          wakeMode: chat?.engagement ?? "follow",
          accessLevel: chatAccess(repos.acl, scopeKey),
          selfServiceEnabled: Boolean(chat && (chat.selfMuteMaxSec > 0 || chat.selfKick || chat.selfDeleteMaxMin > 0 || chat.selfRemind)),
          selfService: chat
            ? { mute: chat.selfMuteMaxSec > 0, kick: chat.selfKick, delete: chat.selfDeleteMaxMin > 0, remind: chat.selfRemind }
            : { mute: false, kick: false, delete: false, remind: false },
        }
      : {}),
    groupRulesActive: Boolean(rulesJson && rulesJson !== "{}" && anyRuleOn(readGroupRules(rulesJson))),
  };
}

function callerOf(ctx: ToolContext) {
  const grants = Object.fromEntries(Object.entries(ctx.caller.tools ?? {}).map(([cap, names]) => [cap, [...(names ?? [])].sort()]));
  return {
    id: ctx.caller.id,
    isOwner: ctx.caller.isOwner,
    capabilities: [...ctx.caller.caps].sort(),
    ...(Object.keys(grants).length ? { limitedToolGrants: grants } : {}),
  };
}

function toolsOf(ctx: ToolContext, deps: ContextInspectDeps) {
  const visible = deps.executor.visibleSpecs(ctx);
  const groups: Record<string, string[]> = {};
  const pluginTools: string[] = [];
  for (const spec of visible) {
    const group = toolGroupOf(spec);
    if (group.includes(":")) pluginTools.push(spec.name);
    const list = (groups[group] ??= []);
    if (list.length < NAMES_PER_GROUP) list.push(spec.name);
  }
  const order = (group: string) => (TOOL_GROUPS as readonly string[]).indexOf(group);
  const ordered = Object.fromEntries(
    Object.entries(groups).sort(([a], [b]) => (order(a) < 0 ? 99 : order(a)) - (order(b) < 0 ? 99 : order(b)) || a.localeCompare(b)),
  );
  const withheld = deps.executor.withheld(ctx, visible);
  const unavailable = deps.executor.unavailableKinds(ctx, visible);
  // The owner asking in a group: the tools that exist only in their own direct chat, so they are told to ask there.
  const ownerDmOnlyTools = ctx.caller.isOwner && !ctx.isOwnerDm
    ? deps.executor.specs().filter((spec) => spec.ownerDmOnly && holdsTool(ctx.caller, spec.name, spec.anyOf)).map((spec) => spec.name).sort()
    : undefined;
  return {
    offered: visible.length,
    groups: ordered,
    ...(pluginTools.length ? { pluginAndChannelTools: pluginTools.sort() } : {}),
    withheld: withheld.map((kind) => ({ kind, what: WITHHELD_LABELS[kind], reason: "the current user does not hold the permission here" })),
    unavailable: unavailable.map((kind) => ({ kind, what: WITHHELD_LABELS[kind], reason: "permitted, but switched off or not set up in this conversation" })),
    ...(ownerDmOnlyTools?.length
      ? { ownerDmOnlyTools, ownerDmOnlyNote: "These tools work only in the owner's own direct chat. Ask the owner to send the request there instead of trying a workaround here." }
      : {}),
    note: `Groups other than ${CORE_GROUP} may need tool_load before their tools can be called.`,
  };
}

function runtimeOf(ctx: ToolContext, deps: ContextInspectDeps) {
  const { repos, search, llm } = ctx.services;
  const chat = repos.settings.getChat(ctx.scope.key);
  const slot = repos.providers.getSlot("chat");
  const model = chat?.modelOverride ?? (slot ? { providerId: slot.providerId, modelId: slot.modelId } : null);
  const status = search?.status?.();
  const sandbox = deps.sandbox(ctx);
  // Plugins with a tool here, and plugins switched on for this conversation (a command-only or observer plugin has none).
  const enabledPlugins = new Set<string>();
  const { enabledPluginsFor } = ctx.services;
  if (enabledPluginsFor) {
    // The host's own answer: active plugins only, with the default-on ones the scope table does not list.
    for (const id of enabledPluginsFor(ctx.scope.key)) enabledPlugins.add(id);
  } else {
    for (const row of repos.pluginScopes?.all() ?? []) if (row.enabled && row.scopeKey === ctx.scope.key) enabledPlugins.add(row.pluginId);
  }
  for (const spec of deps.executor.visibleSpecs(ctx)) {
    const group = toolGroupOf(spec);
    if (group.startsWith("plugin:")) enabledPlugins.add(group.slice("plugin:".length));
  }
  return {
    model: model ? `${model.providerId}/${model.modelId}` : null,
    modelSource: chat?.modelOverride ? "conversation" : slot ? "chat slot" : "none",
    reasoningEffort: chat?.reasoningEffort ?? slot?.reasoningEffort ?? null,
    search: status
      ? { available: status.provider !== null, mode: status.mode, ...(status.provider ? { provider: status.provider } : {}), ...(status.problem ? { problem: status.problem } : {}) }
      : { available: false, mode: "unknown" },
    // The optional model slots: whether each can serve now, and the code of why not.
    // Which model serves a slot, and that it is resting, is for the owner; everyone else learns only whether it works.
    mediaSlots: Object.fromEntries(MULTIMODAL_SLOTS.map((name) => {
      const state = mediaSlotState(name, { providers: repos.providers, cooldowns: () => llm.cooldowns?.() ?? [] });
      if (ctx.caller.isOwner) return [name, state];
      return [name, { available: state.available }];
    })),
    enabledSkills: deps.skills.activeFor(ctx.scope.key).map((skill) => skill.id).sort(),
    enabledPlugins: [...enabledPlugins].sort(),
    sandbox: {
      available: sandbox.available,
      tier: !sandbox.available ? "off" : sandbox.isOwner ? "owner" : "member",
      ...(sandbox.available
        ? {
            networkAllowed: sandbox.networkAllowed,
            timeoutMaxSec: sandbox.timeoutMaxSec,
            ...(sandbox.limits ? { limits: sandbox.limits } : {}),
            ...(sandbox.toolbox ? { toolbox: { usedBytes: sandbox.toolbox.totalBytes, maxBytes: sandbox.toolbox.maxBytes, count: sandbox.toolbox.count } } : {}),
          }
        : {}),
    },
  };
}

function channelsOf(ctx: ToolContext): Array<{ instanceId: string; platform: string; state: string; error?: string }> {
  const { repos, runtimeInfo } = ctx.services;
  const rows = repos.channels.list();
  const health: RegistryHealth = runtimeInfo?.channels() ?? {
    ok: false, running: 0, total: rows.length,
    channels: rows.map((row) => ({ instanceId: row.id, platform: row.platform, running: false })),
  };
  return withLiveChannelStates(health, rows).channels.map((channel: LiveChannelHealth) => {
    const row = rows.find((r) => r.id === channel.instanceId);
    const raw = typeof row?.status.error === "string" && row.status.error ? row.status.error : channel.lastError;
    return {
      instanceId: channel.instanceId,
      platform: channel.platform,
      state: channel.state ?? (channel.running ? "running" : "stopped"),
      ...(raw ? { error: redact(raw).slice(0, ERROR_CHARS) } : {}),
    };
  });
}

function systemOf(ctx: ToolContext) {
  const { repos, runtimeInfo, llm, search } = ctx.services;
  const now = Date.now();
  const startedAt = runtimeInfo?.startedAt ?? Math.round(now - process.uptime() * 1000);
  const resting = (llm.cooldowns?.() ?? []).filter((c) => c.until > now);
  const targets = new Set(resting.map((c) => c.target));
  return {
    version: APP_VERSION,
    revision: APP_REVISION,
    uptimeSec: Math.max(0, Math.floor((now - startedAt) / 1000)),
    channels: channelsOf(ctx),
    slots: repos.providers.listSlots().map((s) => ({ slot: s.slot, model: `${s.providerId}/${s.modelId}`, cooling: targets.has(`${s.providerId}/${s.modelId}`) })),
    activeCooldowns: resting.length,
    healthHintCount: collectHealthHints({
      repos, search, cooldowns: () => cooldownEntries(resting),
      pluginUpdates: ctx.services.pluginUpdates,
      ...(runtimeInfo ? { channelRunning: (id: string) => runtimeInfo.channels().channels.some((c) => c.instanceId === id) } : {}),
    }).hints.length,
  };
}

export function createContextInspectTool(deps: ContextInspectDeps) {
  return defineTool({
    name: "context_inspect",
    activity: "read",
    readOnly: true,
    description:
      "Look at your own situation in this conversation, read only: where you are (chat type, language, who may talk to you, whether self-service and group rules are on), who is asking and what permissions they hold, which tools you are offered or withheld here (and, for an owner asking in a group, which tools work only in their direct chat), the model, search, skills, plugins and sandbox that apply here. Use it before telling someone that you cannot do something or do not know what you can do. section picks one part (conversation, capabilities, tools, runtime); system (version, channel states, model slots, cooldowns, health hints) is for an owner in their own direct chat only; all (default) returns everything the caller may see. It shows only this conversation and never keys, addresses or other chats.",
    schema: z.object({
      section: z.enum(INSPECT_SECTIONS).default("all").describe("Which part to return; all by default"),
    }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    phase: 1,
    async execute({ section }, ctx) {
      const all = section === "all";
      const out: Record<string, unknown> = { section };
      if (all || section === "conversation") out.conversation = conversationOf(ctx);
      if (all || section === "capabilities") out.caller = callerOf(ctx);
      if (all || section === "tools") out.tools = toolsOf(ctx, deps);
      if (all || section === "runtime") out.runtime = runtimeOf(ctx, deps);
      if (all || section === "system") {
        if (ctx.isOwnerDm && ctx.caller.isOwner) out.system = systemOf(ctx);
        else if (section === "system") out.note = DM_ONLY_NOTE;
      }
      return out;
    },
  });
}
