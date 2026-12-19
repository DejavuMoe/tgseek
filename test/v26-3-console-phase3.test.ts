import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OwnerDirectory } from "../src/auth";
import { SLOT_DEFAULTS } from "../src/config";
import { MODEL_KINDS, MODEL_SLOTS, MULTIMODAL_SLOTS } from "../src/db/repo/providers";
import { kindServes, slotKind } from "../src/llm/model-catalog";
import { MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry } from "../src/llm/registry";
import { PlaybookRegistry } from "../src/playbooks";
import { scopeKeyOf } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { WebAdminServer } from "../src/web-admin";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import type { ConversationView, Provider as ProviderView, Slot } from "../web-admin/src/lib/types";
import {
  firstFitting, fitsSlot, GENERATION_SLOTS, isEndpointSlot, isGenerationSlot, isMultimodalSlot, kindUncertain, MULTIMODAL_SLOT_ORDER, servesDecisions, servesGeneration,
  SLOT_FORM_DEFAULTS, SLOT_ORDER, SLOT_ROWS, slotModelKind,
} from "../web-admin/src/views/models/slots";
import { freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, PLATFORM, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";

// v0.6.26 V26-3: what the console's Phase 3 controls talk to and how they read it. The music and video slots on the
// Models page (assigned, listed and cleared like the other optional slots, with the rules the form follows held
// against the service's own), and a group's two switches that let its members generate music or video (decision 4A:
// off by default, so both stay with the owners). Every route is behind the admin session; a change needs the CSRF token.

const zh = ZH as Record<string, string>;
const en = EN as Record<string, string>;
const ADMIN = { username: "admin", password: "correct horse battery" };
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const KEY = "test-provider-key-never-in-an-answer";
const VIEWS = join(import.meta.dir, "../web-admin/src/views");
const PROTOCOLS = ["openai", "openai-responses", "anthropic", "gemini"] as const;
const MUSIC = "lyria-4";
const VIDEO = "gemini-omni-1.2";
const MEMBER_ID = "2001";
const DM_SCOPE = scopeKeyOf(INSTANCE, "dm", MEMBER_ID);

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/**
 * The service with its console API: a provider on the Gemini protocol (`g`) with a music and a video model, one on an
 * OpenAI protocol (`o`), a group and a member's direct chat.
 */
function fixture() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash: PASSWORD_HASH, bootstrapTokenHash: null, mustSetup: false });
  repos.providers.upsert({ id: "g", protocol: "gemini", baseUrl: "http://provider.invalid/v1beta", apiKey: KEY, extraHeaders: {}, enabled: true });
  repos.providers.upsert({ id: "o", protocol: "openai", baseUrl: "http://provider.invalid/v1", apiKey: KEY, extraHeaders: {}, enabled: true });
  for (const modelId of [MUSIC, VIDEO]) {
    repos.providers.upsertModel({ providerId: "g", modelId, displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true });
  }
  repos.providers.upsertModel({ providerId: "g", modelId: "stated-chat", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, kind: "chat" });
  repos.channels.create({ id: INSTANCE, pluginId: "fake-channel", platform: PLATFORM, name: "Main", enabled: true, config: {} });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER_ID, chatType: "private", title: "Member" });
  const llm = new LlmRegistry(repos, silentLog);
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, owners: new OwnerDirectory(repos.owners), playbooks: new PlaybookRegistry(),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), llm, multimodal: new MultimodalClient(llm, repos, silentLog),
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
  }, { ...repos, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port + "/api/";
  let cookie = "";
  let csrf = "";
  /** `extra` may replace the token; before `login` neither the session nor the token is sent. */
  const call = (path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) => fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extra,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  async function login() {
    const response = await call("auth/login", "POST", ADMIN);
    expect(response.status).toBe(200);
    cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    csrf = (await response.json() as { csrfToken: string }).csrfToken;
  }
  const slots = async () => (await (await call("llm/slots")).json() as { slots: Slot[] }).slots;
  return { repos, call, login, slots };
}

/** What the slot drawer sends for a music or video slot: a model, the timeout in milliseconds and the backups. */
const drawerBody = (slot: "music" | "video", modelId: string, timeoutSec = SLOT_FORM_DEFAULTS[slot].timeoutSec) =>
  ({ providerId: "g", modelId, timeoutMs: timeoutSec * 1000, fallbacks: [] });

describe("console Phase 3: the dictionary and the views", () => {
  const PATTERN = /^slot\.(?:music|video)(?:\.hint)?$|^sdrawer\.(?:generationSub|ownersOnly|generationProtocol)$|^conv\.(?:media\.|member(?:Music|Video))/;
  const NEW_KEYS = [
    "conv.media.desc", "conv.media.title", "conv.memberMusic", "conv.memberMusicHint", "conv.memberVideo", "conv.memberVideoHint",
    "sdrawer.generationProtocol", "sdrawer.generationSub", "sdrawer.ownersOnly", "slot.music", "slot.music.hint", "slot.video", "slot.video.hint",
  ];

  test("every new text exists in both languages, with the same values in it", () => {
    expect(Object.keys(zh).filter((key) => PATTERN.test(key)).sort()).toEqual(NEW_KEYS);
    expect(Object.keys(en).filter((key) => PATTERN.test(key)).sort()).toEqual(NEW_KEYS);
    const names = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))].sort().join(",");
    for (const key of NEW_KEYS) {
      expect(zh[key]!.trim().length, key).toBeGreaterThan(0);
      expect(en[key]!.trim().length, key).toBeGreaterThan(0);
      expect(names(en[key]!), key).toBe(names(zh[key]!));
      // Each language is worded in its own script: no key was left with the other's text.
      expect(/[\u3400-\u9fff]/.test(en[key]!), key).toBe(false);
      expect(/[\u3400-\u9fff]/.test(zh[key]!), key).toBe(true);
    }
    // The whole dictionary still pairs up, not only the new part of it.
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });

  test("the two switches are named as decided, and the slot's note names the switch it points at", () => {
    expect([en["conv.memberMusic"], zh["conv.memberMusic"]]).toEqual(["Allow members to generate music", "允许群成员生成音乐"]);
    expect([en["conv.memberVideo"], zh["conv.memberVideo"]]).toEqual(["Allow members to generate video", "允许群成员生成视频"]);
    for (const table of [en, zh]) {
      expect(table["sdrawer.ownersOnly"]).toContain("{switch}");
      expect(table["sdrawer.generationProtocol"]).toContain("{id}");
      // Each switch says that it starts off, in the words of its own language.
      for (const key of ["conv.memberMusicHint", "conv.memberVideoHint"]) expect(table[key]).toMatch(/^(?:Off by default|默认关闭)/);
    }
    const drawer = readFileSync(join(VIEWS, "models/SlotDrawer.svelte"), "utf8");
    expect(drawer).toContain('t("sdrawer.ownersOnly", { switch: t(slot === "music" ? "conv.memberMusic" : "conv.memberVideo") })');
    // Every slot has a name and a hint, the two new ones included.
    for (const slot of SLOT_ROWS) for (const key of ["slot." + slot, "slot." + slot + ".hint"]) {
      expect(zh[key], key).toBeString();
      expect(en[key], key).toBeString();
    }
  });

  test("the changed views render text only through t(), never as HTML, and carry no text of their own", () => {
    for (const file of ["Models.svelte", "models/SlotDrawer.svelte", "agent/SelfServiceSettings.svelte", "agent/GroupSelfService.svelte", "agent/ConversationDrawer.svelte"]) {
      const text = readFileSync(join(VIEWS, file), "utf8");
      expect(text.includes("{@html"), file).toBe(false);
      expect(/[\u3400-\u9fff]/.test(text), file).toBe(false);
      expect(/\sstyle=/.test(text), file).toBe(false);
    }
    // Both places that edit a group's settings bind the two switches; the card sends them like the other five.
    const settings = readFileSync(join(VIEWS, "agent/SelfServiceSettings.svelte"), "utf8");
    for (const key of ["conv.media.title", "conv.media.desc", "conv.memberMusic", "conv.memberMusicHint", "conv.memberVideo", "conv.memberVideoHint"]) {
      expect(settings, key).toContain('t("' + key + '")');
    }
    expect(readFileSync(join(VIEWS, "agent/GroupSelfService.svelte"), "utf8"))
      .toContain('const keys = ["selfMuteMaxSec", "selfKick", "selfDeleteMaxMin", "selfRemind", "allowModRequests", "allowMemberMusic", "allowMemberVideo"] as const;');
    const conversation = readFileSync(join(VIEWS, "agent/ConversationDrawer.svelte"), "utf8");
    expect(conversation).toContain("bind:allowMemberMusic bind:allowMemberVideo");
    // A music or video slot offers no test: the service has none, and one would generate for real.
    expect(readFileSync(join(VIEWS, "Models.svelte"), "utf8")).toContain("{#if !isGenerationSlot(row.name)}");
  });
});

describe("console Phase 3: the slots' rules are the service's", () => {
  test("the console lists every slot the service stores, the media slots in the service's order", () => {
    expect([...MULTIMODAL_SLOT_ORDER]).toEqual([...MULTIMODAL_SLOTS]);
    expect([...SLOT_ROWS].sort()).toEqual([...MODEL_SLOTS].sort());
    expect(new Set(SLOT_ROWS).size).toBe(SLOT_ROWS.length);
    expect([...SLOT_ROWS]).toEqual([...SLOT_ORDER, "decision", "stt", "tts", "image", "music", "video", "embedding"]);
    expect([...GENERATION_SLOTS]).toEqual(["music", "video"]);
    for (const slot of SLOT_ROWS) {
      expect(isGenerationSlot(slot), slot).toBe(slot === "music" || slot === "video");
      expect(isMultimodalSlot(slot), slot).toBe((MULTIMODAL_SLOTS as readonly string[]).includes(slot));
    }
    for (const slot of GENERATION_SLOTS) expect([isMultimodalSlot(slot), isEndpointSlot(slot)], slot).toEqual([true, true]);
  });

  test("a slot takes the kind of model the service takes for it", () => {
    for (const slot of MODEL_SLOTS) expect(slotModelKind(slot), slot).toBe(slotKind(slot));
    expect([slotModelKind("music"), slotModelKind("video"), slotModelKind("unknown")]).toEqual(["music", "video", "chat"]);
    for (const slot of MODEL_SLOTS) for (const kind of MODEL_KINDS) for (const protocol of PROTOCOLS) {
      const model = { effective: { kind, kindKnown: true }, effectiveProtocol: protocol };
      expect(fitsSlot(model, slot), [slot, kind, protocol].join(" ")).toBe(kindServes(kind, slot, protocol));
    }
    // A model whose kind nobody knows is offered, and the drawer says that its kind is unverified.
    const unknown = { effective: { kind: "chat" as const, kindKnown: false } };
    for (const slot of GENERATION_SLOTS) expect([fitsSlot(unknown, slot), kindUncertain(unknown, slot)], slot).toEqual([true, true]);
    expect(kindUncertain({ effective: { kindKnown: true } }, "music")).toBe(false);
  });

  test("a slot's form opens on a model known to be of its kind before one whose kind nobody knows", () => {
    const model = (modelId: string, kind: (typeof MODEL_KINDS)[number], kindKnown = true) => ({ modelId, effective: { kind, kindKnown } });
    const catalog = [model("mystery", "chat", false), model("chat-a", "chat"), model(VIDEO, "video"), model(MUSIC, "music")];
    expect(firstFitting(catalog, "music")?.modelId).toBe(MUSIC);
    expect(firstFitting(catalog, "video")?.modelId).toBe(VIDEO);
    expect(firstFitting(catalog, "chat")?.modelId).toBe("chat-a");
    // No model of the kind: the first one the service would still take, else nothing.
    expect(firstFitting(catalog, "image")?.modelId).toBe("mystery");
    expect(firstFitting([model("chat-a", "chat")], "music")).toBeUndefined();
  });

  test("a form starts from the service's own settings for the slot", () => {
    expect(Object.keys(SLOT_FORM_DEFAULTS).sort()).toEqual([...MODEL_SLOTS].sort());
    for (const slot of MODEL_SLOTS) {
      const { temperature, maxTokens, timeoutMs } = SLOT_DEFAULTS[slot];
      expect(SLOT_FORM_DEFAULTS[slot], slot).toEqual({ temperature, maxTokens, timeoutSec: timeoutMs / 1000 });
    }
    expect([SLOT_FORM_DEFAULTS.music.timeoutSec, SLOT_FORM_DEFAULTS.video.timeoutSec]).toEqual([300, 240]);
    // The form's timeout field goes up to 600 seconds, which both defaults are within.
    for (const slot of GENERATION_SLOTS) expect(SLOT_FORM_DEFAULTS[slot].timeoutSec).toBeLessThanOrEqual(600);
  });

  test("music and video are generated over the Gemini protocol only", () => {
    expect(PROTOCOLS.filter(servesGeneration)).toEqual(["gemini"]);
    expect(PROTOCOLS.filter(servesDecisions)).toEqual(["openai", "openai-responses"]);
  });
});

describe("console Phase 3: the music and video slots", () => {
  test("a slot is assigned, listed and cleared only with the session and the token", async () => {
    const { repos, call, login, slots } = fixture();
    for (const [method, body] of [["PUT", drawerBody("music", MUSIC)], ["DELETE", undefined], ["GET", undefined]] as const) {
      expect((await call(method === "GET" ? "llm/slots" : "llm/slots/music", method, body)).status, method).toBe(401);
    }
    await login();
    expect((await slots()).filter((item) => isGenerationSlot(item.slot))).toEqual([]);
    for (const token of ["", "wrong"]) {
      expect((await call("llm/slots/music", "PUT", drawerBody("music", MUSIC), { "x-csrf-token": token })).status).toBe(403);
    }
    expect(repos.providers.getSlot("music")).toBeNull();

    for (const [slot, modelId] of [["music", MUSIC], ["video", VIDEO]] as const) {
      const assigned = await call("llm/slots/" + slot, "PUT", drawerBody(slot, modelId));
      expect(assigned.status, slot).toBe(200);
      const text = await assigned.text();
      expect(text).not.toContain(KEY);
      // The drawer sends no sampling settings: the service fills in its own, with no token budget.
      expect(JSON.parse(text), slot).toMatchObject({ slot, providerId: "g", modelId, ...SLOT_DEFAULTS[slot], fallbacks: [] });
      expect(repos.providers.getSlot(slot), slot).toMatchObject({ providerId: "g", modelId, ...SLOT_DEFAULTS[slot] });
    }
    expect((await slots()).filter((item) => isGenerationSlot(item.slot)).map((item) => [item.slot, item.modelId, item.timeoutMs, item.maxTokens]))
      .toEqual([["music", MUSIC, 300_000, 0], ["video", VIDEO, 240_000, 0]]);
    // The Models page reads the slots with the provider list: each says which protocol its model is asked over.
    const page = await (await call("providers")).json() as { providers: ProviderView[]; slots: Slot[] };
    expect(JSON.stringify(page)).not.toContain(KEY);
    for (const slot of GENERATION_SLOTS) expect(page.slots.find((item) => item.slot === slot), slot).toMatchObject({ providerId: "g", effectiveProtocol: "gemini" });
    const saved = page.providers.find((item) => item.id === "g")!.models;
    expect(saved.filter((model) => fitsSlot(model, "music")).map((model) => model.modelId)).toEqual([MUSIC]);
    expect(saved.filter((model) => fitsSlot(model, "video")).map((model) => model.modelId)).toEqual([VIDEO]);
    expect(firstFitting(saved, "music")?.modelId).toBe(MUSIC);

    // A timeout of the operator's own, and a slot's stored settings sent back as they are (a zero token budget included).
    const slower = await call("llm/slots/video", "PUT", drawerBody("video", VIDEO, 600));
    expect(await slower.json()).toMatchObject({ slot: "video", timeoutMs: 600_000, maxTokens: 0 });
    const stored = repos.providers.getSlot("video")!;
    const { providerId, modelId, temperature, maxTokens, timeoutMs, fallbacks } = stored;
    expect((await call("llm/slots/video", "PUT", { providerId, modelId, temperature, maxTokens, timeoutMs, fallbacks })).status).toBe(200);
    expect(repos.providers.getSlot("video")).toMatchObject({ modelId: VIDEO, timeoutMs: 600_000, maxTokens: 0 });

    for (const token of ["", "wrong"]) expect((await call("llm/slots/music", "DELETE", undefined, { "x-csrf-token": token })).status).toBe(403);
    expect(repos.providers.getSlot("music")).not.toBeNull();
    for (const slot of GENERATION_SLOTS) {
      expect(await (await call("llm/slots/" + slot, "DELETE")).json(), slot).toEqual({ cleared: true });
      expect(repos.providers.getSlot(slot), slot).toBeNull();
      // Clearing an empty slot changes nothing and says so.
      expect(await (await call("llm/slots/" + slot, "DELETE")).json(), slot).toEqual({ cleared: false });
    }
    expect((await slots()).filter((item) => isGenerationSlot(item.slot))).toEqual([]);
  });

  test("a slot refuses a model of another kind, an unknown provider and settings outside their bounds", async () => {
    const { repos, call, login } = fixture();
    await login();
    const refused = async (slot: string, body: unknown, status: number, code?: string) => {
      const response = await call("llm/slots/" + slot, "PUT", body);
      expect(response.status, slot + " " + JSON.stringify(body)).toBe(status);
      if (code) expect(await response.json(), slot + " " + JSON.stringify(body)).toMatchObject({ code });
    };
    // The other generation model, a model stated to be a chat model, and a backup of another kind.
    await refused("music", drawerBody("music", VIDEO), 400, "MODEL_KIND");
    await refused("video", drawerBody("video", MUSIC), 400, "MODEL_KIND");
    await refused("music", drawerBody("music", "stated-chat"), 400, "MODEL_KIND");
    await refused("video", { ...drawerBody("video", VIDEO), fallbacks: [{ providerId: "g", modelId: MUSIC }] }, 400, "MODEL_KIND");
    await refused("music", { ...drawerBody("music", MUSIC), providerId: "nobody" }, 404);
    for (const timeoutMs of [99, 600_001, 1.5, "300000"]) await refused("music", { ...drawerBody("music", MUSIC), timeoutMs }, 400);
    await refused("music", { ...drawerBody("music", MUSIC), maxTokens: -1 }, 400);
    await refused("music", { providerId: "g" }, 400);
    // Only music and video go without a token budget: the image slot still refuses zero.
    await refused("image", { providerId: "o", modelId: "gpt-image-2", maxTokens: 0 }, 400);
    for (const slot of [...GENERATION_SLOTS, "image"] as const) expect(repos.providers.getSlot(slot), slot).toBeNull();
    // Neither is a slot the service knows under another name, and the chat slot is never cleared.
    await refused("audio", drawerBody("music", MUSIC), 400);
    expect((await call("llm/slots/chat", "DELETE")).status).toBe(400);

    // A backup of the slot's own kind is kept in its order; a model whose name says nothing is let through.
    repos.providers.upsertModel({ providerId: "g", modelId: "lyria-4-pro", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true });
    const backups = [{ providerId: "g", modelId: "lyria-4-pro" }, { providerId: "o", modelId: "studio-b" }];
    const kept = await call("llm/slots/music", "PUT", { ...drawerBody("music", MUSIC), fallbacks: backups });
    expect(kept.status).toBe(200);
    expect(await kept.json()).toMatchObject({ slot: "music", modelId: MUSIC, fallbacks: backups });
  });

  test("the service has no live test for a music or video slot, so the console offers none", async () => {
    const { repos, call, login } = fixture();
    await login();
    for (const [slot, modelId] of [["music", MUSIC], ["video", VIDEO]] as const) {
      expect((await call("llm/slots/" + slot, "PUT", drawerBody(slot, modelId))).status).toBe(200);
      const tested = await call("llm/slots/" + slot + "/test", "POST");
      expect(tested.status, slot).toBe(400);
      expect(await tested.text(), slot).not.toContain(KEY);
      // Nothing was asked of the provider, so nothing was counted either.
      expect(repos.db.query<{ n: number }, []>("SELECT count(*) AS n FROM usage_events").get()?.n, slot).toBe(0);
    }
  });
});

describe("console Phase 3: a group's switches for members' music and video", () => {
  const group = "chats/" + encodeURIComponent(GROUP_SCOPE) + "/conversation";
  const flags = (view: ConversationView) => [view.allowMemberMusic, view.allowMemberVideo, view.allowModRequests];

  test("both are off by default and change only with the session and the token", async () => {
    const { repos, call, login } = fixture();
    expect((await call(group)).status).toBe(401);
    expect((await call(group, "PUT", { allowMemberMusic: true })).status).toBe(401);
    await login();
    const before = await (await call(group)).json() as ConversationView;
    expect(before).toMatchObject({ scopeKey: GROUP_SCOPE, chatType: "group", allowMemberMusic: false, allowMemberVideo: false });
    for (const token of ["", "wrong"]) {
      for (const body of [{ allowMemberMusic: true }, { allowMemberVideo: true }]) {
        expect((await call(group, "PUT", body, { "x-csrf-token": token })).status).toBe(403);
      }
    }
    expect(repos.settings.getChat(GROUP_SCOPE)).toMatchObject({ allowMemberMusic: false, allowMemberVideo: false });
  });

  test("each is saved alone, read back, and leaves the other switches of the group as they were", async () => {
    const { repos, call, login } = fixture();
    await login();
    const put = async (body: Partial<ConversationView>) => {
      const response = await call(group, "PUT", body);
      expect(response.status, JSON.stringify(body)).toBe(200);
      return await response.json() as ConversationView;
    };
    const read = async () => await (await call(group)).json() as ConversationView;

    expect(flags(await put({ allowMemberMusic: true }))).toEqual([true, false, false]);
    expect(flags(await read())).toEqual([true, false, false]);
    expect(repos.settings.getChat(GROUP_SCOPE)).toMatchObject({ allowMemberMusic: true, allowMemberVideo: false });
    expect(flags(await put({ allowMemberVideo: true }))).toEqual([true, true, false]);
    // Another setting of the group, and the switch for members' requests, do not touch them; nor they those.
    expect(await put({ selfRemind: true, allowModRequests: true, streaming: "off" })).toMatchObject({ allowMemberMusic: true, allowMemberVideo: true, allowModRequests: true, selfRemind: true, streaming: "off" });
    expect(flags(await put({ allowMemberMusic: false }))).toEqual([false, true, true]);
    expect(await read()).toMatchObject({ allowMemberMusic: false, allowMemberVideo: true, selfRemind: true, streaming: "off" });
    expect(flags(await put({ allowMemberVideo: false }))).toEqual([false, false, true]);
    expect(repos.settings.getChat(GROUP_SCOPE)).toMatchObject({ allowMemberMusic: false, allowMemberVideo: false, allowModRequests: true, selfRemind: true });
    // Both in one save, as the conversation drawer sends them when both were flipped.
    expect(flags(await put({ allowMemberMusic: true, allowMemberVideo: true }))).toEqual([true, true, true]);
    expect(flags(await read())).toEqual([true, true, true]);
  });

  test("anything but true or false is refused, and only a group keeps a switch", async () => {
    const { repos, call, login } = fixture();
    await login();
    for (const key of ["allowMemberMusic", "allowMemberVideo"] as const) {
      for (const value of ["true", 1, null, {}]) {
        const refused = await call(group, "PUT", { [key]: value });
        expect(refused.status, key + " " + JSON.stringify(value)).toBe(400);
        expect(await refused.json(), key).toMatchObject({ code: "INVALID_INPUT", field: key });
      }
    }
    expect((await call(group, "PUT", { allowMemberAudio: true })).status).toBe(400);
    expect(repos.settings.getChat(GROUP_SCOPE)).toMatchObject({ allowMemberMusic: false, allowMemberVideo: false });

    // A direct chat has no members to let in: the switches are accepted and stay off.
    const dm = "chats/" + encodeURIComponent(DM_SCOPE) + "/conversation";
    expect(await (await call(dm)).json()).toMatchObject({ chatType: "private", allowMemberMusic: false, allowMemberVideo: false });
    const sent = await call(dm, "PUT", { allowMemberMusic: true, allowMemberVideo: true });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ allowMemberMusic: false, allowMemberVideo: false });
    expect(repos.settings.getChat(DM_SCOPE)).toMatchObject({ allowMemberMusic: false, allowMemberVideo: false });
    expect((await call("chats/" + encodeURIComponent(scopeKeyOf(INSTANCE, "chat", "-100404")) + "/conversation", "PUT", { allowMemberMusic: true })).status).toBe(404);
  });
});
