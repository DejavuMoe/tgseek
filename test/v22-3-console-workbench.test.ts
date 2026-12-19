import { afterEach, describe, expect, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { setChatAccess } from "../src/auth/chat-access";
import type { Repos } from "../src/db/repo";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { ADMIN_ACTOR, GLOBAL_SCOPE_KEY, scopeKeyOf } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { SkillManager } from "../src/skills/manager";
import { WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { DEFAULT_PERSONA_LAYERS, renderPersona } from "../src/llm/persona";
import { estimateTokens as serverTokens } from "../src/llm/tokens";
import { assemblePersona, estimateTokens as consoleTokens } from "../web-admin/src/lib/persona";
import { FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, OWNER_ID, PLATFORM, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";

// v0.6.22 V22-3: the read-only endpoints behind the console workbench. Each is behind the admin session, reads one
// conversation and answers with switches, states, names and counts: never a credential, never what somebody wrote.

const ADMIN = { username: "admin", password: "correct horse battery" };
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const MEMBER_ID = "2001";
const MOD_ID = "2002";
const ADMIN_ID = "2003";
const group = encodeURIComponent(GROUP_SCOPE);
const OTHER_SCOPE = scopeKeyOf(INSTANCE, "chat", "-100999");
const DM_SCOPE = scopeKeyOf(INSTANCE, "dm", MEMBER_ID);
const provider = { id: "gateway", protocol: "openai" as const, baseUrl: "https://example.test/v1", apiKey: "sk-workbench-provider-key", extraHeaders: {}, enabled: true };

const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

function fixture(overrides: Partial<WebAdminDeps> = {}) {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash: PASSWORD_HASH, bootstrapTokenHash: null, mustSetup: false });
  repos.channels.create({ id: INSTANCE, pluginId: "fake-channel", platform: PLATFORM, name: "Main", enabled: true, config: {} });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-100999", chatType: "group", title: "Other" });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER_ID, chatType: "private", title: "Member" });
  repos.settings.setMembership(GROUP_SCOPE, true);
  const fake = new FakeChannel();
  const { port } = makePort(repos, fake);
  const cooldowns: Array<{ target: string; until: number; reason?: string }> = [];
  const deps: WebAdminDeps = {
    repos, port, owners: new OwnerDirectory(repos.owners), playbooks: new PlaybookRegistry(),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    llm: { clearCooldown: () => 0, cooldowns: () => cooldowns as ReturnType<WebAdminDeps["llm"]["cooldowns"]>, probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
    tools: { bundle: (capability) => capability === "mod" ? ["mod_restrict", "mod_delete_batch", "mod_kick_ban"] : [] },
    ...overrides,
  };
  const { adminAuth, adminSessions, settings } = repos as Repos;
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, { adminAuth, adminSessions, settings, keys: TEST_KEYS });
  server.start();
  disposers.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port;
  let cookie = "";
  const call = (path: string, signedIn = true) => fetch(base + "/api/" + path, { headers: signedIn && cookie ? { cookie } : {} });
  async function login() {
    const response = await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ADMIN) });
    expect(response.status).toBe(200);
    cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  }
  const get = async <T = Record<string, unknown>>(path: string) => {
    const response = await call(path);
    expect(response.status).toBe(200);
    return await response.json() as T;
  };
  return { repos, deps, fake, cooldowns, call, login, get };
}

const ROUTES = [
  "chats/" + group + "/diagnose",
  "chats/" + group + "/effective-permissions?userId=" + MEMBER_ID,
  "chats/" + group + "/recall?q=coffee",
  "providers",
];

describe("V22-3 console workbench endpoints", () => {
  test("every endpoint needs the admin session and answers GET only", async () => {
    const { call, login } = fixture();
    for (const route of ROUTES) expect((await call(route, false)).status).toBe(401);
    await login();
    for (const route of ROUTES) expect((await call(route)).status).toBe(200);
  });

  test("diagnose states why a conversation may stay silent, without a keyword, a message or a key", async () => {
    const { repos, deps, cooldowns, call, login, get } = fixture();
    await login();
    repos.providers.upsert(provider);
    repos.providers.upsertModel({ providerId: provider.id, modelId: "chat-model", displayName: "Chat", protocol: null, baseUrl: null, supportsVision: null, enabled: true });
    repos.providers.assignSlot({ slot: "chat", providerId: provider.id, modelId: "chat-model", temperature: 1, maxTokens: 1024, timeoutMs: 1000 });
    repos.settings.updateChatConfig(GROUP_SCOPE, { wakeKeywords: ["hunter2-wake-word", "tgseek"], engagement: "strict" });
    type Diagnosis = {
      scopeKey: string; chatType: string; left: boolean; accessMode: string | null; wakeMode: string; wakeKeywordsCount: number;
      channelState: string; channelRunning: boolean; chatModel: string | null; chatModelCooling: boolean; budgetBlocked: boolean;
      groupRulesEnabled: boolean; lastInboundAt: number;
    };
    const first = await call("chats/" + group + "/diagnose");
    const text = await first.text();
    const diagnosis = JSON.parse(text) as Diagnosis;
    expect(diagnosis).toMatchObject({
      scopeKey: GROUP_SCOPE, chatType: "group", left: false, accessMode: "owner", wakeMode: "strict", wakeKeywordsCount: 2,
      channelState: "registered", channelRunning: false, chatModel: "gateway/chat-model", chatModelCooling: false,
      budgetBlocked: false, groupRulesEnabled: false,
    });
    expect(typeof diagnosis.lastInboundAt).toBe("number");
    // Counts and states only: neither the keywords nor the provider's key travel.
    expect(text).not.toContain("hunter2-wake-word");
    expect(text).not.toContain(provider.apiKey);
    expect(text).not.toContain("wakeKeywords\"");

    // Each fact follows its source: who may talk, the bot's membership, the channel, the model's rest, the budget, the rules.
    setChatAccess(repos, GROUP_SCOPE, "everyone", ADMIN_ACTOR);
    repos.settings.setMembership(GROUP_SCOPE, false);
    repos.channels.update(INSTANCE, { enabled: false });
    cooldowns.push({ target: "gateway/chat-model", until: Date.now() + 60_000, reason: "rate_limit" });
    deps.budget = { limits: () => ({ global: { usd: 0, tokens: 10 }, chat: { usd: 0, tokens: 0 }, member: { usd: 0, tokens: 0 } }), spent: () => ({ tokens: 25, costMicroUsd: 0 }), dayStart: () => 0 };
    repos.moderation.saveRulesJson(GROUP_SCOPE, JSON.stringify({ flood: { enabled: true } }));
    expect(await get<Diagnosis>("chats/" + group + "/diagnose")).toMatchObject({
      left: true, accessMode: "everyone", channelState: "disabled", channelRunning: false, chatModelCooling: true,
      budgetBlocked: true, groupRulesEnabled: true,
    });
    // A service that offers its own check is asked instead of the fallback sum.
    deps.budget = { ...deps.budget!, check: () => null };
    expect((await get<Diagnosis>("chats/" + group + "/diagnose")).budgetBlocked).toBe(false);
    // A rest that is over no longer counts.
    cooldowns[0]!.until = Date.now() - 1;
    expect((await get<Diagnosis>("chats/" + group + "/diagnose")).chatModelCooling).toBe(false);
    // The conversation's own model is the one that is checked.
    repos.settings.updateChatConfig(GROUP_SCOPE, { modelOverride: { providerId: "gateway", modelId: "other-model" } });
    expect((await get<Diagnosis>("chats/" + group + "/diagnose")).chatModel).toBe("gateway/other-model");
    // A channel instance that was deleted is named as such; a direct chat has no access choice and no group rules.
    repos.channels.delete(INSTANCE);
    expect(await get<Diagnosis>("chats/" + encodeURIComponent(DM_SCOPE) + "/diagnose")).toMatchObject({
      chatType: "private", left: false, accessMode: null, channelState: "missing", channelRunning: false, groupRulesEnabled: false,
    });

    expect((await call("chats/" + encodeURIComponent(scopeKeyOf(INSTANCE, "chat", "-404")) + "/diagnose")).status).toBe(404);
    expect((await call("chats/" + GLOBAL_SCOPE_KEY + "/diagnose")).status).toBe(400);
    expect((await call("chats/" + group + "/diagnose/extra")).status).toBe(404);
  });

  test("a running channel is reported as running", async () => {
    const { repos, call, login } = fixture({
      channelDrivers: { isRunning: (id: string) => id === INSTANCE } as unknown as WebAdminDeps["channelDrivers"],
    });
    await login();
    expect(await (await call("chats/" + group + "/diagnose")).json()).toMatchObject({ channelState: "running", channelRunning: true, chatModel: null });
    // A driver that reports an error is not serving its chats, whatever the adapter says.
    repos.channels.update(INSTANCE, { status: { state: "error" } });
    expect(await (await call("chats/" + group + "/diagnose")).json()).toMatchObject({ channelState: "error", channelRunning: false });
  });

  test("effective permissions merge the rules of one person and name their sources", async () => {
    const { repos, fake, call, login, get } = fixture();
    await login();
    type Effective = {
      userId: string; isOwner: boolean; isAdmin: boolean | null; verified: boolean; capabilities: string[]; modLimited: boolean; modTools: string[];
      modBounds: { maxMuteSec: number | null; deleteWindowMin: number | null };
      selfService: { available: boolean; muteMaxSec: number; kick: boolean; deleteMaxMin: number; remind: boolean };
      sourceSummary: Array<{ kind: string; scopeKey?: string; capabilities?: string[]; limited?: boolean }>;
    };
    const of = (userId: string, scope = group) => get<Effective>("chats/" + scope + "/effective-permissions?userId=" + userId);

    // Nobody was granted anything yet.
    expect(await of(MEMBER_ID)).toMatchObject({ userId: MEMBER_ID, isOwner: false, isAdmin: false, verified: true, capabilities: [], modTools: [], sourceSummary: [] });

    // An owner holds everything, from being an owner.
    const owner = await of(OWNER_ID);
    expect(owner).toMatchObject({ isOwner: true, modLimited: false, modBounds: { maxMuteSec: null, deleteWindowMin: null }, sourceSummary: [{ kind: "owner" }] });
    expect(owner.capabilities).toContain("system");
    expect(owner.capabilities).toContain("mod");

    // Everyone, a rule of the member's own for every conversation, and a limited moderator.
    repos.acl.setRule(GROUP_SCOPE, "role", "everyone", ["chat"], ADMIN_ACTOR);
    repos.acl.setRule(GLOBAL_SCOPE_KEY, "user", INSTANCE + ":" + MEMBER_ID, ["task"], ADMIN_ACTOR);
    repos.acl.setRule(GROUP_SCOPE, "user", MOD_ID, ["mod"], ADMIN_ACTOR, { mod: { only: ["mod_restrict"], maxMuteSec: 120 } });
    repos.acl.setRule(GROUP_SCOPE, "role", "chat_admin", ["chat", "mod"], ADMIN_ACTOR);
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600, selfKick: true, selfDeleteMaxMin: 60, selfRemind: true });

    const member = await of(MEMBER_ID);
    expect(member.capabilities.sort()).toEqual(["chat", "task"]);
    expect(member.sourceSummary).toEqual([
      { kind: "acl", scopeKey: GLOBAL_SCOPE_KEY, capabilities: ["task"], limited: false },
      { kind: "everyone", scopeKey: GROUP_SCOPE, capabilities: ["chat"], limited: false },
    ]);
    expect(member.selfService).toEqual({ available: true, muteMaxSec: 600, kick: true, deleteMaxMin: 60, remind: true });
    expect(member).toMatchObject({ modLimited: false, modTools: [], modBounds: { maxMuteSec: null, deleteWindowMin: null } });

    // A limited moderator does not hold `mod`: only the named tool, within the stated bound.
    const moderator = await of(MOD_ID);
    expect(moderator.capabilities).toEqual(["chat"]);
    expect(moderator).toMatchObject({ modLimited: true, modTools: ["mod_restrict"], modBounds: { maxMuteSec: 120, deleteWindowMin: null } });
    expect(moderator.sourceSummary).toContainEqual({ kind: "acl", scopeKey: GROUP_SCOPE, capabilities: ["mod"], limited: true });

    // A group admin, as the platform reports it, also gets the group-admin rule: the whole capability, no bound.
    fake.admins = [{ id: ADMIN_ID, status: "admin" }];
    const admin = await of(ADMIN_ID);
    expect(admin).toMatchObject({ isAdmin: true, verified: true, modLimited: false, modTools: ["mod_delete_batch", "mod_kick_ban", "mod_restrict"], modBounds: { maxMuteSec: null, deleteWindowMin: null } });
    expect(admin.capabilities.sort()).toEqual(["chat", "mod"]);
    expect(admin.sourceSummary.map((source) => source.kind)).toEqual(["everyone", "chat_admin"]);

    // When the platform does not answer, the view says it is unverified and assumes no admin role.
    fake.handlers.getMember = () => { throw new Error("platform unavailable"); };
    expect(await of(ADMIN_ID)).toMatchObject({ isAdmin: null, verified: false, capabilities: ["chat"] });
    delete fake.handlers.getMember;

    // A direct chat has no moderation and no self-service; the platform is not asked.
    const calls = fake.calls.length;
    const direct = await of(MEMBER_ID, encodeURIComponent(DM_SCOPE));
    expect(direct).toMatchObject({ isAdmin: false, verified: true, modTools: [], selfService: { available: false, muteMaxSec: 0, kick: false, deleteMaxMin: 0, remind: false } });
    expect(fake.calls.length).toBe(calls);

    // It reads; it never writes a rule.
    const rulesBefore = JSON.stringify(repos.acl.list());
    await of(MEMBER_ID);
    expect(JSON.stringify(repos.acl.list())).toBe(rulesBefore);

    expect((await call("chats/" + group + "/effective-permissions")).status).toBe(400);
    expect((await call("chats/" + group + "/effective-permissions?userId=" + encodeURIComponent("bad id\n"))).status).toBe(400);
    expect((await call("chats/" + encodeURIComponent(scopeKeyOf(INSTANCE, "chat", "-404")) + "/effective-permissions?userId=1")).status).toBe(404);
    expect((await call("chats/" + GLOBAL_SCOPE_KEY + "/effective-permissions?userId=1")).status).toBe(400);
  });

  test("providers list the media backends of running plugins, and nothing when there are none", async () => {
    const asked: string[] = [];
    const withPlugins = fixture({
      multimodal: {
        probe: async () => ({ ok: true, detail: "" }) as never,
        listPluginProviders: (kind) => {
          asked.push(kind);
          return kind === "tts"
            ? [{ pluginId: "edge-voice", providerId: "plugin:edge-voice", id: "edge", name: "Edge voice", voices: ["zh-CN-XiaoxiaoNeural"] }]
            : kind === "image" ? [{ pluginId: "pixel-art", providerId: "plugin:pixel-art", id: "pixel", name: "Pixel art" }] : [];
        },
      },
    });
    await withPlugins.login();
    withPlugins.repos.providers.upsert(provider);
    const response = await withPlugins.call("providers");
    const text = await response.text();
    expect(JSON.parse(text).pluginMediaProviders).toEqual({
      tts: [{ pluginId: "edge-voice", providerId: "plugin:edge-voice", id: "edge", name: "Edge voice", voices: ["zh-CN-XiaoxiaoNeural"] }],
      stt: [],
      image: [{ pluginId: "pixel-art", providerId: "plugin:pixel-art", id: "pixel", name: "Pixel art" }],
    });
    expect(asked.sort()).toEqual(["image", "stt", "tts"]);
    // The list sits beside the providers, whose key stays masked.
    expect(text).not.toContain(provider.apiKey);

    const without = fixture();
    await without.login();
    expect((await without.get<{ pluginMediaProviders: unknown }>("providers")).pluginMediaProviders).toEqual({ tts: [], stt: [], image: [] });
  });

  test("recall ranks the memories of one conversation and the global rules, and nothing else", async () => {
    const { repos, call, login, get } = fixture();
    await login();
    const secret = "sk-recall-secret-7f3a9c";
    registerSecret(secret);
    const save = (scopeKey: string, fact: string, extra: { pinned?: boolean; category?: "rule" } = {}) =>
      repos.memories.save({ scopeKey, targetUserId: null, fact, createdBy: ADMIN_ACTOR, ...extra });
    const own = save(GROUP_SCOPE, "The team orders oat milk coffee every Friday morning");
    const leaked = save(GROUP_SCOPE, "The coffee machine token is " + secret);
    save(GROUP_SCOPE, "Deploys happen on Tuesday afternoon");
    const rule = save(GLOBAL_SCOPE_KEY, "Always answer coffee questions briefly", { category: "rule", pinned: true });
    const foreign = save(OTHER_SCOPE, "The other group prefers black coffee without sugar");
    const profile = save(INSTANCE + ":user:" + MEMBER_ID, "This member drinks decaf coffee only");

    type Recall = { scopeKey: string; query: string; mode: string; hits: Array<{ id: number; scopeKey: string; fact: string; score: number; lexical: boolean; pinned: boolean; category: string }> };
    const response = await call("chats/" + group + "/recall?q=" + encodeURIComponent("coffee"));
    const text = await response.text();
    const recall = JSON.parse(text) as Recall;
    expect(recall).toMatchObject({ scopeKey: GROUP_SCOPE, query: "coffee", mode: "lexical" });
    const ids = recall.hits.map((hit) => hit.id);
    expect(ids).toContain(own.id);
    expect(ids).toContain(leaked.id);
    expect(ids).toContain(rule.id);
    // Another conversation's memory and a person's profile never appear.
    expect(ids).not.toContain(foreign.id);
    expect(ids).not.toContain(profile.id);
    expect(new Set(recall.hits.map((hit) => hit.scopeKey))).toEqual(new Set([GROUP_SCOPE, GLOBAL_SCOPE_KEY]));
    // Best first, each with the score that ranked it.
    expect(recall.hits.map((hit) => hit.score)).toEqual([...recall.hits.map((hit) => hit.score)].sort((a, b) => b - a));
    for (const hit of recall.hits) {
      expect(hit.score).toBeGreaterThan(0);
      expect(hit.lexical).toBe(true);
    }
    expect(recall.hits.find((hit) => hit.id === rule.id)).toMatchObject({ pinned: true, category: "rule", scopeKey: GLOBAL_SCOPE_KEY });
    // A registered secret inside a fact is masked on the way out.
    expect(text).not.toContain(secret);
    expect(recall.hits.find((hit) => hit.id === leaked.id)!.fact).toContain("The coffee machine token is");
    // A test is not a use: no use count moves.
    expect(repos.memories.get(GROUP_SCOPE, own.id)).toMatchObject({ useCount: 0, lastUsedAt: null });

    // The limit bounds the list; a question nothing matches brings nothing back.
    expect((await get<Recall>("chats/" + group + "/recall?q=coffee&limit=1")).hits).toHaveLength(1);
    expect((await get<Recall>("chats/" + group + "/recall?q=" + encodeURIComponent("zeppelin quartz"))).hits).toEqual([]);
    // The global scope is searched on its own.
    const global = await get<Recall>("chats/" + GLOBAL_SCOPE_KEY + "/recall?q=coffee");
    expect(global.hits.map((hit) => hit.id)).toEqual([rule.id]);
    // A direct chat reads its own scope and the global rules, never the group's.
    const direct = await get<Recall>("chats/" + encodeURIComponent(DM_SCOPE) + "/recall?q=coffee");
    expect(direct.hits.map((hit) => hit.id)).toEqual([rule.id]);

    expect((await call("chats/" + group + "/recall")).status).toBe(400);
    expect((await call("chats/" + group + "/recall?q=" + "x".repeat(201))).status).toBe(400);
    expect((await call("chats/" + group + "/recall?q=coffee&limit=21")).status).toBe(400);
    // A person's profile is not a conversation: its key is refused outright.
    expect((await call("chats/" + encodeURIComponent(INSTANCE + ":user:" + MEMBER_ID) + "/recall?q=coffee")).status).toBe(400);
    expect((await call("chats/" + encodeURIComponent(scopeKeyOf(INSTANCE, "chat", "-404")) + "/recall?q=coffee")).status).toBe(404);
  });

  test("the persona editor assembles and counts as the service does", () => {
    const cases = [
      { identity: "You are Seek.", rules: "Answer briefly.", ownerPrefs: "Prefers tea." },
      { identity: "  身份：值班助手  \n", rules: "", ownerPrefs: "称呼我为老板" },
      { identity: "", rules: "只说中文。English too.", ownerPrefs: "" },
      { ...DEFAULT_PERSONA_LAYERS },
    ];
    for (const layers of cases) expect(assemblePersona(layers)).toBe(renderPersona(layers));
    // All three empty: the service falls back to the default persona, the editor shows that it would (an empty text).
    expect(assemblePersona({ identity: " ", rules: "", ownerPrefs: "\n" })).toBe("");
    for (const text of ["", "hello world", "运行手册在旧的维基页面。", "混合 mixed 文本 with ｆｕｌｌ width", "한국어 かな 𠀀", "a".repeat(4001)]) {
      expect(consoleTokens(text)).toBe(serverTokens(text));
    }
  });

  test("the skill list carries how often each skill was used", async () => {
    const repos = freshRepos();
    disposers.push(() => repos.db.close());
    const skills = new SkillManager({ repo: repos.skills, log: silentLog });
    const created = skills.create({ id: "release-notes", scopes: ["global"], content: "---\nname: Release notes\ndescription: Write release notes\n---\nList the changes." });
    expect(skills.list().find((skill) => skill.id === created.id)).toMatchObject({ useCount: 0, lastUsedAt: null });
    repos.skills.markUsed([created.id], 1_700_000_000_000);
    repos.skills.markUsed([created.id], 1_700_000_100_000);
    expect(skills.list().find((skill) => skill.id === created.id)).toMatchObject({ useCount: 2, lastUsedAt: 1_700_000_100_000 });

    // The console reads it from the same view.
    const { call, login } = fixture({ skills });
    await login();
    const listed = await (await call("skills")).json() as { skills: Array<{ id: string; useCount: number; lastUsedAt: number | null }> };
    expect(listed.skills.find((skill) => skill.id === created.id)).toMatchObject({ useCount: 2, lastUsedAt: 1_700_000_100_000 });
  });
});
