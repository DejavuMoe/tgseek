import type { Context } from "cordis";
import { z } from "zod";
import type { ToolRunOutcome, ToolRunner } from "../llm/agent-loop";
import type { JsonSchemaTool, LlmToolCall } from "../llm/types";
import type { Logger } from "../logger";
import { ToolError, ToolImageOutput, type ToolActivity, type ToolContext, type ToolSpec } from "./types";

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
  /** Whose work it was (E16): a scheduled job, a goal wakeup and a background task are `autonomous`. */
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
  private readonly schemaCache = new Map<string, Record<string, unknown>>();
  private failureListener: ((failure: ToolFailure) => void) | null = null;

  constructor(
    specs: readonly AnyToolSpec[],
    private readonly log: Logger,
  ) {
    for (const s of specs) {
      if (this.byName.has(s.name)) throw new Error(`duplicate tool name: ${s.name}`);
      this.byName.set(s.name, s);
    }
  }

  /** Observes failed tool calls (the reflection engine records them as traces). The listener must not throw. */
  onFailure(listener: ((failure: ToolFailure) => void) | null): void {
    this.failureListener = listener;
  }

  private reportFailure(call: LlmToolCall, ctx: ToolContext, reason: string): void {
    if (!this.failureListener) return;
    try {
      const { caller, scope } = ctx;
      const origin = ctx.job || ctx.goalId || ctx.backgroundTaskId ? "autonomous"
        : caller.isOwner ? "owner"
          : caller.caps.has("mod") || (scope.type === "dm" && scope.chatId === caller.id) ? "moderator" : "member";
      this.failureListener({
        tool: call.name, scopeKey: scope.key, callerIsOwner: caller.isOwner, reason,
        callerId: caller.id, turnId: ctx.turn?.turnId ?? null, origin,
      });
    } catch {
      // observers never break a tool call
    }
  }

  /** Whether a tool with this name is currently registered. */
  has(name: string): boolean {
    return this.byName.has(name);
  }

  /** The status line for a running tool: its own label, or the general one (plugin and MCP tools, unknown names). */
  activityOf(name: string): ToolActivity {
    return this.byName.get(name)?.activity ?? "work";
  }

  /** Every registered tool, in registration order. */
  specs(): AnyToolSpec[] {
    return [...this.byName.values()];
  }

  /**
   * Adds a tool at runtime (plugins, §12.2.1). Throws when a tool with the same
   * name is active. The returned disposer removes exactly this spec and its
   * cached JSON schema; calling it again, or after the name was re-registered
   * by someone else, is a no-op.
   */
  register(spec: AnyToolSpec): () => void {
    if (this.byName.has(spec.name)) throw new Error(`duplicate tool name: ${spec.name}`);
    this.byName.set(spec.name, spec);
    this.schemaCache.delete(spec.name);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.byName.get(spec.name) !== spec) return;
      this.byName.delete(spec.name);
      this.schemaCache.delete(spec.name);
    };
  }

  /** Registers `spec` for the lifetime of a Cordis context (`ctx.effect`): removed when its fiber is disposed. */
  registerOn(ctx: Pick<Context, "effect">, spec: AnyToolSpec): void {
    ctx.effect(() => this.register(spec), `tool:${spec.name}`);
  }

  isVisible(spec: AnyToolSpec, ctx: ToolContext): boolean {
    if (!spec.scopes.includes(ctx.scope.type)) return false;
    if (spec.ownerDmOnly && !ctx.isOwnerDm) return false;
    if (!spec.anyOf.some((c) => ctx.caller.caps.has(c))) return false;
    return spec.visible ? spec.visible(ctx) : true;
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
      .map((s) => ({
        name: s.name,
        description: s.description,
        parameters: this.jsonSchemaOf(s),
      }));
  }

  /** Tools for one conversation turn or job run; `allow` further narrows them (a job's frozen tool set). */
  runner(ctx: ToolContext, allow?: ReadonlySet<string>): ToolRunner {
    return {
      definitions: () => this.getVisibleTools(ctx, allow),
      readOnly: (name) => this.byName.get(name)?.readOnly === true,
      run: (call, limits) =>
        allow && !allow.has(call.name)
          ? Promise.resolve({ content: `Tool ${call.name} is not allowed in this task.`, isError: true })
          : this.execute(call, { ...ctx, limits }),
    };
  }

  async execute(call: LlmToolCall, ctx: ToolContext): Promise<ToolRunOutcome> {
    const started = performance.now();
    const audit = {
      tool: call.name,
      callerId: ctx.caller.id,
      scope: ctx.scope.key,
    };
    const spec = this.byName.get(call.name);
    // Re-check visibility at execution time: a tool the caller cannot see is treated as nonexistent.
    if (!spec || !this.isVisible(spec, ctx)) {
      this.log.warn("blocked tool call outside caller's visible set", audit);
      return { content: `Tool ${call.name} does not exist or the current user may not use it.`, isError: true };
    }
    let rawArgs: unknown;
    try {
      rawArgs = call.argumentsJson.trim() ? JSON.parse(call.argumentsJson) : {};
    } catch {
      return { content: "The arguments are not valid JSON. Fix them and try again.", isError: true };
    }
    const parsed = spec.schema.safeParse(rawArgs);
    if (!parsed.success) {
      const content = `Argument validation failed: ${summarizeIssues(parsed.error)}`;
      this.reportFailure(call, ctx, content);
      return { content, isError: true };
    }
    try {
      const result = await spec.execute(parsed.data, ctx);
      const data = result instanceof ToolImageOutput ? result.data : result;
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
      const e = err as { description?: string; message?: string };
      const reason = e.description ?? e.message ?? String(err);
      const content = ctx.services.privacy.forModel(expected ? reason : `Execution failed: ${reason}`, ctx.isOwnerDm);
      this.reportFailure(call, ctx, content);
      return { content, isError: true };
    }
  }

  private jsonSchemaOf(spec: AnyToolSpec): Record<string, unknown> {
    if (spec.parameters) return spec.parameters;
    let schema = this.schemaCache.get(spec.name);
    if (!schema) {
      schema = z.toJSONSchema(spec.schema, { target: "draft-07", io: "input", unrepresentable: "any" }) as Record<
        string,
        unknown
      >;
      this.schemaCache.set(spec.name, schema);
    }
    return schema;
  }
}
