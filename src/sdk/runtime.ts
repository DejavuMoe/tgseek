/**
 * Turns an SDK extension plugin into a regular kernel `PluginDefinition`
 * (§8.3). The plugin only receives `PluginApi`; every registration goes
 * through a Cordis `ctx.effect()`, so disabling, reloading or stopping the
 * plugin undoes it in LIFO order like any built-in plugin.
 */
import { existsSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "cordis";
import { z } from "zod";
import { redact } from "../logger";
import { runAgentLoop } from "../llm/agent-loop";
import { GitHubReadOnlyClient, AdvisoryLookupClient, GITHUB_API_BASE, type ReadOnlyHttpClient } from "../connectors";
import type { RequestCredential } from "../connectors/http-ro";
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
const playbookStage = new AsyncLocalStorage<{ run: PlaybookContext; byOwner: boolean; dryRun?: boolean; active: boolean }>();
const DEFAULT_SCOPES: readonly ScopeType[] = ["chat", "dm"];

/** Services an extension plugin is mounted with; it stays pending until all exist. */
export const EXTENSION_INJECT = ["repos", "tools", "tasks", "log", "appConfig", "playbooks", "secrets", "http"];

/** Kernel definition for an SDK plugin; each call gets its own contribution tracking. */
export function toPluginDefinition(plugin: AnyExtensionPlugin): AnyPluginDefinition {
  return extensionDefinition(plugin, "compiled");
}

export function toDeclarativePluginDefinition(plugin: AnyExtensionPlugin): AnyPluginDefinition {
  return extensionDefinition(plugin, "declarative");
}

function extensionDefinition(plugin: AnyExtensionPlugin, source: "compiled" | "declarative"): AnyPluginDefinition {
  if (!PLUGIN_ID_RE.test(plugin.id)) throw new Error(`invalid extension plugin id: ${plugin.id}`);
  let live: PluginContributions = { tools: [], playbooks: [], intervals: 0 };
  let drain: (() => Promise<void>) | undefined;
  return {
    drain: async () => { await drain?.(); },
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    version: plugin.version,
    kind: "extension",
    source,
    risk: plugin.risk ?? "safe",
    templateIds: plugin.templateIds,
    defaultEnabled: plugin.risk !== "dangerous" && (plugin.defaultEnabled ?? false),
    configSchema: plugin.config ?? z.object({}),
    inject: EXTENSION_INJECT,
    contributions: () => ({ tools: [...live.tools], playbooks: [...live.playbooks], intervals: live.intervals }),
    async apply(ctx: Context, config: unknown) {
      const mounted: PluginContributions = { tools: [], playbooks: [], intervals: 0 };
      const controller = new AbortController();
      const ready = Promise.withResolvers<void>();
      const pending = new Set<Promise<unknown>>();
      let active = false;
      const lifetime = {
        ready: ready.promise,
        signal: controller.signal,
        active: () => active && !controller.signal.aborted,
        async track<T>(work: () => Promise<T>) {
          const promise = work();
          pending.add(promise);
          try { return await promise; }
          finally { pending.delete(promise); }
        },
      };
      live = mounted;
      drain = async () => {
        controller.abort();
        await Promise.allSettled(pending);
      };
      // Registered first, so it runs last on dispose.
      ctx.effect(() => () => {
        controller.abort();
        if (live === mounted) {
          live = { tools: [], playbooks: [], intervals: 0 };
          drain = undefined;
        }
      }, "contributions");
      try {
        await plugin.setup(createPluginApi(ctx, plugin, config, mounted, lifetime, source));
        active = true;
      } finally { ready.resolve(); }
    },
  };
}

interface MountLifetime {
  ready: Promise<void>;
  signal: AbortSignal;
  active(): boolean;
  track<T>(work: () => Promise<T>): Promise<T>;
}

function createPluginApi(ctx: Context, plugin: AnyExtensionPlugin, config: unknown, contributions: PluginContributions, lifetime: MountLifetime, source: "compiled" | "declarative"): PluginApi {
  const pluginId = plugin.id;
  const log = ctx.log.child({ plugin: pluginId });
  const storageFor = (scopeKey: string) => createStorage(ctx.repos.pluginKv, pluginId, scopeKey);
  const httpFor = (byOwner: boolean, toolName?: string) => createHttp(ctx.http, ctx.secrets, pluginId, byOwner, source === "compiled" ? toolName : undefined, source);

  return {
    id: pluginId,
    config,
    timeZone: ctx.appConfig.timeZone,
    log,
    storage: storageFor(""),
    http: httpFor(true),

    tool(spec) {
      const guarded = plugin.risk === "dangerous" ? { ...spec, anyOf: ["system"], scopes: ["dm"], ownerDmOnly: true } : spec;
      const internal = toToolSpec(guarded as ExtensionToolSpec, plugin, lifetime, storageFor, httpFor);
      ctx.tools.registerOn(ctx, internal);
      contributions.tools.push(internal.name);
    },

    playbook(def) {
      if (!PLAYBOOK_ID_RE.test(def.id)) throw new Error(`plugin ${pluginId}: invalid playbook id ${def.id}`);
      const scoped = <P>(run: PlaybookContext<P>, analyze: boolean): ExtensionPlaybookContext<P> => {
        const requireRun = () => {
          const stage = playbookStage.getStore();
          if (!stage?.active || stage.run !== run) throw new PluginToolError("Playbook run has ended");
        };
        let used = false;
        return {
          params: run.params, byOwner: run.byOwner, now: run.now, signal: run.signal, timeZone: run.timeZone,
          lastSuccessfulRunAt: run.lastSuccessfulRunAt, addGap: run.addGap,
          storage: storageFor(run.job.scopeKey), http: createHttp(run.http, run.vault, pluginId, run.byOwner, undefined, source),
          instructionPrompt: run.job.instructionPrompt,
          analysis: async ({ messages, tools, maxIterations = 1 }) => {
            requireRun();
            if (!analyze || used || !Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 15)
              throw new PluginToolError("Invalid playbook analysis request");
            used = true;
            const { text, hitIterationLimit } = await runAgentLoop(run.llm, { slot: "planner", sessionKey: `playbook:${run.job.id}`,
              messages, tools, maxIterations, signal: run.signal, log: run.log });
            return { text, hitIterationLimit };
          },
          githubReaders: ({ secretName, apiBase = GITHUB_API_BASE, osvApiBase, nvdApiBase, kevUrl }) => {
            requireRun();
            const base = new URL(apiBase).href.replace(/\/+$/, "");
            const http: Pick<ReadOnlyHttpClient, "paginateRest" | "requestJson"> = {
              requestJson: (input) => { requireRun(); return run.http.requestJson(input); },
              paginateRest: (input) => { requireRun(); return run.http.paginateRest(input); },
            };
            let token: string | undefined;
            if (secretName) {
              if (!run.byOwner) throw new PluginToolError("Only the owner may bind credentials");
              if (!run.vault?.configured) throw new PluginToolError("Secrets vault is unavailable");
              token = run.vault.resolveForPlugin(secretName, pluginId, { url: base, header: "authorization" }).value;
            }
            return {
              github: new GitHubReadOnlyClient(http, { token, apiBase: base, byOwner: run.byOwner }),
              advisory: new AdvisoryLookupClient(http, { githubToken: token, githubApiBase: base, osvApiBase, nvdApiBase, kevUrl, byOwner: run.byOwner }),
            };
          },
        };
      };
      const stage = async <P, R>(run: PlaybookContext<P>, fn: (ctx: ExtensionPlaybookContext<P>) => R | Promise<R>, analyze = false): Promise<R> => {
        const stage = { run, byOwner: run.byOwner, dryRun: run.dryRun, active: true };
        try { return await playbookStage.run(stage, () => fn(scoped(run, analyze))); }
        finally { stage.active = false; }
      };
      ctx.effect(() => ctx.playbooks.register({
        ...def, secretConsumer: `plugin:${pluginId}`,
        collect: (run, prev) => stage(run, (ctx) => def.collect(ctx, prev)),
        analyze: def.analyze && ((run, collected, prev) => stage(run, (ctx) => def.analyze!(ctx, collected, prev), true)),
        render: (run, input) => stage(run, (ctx) => def.render(ctx, input)),
      }, pluginId), `playbook:${def.id}`);
      contributions.playbooks.push(def.id);
    },

    every(ms, fn, options = {}) {
      if (!Number.isFinite(ms) || ms < MIN_INTERVAL_MS) {
        throw new Error(`plugin ${pluginId}: every() needs at least ${MIN_INTERVAL_MS} ms`);
      }
      ctx.effect(() => {
        let running = false;
        const tick = () => {
          if (running || !lifetime.active()) return;
          running = true;
          const started = ctx.tasks.spawn(
            async () => {
              try {
                await lifetime.track(async () => fn(lifetime.signal));
              } finally {
                running = false;
              }
            },
            (err) => log.error("plugin interval failed", { err }),
          );
          if (!started) running = false;
        };
        const timer = setInterval(tick, ms);
        if (options.immediate) void lifetime.ready.then(tick);
        return () => {
          clearInterval(timer);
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
  plugin: AnyExtensionPlugin,
  lifetime: MountLifetime,
  storageFor: (scopeKey: string) => PluginStorage,
  httpFor: (byOwner: boolean, toolName?: string) => PluginHttp,
): AnyToolSpec {
  const where = `plugin ${plugin.id}: tool ${spec.name}`;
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
    visible: (t) => lifetime.active() && (plugin.risk !== "dangerous" || (t.caller.isOwner && !t.job)),
    phase: 3,
    async execute(args: unknown, t: ToolContext) {
      const controller = new AbortController();
      const ctx: ExtensionToolContext = {
        caller: { id: t.caller.id, name: t.caller.displayName, isOwner: t.caller.isOwner, capabilities: [...t.caller.caps] },
        chat: { scopeKey: t.scope.key, type: t.scope.type, instanceId: t.scope.instanceId, chatId: t.scope.chatId, title: t.chatTitle },
        isOwnerDm: t.isOwnerDm,
        ...(plugin.risk === "dangerous" && !t.job && t.isOwnerDm && t.caller.isOwner &&
          t.caller.caps.has("system") ? { runtimeInfo: { operation: "shell.runtime-info" as const,
            available: existsSync("/bin/sh"), platform: process.platform, arch: process.arch } } : {}),
        ...(t.job ? { job: { id: t.job.id, title: t.job.title } } : {}),
        signal: AbortSignal.any([controller.signal, lifetime.signal]),
        storage: storageFor(t.scope.key),
        http: httpFor(t.caller.isOwner, spec.name),
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error("timeout"));
          reject(new PluginToolError(`工具 ${spec.name} 超过 ${Math.round(timeoutMs / 1000)} 秒没有完成，已停止。`));
        }, timeoutMs);
      });
      try {
        return await lifetime.track(() => Promise.race([spec.execute(args as never, ctx), timeout]));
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

export function createHttp(
  client: ReadOnlyHttpClient,
  vault: (Pick<SecretsVault, "configured" | "resolveForPlugin"> & Partial<Pick<SecretsVault, "resolveForTool" | "resolveForPlaybook">>) | undefined,
  pluginId: string,
  byOwner: boolean,
  toolName?: string,
  source: "compiled" | "declarative" | "template" = "compiled",
): PluginHttp {
  const boundStage = playbookStage.getStore();
  const credentialFor = (url: string, auth: PluginRequestOptions["auth"]): RequestCredential | undefined => {
    if (!auth) return undefined;
    if (source !== "compiled" && !byOwner) throw new PluginToolError("Only the owner may bind credentials");
    const current = playbookStage.getStore();
    if (boundStage?.byOwner === false || current?.byOwner === false || current?.active === false || (boundStage && boundStage.run !== current?.run)) {
      throw new PluginToolError("只有主人创建的任务可以使用凭据。");
    }
    if (!vault?.configured) throw new PluginToolError("凭据保险箱还没有启用，无法使用凭据。");
    const header = auth.header ?? "Authorization";
    const scheme = auth.scheme ?? "Bearer";
    const target = { url, header };
    try {
      const resolved = source === "template"
        ? vault.resolveForPlaybook!(auth.secret, pluginId, target)
        : vault.resolveForPlugin(auth.secret, pluginId, target);
      return { header, scheme, value: resolved.value };
    } catch {
      if (toolName && byOwner && vault.resolveForTool) {
        try {
          return { header, scheme, value: vault.resolveForTool(auth.secret, toolName, target).value };
        } catch { /* Use the same error for all denied credential requests. */ }
      }
      throw new PluginToolError(`凭据 ${auth.secret} 不存在，或没有授权给插件 ${pluginId}。请在管理后台的凭据保险箱里勾选它。`);
    }
  };
  return {
    async getText(url, options = {}) {
      const { bytes, ...res } = await client.getBytes({ ...options, url, byOwner });
      return { ...res, text: redact(new TextDecoder().decode(bytes)) };
    },
    async getJson<T>(url: string, options: PluginRequestOptions = {}) {
      const res = await client.requestJson<T>({
        url, method: "GET", headers: options.headers, credential: credentialFor(url, options.auth),
        signal: options.signal, byOwner, maxBytes: options.maxBytes,
      });
      return { status: res.status, ok: res.ok, url: res.url, headers: res.headers, data: res.data, rawText: res.rawText };
    },
    async head(url, options = {}) {
      const res = await client.requestJson({
        url, method: "HEAD", headers: options.headers, credential: credentialFor(url, options.auth), signal: options.signal, byOwner,
      });
      return { status: res.status, ok: res.ok, url: res.url, headers: res.headers };
    },
    async graphql<T>(url: string, query: string, variables?: Record<string, unknown>, options: PluginRequestOptions = {}) {
      return client.graphqlQuery<T>({
        url, query, variables, headers: options.headers, credential: credentialFor(url, options.auth),
        signal: options.signal, byOwner, maxBytes: options.maxBytes,
      });
    },
  };
}
