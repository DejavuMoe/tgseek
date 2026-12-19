/**
 * Console API of Plugin SDK 2.2 (v0.6.4), behind the admin session like the
 * rest of `/api`:
 *
 * - `GET /api/plugins/<id>/runtime`: where the plugin is switched on, the
 *   commands, skills and providers it contributes, how its event handlers are
 *   doing, and its model budget;
 * - `PUT /api/plugins/<id>/scopes`: switch the plugin on or off in one
 *   conversation, or return that conversation to the plugin's default;
 * - `PUT /api/plugins/<id>/llm-budget`: the tokens a plugin may spend a day;
 * - `GET|POST /api/kb-sources`, `PATCH|DELETE /api/kb-sources/<id>`,
 *   `POST /api/kb-sources/<id>/run`: the knowledge-base sources a plugin's
 *   importer fills, or the core's own (`pluginId: "core"`, MCP resources);
 * - `GET /api/plugin-dev`, `POST|DELETE /api/plugin-dev/token`: development
 *   mode and its upload token (shown once, stored as a hash).
 *
 * `POST /api/dev/plugins/upload` (`handleDevUpload`) is the one route here
 * outside the admin session: `tgseek-plugin dev` calls it with the development
 * token. It works only while development mode is on, and only replaces the
 * code of an installed plugin whose approved permissions are unchanged; the
 * bundle still goes through `PluginEngine` (invariant 7).
 *
 * Nothing here loads code or changes what a plugin is permitted to do: a
 * conversation switch only narrows or widens where an approved plugin acts.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import type { ChannelDriverRegistry } from "../channels/drivers";
import type { Repos } from "../db/repo";
import { errorText, LocalizedError, msg, t, type Msg } from "../i18n";
import {
  KB_CORE_OWNER,
  KB_SOURCE_FOLDER_RE,
  KB_SYNC_DEFAULT_INTERVAL_MIN,
  KB_SYNC_MAX_DOCS,
  KB_SYNC_MAX_INTERVAL_MIN,
  KB_SYNC_MAX_SOURCES,
  KB_SYNC_MIN_INTERVAL_MIN,
  KbSyncError,
  type KbSyncService,
} from "../kb/sync";
import { redact } from "../logger";
import type { PluginEngine } from "../plugins/engine";
import { PluginOperationError } from "../plugins/errors";
import { MAX_BUNDLE_BYTES, MAX_MANIFEST_BYTES } from "../plugins/esm-loader";
import type { PluginHooks } from "../plugins/hooks";
import { DEFAULT_PLUGIN_LLM_DAILY_TOKENS, type PluginLlmGateway } from "../plugins/host";
import { needsConversationOptIn, PluginApprovalError, pluginIdSchema } from "../plugins/permissions";
import type { PluginScopes } from "../plugins/scopes";
import { ADMIN_ACTOR, GLOBAL_SCOPE_KEY, isValidScopeKey, parseScopeKey } from "../scope";
import type { SkillManager } from "../skills/manager";
import type { SearchService } from "../web/search";
import { requestLocale } from "./auth";

/** The most tokens a day an operator can give one plugin. */
export const PLUGIN_LLM_BUDGET_MAX = 50_000_000;
/** Upload route of development mode; authenticated by the development token, not by a session. */
export const DEV_UPLOAD_PATH = "/api/dev/plugins/upload";
/** `kv_settings` key: `{ hash, createdAt }` of the development token. The token itself is never stored. */
export const DEV_TOKEN_KEY = "plugin_dev_token";
const DEV_TOKEN_PREFIX = "tgdev_";

export interface PluginRuntimeApiDeps {
  repos: Pick<Repos, "settings"> & Partial<Pick<Repos, "plugins" | "channels">>;
  engine?: Pick<PluginEngine, "get">;
  scopes?: PluginScopes;
  hooks?: Pick<PluginHooks, "allCommands" | "stats"> & Partial<Pick<PluginHooks, "subscribedKinds">>;
  channelDrivers?: Pick<ChannelDriverRegistry, "toolsOf">;
  llm?: Pick<PluginLlmGateway, "budget">;
  skills?: Pick<SkillManager, "pluginSkillViews">;
  search?: Partial<Pick<SearchService, "pluginProviders">>;
  kbSync?: KbSyncService;
  /** The `pluginDevMode` runtime setting. */
  devMode?: () => boolean;
}

/** A failure of these routes; its message is worded for the console's language when the answer is sent. */
export class PluginRouteError extends LocalizedError {
  constructor(readonly status: number, message: string | Msg, readonly code?: string, readonly field?: string) {
    super(message);
  }
}

const json = Response.json;

/** What went wrong with a source, worded for the console; the detail of a settings error is the importer's own text. */
function syncError(err: KbSyncError): PluginRouteError {
  const text = (): Msg => {
    switch (err.code) {
      case "KB_SOURCE_INTERVAL": return msg("api.kbSources.interval", { min: KB_SYNC_MIN_INTERVAL_MIN });
      case "KB_IMPORTER_UNAVAILABLE": return msg("api.kbSources.importerUnavailable");
      case "KB_SOURCE_CONFIG": return msg("api.kbSources.config", { detail: redact(err.message) });
      case "KB_SOURCE_NAME": return msg("api.kbSources.name");
      case "KB_SOURCE_FOLDER": return msg("api.kbSources.folder");
      case "KB_SCOPE": return msg("api.kbSources.scope");
      case "KB_SOURCE_LIMIT": return msg("api.kbSources.limit", { max: KB_SYNC_MAX_SOURCES });
      case "KB_SOURCE_FOLDER_TAKEN": return msg("api.kbSources.folderTaken");
      case "KB_SOURCE_NOT_FOUND": return msg("api.kbSources.notFound");
      case "KB_SOURCE_REMOVING": return msg("api.kbSources.removing");
      case "KB_SOURCE_TIMEOUT": return msg("api.kbSources.timeout");
      case "KB_SOURCE_RESULT": return msg("api.kbSources.result");
      default: return msg("api.kbSources.failed");
    }
  };
  return new PluginRouteError(err.status, text(), err.code);
}

function validate<T>(schema: z.ZodType<T>, value: unknown, field?: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new PluginRouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", field ?? parsed.error.issues[0]?.path.map(String).join(".") ?? "");
  }
  return parsed.data;
}

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") throw new PluginRouteError(415, msg("api.common.jsonRequired"));
  return validate(schema, await req.json().catch(() => null));
}

function need<T>(value: T | undefined): T {
  if (value === undefined) throw new PluginRouteError(503, msg("api.common.unavailable"));
  return value;
}

/** A conversation the bot knows: not `global`, not a person's profile. */
const conversationKey = z.string().refine((key) => isValidScopeKey(key) && parseScopeKey(key) !== null);
const sourceScope = z.string().refine((key) => key === GLOBAL_SCOPE_KEY || (isValidScopeKey(key) && parseScopeKey(key) !== null));
const settingsObject = z.record(z.string(), z.unknown());
const interval = z.number().int().min(KB_SYNC_MIN_INTERVAL_MIN).max(KB_SYNC_MAX_INTERVAL_MIN);

function installedPlugin(pluginId: string, deps: PluginRuntimeApiDeps) {
  const plugin = need(deps.engine).get(pluginId);
  if (!plugin) throw new PluginRouteError(404, msg("api.common.notFound"), "NOT_FOUND");
  return plugin;
}

function dynamicToolsFor(pluginId: string, deps: PluginRuntimeApiDeps): string[] {
  if (!deps.channelDrivers || !deps.repos.channels) return [];
  const out = new Set<string>();
  for (const instance of deps.repos.channels.list()) {
    if (instance.pluginId !== pluginId) continue;
    for (const tool of deps.channelDrivers.toolsOf(instance.id)) out.add(tool);
  }
  return [...out].sort();
}

function runtimeView(pluginId: string, deps: PluginRuntimeApiDeps) {
  const plugin = installedPlugin(pluginId, deps);
  const permissions = plugin.permissions;
  const chats = new Map(deps.repos.settings.listChats().map((chat) => [chat.scopeKey, chat]));
  const overrides = (deps.scopes?.overridesFor(pluginId) ?? []).map((row) => {
    const chat = chats.get(row.scopeKey);
    return { ...row, title: chat?.title ?? "", chatType: chat?.chatType ?? null, known: chat !== undefined };
  });
  const optIn = permissions ? needsConversationOptIn(permissions) : false;
  const usesModel = permissions?.automation.includes("llm") ?? false;
  const stored = deps.repos.plugins?.get(pluginId)?.llmDailyTokens ?? null;
  const dynamicTools = plugin.active ? [...new Set([...(plugin.dynamicTools ?? []), ...dynamicToolsFor(pluginId, deps)])].sort() : [];
  return {
    running: plugin.active,
    conversations: {
      /** The plugin acts nowhere until it is switched on in a conversation. */
      optIn,
      byDefault: !optIn,
      overrides,
    },
    commands: (deps.hooks?.allCommands() ?? [])
      .filter((command) => command.pluginId === pluginId)
      .map(({ name, description, descriptions, usage, anyOf, scopes, ownerDmOnly }) => ({
        name, description, descriptions: descriptions ?? {}, usage: usage ?? "", anyOf: [...anyOf], scopes: [...scopes], ownerDmOnly,
      })),
    skills: deps.skills?.pluginSkillViews(pluginId) ?? [],
    importers: (deps.kbSync?.importerViews() ?? []).filter((importer) => importer.pluginId === pluginId).map(({ id, name, description }) => ({ id, name, description })),
    searchProvider: deps.search?.pluginProviders?.().find((provider) => provider.pluginId === pluginId)?.name ?? null,
    events: deps.hooks?.stats(pluginId) ?? { delivered: 0, failed: 0, timedOut: 0, dropped: 0 },
    subscribed: deps.hooks?.subscribedKinds?.(pluginId) ?? [],
    dynamicTools,
    llm: usesModel && deps.llm
      ? { ...deps.llm.budget(pluginId), custom: stored !== null, defaultLimit: DEFAULT_PLUGIN_LLM_DAILY_TOKENS, max: PLUGIN_LLM_BUDGET_MAX }
      : null,
  };
}

// ---------------------------------------------------------------- development mode

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

function storedDevToken(settings: Pick<Repos["settings"], "get">): { hash: string; createdAt: number } | null {
  try {
    const value: unknown = JSON.parse(settings.get(DEV_TOKEN_KEY) ?? "null");
    const record = value as { hash?: unknown; createdAt?: unknown } | null;
    return record && typeof record.hash === "string" && /^[0-9a-f]{64}$/.test(record.hash) && typeof record.createdAt === "number"
      ? { hash: record.hash, createdAt: record.createdAt }
      : null;
  } catch {
    return null;
  }
}

function devStatus(deps: Pick<PluginRuntimeApiDeps, "repos" | "devMode">) {
  const token = storedDevToken(deps.repos.settings);
  return { enabled: deps.devMode?.() ?? false, tokenSet: token !== null, tokenCreatedAt: token?.createdAt ?? null, uploadPath: DEV_UPLOAD_PATH };
}

function devRoutes(req: Request, rest: string[], deps: PluginRuntimeApiDeps): Response | null {
  const { method } = req;
  if (rest.length === 0 && method === "GET") return json(devStatus(deps));
  if (rest.length === 1 && rest[0] === "token" && method === "POST") {
    if (!deps.devMode?.()) throw new PluginRouteError(409, msg("api.pluginDev.off"), "DEV_MODE_OFF");
    // Shown once: only its hash is kept, and a new token replaces the old one.
    const token = DEV_TOKEN_PREFIX + randomBytes(32).toString("base64url");
    deps.repos.settings.set(DEV_TOKEN_KEY, JSON.stringify({ hash: sha256Hex(token), createdAt: Date.now() }));
    return json({ token, ...devStatus(deps) }, { status: 201 });
  }
  if (rest.length === 1 && rest[0] === "token" && method === "DELETE") {
    deps.repos.settings.delete(DEV_TOKEN_KEY);
    return json(devStatus(deps));
  }
  return null;
}

export interface DevUploadDeps {
  repos: Pick<Repos, "settings">;
  engine?: Pick<PluginEngine, "install">;
  devMode?: () => boolean;
}

/**
 * `POST /api/dev/plugins/upload`: `manifest` and `bundle` parts, `Authorization: Bearer <development token>`.
 * Refused while development mode is off; the engine refuses a plugin that is not installed, other permissions
 * than the approved ones and an older version.
 */
export async function handleDevUpload(req: Request, deps: DevUploadDeps): Promise<Response> {
  const locale = requestLocale(req);
  const fail = (status: number, error: string, code: string) => json({ error, code }, { status });
  if (req.method !== "POST") return fail(405, t(locale, "api.server.methodNotAllowed"), "METHOD_NOT_ALLOWED");
  if (!deps.devMode?.() || !deps.engine) return fail(403, t(locale, "api.pluginDev.off"), "DEV_MODE_OFF");
  const presented = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  const tokenValid = () => {
    const stored = storedDevToken(deps.repos.settings);
    // Both sides are SHA-256 digests of equal length: the comparison leaks nothing about the stored one.
    return stored !== null && presented !== "" && timingSafeEqual(Buffer.from(sha256Hex(presented), "hex"), Buffer.from(stored.hash, "hex"));
  };
  if (!tokenValid()) return fail(401, t(locale, "api.pluginDev.badToken"), "DEV_TOKEN_INVALID");
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "multipart/form-data") return fail(415, t(locale, "api.plugins.multipartRequired"), "MULTIPART_REQUIRED");
  const form = await req.formData().catch(() => null);
  const manifestPart = form?.get("manifest");
  const bundlePart = form?.get("bundle");
  if (!form || manifestPart === null || manifestPart === undefined || !(bundlePart instanceof Blob)) return fail(400, t(locale, "api.plugins.partsRequired"), "PARTS_REQUIRED");
  const manifestSize = typeof manifestPart === "string" ? Buffer.byteLength(manifestPart, "utf8") : manifestPart.size;
  if (bundlePart.size > MAX_BUNDLE_BYTES || manifestSize > MAX_MANIFEST_BYTES) return fail(413, t(locale, "api.common.tooLarge"), "TOO_LARGE");
  let manifest: unknown;
  try {
    manifest = JSON.parse(typeof manifestPart === "string" ? manifestPart : await manifestPart.text());
  } catch {
    return fail(400, t(locale, "api.plugins.manifestInvalid"), "INVALID_MANIFEST");
  }
  try {
    const plugin = await deps.engine.install({ manifest, bundle: new Uint8Array(await bundlePart.arrayBuffer()), sourceId: null }, {
      devReupload: true,
      // Reading the upload and waiting for the engine took time: the mode may be off and the token replaced by now.
      guard: () => {
        if (!deps.devMode?.()) throw new PluginOperationError(403, "DEV_MODE_OFF", t(locale, "api.pluginDev.off"));
        if (!tokenValid()) throw new PluginOperationError(401, "DEV_TOKEN_INVALID", t(locale, "api.pluginDev.badToken"));
      },
    });
    return json({
      plugin: { id: plugin.id, version: plugin.version ?? null, enabled: plugin.enabled, active: plugin.active, sha256: plugin.installed?.sha256 ?? null, ...(plugin.error ? { error: plugin.error } : {}) },
    });
  } catch (err) {
    if (err instanceof PluginOperationError) return fail(err.status, errorText(err, locale), err.code);
    if (err instanceof PluginApprovalError) return fail(409, errorText(err, locale), err.code);
    throw err;
  }
}

// ---------------------------------------------------------------- plugins

async function pluginRoutes(req: Request, pluginId: string, action: string, deps: PluginRuntimeApiDeps): Promise<Response | null> {
  const { method } = req;
  if (action === "runtime" && method === "GET") return json({ runtime: runtimeView(validate(pluginIdSchema, pluginId, "id"), deps) });
  if (action === "scopes" && method === "PUT") {
    const scopes = need(deps.scopes);
    const id = validate(pluginIdSchema, pluginId, "id");
    const { scopeKey, enabled } = await body(req, z.strictObject({ scopeKey: conversationKey, enabled: z.boolean().nullable() }));
    // Switching on needs a conversation the bot is known to be in; an old decision can always be changed or cleared.
    if (enabled === true && !deps.repos.settings.getChat(scopeKey)) throw new PluginRouteError(404, msg("api.pluginScopes.unknownChat"), "UNKNOWN_CHAT", "scopeKey");
    installedPlugin(id, deps);
    scopes.set(id, scopeKey, enabled, ADMIN_ACTOR);
    return json({ runtime: runtimeView(id, deps) });
  }
  if (action === "llm-budget" && method === "PUT") {
    const id = validate(pluginIdSchema, pluginId, "id");
    const { tokens } = await body(req, z.strictObject({ tokens: z.number().int().min(0).max(PLUGIN_LLM_BUDGET_MAX).nullable() }));
    installedPlugin(id, deps);
    if (!need(deps.repos.plugins).setLlmBudget(id, tokens)) throw new PluginRouteError(404, msg("api.common.notFound"), "NOT_FOUND");
    return json({ runtime: runtimeView(id, deps) });
  }
  return null;
}

async function sourceRoutes(req: Request, url: URL, rest: string[], deps: PluginRuntimeApiDeps): Promise<Response | null> {
  const { method } = req;
  const sync = need(deps.kbSync);
  const listing = () => ({
    sources: sync.list().map((source) => ({ ...source, lastError: source.lastError === null ? null : redact(source.lastError) })),
    importers: sync.importerViews(),
    limits: {
      minIntervalMinutes: KB_SYNC_MIN_INTERVAL_MIN,
      maxIntervalMinutes: KB_SYNC_MAX_INTERVAL_MIN,
      defaultIntervalMinutes: KB_SYNC_DEFAULT_INTERVAL_MIN,
      maxSources: KB_SYNC_MAX_SOURCES,
      maxDocuments: KB_SYNC_MAX_DOCS,
    },
  });
  try {
    if (rest.length === 0 && method === "GET") return json(listing());
    if (rest.length === 0 && method === "POST") {
      const input = await body(req, z.strictObject({
        // A plugin's importer, or one of the core's own (`core`: the MCP resources source).
        pluginId: z.union([pluginIdSchema, z.literal(KB_CORE_OWNER)]),
        importerId: z.string().min(1).max(32),
        name: z.string().min(1).max(200),
        scopeKey: sourceScope,
        folder: z.string().regex(KB_SOURCE_FOLDER_RE),
        config: settingsObject.default({}),
        intervalMinutes: interval.optional(),
        enabled: z.boolean().optional(),
      }));
      return json({ source: sync.create({ ...input, createdBy: ADMIN_ACTOR }) }, { status: 201 });
    }
    const id = rest[0] === undefined ? Number.NaN : Number(rest[0]);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (rest.length === 1 && method === "PATCH") {
      const patch = await body(req, z.strictObject({
        name: z.string().min(1).max(200).optional(),
        config: settingsObject.optional(),
        intervalMinutes: interval.optional(),
        enabled: z.boolean().optional(),
      }));
      return json({ source: sync.update(id, patch) });
    }
    if (rest.length === 1 && method === "DELETE") {
      return json(await sync.remove(id, { deleteDocuments: url.searchParams.get("documents") === "1" }));
    }
    if (rest.length === 2 && rest[1] === "run" && method === "POST") {
      const stats = await sync.run(id);
      return json({ stats, source: sync.get(id) });
    }
  } catch (err) {
    if (err instanceof KbSyncError) throw syncError(err);
    throw err;
  }
  return null;
}

/** Answers the routes above; null for every other path, which the caller then handles. */
export async function handlePluginRuntimeApi(req: Request, url: URL, deps: PluginRuntimeApiDeps): Promise<Response | null> {
  try {
    return await dispatch(req, url, deps);
  } catch (err) {
    if (!(err instanceof PluginRouteError)) throw err;
    return json(
      { error: errorText(err, requestLocale(req)), ...(err.code ? { code: err.code } : {}), ...(err.field ? { field: err.field } : {}) },
      { status: err.status },
    );
  }
}

async function dispatch(req: Request, url: URL, deps: PluginRuntimeApiDeps): Promise<Response | null> {
  const [, , resource, ...rest] = url.pathname.split("/");
  if (resource === "kb-sources") return sourceRoutes(req, url, rest, deps);
  if (resource === "plugin-dev") return devRoutes(req, rest, deps);
  if (resource === "plugins" && rest.length === 2 && rest[0] && rest[1]) {
    let id: string;
    try {
      id = decodeURIComponent(rest[0]);
    } catch {
      return null;
    }
    return pluginRoutes(req, id, rest[1], deps);
  }
  return null;
}
