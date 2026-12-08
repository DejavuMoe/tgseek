/**
 * Turns an SDK plugin into a kernel `PluginDefinition` (§8.3). The plugin only
 * receives `PluginApi`; every registration goes through a Cordis
 * `ctx.effect()`, so disabling, reloading, upgrading or stopping the plugin
 * undoes it in LIFO order.
 *
 * The facade is also where permissions are enforced: a call that the plugin's
 * grant (its manifest, or its own declaration when it is compiled in) does not
 * cover throws `PluginPermissionError` and registers nothing.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "cordis";
import { z } from "zod";
import type { InstanceBase } from "../channels/drivers";
import { AdvisoryLookupClient, GITHUB_API_BASE, GitHubReadOnlyClient, type ReadOnlyHttpClient } from "../connectors";
import type { RequestCredential } from "../connectors/http-ro";
import type { PluginKvRepo } from "../db/repo/plugin-kv";
import type { AnyPluginDefinition, PluginContributions } from "../kernel/plugin-manager";
import { runAgentLoop } from "../llm/agent-loop";
import { redact } from "../logger";
import type { PlaybookContext } from "../playbooks/types";
import { PLATFORM_ID_RE, PLAYBOOK_ID_RE, PLUGIN_ID_RE, TOOL_NAME_RE } from "../plugins/ids";
import { effectiveRisk, hostAllowed, normalizePermissions, permits, type PermissionGrant, type PluginManifest } from "../plugins/permissions";
import type { ScopeType } from "../scope";
import { channelConsumer, isSecretConsumerAllowed, pluginConsumer, type SecretsVault } from "../secrets/vault";
import type { AnyToolSpec } from "../tools/executor";
import type { ToolContext } from "../tools/types";
import { PluginPermissionError, PluginStorageError, PluginToolError } from "./errors";
import {
  PLUGIN_SCHEMA_VERSION,
  type AnyPlugin,
  type ChannelInstanceContext,
  type ChannelSecrets,
  type PermissionDomain,
  type PluginApi,
  type PluginHttp,
  type PluginPlaybookContext,
  type PluginRequestOptions,
  type PluginSecrets,
  type PluginStorage,
  type PluginToolContext,
  type PluginToolSpec,
} from "./types";

export { PLAYBOOK_ID_RE, PLUGIN_ID_RE, TOOL_NAME_RE } from "../plugins/ids";
export const MIN_INTERVAL_MS = 60_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const MAX_TOOL_TIMEOUT_MS = 120_000;
export const STORAGE_LIMITS = Object.freeze({ keyChars: 200, valueBytes: 64 * 1024, entries: 5_000 });
// Apply stage restrictions even to plugin-wide handles captured during setup.
const playbookStage = new AsyncLocalStorage<{ run: PlaybookContext; byOwner: boolean; dryRun?: boolean; active: boolean }>();
const DEFAULT_SCOPES: readonly ScopeType[] = ["chat", "dm"];

/** Services a plugin is mounted with; it stays pending until all exist. */
export const PLUGIN_INJECT = ["repos", "tools", "tasks", "log", "appConfig", "playbooks", "secrets", "http"];

type Vault = Pick<SecretsVault, "configured" | "resolveForPlugin"> &
  Partial<Pick<SecretsVault, "resolveForTool" | "resolveForChannel" | "list">>;

export interface PluginDefinitionOptions {
  /** The installed manifest: authoritative for risk, category and permissions. */
  manifest?: PluginManifest;
  /** `compiled` plugins are part of the binary; `installed` ones are bundles under `<DATA_DIR>/plugins`. */
  source?: "compiled" | "installed";
}

/** The permissions a plugin runs with: its manifest when installed, its own declaration when compiled in. */
export function grantOf(plugin: AnyPlugin, manifest?: PluginManifest): PermissionGrant {
  return manifest
    ? { risk: manifest.risk, permissions: manifest.permissions }
    : { risk: plugin.risk ?? "safe", permissions: normalizePermissions(plugin.permissions) };
}

/** Kernel definition for an SDK plugin; each call gets its own contribution tracking. */
export function toPluginDefinition(plugin: AnyPlugin, options: PluginDefinitionOptions = {}): AnyPluginDefinition {
  if (!PLUGIN_ID_RE.test(plugin.id)) throw new Error(`invalid plugin id: ${plugin.id}`);
  if (plugin.schemaVersion !== PLUGIN_SCHEMA_VERSION) throw new Error(`plugin ${plugin.id}: unsupported schemaVersion ${String(plugin.schemaVersion)}`);
  const { manifest } = options;
  const grant = grantOf(plugin, manifest);
  const none = (): PluginContributions => ({ tools: [], playbooks: [], channels: [], intervals: 0 });
  let live = none();
  let drain: (() => Promise<void>) | undefined;
  return {
    drain: async () => { await drain?.(); },
    id: plugin.id,
    name: manifest?.name ?? plugin.name,
    description: manifest?.description ?? plugin.description,
    version: plugin.version,
    kind: "extension",
    source: options.source ?? "compiled",
    risk: effectiveRisk(grant),
    category: manifest?.category ?? plugin.category ?? "general",
    permissions: grant.permissions,
    templateIds: grant.permissions.automation.filter((entry) => entry.startsWith("playbook:")).map((entry) => entry.slice(9)),
    // Nothing a plugin ships turns itself on: the operator enables it.
    defaultEnabled: false,
    configSchema: plugin.configSchema ?? z.object({}),
    inject: grant.permissions.channel.length > 0 ? [...PLUGIN_INJECT, "channelDrivers"] : PLUGIN_INJECT,
    contributions: () => ({ tools: [...live.tools], playbooks: [...live.playbooks], channels: [...live.channels], intervals: live.intervals }),
    async apply(ctx: Context, config: unknown) {
      const mounted = none();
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
          live = none();
          drain = undefined;
        }
      }, "contributions");
      try {
        await plugin.setup(createPluginApi(ctx, plugin, grant, config, mounted, lifetime));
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

function createPluginApi(ctx: Context, plugin: AnyPlugin, grant: PermissionGrant, config: unknown, contributions: PluginContributions, lifetime: MountLifetime): PluginApi {
  const pluginId = plugin.id;
  const log = ctx.log.child({ plugin: pluginId });
  const allow = (domain: PermissionDomain, entry: string) => {
    if (!permits(domain, grant.permissions[domain], entry)) throw new PluginPermissionError(pluginId, domain, entry);
  };
  const storageFor = (scopeKey: string, scope: "plugin" | "chat") =>
    createStorage(ctx.repos.pluginKv, pluginId, scopeKey, () => allow("storage", scope));
  const httpFor = (byOwner: boolean, toolName?: string) =>
    createHttp({ client: ctx.http, vault: ctx.secrets, pluginId, byOwner, toolName, grant });

  return {
    id: pluginId,
    config,
    timeZone: ctx.appConfig.timeZone,
    log,
    storage: storageFor("", "plugin"),
    http: httpFor(true),
    secrets: createSecrets(ctx.secrets, pluginConsumer(pluginId), grant),

    tool(spec) {
      if (typeof spec?.name !== "string") throw new Error(`plugin ${pluginId}: a tool needs a name`);
      allow("tools", spec.name);
      const internal = toToolSpec(spec as PluginToolSpec, plugin, lifetime, (scopeKey) => storageFor(scopeKey, "chat"), httpFor);
      ctx.tools.registerOn(ctx, internal);
      contributions.tools.push(internal.name);
    },

    playbook(def) {
      if (typeof def?.id !== "string" || !PLAYBOOK_ID_RE.test(def.id)) throw new Error(`plugin ${pluginId}: invalid playbook id ${String(def?.id)}`);
      allow("automation", `playbook:${def.id}`);
      const scoped = <P>(run: PlaybookContext<P>, analyze: boolean): PluginPlaybookContext<P> => {
        const requireRun = () => {
          const stage = playbookStage.getStore();
          if (!stage?.active || stage.run !== run) throw new PluginToolError("Playbook run has ended");
        };
        let used = false;
        return {
          params: run.params, byOwner: run.byOwner, now: run.now, signal: run.signal, timeZone: run.timeZone,
          lastSuccessfulRunAt: run.lastSuccessfulRunAt, addGap: run.addGap,
          storage: storageFor(run.job.scopeKey, "chat"),
          http: createHttp({ client: run.http, vault: run.vault, pluginId, byOwner: run.byOwner, grant }),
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
            const checked = <T extends { url: string }>(input: T): T => {
              requireRun();
              allow("network", new URL(input.url).hostname);
              return input;
            };
            const http: Pick<ReadOnlyHttpClient, "paginateRest" | "requestJson"> = {
              requestJson: (input) => run.http.requestJson(checked(input)),
              paginateRest: (input) => run.http.paginateRest(checked(input)),
            };
            let token: string | undefined;
            if (secretName) {
              if (!run.byOwner) throw new PluginToolError("Only the owner may bind credentials");
              if (!run.vault?.configured) throw new PluginToolError("Secrets vault is unavailable");
              const resolved = run.vault.resolveForPlugin(secretName, pluginId, { url: base, header: "authorization" });
              allow("secrets", resolved.kind);
              token = resolved.value;
            }
            return {
              github: new GitHubReadOnlyClient(http, { token, apiBase: base, byOwner: run.byOwner }),
              advisory: new AdvisoryLookupClient(http, { githubToken: token, githubApiBase: base, osvApiBase, nvdApiBase, kevUrl, byOwner: run.byOwner }),
            };
          },
        };
      };
      const stage = async <P, R>(run: PlaybookContext<P>, fn: (ctx: PluginPlaybookContext<P>) => R | Promise<R>, analyze = false): Promise<R> => {
        const stage = { run, byOwner: run.byOwner, dryRun: run.dryRun, active: true };
        try { return await playbookStage.run(stage, () => fn(scoped(run, analyze))); }
        finally { stage.active = false; }
      };
      ctx.effect(() => ctx.playbooks.register({
        ...def, secretConsumer: pluginConsumer(pluginId),
        collect: (run, prev) => stage(run, (ctx) => def.collect(ctx, prev)),
        analyze: def.analyze && ((run, collected, prev) => stage(run, (ctx) => def.analyze!(ctx, collected, prev), true)),
        render: (run, input) => stage(run, (ctx) => def.render(ctx, input)),
      }, pluginId), `playbook:${def.id}`);
      contributions.playbooks.push(def.id);
    },

    channel(driver) {
      if (typeof driver?.platform !== "string" || !PLATFORM_ID_RE.test(driver.platform)) {
        throw new Error(`plugin ${pluginId}: invalid channel platform ${String(driver?.platform)}`);
      }
      allow("channel", driver.platform);
      if (typeof driver.createInstance !== "function" || typeof driver.instanceConfigSchema?.safeParse !== "function") {
        throw new Error(`plugin ${pluginId}: channel driver ${driver.platform} needs createInstance and instanceConfigSchema`);
      }
      const registry = ctx.channelDrivers;
      if (!registry) throw new Error(`plugin ${pluginId}: channel drivers are not available in this runtime`);
      ctx.effect(() => registry.register({
        pluginId,
        driver,
        hosts: grant.permissions.network,
        secretKinds: grant.permissions.secrets,
        context: (base) => createInstanceContext(ctx, pluginId, grant, base),
      }), `channel-driver:${driver.platform}`);
      contributions.channels.push(driver.platform);
    },

    every(ms, fn, options = {}) {
      allow("automation", "interval");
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

/** Everything one channel instance gets: its own log, storage namespace, vault consumer and platform HTTP. */
function createInstanceContext(ctx: Context, pluginId: string, grant: PermissionGrant, base: InstanceBase): ChannelInstanceContext {
  const { instance } = base;
  const consumer = channelConsumer(instance.id);
  const secrets: ChannelSecrets = {
    ...createSecrets(ctx.secrets, consumer, grant),
    resolve(name) {
      const vault = ctx.secrets;
      if (!vault?.configured) throw new Error("the secrets vault is not available");
      const resolved = vault.resolveForChannel(name, instance.id);
      if (!permits("secrets", grant.permissions.secrets, resolved.kind)) throw new PluginPermissionError(pluginId, "secrets", resolved.kind);
      return resolved.value;
    },
  };
  return Object.freeze({
    instanceId: instance.id,
    platform: instance.platform,
    name: instance.name,
    config: base.config,
    proxyMode: instance.proxyMode,
    log: ctx.log.child({ plugin: pluginId, channel: instance.id }),
    // `channel` can never be an instance id, so this namespace cannot collide with a chat scope key.
    storage: createStorage(ctx.repos.pluginKv, pluginId, `channel:${instance.id}`, () => {
      if (!permits("storage", grant.permissions.storage, "plugin")) throw new PluginPermissionError(pluginId, "storage", "plugin");
    }),
    secrets,
    http: base.http,
    ws: base.ws,
    signal: base.signal,
    webhookPath: base.webhookPath,
    wsPath: base.wsPath,
    inbound: base.inbound,
    actions: base.actions,
    verification: base.verification,
    reportStatus: base.reportStatus,
  });
}

/** Wraps a plugin tool in a core `ToolSpec`: the executor's RBAC, scope and privacy rules apply unchanged. */
function toToolSpec(
  spec: PluginToolSpec,
  plugin: AnyPlugin,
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
    visible: () => lifetime.active(),
    phase: 3,
    async execute(args: unknown, t: ToolContext) {
      const controller = new AbortController();
      const ctx: PluginToolContext = {
        caller: { id: t.caller.id, name: t.caller.displayName, isOwner: t.caller.isOwner, capabilities: [...t.caller.caps] },
        chat: { scopeKey: t.scope.key, type: t.scope.type, instanceId: t.scope.instanceId, chatId: t.scope.chatId, title: t.chatTitle },
        isOwnerDm: t.isOwnerDm,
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

function createStorage(repo: PluginKvRepo, pluginId: string, scopeKey: string, allow: () => void): PluginStorage {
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
      allow();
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
      allow();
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
      allow();
      requireWritable();
      checkKey(key);
      return repo.delete(pluginId, scopeKey, key);
    },
    keys(prefix = "") {
      allow();
      return repo.keys(pluginId, scopeKey, prefix);
    },
  };
}

/** Readiness checks against vault metadata; never decrypts anything. */
function createSecrets(vault: Vault | undefined, consumer: string, grant: PermissionGrant): PluginSecrets {
  return {
    consumer,
    has(name) {
      if (!vault?.configured || !vault.list) return false;
      const secret = vault.list().find((item) => item.name === name);
      return Boolean(secret) && isSecretConsumerAllowed(secret!.allowedConsumers, consumer) && permits("secrets", grant.permissions.secrets, secret!.kind);
    },
  };
}

export interface PluginHttpOptions {
  client: ReadOnlyHttpClient;
  vault: Vault | undefined;
  pluginId: string;
  byOwner: boolean;
  /** Lets an owner call fall back to a secret released to `tool:<name>`. */
  toolName?: string;
  grant: PermissionGrant;
}

export function createHttp({ client, vault, pluginId, byOwner, toolName, grant }: PluginHttpOptions): PluginHttp {
  const boundStage = playbookStage.getStore();
  const hosts = grant.permissions.network;
  const allowUrl = (url: string): void => {
    const host = URL.parse(url)?.hostname;
    if (!host || !hostAllowed(hosts, host)) throw new PluginPermissionError(pluginId, "network", host || url);
  };
  /** A redirect may have left the permitted hosts: such a response is never handed to the plugin. */
  const arrived = <T extends { url: string }>(response: T): T => {
    allowUrl(response.url);
    return response;
  };
  const credentialFor = (url: string, auth: PluginRequestOptions["auth"]): RequestCredential | undefined => {
    if (!auth) return undefined;
    const current = playbookStage.getStore();
    if (boundStage?.byOwner === false || current?.byOwner === false || current?.active === false || (boundStage && boundStage.run !== current?.run)) {
      throw new PluginToolError("只有主人创建的任务可以使用凭据。");
    }
    if (!vault?.configured) throw new PluginToolError("凭据保险箱还没有启用，无法使用凭据。");
    const header = auth.header ?? "Authorization";
    const scheme = auth.scheme ?? "Bearer";
    const target = { url, header };
    const denied = () => new PluginToolError(`凭据 ${auth.secret} 不存在，或没有授权给插件 ${pluginId}。请在管理后台的凭据保险箱里勾选它。`);
    let resolved: { kind: string; value: string } | undefined;
    try {
      resolved = vault.resolveForPlugin(auth.secret, pluginId, target);
    } catch {
      if (toolName && byOwner && vault.resolveForTool) {
        try {
          resolved = vault.resolveForTool(auth.secret, toolName, target);
        } catch { /* Use the same error for all denied credential requests. */ }
      }
    }
    // The kind is checked after the vault's own consumer check, so a denial never reveals which rule failed.
    if (!resolved || !permits("secrets", grant.permissions.secrets, resolved.kind)) throw denied();
    return { header, scheme, value: resolved.value };
  };
  return {
    async getText(url, options = {}) {
      allowUrl(url);
      const { bytes, ...res } = arrived(await client.getBytes({ ...options, url, byOwner }));
      return { ...res, text: redact(new TextDecoder().decode(bytes)) };
    },
    async getJson<T>(url: string, options: PluginRequestOptions = {}) {
      allowUrl(url);
      const res = arrived(await client.requestJson<T>({
        url, method: "GET", headers: options.headers, credential: credentialFor(url, options.auth),
        signal: options.signal, byOwner, maxBytes: options.maxBytes,
      }));
      return { status: res.status, ok: res.ok, url: res.url, headers: res.headers, data: res.data, rawText: res.rawText };
    },
    async head(url, options = {}) {
      allowUrl(url);
      const res = arrived(await client.requestJson({
        url, method: "HEAD", headers: options.headers, credential: credentialFor(url, options.auth), signal: options.signal, byOwner,
      }));
      return { status: res.status, ok: res.ok, url: res.url, headers: res.headers };
    },
    async graphql<T>(url: string, query: string, variables?: Record<string, unknown>, options: PluginRequestOptions = {}) {
      allowUrl(url);
      return client.graphqlQuery<T>({
        url, query, variables, headers: options.headers, credential: credentialFor(url, options.auth),
        signal: options.signal, byOwner, maxBytes: options.maxBytes,
      });
    },
  };
}
