/**
 * Turns an SDK extension plugin into a regular kernel `PluginDefinition`
 * (§8.3). The plugin only receives `PluginApi`; every registration goes
 * through a Cordis `ctx.effect()`, so disabling, reloading or stopping the
 * plugin undoes it in LIFO order like any built-in plugin.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "cordis";
import { z } from "zod";
import type { ReadOnlyHttpClient } from "../connectors";
import type { PluginKvRepo } from "../db/repo/plugin-kv";
import type { AnyPluginDefinition, PluginContributions } from "../kernel/plugin-manager";
import type { PlaybookContext } from "../playbooks/types";
import type { ScopeType } from "../scope";
import type { SecretsVault } from "../secrets/vault";
import type { AnyToolSpec } from "../tools/executor";
import type { ToolContext } from "../tools/types";
import { PluginStorageError, PluginToolError } from "./errors";
import type {
  AnyExtensionPlugin,
  ExtensionPlaybookContext,
  ExtensionToolContext,
  ExtensionToolSpec,
  PluginApi,
  PluginHttp,
  PluginRequestOptions,
  PluginStorage,
} from "./types";

export const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,47}$/;
export const PLAYBOOK_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;
export const MIN_INTERVAL_MS = 60_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const MAX_TOOL_TIMEOUT_MS = 120_000;
export const STORAGE_LIMITS = Object.freeze({ keyChars: 200, valueBytes: 64 * 1024, entries: 5_000 });
// Apply stage restrictions even to plugin-wide handles captured during setup.
const playbookStage = new AsyncLocalStorage<Pick<PlaybookContext, "byOwner" | "dryRun">>();
const DEFAULT_SCOPES: readonly ScopeType[] = ["chat", "dm"];

/** Services an extension plugin is mounted with; it stays pending until all exist. */
export const EXTENSION_INJECT = ["repos", "tools", "tasks", "log", "appConfig", "playbooks", "secrets", "http"];

/** Kernel definition for an SDK plugin; each call gets its own contribution tracking. */
export function toPluginDefinition(plugin: AnyExtensionPlugin): AnyPluginDefinition {
  if (!PLUGIN_ID_RE.test(plugin.id)) throw new Error(`invalid extension plugin id: ${plugin.id}`);
  let live: PluginContributions = { tools: [], playbooks: [], intervals: 0 };
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    version: plugin.version,
    kind: "extension",
    defaultEnabled: plugin.defaultEnabled ?? false,
    configSchema: plugin.config ?? z.object({}),
    inject: EXTENSION_INJECT,
    contributions: () => ({ tools: [...live.tools], playbooks: [...live.playbooks], intervals: live.intervals }),
    async apply(ctx: Context, config: unknown) {
      const mounted: PluginContributions = { tools: [], playbooks: [], intervals: 0 };
      live = mounted;
      // Registered first, so it runs last on dispose.
      ctx.effect(() => () => {
        if (live === mounted) live = { tools: [], playbooks: [], intervals: 0 };
      }, "contributions");
      await plugin.setup(createPluginApi(ctx, plugin.id, config, mounted));
    },
  };
}

function createPluginApi(ctx: Context, pluginId: string, config: unknown, contributions: PluginContributions): PluginApi {
  const log = ctx.log.child({ plugin: pluginId });
  const storageFor = (scopeKey: string) => createStorage(ctx.repos.pluginKv, pluginId, scopeKey);
  const httpFor = (byOwner: boolean) => createHttp(ctx.http, ctx.secrets, pluginId, byOwner);

  return {
    id: pluginId,
    config,
    timeZone: ctx.appConfig.timeZone,
    log,
    storage: storageFor(""),
    http: httpFor(true),

    tool(spec) {
      const internal = toToolSpec(spec as ExtensionToolSpec, pluginId, storageFor, httpFor);
      ctx.tools.registerOn(ctx, internal);
      contributions.tools.push(internal.name);
    },

    playbook(def) {
      if (!PLAYBOOK_ID_RE.test(def.id)) throw new Error(`plugin ${pluginId}: invalid playbook id ${def.id}`);
      const scoped = <P>(run: PlaybookContext<P>): ExtensionPlaybookContext<P> => ({
        params: run.params, now: run.now, signal: run.signal, timeZone: run.timeZone,
        lastSuccessfulRunAt: run.lastSuccessfulRunAt, addGap: run.addGap,
        storage: storageFor(run.job.scopeKey), http: httpFor(run.byOwner),
      });
      const stage = <P, R>(run: PlaybookContext<P>, fn: (ctx: ExtensionPlaybookContext<P>) => R) =>
        playbookStage.run({ byOwner: run.byOwner, dryRun: run.dryRun }, () => fn(scoped(run)));
      ctx.effect(() => ctx.playbooks.register({
        ...def, secretConsumer: `plugin:${pluginId}`,
        collect: (run, prev) => stage(run, (ctx) => def.collect(ctx, prev)),
        analyze: def.analyze && ((run, collected, prev) => stage(run, (ctx) => def.analyze!(ctx, collected, prev))),
        render: (run, input) => stage(run, (ctx) => def.render(ctx, input)),
      }, pluginId), `playbook:${def.id}`);
      contributions.playbooks.push(def.id);
    },

    every(ms, fn, options = {}) {
      if (!Number.isFinite(ms) || ms < MIN_INTERVAL_MS) {
        throw new Error(`plugin ${pluginId}: every() needs at least ${MIN_INTERVAL_MS} ms`);
      }
      ctx.effect(() => {
        const controller = new AbortController();
        let running = false;
        const tick = () => {
          if (running || controller.signal.aborted) return;
          running = true;
          const started = ctx.tasks.spawn(
            async () => {
              try {
                await fn(controller.signal);
              } finally {
                running = false;
              }
            },
            (err) => log.error("plugin interval failed", { err }),
          );
          if (!started) running = false;
        };
        const timer = setInterval(tick, ms);
        if (options.immediate) queueMicrotask(tick);
        return () => {
          clearInterval(timer);
          controller.abort(new Error("plugin stopped"));
        };
      }, "plugin:every");
      contributions.intervals++;
    },

    onDispose(fn) {
      ctx.effect(() => () => fn(), "plugin:dispose");
    },
  };
}

/** Wraps an extension tool in a core `ToolSpec`: the executor's RBAC, scope and privacy rules apply unchanged. */
function toToolSpec(
  spec: ExtensionToolSpec,
  pluginId: string,
  storageFor: (scopeKey: string) => PluginStorage,
  httpFor: (byOwner: boolean) => PluginHttp,
): AnyToolSpec {
  const where = `plugin ${pluginId}: tool ${spec.name}`;
  if (!TOOL_NAME_RE.test(spec.name) || spec.name.startsWith("sys_")) throw new Error(`${where}: invalid name`);
  if (!spec.anyOf?.length) throw new Error(`${where}: anyOf needs at least one capability`);
  if (!(spec.schema instanceof z.ZodObject)) throw new Error(`${where}: schema must be a z.object`);
  const timeoutMs = Math.min(Math.max(spec.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS, 1_000), MAX_TOOL_TIMEOUT_MS);
  const ownerDmOnly = Boolean(spec.ownerDmOnly) || spec.anyOf.includes("system");

  return {
    name: spec.name,
    description: spec.description,
    schema: spec.schema,
    anyOf: [...spec.anyOf],
    scopes: [...(spec.scopes ?? DEFAULT_SCOPES)],
    ownerDmOnly,
    phase: 3,
    async execute(args: unknown, t: ToolContext) {
      const controller = new AbortController();
      const ctx: ExtensionToolContext = {
        caller: { id: t.caller.id, name: t.caller.displayName, isOwner: t.caller.isOwner, capabilities: [...t.caller.caps] },
        chat: { scopeKey: t.scope.key, type: t.scope.type, chatId: t.scope.chatId, title: t.chatTitle },
        isOwnerDm: t.isOwnerDm,
        ...(t.job ? { job: { id: t.job.id, title: t.job.title } } : {}),
        signal: controller.signal,
        storage: storageFor(t.scope.key),
        http: httpFor(t.caller.isOwner),
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error("timeout"));
          reject(new PluginToolError(`工具 ${spec.name} 超过 ${Math.round(timeoutMs / 1000)} 秒没有完成，已停止。`));
        }, timeoutMs);
      });
      try {
        return await Promise.race([spec.execute(args as never, ctx), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function createStorage(repo: PluginKvRepo, pluginId: string, scopeKey: string): PluginStorage {
  const preview = playbookStage.getStore()?.dryRun;
  const requireWritable = () => {
    if (preview || playbookStage.getStore()?.dryRun) throw new PluginStorageError("试跑期间插件存储为只读。");
  };
  const checkKey = (key: string) => {
    if (typeof key !== "string" || key.length === 0 || key.length > STORAGE_LIMITS.keyChars) {
      throw new PluginStorageError(`storage key must be 1–${STORAGE_LIMITS.keyChars} characters`);
    }
  };
  return {
    get<T>(key: string): T | undefined {
      checkKey(key);
      const raw = repo.get(pluginId, scopeKey, key);
      if (raw === null) return undefined;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return undefined;
      }
    },
    set(key, value) {
      requireWritable();
      checkKey(key);
      const json = JSON.stringify(value);
      if (json === undefined) throw new PluginStorageError("storage values must be JSON-serializable");
      if (Buffer.byteLength(json, "utf8") > STORAGE_LIMITS.valueBytes) {
        throw new PluginStorageError(`storage values are limited to ${STORAGE_LIMITS.valueBytes / 1024} KiB`);
      }
      if (!repo.has(pluginId, scopeKey, key) && repo.count(pluginId) >= STORAGE_LIMITS.entries) {
        throw new PluginStorageError(`plugin storage is limited to ${STORAGE_LIMITS.entries} entries`);
      }
      repo.set(pluginId, scopeKey, key, json);
    },
    delete(key) {
      requireWritable();
      checkKey(key);
      return repo.delete(pluginId, scopeKey, key);
    },
    keys(prefix = "") {
      return repo.keys(pluginId, scopeKey, prefix);
    },
  };
}

function createHttp(
  client: ReadOnlyHttpClient,
  vault: Pick<SecretsVault, "configured" | "resolveForPlugin"> | undefined,
  pluginId: string,
  byOwner: boolean,
): PluginHttp {
  const delegatedPlaybook = playbookStage.getStore()?.byOwner === false;
  const headersFor = (options: PluginRequestOptions = {}): Record<string, string> => {
    const headers = { ...options.headers };
    const auth = options.auth;
    if (!auth) return headers;
    if (delegatedPlaybook || playbookStage.getStore()?.byOwner === false) {
      throw new PluginToolError("只有主人创建的任务可以使用凭据。");
    }
    if (!vault?.configured) throw new PluginToolError("凭据保险箱还没有启用，无法使用凭据。");
    let value: string;
    try {
      value = vault.resolveForPlugin(auth.secret, pluginId).value;
    } catch {
      throw new PluginToolError(`凭据 ${auth.secret} 不存在，或没有授权给插件 ${pluginId}。请在管理后台的凭据保险箱里勾选它。`);
    }
    const scheme = auth.scheme ?? "Bearer";
    headers[auth.header ?? "Authorization"] = scheme ? `${scheme} ${value}` : value;
    return headers;
  };
  return {
    async getJson<T>(url: string, options: PluginRequestOptions = {}) {
      const res = await client.requestJson<T>({
        url, method: "GET", headers: headersFor(options), signal: options.signal, byOwner, maxBytes: options.maxBytes,
      });
      return { status: res.status, ok: res.ok, url: res.url, headers: res.headers, data: res.data, rawText: res.rawText };
    },
    async head(url, options = {}) {
      const res = await client.requestJson({ url, method: "HEAD", headers: headersFor(options), signal: options.signal, byOwner });
      return { status: res.status, ok: res.ok, url: res.url, headers: res.headers };
    },
    async graphql<T>(url: string, query: string, variables?: Record<string, unknown>, options: PluginRequestOptions = {}) {
      return client.graphqlQuery<T>({
        url, query, variables, headers: headersFor(options), signal: options.signal, byOwner, maxBytes: options.maxBytes,
      });
    },
  };
}
