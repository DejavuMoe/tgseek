import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApprovalService } from "../src/agent/approvals";
import { OwnerDirectory } from "../src/auth";
import type { ButtonRows } from "../src/channels/types";
import { ActionTokenStore } from "../src/format/action-tokens";
import type { Repos } from "../src/db/repo";
import { redact, registerSecret } from "../src/logger";
import { McpManager } from "../src/mcp/manager";
import { PlaybookRegistry } from "../src/playbooks";
import { scopeKeyOf } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import { confinementRoute } from "../web-admin/src/lib/mcp-network";
import { HashGuard, HISTORY_INDEX, type HistoryLike } from "../web-admin/src/lib/unsaved";
import { freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";

// v0.6.23 V23-4: what the console's new controls talk to. The list of tools that ask before running on an MCP
// server, a group's switch for members' requests to its moderators, and the approval gate's open requests. Every
// route is behind the admin session; a change also needs the CSRF token. Nothing here runs or approves a request.

const ADMIN = { username: "admin", password: "correct horse battery" };
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const MEMBER_ID = "2001";
const DM_SCOPE = scopeKeyOf(INSTANCE, "dm", MEMBER_ID);
const group = encodeURIComponent(GROUP_SCOPE);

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
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER_ID, chatType: "private", title: "Member" });
  const deps: WebAdminDeps = {
    repos, owners: new OwnerDirectory(repos.owners), playbooks: new PlaybookRegistry(),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
    ...overrides,
  };
  const { adminAuth, adminSessions, settings } = repos as Repos;
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, { adminAuth, adminSessions, settings, keys: TEST_KEYS });
  server.start();
  disposers.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port;
  let cookie = "";
  let csrf = "";
  /** `signedIn: false` sends neither the session nor the token; `extra` may replace the token. */
  async function call(path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}, signedIn = true) {
    return fetch(base + "/api/" + path, {
      method,
      headers: {
        ...(signedIn && cookie ? { cookie } : {}),
        ...(signedIn && csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }
  async function login() {
    const response = await call("auth/login", "POST", ADMIN);
    expect(response.status).toBe(200);
    cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    csrf = (await response.json() as { csrfToken: string }).csrfToken;
  }
  return { repos, deps, call, login };
}

/** The fixture with an MCP manager, as the service wires it. */
function withMcp() {
  const made = fixture();
  const vault = new SecretsVault(made.repos.secrets, { key: TEST_KEY });
  const executor = new ToolExecutor([], silentLog);
  const options = { vault, allowDangerousPlugins: false, log: silentLog };
  made.deps.mcp = new McpManager(made.repos.mcpServers, executor, options);
  disposers.push(() => made.deps.mcp!.close());
  /** What a restart reads back from the database. */
  const reread = () => {
    const again = new McpManager(made.repos.mcpServers, new ToolExecutor([], silentLog), options);
    disposers.push(() => again.close());
    return again;
  };
  return { ...made, executor, reread };
}

/** A Streamable HTTP MCP server with one read-only and one writing tool. */
function remoteMcp() {
  const remote = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { id, method } = await req.json() as { id?: number; method: string };
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } });
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [
          { name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          { name: "post", inputSchema: { type: "object" } },
        ] } });
      }
      return new Response(null, { status: 202 });
    },
  });
  disposers.push(() => remote.stop(true));
  return remote;
}

type ServerBody = { server: { askTools: string[]; allowedWriteTools: string[]; tools: Array<{ remoteName: string; askRequired: boolean; writeAllowed: boolean; registered: boolean }> } };

describe("V23-4 MCP tools that ask before running", () => {
  test("POST and PATCH keep the askTools list, and a restart reads it back", async () => {
    const { call, login, reread } = withMcp();
    await login();
    const created = await call("mcp/servers", "POST", { id: "sample", name: "Sample", url: "http://127.0.0.1:8788/mcp", askTools: ["post", "delete_item"] });
    expect(created.status).toBe(201);
    expect((await created.json() as ServerBody).server.askTools).toEqual(["post", "delete_item"]);
    expect(reread().get("sample").askTools).toEqual(["post", "delete_item"]);

    // A patch replaces the list and leaves every other list alone.
    const patched = await call("mcp/servers/sample", "PATCH", { askTools: ["post"] });
    expect(patched.status).toBe(200);
    expect((await patched.json() as ServerBody).server).toMatchObject({ askTools: ["post"], allowedWriteTools: [] });
    // A patch of something else keeps it.
    expect((await (await call("mcp/servers/sample", "PATCH", { name: "Renamed" })).json() as ServerBody).server.askTools).toEqual(["post"]);
    expect((await (await call("mcp/servers/sample")).json() as ServerBody).server.askTools).toEqual(["post"]);
    expect(reread().get("sample").askTools).toEqual(["post"]);
    // Emptied again.
    expect((await (await call("mcp/servers/sample", "PATCH", { askTools: [] })).json() as ServerBody).server.askTools).toEqual([]);
    expect(reread().get("sample").askTools).toEqual([]);
  });

  test("an invalid askTools list is refused and nothing is stored", async () => {
    const { call, login, reread } = withMcp();
    await login();
    const base = { name: "Sample", url: "http://127.0.0.1:8788/mcp" };
    const invalid: unknown[] = [[""], ["x".repeat(257)], [7], "post", { post: true }, Array.from({ length: 501 }, (_, i) => "tool" + i)];
    for (const askTools of invalid) {
      expect((await call("mcp/servers", "POST", { id: "sample", ...base, askTools })).status).toBe(400);
    }
    expect(await (await call("mcp/servers")).json()).toEqual({ servers: [] });

    expect((await call("mcp/servers", "POST", { id: "sample", ...base, askTools: ["post"] })).status).toBe(201);
    for (const askTools of invalid) {
      const refused = await call("mcp/servers/sample", "PATCH", { askTools });
      expect(refused.status).toBe(400);
    }
    expect(reread().get("sample").askTools).toEqual(["post"]);
    // The routes are behind the session and the token like every other change.
    expect((await call("mcp/servers/sample", "PATCH", { askTools: [] }, {}, false)).status).toBe(401);
    expect((await call("mcp/servers/sample", "PATCH", { askTools: [] }, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect(reread().get("sample").askTools).toEqual(["post"]);
  });

  test("a listed tool is offered and marked as asking; taking it off the list withdraws it again", async () => {
    const { call, login, executor } = withMcp();
    const remote = remoteMcp();
    await login();
    const created = await call("mcp/servers", "POST", { id: "remote", name: "Remote", url: remote.url.href, allowPrivateNetwork: true, enabled: true });
    expect(await created.json()).toMatchObject({ server: { status: "connected", askTools: [], tools: [
      { remoteName: "search", askRequired: false, registered: false }, { remoteName: "post", askRequired: false, registered: false },
    ] } });
    expect(executor.has("mcp_remote_post")).toBe(false);

    const asking = await (await call("mcp/servers/remote", "PATCH", { askTools: ["post"] })).json() as ServerBody;
    expect(asking.server).toMatchObject({ askTools: ["post"], allowedWriteTools: [], tools: [
      { remoteName: "search", askRequired: false, registered: false }, { remoteName: "post", askRequired: true, writeAllowed: true, registered: true },
    ] });
    // Offered to the model, though never allowed to write on its own: each call goes through the approval gate.
    expect(executor.has("mcp_remote_post")).toBe(true);

    const plain = await (await call("mcp/servers/remote", "PATCH", { askTools: [] })).json() as ServerBody;
    expect(plain.server.tools[1]).toMatchObject({ remoteName: "post", askRequired: false, writeAllowed: false, registered: false });
    expect(executor.has("mcp_remote_post")).toBe(false);
  });
});

type Conversation = { scopeKey: string; chatType: string; allowModRequests: boolean; selfRemind: boolean; selfKick: boolean; streaming: string };

describe("V23-4 members' requests to the moderators (AD-6)", () => {
  test("the switch is read and saved for a group, and only together with what was sent", async () => {
    const { repos, call, login } = fixture();
    const path = "chats/" + group + "/conversation";
    expect((await call(path)).status).toBe(401);
    expect((await call(path, "PUT", { allowModRequests: true })).status).toBe(401);
    await login();
    expect(await (await call(path)).json()).toMatchObject({ scopeKey: GROUP_SCOPE, chatType: "group", allowModRequests: false });
    expect((await call(path, "PUT", { allowModRequests: true }, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect(repos.settings.getChat(GROUP_SCOPE)?.allowModRequests).toBe(false);

    const on = await call(path, "PUT", { allowModRequests: true });
    expect(on.status).toBe(200);
    expect(await on.json() as Conversation).toMatchObject({ allowModRequests: true, selfRemind: false, selfKick: false });
    expect(repos.settings.getChat(GROUP_SCOPE)?.allowModRequests).toBe(true);
    expect(await (await call(path)).json()).toMatchObject({ allowModRequests: true });

    // Another setting saved alone leaves it on; it grants nobody a capability or a rule.
    expect(await (await call(path, "PUT", { selfRemind: true, streaming: "off" })).json()).toMatchObject({ allowModRequests: true, selfRemind: true, streaming: "off" });
    expect(repos.acl.list(GROUP_SCOPE)).toEqual([]);

    expect(await (await call(path, "PUT", { allowModRequests: false })).json()).toMatchObject({ allowModRequests: false, selfRemind: true });
    expect(repos.settings.getChat(GROUP_SCOPE)?.allowModRequests).toBe(false);
  });

  test("only a boolean is accepted, and a direct chat never holds the switch", async () => {
    const { repos, call, login } = fixture();
    await login();
    const path = "chats/" + group + "/conversation";
    for (const value of ["yes", 1, null, {}]) {
      const refused = await call(path, "PUT", { allowModRequests: value });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: "INVALID_INPUT", field: "allowModRequests" });
    }
    expect(repos.settings.getChat(GROUP_SCOPE)?.allowModRequests).toBe(false);

    // Groups only, like the self-service switches: a direct chat answers false whatever is sent.
    const dm = "chats/" + encodeURIComponent(DM_SCOPE) + "/conversation";
    expect(await (await call(dm)).json()).toMatchObject({ chatType: "private", allowModRequests: false });
    const sent = await call(dm, "PUT", { allowModRequests: true });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ allowModRequests: false });
    expect(repos.settings.getChat(DM_SCOPE)?.allowModRequests).toBe(false);
    expect((await call("chats/" + encodeURIComponent(scopeKeyOf(INSTANCE, "chat", "-100404")) + "/conversation", "PUT", { allowModRequests: true })).status).toBe(404);
  });
});

const APPROVAL_A = "AAAAaaaa1111bbbb";
const APPROVAL_B = "BBBBbbbb2222cccc_-xy";
const SECRET = "sk-approval-secret-0123456789";

/** An approval gate as the console sees it; `cancel` answers what `outcome` says for that request. */
function fakeGate(outcome: Record<string, boolean> = {}) {
  const now = Date.now();
  const cancelled: Array<[string, string | undefined]> = [];
  const open = [
    {
      approvalId: APPROVAL_A, kind: "mcp_tool" as const, scopeKey: GROUP_SCOPE, requesterId: MEMBER_ID, requesterName: "Member",
      summary: "Run mcp_remote_post\nArguments: token=" + SECRET, createdAt: now - 60_000, expiresAt: now + 840_000,
      // What a careless gate might carry along: none of it may reach the console.
      approveToken: "act:AAAAAAAAAAAAAAAAAAAAAA", peer: "act:BBBBBBBBBBBBBBBBBBBBBB", payload: { args: { token: SECRET } }, card: "<b>card</b>",
    },
    {
      approvalId: APPROVAL_B, kind: "mod_action" as const, scopeKey: GROUP_SCOPE, requesterId: MEMBER_ID, requesterName: "x".repeat(400),
      summary: "y".repeat(2_000), createdAt: now - 1_000, expiresAt: now + 899_000,
    },
  ];
  const gate: NonNullable<WebAdminDeps["approvals"]> = {
    listPending: () => open,
    cancel: async (approvalId, by) => {
      cancelled.push([approvalId, by]);
      const ok = outcome[approvalId] ?? true;
      if (ok) open.splice(open.findIndex((item) => item.approvalId === approvalId), 1);
      return ok;
    },
  };
  return { gate, open, cancelled };
}

type Listed = { items: Array<Record<string, unknown>> };

describe("V23-4 pending approvals", () => {
  test("the list needs the admin session and is empty without an approval gate", async () => {
    const { call, login } = fixture();
    expect((await call("approvals")).status).toBe(401);
    expect((await call("approvals/" + APPROVAL_A + "/cancel", "POST")).status).toBe(401);
    await login();
    expect(await (await call("approvals")).json()).toEqual({ items: [] });
    // Nothing to close: the gate is not there.
    const refused = await call("approvals/" + APPROVAL_A + "/cancel", "POST");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "APPROVALS_UNAVAILABLE" });
    // Reading and closing are all there is.
    for (const [path, method] of [["approvals", "POST"], ["approvals", "DELETE"], ["approvals/" + APPROVAL_A, "GET"], ["approvals/" + APPROVAL_A, "DELETE"], ["approvals/" + APPROVAL_A + "/approve", "POST"], ["approvals/" + APPROVAL_A + "/cancel", "GET"]] as const) {
      expect((await call(path, method)).status).toBe(404);
    }
  });

  test("the list answers the named fields only: no button token, no arguments, no registered secret", async () => {
    registerSecret(SECRET);
    const { gate } = fakeGate();
    const { call, login } = fixture({ approvals: gate });
    await login();
    const response = await call("approvals");
    expect(response.status).toBe(200);
    const text = await response.text();
    const { items } = JSON.parse(text) as Listed;
    expect(items.map((item) => Object.keys(item).sort())).toEqual(Array(2).fill(["approvalId", "createdAt", "expiresAt", "kind", "requesterId", "requesterName", "scopeKey", "summary"]));
    expect(items[0]).toMatchObject({ approvalId: APPROVAL_A, kind: "mcp_tool", scopeKey: GROUP_SCOPE, requesterId: MEMBER_ID, requesterName: "Member" });
    expect(String(items[0]!.summary)).toStartWith("Run mcp_remote_post");
    expect(items[1]).toMatchObject({ approvalId: APPROVAL_B, kind: "mod_action" });
    for (const leaked of [SECRET, "act:", "payload", "approveToken", "peer", "<b>card</b>"]) expect(text).not.toContain(leaked);
    // Long text is cut, whatever the gate handed over.
    expect(String(items[1]!.requesterName).length).toBe(200);
    expect(String(items[1]!.summary).length).toBe(600);
    expect(typeof items[0]!.expiresAt).toBe("number");
  });

  test("cancel closes a listed request once, as the console, behind the CSRF token", async () => {
    const { gate, cancelled } = fakeGate();
    const { call, login } = fixture({ approvals: gate });
    await login();
    const path = "approvals/" + APPROVAL_A + "/cancel";
    expect((await call(path, "POST", undefined, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect((await call(path, "POST", undefined, { "x-csrf-token": "" })).status).toBe(403);
    expect(cancelled).toEqual([]);

    const done = await call(path, "POST");
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ cancelled: true });
    expect(cancelled).toEqual([[APPROVAL_A, "console"]]);
    expect((await (await call("approvals")).json() as Listed).items.map((item) => item.approvalId)).toEqual([APPROVAL_B]);

    // Closed already: it is not there any more, and the gate is not asked again.
    expect((await call(path, "POST")).status).toBe(404);
    expect(cancelled).toHaveLength(1);
  });

  test("an unknown request is not found, a malformed id is refused, one being decided is a conflict", async () => {
    const { gate, cancelled } = fakeGate({ [APPROVAL_B]: false });
    const { call, login } = fixture({ approvals: gate });
    await login();
    expect((await call("approvals/ZZZZzzzz9999yyyy/cancel", "POST")).status).toBe(404);
    for (const bad of ["short", "x".repeat(65), "has.dot.inside.xx", encodeURIComponent("with space 12345"), encodeURIComponent("../../../etc/passwd")]) {
      expect((await call("approvals/" + bad + "/cancel", "POST")).status).toBe(400);
    }
    expect(cancelled).toEqual([]);

    // Listed, but somebody is pressing a button on it right now: it stays, and the console is told to look again.
    const busy = await call("approvals/" + APPROVAL_B + "/cancel", "POST");
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "APPROVAL_BUSY" });
    expect(cancelled).toEqual([[APPROVAL_B, "console"]]);
    expect((await (await call("approvals")).json() as Listed).items).toHaveLength(2);
  });
});

describe("V23-4 pending approvals against the real approval gate", () => {
  // The service hands its own ApprovalService to the console (`src/index.ts`): no stand-in here. A request the gate
  // posted with buttons is listed through the route, and closing it from the console revokes both persisted buttons.
  test("a submitted request is listed and closed through the console, and its buttons stop working", async () => {
    const made = fixture();
    const { repos, deps, call, login } = made;
    const { port, fake } = makePort(repos);
    const { auth, owners } = makeServices(repos, port);
    const actions = new ActionTokenStore({ repo: repos.actionTokens });
    const service = new ApprovalService({
      actions, db: repos.db, port, settings: repos.settings,
      auth: { isOwner: owners.isOwner.bind(owners), accessFor: auth.accessFor.bind(auth) },
      scrub: redact,
    });
    service.register();
    let runs = 0;
    service.handle("mcp_tool", { parse: (payload) => payload, check: async () => null, run: async () => { runs++; return "ok"; } });
    deps.approvals = service;
    await login();
    expect(await (await call("approvals")).json()).toEqual({ items: [] });

    const submitted = await service.submit({
      kind: "mcp_tool", requiredCaps: "owner", scopeKey: OWNER_DM, requester: { id: OWNER_ID, name: "Owner" },
      action: () => "Run mcp_remote_post", details: "<b>details</b>", payload: { internal: "hidden-payload" },
    });
    if (!submitted.ok) throw new Error(submitted.reason);
    const [approve, decline] = (fake.sent.at(-1)!.opts!.buttons as ButtonRows)[0]!.map((button) => button.data!);

    const listed = await call("approvals");
    expect(listed.status).toBe(200);
    const text = await listed.text();
    expect((JSON.parse(text) as Listed).items).toEqual([expect.objectContaining({
      approvalId: submitted.approvalId, kind: "mcp_tool", scopeKey: OWNER_DM, requesterId: OWNER_ID, requesterName: "Owner",
    })]);
    for (const leaked of ["act:", "hidden-payload", "<b>"]) expect(text).not.toContain(leaked);

    const closed = await call("approvals/" + submitted.approvalId + "/cancel", "POST");
    expect(closed.status).toBe(200);
    expect(await closed.json()).toEqual({ cancelled: true });
    expect(await (await call("approvals")).json()).toEqual({ items: [] });
    expect(actions.get(approve!)).toBeUndefined();
    expect(actions.get(decline!)).toBeUndefined();
    expect((await call("approvals/" + submitted.approvalId + "/cancel", "POST")).status).toBe(404);
    expect(runs).toBe(0);
  });
});

describe("V23-4 console wording", () => {
  const KEYS = [
    "mcp.toolsAsk", "mcp.tool.ask", "mcp.tool.askBadge", "mcp.tool.askTip", "mcp.tool.askNote", "mcp.tool.askCovers",
    "mcp.tool.ask.destructiveTitle", "mcp.tool.ask.destructiveBody", "mcp.tool.ask.onToast", "mcp.tool.ask.offToast",
    "mcp.confined", "mcp.confinedNet", "mcp.confinedTip", "mcp.unconfined", "mcp.unconfinedTip", "mcp.net.proxy", "mcp.net.direct", "mcp.net.offline", "mcp.net.other",
    "conv.modRequests", "conv.modRequestsHint", "eff.notGranted",
    "auto.section.approvals", "appr.hint", "appr.waiting", "appr.notice", "appr.view", "appr.kind.mcp_tool", "appr.kind.mod_action",
    "appr.col.request", "appr.col.scope", "appr.col.requester", "appr.col.left", "appr.cancel", "appr.cancelling", "appr.cancelTitle",
    "appr.cancelBody", "appr.cancelled", "appr.gone", "appr.goneTip", "appr.busy", "appr.lapsed", "appr.emptyTitle", "appr.emptyHint",
  ] as const;
  const zh: Record<string, string> = ZH;
  const en: Record<string, string> = EN;
  const placeholders = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!))].sort();

  test("every new text exists in Chinese and in English, with the same placeholders", () => {
    for (const key of KEYS) {
      expect(zh[key]?.trim(), "zh " + key).toBeTruthy();
      expect(en[key]?.trim(), "en " + key).toBeTruthy();
      expect(placeholders(en[key]!), key).toEqual(placeholders(zh[key]!));
      // The English table holds no Chinese text, and a Chinese text is not the English one left untranslated
      // (apart from a proper name).
      expect(/[\u3400-\u9fff]/.test(en[key]!), "en " + key).toBe(false);
      if (!/[\u3400-\u9fff]/.test(zh[key]!)) expect(["mcp.confined"], key).toContain(key);
    }
    expect(zh["mcp.tool.ask"]).toBe("执行前需审批");
    expect(en["mcp.tool.ask"]).toBe("Ask before running");
    expect(zh["conv.modRequests"]).toBe("允许成员发起群管申请");
    expect(en["conv.modRequests"]).toBe("Member moderation requests");
    expect(zh["eff.notGranted"]).toBe("未授权");
    expect(en["eff.notGranted"]).toBe("not granted");
  });

  test("the new views render text only through t(), never as HTML", () => {
    const root = join(import.meta.dir, "../web-admin/src/views");
    for (const file of ["automation/ApprovalsTab.svelte", "extensions/McpTab.svelte", "agent/SelfServiceSettings.svelte", "agent/EffectivePermissions.svelte"]) {
      const text = readFileSync(join(root, file), "utf8");
      expect(text.includes("{@html"), file).toBe(false);
      expect(/[\u3400-\u9fff]/.test(text), file).toBe(false);
    }
  });

  test("a confined server's network is named from four words: never the forwarder's port, never an unknown value as it came", () => {
    // What `StdioTransport.network` reports: `direct`, `offline` or `proxy:<port>`.
    expect(confinementRoute("proxy:41234")).toBe("proxy");
    expect(confinementRoute("proxy:1")).toBe("proxy");
    expect(confinementRoute("proxy")).toBe("proxy");
    expect(confinementRoute("direct")).toBe("direct");
    expect(confinementRoute("offline")).toBe("offline");
    for (const unknown of ["tunnel:9", "PROXY:41234", "proxy-41234", " direct", "http://127.0.0.1:41234", "<b>direct</b>", "constructor", "__proto__"]) {
      expect(confinementRoute(unknown), unknown).toBe("other");
    }
    // The view words only that result, through a table of fixed keys.
    const view = readFileSync(join(import.meta.dir, "../web-admin/src/views/extensions/McpTab.svelte"), "utf8");
    expect(view).toContain("t(NETWORK[confinementRoute(network)])");
    for (const key of ["mcp.net.proxy", "mcp.net.direct", "mcp.net.offline", "mcp.net.other"]) {
      expect(zh[key], key).not.toMatch(/\d|\{/);
      expect(en[key], key).not.toMatch(/\d|\{/);
    }
  });
});

/** `history` as the guard needs it: one entry whose address `replaceState` may rewrite. */
function fakeHistory(start: string) {
  const entry: { hash: string; state: unknown } = { hash: start, state: null };
  const history: HistoryLike = {
    get state() { return entry.state; },
    replaceState(data: unknown, _unused: string, url?: string) {
      entry.state = data;
      if (url !== undefined) entry.hash = url;
    },
    go() { throw new Error("a view switch never moves through the history"); },
  };
  return { history, entry };
}

describe("V23-4 a page's view in its address (sandbox ?part=)", () => {
  test("a view picked by hand rewrites the shown entry, so the same link is a change again", () => {
    const browser = fakeHistory("#/system/sandbox?part=activity");
    const guard = new HashGuard(browser.history, "#/system/sandbox?part=activity");
    // The operator switches to the settings by hand: same entry, another address, no question even with edits.
    guard.rewrite("#/system/sandbox?part=config");
    expect(browser.entry).toEqual({ hash: "#/system/sandbox?part=config", state: { [HISTORY_INDEX]: 0 } });
    expect(guard.shown).toBe("#/system/sandbox?part=config");
    expect(guard.index).toBe(0);
    // Rewriting to what is shown does nothing.
    guard.rewrite("#/system/sandbox?part=config");
    expect(browser.entry.hash).toBe("#/system/sandbox?part=config");

    // The link that opened the page is followed again by the console: a real change, applied as one.
    guard.expect("#/system/sandbox?part=activity");
    browser.entry.state = null;
    browser.entry.hash = "#/system/sandbox?part=activity";
    expect(guard.change("#/system/sandbox?part=activity", true)).toEqual({ do: "apply", hash: "#/system/sandbox?part=activity" });
    expect(guard.shown).toBe("#/system/sandbox?part=activity");
    expect(guard.index).toBe(1);
  });
});
