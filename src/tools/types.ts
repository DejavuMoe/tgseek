import type { z } from "zod";
import type { TelegramActionPort } from "../bot/action-port";
import type { AdminCache } from "../bot/middlewares/auth";
import type { StickerService } from "../bot/stickers";
import type { VerificationService } from "../bot/verification";
import type { Repos } from "../db/repo";
import type { LlmRegistry } from "../llm/registry";
import type { Logger } from "../logger";
import type { Capability, Scope, ScopeType } from "../scope";

/** Long-lived dependencies shared by every tool invocation. */
export interface ToolServices {
  repos: Repos;
  port: TelegramActionPort;
  llm: LlmRegistry;
  admins: Pick<AdminCache, "isAdmin" | "invalidate">;
  verification: Pick<VerificationService, "passManually">;
  stickers: StickerService;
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
}

export interface ToolSpec<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** The caller must hold at least one of these capabilities. */
  anyOf: readonly Capability[];
  /** Scope types in which the tool is offered. */
  scopes: readonly ScopeType[];
  /** Offered only in the owner's private chat. */
  ownerDmOnly?: boolean;
  /** Tools of later phases are declared but never offered to the model. */
  phase: 1 | 2 | 3;
  /** Extra visibility predicate on top of capabilities and scopes. */
  visible?: (ctx: ToolContext) => boolean;
  execute(args: z.output<S>, ctx: ToolContext): Promise<unknown>;
}

export function defineTool<S extends z.ZodType>(spec: ToolSpec<S>): ToolSpec<S> {
  return spec;
}

/** An expected, user-facing failure: its message is returned to the model verbatim. */
export class ToolError extends Error {
  override name = "ToolError";
}
