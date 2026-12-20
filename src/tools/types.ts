import type { GlobalRuleWriter } from "../memory/rule-merge";
import { z } from "zod";
import { callerKeyOf } from "../llm/budget";
import { LocalizedError } from "../i18n";
import type { SelfServiceGuide, PromiseCheck } from "../agent/self-service-guide";
import type { ApprovalService } from "../agent/approvals";
import type { BackgroundTaskManager } from "../agent/background";
import type { AdminCache, AuthService, OwnerDirectory } from "../auth";
import type { ActionPort } from "../channels/action-port";
import type { RegistryHealth } from "../channels/registry";
import type { Repos } from "../db/repo";
import type { DigestService } from "../features/digest";
import type { ProfileInspector } from "../features/profile-inspect";
import type { VerificationService } from "../features/verify";
import type { VerifyPool } from "../features/verify-pool";
import type { GoalEngine } from "../goals/engine";
import type { FallbackManager } from "../llm/fallback";
import type { LlmRegistry } from "../llm/registry";
import type { LlmAudioPart, LlmImagePart, LlmVideoPart } from "../llm/types";
import type { ToolRunLimits } from "../llm/agent-loop";
import type { MultimodalClient } from "../llm/multimodal";
import type { Logger } from "../logger";
import type { KnowledgeBase } from "../memory/kb";
import type { ProfileStore } from "../memory/profile";
import type { MemoryEmbedder, MemoryRecall } from "../memory/search";
import type { SemanticRecall } from "../memory/semantic";
import type { PlaybookRegistry } from "../playbooks/types";
import type { SkillManager } from "../skills/manager";
import type { JobControl } from "../scheduler/jobs";
import type { JobReviewer } from "../scheduler/review";
import type { ToolAvailability } from "./executor";
import type { SecretsVault } from "../secrets/vault";
import { isValidRawId, type Capability, type Scope, type ScopeType } from "../scope";
import type { InboundAttachment } from "../channels/types";
import type { KbCitations } from "../kb/citations";
import type { KbImporter } from "../kb/import";
import type { KbIndex } from "../kb/index";
import type { PrivacyGuard } from "../privacy";
import type { RuntimeSettings } from "../settings";
import type { WebFetcher } from "../web/fetch";
import type { SearchService } from "../web/search";
import type { SandboxRunner } from "../sandbox/runner";

/** Long-lived dependencies shared by every tool invocation. */
export interface ToolServices {
  repos: Repos;
  selfService?: Pick<SelfServiceGuide, "declined">;
  promiseCheck?: (input: PromiseCheck) => Promise<string | undefined>;
  port: ActionPort;
  llm: LlmRegistry;
  /** Free fallback model selection (§5.5). */
  fallback: Pick<FallbackManager, "status" | "refresh" | "pin" | "setChain" | "disable">;
  admins: Pick<AdminCache, "get" | "isAdmin" | "knownAdmin" | "invalidate">;
  /** Owner identities per channel instance; ownership is never taken from model output. */
  owners: Pick<OwnerDirectory, "isOwner" | "isOwnerDm" | "dmScopes">;
  verification: Pick<VerificationService, "passManually">;
  /** The library of join-verification questions (`sys_verify_questions`). */
  verifyPool?: Pick<VerifyPool, "status" | "generate" | "rotate">;
  /** Capability lookup for scopes other than the current one (channels, job targets). */
  auth: Pick<AuthService, "capabilitiesFor" | "accessFor" | "boundFor">;
  jobs: JobControl;
  skills?: Pick<SkillManager, "activeFor">;
  /** Reviews a job against what its creator holds now (`job_manage` action=check, DU-111); absent hides the check. */
  jobReview?: Pick<JobReviewer, "review">;
  digest: Pick<DigestService, "generate">;
  web: Pick<WebFetcher, "fetchClean" | "fetchImage"> & Partial<Pick<WebFetcher, "allows">>;
  /** Web search (`web_search`); absent or unconfigured hides the tool. */
  search?: Pick<SearchService, "available" | "search" | "status">;
  /** Scrubs server details and secrets from tool results before the model sees them (§6.5). */
  privacy: Pick<PrivacyGuard, "forModel">;
  /** Tool catalogue, used to freeze an agent job's tool set at creation. */
  tools: {
    visibleNames(ctx: ToolContext): string[];
    /** The tools a capability adds to what `chat` gives: what a grant of it lets someone do. */
    bundle(capability: Capability): string[];
    /** Why tools are missing for a context (DU-109): used to explain a job's tool and requirement choices. */
    explain?(ctx: ToolContext, allow?: ReadonlySet<string>): ToolAvailability;
  };
  runtimeInfo?: { startedAt: number; channels: () => RegistryHealth };
  /** Encrypted credential vault (Phase 5): `job_manage` checks secret bindings against it. */
  secrets?: Pick<SecretsVault, "configured" | "list">;
  /** Compiled-in Hybrid Playbooks (Phase 5): `job_manage` validates `playbook` jobs against them. */
  playbooks?: Pick<PlaybookRegistry, "get" | "list">;
  /** Profile / avatar spam assessment (`mod_inspect_user`); absent disables the tool. */
  profiles?: Pick<ProfileInspector, "inspect">;
  kb?: KnowledgeBase;
  /** The searchable index of the knowledge base; without it `kb_search` scans the files. */
  kbIndex?: Pick<KbIndex, "readableFor" | "search" | "syncScope">;
  /** Imports files and web pages into the knowledge base (`kb_import`). */
  kbImport?: Pick<KbImporter, "importFile" | "importUrl">;
  memoryEmbedder?: MemoryEmbedder;
  /** Recall with the shared vector cache and thresholds; absent in minimal setups, where tools search lexically. */
  memoryRecall?: Pick<MemoryRecall, "recall">;
  /** Episodes found by words and meaning (`session_search`); absent: the word index alone. */
  semanticRecall?: Pick<SemanticRecall, "episodes">;
  /** Self-stated user profiles (`memory_save` with `scope: "me"`, `memory_profile`). */
  profileStore?: ProfileStore;
  /** An owner's global rules, merged when full (DU-96); absent: a full set of rules refuses the save. */
  ruleWriter?: Pick<GlobalRuleWriter, "save">;
  background?: BackgroundTaskManager;
  /** The approval gate (`mod_request`, MCP tools on `askTools`); absent hides `mod_request`. */
  approvals?: Pick<ApprovalService, "submit" | "takeRequestSlot" | "supportsButtons">;
  /** Persistent goals and follow-ups (`goal_manage`, `schedule_followup`); absent disables both tools. */
  goals?: GoalEngine;
  multimodal?: Pick<MultimodalClient, "configured" | "transcribe" | "synthesize" | "generateImage" | "generateMusic" | "generateVideo">;
  runtimeSettings?: Pick<RuntimeSettings, "values" | "update">;
  sandbox?: Pick<SandboxRunner, "files">;
  pluginUpdates?: () => readonly string[];
  /**
   * The ids of the active plugins switched on in a conversation (`context_inspect`), answered by the plugin host
   * (installed and enabled, then `PluginScopes.isEnabled`); absent in minimal setups, where the scope table is read.
   */
  enabledPluginsFor?: (scopeKey: string) => string[];
  timeZone: string;
}

/**
 * The deferred tool groups of one turn: what `tool_load` reads and
 * attaches. Built by `ToolExecutor.runner` from the caller's own visible tools.
 */
export interface ToolSurface {
  /** Groups not attached yet, with the tools each would add for this caller. */
  deferred(): Array<{ group: string; tools: string[] }>;
  /** Attaches a group for the rest of the lane. Returns its tools, or null when the caller has no such group. */
  load(group: string): string[] | null;
}

export interface Caller {
  /** null for an anonymous group admin ("sent as the group"). */
  id: string | null;
  displayName: string;
  caps: ReadonlySet<Capability>;
  /**
   * Tools held by name through an access rule limited to them. The capability they belong to is
   * **not** in `caps`: the caller may call these tools and is nothing more than that.
   */
  tools?: Partial<Record<Capability, ReadonlySet<string>>>;
  isOwner: boolean;
}

/**
 * Whether a caller may use the tool `name`, which needs one of `anyOf`: through a capability they
 * hold as a whole, or because a limited rule names this tool of such a capability.
 */
export function holdsTool(caller: Pick<Caller, "caps" | "tools">, name: string, anyOf: readonly Capability[]): boolean {
  return anyOf.some((capability) => caller.caps.has(capability) || caller.tools?.[capability]?.has(name) === true);
}

/** Queued turns and individual calls may lose rights, never pick up a new grant. */
export function intersectAccess(initial: Pick<Caller, "caps" | "tools">, live: Pick<Caller, "caps" | "tools">) {
  const caps = new Set([...initial.caps].filter((cap) => live.caps.has(cap)));
  const tools: NonNullable<Caller["tools"]> = {};
  const toolCaps = new Set<Capability>([
    ...(Object.keys(initial.tools ?? {}) as Capability[]),
    ...(Object.keys(live.tools ?? {}) as Capability[]),
  ]);
  for (const cap of toolCaps) {
    if (caps.has(cap)) continue;
    const names = initial.caps.has(cap) ? live.tools?.[cap] : initial.tools?.[cap];
    if (!names) continue;
    const kept = new Set([...names].filter((name) => holdsTool(live, name, [cap])));
    if (kept.size) tools[cap] = kept;
  }
  return { caps, tools };
}

/** Attribute tool requests to the trusted conversation and speaker, including delegated work. */
export function toolBudget(ctx: ToolContext) {
  return {
    scopeKey: ctx.scope.key,
    callerKey: callerKeyOf(ctx.scope.instanceId, ctx.caller.id),
    exempt: ctx.caller.isOwner && !!ctx.turn && !ctx.job && !ctx.goalId && !ctx.backgroundTaskId,
  };
}

/**
 * Trusted, per-request execution context. `scope` comes from the channel
 * event — never from model output — and every non-system tool is pinned to it.
 */
export interface ToolContext {
  caller: Caller;
  scope: Scope;
  chatTitle: string;
  /** True only in an owner's own direct chat. */
  isOwnerDm: boolean;
  /** Set once the turn was stopped or the service is shutting down: a tool about to do something outward checks it. */
  cancelled?: () => boolean;
  services: ToolServices;
  log: Logger;
  limits?: ToolRunLimits;
  /** Set by the runner of a turn whose tools are partly deferred; absent everywhere else. */
  toolSurface?: ToolSurface;
  /** Set when a scheduled job (not a live message) is running the tools. */
  job?: {
    id: string;
    title: string;
    /** Where the job's result is posted, when that is not where it runs (DU-108). */
    deliveryScopeKey?: string;
    /** A native channel tool posted outside the run's ActionPort. */
    notePost?(scopeKey: string, kind: "text" | "media", certainty: "sent" | "uncertain"): void;
  };
  backgroundTaskId?: string;
  /** Set while a persistent goal wakeup is running the tools (trusted: set by `GoalEngine`). */
  goalId?: string;
  /**
   * The run was started by an event (text of other members, a webhook): nothing is learned from it, and a background
   * task it starts inherits the mark. Set by `GoalEngine`, never by a model.
   */
  untrustedInput?: boolean;
  /** Facts about the live trigger message, taken from the channel event (never from model output). */
  turn?: {
    /** Validated references from the trigger and reply, only for this foreground turn. */
    images?: readonly LlmImagePart[];
    audio?: readonly LlmAudioPart[];
    video?: readonly LlmVideoPart[];
    /** Author of the message the trigger replies to, when it is a user. */
    replyToUserId?: string;
    /** Message id of the message the trigger replies to. */
    replyToMessageId?: string;
    /** Message id of the trigger message itself. */
    triggerMessageId?: string;
    triggerAt?: number;
    /** The turn's id in the session transcript (self-learning traces). */
    turnId?: string;
    /** Thread / forum topic the trigger was posted in. */
    threadId?: string;
    /** Marks of the knowledge-base passages shown in this turn, so `kb_search` continues the numbering of automatic retrieval. */
    citations?: KbCitations;
    /** Files attached to the trigger message or to the message it replies to (`kb_import`). */
    documents?: ReadonlyArray<Pick<InboundAttachment, "mime" | "filename" | "size" | "load">>;
  };
}

/**
 * What a reader is told while a tool runs (the status line of a streamed
 * reply). A fixed label per tool: the line never shows a tool's arguments.
 */
export const TOOL_ACTIVITIES = ["search", "read", "memory", "kb", "code", "media", "work"] as const;
export type ToolActivity = (typeof TOOL_ACTIVITIES)[number];

export interface ToolSpec<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** Tool definition advertised by a remote MCP server. */
  parameters?: Record<string, unknown>;
  /** The caller must hold at least one of these capabilities. */
  anyOf: readonly Capability[];
  /** Scope types in which the tool is offered. */
  scopes: readonly ScopeType[];
  /** Offered only in the owner's private chat. */
  ownerDmOnly?: boolean;
  /** Delivery phase the tool shipped in. A label only: every registered tool is offered by its RBAC rules. */
  phase?: 1 | 2 | 3;
  /**
   * The tool only reads: it changes nothing in the database, on a platform or
   * outside the process. Neighbouring read-only calls of one model response run
   * at the same time (`MAX_PARALLEL_READS`); everything else runs alone, in order.
   * Leave it unset when in doubt.
   */
  readOnly?: boolean;
  /** Explicit output budget for core tools whose bounded results exceed the default. */
  maxResultChars?: number;
  /** The status line shown while the tool runs; unset shows the general "working" line. */
  activity?: ToolActivity;
  /**
   * The tool group (`src/tools/groups.ts`), for tools the name table does not place: `mcp:<id>` for
   * an MCP server's tools, `plugin:<id>` for a plugin's. A group decides only whether the schema is
   * sent with a turn's first request or after `tool_load`; it grants and withholds nothing.
   */
  group?: string;
  /** Extra visibility predicate on top of capabilities and scopes. */
  visible?: (ctx: ToolContext) => boolean;
  /**
   * Why `visible` hides the tool here, as a short code (`sandbox_off`, …), for the tool record of a turn (DU-112).
   * Read only for that record; it never decides anything.
   */
  unavailableReason?: (ctx: ToolContext) => string | null;
  /**
   * For a name served by several routes (a channel driver's tool on each of its instances): the route of this
   * caller's conversation, whose description, schema and `execute` then stand for the spec's own when the tool is
   * offered and called (BUG-08). `null` when the conversation has no route. It decides nothing about access: the
   * spec's capabilities, scopes and `visible` are checked first, as for any tool.
   */
  resolve?: (ctx: ToolContext) => ToolRoute | null;
  /**
   * Every route of a tool with `resolve`, by channel instance id: the tool's schema version (DU-97) is taken over
   * them, per conversation or across all of them. Read for that fingerprint only; it decides nothing.
   */
  routes?: () => ReadonlyMap<string, ToolRoute>;
  execute(args: z.output<S>, ctx: ToolContext): Promise<unknown>;
}

/** What `ToolSpec.resolve` returns: the parts of a tool that may differ between its routes. */
export interface ToolRoute<S extends z.ZodType = z.ZodType> {
  nativeChannel?: boolean;
  description: string;
  schema: S;
  parameters?: Record<string, unknown>;
  execute(args: z.output<S>, ctx: ToolContext): Promise<unknown>;
}

export function defineTool<S extends z.ZodType>(spec: ToolSpec<S>): ToolSpec<S> {
  return spec;
}

/** Text output and attachments travel separately through the executor. */
export class ToolImageOutput {
  constructor(readonly data: unknown, readonly images: LlmImagePart[]) {}
}

/**
 * An expected failure of a tool: its (English) message is returned to the model
 * verbatim. Built from a `Msg` it can also be worded for a person, where the
 * same failure reaches the console.
 */
export class ToolError extends LocalizedError {
  override name = "ToolError";
}

/**
 * A platform id argument (user, chat or message id). Ids are opaque strings,
 * but models often pass numeric ones as JSON numbers; both become the string.
 */
export function idArg(what: string) {
  return z
    .union([z.string().trim().min(1).max(128), z.number().int()])
    .transform((v) => String(v))
    .refine(isValidRawId, `${what} is not a valid id`);
}

/** Recorded as the author of a change made by an anonymous group admin. */
export const ANONYMOUS_ADMIN_ACTOR = "system:anonymous-admin";
