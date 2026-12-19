/**
 * Turns a plugin tool (`PluginToolSpec`) into a core `ToolSpec`. Shared by
 * feature tools (`api.tool()`) and the native tools of channel instances
 * (`ChannelAdapter.tools`), so both run under the same rules: the executor's
 * RBAC, scope and privacy checks, a bounded timeout, an abort signal tied to
 * the plugin (and instance) lifetime, and a `PluginToolContext` built only
 * from the trusted `ToolContext`.
 */
import { z } from "zod";
import { isValidPluginToolName } from "../plugins/ids";
import type { ScopeType } from "../scope";
import type { AnyToolSpec } from "../tools/executor";
import { imageMime, MAX_IMAGE_BYTES, MAX_IMAGES_PER_TURN } from "../llm/media";
import type { LlmImagePart } from "../llm/types";
import { turnModelsSeeImages } from "../llm/vision";
import { ToolImageOutput, type ToolContext } from "../tools/types";
import { PluginToolError } from "./errors";
import type { PluginHttp, PluginStorage, PluginToolContext, PluginToolSpec } from "./types";

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const MAX_TOOL_TIMEOUT_MS = 120_000;
const DEFAULT_SCOPES: readonly ScopeType[] = ["chat", "dm"];
/** Images one plugin tool call may show the model. */
export const MAX_TOOL_IMAGES_PER_CALL = 4;

/** How long a wrapped tool may live and run. */
export interface ToolLifetime {
  /** Aborts every running call (plugin stopped, instance stopped). */
  signal: AbortSignal;
  /** False once the owner stopped: the tool is hidden and refused. */
  active(): boolean;
  /** Lets the owner wait for running calls on shutdown. */
  track<T>(work: () => Promise<T>): Promise<T>;
  /** Whether the plugin is switched on in a conversation; absent: everywhere. */
  enabledIn?(scopeKey: string): boolean;
}

/** Plugin-bound facilities handed to a call. */
export interface ToolBindings {
  storageFor(scopeKey: string): PluginStorage;
  httpFor(byOwner: boolean, toolName?: string): PluginHttp;
}

/** Shape checks of a plugin tool; throws with a message naming the plugin and the tool. */
export function validatePluginTool(spec: PluginToolSpec, pluginId: string): void {
  const where = `plugin ${pluginId}: tool ${String(spec?.name)}`;
  if (typeof spec?.name !== "string" || !isValidPluginToolName(spec.name)) throw new Error(`${where}: invalid name or a prefix reserved for core tools`);
  if (!Array.isArray(spec.anyOf) || !spec.anyOf.length) throw new Error(`${where}: anyOf needs at least one capability`);
  if (!(spec.schema instanceof z.ZodObject)) throw new Error(`${where}: schema must be a z.object`);
  if (typeof spec.execute !== "function") throw new Error(`${where}: execute must be a function`);
}

const TYPED_ARRAY_LENGTH = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get as (this: unknown) => number;

/**
 * The host's own copy of what a plugin handed over, or nothing when it is not a byte array of an acceptable size.
 * The length is read from the array itself (a proxy or a subclass cannot answer for it), and everything after
 * works on the copy, so the bytes that were checked are the bytes that are sent.
 */
function ownBytes(bytes: unknown): Uint8Array | undefined {
  try {
    if (!(bytes instanceof Uint8Array)) return undefined;
    const length = TYPED_ARRAY_LENGTH.call(bytes);
    if (length === 0 || length > MAX_IMAGE_BYTES) return undefined;
    const copy = new Uint8Array(length);
    copy.set(bytes);
    return copy.byteLength === length ? copy : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a tool image would be seen; a failed look-up offers none instead of failing the tool. */
function seesImages(t: ToolContext): boolean {
  try {
    return turnModelsSeeImages(t.services.repos);
  } catch {
    return false;
  }
}

/** The core tool of a plugin tool; the executor's RBAC, scope and privacy rules apply unchanged. */
export function wrapPluginTool(spec: PluginToolSpec, pluginId: string, lifetime: ToolLifetime, bindings: ToolBindings): AnyToolSpec {
  validatePluginTool(spec, pluginId);
  // Read once: what a plugin does to its object after registering it changes nothing here. The name in
  // particular is the approved one, and it is the consumer a vault secret may name (`tool:<name>`).
  const { name, description, schema, execute } = spec;
  const timeoutMs = Math.min(Math.max(spec.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS, 1_000), MAX_TOOL_TIMEOUT_MS);
  const ownerDmOnly = Boolean(spec.ownerDmOnly) || spec.anyOf.includes("system");

  return {
    name,
    description,
    schema,
    anyOf: [...spec.anyOf],
    scopes: [...(spec.scopes ?? DEFAULT_SCOPES)],
    ownerDmOnly,
    visible: (t) => lifetime.active() && (lifetime.enabledIn?.(t.scope.key) ?? true),
    phase: 3,
    group: `plugin:${pluginId}`,
    async execute(args: unknown, t: ToolContext) {
      if (!lifetime.active() || lifetime.enabledIn?.(t.scope.key) === false) throw new PluginToolError(`Tool ${name} is currently unavailable.`);
      const controller = new AbortController();
      const turn = t.turn
        ? {
            ...(t.turn.turnId ? { id: t.turn.turnId } : {}),
            ...(t.turn.replyToUserId ? { replyToUserId: t.turn.replyToUserId } : {}),
            ...(t.turn.replyToMessageId ? { replyToMessageId: t.turn.replyToMessageId } : {}),
            ...(t.turn.triggerMessageId ? { triggerMessageId: t.turn.triggerMessageId } : {}),
            ...(t.turn.threadId ? { threadId: t.turn.threadId } : {}),
          }
        : undefined;
      const ctx: PluginToolContext = {
        caller: { id: t.caller.id, name: t.caller.displayName, isOwner: t.caller.isOwner, capabilities: [...t.caller.caps] },
        chat: { scopeKey: t.scope.key, type: t.scope.type, instanceId: t.scope.instanceId, chatId: t.scope.chatId, title: t.chatTitle },
        isOwnerDm: t.isOwnerDm,
        ...(t.job ? { job: { id: t.job.id, title: t.job.title } } : {}),
        ...(turn ? { turn } : {}),
        signal: AbortSignal.any([controller.signal, lifetime.signal]),
        storage: bindings.storageFor(t.scope.key),
        http: bindings.httpFor(t.caller.isOwner, name),
      };
      // Images for the model: only what a vision model can take, recognised by content, within the turn's own cap,
      // and only while the call runs. Like every tool image they are never stored and reach the model as untrusted.
      const images: LlmImagePart[] = [];
      let open = true;
      const left = Math.max(0, t.limits?.remainingImages ?? MAX_IMAGES_PER_TURN);
      const room = t.job || left === 0 || !seesImages(t) ? 0 : Math.min(MAX_TOOL_IMAGES_PER_CALL, left);
      if (room > 0) {
        ctx.images = {
          get remaining() { return open ? room - images.length : 0; },
          attach(bytes: Uint8Array): number | false {
            if (!open || images.length >= room) return false;
            const own = ownBytes(bytes);
            const mimeType = own && imageMime(own);
            if (!own || !mimeType) return false;
            images.push({ type: "image", mimeType, base64: Buffer.from(own.buffer, own.byteOffset, own.byteLength).toString("base64") });
            // The number the agent loop writes beside this image: it counts every image of the turn.
            return MAX_IMAGES_PER_TURN - left + images.length;
          },
        };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error("timeout"));
          reject(new PluginToolError(`Tool ${name} did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped.`));
        }, timeoutMs);
      });
      try {
        const result = await lifetime.track(() => Promise.race([execute.call(spec, args as never, ctx), timeout]));
        return images.length ? new ToolImageOutput(result, [...images]) : result;
      } finally {
        open = false;
        // A context the plugin keeps holds no picture.
        images.length = 0;
        clearTimeout(timer);
      }
    },
  };
}
