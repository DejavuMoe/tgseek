import type { AuthService, CallerAccess, OwnerDirectory } from "../auth";
import type { Repos } from "../db/repo";
import { MAX_JOB_REQUIREMENTS, type JobRequirement, type JobState, type ScheduledJob } from "../db/repo/jobs";
import type { TaskRunStatus } from "../db/repo/task-states";
import type { Logger } from "../logger";
import { ADMIN_ACTOR, type Capability, instanceIdOfScope, makeScope, type Scope, scopeFromKey } from "../scope";
import type { ToolAvailability, ToolExecutor } from "../tools/executor";
import type { ToolContext, ToolServices } from "../tools/types";
import { dependencyGap, requirementLabel } from "./completion";

/** Tools an agent job may never use, whatever its creator holds. */
export const NEVER_IN_JOBS = /^(job_manage|acl_|sys_|chat_lookup$)/;

/** Optional multimodal tools whose unconfigured slot should not spam `tools_hidden` warnings unless required. */
const OPTIONAL_MULTIMODAL_TOOLS: ReadonlySet<string> = new Set(["media_generate_image", "media_generate_speech", "media_generate_music", "media_generate_video"]);
const OPTIONAL_MULTIMODAL_REASONS: ReadonlySet<string> = new Set(["unavailable:no_image", "unavailable:no_tts", "unavailable:no_stt"]);

function rawExclusionReason(tool: string, availability: ToolAvailability): string | null {
  for (const [reason, names] of Object.entries(availability.excluded)) {
    if (names.includes(tool)) return reason;
  }
  return null;
}

function isOptionalMultimodalUnavailable(tool: string, availability: ToolAvailability): boolean {
  const reason = rawExclusionReason(tool, availability);
  if (!reason) return false;
  if (OPTIONAL_MULTIMODAL_REASONS.has(reason)) return true;
  return OPTIONAL_MULTIMODAL_TOOLS.has(tool) && (reason === "unavailable" || reason.startsWith("unavailable:"));
}

/** Requirements a review suggests from an instruction's wording at most. */
const MAX_SUGGESTIONS = 4;

/**
 * One thing a review found (DU-111). `inferred` marks a finding that rests on the instruction's wording, not on what
 * the job declared: it is a hint for a person, never a reason to grant or remove anything.
 */
export interface ReviewFinding {
  code:
    | "creator_lost_task" | "execution_unknown" | "delivery_unknown" | "delivery_other_instance" | "delivery_owner_only"
    | "delivery_not_member" | "missing_dependency" | "tools_unregistered" | "tools_hidden" | "inferred_unavailable"
    | "inferred_not_required" | "last_run_uncertain" | "last_run_failed";
  severity: "error" | "warning" | "info";
  tools?: string[];
  /** Per tool, why it cannot be used: `missing`, `notInJob`, `scope`, `permission`, `sandbox`, `unavailable`. */
  reasons?: Record<string, string>;
  inferred?: true;
  outcome?: string;
}

/** A requirement read from the instruction's wording, labelled as such. */
export interface SuggestedRequirement extends JobRequirement {
  why: "names_file" | "names_url";
}

/** The part of a job a repair changes. */
export interface JobShape {
  scopeKey: string;
  deliveryScopeKey: string | null;
  allowedTools: string[];
  requires: JobRequirement[];
}

/** A change a review proposes; nothing happens until a person applies it with the fingerprint it was shown. */
export interface RepairProposal {
  reason: "move_execution" | "add_tools";
  before: JobShape;
  after: JobShape;
  addedTools: string[];
  removedTools: string[];
  fingerprint: string;
}

export interface JobReview {
  jobId: string;
  title: string;
  kind: string;
  executionScopeKey: string;
  deliveryScopeKey: string;
  creatorRole: "owner" | "console" | "member";
  findings: ReviewFinding[];
  suggestedRequires: SuggestedRequirement[];
  lastRun: { status: TaskRunStatus; outcome: string; at: number } | null;
  proposal: RepairProposal | null;
}

/**
 * How a repair writes: the shape it changes and the job's whole state (with or without `lastRepair`) in one call, so
 * the change and the record that lets it be undone are stored together or not at all.
 */
export type RepairUpdate = (id: string, patch: Partial<JobShape> & { state?: JobState }) => Promise<ScheduledJob | null>;

/** What `state.lastRepair` keeps, so that a repair can be undone while nothing else changed the job. */
export interface StoredRepair {
  fingerprint: string;
  at: number;
  before: JobShape;
  after: JobShape;
}

// i18n-exempt-begin: file suffixes and address shapes of an instruction, not text for people
const FILE_RE = /(?:^|[\s"'`(\[<（「『:：,，])((?:@workspace\/)?(?:[\w.-]+\/)*[\w-][\w.-]*\.(?:md|markdown|txt|json|jsonl|ndjson|csv|tsv|log|ya?ml|xml|html?))(?=$|[\s"'`)\]>）」』,，.。:：;；])/gi;
const URL_RE = /https?:\/\/[^\s"'`<>）」』，。]+/gi;
// i18n-exempt-end

/**
 * Requirements an instruction's wording suggests (DU-109): a workspace file it names is read with
 * `sandbox_read_file`, a web address with `web_fetch_clean`. Only ever a suggestion, shown as inferred.
 */
export function inferRequirements(instruction: string): SuggestedRequirement[] {
  const out: SuggestedRequirement[] = [];
  const seen = new Set<string>();
  for (const match of instruction.matchAll(FILE_RE)) {
    const path = match[1]!;
    if (/^https?:/i.test(path) || path.includes("://") || seen.has(path)) continue;
    // A bare domain such as "example.html" without a folder is too weak a hint.
    if (!path.includes("/")) continue;
    seen.add(path);
    out.push({ tool: "sandbox_read_file", args: { path }, why: "names_file" });
  }
  if (URL_RE.test(instruction) && !out.some((r) => r.tool === "web_fetch_clean")) out.push({ tool: "web_fetch_clean", why: "names_url" });
  URL_RE.lastIndex = 0;
  return out.slice(0, MAX_SUGGESTIONS);
}

function shapeOf(job: Pick<ScheduledJob, "scopeKey" | "deliveryScopeKey" | "allowedTools" | "requires">): JobShape {
  return { scopeKey: job.scopeKey, deliveryScopeKey: job.deliveryScopeKey, allowedTools: [...job.allowedTools], requires: job.requires.map((r) => ({ ...r })) };
}

/** The mark of a one-time job's run (`runStartedAt`), alone: what a moved job keeps of its state. */
function runMark(state: JobState): JobState {
  return state.runStartedAt !== undefined ? { runStartedAt: state.runStartedAt, runStartedFor: state.runStartedFor } : {};
}

export function shapeFingerprint(shape: JobShape): string {
  const canonical = JSON.stringify({ ...shape, allowedTools: [...shape.allowedTools].sort() });
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex").slice(0, 24);
}

/**
 * What a person approves when they apply a repair: the job as it was, the change, and the instruction the change was
 * read from. A repair applies only while all three are what the person was shown.
 */
function proposalFingerprint(before: JobShape, after: JobShape, instruction: string): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([shapeFingerprint(before), shapeFingerprint(after), instruction])).digest("hex").slice(0, 24);
}

function sameShape(a: JobShape, b: JobShape): boolean {
  return shapeFingerprint(a) === shapeFingerprint(b);
}

const sameReq = (a: JobRequirement, b: JobRequirement) => a.tool === b.tool && JSON.stringify(a.args ?? {}) === JSON.stringify(b.args ?? {});

export interface JobReviewDeps {
  repos: Pick<Repos, "jobs" | "settings" | "taskStates" | "acl">;
  auth: Pick<AuthService, "accessFor"> | Pick<AuthService, "capabilitiesFor">;
  owners: Pick<OwnerDirectory, "isOwner">;
  tools: Pick<ToolExecutor, "explain" | "visibleNames">;
  /** The services a job's tools run with; read when a review starts. */
  services: () => ToolServices;
  log: Logger;
  now?: () => number;
}

async function lookupAccess(
  auth: JobReviewDeps["auth"],
  uid: string | null,
  scope: Scope,
): Promise<Pick<CallerAccess, "caps" | "tools">> {
  if ("accessFor" in auth && typeof auth.accessFor === "function") return auth.accessFor(uid, scope);
  return { caps: await (auth as Pick<AuthService, "capabilitiesFor">).capabilitiesFor(uid, scope), tools: {} };
}

export class JobRepairError extends Error {
  constructor(readonly code: "not_found" | "no_proposal" | "stale" | "no_repair" | "changed") {
    super(code);
  }
}

/**
 * Reads a job against what its creator holds now, and proposes a repair a person may apply (DU-111). A review only
 * reads; a repair changes only what its proposal showed, and only while the job is still as it was shown.
 */
export class JobReviewer {
  private readonly now: () => number;

  constructor(private readonly deps: JobReviewDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The context a run of the job would have in `scopeKey`, under its creator's authority there now. */
  async creatorContext(job: ScheduledJob, scopeKey: string): Promise<ToolContext | null> {
    const scope = (() => {
      try {
        return scopeFromKey(scopeKey);
      } catch {
        return null;
      }
    })();
    if (!scope) return null;
    const isOwner = job.createdBy !== ADMIN_ACTOR && this.deps.owners.isOwner(scope.instanceId, job.createdBy);
    const access = job.createdBy === ADMIN_ACTOR
      ? { caps: new Set<Capability>(), tools: {} as CallerAccess["tools"] }
      : await lookupAccess(this.deps.auth, job.createdBy, scope);
    const callerTools = Object.keys(access.tools).length ? access.tools : undefined;
    const cfg = this.deps.repos.settings.getChat(scopeKey);
    const creator = cfg ? this.deps.repos.acl.getUser(cfg.platform, job.createdBy) : null;
    return {
      caller: {
        id: job.createdBy,
        displayName: creator?.displayName ?? "job creator",
        caps: access.caps,
        ...(callerTools ? { tools: callerTools } : {}),
        isOwner,
      },
      scope,
      chatTitle: cfg?.title ?? "",
      isOwnerDm: false,
      services: this.deps.services(),
      log: this.deps.log.child({ jobId: job.id, review: true }),
      job: { id: job.id, title: job.title },
    };
  }

  /** The tools the creator could give a job that runs in `scopeKey` (what a new job there would freeze). */
  freezable(ctx: ToolContext): string[] {
    return this.deps.tools.visibleNames(ctx).filter((name) => !NEVER_IN_JOBS.test(name));
  }

  async review(job: ScheduledJob): Promise<JobReview> {
    const { repos, owners } = this.deps;
    const findings: ReviewFinding[] = [];
    const delivery = job.jobKind === "agent" && job.deliveryScopeKey ? job.deliveryScopeKey : job.scopeKey;
    const console = job.createdBy === ADMIN_ACTOR;
    const owner = !console && owners.isOwner(job.channelInstanceId, job.createdBy);
    const last = repos.taskStates.lastRun(job.id);
    const lastRun = last ? { status: last.status, outcome: last.outcome, at: last.startedAt } : null;
    if (last?.status === "uncertain") findings.push({ code: "last_run_uncertain", severity: "warning", outcome: last.outcome });
    else if (last?.status === "failed") findings.push({ code: "last_run_failed", severity: "warning", ...(last.outcome ? { outcome: last.outcome } : {}) });
    const base: JobReview = {
      jobId: job.id, title: job.title, kind: job.jobKind, executionScopeKey: job.scopeKey, deliveryScopeKey: delivery,
      creatorRole: console ? "console" : owner ? "owner" : "member", findings, suggestedRequires: [], lastRun, proposal: null,
    };
    if (!repos.settings.getChat(job.scopeKey)) findings.push({ code: "execution_unknown", severity: "error" });
    if (delivery !== job.scopeKey) {
      const cfg = repos.settings.getChat(delivery);
      if (instanceIdOfScope(delivery) !== job.channelInstanceId) findings.push({ code: "delivery_other_instance", severity: "error" });
      else if (!owner) findings.push({ code: "delivery_owner_only", severity: "error" });
      else if (!cfg) findings.push({ code: "delivery_unknown", severity: "error" });
      else if (cfg.chatType !== "private" && !cfg.isMember) findings.push({ code: "delivery_not_member", severity: "warning" });
    }
    if (job.jobKind !== "agent") return base;

    const ctx = await this.creatorContext(job, job.scopeKey);
    if (!ctx) return base;
    if (!owner && !ctx.caller.caps.has("task")) findings.push({ code: "creator_lost_task", severity: "error" });
    const availability = this.deps.tools.explain(ctx, new Set(job.allowedTools));
    const reasonsFor = (names: readonly string[], av: ToolAvailability) =>
      Object.fromEntries(names.map((name) => [name, dependencyGap(name, av) ?? "offered"]));

    const gaps = job.requires.filter((req) => dependencyGap(req.tool, availability) !== null);
    if (gaps.length) {
      const names = gaps.map((req) => req.tool);
      findings.push({ code: "missing_dependency", severity: "error", tools: gaps.map(requirementLabel), reasons: reasonsFor(names, availability) });
    }
    if (availability.missing.length) findings.push({ code: "tools_unregistered", severity: "warning", tools: availability.missing });
    const requiredTools = new Set(job.requires.map((req) => req.tool));
    const hidden = job.allowedTools.filter(
      (name) =>
        !availability.offered.includes(name) &&
        !availability.missing.includes(name) &&
        (requiredTools.has(name) || !isOptionalMultimodalUnavailable(name, availability)),
    );
    if (hidden.length) findings.push({ code: "tools_hidden", severity: "warning", tools: hidden, reasons: reasonsFor(hidden, availability) });

    // From here on, hints from the instruction's wording: shown as inferred, applied only by a person.
    const suggested = inferRequirements(job.instructionPrompt).filter((s) => !job.requires.some((r) => sameReq(r, s)));
    base.suggestedRequires = suggested;
    const unavailable = suggested.filter((s) => dependencyGap(s.tool, availability) !== null);
    if (unavailable.length) {
      findings.push({
        code: "inferred_unavailable", severity: "warning", inferred: true, tools: unavailable.map(requirementLabel),
        reasons: reasonsFor(unavailable.map((s) => s.tool), availability),
      });
    }
    const notRequired = suggested.filter((s) => !unavailable.includes(s));
    if (notRequired.length) findings.push({ code: "inferred_not_required", severity: "info", inferred: true, tools: notRequired.map(requirementLabel) });

    base.proposal = await this.propose(job, ctx, availability, [...gaps, ...unavailable.map(({ why: _why, ...req }) => req)], owner);
    return base;
  }

  /**
   * A repair for tools a job needs and cannot use where it runs: added to its list where its creator may give them,
   * or, for an owner's job whose conversation cannot have them (a channel, a group under an owner-only sandbox),
   * the run moved to the owner's own private chat while the result keeps going where it went. Null when neither helps.
   */
  private async propose(job: ScheduledJob, ctx: ToolContext, availability: ToolAvailability, needed: JobRequirement[], owner: boolean): Promise<RepairProposal | null> {
    if (!needed.length) return null;
    const before = shapeOf(job);
    const requires = [...job.requires];
    for (const req of needed) if (!requires.some((r) => sameReq(r, req))) requires.push(req);
    if (requires.length > MAX_JOB_REQUIREMENTS) return null;
    // The creator may use them here: only the job's list and requirements change.
    const here = new Set(this.freezable(ctx));
    if (needed.every((req) => here.has(req.tool))) {
      const added = [...new Set(needed.map((r) => r.tool))].filter((name) => !job.allowedTools.includes(name));
      const after: JobShape = { ...before, allowedTools: [...job.allowedTools, ...added], requires };
      if (sameShape(before, after)) return null;
      return { reason: "add_tools", before, after, addedTools: added, removedTools: [], fingerprint: proposalFingerprint(before, after, job.instructionPrompt) };
    }
    if (!owner) return null;
    let dm: string;
    try {
      dm = makeScope(job.channelInstanceId, "dm", job.createdBy).key;
    } catch {
      return null;
    }
    if (dm === job.scopeKey || !this.deps.repos.settings.getChat(dm)) return null;
    const dmCtx = await this.creatorContext(job, dm);
    if (!dmCtx) return null;
    const there = new Set(this.freezable(dmCtx));
    if (!needed.every((req) => there.has(req.tool))) return null;
    // Never wider than before: the tools it had that are there too, plus the ones it needs.
    // A tool that is not installed right now (a plugin being upgraded) is kept: dropping it is not this fix's call.
    const kept = job.allowedTools.filter((name) => there.has(name) || availability.missing.includes(name));
    const added = [...new Set(needed.map((r) => r.tool))].filter((name) => !kept.includes(name));
    const after: JobShape = {
      scopeKey: dm,
      deliveryScopeKey: job.deliveryScopeKey ?? job.scopeKey,
      allowedTools: [...kept, ...added],
      requires,
    };
    return {
      reason: "move_execution", before, after, addedTools: added, removedTools: job.allowedTools.filter((name) => !kept.includes(name)),
      fingerprint: proposalFingerprint(before, after, job.instructionPrompt),
    };
  }

  /**
   * Applies the proposal a person was shown, while the job is still as it was then; the previous shape is kept for
   * undo. The review awaits the creator's capabilities: the job is read again after it, and a change made meanwhile (a
   * new destination, a new instruction) makes the proposal stale instead of being overwritten (DU-118a). From that
   * check to the write nothing is awaited, and the change and its undo record are one write.
   */
  async repair(jobId: string, fingerprint: string, update: RepairUpdate): Promise<{ job: ScheduledJob; proposal: RepairProposal }> {
    const job = this.deps.repos.jobs.get(jobId);
    if (!job) throw new JobRepairError("not_found");
    const { proposal } = await this.review(job);
    if (!proposal) throw new JobRepairError("no_proposal");
    if (proposal.fingerprint !== fingerprint) throw new JobRepairError("stale");
    const current = this.deps.repos.jobs.get(jobId);
    if (!current) throw new JobRepairError("not_found");
    if (!sameShape(shapeOf(current), proposal.before) || current.instructionPrompt !== job.instructionPrompt) throw new JobRepairError("stale");
    const stored: StoredRepair = { fingerprint: proposal.fingerprint, at: this.now(), before: proposal.before, after: shapeOf(proposal.after) };
    // A job that moves starts over in its new conversation, as any move does: it keeps the record of this repair and
    // the mark of a run an unclean stop cut, so that switching it on closes that run instead of repeating it (§3).
    const kept = proposal.after.scopeKey === current.scopeKey ? current.state : runMark(current.state);
    const updated = await update(job.id, { ...proposal.after, state: { ...kept, lastRepair: stored } });
    if (!updated) throw new JobRepairError("not_found");
    return { job: updated, proposal };
  }

  /** Puts back what the last repair changed, only while nothing else changed the job since. */
  async undo(jobId: string, update: RepairUpdate): Promise<ScheduledJob> {
    const job = this.deps.repos.jobs.get(jobId);
    if (!job) throw new JobRepairError("not_found");
    const stored = job.state.lastRepair as StoredRepair | undefined;
    if (!stored?.before || !stored.after) throw new JobRepairError("no_repair");
    if (!sameShape(shapeOf(job), stored.after) ||
        stored.fingerprint !== proposalFingerprint(stored.before, stored.after, job.instructionPrompt)) {
      throw new JobRepairError("changed");
    }
    const { lastRepair: _gone, ...rest } = job.state;
    const updated = await update(job.id, { ...stored.before, state: stored.before.scopeKey === job.scopeKey ? rest : runMark(rest) });
    if (!updated) throw new JobRepairError("not_found");
    return updated;
  }
}
