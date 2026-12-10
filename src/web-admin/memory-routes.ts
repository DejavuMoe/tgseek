/**
 * Console API of the memory layers added in v0.6.1: what the bot remembers
 * about each person (`/api/memories/people`, `/api/memories/profile`), the
 * memories it retired and can still put back (`/api/memories/retired`,
 * `/api/memories/restore`) and the episodes of earlier work (`/api/episodes`).
 *
 * Behind the admin session like the rest of `/api`. Text goes through the log
 * redactor on the way out.
 */
import { z } from "zod";

import type { Repos } from "../db/repo";
import { errorText, LocalizedError, msg, type Msg } from "../i18n";
import type { Episode } from "../db/repo/episodes";
import type { Memory } from "../db/repo/memories";
import { redact } from "../logger";
import { PROFILE_MAX_ENTRIES } from "../memory/profile";
import { isProfileScopeKey, isValidRawId, isValidScopeKey, parseProfileScopeKey, parseScopeKey } from "../scope";
import { requestLocale } from "./auth";

export interface MemoryApiDeps {
  repos: Pick<Repos, "memories" | "acl" | "channels"> & Partial<Pick<Repos, "episodes">>;
  /** Writes the episodes of every lane that is at rest now, without waiting for the half hour of quiet. */
  recordEpisodes?: () => Promise<{ lanes: number; written: number; summarized: number }>;
}

/** A failure of these routes; its message is worded for the console's language when the answer is sent. */
class MemoryRouteError extends LocalizedError {
  constructor(readonly status: number, message: string | Msg, readonly code?: string, readonly field?: string) {
    super(message);
  }
}

const json = Response.json;
/** A conversation, `global`, or one person's profile. */
const anyScope = z.string().refine((key) => isValidScopeKey(key) || isProfileScopeKey(key));
const conversationScope = z.string().refine((key) => isValidScopeKey(key) && key !== "global");
const profileScope = z.string().refine(isProfileScopeKey);
const memoryId = z.coerce.number().int().positive();

function validate<T>(schema: z.ZodType<T>, value: unknown, field: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new MemoryRouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", field);
  return parsed.data;
}

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") throw new MemoryRouteError(415, msg("api.common.jsonRequired"));
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    throw new MemoryRouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", parsed.error.issues[0]?.path.map(String).join(".") ?? "");
  }
  return parsed.data;
}

function memoryView(memory: Memory) {
  return { ...memory, fact: redact(memory.fact) };
}

function episodeView(episode: Episode) {
  return {
    id: episode.id,
    scopeKey: episode.scopeKey,
    threadId: episode.threadId,
    callerId: episode.callerId,
    title: redact(episode.title),
    request: redact(episode.request),
    actions: redact(episode.actions),
    result: redact(episode.result),
    outcome: episode.outcome,
    tools: episode.tools,
    turnCount: episode.turnCount,
    startedAt: episode.startedAt,
    endedAt: episode.endedAt,
    useCount: episode.useCount,
    lastUsedAt: episode.lastUsedAt,
  };
}

/** Handles the routes above; null when the path belongs to someone else. */
export async function handleMemoryApi(req: Request, url: URL, deps: MemoryApiDeps): Promise<Response | null> {
  try {
    return await dispatch(req, url, deps);
  } catch (err) {
    if (err instanceof MemoryRouteError) {
      return json({ error: errorText(err, requestLocale(req)), ...(err.code ? { code: err.code } : {}), ...(err.field ? { field: err.field } : {}) }, { status: err.status });
    }
    throw err;
  }
}

async function dispatch(req: Request, url: URL, deps: MemoryApiDeps): Promise<Response | null> {
  const [, , resource, first, second] = url.pathname.split("/");
  if (second !== undefined) return null;
  const { repos } = deps;
  const method = req.method;
  const query = (key: string) => url.searchParams.get(key);

  if (resource === "memories") {
    // Everyone the bot keeps a profile of, newest change first.
    if (first === "people" && method === "GET") {
      const people = repos.memories.profileScopes().flatMap((row) => {
        const parsed = parseProfileScopeKey(row.scopeKey);
        if (!parsed) return [];
        const platform = repos.channels.platformOf(parsed.instanceId);
        const user = platform ? repos.acl.getUser(platform, parsed.userId) : null;
        return [{
          ...row,
          instanceId: parsed.instanceId,
          platform,
          userId: parsed.userId,
          displayName: user?.displayName ?? null,
          username: user?.username ?? null,
        }];
      });
      return json({ people, maxEntries: PROFILE_MAX_ENTRIES });
    }

    // One person's profile: what they said about themselves, and where each entry may be used.
    if (first === "profile") {
      const scope = validate(profileScope, query("scope"), "scope");
      if (method === "GET") {
        return json({ scopeKey: scope, memories: repos.memories.listFiltered(scope, { limit: 200, includeExpired: true }).map(memoryView) });
      }
      if (method === "DELETE") {
        const id = query("id");
        if (id === null) return json({ deleted: repos.memories.deleteScope(scope) });
        if (!repos.memories.delete(scope, validate(memoryId, id, "id"))) throw new MemoryRouteError(404, msg("api.common.memoryNotFound"), "MEMORY_NOT_FOUND");
        return json({ deleted: 1 });
      }
      return null;
    }

    // Memories that were replaced, merged, pushed out or archived; they are purged 30 days after that.
    if (first === "retired" && method === "GET") {
      const scope = validate(anyScope, query("scope"), "scope");
      const limit = validate(z.coerce.number().int().min(1).max(200), query("limit") ?? "100", "limit");
      const offset = validate(z.coerce.number().int().min(0), query("offset") ?? "0", "offset");
      return json({
        scopeKey: scope,
        total: repos.memories.countRetired(scope),
        memories: repos.memories.listFiltered(scope, { retired: true, limit, offset }).map(memoryView),
      });
    }

    if (first === "restore" && method === "POST") {
      const input = await body(req, z.strictObject({ scopeKey: anyScope, id: z.number().int().positive() }));
      const retired = repos.memories.getAny(input.scopeKey, input.id);
      if (!retired || retired.supersededAt === null) throw new MemoryRouteError(404, msg("api.memories.retiredNotFound"), "MEMORY_NOT_FOUND");
      // The same fact may have been written again since: two live copies would only be merged away next night.
      const twin = repos.memories.findDuplicate(input.scopeKey, retired.fact);
      if (twin) throw new MemoryRouteError(409, msg("api.memories.duplicate"), "MEMORY_DUPLICATE");
      if (isProfileScopeKey(input.scopeKey) && repos.memories.countByScope(input.scopeKey) >= PROFILE_MAX_ENTRIES) {
        throw new MemoryRouteError(409, msg("api.memories.profileFull"), "MEMORY_FULL");
      }
      const restored = repos.memories.restore(input.scopeKey, input.id);
      if (!restored) throw new MemoryRouteError(404, msg("api.memories.retiredNotFound"), "MEMORY_NOT_FOUND");
      return json({ memory: memoryView(restored) });
    }
    return null;
  }

  if (resource === "episodes") {
    const episodes = repos.episodes;
    if (!episodes) throw new MemoryRouteError(503, msg("api.common.unavailable"));
    if (first === "scopes" && method === "GET") return json({ scopes: episodes.scopes() });
    if (first === "sweep" && method === "POST") {
      if (!deps.recordEpisodes) throw new MemoryRouteError(503, msg("api.common.unavailable"));
      return json(await deps.recordEpisodes());
    }
    if (first === undefined && method === "GET") {
      const scope = validate(conversationScope, query("scope"), "scope");
      const limit = validate(z.coerce.number().int().min(1).max(100), query("limit") ?? "50", "limit");
      const before = query("before") === null ? undefined : validate(memoryId, query("before"), "before");
      const rows = episodes.list(scope, limit, before);
      // The name a caller is known by, so the console need not show a bare id.
      const instanceId = parseScopeKey(scope)?.instanceId;
      const platform = instanceId ? repos.channels.platformOf(instanceId) : null;
      const names = new Map<string, string | null>();
      const nameOf = (callerId: string | null): string | null => {
        if (!callerId || !platform) return null;
        if (!names.has(callerId)) {
          const user = repos.acl.getUser(platform, callerId);
          names.set(callerId, user?.displayName || (user?.username ? `@${user.username}` : null));
        }
        return names.get(callerId) ?? null;
      };
      return json({
        scopeKey: scope,
        total: episodes.count(scope),
        episodes: rows.map((row) => ({ ...episodeView(row), callerName: nameOf(row.callerId) })),
        nextBefore: rows.length === limit ? rows[rows.length - 1]!.id : null,
      });
    }
    if (first === undefined && method === "DELETE") {
      const scope = validate(conversationScope, query("scope"), "scope");
      const callerId = query("callerId");
      if (callerId !== null && !isValidRawId(callerId)) throw new MemoryRouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", "callerId");
      return json({ deleted: episodes.clear(scope, callerId ?? undefined) });
    }
    if (first !== undefined && first !== "scopes" && first !== "sweep" && method === "DELETE") {
      const scope = validate(conversationScope, query("scope"), "scope");
      if (!episodes.delete(scope, validate(memoryId, first, "id"))) throw new MemoryRouteError(404, msg("api.common.notFound"), "EPISODE_NOT_FOUND");
      return json({ deleted: 1 });
    }
    return null;
  }
  return null;
}
