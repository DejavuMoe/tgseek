/**
 * v0.6.21 W2-1: `context_inspect`, JSON pages in `web_fetch_clean`, the live channel state in the overview,
 * the shared `effectiveProvider`, structured media reasons, the reconnecting health guard and the test-id fix.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { ChannelDriverRegistry, type DriverRegistration } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import type { ChannelInstanceContext } from "../src/sdk/types";
import { z } from "zod";
import { SLOT_DEFAULTS } from "../src/config";
import { healthHints, RECONNECT_GRACE_MS } from "../src/features/health";
import { mediaSlotState } from "../src/llm/media";
import { effectiveProvider } from "../src/llm/presets";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import { createContextInspectTool } from "../src/tools/inspect";
import { webFetchClean } from "../src/tools/tasks";
import { ToolError } from "../src/tools/types";
import { prettyJson, WebFetcher } from "../src/web/fetch";
import { handleAdminApi, type WebAdminDeps } from "../src/web-admin/routes";
import {
  FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, TEST_KEY, toolCtx,
} from "./helpers";

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

function repos(owner = true) {
  const r = freshRepos({ owner });
  disposers.push(() => r.db.close());
  return r;
}

// ---------------------------------------------------------------------------
// context_inspect
// ---------------------------------------------------------------------------

const SECRET_KEY = "sk-W21-SECRET-KEY-0123456789";
const SECRET_HOST = "llm.internal-host.example";
const MEMBER = "2000";

function inspectSetup() {
  const r = repos();
  registerSecret(SECRET_KEY);
  r.providers.upsert({ id: "main-p", protocol: "openai", baseUrl: `https://${SECRET_HOST}/v1`, apiKey: SECRET_KEY, extraHeaders: {}, enabled: true });
  r.providers.assignSlot({ slot: "chat", providerId: "main-p", modelId: "chat-1", ...SLOT_DEFAULTS.chat });
  r.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Secret Group Title" });
  r.channels.create({ id: "wx", pluginId: "channel-wx", platform: "wx", name: "WX", enabled: true, config: {} });
  r.channels.update("wx", { status: { state: "reconnecting", error: `login failed with ${SECRET_KEY}`, at: Date.now() - 60_000 } });
  r.channels.create({ id: "ok-chan", pluginId: "channel-ok", platform: "ok", name: "OK", enabled: true, config: {} });
  r.channels.update("ok-chan", { status: { state: "running" } });
  const { port } = makePort(r);
  const executor = createToolExecutor(silentLog);
  executor.register(createContextInspectTool({
    executor,
    skills: { activeFor: () => [{ id: "weekly-report" }, { id: "alpha" }] },
    sandbox: (ctx) => ({ available: ctx.caller.isOwner, isOwner: ctx.caller.isOwner, networkAllowed: true, timeoutMaxSec: 600, mountEnabled: false, limits: { maxProcs: 64, maxCpuSec: 30, maxMemMiB: 512 } }),
  }));
  const services = makeServices(r, port, {
    tools: executor,
    llm: { cooldowns: () => [{ target: "main-p/chat-1", until: Date.now() + 3_600_000 }] } as never,
    runtimeInfo: {
      startedAt: Date.now() - 125_000,
      channels: () => ({
        ok: false, running: 2, total: 2,
        channels: [
          { instanceId: "wx", platform: "wx", running: true },
          { instanceId: "ok-chan", platform: "ok", running: true },
        ],
      }),
    },
  });
  const run = async (ctx: ReturnType<typeof toolCtx>, args: Record<string, unknown> = {}) => {
    const spec = executor.specs().find((s) => s.name === "context_inspect")!;
    return (await spec.execute(spec.schema.parse(args), ctx)) as Record<string, any>;
  };
  return { repos: r, services, run, executor };
}

describe("context_inspect", () => {
  test("a member in a group sees only this conversation: no system block, no owner-only tools, no secrets", async () => {
    const { services, run } = inspectSetup();
    const member = toolCtx(services, { callerId: MEMBER, scopeKey: GROUP_SCOPE, isOwner: false });
    const out = await run(member);
    expect(out.conversation).toMatchObject({ scopeKey: GROUP_SCOPE, chatType: "chat", platform: PLATFORM, groupRulesActive: false, selfServiceEnabled: false });
    expect(out.conversation.accessLevel).toBe("owner");
    expect(out.caller).toEqual({ id: MEMBER, isOwner: false, capabilities: ["chat"] });
    expect(out.tools.groups.core).toContain("context_inspect");
    expect(out.tools.ownerDmOnlyTools).toBeUndefined();
    expect(out.tools.withheld.map((w: { kind: string }) => w.kind)).toContain("admin");
    expect(out.runtime).toMatchObject({ model: "main-p/chat-1", modelSource: "chat slot", enabledSkills: ["alpha", "weekly-report"] });
    expect(out.runtime.sandbox).toEqual({ available: false, tier: "off" });
    expect(out.runtime.mediaSlots.embedding).toEqual({ available: false });
    expect(out.system).toBeUndefined();
    const text = JSON.stringify(out);
    for (const leak of [SECRET_KEY, SECRET_HOST, "Secret Group Title", "sys_status", "ok-chan", "channel-wx"]) expect(text).not.toContain(leak);
    // The same call asking for the system section only says where it is available.
    const system = await run(member, { section: "system" });
    expect(system.system).toBeUndefined();
    expect(system.note).toContain("owner in their own direct chat");
  });

  test("a group's own settings show as booleans and levels", async () => {
    const { repos: r, services, run } = inspectSetup();
    r.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true, engagement: "strict" });
    const out = await run(toolCtx(services, { callerId: MEMBER, scopeKey: GROUP_SCOPE, isOwner: false }), { section: "conversation" });
    expect(out.conversation).toMatchObject({ wakeMode: "strict", selfServiceEnabled: true, selfService: { remind: true, mute: false } });
    expect(out.caller).toBeUndefined();
    expect(out.tools).toBeUndefined();
  });

  test("an owner in a group is told which tools work only in their direct chat, and gets no system block", async () => {
    const { services, run } = inspectSetup();
    const owner = toolCtx(services, { callerId: OWNER_ID, scopeKey: GROUP_SCOPE });
    expect(owner.isOwnerDm).toBe(false);
    const out = await run(owner);
    expect(out.caller.isOwner).toBe(true);
    expect(out.tools.ownerDmOnlyTools).toContain("sys_status");
    expect(out.tools.ownerDmOnlyTools).toContain("sys_provider_list");
    expect(out.tools.ownerDmOnlyNote).toContain("direct chat");
    expect(out.runtime.sandbox.tier).toBe("owner");
    expect(out.system).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain(SECRET_KEY);
  });

  test("an owner in their own direct chat gets the system block, with channel states and no secrets", async () => {
    const { services, run } = inspectSetup();
    const owner = toolCtx(services, { callerId: OWNER_ID, scopeKey: OWNER_DM });
    expect(owner.isOwnerDm).toBe(true);
    const out = await run(owner);
    expect(out.conversation.chatType).toBe("dm");
    expect(out.conversation.wakeMode).toBeUndefined();
    expect(out.tools.ownerDmOnlyTools).toBeUndefined();
    const system = out.system;
    expect(system.version).toMatch(/^v\d/);
    expect(system.uptimeSec).toBeGreaterThanOrEqual(120);
    const byId = Object.fromEntries(system.channels.map((c: { instanceId: string }) => [c.instanceId, c]));
    expect(byId.wx.state).toBe("reconnecting");
    expect(byId.wx.error).toBeString();
    expect(byId["ok-chan"].state).toBe("running");
    expect(system.slots).toEqual([{ slot: "chat", model: "main-p/chat-1", cooling: true }]);
    expect(system.activeCooldowns).toBe(1);
    expect(system.healthHintCount).toBeGreaterThanOrEqual(1);
    const text = JSON.stringify(out);
    expect(text).not.toContain(SECRET_KEY);
    expect(text).not.toContain(SECRET_HOST);
    // section=system alone returns only that block.
    const only = await run(owner, { section: "system" });
    expect(Object.keys(only).sort()).toEqual(["section", "system"]);
  });

  test("which model serves an optional slot, and that it rests, is for the owner only", async () => {
    const { repos: r, services, run } = inspectSetup();
    r.providers.upsert({ id: "gw", protocol: "openai", baseUrl: "https://gw.internal.example/v1", apiKey: "sk-gw-12345678", extraHeaders: {}, enabled: true });
    r.providers.assignSlot({ slot: "embedding", providerId: "gw", modelId: "embed-1", ...SLOT_DEFAULTS.embedding });
    (services.llm as { cooldowns: () => unknown }).cooldowns = () => [{ target: "gw/embed-1", until: Date.now() + 60_000 }];
    const member = await run(toolCtx(services, { callerId: MEMBER, scopeKey: GROUP_SCOPE, isOwner: false }), { section: "runtime" });
    expect(member.runtime.mediaSlots.embedding).toEqual({ available: false });
    expect(JSON.stringify(member)).not.toMatch(/gw\/embed-1|cooling/);
    const owner = await run(toolCtx(services, { callerId: OWNER_ID, scopeKey: GROUP_SCOPE }), { section: "runtime" });
    expect(owner.runtime.mediaSlots.embedding).toEqual({ available: false, unavailableReason: "cooling", model: "gw/embed-1" });
  });

  test("plugins switched on for this conversation are listed even without a tool", async () => {
    const { repos: r, services, run } = inspectSetup();
    r.pluginScopes.set("observer-plugin", GROUP_SCOPE, true, OWNER_ID);
    r.pluginScopes.set("off-plugin", GROUP_SCOPE, false, OWNER_ID);
    r.pluginScopes.set("elsewhere", OWNER_DM, true, OWNER_ID);
    const out = await run(toolCtx(services, { callerId: MEMBER, scopeKey: GROUP_SCOPE, isOwner: false }), { section: "runtime" });
    expect(out.runtime.enabledPlugins).toEqual(["observer-plugin"]);
  });

  test("the tool is a read-only core tool of the chat capability", () => {
    const { executor, services } = inspectSetup();
    const spec = executor.specs().find((s) => s.name === "context_inspect")!;
    expect(spec.readOnly).toBe(true);
    expect(spec.anyOf).toEqual(["chat"]);
    expect(spec.scopes).toEqual(["chat", "dm"]);
    expect(executor.isVisible(spec, toolCtx(services, { callerId: MEMBER, scopeKey: GROUP_SCOPE, isOwner: false }))).toBe(true);
    expect(executor.isVisible(spec, toolCtx(services, { callerId: MEMBER, scopeKey: GROUP_SCOPE, isOwner: false, caps: [] }))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// web_fetch_clean: JSON
// ---------------------------------------------------------------------------

function webOf(contentType: string, body: BodyInit) {
  return new WebFetcher({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async () => new Response(body, { headers: { "content-type": contentType } }),
  });
}

async function fetchTool(web: WebFetcher, args: { url: string; offset?: number; maxChars?: number }) {
  const r = repos();
  const { port } = makePort(r);
  const services = makeServices(r, port, { web });
  const parsed = webFetchClean.schema.parse({ mode: "auto", ...args });
  return (await webFetchClean.execute(parsed, toolCtx(services, { callerId: "2000", scopeKey: GROUP_SCOPE, isOwner: false }))) as Record<string, any>;
}

describe("web_fetch_clean JSON", () => {
  const url = "https://api.example.com/data";
  const doc = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, name: `item-${i}`, tags: ["a", "b"] })), total: 120 };
  const pretty = JSON.stringify(doc, null, 2);

  for (const mime of ["application/json", "application/vnd.github+json", "application/problem+json; charset=utf-8"]) {
    test(`${mime} comes back indented, framed as untrusted and pageable`, async () => {
      const web = webOf(mime, JSON.stringify(doc));
      const first = await fetchTool(web, { url, maxChars: 500 });
      expect(first.warning).toContain("external web content");
      expect(first.kind).toBe("article");
      expect(first.totalChars).toBe(pretty.length);
      expect(first.text).toBe(pretty.slice(0, 500));
      expect(first.text).toContain('\n  "items": [');
      expect(first.nextOffset).toBe(500);
      let text = first.text as string;
      let next = first.nextOffset as number | undefined;
      while (next !== undefined) {
        const page = await fetchTool(web, { url, offset: next, maxChars: 5_000 });
        text += page.text;
        next = page.nextOffset;
      }
      expect(text).toBe(pretty);
      expect(JSON.parse(text)).toEqual(doc);
    });
  }

  test("JSON that does not parse is returned as it came", async () => {
    const broken = '{"a": 1, "b": [1, 2,';
    const out = await fetchTool(webOf("application/json", broken), { url });
    expect(out.text).toBe(broken);
    expect(out.nextOffset).toBeUndefined();
  });

  test("binary types are still refused", async () => {
    for (const mime of ["application/pdf", "image/png", "application/octet-stream"]) {
      await expect(fetchTool(webOf(mime, new Uint8Array([1, 2, 3])), { url })).rejects.toBeInstanceOf(ToolError);
      await expect(fetchTool(webOf(mime, new Uint8Array([1, 2, 3])), { url })).rejects.toThrow("Unsupported content type");
    }
  });

  test("a plain HTML page is unchanged", async () => {
    const out = await fetchTool(webOf("text/html", "<html><title>T</title><body><article><p>Hello page</p></article></body></html>"), { url });
    expect(out.title).toBe("T");
    expect(out.text).toContain("Hello page");
  });
});

describe("lossless JSON formatting", () => {
  test("numbers, -0, long ids, literals and repeated keys come out as they went in", async () => {
    const raw = '{"id":1234567890123456789,"neg":-0,"big":1e400,"dup":1,"dup":2,"f":1.50,"s":"a\\"b,{c}:\\u00e9","e":{},"l":[],"n":null,"t":true}';
    const out = prettyJson(raw, false);
    for (const kept of ["1234567890123456789", '"neg": -0', "1e400", '"dup": 1', '"dup": 2', "1.50", '"a\\"b,{c}:\\u00e9"', '"e": {}', '"l": []']) expect(out).toContain(kept);
    // Dropping the whitespace gives the original back byte for byte.
    expect(out.replace(/\n\s*|: /g, (m) => (m === ": " ? ":" : ""))).toBe(raw);
    expect(out.split("\n")).toHaveLength(13);
    const page = await fetchTool(webOf("application/json", raw), { url: "https://api.example.com/x", maxChars: 5_000 });
    expect(page.text).toBe(out);
  });

  test("nested values are indented two spaces a level, and invalid or cut-off text is left alone", () => {
    expect(prettyJson('[1,{"a":[2,3]}]', false)).toBe('[\n  1,\n  {\n    "a": [\n      2,\n      3\n    ]\n  }\n]');
    expect(prettyJson('{"a": 1,}', false)).toBe('{"a": 1,}');
    expect(prettyJson('{"a":1', true)).toBe('{"a":1');
    expect(prettyJson("12345678901234567890", false)).toBe("12345678901234567890");
  });
});

// ---------------------------------------------------------------------------
// overview.channels
// ---------------------------------------------------------------------------

describe("overview channels", () => {
  test("a channel that is reconnecting is not counted as running", async () => {
    const r = repos();
    r.channels.create({ id: "wx", pluginId: "channel-wx", platform: "wx", name: "WX", enabled: true, config: {} });
    r.channels.update("wx", { status: { state: "reconnecting", error: "timeout" } });
    r.channels.create({ id: "tg", pluginId: "channel-tg", platform: "tg", name: "TG", enabled: true, config: {} });
    r.channels.update("tg", { status: { state: "running" } });
    const deps: WebAdminDeps = {
      repos: r,
      owners: new OwnerDirectory(r.owners),
      secrets: new SecretsVault(r.secrets, { key: TEST_KEY }),
      playbooks: new PlaybookRegistry(),
      llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
      jobs: { nextRun: () => null, setEnabled: async (id) => r.jobs.get(id), runNow: () => true },
      runtimeInfo: {
        startedAt: Date.now() - 1000,
        channels: () => ({
          ok: true, running: 2, total: 2,
          channels: [
            { instanceId: "wx", platform: "wx", running: true },
            { instanceId: "tg", platform: "tg", running: true },
          ],
        }),
      },
    };
    const url = new URL("/api/overview", "http://localhost");
    const res = await handleAdminApi(new Request(url, { headers: { "x-tgseek-locale": "en" } }), url, deps);
    const body = (await res.json()) as { channels: { ok: boolean; running: number; total: number; channels: Array<{ instanceId: string; running: boolean; state?: string }> } };
    expect(body.channels.running).toBe(1);
    expect(body.channels.total).toBe(2);
    expect(body.channels.ok).toBe(false);
    const wx = body.channels.channels.find((c) => c.instanceId === "wx")!;
    expect(wx).toMatchObject({ running: false, state: "reconnecting" });
    expect(body.channels.channels.find((c) => c.instanceId === "tg")).toMatchObject({ running: true, state: "running" });
  });
});

// ---------------------------------------------------------------------------
// test ids
// ---------------------------------------------------------------------------

test("inbound() message ids start above the fake channel's own ids", () => {
  const first = Number(inbound({ text: "a" }).messageId);
  const second = Number(inbound({ text: "b" }).messageId);
  expect(first).toBeGreaterThanOrEqual(100_000);
  expect(second).toBe(first + 1);
  const fake = new FakeChannel();
  expect(fake.nextMessageId).toBe(500);
  expect(String(fake.nextMessageId)).not.toBe(String(first));
});

// ---------------------------------------------------------------------------
// R3 polish
// ---------------------------------------------------------------------------

describe("R3 polish", () => {
  test("effectiveProvider: the model's own protocol and address win, OpenCode Go picks the official one", () => {
    const plain = { id: "p", protocol: "openai" as const, baseUrl: "https://p.example/v1" };
    expect(effectiveProvider(plain)).toEqual({ protocol: "openai", baseUrl: "https://p.example/v1" });
    expect(effectiveProvider(plain, { protocol: null, baseUrl: null })).toEqual({ protocol: "openai", baseUrl: "https://p.example/v1" });
    expect(effectiveProvider(plain, { protocol: "anthropic", baseUrl: "https://own.example" })).toEqual({ protocol: "anthropic", baseUrl: "https://own.example" });
    const go = { id: "opencode-go", protocol: "openai" as const, baseUrl: "https://opencode.ai/inference/go/openai/v1" };
    expect(effectiveProvider(go, { protocol: "anthropic", baseUrl: null })).toEqual({ protocol: "anthropic", baseUrl: "https://opencode.ai/inference/go/anthropic" });
    expect(effectiveProvider(plain, { protocol: "anthropic", baseUrl: null }).baseUrl).toBe("https://p.example/v1");
  });

  test("mediaSlotState gives a code for every way a slot can be unusable", () => {
    const r = repos();
    const state = (cooldowns?: () => Array<{ target: string; until: number }>) => mediaSlotState("embedding", { providers: r.providers, ...(cooldowns ? { cooldowns } : {}) });
    expect(state()).toEqual({ available: false, unavailableReason: "unconfigured" });
    r.providers.upsert({ id: "gw", protocol: "openai", baseUrl: "https://gw.example/v1", apiKey: "sk-gw-12345678", extraHeaders: {}, enabled: true });
    r.providers.assignSlot({ slot: "embedding", providerId: "gw", modelId: "embed-1", ...SLOT_DEFAULTS.embedding });
    expect(state()).toEqual({ available: true, model: "gw/embed-1" });
    expect(state(() => [{ target: "gw/embed-1", until: Date.now() + 60_000 }])).toEqual({ available: false, unavailableReason: "cooling", model: "gw/embed-1" });
    expect(state(() => [{ target: "gw/embed-1", until: Date.now() - 1 }]).available).toBe(true);
    r.providers.upsertModel({ providerId: "gw", modelId: "embed-1", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, kind: "chat" });
    expect(state()).toEqual({ available: false, unavailableReason: "unsupported_kind", model: "gw/embed-1" });
    r.providers.upsertModel({ providerId: "gw", modelId: "embed-1", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, kind: "embedding" });
    r.providers.upsert({ id: "gw", protocol: "openai", baseUrl: "https://gw.example/v1", apiKey: "sk-gw-12345678", extraHeaders: {}, enabled: false });
    expect(state()).toEqual({ available: false, unavailableReason: "provider_disabled", model: "gw/embed-1" });
  });

  describe("reconnecting health hint", () => {
    function hints(status: Record<string, unknown>, over: { now?: number; running?: boolean } = {}) {
      const r = repos();
      r.channels.create({ id: "wx", pluginId: "channel-wx", platform: "wx", name: "WX", enabled: true, config: {} });
      r.channels.update("wx", { status });
      return healthHints({
        repos: r,
        ...(over.now !== undefined ? { now: () => over.now! } : {}),
        ...(over.running !== undefined ? { channelRunning: () => over.running! } : {}),
      }).filter((h) => h.code === "channel_problem");
    }
    const now = 1_000_000;

    test("one reported a moment ago is not a problem yet; one that lasts is", () => {
      expect(hints({ state: "reconnecting", at: now - 2_000 }, { now })).toEqual([]);
      expect(hints({ state: "reconnecting", at: now - RECONNECT_GRACE_MS }, { now })).toHaveLength(1);
      expect(hints({ state: "reconnecting", at: now - 60_000 }, { now })).toHaveLength(1);
    });

    test("a driver repeating reconnecting every 5 s keeps the start of the streak and is reported once grace passes", async () => {
      const r = repos();
      const channels = new ChannelRegistry(silentLog);
      const drivers = new ChannelDriverRegistry(channels, r.channels, {}, silentLog);
      disposers.push(() => drivers.stopAll());
      let report: (status: Record<string, unknown>) => void = () => {};
      const caps = { richFormat: "plain", maxMessageLength: 1000, supportsThreads: false, supportsEdit: false, supportsDelete: false, supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false } as const;
      const registration: DriverRegistration = {
        pluginId: "wx-plugin",
        hosts: [],
        driver: {
          platform: "wx", name: "WX", description: "test", capabilities: caps, instanceConfigSchema: z.object({}),
          createInstance(ctx: ChannelInstanceContext) {
            return { async start() {}, async stop() {}, port: { identity: { platform: "wx", id: `bot-${ctx.instanceId}`, name: ctx.instanceId }, async send() { return "1"; } } };
          },
        },
        context(base) {
          report = base.reportStatus;
          return { instanceId: base.instance.id, platform: base.instance.platform, name: base.instance.name, config: base.config, proxyMode: base.instance.proxyMode, signal: base.signal, http: base.http, webhookPath: base.webhookPath, wsPath: base.wsPath, inbound: base.inbound, actions: base.actions, verification: base.verification, reportStatus: base.reportStatus } as unknown as ChannelInstanceContext;
        },
      };
      const start = 5_000_000;
      const hint = (at: number) => healthHints({ repos: r, now: () => at, channelRunning: (id) => drivers.isRunning(id) }).filter((h) => h.code === "channel_problem");
      try {
        setSystemTime(new Date(start));
        await channels.startAll(() => undefined);
        drivers.register(registration);
        r.channels.create({ id: "wx1", pluginId: "wx-plugin", platform: "wx", name: "WX", enabled: true, config: {} });
        await drivers.apply("wx1");
        const seen: boolean[] = [];
        for (let t = 0; t <= 30_000; t += 5_000) {
          setSystemTime(new Date(start + t));
          report({ state: "reconnecting", error: "poll failed" });
          seen.push(hint(start + t).length > 0);
        }
        // Every report moved `at`; the streak began at the first one, so the hint appears once 10 s have passed.
        expect(seen).toEqual([false, false, true, true, true, true, true]);
        const status = r.channels.get("wx1")!.status;
        expect(status.since).toBe(start);
        expect(status.at).toBe(start + 30_000);
        // A different state starts a new streak.
        setSystemTime(new Date(start + 35_000));
        report({ state: "running" });
        expect(r.channels.get("wx1")!.status.since).toBe(start + 35_000);
        setSystemTime(new Date(start + 40_000));
        report({ state: "reconnecting" });
        expect(r.channels.get("wx1")!.status.since).toBe(start + 40_000);
        expect(hint(start + 41_000)).toEqual([]);
      } finally {
        setSystemTime();
      }
    });

    test("a status without a time, and an error state, are reported as before", () => {
      expect(hints({ state: "reconnecting" }, { now })).toHaveLength(1);
      expect(hints({ state: "error", at: now - 1_000 }, { now })).toHaveLength(1);
    });

    test("a reconnecting status left by an earlier run, with no driver running now, is not a problem", () => {
      expect(hints({ state: "reconnecting", at: now - 60_000 }, { now, running: false })).toEqual([]);
      expect(hints({ state: "reconnecting", at: now - 60_000 }, { now, running: true })).toHaveLength(1);
      // An error stays visible even without a driver: it needs the operator.
      expect(hints({ state: "error", at: now - 60_000 }, { now, running: false })).toHaveLength(1);
    });
  });
});
