/**
 * Onboarding (roadmap OB-1, OB-4): who may talk to the assistant in a group as
 * one choice over `acl_rules`, the health hints shared by the dashboard and
 * `sys_status`, the test message to the owners, and the console's search test.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { accessDecided, chatAccess, closedChats, setChatAccess } from "../src/auth/chat-access";
import { OwnerDirectory } from "../src/auth";
import type { Repos } from "../src/db/repo";
import { describeHint, driverProblems, healthHints, type HealthHint } from "../src/features/health";
import { setDefaultLocale } from "../src/i18n";
import { registerSecret } from "../src/logger";
import { ADMIN_ACTOR, GLOBAL_SCOPE_KEY } from "../src/scope";
import { handleOnboardingApi, TEST_MESSAGE_KEY, type OnboardingApiDeps } from "../src/web-admin/onboarding-routes";
import { SearchError, type SearchStatus } from "../src/web/search";
import { addOwner, dmScope, freshRepos, groupScope, INSTANCE, OWNER_ID, PLATFORM } from "./helpers";

const disposers: Array<() => void> = [];
afterEach(() => {
  while (disposers.length) disposers.pop()!();
  setDefaultLocale("zh-CN");
});

function repos(): Repos {
  const r = freshRepos();
  disposers.push(() => r.db.close());
  return r;
}

const group = (r: Repos, chatId: string, title = `Group ${chatId}`) =>
  r.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId, chatType: "group", title }).scopeKey;

const OFF: SearchStatus = { mode: "off", provider: null };

describe("who may talk in a group", () => {
  test("the widest role that holds chat decides; narrowing takes only chat away", () => {
    const r = repos();
    const scope = group(r, "-1");
    expect(chatAccess(r.acl, scope)).toBe("owner");
    expect(accessDecided(r, scope)).toBe(false);

    r.acl.grant(scope, "role", "chat_admin", ["chat", "mod"], OWNER_ID);
    expect(chatAccess(r.acl, scope)).toBe("chat_admin");
    setChatAccess(r, scope, "everyone", ADMIN_ACTOR);
    expect(chatAccess(r.acl, scope)).toBe("everyone");
    expect(r.acl.getRule(scope, "role", "everyone")).toMatchObject({ capabilities: ["chat"], grantedBy: ADMIN_ACTOR });
    expect(accessDecided(r, scope)).toBe(true);

    // Back to admins only: everyone loses chat, the admins keep what they had.
    setChatAccess(r, scope, "chat_admin", ADMIN_ACTOR);
    expect(r.acl.getRule(scope, "role", "everyone")).toBeNull();
    expect(r.acl.getRule(scope, "role", "chat_admin")!.capabilities.sort()).toEqual(["chat", "mod"]);

    // Owner only: moderation by the admins is another matter and stays; the decision is remembered.
    setChatAccess(r, scope, "owner", ADMIN_ACTOR, 5_000);
    expect(chatAccess(r.acl, scope)).toBe("owner");
    expect(r.acl.getRule(scope, "role", "chat_admin")!.capabilities).toEqual(["mod"]);
    expect(closedChats(r.settings)).toEqual({ [scope]: 5_000 });
    expect(accessDecided(r, scope)).toBe(true);

    // A rule for one person is not touched by any of this.
    r.acl.grant(scope, "user", "42", ["chat"], OWNER_ID);
    setChatAccess(r, scope, "everyone", ADMIN_ACTOR);
    setChatAccess(r, scope, "owner", ADMIN_ACTOR);
    expect(r.acl.getRule(scope, "user", "42")!.capabilities).toEqual(["chat"]);
    // Opening it again forgets the "keep closed" decision.
    setChatAccess(r, scope, "chat_admin", ADMIN_ACTOR);
    expect(closedChats(r.settings)).toEqual({});
  });
});

describe("health hints", () => {
  const codes = (hints: HealthHint[]) => hints.map((hint) => hint.code);

  test("a fresh installation has none; each gap shows once it can matter", () => {
    const r = repos();
    expect(healthHints({ repos: r })).toEqual([]);

    // Groups the bot is in, none open.
    const a = group(r, "-1");
    group(r, "-2");
    r.settings.rememberChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-3", chatType: "group", title: "left", username: null, isMember: false });
    r.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-100", chatType: "channel", title: "news" });
    expect(healthHints({ repos: r })).toEqual([{ code: "access_closed", groups: 2 }]);
    // A rule for one member does not open a group; a role rule does, and one open group is enough.
    r.acl.grant(a, "user", "7", ["chat"], OWNER_ID);
    expect(codes(healthHints({ repos: r }))).toEqual(["access_closed"]);
    setChatAccess(r, a, "chat_admin", OWNER_ID);
    expect(healthHints({ repos: r })).toEqual([]);

    // Groups an owner chose to keep closed are a decision: the hint is for a group nobody decided about.
    const b = groupScope("-2");
    setChatAccess(r, a, "owner", OWNER_ID);
    expect(codes(healthHints({ repos: r }))).toEqual(["access_closed"]);
    setChatAccess(r, b, "owner", OWNER_ID);
    expect(healthHints({ repos: r })).toEqual([]);
    // A rule for group admins set for every conversation opens every group, whatever one group chose.
    const c = group(r, "-4");
    expect(codes(healthHints({ repos: r }))).toEqual(["access_closed"]);
    r.acl.grant(GLOBAL_SCOPE_KEY, "role", "chat_admin", ["chat"], OWNER_ID);
    expect(chatAccess(r.acl, c)).toBe("chat_admin");
    expect(chatAccess(r.acl, a)).toBe("chat_admin");
    expect(healthHints({ repos: r })).toEqual([]);
    r.acl.revoke(GLOBAL_SCOPE_KEY, "role", "chat_admin");
    setChatAccess(r, c, "chat_admin", OWNER_ID);

    // The digest slot matters only once there is a chat model.
    r.providers.upsert({ id: "p1", protocol: "openai", baseUrl: "https://example.com/v1", apiKey: "k", extraHeaders: {}, enabled: true });
    const slot = { providerId: "p1", modelId: "m", temperature: 0.7, maxTokens: 1024, timeoutMs: 60_000 };
    r.providers.assignSlot({ slot: "chat", ...slot });
    expect(healthHints({ repos: r })).toEqual([{ code: "digest_unset" }]);
    r.providers.assignSlot({ slot: "digest", ...slot });
    expect(healthHints({ repos: r })).toEqual([]);

    // Search: off, switched on but unable to run, working.
    expect(healthHints({ repos: r, search: { status: () => OFF } })).toEqual([{ code: "search_off" }]);
    expect(healthHints({ repos: r, search: { status: () => ({ mode: "backend", provider: null, problem: "no_key" }) } })).toEqual([{ code: "search_off", problem: "no_key" }]);
    expect(healthHints({ repos: r, search: { status: () => ({ mode: "auto", provider: "native" }) } })).toEqual([]);
  });

  test("a driver's set-up problems are passed on, bounded and only in the agreed shape", () => {
    const r = repos();
    r.channels.create({ id: "tg1", pluginId: "channel-telegram", platform: "telegram", name: "T", config: {}, enabled: true });
    r.channels.create({ id: "tg2", pluginId: "channel-telegram", platform: "telegram", name: "Off", config: {}, enabled: false });
    const problems = [{ code: "group_privacy", message: "  Group privacy mode is on.  " }];
    r.channels.update("tg1", { status: { state: "connected", problems } });
    r.channels.update("tg2", { status: { state: "disabled", problems } });
    expect(healthHints({ repos: r })).toEqual([{ code: "channel_problem", instanceId: "tg1", problem: "group_privacy", message: "Group privacy mode is on." }]);

    expect(driverProblems(null)).toEqual([]);
    expect(driverProblems({ problems: "group_privacy" })).toEqual([]);
    expect(driverProblems({ problems: [null, "x", { code: "Bad Code", message: "m" }, { code: "ok", message: "" }, { code: "ok", message: 3 }] })).toEqual([]);
    // What a driver writes is masked like a log line.
    registerSecret("driver-token-12345");
    expect(driverProblems({ problems: [{ code: "auth", message: "The token driver-token-12345 was refused." }] })[0]!.message).toBe("The token <redacted> was refused.");
    const many = Array.from({ length: 9 }, (_, i) => ({ code: `p${i}`, message: "x".repeat(400) }));
    const kept = driverProblems({ problems: many });
    expect(kept).toHaveLength(5);
    expect(kept[0]!.message).toHaveLength(300);
  });

  test("every hint reads as one English sentence for the model", () => {
    const hints: HealthHint[] = [
      { code: "access_closed", groups: 2 },
      { code: "digest_unset" },
      { code: "search_off" },
      { code: "search_off", problem: "no_key" },
      { code: "channel_problem", instanceId: "tg1", problem: "group_privacy", message: "Group privacy mode is on." },
    ];
    const lines = hints.map(describeHint);
    expect(lines[0]).toContain("2 group(s)");
    expect(lines[3]).toContain("no_key");
    expect(lines[4]).toContain("tg1");
    for (const line of lines) expect(line).not.toMatch(/[一-鿿]/);
  });
});

describe("the console's onboarding API", () => {
  function api(over: Partial<OnboardingApiDeps> = {}) {
    const r = repos();
    const sent: Array<[string, string]> = [];
    const owners = new OwnerDirectory(r.owners);
    const deps: OnboardingApiDeps = {
      repos: r,
      ownerDms: () => owners.dmScopes(),
      send: async (scopeKey, html) => void sent.push([scopeKey, html]),
      now: () => 9_000,
      ...over,
    };
    const call = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
      const url = new URL(`http://localhost/api/${path}`);
      const req = new Request(url, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const res = await handleOnboardingApi(req, url, deps);
      return res ? { status: res.status, body: (await res.json()) as Record<string, any> } : null;
    };
    return { r, sent, call };
  }

  test("lists the groups the bot is in with their access and writes a choice to the rules", async () => {
    const { r, call } = api();
    const a = group(r, "-1", "Alpha");
    const b = group(r, "-2", "Beta");
    r.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-100", chatType: "channel", title: "news" });
    r.acl.grant(b, "role", "everyone", ["chat"], OWNER_ID);

    const first = await call("onboarding");
    expect(first!.status).toBe(200);
    const listed = (first!.body.access as Array<{ scopeKey: string; title: string; access: string; decided: boolean; platform: string }>)
      .map(({ scopeKey, title, access, decided, platform }) => ({ scopeKey, title, access, decided, platform }))
      .sort((x, y) => x.title.localeCompare(y.title));
    // Groups only: a channel has no members to open it to.
    expect(listed).toEqual([
      { scopeKey: a, title: "Alpha", access: "owner", decided: false, platform: PLATFORM },
      { scopeKey: b, title: "Beta", access: "everyone", decided: true, platform: PLATFORM },
    ]);
    expect(first!.body.hints).toEqual([]);
    expect(first!.body.testMessage).toEqual({ sentAt: null, owners: 1 });

    expect((await call("onboarding/access", "PUT", { scopeKey: a, access: "chat_admin" }))!.body).toEqual({ scopeKey: a, access: "chat_admin", decided: true });
    expect(r.acl.getRule(a, "role", "chat_admin")).toMatchObject({ capabilities: ["chat"], grantedBy: ADMIN_ACTOR });
    expect((await call("onboarding/access", "PUT", { scopeKey: b, access: "owner" }))!.body).toMatchObject({ access: "owner", decided: true });
    expect(r.acl.list(b)).toEqual([]);

    // Not a group, unknown, or a bad value: nothing is written.
    expect((await call("onboarding/access", "PUT", { scopeKey: groupScope("-404"), access: "everyone" }))!.status).toBe(404);
    expect((await call("onboarding/access", "PUT", { scopeKey: `${INSTANCE}:channel:-100`, access: "everyone" }))!.status).toBe(404);
    expect((await call("onboarding/access", "PUT", { scopeKey: dmScope(OWNER_ID), access: "everyone" }))!.status).toBe(404);
    const bad = await call("onboarding/access", "PUT", { scopeKey: a, access: "system" }, { "x-tgseek-locale": "en" });
    expect(bad!.status).toBe(400);
    expect(bad!.body).toMatchObject({ code: "INVALID_INPUT", field: "access" });
    expect(r.acl.list(`${INSTANCE}:channel:-100`)).toEqual([]);
    // Paths of other modules are left to them.
    expect(await call("onboarding/access/extra", "PUT", {})).toBeNull();
    expect(await call("overview")).toBeNull();
  });

  test("the test message goes to every owner in their language and is remembered once it arrived", async () => {
    const { r, sent, call } = api();
    addOwner(r, "2000");
    r.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "2000", chatType: "private", title: "second" });
    r.settings.updateChatConfig(dmScope("2000"), { locale: "en" });
    const res = await call("onboarding/test-message", "POST");
    expect(res!.body).toEqual({ sent: 2, failed: [], sentAt: 9_000 });
    expect(Object.fromEntries(sent)[dmScope(OWNER_ID)]).toContain("测试消息");
    expect(Object.fromEntries(sent)[dmScope("2000")]).toContain("Test message");
    expect(r.settings.get(TEST_MESSAGE_KEY)).toBe("9000");
    expect((await call("onboarding"))!.body.testMessage).toEqual({ sentAt: 9_000, owners: 2 });
  });

  test("a test message that reaches nobody is reported, not remembered", async () => {
    const failing = api({ send: async () => { throw new Error("chat not found"); } });
    const res = await failing.call("onboarding/test-message", "POST");
    expect(res!.body).toMatchObject({ sent: 0, sentAt: null, failed: [{ instanceId: INSTANCE, error: "chat not found" }] });
    expect(failing.r.settings.get(TEST_MESSAGE_KEY)).toBeNull();

    const nobody = api({ ownerDms: () => [] });
    const none = await nobody.call("onboarding/test-message", "POST", undefined, { "x-tgseek-locale": "en" });
    expect(none!.status).toBe(409);
    expect(none!.body).toEqual({ error: "No owner is bound yet. Pair an owner first.", code: "NO_OWNER" });
    expect((await api({ send: undefined }).call("onboarding/test-message", "POST"))!.status).toBe(503);
  });

  test("the search test runs one search outside any chat's limit and reports a failure as a result", async () => {
    const asked: unknown[] = [];
    const working = api({
      search: {
        status: () => ({ mode: "backend", provider: "brave" }),
        search: async (query, context) => {
          asked.push([query, context.scopeKey]);
          return { source: "brave", results: [{ title: "Bun", url: "https://bun.sh/", snippet: "A fast runtime" }] };
        },
      },
    });
    expect((await working.call("search/status"))!.body).toEqual({ status: { mode: "backend", provider: "brave" }, pluginProviders: [] });
    const ok = await working.call("search/test", "POST", { query: "  bun runtime " });
    expect(ok!.body).toMatchObject({ ok: true, source: "brave", results: [{ title: "Bun", url: "https://bun.sh/", snippet: "A fast runtime" }] });
    expect(asked).toEqual([[{ query: "bun runtime", count: 5 }, null]]);
    expect((await working.call("search/test", "POST", { query: "" }))!.status).toBe(400);

    // A service that echoes its key in a result does not get it into the console.
    registerSecret("search-key-98765");
    const leaky = api({
      search: {
        status: () => ({ mode: "backend", provider: "searxng" }),
        search: async () => ({ source: "searxng", results: [{ title: "t search-key-98765", url: "https://s.example/?key=search-key-98765", snippet: "s search-key-98765" }] }),
      },
    });
    expect(JSON.stringify((await leaky.call("search/test", "POST", { query: "x" }))!.body)).not.toContain("search-key-98765");

    const broken = api({ search: { status: () => OFF, search: async () => { throw new SearchError("the search service answered HTTP 401", 401); } } });
    expect((await broken.call("search/test", "POST", { query: "x" }))!.body).toMatchObject({ ok: false, error: "the search service answered HTTP 401", status: 401 });
    // Without the service (a minimal runtime) the routes say so.
    expect((await api().call("search/status"))!.status).toBe(503);
  });
});
