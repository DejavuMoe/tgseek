import type { z } from "zod";
import type { TelegramActionPort } from "../bot/action-port";
import type { AdminCache, AuthService } from "../bot/middlewares/auth";
import type { StickerService } from "../bot/stickers";
import type { VerificationService } from "../bot/verification";
import type { Repos } from "../db/repo";
import type { DigestService } from "../features/digest";
import type { FallbackManager } from "../llm/fallback";
import type { LlmRegistry } from "../llm/registry";
import type { LlmImagePart } from "../llm/types";
import type { ToolRunLimits } from "../llm/agent-loop";
import type { Logger } from "../logger";
import type { PlaybookRegistry } from "../playbooks/types";
import type { JobControl } from "../scheduler/jobs";
import type { SecretsVault } from "../secrets/vault";
import type { Capability, Scope, ScopeType } from "../scope";
import type { PrivacyGuard } from "../privacy";
import type { WebFetcher } from "../web/fetch";

/** Long-lived dependencies shared by every tool invocation. */
export interface ToolServices {
  repos: Repos;
  port: TelegramActionPort;
  llm: LlmRegistry;
  /** Free fallback model selection (§5.5). */
  fallback: Pick<FallbackManager, "status" | "refresh" | "pin" | "disable">;
  admins: Pick<AdminCache, "isAdmin" | "invalidate">;
  verification: Pick<VerificationService, "passManually">;
  stickers: StickerService;
  /** Capability lookup for scopes other than the current one (channels, job targets). */
  auth: Pick<AuthService, "capabilitiesFor">;
  jobs: JobControl;
  digest: Pick<DigestService, "generate">;
  web: Pick<WebFetcher, "fetchClean" | "fetchImage">;
  /** Scrubs server details and secrets from tool results before the model sees them (§6.5). */
  privacy: Pick<PrivacyGuard, "forModel">;
  /** Tool catalogue, used to freeze an agent job's tool set at creation. */
  tools: { visibleNames(ctx: ToolContext): string[] };
  runtimeInfo?: { startedAt: number; isPolling: () => boolean };
  /** Encrypted credential vault (Phase 5): `job_manage` checks secret bindings against it. */
  secrets?: Pick<SecretsVault, "configured" | "list">;
  /** Compiled-in Hybrid Playbooks (Phase 5): `job_manage` validates `playbook` jobs against them. */
  playbooks?: Pick<PlaybookRegistry, "get" | "list">;
  ownerId: number;
  timeZone: string;
}

export interface Caller {
  /** null for an anonymous group admin ("sent as the group"). */
  id: number | null;
  displayName: string;
  caps: ReadonlySet<Capability>;
  isOwner: boolean;
}

/**
 * Trusted, per-request execution context. `scope` comes from the Telegram
 * update — never from model output — and every non-system tool is pinned to it.
 */
export interface ToolContext {
  caller: Caller;
  scope: Scope;
  chatTitle: string;
  /** True only in the owner's own private chat. */
  isOwnerDm: boolean;
  services: ToolServices;
  log: Logger;
  limits?: ToolRunLimits;
  /** Set when a scheduled job (not a live message) is running the tools. */
  job?: { id: string; title: string };
}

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
  /** Delivery phase; tools beyond `ACTIVE_PHASE` are declared but never offered. */
  phase: 1 | 2 | 3;
  /** Extra visibility predicate on top of capabilities and scopes. */
  visible?: (ctx: ToolContext) => boolean;
  execute(args: z.output<S>, ctx: ToolContext): Promise<unknown>;
}

export function defineTool<S extends z.ZodType>(spec: ToolSpec<S>): ToolSpec<S> {
  return spec;
}

/** Text output and attachments travel separately through the executor. */
export class ToolImageOutput {
  constructor(readonly data: unknown, readonly images: LlmImagePart[]) {}
}

/** An expected, user-facing failure: its message is returned to the model verbatim. */
export class ToolError extends Error {
  override name = "ToolError";
}
