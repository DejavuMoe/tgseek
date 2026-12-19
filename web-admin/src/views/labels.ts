/** Shared labels and tones for states that several screens show. */
import { relative } from "../lib/format";
import { i18n, t, type Lang } from "../lib/i18n.svelte";
import type {
  ChannelState, Deprecation, GoalRunStatus, GoalRunTrigger, GoalStatus, JobStatus, KbEmbeddingStatus, LearningStatus, MultimodalSlotName, Retirement, SlotName,
} from "../lib/types";
import type { ChannelInstance, EffectiveCapabilities, ModelKind } from "../lib/types";

export type DotTone = "ok" | "warn" | "danger" | "off";

/** A plugin's name in the console's language when its manifest has one, else the English one (DU-103). */
export function pluginName(item: { name: string; names?: Partial<Record<Lang, string>> }): string {
  return item.names?.[i18n.lang] || item.name;
}

/** A plugin's (or its channel driver's) description in the console's language when there is one, else the English one. */
export function pluginDesc(item: { description?: string; descriptions?: Partial<Record<Lang, string>> }): string {
  return item.descriptions?.[i18n.lang] || item.description || "";
}

export const CHANNEL_TONE: Record<ChannelState, DotTone> = {
  running: "ok", starting: "warn", registered: "warn", stopped: "off", disabled: "off", unavailable: "warn", error: "danger", awaiting_qr: "warn", reconnecting: "warn",
};

export function channelStateLabel(state: ChannelState): string {
  switch (state) {
    case "running": return t("chan.state.running");
    case "starting": return t("chan.state.starting");
    case "registered": return t("chan.state.registered");
    case "stopped": return t("chan.state.stopped");
    case "disabled": return t("chan.state.disabled");
    case "unavailable": return t("chan.state.unavailable");
    case "awaiting_qr": return t("chan.state.awaiting_qr");
    case "reconnecting": return t("chan.state.reconnecting");
    default: return t("chan.state.error");
  }
}

export function jobStatusLabel(status: JobStatus): string {
  return t(status === "scheduled" ? "job.status.scheduled" : status === "blocked" ? "job.status.blocked" : status === "ended" ? "job.status.ended" : "job.status.disabled");
}

const KIND_KEYS = {
  api_key: "secret.kind.api_key", bearer_token: "secret.kind.bearer_token", header_token: "secret.kind.header_token",
  github_pat: "secret.kind.github_pat", basic_auth: "secret.kind.basic_auth", webhook_secret: "secret.kind.webhook_secret", custom: "secret.kind.custom",
} as const;

export function secretKindLabel(kind: string): string {
  const key = (KIND_KEYS as Record<string, (typeof KIND_KEYS)[keyof typeof KIND_KEYS]>)[kind];
  return key ? t(key) : kind;
}

export const PROXY_MODES = ["inherit", "proxy", "direct"] as const;
export function proxyModeLabel(mode: string): string {
  return t(mode === "proxy" ? "common.proxyProxy" : mode === "direct" ? "common.proxyDirect" : "common.proxyInherit");
}

export const SLOT_ORDER = ["chat", "guard", "digest", "planner", "fast", "agent"] as const;
/** Text slots that may stay empty: while empty, the first assigned slot of their stand-in list answers for them. */
export const OPTIONAL_TEXT_SLOTS: readonly SlotName[] = ["fast", "agent"];
/** Who answers an empty slot, in order: `SLOT_FALLBACKS` in src/llm/registry.ts. */
export const SLOT_STAND_INS: Readonly<Partial<Record<SlotName, readonly SlotName[]>>> = {
  digest: ["chat"], planner: ["chat"], fast: ["digest", "guard", "chat"], agent: ["planner", "chat"],
};
export const MULTIMODAL_SLOT_ORDER = ["stt", "tts", "image", "embedding"] as const;
export function isMultimodalSlot(slot: SlotName): slot is MultimodalSlotName {
  return MULTIMODAL_SLOT_ORDER.some((name) => name === slot);
}
/** Every slot, in the order the console lists them: the text slots, the decision slot, then speech, images and search. */
export const SLOT_ROWS: readonly SlotName[] = [...SLOT_ORDER, "decision", ...MULTIMODAL_SLOT_ORDER];
/**
 * A slot whose model answers on an endpoint of its own, not on a chat endpoint: it may stay empty, and takes no
 * reasoning effort and (speech-to-text aside) no sampling settings.
 */
export function isEndpointSlot(slot: SlotName): boolean {
  return slot === "decision" || isMultimodalSlot(slot);
}
/** The Decisions endpoint exists only on the OpenAI protocols (`DecisionClient` in src/llm/decisions.ts). */
export function servesDecisions(protocol: string): boolean {
  return protocol === "openai" || protocol === "openai-responses";
}
export function slotLabel(slot: SlotName): string {
  return t(`slot.${slot}`);
}
export function slotHint(slot: SlotName): string {
  return t(`slot.${slot}.hint`);
}
/** The name of a slot the service named; one this console does not know shows as it is. */
export function slotNameLabel(slot: string): string {
  return SLOT_ROWS.some((name) => name === slot) ? slotLabel(slot as SlotName) : slot;
}
export const PROTOCOL_OPTIONS = ["openai", "openai-responses", "anthropic", "gemini"] as const;

/** Every kind the console labels, in the order filters and menus show them. */
export const MODEL_KINDS = ["chat", "decision", "embedding", "stt", "tts", "image", "music", "video", "realtime", "moderation"] as const satisfies readonly ModelKind[];
/** The kinds every service stores; a service that stores more says so (`modelKinds` of `GET /api/providers`). */
export const BASE_MODEL_KINDS: readonly ModelKind[] = ["chat", "embedding", "stt", "tts", "image"];
/** Kinds no slot takes: such a model is kept in the catalog and never offered to a chat slot. */
export const ISOLATED_MODEL_KINDS: readonly string[] = ["realtime", "moderation"];
export function modelKindLabel(kind: string): string {
  switch (kind) {
    case "decision": return t("kind.decision");
    case "embedding": return t("kind.embedding");
    case "stt": return t("kind.stt");
    case "tts": return t("kind.tts");
    case "image": return t("kind.image");
    case "music": return t("kind.music");
    case "video": return t("kind.video");
    case "realtime": return t("kind.realtime");
    case "moderation": return t("kind.moderation");
    default: return t("kind.chat");
  }
}
/** The short name of a kind, for a badge on a row or a filter. */
export function modelKindBadge(kind: string): string {
  switch (kind) {
    case "decision": return t("kind.short.decision");
    case "embedding": return t("kind.short.embedding");
    case "stt": return t("kind.short.stt");
    case "tts": return t("kind.short.tts");
    case "image": return t("kind.short.image");
    case "music": return t("kind.short.music");
    case "video": return t("kind.short.video");
    case "realtime": return t("kind.short.realtime");
    case "moderation": return t("kind.short.moderation");
    default: return t("kind.short.chat");
  }
}
/** The kind of model a slot takes (same rule as `slotKind` in src/llm/model-catalog.ts). */
export function slotModelKind(slot: string): ModelKind {
  return slot === "stt" || slot === "tts" || slot === "image" || slot === "embedding" || slot === "decision" ? slot : "chat";
}
/**
 * Whether a model may go on a slot (the service's `kindServes`): its kind is the slot's, nobody knows its kind, or it is
 * a chat model on the speech-to-text slot of the Gemini protocol, which transcribes with chat models.
 */
export function fitsSlot(model: { effective: Pick<EffectiveCapabilities, "kind" | "kindKnown">; effectiveProtocol?: string }, slot: string): boolean {
  const { kind, kindKnown } = model.effective;
  return !kindKnown || kind === slotModelKind(slot) || (slot === "stt" && model.effectiveProtocol === "gemini" && kind === "chat");
}
/**
 * OPS-02: a speech, image or embedding slot holding a model whose kind nobody knows. The service lets it through
 * (the operator may know better than the catalog), so the console says the kind is unverified instead of staying silent.
 */
export function kindUncertain(model: { effective: Pick<EffectiveCapabilities, "kindKnown"> }, slot: string): boolean {
  return slotModelKind(slot) !== "chat" && !model.effective.kindKnown;
}
/**
 * Readable name of a model API protocol; an unknown id shows as it is. `media`: for a speech, image, embedding or
 * decision model, which an OpenAI-style provider serves from endpoints of their own, not from Chat Completions.
 */
export function protocolLabel(protocol: string, media = false): string {
  if (media && (protocol === "openai" || protocol === "openai-responses")) return t("proto.openaiMedia");
  switch (protocol) {
    case "openai": return t("proto.openai");
    case "openai-responses": return t("proto.openai-responses");
    case "anthropic": return t("proto.anthropic");
    case "gemini": return t("proto.gemini");
    default: return protocol;
  }
}

/** Words the service keeps for scope keys and actors: never valid as a channel instance id. */
export const RESERVED_INSTANCE_IDS: readonly string[] = ["global", "chat", "channel", "dm", "system"];

/**
 * Why a channel instance is not working: the live adapter's last error, else the error recorded when it
 * could not be created or started (then there is no live adapter and `health` is null).
 */
export function channelError(channel: ChannelInstance): string {
  if (channel.health?.lastError) return channel.health.lastError;
  // A driver that is dialling again says why it lost the connection the same way a failed one does.
  return (channel.state === "error" || channel.state === "reconnecting") && typeof channel.status?.error === "string" ? channel.status.error : "";
}

export const CAPABILITY_ORDER = ["chat", "mod", "task", "acl", "code", "system"] as const;
export function capLabel(cap: string): string {
  return cap === "chat" ? t("cap.chat") : cap === "mod" ? t("cap.mod") : cap === "task" ? t("cap.task") : cap === "acl" ? t("cap.acl") : cap === "code" ? t("cap.code") : cap === "system" ? t("cap.system") : cap;
}
export function capHint(cap: string): string {
  return cap === "chat" ? t("cap.chat.hint") : cap === "mod" ? t("cap.mod.hint") : cap === "task" ? t("cap.task.hint") : cap === "acl" ? t("cap.acl.hint") : cap === "code" ? t("cap.code.hint") : cap === "system" ? t("cap.system.hint") : "";
}
export function sortCapabilities(caps: readonly string[]): string[] {
  const rank = (cap: string) => { const index = (CAPABILITY_ORDER as readonly string[]).indexOf(cap); return index < 0 ? CAPABILITY_ORDER.length : index; };
  return [...caps].sort((a, b) => rank(a) - rank(b));
}
export function roleLabel(role: string): string {
  return role === "everyone" ? t("role.everyone") : role === "chat_admin" ? t("role.chat_admin") : role;
}
export const MEMORY_CATEGORIES = ["fact", "preference", "rule", "event"] as const;
export function categoryLabel(category: string): string {
  return category === "fact" ? t("cat.fact") : category === "preference" ? t("cat.preference") : category === "rule" ? t("cat.rule") : category === "event" ? t("cat.event") : category;
}

/** Who wrote a memory, in plain words; `plugin:<id>` names the plugin, anything else shows as it is. */
export function memorySourceLabel(source: string): string {
  switch (source) {
    case "tool": return t("mem.source.tool");
    case "auto": return t("mem.source.auto");
    case "reflection": return t("mem.source.reflection");
    case "admin": return t("mem.source.admin");
    case "import": return t("mem.source.import");
    default: return source.startsWith("plugin:") ? t("mem.source.plugin", { id: source.slice(7) }) : source;
  }
}

export const RETIRE_REASONS = ["superseded", "merged", "evicted", "unused", "forgotten"] as const;
export function retireReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "superseded": return t("ret.reason.superseded");
    case "merged": return t("ret.reason.merged");
    case "evicted": return t("ret.reason.evicted");
    case "unused": return t("ret.reason.unused");
    case "forgotten": return t("ret.reason.forgotten");
    default: return reason ?? "";
  }
}
export function retireReasonHint(reason: string | null | undefined): string {
  switch (reason) {
    case "superseded": return t("ret.reason.superseded.hint");
    case "merged": return t("ret.reason.merged.hint");
    case "evicted": return t("ret.reason.evicted.hint");
    case "unused": return t("ret.reason.unused.hint");
    case "forgotten": return t("ret.reason.forgotten.hint");
    default: return "";
  }
}

/** What a model call was for (usage by purpose); `plugin:<id>` names the plugin, an unknown purpose shows as it is. */
/** The kind of a failed model call (`usage_events.error_class`). */
export function usageErrorClassLabel(errorClass: string): string {
  switch (errorClass) {
    case "timeout": return t("err.class.timeout");
    case "rate-limit": return t("err.class.rate-limit");
    case "refusal": return t("err.class.refusal");
    case "too-long": return t("err.class.too-long");
    case "bad-request": return t("err.class.bad-request");
    case "auth": return t("err.class.auth");
    case "not-found": return t("err.class.not-found");
    case "server": return t("err.class.server");
    case "network": return t("err.class.network");
    case "unsuitable": return t("err.class.unsuitable");
    case "budget": return t("err.class.budget");
    case "cancelled": return t("err.class.cancelled");
    default: return t("err.class.other");
  }
}

export function usagePurposeLabel(purpose: string): string {
  switch (purpose) {
    case "chat": return t("purpose.chat");
    case "extract": return t("purpose.extract");
    case "compaction": return t("purpose.compaction");
    case "consolidation": return t("purpose.consolidation");
    case "learning": return t("purpose.learning");
    case "digest": return t("purpose.digest");
    case "kb-import": return t("purpose.kb-import");
    case "background": return t("purpose.background");
    case "goal": return t("purpose.goal");
    case "job": return t("purpose.job");
    case "episode": return t("purpose.episode");
    case "verify": return t("purpose.verify");
    case "media": return t("purpose.media");
    case "embedding": return t("purpose.embedding");
    case "playground": return t("purpose.playground");
    case "probe": return t("purpose.probe");
    case "search": return t("purpose.search");
    case "other": return t("purpose.other");
    default: return purpose.startsWith("plugin:") ? t("purpose.plugin", { id: purpose.slice(7) }) : purpose;
  }
}

/** Why an installed extension is no longer maintained, in plain words. */
export function retirementText(retired: Retirement): string {
  if (retired.reason === "merged") return retired.replacedBy ? t("retired.merged", { id: retired.replacedBy }) : t("retired.mergedPlain");
  if (retired.reason === "builtin") return t("retired.builtin");
  return t("retired.discontinued");
}

/** Why an installed or offered plugin should be replaced, in plain words (its marketplace still offers it). */
export function deprecationText(deprecated: Deprecation): string {
  return deprecated.replacedBy ? t("deprecated.replacedBy", { id: deprecated.replacedBy }) : t("deprecated.plain");
}

/** A kind of event a plugin reads (`contributes.events`); an unknown kind shows as it is. */
export function pluginEventLabel(event: string): string {
  switch (event) {
    case "message": return t("prt.event.message");
    case "member": return t("prt.event.member");
    case "reaction": return t("prt.event.reaction");
    case "action": return t("prt.event.action");
    default: return event;
  }
}

/** Why the last pull of a knowledge-base source failed (`lastError` is a code); an unknown code shows as it is. */
export function kbSourceErrorLabel(code: string): string {
  switch (code) {
    case "KB_SOURCE_TIMEOUT": return t("kbsrc.err.timeout");
    case "KB_IMPORTER_UNAVAILABLE": return t("kbsrc.err.unavailable");
    case "KB_SOURCE_CONFIG": return t("kbsrc.err.config");
    case "KB_SOURCE_RESULT": return t("kbsrc.err.result");
    case "KB_SOURCE_FAILED": return t("kbsrc.err.failed");
    case "KB_MCP_SERVER": return t("kbsrc.err.mcpServer");
    case "KB_MCP_RESOURCES_OFF": return t("kbsrc.err.mcpResourcesOff");
    case "KB_MCP_NOT_CONNECTED": return t("kbsrc.err.mcpNotConnected");
    case "KB_MCP_NO_RESOURCES": return t("kbsrc.err.mcpNoResources");
    case "KB_MCP_LIST": return t("kbsrc.err.mcpList");
    default: return code;
  }
}

/** The core's own importers (`pluginId` `core`) are named in the console's language; a plugin's in its own words. */
export function kbImporterName(importer: { pluginId: string; id: string; name: string }): string {
  return importer.pluginId === "core" && importer.id === "mcp-resources" ? t("kbsrc.core.mcpResources") : importer.name;
}
export function kbImporterDescription(importer: { pluginId: string; id: string; description: string }): string {
  return importer.pluginId === "core" && importer.id === "mcp-resources" ? t("kbsrc.core.mcpResourcesHint") : importer.description;
}

/** What an answer without `embeddingStatus` (an older service) still says: a model in use, or none. */
export function kbEmbedding(status: KbEmbeddingStatus | undefined, model: string | null): KbEmbeddingStatus {
  return status ?? { state: model ? "ready" : "unconfigured", model, coolingUntil: null };
}

/** Why semantic search is not available right now, as one sentence; "" while it is (DEF-01). */
export function kbEmbeddingNote(status: KbEmbeddingStatus): string {
  switch (status.state) {
    case "ready": return "";
    case "cooling": return status.coolingUntil ? t("kbo.embedCooling", { when: relative(status.coolingUntil) }) : t("kbo.embedCoolingNoTime");
    case "provider_disabled": return t("kbo.embedDisabled");
    default: return t("kbo.noEmbedding");
  }
}

export function kbSourceLabel(kind: string): string {
  return kind === "upload" ? t("kbd.source.upload") : kind === "url" ? t("kbd.source.url") : kind === "import" ? t("kbd.source.import") : t("kbd.source.note");
}

export function skillScopeLabel(scope: string): string {
  return scope === "global" ? t("skills.scope.global") : scope === "chat" ? t("skills.scope.chat") : scope === "channel" ? t("skills.scope.channel") : scope === "dm" ? t("skills.scope.dm") : scope;
}

/** Friendly names for template choice values (the GitHub patrol `checks`); unknown values show as they are. */
export function choiceLabel(choice: string): string {
  switch (choice) {
    case "issues-prs": return t("tpl.choice.issues-prs");
    case "dependabot": return t("tpl.choice.dependabot");
    case "code-scanning": return t("tpl.choice.code-scanning");
    case "secret-scanning": return t("tpl.choice.secret-scanning");
    case "notifications": return t("tpl.choice.notifications");
    default: return choice;
  }
}
export function choiceMeta(choice: string): string {
  switch (choice) {
    case "issues-prs": return t("tpl.choice.issues-prs.meta");
    case "dependabot": return t("tpl.choice.dependabot.meta");
    case "code-scanning": return t("tpl.choice.code-scanning.meta");
    case "secret-scanning": return t("tpl.choice.secret-scanning.meta");
    case "notifications": return t("tpl.choice.notifications.meta");
    default: return "";
  }
}

export function jobKindLabel(kind: string): string {
  switch (kind) {
    case "playbook": return t("job.kind.playbook");
    case "digest": return t("job.kind.digest");
    case "web_push": return t("job.kind.web_push");
    case "active_chat": return t("job.kind.active_chat");
    case "agent": return t("job.kind.agent");
    case "mod_curfew": return t("job.kind.mod_curfew");
    default: return kind;
  }
}

export const GOAL_STATUS_TONE: Record<GoalStatus, "ok" | "neutral" | "warn" | "accent"> = {
  active: "ok", paused: "warn", completed: "accent", cancelled: "neutral",
};

export function goalStatusLabel(status: GoalStatus): string {
  return t(status === "active" ? "goal.status.active" : status === "paused" ? "goal.status.paused" : status === "completed" ? "goal.status.completed" : "goal.status.cancelled");
}

export function goalRunLabel(status: GoalRunStatus): string {
  return t(status === "acted" ? "goal.run.acted" : status === "skipped" ? "goal.run.skipped" : status === "completed" ? "goal.run.completed" : "goal.run.failed");
}

export function goalRunTone(status: GoalRunStatus): "ok" | "neutral" | "danger" | "accent" {
  return status === "failed" ? "danger" : status === "skipped" ? "neutral" : status === "completed" ? "accent" : "ok";
}

export function goalTriggerLabel(trigger: GoalRunTrigger): string {
  return t(trigger === "heartbeat" ? "goal.trigger.heartbeat" : trigger === "followup" ? "goal.trigger.followup" : trigger === "event" ? "goal.trigger.event" : "goal.trigger.manual");
}

// ---- Learning (v0.6.2) ---------------------------------------------------------------

export const LEARNING_KINDS = ["fact", "profile", "lesson", "skill", "preference"] as const;
export const LEARNING_STATUSES = ["pending", "applied", "rejected", "undone"] as const;
export const LEARNING_STATUS_TONE: Record<LearningStatus, "accent" | "ok" | "neutral" | "warn"> = {
  pending: "accent", applied: "ok", rejected: "neutral", undone: "warn",
};

export function learningKindLabel(kind: string): string {
  switch (kind) {
    case "fact": return t("lrn.kind.fact");
    case "profile": return t("lrn.kind.profile");
    case "lesson": return t("lrn.kind.lesson");
    case "skill": return t("lrn.kind.skill");
    case "preference": return t("lrn.kind.preference");
    default: return kind;
  }
}

export function learningActionLabel(action: string): string {
  switch (action) {
    case "add": return t("lrn.action.add");
    case "update": return t("lrn.action.update");
    case "supersede": return t("lrn.action.supersede");
    case "merge": return t("lrn.action.merge");
    case "retire": return t("lrn.action.retire");
    case "create": return t("lrn.action.create");
    case "disable": return t("lrn.action.disable");
    case "append": return t("lrn.action.append");
    default: return action;
  }
}

export function learningStatusLabel(status: string): string {
  switch (status) {
    case "pending": return t("lrn.status.pending");
    case "applied": return t("lrn.status.applied");
    case "rejected": return t("lrn.status.rejected");
    case "undone": return t("lrn.status.undone");
    default: return status;
  }
}

/** Whose evidence something was: a paired owner, a moderator, a member, an autonomous run or untrusted text. */
export function learningOriginLabel(origin: string): string {
  switch (origin) {
    case "owner": return t("lrn.origin.owner");
    case "moderator": return t("lrn.origin.moderator");
    case "member": return t("lrn.origin.member");
    case "autonomous": return t("lrn.origin.autonomous");
    case "untrusted": return t("lrn.origin.untrusted");
    default: return origin;
  }
}
export function learningOriginHint(origin: string): string {
  switch (origin) {
    case "owner": return t("lrn.origin.ownerHint");
    case "moderator": return t("lrn.origin.moderatorHint");
    case "member": return t("lrn.origin.memberHint");
    case "autonomous": return t("lrn.origin.autonomousHint");
    case "untrusted": return t("lrn.origin.untrustedHint");
    default: return "";
  }
}

export function learningSourceLabel(source: string): string {
  switch (source) {
    case "turn": return t("lrn.source.turn");
    case "reflection": return t("lrn.source.reflection");
    case "skill-lifecycle": return t("lrn.source.skill-lifecycle");
    case "tool": return t("lrn.source.tool");
    case "admin": return t("lrn.source.admin");
    case "autonomous": return t("lrn.source.autonomous");
    case "plugin": return t("lrn.source.plugin");
    case "housekeeping": return t("lrn.source.housekeeping");
    default: return source;
  }
}

/** A learning mode (`off` / `confirm` / `auto`) in a word; the skill mode uses the same words. */
export function learnModeLabel(mode: string): string {
  return mode === "off" ? t("learn.lm.off") : mode === "confirm" ? t("learn.lm.confirm") : mode === "auto" ? t("learn.lm.auto") : mode;
}

export const LESSON_KINDS = ["global", "chat", "member", "tool", "skill"] as const;
export function lessonKindLabel(kind: string): string {
  switch (kind) {
    case "global": return t("lsn.kind.global");
    case "chat": return t("lsn.kind.chat");
    case "member": return t("lsn.kind.member");
    case "tool": return t("lsn.kind.tool");
    case "skill": return t("lsn.kind.skill");
    default: return kind;
  }
}
/** Where a lesson of this kind is used; `inGlobal`: the lesson lives in the global scope rather than one conversation. */
export function lessonKindHint(kind: string, inGlobal: boolean): string {
  switch (kind) {
    case "global": return t("lsn.kind.globalHint");
    case "chat": return t("lsn.kind.chatHint");
    case "member": return t("lsn.kind.memberHint");
    case "tool": return inGlobal ? t("lsn.kind.toolHintGlobal") : t("lsn.kind.toolHint");
    case "skill": return inGlobal ? t("lsn.kind.skillHintGlobal") : t("lsn.kind.skillHint");
    default: return "";
  }
}

export function lessonSourceLabel(source: string): string {
  switch (source) {
    case "turn": return t("lsn.source.turn");
    case "reflection": return t("lsn.source.reflection");
    case "admin": return t("lsn.source.admin");
    case "file": return t("lsn.source.file");
    default: return source;
  }
}

const LESSON_RETIRE_CODES = ["low-confidence", "merged", "replaced", "evicted", "removed", "undone", "forgotten", "unused", "corrected", "tool-changed", "contradicts", "source-reading", "env-changed", "superseded"];
/**
 * DEF-06: why a learned change happened. The service stores a few fixed English codes there (the memory flush before
 * a compaction, a lesson's retirement, the run that taught it); anything else is prose and is shown as it is.
 */
export function learningReasonLabel(reason: string): string {
  const text = reason.trim();
  if (text === "memory flush before compaction") return t("lrn.why.flush");
  if (text === "reflection") return t("lrn.why.reflection");
  if (LESSON_RETIRE_CODES.includes(text)) return lessonRetireLabel(text);
  // `<kind> run "<title>"`, cut at 200 characters, so the closing quote may be missing.
  const run = /^(job|goal|bg) run "([\s\S]*?)"?$/.exec(text);
  if (!run) return reason;
  const title = run[2]!;
  return run[1] === "job" ? t("lrn.why.job", { title }) : run[1] === "goal" ? t("lrn.why.goal", { title }) : t("lrn.why.bg", { title });
}

export function lessonRetireLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "low-confidence": return t("lsn.reason.low-confidence");
    case "merged": return t("lsn.reason.merged");
    case "replaced": return t("lsn.reason.replaced");
    case "evicted": return t("lsn.reason.evicted");
    case "removed": return t("lsn.reason.removed");
    case "undone": return t("lsn.reason.undone");
    case "forgotten": return t("lsn.reason.forgotten");
    case "unused": return t("lsn.reason.unused");
    case "corrected": return t("lsn.reason.corrected");
    case "tool-changed": return t("lsn.reason.tool-changed");
    case "contradicts": return t("lsn.reason.contradicts");
    case "source-reading": return t("lsn.reason.source-reading");
    case "env-changed": return t("lsn.reason.env-changed");
    case "superseded": return t("lsn.reason.superseded");
    default: return reason ?? "";
  }
}

// ---- Web search and group access (v0.6.3) ----------------------------------------------

/** Who may talk to the bot in one group, widest last. */
export const CHAT_ACCESS = ["owner", "chat_admin", "everyone"] as const;
export function chatAccessLabel(access: string): string {
  return access === "everyone" ? t("gacc.everyone") : access === "chat_admin" ? t("gacc.chat_admin") : t("gacc.owner");
}
export function chatAccessHint(access: string): string {
  return access === "everyone" ? t("gacc.everyoneTip") : access === "chat_admin" ? t("gacc.chat_adminTip") : t("gacc.ownerTip");
}

/** What answers a search, in plain words; an unknown id shows as it is. */
export function searchProviderLabel(provider: string): string {
  switch (provider) {
    case "searxng": return t("srch.provider.searxng");
    case "brave": return t("srch.provider.brave");
    case "tavily": return t("srch.provider.tavily");
    case "native": return t("srch.provider.native");
    default: return provider.startsWith("plugin:") ? t("srch.provider.plugin", { id: provider.slice(7) }) : provider;
  }
}

/** Why web search cannot run although it is switched on; an unknown code shows as it is. */
export function searchProblemLabel(problem: string): string {
  switch (problem) {
    case "no_backend": return t("srch.problem.no_backend");
    case "no_address": return t("srch.problem.no_address");
    case "no_key": return t("srch.problem.no_key");
    case "no_vault": return t("srch.problem.no_vault");
    case "no_chat_model": return t("srch.problem.no_chat_model");
    case "provider_search_off": return t("srch.problem.provider_search_off");
    case "no_native_search": return t("srch.problem.no_native_search");
    case "native_unknown": return t("srch.problem.native_unknown");
    case "nothing_available": return t("srch.problem.nothing_available");
    case "no_plugin": return t("srch.problem.no_plugin");
    case "plugin_unavailable": return t("srch.problem.plugin_unavailable");
    default: return problem;
  }
}

// ---- System / sign-in ---------------------------------------------------------------

/** Same minimum as `MIN_PASSWORD_LENGTH` in src/web-admin/auth.ts; the service answers WEAK_PASSWORD below it. */
export const MIN_ADMIN_PASSWORD_LENGTH = 10;

/** Password length the way the service counts it: code points, not UTF-16 units. */
export function passwordLength(password: string): number {
  return [...password].length;
}

/** File name of the downloaded recovery codes (setup and the account tab). */
export const RECOVERY_CODES_FILE = "tgseek-recovery-codes.txt";

/** An authenticator key in groups of four for typing by hand; authenticator apps ignore the spaces. */
export function groupedKey(secret: string): string {
  return secret.match(/.{1,4}/g)?.join(" ") ?? secret;
}

export function logLevelLabel(level: string): string {
  return level === "debug" ? t("term.debug") : level === "info" ? t("term.info") : level === "warn" ? t("term.warn") : level === "error" ? t("term.error") : level;
}
