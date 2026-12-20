/**
 * Console API of onboarding and web search (v0.6.3), behind the admin session
 * like the rest of `/api`:
 *
 * - `GET /api/onboarding`: who may talk to the assistant in each group it is
 *   in, the health hints, and when the test message was last sent;
 * - `PUT /api/onboarding/access`: owner only, group admins or everyone for one
 *   group, written to `acl_rules`;
 * - `POST /api/onboarding/test-message`: a short message to every owner's
 *   private chat, the last step of the checklist;
 * - `GET /api/search/status`, `POST /api/search/test`: what a web search would
 *   use right now (in `auto` mode with `fallbackReason` when it uses the
 *   provider's own search because the backend is missing or unusable, DU-36),
 *   and one real search that is not charged against a chat.
 */
import { z } from "zod";

import { accessDecided, CHAT_ACCESS, chatAccess, setChatAccess } from "../auth/chat-access";
import { collectHealthHints, type HealthDeps } from "../features/health";
import { chatLocale, errorText, LocalizedError, msg, t, type Msg } from "../i18n";
import { redact } from "../logger";
import { ADMIN_ACTOR, isValidScopeKey, parseScopeKey, type Scope } from "../scope";
import { SearchError, type SearchService } from "../web/search";
import { requestLocale } from "./auth";

/** `kv_settings` key: when the test message last reached an owner (epoch ms). */
export const TEST_MESSAGE_KEY = "onboarding_test_message_at";

export interface OnboardingApiDeps {
  repos: HealthDeps["repos"];
  search?: Pick<SearchService, "status" | "search"> & Partial<Pick<SearchService, "pluginProviders" | "detectNative">>;
  cooldowns?: HealthDeps["cooldowns"];
  hookStats?: HealthDeps["hookStats"];
  vaultIssues?: HealthDeps["vaultIssues"];
  channelRunning?: HealthDeps["channelRunning"];
  sandbox?: HealthDeps["sandbox"];
  pluginUpdates?: HealthDeps["pluginUpdates"];
  /** The owners' private chats, on every channel instance. */
  ownerDms?: () => Scope[];
  send?: (scopeKey: string, html: string) => Promise<unknown>;
  now?: () => number;
}

class OnboardingRouteError extends LocalizedError {
  constructor(readonly status: number, message: string | Msg, readonly code?: string, readonly field?: string) {
    super(message);
  }
}

const json = Response.json;

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") throw new OnboardingRouteError(415, msg("api.common.jsonRequired"));
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    throw new OnboardingRouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", parsed.error.issues[0]?.path.map(String).join(".") ?? "");
  }
  return parsed.data;
}

function accessView(repos: OnboardingApiDeps["repos"]) {
  return repos.settings
    .listChats(["group"])
    .filter((chat) => chat.isMember)
    .map((chat) => ({
      scopeKey: chat.scopeKey,
      instanceId: chat.instanceId,
      platform: chat.platform,
      chatId: chat.chatId,
      title: chat.title,
      access: chatAccess(repos.acl, chat.scopeKey),
      decided: accessDecided(repos, chat.scopeKey),
    }));
}

function testMessageAt(repos: OnboardingApiDeps["repos"]): number | null {
  const at = Number(repos.settings.get(TEST_MESSAGE_KEY));
  return Number.isFinite(at) && at > 0 ? at : null;
}

/** Handles the routes above; null when the path belongs to someone else. */
export async function handleOnboardingApi(req: Request, url: URL, deps: OnboardingApiDeps): Promise<Response | null> {
  const section = url.pathname.split("/")[2];
  if (section !== "onboarding" && section !== "search") return null;
  try {
    return await dispatch(req, url, deps);
  } catch (err) {
    if (!(err instanceof OnboardingRouteError)) throw err;
    return json(
      { error: errorText(err, requestLocale(req)), ...(err.code ? { code: err.code } : {}), ...(err.field ? { field: err.field } : {}) },
      { status: err.status },
    );
  }
}

async function dispatch(req: Request, url: URL, deps: OnboardingApiDeps): Promise<Response | null> {
  const [, , section, action, extra] = url.pathname.split("/");
  if (extra !== undefined) return null;
  const { repos } = deps;
  const { method } = req;

  if (section === "onboarding") {
    if (action === undefined && method === "GET") {
      // Dismissed hints stay out (DU-42); `dismissedHints` says how many that apply now are hidden.
      const { hints, dismissedCount, dismissedIds } = collectHealthHints({
        repos,
        search: deps.search,
        cooldowns: deps.cooldowns,
        hookStats: deps.hookStats,
        vaultIssues: deps.vaultIssues,
        channelRunning: deps.channelRunning,
        sandbox: deps.sandbox,
        pluginUpdates: deps.pluginUpdates,
        now: deps.now,
      });
      return json({
        access: accessView(repos),
        hints,
        dismissedHints: { count: dismissedCount, ids: dismissedIds },
        testMessage: { sentAt: testMessageAt(repos), owners: deps.ownerDms?.().length ?? 0 },
      });
    }

    if (action === "access" && method === "PUT") {
      const input = await body(req, z.strictObject({ scopeKey: z.string().refine(isValidScopeKey), access: z.enum(CHAT_ACCESS) }));
      const chat = repos.settings.getChat(input.scopeKey);
      // Only a group has members to open it to; a channel or a private chat has no such choice.
      if (!chat || parseScopeKey(input.scopeKey)?.type !== "chat" || chat.chatType !== "group") throw new OnboardingRouteError(404, msg("api.common.chatNotFound"), "CHAT_NOT_FOUND");
      setChatAccess(repos, input.scopeKey, input.access, ADMIN_ACTOR, deps.now?.());
      return json({ scopeKey: input.scopeKey, access: chatAccess(repos.acl, input.scopeKey), decided: true });
    }

    if (action === "test-message" && method === "POST") {
      const owners = deps.ownerDms?.() ?? [];
      if (!deps.send) throw new OnboardingRouteError(503, msg("api.common.unavailable"));
      if (owners.length === 0) throw new OnboardingRouteError(409, msg("api.onboarding.noOwner"), "NO_OWNER");
      const results = await Promise.allSettled(owners.map((owner) => deps.send!(owner.key, t(chatLocale(repos.settings, owner.key), "access.test.message"))));
      const failed = results.flatMap((result, i) =>
        result.status === "rejected" ? [{ instanceId: owners[i]!.instanceId, error: redact(errorText(result.reason, requestLocale(req))).slice(0, 300) }] : []);
      const sent = owners.length - failed.length;
      const now = deps.now?.() ?? Date.now();
      if (sent > 0) repos.settings.set(TEST_MESSAGE_KEY, String(now));
      return json({ sent, failed, sentAt: sent > 0 ? now : testMessageAt(repos) });
    }
    return null;
  }

  if (!deps.search) throw new OnboardingRouteError(503, msg("api.common.unavailable"));
  // `pluginProviders`: the search providers running plugins offer, for the backend choice in the console.
  if (action === "status" && method === "GET") return json({ status: deps.search.status(), pluginProviders: deps.search.pluginProviders?.() ?? [] });
  // One real search that finds out whether the chat model's own search works, and keeps the answer on the model's row.
  if (action === "detect" && method === "POST" && deps.search.detectNative) {
    const { status: httpStatus, answer, ...found } = await deps.search.detectNative(AbortSignal.any([req.signal, AbortSignal.timeout(140_000)]));
    return json({ ...found, ...(answer ? { answer: redact(answer).slice(0, 600) } : {}), ...(httpStatus ? { httpStatus } : {}), status: deps.search.status() });
  }
  if (action === "test" && method === "POST") {
    const input = await body(req, z.strictObject({ query: z.string().trim().min(1).max(200) }));
    const started = performance.now();
    try {
      // A console test is the operator's own: it is not charged against any chat's limit.
      const outcome = await deps.search.search({ query: input.query, count: 5 }, { scopeKey: null, signal: AbortSignal.any([req.signal, AbortSignal.timeout(45_000)]) });
      return json({
        ok: true,
        source: outcome.source,
        latencyMs: Math.round(performance.now() - started),
        results: outcome.results.map((result) => ({ ...result, title: redact(result.title), url: redact(result.url), snippet: redact(result.snippet) })),
        ...(outcome.answer ? { answer: redact(outcome.answer).slice(0, 2_000) } : {}),
      });
    } catch (err) {
      if (!(err instanceof SearchError)) throw err;
      return json({ ok: false, latencyMs: Math.round(performance.now() - started), error: redact(err.message).slice(0, 400), ...(err.status ? { status: err.status } : {}) });
    }
  }
  return null;
}
