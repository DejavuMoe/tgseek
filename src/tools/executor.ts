import { createHash } from "node:crypto";
import type { Context } from "cordis";
import { z } from "zod";
import type { ToolRunOutcome, ToolRunner } from "../llm/agent-loop";
import type { JsonSchemaTool, LlmToolCall } from "../llm/types";
import type { Logger } from "../logger";
import { instanceIdOfScope, type Capability } from "../scope";
import { ChannelToolResult } from "../sdk/contract/channel";
import {
  CORE_GROUP, DEFER_ABOVE, LANE_GROUPS_IDLE_MS, MAX_SURFACE_LANES, SELF_SERVICE_KINDS, TOOL_LOAD, TOOL_LOAD_SPEC, WITHHELD_KINDS,
  denialCorrectionNotice, describeToolLoad, groupRank, groupsForTopic, mayActOnMembers, toolGroupOf, type DeferredGroup, type WithheldKind,
} from "./groups";
import { denialSentences, looksLikeToolDenial } from "../llm/guards";
import { JOB_FINISH_TOOL } from "./job-finish";
import { holdsTool, intersectAccess, ToolError, ToolImageOutput, type ToolActivity, type ToolContext, type ToolRoute, type ToolSpec, type ToolSurface } from "./types";

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry of tool specs
export type AnyToolSpec = ToolSpec<any>;

const MAX_RESULT_CHARS = 6000;

function summarizeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((i) => `${i.path.length ? i.path.join(".") : "(arguments)"}: ${i.message}`)
    .join("; ");
}

function stringifyResult(value: unknown, maxChars = MAX_RESULT_CHARS): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? { ok: true });
  return text.length > maxChars ? `${text.slice(0, maxChars)}…(truncated)` : text;
}

/**
 * Which tools a caller has in one turn or run, and why the others are missing (DU-112): names and reason codes only.
 * `excluded` maps a reason (`scope`, `owner_dm_only`, `permission`, `unavailable` or `unavailable:<code>`,
 * `not_in_job`) to the registered tools it hides.
 */
export interface ToolAvailability {
  /** Attached to the first model request. */
  offered: string[];
  /** Usable by the caller, but waiting in a group for `tool_load`. */
  deferred: DeferredGroup[];
  excluded: Record<string, string[]>;
  /** A job's tool list names these, and no tool by that name is registered now (a plugin or MCP server went away). */
  missing: string[];
}

/** Names kept per reason in a tool record; the rest are counted. */
const EXCLUDED_NAMES_MAX = 60;

// i18n-exempt-begin: patterns matching what models write about their own tools, in each language
const NEG = "(?:cannot|can't|can not|am unable to|'m unable to|am not able to|'m not able to|unable to|don't|do not|didn't|did not|have no|lack|there(?: is|'s) no|without)";
const ZH_NEG = "(?:无法|不能|没法|没办法|没有办法|不具备|不支持|没有权限|无权|没有|无)";
/** A sentence that says something is missing or cannot be done, whether or not `looksLikeToolDenial` knows its wording. */
const NEGATIVE_SENTENCE = new RegExp(`\\b${NEG}\\b|${ZH_NEG}`, "iu");
const NOT_A_DENIAL = /\b(?:found|returned|nothing|no (?:results?|matches))\b|找到|搜到|搜索到|检索到|查到|结果/i;

/**
 * What a reply says when it claims one kind of core tool is missing (DU-113). The core group is never deferred, so these
 * tools are in front of the model: a reply that denies them is wrong whenever the caller is offered one of them and the
 * turn has not used one. Each pattern wants the claim about the capability itself ("I can't search the web"), not a
 * statement about a result ("I searched and found nothing"). Only a trigger: it names tools the caller already has.
 */
const CORE_DENIALS: ReadonlyArray<{
  tools: readonly string[];
  related: readonly string[];
  /** The deferred group holding this kind's other tools: a tool of the kind that ran also silences that group's correction. */
  group?: string;
  claims: readonly RegExp[];
}> = [
  {
    tools: ["web_search"],
    related: ["web_fetch_clean", "web_inspect_images"],
    claims: [
      new RegExp(`\\b${NEG}\\b[^.?!\\n]{0,40}?\\b(?:web[- ]?search|search(?:ing)? (?:the )?(?:web|internet|online)|browse (?:the )?(?:web|internet)|browsing|internet access|access (?:to )?(?:the )?internet|(?:real[- ]time|live) (?:web )?(?:access|search))\\b`, "i"),
      new RegExp(`${ZH_NEG}[^，。！？!?\\n]{0,8}?(?:联网|上网|网络搜索|网页搜索|搜索网络|搜索互联网|搜索网页|在线搜索|网上搜索|实时(?:搜索|联网)|搜索功能|搜索工具)`, "u"),
    ],
  },
  {
    tools: ["memory_search", "memory_save"],
    related: ["memory_profile", "memory_list", "memory_update", "memory_delete", "session_forget", "session_search"],
    group: "memory",
    claims: [
      new RegExp(`\\b${NEG}\\b[^.?!\\n]{0,20}?\\bmemory (?:tools?|features?|systems?|functions?|capabilit(?:y|ies)|access)\\b`, "i"),
      new RegExp(`\\b${NEG}\\b(?: have| use)?(?: any| a| the)?(?: persistent| long-term)? memory\\b(?! (?:of|about|for|on|regarding)\\b)`, "i"),
      new RegExp(`\\b(?:cannot|can't|can not|am unable to|'m unable to|am not able to|'m not able to|unable to|don't|do not) (?:remember|retain|recall|save|store) (?:anything|things|information|facts|details|across|between|previous|past|earlier|prior|from (?:previous|past|earlier|prior)|for (?:later|next time|future))\\b`, "i"),
      new RegExp(`${ZH_NEG}[^，。！？!?\\n]{0,6}?(?:记忆(?:工具|功能|系统|能力)|长期记忆|持久记忆|记住(?:任何|东西|信息|内容|这些|你|对话|跨)|保存(?:记忆|信息|内容))`, "u"),
    ],
  },
  {
    tools: ["kb_search"],
    related: ["kb_list", "kb_read", "kb_write", "kb_import", "kb_share"],
    group: "knowledge",
    claims: [
      new RegExp(`\\b${NEG}\\b[^.?!\\n]{0,30}?\\b(?:access|search|query|read|look (?:in|through|up)|use)\\b[^.?!\\n]{0,12}?\\bknowledge[- ]base\\b`, "i"),
      new RegExp(`\\b(?:no|without|lack) (?:a |any |the )?knowledge[- ]base (?:tool|access|search)`, "i"),
      new RegExp(`${ZH_NEG}[^，。！？!?\\n]{0,6}?(?:搜索|检索|查询|访问|查阅|使用|读取)[^，。！？!?\\n]{0,4}?知识库`, "u"),
    ],
  },
  {
    tools: ["chat_history_search", "chat_history_query"],
    related: ["session_search", "chat_lookup", "chat_history_export"],
    group: "history",
    claims: [
      new RegExp(`\\b${NEG}\\b[^.?!\\n]{0,30}?\\b(?:access|search|read|see|view|look (?:at|through|up)|retrieve|query)\\b[^.?!\\n]{0,20}?\\b(?:(?:chat|message|conversation) (?:history|logs?|records?)|(?:earlier|previous|past|older) (?:messages|conversations?))\\b`, "i"),
      new RegExp(`${ZH_NEG}[^，。！？!?\\n]{0,6}?(?:查看|搜索|检索|访问|读取|查询|翻阅|回看)[^，。！？!?\\n]{0,6}?(?:聊天记录|历史消息|历史记录|消息记录|群聊记录|聊天历史|之前的(?:消息|对话)|以前的(?:消息|对话))`, "u"),
    ],
  },
  {
    tools: ["context_inspect"],
    related: [],
    claims: [
      new RegExp(`\\b${NEG}\\b[^.?!\\n]{0,30}?\\b(?:check|inspect|see|view|list|know|tell|determine|verify|look (?:at|up))\\b[^.?!\\n]{0,15}?(?:\\bmy (?:own |current )?|\\bown |\\bwhat (?:\\w+ ){0,2}|\\bwhich (?:\\w+ ){0,2})(?:capabilit(?:y|ies)|tools|abilities|permissions|settings|configuration|setup|runtime|features)\\b`, "i"),
      new RegExp(`${ZH_NEG}[^，。！？!?\\n]{0,8}?(?:查看|检查|确认|知道|了解|获取)[^，。！？!?\\n]{0,4}?(?:自己的?|我的|我有哪些|我能用的?|我可用的?|当前可用的?)[^，。！？!?\\n]{0,6}?(?:能力|工具|权限|配置|功能|设置)`, "u"),
      /不知道(?:我有哪些|自己有哪些|我能用什么|我可以用什么)(?:能力|工具|权限|功能)/u,
    ],
  },
];
// i18n-exempt-end

/** Whether the turn already used a tool of this kind: the core tools, or any sibling in its deferred group. */
const kindUsed = (kind: (typeof CORE_DENIALS)[number], called: ReadonlySet<string>) =>
  [...kind.tools, ...kind.related].some((name) => called.has(name));

/**
 * The deferred groups a correction must leave alone because the turn used a tool of their kind (DU-113): a model that
 * called `memory_search` knew it had memory tools, so neither the core check nor the `memory` group is corrected.
 */
function usedKindGroups(called: ReadonlySet<string>): ReadonlySet<string> {
  return new Set(CORE_DENIALS.filter((kind) => kind.group && kindUsed(kind, called)).map((kind) => kind.group!));
}

/**
 * Core tools (never deferred) whose absence the reply claims, although the caller is offered them here and the turn
 * has used none of their kind (DU-113). Names only tools in `offered`: nothing is attached or granted.
 */
function coreDenialTools(reply: string, offered: ReadonlySet<string>, called: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const kind of claimedCoreKinds(reply)) {
    const names = kind.tools.filter((name) => offered.has(name));
    if (!names.length) continue;
    // A turn that already used a tool of that kind knew it had one.
    if (kindUsed(kind, called)) continue;
    out.push(...names);
  }
  return out;
}

/** The core kinds whose absence the reply claims, whatever the caller is offered or the turn has used. */
function claimedCoreKinds(reply: string): Array<(typeof CORE_DENIALS)[number]> {
  const sentences = replySentences(reply);
  return CORE_DENIALS.filter((kind) => sentences.some((sentence) => kind.claims.some((pattern) => pattern.test(sentence))));
}

/** The sentences of a reply (its start and end when long), without those that only report a result. */
function replySentences(reply: string): string[] {
  const text = reply.replace(/[\u2018\u2019\u02bc]/g, "'").trim();
  if (!text) return [];
  const sample = text.length > 4_000 ? `${text.slice(0, 2_000)}\n${text.slice(-2_000)}` : text;
  return sample.split(/(?<=[.!?\u3002\uff01\uff1f])\s*|\n+/).filter((sentence) => !NOT_A_DENIAL.test(sentence));
}

/**
 * The groups a denial is about. What the reply itself names (its denial sentences, or a core kind it claims missing)
 * decides alone: a word of the request ("settings" in "do you remember my memory settings?") never adds a group the
 * reply did not deny, so it cannot revive a kind the turn already used. A generic denial ("I don't have a tool for
 * that") names nothing, and the request says what it is about.
 */
function deniedGroups(reply: string, request: string, known: readonly string[]): string[] {
  if (!looksLikeToolDenial(reply)) return [];
  // The sentences the guard knows as denials, and any other sentence of the reply that says something is missing:
  // "I don't have memory tools. I can't change settings." denies two things, though only the first is a known wording.
  const denied = [denialSentences(reply), ...replySentences(reply).filter((sentence) => NEGATIVE_SENTENCE.test(sentence))].join("\n");
  const named = groupsForTopic(denied, known);
  return named.length || claimedCoreKinds(reply).length ? named : groupsForTopic(request, known);
}

/** A tool call that threw or whose arguments failed validation (self-learning traces). */
export interface ToolFailure {
  tool: string;
  scopeKey: string;
  callerIsOwner: boolean;
  /** Short reason as shown to the model (already privacy-scrubbed for the caller). */
  reason: string;
  callerId: string | null;
  /** The transcript turn the call belongs to, for a conversation turn. */
  turnId: string | null;
  /** Whose work it was: a scheduled job, a goal wakeup and a background task are `autonomous`. */
  origin: "owner" | "moderator" | "member" | "autonomous";
}

/**
 * Enforces the second and third prompt-injection defences (§6.4): the model
 * only sees tools the caller may use, and every call is re-authorized against
 * the trusted context before running. Arguments are parsed with zod, which
 * strips unknown keys, so a model cannot smuggle in `chat_id` or `scope_key`.
 */
export class ToolExecutor {
  private readonly byName = new Map<string, AnyToolSpec>();
  /** JSON schemas by the zod schema they were made from: two routes of one tool name never share an entry. */
  private readonly schemaCache = new WeakMap<z.ZodType, Record<string, unknown>>();
  private failureListener: ((failure: ToolFailure) => void) | null = null;
  /** Groups a lane attached with `tool_load`, kept while the lane is in use. Never part of an authorization. */
  private readonly lanes = new Map<string, { groups: Set<string>; at: number }>();

  constructor(
    specs: readonly AnyToolSpec[],
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    for (const s of specs) {
      // `tool_load` is the executor's own: nothing else may take the name.
      if (this.byName.has(s.name) || s.name === TOOL_LOAD || s.name === JOB_FINISH_TOOL) throw new Error(`duplicate tool name: ${s.name}`);
      this.byName.set(s.name, s);
    }
  }

  /** Observes failed tool calls (the reflection engine records them as traces). The listener must not throw. */
  onFailure(listener: ((failure: ToolFailure) => void) | null): void {
    this.failureListener = listener;
  }

  private reportFailure(call: LlmToolCall, ctx: ToolContext, reason: string): void {
    if (!this.failureListener || call.name === "access_report" || call.name === TOOL_LOAD) return;
    try {
      const { caller, scope } = ctx;
      const untrusted = ctx.untrustedInput === true;
      const origin = untrusted || ctx.job || ctx.goalId || ctx.backgroundTaskId ? "autonomous"
        : caller.isOwner ? "owner"
          : caller.caps.has("mod") || (scope.type === "dm" && scope.chatId === caller.id) ? "moderator" : "member";
      this.failureListener({
        tool: call.name, scopeKey: scope.key, callerIsOwner: untrusted ? false : caller.isOwner, reason,
        callerId: caller.id, turnId: ctx.turn?.turnId ?? null, origin,
      });
    } catch {
      // observers never break a tool call
    }
  }

  /** Whether a tool with this name is currently registered. */
  has(name: string): boolean {
    return this.byName.has(name) || name === TOOL_LOAD;
  }

  /**
   * A short fingerprint of a registered tool's argument schema, or `null` when no tool has the name: a tool lesson is
   * bound to it and retired when it changes (DU-97). The description is left out; rewording does not change a tool.
   *
   * A tool with routes (a channel tool on several instances) has one schema per route. With the `scopeKey` of a
   * conversation the fingerprint is that conversation's route (`null` when its instance has none); without one, or
   * for `global`, it is taken over the distinct schemas of every route, sorted, so it does not depend on the order
   * the instances started in and changes when any of them changes. One distinct schema gives the plain fingerprint.
   */
  schemaVersion(name: string, scopeKey?: string): string | null {
    const spec = this.lookup(name);
    if (!spec) return null;
    const routes = spec.resolve ? spec.routes?.() : undefined;
    if (!routes) return this.fingerprint(spec);
    const instanceId = scopeKey === undefined ? null : instanceIdOfScope(scopeKey);
    if (instanceId !== null) {
      const route = routes.get(instanceId);
      return route ? this.fingerprint(route) : null;
    }
    const versions = [...new Set([...routes.values()].map((route) => this.fingerprint(route)))].sort();
    if (versions.length === 0) return null;
    if (versions.length === 1) return versions[0]!;
    return createHash("sha256").update(JSON.stringify(versions)).digest("hex").slice(0, 16);
  }

  private fingerprint(source: Pick<ToolRoute, "schema" | "parameters">): string {
    return createHash("sha256").update(JSON.stringify(schemaShape(this.jsonSchemaOf(source)))).digest("hex").slice(0, 16);
  }

  /** A registered tool, or the executor's own `tool_load` (never part of `specs()`: it exists only in a turn with deferred groups). */
  private lookup(name: string): AnyToolSpec | undefined {
    return name === TOOL_LOAD ? TOOL_LOAD_SPEC : this.byName.get(name);
  }

  /** The status line for a running tool: its own label, or the general one (plugin and MCP tools, unknown names). */
  activityOf(name: string): ToolActivity {
    return this.byName.get(name)?.activity ?? "work";
  }

  /**
   * The tools a capability adds to what `chat` gives: every registered tool that needs it and is not
   * open to `chat` alone. This is what a grant of the capability lets someone do, and the list a
   * limited rule may choose from.
   */
  bundle(capability: Capability): string[] {
    return [...this.byName.values()]
      .filter((s) => s.anyOf.includes(capability) && (capability === "chat" || !s.anyOf.includes("chat")))
      .map((s) => s.name);
  }

  private kindOf(spec: AnyToolSpec): string {
    if ((SELF_SERVICE_KINDS as readonly string[]).includes(spec.name)) return spec.name;
    if (spec.name === "web_search") return "web_search";
    // `sandbox_history` reads past SQLite records even while the sandbox itself is off: it must not hide an unavailable sandbox.
    if (spec.name === "sandbox_history") return "history";
    return toolGroupOf(spec);
  }

  /**
   * Separates missing kinds into permission denials (`withheld`) vs features that the caller would
   * be allowed to use if configured or switched on here (`unavailable`).
   */
  private classifyMissingKinds(
    ctx: ToolContext,
    visible: readonly AnyToolSpec[],
  ): { withheld: WithheldKind[]; unavailable: WithheldKind[] } {
    const shown = new Set(visible.map((spec) => this.kindOf(spec)));
    const denied = new Set<string>();
    const unavailable = new Set<string>();
    for (const spec of this.byName.values()) {
      if (spec.ownerDmOnly || !spec.scopes.includes(ctx.scope.type)) continue;
      const kind = this.kindOf(spec);
      if (shown.has(kind)) continue;
      if (!holdsTool(ctx.caller, spec.name, spec.anyOf)) {
        denied.add(kind);
        continue;
      }
      // `web_search` is configured globally, but restricted to owners -> permission denial for non-owners.
      if (spec.name === "web_search" && !ctx.caller.isOwner && ctx.services.search?.status?.().provider != null && !spec.visible?.(ctx)) {
        denied.add(kind);
        continue;
      }
      const why = this.hiddenBecause(spec, ctx);
      if (why && why.startsWith("unavailable")) {
        unavailable.add(kind);
      }
    }
    const withheldOut: WithheldKind[] = [];
    const unavailableOut: WithheldKind[] = [];
    for (const kind of WITHHELD_KINDS) {
      if (shown.has(kind)) continue;
      // For `sandbox`, if the caller holds `code` (so core sandbox tools are unavailable, not permission-denied),
      // treat the kind as unavailable even though owner-only `sandbox_job_*` tools share the group.
      if (unavailable.has(kind) && (kind === "sandbox" || !denied.has(kind))) {
        unavailableOut.push(kind);
      } else if (denied.has(kind)) {
        withheldOut.push(kind);
      }
    }
    return { withheld: withheldOut, unavailable: unavailableOut };
  }

  /**
   * The kinds of action this caller is not permitted to use here (permission denials only): a tool
   * group, or a feature kind, that exists for this kind of conversation and is hidden by permission.
   */
  withheld(ctx: ToolContext, visible = this.visibleSpecs(ctx)): WithheldKind[] {
    return this.classifyMissingKinds(ctx, visible).withheld;
  }

  /**
   * The kinds of action this caller would be permitted to use here, but that are currently disabled
   * or unconfigured in this conversation (not a permission denial).
   */
  unavailableKinds(ctx: ToolContext, visible = this.visibleSpecs(ctx)): WithheldKind[] {
    return this.classifyMissingKinds(ctx, visible).unavailable;
  }

  /** Whether the caller is offered any tool that could mute, remove or ban a member or delete messages. */
  offersMemberActions(ctx: ToolContext, visible = this.visibleSpecs(ctx)): boolean {
    return visible.some(mayActOnMembers);
  }

  /** Every registered tool, in registration order. */
  specs(): AnyToolSpec[] {
    return [...this.byName.values()];
  }

  /**
   * Adds a tool at runtime (plugins, §12.2.1). Throws when a tool with the same
   * name is active. The returned disposer removes exactly this spec; calling it
   * again, or after the name was re-registered by someone else, is a no-op.
   */
  register(spec: AnyToolSpec): () => void {
    // `job_finish` is an autonomous run's own (`withJobFinish`): no registered tool may take its name.
    if (this.byName.has(spec.name) || spec.name === TOOL_LOAD || spec.name === JOB_FINISH_TOOL) throw new Error(`duplicate tool name: ${spec.name}`);
    this.byName.set(spec.name, spec);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.byName.get(spec.name) !== spec) return;
      this.byName.delete(spec.name);
    };
  }

  /** Registers `spec` for the lifetime of a Cordis context (`ctx.effect`): removed when its fiber is disposed. */
  registerOn(ctx: Pick<Context, "effect">, spec: AnyToolSpec): void {
    ctx.effect(() => this.register(spec), `tool:${spec.name}`);
  }

  isVisible(spec: AnyToolSpec, ctx: ToolContext): boolean {
    return this.hiddenBecause(spec, ctx) === null;
  }

  /** Why a tool is not offered to this caller here, or null when it is. The same checks as `isVisible`, in its order. */
  private hiddenBecause(spec: AnyToolSpec, ctx: ToolContext): string | null {
    // An owner outside their direct chat calling an `ownerDmOnly` tool gets `"owner_dm_only"` even when `scopes` is `["dm"]`.
    if (spec.ownerDmOnly && ctx.caller.isOwner && !ctx.isOwnerDm) return "owner_dm_only";
    if (!spec.scopes.includes(ctx.scope.type)) return "scope";
    if (spec.ownerDmOnly && !ctx.isOwnerDm) return "owner_dm_only";
    if (!holdsTool(ctx.caller, spec.name, spec.anyOf)) return "permission";
    if (spec.visible && !spec.visible(ctx)) {
      let code: string | null = null;
      try {
        code = spec.unavailableReason?.(ctx) ?? null;
      } catch {
        // A reason is for the record only.
      }
      return code ? `unavailable:${code}` : "unavailable";
    }
    // A tool with routes and none for this conversation is not offered, listed or loaded here: `execute` refuses it.
    if (spec.resolve && !this.routeOf(spec, ctx)) return "unavailable:no_route";
    return null;
  }

  /**
   * What the caller has here and why the rest is missing, as a turn or run would be offered it (DU-112). `allow` is a
   * job's tool list; `lane` and `keep` as for `runner`. Reads only: nothing is attached.
   */
  explain(ctx: ToolContext, allow?: ReadonlySet<string>, opts: { lane?: string; keep?: readonly string[] } = {}): ToolAvailability {
    const excluded: Record<string, string[]> = {};
    const add = (reason: string, name: string) => {
      const list = (excluded[reason] ??= []);
      if (list.length < EXCLUDED_NAMES_MAX) list.push(name);
    };
    const visible: AnyToolSpec[] = [];
    for (const spec of this.byName.values()) {
      const why = this.hiddenBecause(spec, ctx);
      if (why) add(why, spec.name);
      else if (allow && !allow.has(spec.name)) add("not_in_job", spec.name);
      else visible.push(spec);
    }
    const missing = allow ? [...allow].filter((name) => !this.byName.has(name)) : [];
    if (allow || !opts.lane) return { offered: visible.map((s) => s.name), deferred: [], excluded, missing };
    const { offered, deferred } = this.surface(ctx, opts.lane, new Set(opts.keep ?? []), visible);
    return { offered: offered.map((s) => s.name), deferred, excluded, missing };
  }

  /**
   * Attaches, for a lane, the deferred groups of tools the lane itself used in the turns its prompt still shows
   * (DU-113): the transcript tells the model it used them, so they are there again after an idle pause or a restart.
   * Only tools the caller may use here now are considered. Returns the groups attached.
   */
  warm(ctx: ToolContext, lane: string, toolNames: readonly string[]): string[] {
    if (!toolNames.length) return [];
    const { deferred } = this.surface(ctx, lane, new Set());
    const open = new Set(deferred.map((item) => item.group));
    const warmed: string[] = [];
    for (const name of new Set(toolNames)) {
      const spec = this.byName.get(name);
      if (!spec) continue;
      const group = toolGroupOf(spec);
      if (!open.has(group) || warmed.includes(group) || !deferred.some((item) => item.group === group && item.tools.includes(name))) continue;
      this.attach(lane, group);
      warmed.push(group);
    }
    return warmed;
  }

  visibleSpecs(ctx: ToolContext): AnyToolSpec[] {
    return [...this.byName.values()].filter((s) => this.isVisible(s, ctx));
  }

  visibleNames(ctx: ToolContext): string[] {
    return this.visibleSpecs(ctx).map((s) => s.name);
  }

  getVisibleTools(ctx: ToolContext, allow?: ReadonlySet<string>): JsonSchemaTool[] {
    return this.visibleSpecs(ctx)
      .filter((s) => !allow || allow.has(s.name))
      .map((s) => this.definitionOf(s, ctx));
  }

  /**
   * Tools for one conversation turn or job run; `allow` further narrows them (a job's frozen tool set).
   *
   * With a `lane` (and no `allow`) a large tool set is offered in groups: the `core` group and
   * the groups the lane attached, plus `tool_load` with a catalog of the rest. `definitions()` is read
   * again after every tool round, so a group attached in a turn is there for its next request. What is
   * deferred is still the caller's to call: a call to a deferred tool attaches its group and runs.
   * `keep` names tools the work cannot do without (a goal wakeup's `goal_manage`): they are attached
   * with the core group, when the caller may use them at all.
   */
  runner(ctx: ToolContext, allow?: ReadonlySet<string>, opts: { lane?: string; keep?: readonly string[] } = {}): ToolRunner {
    const lane = opts.lane;
    const keep = new Set(opts.keep ?? []);
    if (allow || !lane) {
      return {
        definitions: () => this.getVisibleTools(ctx, allow),
        readOnly: (name) => this.byName.get(name)?.readOnly === true,
        run: (call, limits) =>
          allow && !allow.has(call.name)
            ? Promise.resolve({
                content: `Tool ${call.name} is not allowed in this task.`,
                isError: true,
                refused: "not_allowed" as const,
                errorCode: "not_allowed" as const,
                retryable: false,
              })
            : this.runChecked(call, { ...ctx, limits }),
        correctDenial: (reply, request, called) => {
          const offered = this.visibleSpecs(ctx).filter((s) => !allow || allow.has(s.name));
          const matchedGroups = deniedGroups(reply, request, [...new Set(offered.map((s) => toolGroupOf(s)))]);
          const groups: string[] = [];
          const tools: string[] = [];
          const usedKinds = usedKindGroups(called);
          for (const group of matchedGroups) {
            const groupTools = offered.filter((s) => toolGroupOf(s) === group).map((s) => s.name);
            // A turn that already used a tool of that group, or of its core kind, knew it had one: skip that group only.
            if (!groupTools.length || usedKinds.has(group) || groupTools.some((name) => called.has(name))) continue;
            groups.push(group);
            tools.push(...groupTools);
          }
          // The core group is never deferred: a reply that denies one of its tools is checked on its own words.
          const core = coreDenialTools(reply, new Set(offered.map((s) => s.name)), called).filter((name) => !tools.includes(name));
          if (core.length) {
            groups.push(CORE_GROUP);
            tools.push(...core);
          }
          if (!tools.length) return null;
          return { groups, tools, notice: denialCorrectionNotice(tools) };
        },
      };
    }
    this.touchLane(lane);
    const surface: ToolSurface = {
      deferred: () => this.surface(ctx, lane, keep).deferred,
      load: (group) => {
        const { deferred, attached } = this.surface(ctx, lane, keep);
        const found = deferred.find((item) => item.group === group);
        if (found) this.attach(lane, group);
        return found?.tools ?? attached.get(group) ?? null;
      },
    };
    const turnCtx: ToolContext = { ...ctx, toolSurface: surface };
    return {
      definitions: () => {
        const { offered, deferred } = this.surface(ctx, lane, keep);
        const tools = offered.map((s) => this.definitionOf(s, ctx));
        if (deferred.length) tools.push({ ...this.definitionOf(TOOL_LOAD_SPEC), description: describeToolLoad(deferred) });
        return tools;
      },
      readOnly: (name) => this.lookup(name)?.readOnly === true,
      correctDenial: (reply, request, called) => {
        const { offered, deferred } = this.surface(ctx, lane, keep);
        const known = [...new Set([...offered.map((s) => toolGroupOf(s)), ...deferred.map((item) => item.group)])];
        const matchedGroups = deniedGroups(reply, request, known);
        // The core group is never deferred: a reply that denies one of its tools is checked on its own words.
        const core = coreDenialTools(reply, new Set(offered.map((s) => s.name)), called);
        if (!matchedGroups.length && !core.length) return null;
        const groups: string[] = [];
        const tools: string[] = [];
        const usedKinds = usedKindGroups(called);
        for (const group of matchedGroups) {
          const groupTools = [
            ...offered.filter((s) => toolGroupOf(s) === group).map((s) => s.name),
            ...deferred.filter((item) => item.group === group).flatMap((item) => item.tools),
          ];
          // A turn that already used a tool of that group, or of its core kind, knew it had one: skip that group only.
          if (!groupTools.length || usedKinds.has(group) || groupTools.some((name) => called.has(name))) continue;
          groups.push(group);
          tools.push(...groupTools);
        }
        const coreNew = core.filter((name) => !tools.includes(name));
        if (coreNew.length) {
          groups.push(CORE_GROUP);
          tools.push(...coreNew);
        }
        if (!tools.length) return null;
        for (const item of deferred) if (groups.includes(item.group)) this.attach(lane, item.group);
        return { groups, tools, notice: denialCorrectionNotice(tools) };
      },
      run: (call, limits) => {
        const spec = this.byName.get(call.name);
        if (spec) {
          const group = toolGroupOf(spec);
          if (this.surface(ctx, lane, keep).deferred.some((item) => item.group === group && item.tools.includes(call.name))) this.attach(lane, group);
        }
        return this.runChecked(call, { ...turnCtx, limits });
      },
    };
  }

  /**
   * How a lane's visible tools are offered: `offered` in a stable order (the `core` group, then the
   * attached groups in their fixed order), and the groups still deferred. Nothing is deferred while
   * the whole set is small (`DEFER_ABOVE`).
   */
  private surface(
    ctx: ToolContext, lane: string, keep: ReadonlySet<string>, visible = this.visibleSpecs(ctx),
  ): { offered: AnyToolSpec[]; deferred: DeferredGroup[]; attached: Map<string, string[]> } {
    if (visible.length <= DEFER_ABOVE) return { offered: visible, deferred: [], attached: new Map() };
    const loaded = this.loadedGroups(lane);
    const core: AnyToolSpec[] = [];
    const rest = new Map<string, AnyToolSpec[]>();
    for (const spec of visible) {
      const group = toolGroupOf(spec);
      if (group === CORE_GROUP || keep.has(spec.name)) core.push(spec);
      else {
        const members = rest.get(group);
        if (members) members.push(spec);
        else rest.set(group, [spec]);
      }
    }
    const groups = [...rest.keys()].sort((a, b) => (groupRank(a) < groupRank(b) ? -1 : 1));
    const offered = [...core];
    const deferred: DeferredGroup[] = [];
    const attached = new Map<string, string[]>();
    for (const group of groups) {
      const members = rest.get(group)!;
      if (loaded.has(group)) {
        offered.push(...members);
        attached.set(group, members.map((s) => s.name));
      } else {
        deferred.push({ group, tools: members.map((s) => s.name) });
      }
    }
    return { offered, deferred, attached };
  }

  private loadedGroups(lane: string): ReadonlySet<string> {
    const entry = this.lanes.get(lane);
    if (!entry) return new Set();
    if (this.now() - entry.at > LANE_GROUPS_IDLE_MS) {
      this.lanes.delete(lane);
      return new Set();
    }
    return entry.groups;
  }

  private attach(lane: string, group: string): void {
    const now = this.now();
    const known = this.lanes.get(lane);
    const entry = known && now - known.at <= LANE_GROUPS_IDLE_MS ? known : { groups: new Set<string>(), at: now };
    entry.groups.add(group);
    entry.at = now;
    // Re-inserted, so the map stays ordered by last use.
    this.lanes.delete(lane);
    this.lanes.set(lane, entry);
    while (this.lanes.size > MAX_SURFACE_LANES) {
      const oldest = this.lanes.keys().next().value;
      if (oldest === undefined) break;
      this.lanes.delete(oldest);
    }
  }

  /** Marks a lane as in use when a turn starts, so the groups it attached last as long as the conversation goes on. */
  private touchLane(lane: string): void {
    const entry = this.lanes.get(lane);
    if (!entry) return;
    if (this.now() - entry.at > LANE_GROUPS_IDLE_MS) this.lanes.delete(lane);
    else entry.at = this.now();
  }

  /** What the model is told about a tool: for a tool with routes, the route of this caller's conversation. */
  private definitionOf(spec: AnyToolSpec, ctx?: ToolContext): JsonSchemaTool {
    const route = (ctx && this.routeOf(spec, ctx)) || spec;
    return { name: spec.name, description: route.description, parameters: this.jsonSchemaOf(route) };
  }

  /** The part of a tool that describes, parses and runs a call here: its route (`ToolSpec.resolve`), else the spec itself. */
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry of tool specs
  private routeOf(spec: AnyToolSpec, ctx: ToolContext): ToolRoute<any> | null {
    if (!spec.resolve) return spec;
    try {
      return spec.resolve(ctx);
    } catch {
      return null;
    }
  }

  /** A model may have been waiting since the tools were offered. Never let a revoked grant
   * turn into an unbounded one, or refresh a restricted autonomous caller into a more powerful one. */
  private async runChecked(call: LlmToolCall, ctx: ToolContext): Promise<ToolRunOutcome> {
    const spec = this.lookup(call.name);
    const original = ctx.caller;
    if (!spec || !holdsTool(original, call.name, spec.anyOf)) return this.execute(call, ctx);
    const current = await ctx.services.auth.accessFor(original.id, ctx.scope);
    const { caps, tools } = intersectAccess(original, current);
    const isOwner = original.isOwner && caps.has("system");
    if ((original.isOwner && !isOwner) || (original.caps.has("chat") && !caps.has("chat")) || this.lookup(call.name) !== spec) {
      caps.clear();
      for (const cap of Object.keys(tools) as Capability[]) delete tools[cap];
    }
    return this.execute(call, {
      ...ctx, isOwnerDm: ctx.isOwnerDm && isOwner, caller: { ...original, caps, tools, isOwner },
    });
  }

  async execute(call: LlmToolCall, ctx: ToolContext): Promise<ToolRunOutcome> {
    const started = performance.now();
    const audit = {
      tool: call.name,
      callerId: ctx.caller.id,
      scope: ctx.scope.key,
    };
    const spec = this.lookup(call.name);
    // Re-check visibility at execution time: a tool the caller cannot see is treated as nonexistent for
    // regular users; for owners, give an accurate owner-DM / unavailable reason so owner tasks do not loop.
    // A tool with routes is parsed and run by the route of this conversation, with that route's own schema, once.
    const hiddenReason = spec ? this.hiddenBecause(spec, ctx) : null;
    const route = spec && hiddenReason === null ? this.routeOf(spec, ctx) : null;
    if (!spec || !route) {
      this.log.warn("blocked tool call outside caller's visible set", audit);
      if (spec && ctx.caller.isOwner && hiddenReason) {
        if (hiddenReason === "owner_dm_only") {
          return {
            content: `Tool ${call.name} is only available in the owner's direct chat.`,
            isError: true,
            refused: "not_visible",
            errorCode: "owner_dm_only",
            retryable: false,
          };
        }
        if (hiddenReason.startsWith("unavailable")) {
          const code = hiddenReason.includes(":") ? hiddenReason.slice(hiddenReason.indexOf(":") + 1) : "unavailable";
          return {
            content: `Tool ${call.name} is currently unavailable (${code}).`,
            isError: true,
            refused: "not_visible",
            errorCode: "unavailable",
            retryable: false,
          };
        }
      }
      return {
        content: `Tool ${call.name} does not exist or the current user may not use it.`,
        isError: true,
        refused: "not_visible",
        errorCode: "not_visible",
        retryable: false,
      };
    }
    let rawArgs: unknown;
    try {
      rawArgs = call.argumentsJson.trim() ? JSON.parse(call.argumentsJson) : {};
    } catch {
      return { content: "The arguments are not valid JSON. Fix them and try again.", isError: true, errorCode: "invalid_json", retryable: false };
    }
    const parsed = route.schema.safeParse(rawArgs);
    if (!parsed.success) {
      const content = `Argument validation failed: ${summarizeIssues(parsed.error)}`;
      this.reportFailure(call, ctx, content);
      return { content, isError: true, errorCode: "invalid_arguments", retryable: false };
    }
    try {
      const result = await route.execute(parsed.data, ctx);
      let data = result instanceof ToolImageOutput ? result.data : result;
      if (route.nativeChannel && ChannelToolResult.is(data)) {
        const post = data.post;
        if (post && typeof post === "object") {
          const { targetScopeKey = ctx.scope.key, kind, certainty } = post;
          if (typeof targetScopeKey === "string" && instanceIdOfScope(targetScopeKey) === ctx.scope.instanceId &&
            (kind === "text" || kind === "media") && (certainty === "sent" || certainty === "uncertain")) {
            ctx.job?.notePost?.(targetScopeKey, kind, certainty);
          }
        }
        data = data.data;
      }
      this.log.info("tool executed", { ...audit, ok: true, ms: Math.round(performance.now() - started) });
      return {
        content: ctx.services.privacy.forModel(stringifyResult(data, spec.maxResultChars), ctx.isOwnerDm),
        isError: false,
        ...(result instanceof ToolImageOutput ? { images: result.images } : {}),
      };
    } catch (err) {
      const expected = err instanceof ToolError;
      this.log[expected ? "info" : "error"]("tool failed", {
        ...audit,
        ok: false,
        ms: Math.round(performance.now() - started),
        err,
      });
      const e = err as { description?: string; message?: string; code?: unknown; retryable?: unknown };
      const reason = e.description ?? e.message ?? String(err);
      const content = ctx.services.privacy.forModel(expected ? reason : `Execution failed: ${reason}`, ctx.isOwnerDm);
      const errorCode = typeof e.code === "string" && e.code.trim() ? e.code.trim() : expected ? "tool_error" : "execution_failed";
      const retryable = typeof e.retryable === "boolean" ? e.retryable : !expected;
      this.reportFailure(call, ctx, content);
      return { content, isError: true, errorCode, retryable };
    }
  }

  private jsonSchemaOf(source: Pick<ToolRoute, "schema" | "parameters">): Record<string, unknown> {
    if (source.parameters) return source.parameters;
    let schema = this.schemaCache.get(source.schema);
    if (!schema) {
      schema = z.toJSONSchema(source.schema, { target: "draft-07", io: "input", unrepresentable: "any" }) as Record<
        string,
        unknown
      >;
      this.schemaCache.set(source.schema, schema);
    }
    return schema;
  }
}

/** Words about a schema that do not change what a tool takes: left out of its fingerprint. */
const SCHEMA_PROSE = new Set(["description", "title", "examples", "$comment"]);

/** Keywords whose value maps names (an argument called `title`, say) to schemas. */
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);

/** A schema without its prose, keys in order: what a tool's fingerprint is taken over. */
function schemaShape(value: unknown, names = false): unknown {
  if (Array.isArray(value)) return value.map((item) => schemaShape(item));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (!names && SCHEMA_PROSE.has(key)) continue;
    const child = (value as Record<string, unknown>)[key];
    out[key] = names ? schemaShape(child) : schemaShape(child, SCHEMA_MAPS.has(key));
  }
  return out;
}
