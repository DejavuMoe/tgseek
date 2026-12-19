/**
 * Wiring shared by the service (`src/index.ts`) and the prompt evaluation
 * (`scripts/eval/world.ts`): the core's own tools that need a live service,
 * and the live runtime snapshot every turn carries. Defined once, so what the
 * evaluation measures cannot drift from what the service sends.
 */
import { MULTIMODAL_SLOTS } from "../db/repo/providers";
import type { Logger } from "../logger";
import type { McpManager } from "../mcp/manager";
import { registerModRequestApprovals } from "../tools/approvals";
import type { ToolServices } from "../tools/types";
import { ApprovalService, type ApprovalServiceDeps } from "./approvals";
import type { ActionTokenStore } from "../format/action-tokens";
import type { GoalEngine } from "../goals/engine";
import type { KbIndex } from "../kb/index";
import type { MultimodalClient } from "../llm/multimodal";
import type { KnowledgeBase } from "../memory/kb";
import type { PlaybookRegistry } from "../playbooks";
import type { SandboxJobManager } from "../sandbox/jobs";
import type { SandboxActor, SandboxRunner } from "../sandbox/runner";
import { GLOBAL_SCOPE_KEY } from "../scope";
import type { SecretsVault } from "../secrets";
import { SANDBOX_TIMEOUT_MAX_SEC, type RuntimeSettings } from "../settings";
import type { SkillManager } from "../skills/manager";
import type { ToolExecutor } from "../tools/executor";
import { createSandboxTools } from "../tools/sandbox";
import { createContextInspectTool } from "../tools/inspect";
import { createSecretManageTool } from "../tools/secrets";
import { createSkillTools } from "../tools/skills";
import type { BackgroundTaskManager } from "./background";
import { buildRuntimeSnapshot, type RuntimeSandboxSnapshot } from "./runtime-snapshot";
import type { SearchService } from "../web/search";

export interface CoreToolDeps {
  vault: SecretsVault;
  sandbox: SandboxRunner;
  /** Owner-only long-running sandbox jobs (SB-7); without it the `sandbox_job_*` tools are not registered. */
  jobs?: SandboxJobManager;
  skills: SkillManager;
  /** Button tokens of the skill tools (drafts in `confirm` mode). */
  actions: Pick<ActionTokenStore, "issue">;
  settings: Pick<RuntimeSettings, "values">;
}

/**
 * Registers the core tools beyond `ALL_TOOLS`: the secrets vault, the sandbox
 * and the skills. Registration order is the order the model sees them in.
 */
export function registerCoreTools(executor: ToolExecutor, deps: CoreToolDeps): void {
  executor.register(createSecretManageTool(deps.vault));
  for (const tool of createSandboxTools(deps.sandbox, { jobs: deps.jobs })) executor.register(tool);
  // `skill_read` shows the read-only sandbox path of a skill's scripts to a caller who may use the sandbox (SK-2).
  deps.skills.scriptsDirFor = (ctx) => (deps.sandbox.canUse(ctx) ? deps.sandbox.skillScriptsDir(ctx.scope.key) : null);
  executor.register(deps.skills.tool());
  // Owner-only self-authoring of skills; `learningMode` decides between applying at once and drafts.
  // With skill learning `off` the agent proposes nothing by itself; a skill the owner asks for still waits for approval.
  const learningMode = () => (deps.settings.values.learningMode === "auto" ? "auto" as const : "confirm" as const);
  for (const tool of createSkillTools({ skills: deps.skills, learningMode, actions: deps.actions })) executor.register(tool);
  // Read-only self-inspection: the conversation, the caller, the tools, the runtime (and, for an owner's direct chat, the system).
  executor.register(createContextInspectTool({
    executor,
    skills: deps.skills,
    sandbox: (ctx) => sandboxSnapshot({ settings: deps.settings, sandbox: deps.sandbox }, ctx),
  }));
}

export interface ApprovalWiringDeps extends Omit<ApprovalServiceDeps, "log"> {
  /** Tools on `askTools` of an MCP server ask for approval through the gate. */
  mcp?: Pick<McpManager, "useApprovals">;
  services: () => ToolServices;
  log: Logger;
}

/**
 * The approval gate (V22-2): the Approve / Decline buttons (persisted tokens), what an approved MCP call and an
 * approved member request run, and `services.approvals` for `mod_request`. Returns the service and a disposer.
 */
export function createApprovals(deps: ApprovalWiringDeps): { approvals: ApprovalService; dispose: () => void } {
  const { mcp, services, log, ...rest } = deps;
  const approvals = new ApprovalService({ ...rest, log: log.child({ mod: "approvals" }) });
  const disposers = [
    approvals.register(),
    registerModRequestApprovals(approvals, { services, scrub: deps.scrub, log: log.child({ mod: "mod-request" }) }),
    ...(mcp ? [mcp.useApprovals(approvals)] : []),
  ];
  return {
    approvals,
    dispose: () => {
      for (const dispose of disposers.reverse()) dispose();
    },
  };
}

/** Who a snapshot is for: the caller of a chat turn, a background task or a goal wakeup. */
export type SnapshotActor = Pick<SandboxActor, "scope" | "caller" | "isOwnerDm">;

export interface SnapshotDeps {
  settings: Pick<RuntimeSettings, "values">;
  sandbox: Pick<SandboxRunner, "canUse">
    & Partial<Pick<SandboxRunner, "environment" | "toolboxSummary" | "files">>
    & { workspaceBusy?: boolean | ((actor: SnapshotActor) => boolean); snapshots?: { readonly workspaceBusy: boolean } };
  multimodal: Pick<MultimodalClient, "configured">;
  vault: Pick<SecretsVault, "configured">;
  playbooks: Pick<PlaybookRegistry, "list">;
  goals: Pick<GoalEngine, "store">;
  background: Pick<BackgroundTaskManager, "list">;
  kb: Pick<KnowledgeBase, "list">;
  kbIndex: Pick<KbIndex, "readableFor" | "mayRead">;
  /** Web search service, for reporting when search is not ready; optional. */
  search?: Pick<SearchService, "status" | "available">;
  /** Plugins running now; undefined until the plugin manager exists. */
  activePlugins: () => number | undefined;
  /** Feature plugins enabled in a specific conversation; optional. */
  enabledPluginsFor?: (scopeKey: string) => string[];
}

/** The sandbox part of the runtime state; the kernel's caveats and the limits only where the sandbox is on. */
function sandboxSnapshot(deps: Pick<SnapshotDeps, "settings" | "sandbox">, actor: SnapshotActor): RuntimeSandboxSnapshot {
  const s = deps.settings.values;
  const isOwner = actor.caller.isOwner;
  const available = deps.sandbox.canUse(actor);
  const snapshot: RuntimeSandboxSnapshot = {
    available,
    isOwner,
    networkAllowed: isOwner || s.sandboxCodeAllowNetwork,
    timeoutMaxSec: isOwner ? SANDBOX_TIMEOUT_MAX_SEC : s.sandboxCodeTimeoutSec,
    mountEnabled: isOwner && s.sandboxMountEnabled,
  };
  if (available && isOwner && s.sandboxTmpRetentionDays && deps.sandbox.files?.managed()) {
    snapshot.tmpRetentionDays = s.sandboxTmpRetentionDays;
  }
  const toolbox = available ? deps.sandbox.toolboxSummary?.() ?? undefined : undefined;
  if (toolbox) snapshot.toolbox = toolbox;
  const env = available ? deps.sandbox.environment?.() : undefined;
  if (available && !isOwner && actor.caller.caps.has("code") && !s.sandboxCodeAllowNetwork && s.sandboxCodeAllowedHosts.length) {
    snapshot.allowedHosts = s.sandboxCodeAllowedHosts;
    snapshot.networkAllowed = !!env?.available && env.landlockAbi >= 4 && env.proxyKernelEnforced && env.network !== "blocked";
  }
  if (!env) return snapshot;
  return {
    ...snapshot,
    network: env.network,
    limits: isOwner
      ? { maxProcs: s.sandboxMaxProcs, maxCpuSec: s.sandboxMaxCpuSec, maxMemMiB: s.sandboxMaxMemMiB }
      : { maxProcs: s.sandboxCodeMaxProcs, maxCpuSec: s.sandboxCodeMaxCpuSec, maxMemMiB: s.sandboxCodeMaxMemMiB },
    ...(env.available ? { kernel: { procVisible: env.procVisible, proxyKernelEnforced: env.proxyKernelEnforced, signalScope: env.signalScope } } : {}),
  };
}

/** The `snapshotFor(actor)` closure: the live runtime state, computed from the services on every call. */
export function createSnapshotFor(deps: SnapshotDeps): (actor: SnapshotActor) => string {
  return (actor) => {
    const s = deps.settings.values;
    const isOwner = actor.caller.isOwner;
    const activeGoals = deps.goals.store.list({ scopeKey: actor.scope.key, status: "active" })
      .map((g) => ({ id: g.id, title: g.title, byOwner: g.byOwner }));
    const runningTasks = deps.background.list(actor.scope.key)
      .filter((t) => t.status === "queued" || t.status === "running")
      .map((t) => ({ id: t.id, title: t.title }));
    // Only what `kb_read` will actually open here: the conversation's own files and the shared ones bound to it.
    // Keep real unprefixed paths so `kb_read` calls match actual files (`scope="global"` vs default `"current"`).
    const readable = deps.kbIndex.readableFor(actor.scope.key, actor.isOwnerDm);
    const globalKbPaths = deps.kb.list(GLOBAL_SCOPE_KEY)
      .map((e) => e.path)
      .filter((path) => deps.kbIndex.mayRead(readable, GLOBAL_SCOPE_KEY, path));
    const kbPaths = deps.kb.list(actor.scope.key).map((e) => e.path);
    const sandbox = sandboxSnapshot(deps, actor);
    const rawBusy = deps.sandbox.workspaceBusy;
    const sandboxBusy = sandbox.available
      ? typeof rawBusy === "function"
        ? rawBusy(actor)
        : typeof rawBusy === "boolean"
          ? rawBusy
          : isOwner
            ? (deps.sandbox.snapshots?.workspaceBusy ?? false)
            : false
      : false;
    const searchState = deps.search?.status();
    const searchStatus = searchState
      ? searchState.provider !== null
        ? { ready: true, mode: searchState.mode, problem: null }
        : { ready: false, mode: searchState.mode, problem: searchState.problem ?? (searchState.mode === "off" ? "disabled" : null) }
      : undefined;
    const enabledPlugins = deps.enabledPluginsFor?.(actor.scope.key);
    return buildRuntimeSnapshot({
      callerIsOwner: isOwner,
      sandbox,
      ...(sandboxBusy ? { sandboxBusy: true } : {}),
      ...(searchStatus ? { searchStatus } : {}),
      chatMaxIterations: s.chatMaxIterations,
      bgMaxIterations: s.bgMaxIterations,
      canSpawnBackground: isOwner || actor.caller.caps.has("task") || actor.caller.caps.has("code"),
      multimodalSlots: MULTIMODAL_SLOTS.filter((slot) => deps.multimodal.configured(slot, actor.scope.key)),
      vaultConfigured: deps.vault.configured,
      playbookCount: deps.playbooks.list().length,
      activePlugins: deps.activePlugins(),
      ...(enabledPlugins?.length ? { enabledPlugins } : {}),
      // The Web Admin Console is always on (it cannot be turned off).
      webAdminEnabled: true,
      activeGoals,
      runningTasks,
      globalKbPaths,
      kbPaths,
    });
  };
}
