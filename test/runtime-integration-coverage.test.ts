import { afterEach, expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createSnapshotFor } from "../src/agent/wiring";
import { ChannelRegistry } from "../src/channels/registry";
import { GoalEngine } from "../src/goals/engine";
import { t } from "../src/i18n";
import { LlmError } from "../src/llm/types";
import { McpManager } from "../src/mcp/manager";
import { PlaybookRegistry } from "../src/playbooks";
import { PrivacyGuard } from "../src/privacy";
import { SandboxRunner, type SandboxActor } from "../src/sandbox/runner";
import { ToolboxError } from "../src/sandbox/toolbox";
import { JobRunningError } from "../src/scheduler/jobs";
import { scopeFromKey } from "../src/scope";
import { KEY_FILE_NAME, loadOrCreateMasterKey } from "../src/secrets/keyfile";
import { SecretsVault, SecretVaultError } from "../src/secrets/vault";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { HandshakeReader, SocksBridge, socksConnect } from "../src/web/socks";
import { MAX_LOG_STREAMS, openLogStreams } from "../src/web-admin/agent-routes";
import { createPlaybookPreview, handleAdminApi, type WebAdminDeps } from "../src/web-admin/routes";
import { FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, TEST_KEY, TEST_KEYS, TEST_MASTER_HEX } from "./helpers";
import { ReadOnlyHttpClient } from "../src/connectors/http-ro";
import { JobRepairError, JobReviewer } from "../src/scheduler/review";
import { CurfewLockedError } from "../src/scheduler/schedule";
import { log } from "../src/logger";
import { ProxyRouter } from "../src/web/proxy-router";
import { PROXY_PROBE_URL } from "../src/web/proxy-check";
import { WebFetcher } from "../src/web/fetch";
import type { InboundDeps } from "../src/agent/inbound";
import type { KbImportDeps } from "../src/kb/import";
import type { KbIndexDeps } from "../src/kb/index";
import { BudgetExhaustedError, BudgetService } from "../src/llm/budget";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function temporary() {
  const dir = fs.mkdtempSync(join(tmpdir(), "tgseek-runtime-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Isolate process-wide mocks, cached hardening results, signal handlers and exit calls.
function isolated(name: string, run: () => void | Promise<void>) {
  test(name, () => {
    if (process.env.TGSEEK_RUNTIME_CASE === name) return run();
    const child = Bun.spawnSync([process.execPath, "test", import.meta.path, "-t", "^" + name + "$"], {
      env: { ...process.env, TGSEEK_RUNTIME_CASE: name, ADMIN_WEB_BIND: "127.0.0.1", ADMIN_WEB_PORT: "0" },
      timeout: 12_000,
    });
    const report = child.stderr.toString();
    expect(child.exitCode, report).toBe(0);
    expect(report).toContain("1 pass");
  }, 15_000);
}

for (const [mode, reason, opens, calls] of [
  ["unsupported", "not Linux", 0, []],
  ["unavailable", "no libc", 2, []],
  ["denied", "prctl(PR_SET_DUMPABLE) failed", 1, [4]],
  ["unchanged", "the process is still dumpable", 1, [4, 3]],
  ["protected", undefined, 1, [4, 3]],
] as const) isolated("process hardening " + mode, async () => {
  Object.defineProperty(process, "platform", { value: mode === "unsupported" ? "darwin" : "linux" });
  const close = mock(() => {});
  const seen: number[] = [];
  const dlopen = mock(() => {
    if (mode === "unavailable") throw Error("no libc");
    return { close, symbols: { prctl(op: number, value: number) {
      expect(value).toBe(0);
      seen.push(op);
      return mode === "denied" ? -1 : Number(mode === "unchanged" && op === 3);
    } } };
  });
  mock.module("bun:ffi", () => ({ dlopen, FFIType: { i32: 1, u64: 2 } }));
  const { hardenProcess } = await import("../src/sandbox/harden");
  const result = hardenProcess();
  expect(result).toEqual(reason ? { dumpable: true, reason } : { dumpable: false });
  expect(hardenProcess()).toBe(result);
  expect(dlopen).toHaveBeenCalledTimes(opens);
  expect(seen).toEqual([...calls]);
  expect(close).toHaveBeenCalledTimes(calls.length ? 1 : 0);
});

isolated("key installation and repair failures preserve existing bytes", () => {
  const dir = temporary();
  const path = join(dir, KEY_FILE_NAME);
  const load = () => loadOrCreateMasterKey(dir, { hasEncryptedData: false });
  const fault = () => { throw Error("fixture failure"); };
  const link = mock(fs.linkSync).mockImplementationOnce(fault);
  const chmod = mock(fs.chmodSync);
  const read = mock(fs.readFileSync);
  mock.module("node:fs", () => ({ ...fs, default: fs, linkSync: link, chmodSync: chmod, readFileSync: read }));
  expect(() => { load(); }).toThrow(/Could not create .*fixture failure/);
  expect(fs.readdirSync(dir)).toEqual([]);
  const original = TEST_MASTER_HEX + "\n";
  link.mockImplementationOnce((from, to) => {
    fs.writeFileSync(path, original, { mode: 0o600 });
    fs.linkSync(from, to);
  });
  expect(load()).toEqual({ created: false, keys: TEST_KEYS });
  expect(fs.readdirSync(dir)).toEqual([KEY_FILE_NAME]);
  expect(fs.readFileSync(path, "utf8")).toBe(original);
  if (process.platform !== "win32") {
    fs.chmodSync(path, 0o644);
    chmod.mockImplementationOnce(fault);
    expect(load).toThrow(/mode 0644.*could not be restricted/);
    expect(load()).toEqual({ created: false, keys: TEST_KEYS });
    expect(fs.statSync(path).mode & 0o777).toBe(0o600);
  }
  read.mockImplementationOnce(fault);
  expect(load).toThrow(/Could not read .*fixture failure/);
  expect(fs.readFileSync(path, "utf8")).toBe(original);
  fs.writeFileSync(path, "corrupt");
  expect(() => loadOrCreateMasterKey(dir, { hasEncryptedData: true })).toThrow(/Restore it from a backup\.$/);
  expect(fs.readFileSync(path, "utf8")).toBe("corrupt");
  expect(fs.readdirSync(dir)).toEqual([KEY_FILE_NAME]);
});

const owner: SandboxActor = { scope: scopeFromKey(GROUP_SCOPE), caller: { id: OWNER_ID, isOwner: true, caps: new Set() }, isOwnerDm: false };
const settings = { ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_anywhere" as const };
function runner() {
  return new SandboxRunner({ dataDir: temporary(), settings: () => settings });
}

test("live snapshot separates limits and waits for the new egress route without assuming kernel support", async () => {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const pending = Promise.withResolvers<void>();
  let network: "proxy" | "blocked" = "proxy";
  const sandbox = new SandboxRunner({
    dataDir: temporary(), settings: () => settings, launcher: "missing-launcher",
    egress: { peek: () => network, resolve: async () => ({ mode: "blocked" }), settled: () => pending.promise },
  });
  const snapshot = createSnapshotFor({
    settings: { values: settings }, sandbox, goals: { store: repos.goals }, background: { list: () => [] },
    kb: { list: () => [] }, kbIndex: { readableFor: scopeKey => ({ scopeKey, globalPaths: [] }), mayRead: () => false },
    multimodal: { configured: () => false }, vault: { configured: false }, playbooks: { list: () => [] }, activePlugins: () => undefined,
  });
  const before = snapshot(owner);
  expect(before).toContain("through the web proxy");
  expect(before).toContain("512 processes and threads at once, use 1200 s of CPU time and hold 2048 MiB");
  expect(before).not.toContain("on this kernel");
  spyOn(sandbox, "capabilities").mockReturnValueOnce({
    available: true, landlockAbi: 3, procVisible: false, proxyKernelEnforced: false, signalScope: false,
  });
  const supported = snapshot(owner);
  expect(supported).toContain("the proxy rule is checked by the launcher only");
  expect(supported).toContain("/proc of other processes is closed");
  expect(before).not.toContain("/proc of other processes is closed");
  const member = snapshot({ ...owner, caller: { id: "7", isOwner: false, caps: new Set(["code"]) } });
  expect(member).toContain("64 processes and threads at once, use 60 s of CPU time and hold 512 MiB");
  expect(member).not.toContain("web proxy");
  let resolved = false;
  const current = sandbox.currentEnvironment().then(env => { resolved = true; return env; });
  await Promise.resolve();
  expect(resolved).toBe(false);
  expect(sandbox.environment().network).toBe("proxy");
  network = "blocked";
  pending.resolve();
  expect(await current).toMatchObject({ network, available: false });
  expect(snapshot(owner)).toContain("no network access now");
});

test("toolbox and script refresh failures degrade without exposing stale scripts", async () => {
  let enabled = false;
  const sandbox = new SandboxRunner({
    dataDir: temporary(), platform: "darwin", settings: () => enabled ? settings : DEFAULT_RUNTIME_SETTINGS,
    skillScripts: () => { throw Object.assign(Error("private detail"), { code: "EIO" }); },
  });
  expect(sandbox.toolboxSummary()).toBeNull();
  enabled = true;
  expect(sandbox.toolboxSummary()).toMatchObject({ count: 0 });
  spyOn(sandbox.tools, "ensure").mockImplementationOnce(() => { throw Error("initialization failed"); });
  expect(() => sandbox.writeFile("never", "content")).toThrow("initialization failed");
  expect(fs.existsSync(join(sandbox.root, "never"))).toBe(false);
  spyOn(sandbox.tools, "summary").mockImplementationOnce(() => { throw Error("scan failed"); });
  expect(sandbox.toolboxSummary()).toBeNull();
  const result = await sandbox.exec(process.platform === "win32" ? "echo clean" : 'echo "${TGSEEK_SKILLS_DIR-clean}"', {}, owner);
  expect(result.stdout.trim()).toBe("clean");
  expect(result.notice).toBe("Skill scripts are unavailable for this command (EIO).");
});

test("colliding uploads retain each version and invalid UTF-8 cannot be edited or promoted", () => {
  const sandbox = runner();
  expect(() => sandbox.browse("owner", "missing")).toThrow("Directory not found");
  const invalid = Buffer.from([0xc3, 0x28]);
  const first = sandbox.stageUpload("sample.txt", Buffer.from("ok"));
  const second = sandbox.stageUpload("sample.txt", invalid);
  expect(second).toBe(".inbox/sample-1.txt");
  expect(sandbox.stageUpload("sample.txt", invalid)).toBe(second);
  expect(sandbox.readFile(first).content).toBe("ok");
  expect(sandbox.readOwnerScript(second, 100)).toBeNull();
  expect(() => sandbox.editFile(second, "(", ")")).toThrow("not valid UTF-8");
  expect(sandbox.readArtifact(second)).toMatchObject({ text: false, bytes: new Uint8Array(invalid) });
  for (let n = 2; n < 100; n++) fs.writeFileSync(join(sandbox.root, ".inbox", "sample-" + n + ".txt"), "ok");
  expect(() => sandbox.stageUpload("sample.txt", Buffer.from("third"))).toThrow("Too many uploads");
});

isolated("unreadable workspace files and job logs", () => {
  const sandbox = runner();
  const id = "job_12345678";
  sandbox.writeFile("sample", "content");
  expect(sandbox.jobLog(id, 10, 10)).toBeNull();
  const dir = join(sandbox.root, ".jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, id + ".log"), "log");
  const fault = () => { throw Object.assign(Error("unreadable"), { code: "EACCES" }); };
  const open = mock(fs.openSync).mockImplementationOnce(fault);
  const unlink = mock(fs.unlinkSync);
  mock.module("node:fs", () => ({ ...fs, default: fs, openSync: open, unlinkSync: unlink }));
  expect(sandbox.jobLog(id, 10, 10)).toBeNull();
  open.mockImplementationOnce(fault);
  expect(() => sandbox.readArtifact("sample")).toThrow("unreadable");
  expect(sandbox.jobLog(id, 10, 10)?.head).toBe("log");
  // Change the identity between the name check and descriptor open.
  const originalOpen = fs.openSync;
  open.mockImplementationOnce((path, flags) => originalOpen(join(dir, id + ".log"), flags));
  expect(() => sandbox.readArtifact("sample")).toThrow("File changed before it could be read");
  unlink.mockImplementationOnce(fault);
  expect(sandbox.pruneJobLogs(() => false, Date.now() + 1000, 0)).toBe(0);
  expect(sandbox.pruneJobLogs(() => false, Date.now() + 1000, 0)).toBe(1);
});

const loopback = "127.0.0.1";

test("SOCKS sends exact IPv6 CONNECT frames and closes rejected negotiations", async () => {
  const server = net.createServer();
  server.listen(0, loopback);
  await once(server, "listening");
  const proxy = { host: loopback, port: (server.address() as net.AddressInfo).port, remoteDns: false };
  try {
    for (const [host, hex] of [
      ["2001:db8::1:abcd", "20010db800000000000000000001abcd"],
      ["::ffff:192.0.2.9", "00000000000000000000ffffc0000209"],
      ["unsupported", ""],
      ["x".repeat(256), ""],
    ] as const) {
      const accepted = once(server, "connection");
      const result = socksConnect(proxy, host, 443, 2000);
      const [peer] = await accepted as [net.Socket];
      const closed = once(peer, "close");
      try {
        const reader = new HandshakeReader(peer);
        expect(await reader.read(b => b.length >= 3 ? 3 : null)).toEqual(Buffer.from([5, 1, 0]));
        peer.write(Buffer.from([5, host === "unsupported" ? 9 : 0]));
        if (!hex) {
          await expect(result).rejects.toThrow(host === "unsupported" ? /9/ : /255|long|长/);
        } else {
          const request = await reader.read(b => b.length >= 22 ? 22 : null);
          expect(request.toString("hex")).toBe("05010004" + hex + "01bb");
          peer.write(Buffer.concat([Buffer.from([5, 0, 0, 4]), request.subarray(4), Buffer.from("ready")]));
          const { socket, early } = await result;
          socket.destroy();
          expect(early.toString()).toBe("ready");
        }
        await closed;
      } finally {
        peer.destroy();
      }
    }
  } finally {
    server.close();
  }
});

test("bridge refuses failed local DNS and malformed targets, releases a partial request on EOF", async () => {
  const lookup = mock(async (host: string) => {
    if (host === "throws.example") throw Error("resolver offline");
    return host === "private.example" ? ["127.0.0.1"] : [];
  });
  const bridge = new SocksBridge({ socks: { host: loopback, port: 1, remoteDns: false }, lookup, log: silentLog });
  await bridge.start();
  try {
    const { url, headers } = bridge.fetchProxy;
    async function request(line: string) {
      const client = net.connect(Number(new URL(url).port), loopback);
      let data = "";
      client.on("data", chunk => { data += chunk; });
      const closed = once(client, "close");
      if (line) client.write(line + " HTTP/1.1\r\nProxy-Authorization: " + headers["proxy-authorization"] + "\r\n\r\n");
      else client.end("CONNECT partial");
      await closed;
      return data;
    }
    for (const host of ["throws.example", "empty.example", "private.example"]) {
      expect(await request("CONNECT " + host + ":443")).toContain("403 Forbidden");
      expect(bridge.explain(new URL("https://" + host))).toContain(host);
    }
    expect(await request("CONNECT bad:65536")).toContain("400 Bad Request");
    expect(await request("GET invalid")).toContain("400 Bad Request");
    expect(await request("")).toBe("");
    expect(lookup).toHaveBeenCalledTimes(3);
  } finally {
    await bridge.stop();
  }
});

function admin() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Workshop" });
  const { port } = makePort(repos);
  const services = makeServices(repos, port);
  const { auth, owners, jobs, llm } = services;
  const clear = mock((_id?: string) => 1);
  llm.clearCooldown = clear;
  llm.cooldowns = () => [];
  const executor = createToolExecutor(silentLog);
  const common = { repos, auth, owners, services: () => services, log: silentLog };
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
  const goals = new GoalEngine({ ...common, port, privacy, executor, llm: new FakeLlm(() => ({})), timeZone: "UTC" });
  const secrets = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const playbooks = new PlaybookRegistry();
  const deps: WebAdminDeps = { repos, owners, port, llm, jobs, goals, secrets, playbooks };
  function request(path: string, method = "GET", data?: unknown) {
    const url = new URL("/api/" + path, "http://localhost");
    const body = JSON.stringify(data);
    const headers = new Headers({ "x-tgseek-locale": "zh-CN", "content-type": "application/json" });
    if (body) headers.set("content-length", String(Buffer.byteLength(body)));
    return handleAdminApi(new Request(url, { method, headers, body }), url, deps);
  }
  async function api(path: string, status = 200, method = "GET", data?: unknown) {
    const response = await request(path, method, data);
    const result = await response.json();
    expect(response.status, path + " " + JSON.stringify(result)).toBe(status);
    return result;
  }
  return { deps, repos, api, request, clear, secrets, executor, playbooks, port, owners, common };
}

test("provider probe failure retains models and cooldown, explicit clears and deletion target the right provider", async () => {
  const { api, deps, repos: { providers }, clear } = admin();
  const id = "media";
  providers.upsert({ id, protocol: "openai", baseUrl: "https://example.test/v1", apiKey: "", extraHeaders: {}, enabled: true });
  const modelId = "voice";
  const saved = providers.upsertModel({ providerId: id, modelId, kind: "tts", displayName: "Voice", protocol: null, baseUrl: null, supportsVision: null, enabled: true });
  expect(await api("providers/media/models")).toMatchObject({ upstreamError: t("zh-CN", "api.providers.listUnsupported"), saved: [{ modelId }] });
  deps.multimodal = { probe: async () => { throw new LlmError("voice offline"); } };
  const probe = () => api("providers/media/test", 200, "POST", { modelId });
  expect(await probe()).toMatchObject({ ok: false, kind: "tts", steps: [{ ok: false, detail: "voice offline" }] });
  expect(clear).not.toHaveBeenCalled();
  expect(providers.listModels(id)).toEqual([{ ...saved, lastProbeOk: false, lastProbedAt: expect.any(Number) }]);
  deps.multimodal = { probe: async () => ({ ok: true, latencyMs: 12 }) };
  expect(await probe()).toMatchObject({ ok: true, kind: "tts", steps: [{ ok: true, latencyMs: 12 }] });
  expect(providers.listModels(id)).toEqual([{ ...saved, lastProbeOk: true, lastProbedAt: expect.any(Number) }]);
  for (const input of [{ providerId: id }, undefined]) {
    expect(await api("llm/cooldowns/clear", 200, "POST", input)).toEqual({ cleared: 1, cooldowns: [] });
  }
  expect(await api("providers/media", 200, "DELETE")).toEqual({ deleted: true });
  expect(clear.mock.calls).toEqual([[id], [id], [undefined], [id]]);
  expect(providers.get(id)).toBeNull();
});

test("broken identifiers and missing or busy tools leave owners and toolbox untouched", async () => {
  const { deps, repos, api } = admin();
  const sandbox = deps.sandbox = runner();
  const remove = spyOn(sandbox.tools, "remove");
  const owners = repos.owners.list();
  for (const path of ["providers/%xx", "owners/main/%xx", "sandbox/toolbox/%xx"]) {
    expect(await api(path, 400, "DELETE")).toEqual({ error: t("zh-CN", "api.common.badId") });
  }
  expect(repos.owners.list()).toEqual(owners);
  expect(remove).not.toHaveBeenCalled();
  for (const [code, status, key] of [["not_found", 404, "api.common.notFound"], ["busy", 409, "api.sandbox.toolboxBusy"]] as const) {
    remove.mockRejectedValueOnce(new ToolboxError(code, code));
    expect(await api("sandbox/toolbox/npm%3Atest", status, "DELETE")).toEqual({ error: t("zh-CN", key) });
  }
});

test("preview exposes only public gap fields and invalid template and job changes leave history intact", async () => {
  const { deps, repos, api, playbooks, port, owners, common, executor } = admin();
  const coverage = [{ check: "issues", checked: 1, requested: 2 }];
  playbooks.register({
    id: "inspect", title: "Inspect", description: "Inspection", schemaVersion: 1,
    paramsSchema: z.object({ project: z.string() }), stateSchema: z.object({ count: z.number() }),
    collect: async () => ({ collected: 1, coverageGaps: [{ area: "tracker", reason: "partial", coverage, repo: "internal", status: 500 }] }),
    render: () => ({ outcome: "deliver", markdown: "Preview", summary: "One result", nextState: { count: 1 } }),
  }, "demo");
  deps.previewJob = createPlaybookPreview({
    registry: playbooks, taskStates: repos.taskStates, port, owners, timeZone: "UTC",
    llm: new FakeLlm(() => ({})), http: new ReadOnlyHttpClient(), log: silentLog,
  });
  const input = { playbookId: "inspect", cron: "0 9 * * *", targetScopeKey: GROUP_SCOPE, params: {} };
  expect(await api("jobs", 400, "POST", input)).toMatchObject({ error: expect.stringMatching(/^参数无效：.*project/) });
  expect(repos.jobs.list()).toEqual([]);
  await api("jobs", 201, "POST", { ...input, params: { project: "demo" } });
  const job = repos.jobs.list()[0]!;
  const path = "jobs/" + job.id;
  const preview = await api(path + "/run", 200, "POST", { dryRun: true });
  expect(preview).toMatchObject({ coverageGaps: [{ area: "tracker", reason: "partial", coverage }] });
  expect(JSON.stringify(preview)).not.toContain("internal");
  expect(await api(path, 400, "PATCH", { params: {} })).toMatchObject({ error: expect.stringMatching(/^参数无效：.*project/) });
  deps.jobs.update = async () => { throw new JobRunningError(job.id); };
  expect(await api(path, 409, "PATCH", { title: "Changed" })).toEqual({ error: t("zh-CN", "api.jobs.running"), code: "JOB_RUNNING" });
  deps.jobs.remove = async () => { throw new CurfewLockedError(job.id); };
  expect(await api(path, 409, "DELETE")).toEqual({ error: t("zh-CN", "api.jobs.curfewLocked") });
  const review = deps.jobReview = new JobReviewer({ ...common, tools: executor });
  for (const [code, status, key] of [["not_found", 404, "api.common.notFound"], ["no_proposal", 409, "api.jobs.repairNone"]] as const) {
    review.repair = async () => { throw new JobRepairError(code); };
    expect(await api(path + "/repair", status, "POST", { fingerprint: "demo" })).toMatchObject({ error: t("zh-CN", key) });
  }
  expect(repos.jobs.get(job.id)).toEqual(job);
  expect(repos.taskStates.listRuns(job.id)).toEqual([]);
  expect(repos.taskStates.getState(job.id)).toBeNull();
});

test("vault pruning respects stored playbook metadata and leaves bindings intact after a write failure", async () => {
  const { api, repos, secrets } = admin();
  repos.plugins.upsert("demo", false, {}, { permissions: { automation: ["playbook:inspect"] } });
  secrets.set({ name: "tracker", kind: "github_pat", value: "fixture-value-for-tracker", allowedConsumers: ["template:inspect", "template:gone"] });
  const before = secrets.list();
  const save = spyOn(secrets, "set").mockImplementationOnce(() => { throw new SecretVaultError("无法保存"); });
  expect(await api("secrets/tracker/prune", 400, "POST")).toEqual({ error: "无法保存" });
  expect(save).toHaveBeenCalledWith({ name: "tracker", allowedConsumers: ["template:inspect"] });
  expect(secrets.list()).toEqual(before);
});

test("agent API translates missing goals, invalid filters and model failures", async () => {
  const { deps, api } = admin();
  expect(await api("goals/missing", 404)).toEqual({ error: t("zh-CN", "api.goals.notFound") });
  expect(await api("sandbox/runs?limit=0", 400)).toEqual({ error: t("zh-CN", "api.common.invalidInput"), code: "INVALID_INPUT", field: "limit" });
  deps.reflection = { run: async () => { throw new LlmError("model offline"); }, recentTraces: () => [] };
  expect(await api("agent/reflect", 502, "POST")).toEqual({ error: "model offline", code: "LLM_ERROR" });
});

test("MCP tool switches survive reloading a disabled server without dialing it", async () => {
  const { api, deps, repos, executor, secrets } = admin();
  const manager = () => new McpManager(repos.mcpServers, executor, { vault: secrets, allowDangerousPlugins: false, log: silentLog });
  deps.mcp = manager();
  await deps.mcp.create({ id: "sample", name: "Sample", url: "https://example.test/mcp", enabled: false });
  expect(await api("mcp/servers/missing", 404)).toEqual({ error: "MCP server not found." });
  const path = "mcp/servers/sample/tools/inspect";
  for (const on of [true, false]) {
    await api(path, 200, "PUT", { enabled: !on, read: on, write: on, destructive: on });
    deps.mcp = manager();
    const list = on ? ["inspect"] : [];
    expect(await api("mcp/servers/sample")).toMatchObject({ server: {
      disabledTools: list, allowedReadTools: list, allowedWriteTools: list, allowedDestructiveTools: list,
    } });
  }
});

test("cancelling a live log stream immediately makes a slot reusable", async () => {
  const { request } = admin();
  const open = () => request("logs/stream?backlog=0");
  const streams: Response[] = [];
  try {
    for (let n = 0; n < MAX_LOG_STREAMS; n++) streams.push(await open());
    expect((await open()).status).toBe(429);
    await streams.shift()!.body!.cancel();
    expect(openLogStreams()).toBe(MAX_LOG_STREAMS - 1);
    const next = await open();
    streams.push(next);
    expect(next.status).toBe(200);
    expect(openLogStreams()).toBe(MAX_LOG_STREAMS);
  } finally {
    await Promise.all(streams.map(s => s.body?.cancel()));
  }
  expect(openLogStreams()).toBe(0);
});

test("sandbox activity pages use exclusive cursors and filter before projecting chat titles", async () => {
  const { repos, api } = admin();
  const base = { callerId: "7", callerIsOwner: false, kind: "command", command: "date", status: "done", runOrigin: "live" } as const;
  const first = repos.sandboxRuns.record({ ...base, scopeKey: GROUP_SCOPE });
  const other = repos.sandboxRuns.record({ ...base, scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID });
  const last = repos.sandboxRuns.record({ ...base, scopeKey: GROUP_SCOPE });
  const query = "sandbox/runs?limit=2";
  expect(await api(query)).toEqual({ runs: [{ ...last, scopeTitle: "Workshop" }, { ...other, scopeTitle: null }] });
  expect(await api(query + "&before=" + other.id)).toEqual({ runs: [{ ...first, scopeTitle: "Workshop" }] });
  const filters = "&kind=command&origin=live&status=done&callerId=7&scopeKey=" + encodeURIComponent(GROUP_SCOPE);
  expect(await api(query + filters)).toEqual({ runs: [last, first].map(r => ({ ...r, scopeTitle: "Workshop" })) });
});

test("sandbox job stops distinguish unavailable, missing, finished and running jobs", async () => {
  const { api, deps } = admin();
  const path = "sandbox/jobs";
  const stop = (id: string, status: number) => api(path + "/" + id + "/stop", status, "POST");
  expect(await api(path)).toEqual({ jobs: [] });
  expect(await stop("live", 503)).toEqual({ error: t("zh-CN", "api.common.unavailable") });
  const job = { id: "live", title: "Build", command: "date", cwd: null, status: "running" as const, scopeKey: GROUP_SCOPE,
    threadId: null, callerId: OWNER_ID, timeoutSec: 60, outputPath: "log", exitCode: null, limitExceeded: null, durationMs: null, startedAt: 1, finishedAt: null };
  let running = true;
  deps.sandboxJobs = { list: () => [job], get: id => id === job.id ? job : null, stop: id => {
    if (!running || id !== job.id) return false;
    running = false;
    return true;
  } };
  expect(await api(path)).toEqual({ jobs: [{ ...job, scopeTitle: "Workshop" }] });
  expect(await stop("missing", 404)).toEqual({ error: t("zh-CN", "api.common.notFound") });
  expect(await stop("live", 200)).toEqual({ ok: true });
  expect(await stop("live", 409)).toEqual({ error: t("zh-CN", "api.sandbox.jobNotRunning") });
});

isolated("service startup publishes menus and shutdown survives a failed drain and close", async () => {
  process.env.DATA_DIR = temporary();
  const ready = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<number>();
  const events: string[] = [];
  spyOn(process, "exit").mockImplementation(code => {
    exited.resolve(Number(code));
    return undefined as never;
  });
  for (const level of ["info", "warn", "error"] as const) {
    spyOn(log, level).mockImplementation(message => {
      events.push(message);
      if (message === "tgseek ready") ready.resolve();
    });
  }
  // Keep real startup, settings, database, channel registry and listener. Capture their public dependencies.
  let admin!: WebAdminDeps;
  let inbound!: InboundDeps;
  let importer!: KbImportDeps;
  let index!: KbIndexDeps;
  const { KbIndex } = await import("../src/kb/index");
  mock.module("../src/kb/index", () => ({
    KbIndex: class extends KbIndex {
      constructor(deps: KbIndexDeps) { super(deps); index = deps; }
    },
  }));
  const { WebAdminServer } = await import("../src/web-admin/server");
  mock.module("../src/web-admin/server", () => ({
    WebAdminServer: class extends WebAdminServer {
      constructor(...args: ConstructorParameters<typeof WebAdminServer>) {
        super(...args);
        admin = args[1];
      }
    },
  }));
  const { InboundPipeline } = await import("../src/agent/inbound");
  mock.module("../src/agent/inbound", () => ({
    InboundPipeline: class extends InboundPipeline {
      constructor(deps: InboundDeps) { super(deps); inbound = deps; }
    },
  }));
  const { KbImporter } = await import("../src/kb/import");
  mock.module("../src/kb/import", () => ({
    KbImporter: class extends KbImporter {
      constructor(deps: KbImportDeps) { super(deps); importer = deps; }
    },
  }));
  spyOn(PrivacyGuard.prototype, "start").mockResolvedValue(undefined);
  const status = ProxyRouter.prototype.status;
  spyOn(ProxyRouter.prototype, "status").mockImplementation(function (this: ProxyRouter) {
    return { ...status.call(this), kind: "http", endpoint: "127.0.0.1:1" };
  });
  const probe = spyOn(WebFetcher.prototype, "fetchDocument").mockImplementation(async url => ({
    url, contentType: "text/plain", body: "warp=off\ncolo=TPE", truncated: false,
  }));
  const first = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  const channel = new FakeChannel();
  const menus: string[][] = [];
  channel.port.setCommands = async commands => {
    menus.push(commands.map(c => c.name));
    if (menus.length === 1) {
      first.resolve();
      throw Error("not ready");
    }
    retry.resolve();
  };
  let channels!: ChannelRegistry;
  const start = ChannelRegistry.prototype.startAll;
  spyOn(ChannelRegistry.prototype, "startAll").mockImplementation(function (this: ChannelRegistry, handler) {
    channels = this;
    this.register(channel);
    return start.call(this, handler);
  });
  const { closeDatabase } = await import("../src/db/client");
  mock.module("../src/db/client", () => ({
    closeDatabase(db: Parameters<typeof closeDatabase>[0]) {
      closeDatabase(db);
      throw Error("fixture close failure");
    },
  }));
  await import("../src/index");
  await ready.promise;
  expect(events.indexOf("web admin listening")).toBeGreaterThan(events.indexOf("database ready"));
  expect(events.indexOf("web proxy ready")).toBeGreaterThan(events.indexOf("web admin listening"));
  expect(probe.mock.calls.map(call => call[0])).toEqual([PROXY_PROBE_URL]);
  expect(inbound.runtime?.()).toMatchObject({ webAdminEnabled: true, vaultConfigured: true, playbookCount: 0 });
  expect(inbound.runtimeSnapshot?.(owner)).toContain("Live runtime state");
  admin.runtimeSettings!.update({ chatMaxIterations: 23, defaultLocale: "en" });
  expect(inbound.chatMaxIterations?.()).toBe(23);
  expect(inbound.kbAutoRetrieve?.()).toBe(DEFAULT_RUNTIME_SETTINGS.kbAutoRetrieve);
  expect(inbound.contextBudget?.()).toBe(DEFAULT_RUNTIME_SETTINGS.contextBudget);
  expect(inbound.chatTurnTimeoutSec?.()).toBe(DEFAULT_RUNTIME_SETTINGS.chatTurnTimeoutSec);
  expect(index.budgetStop?.({ scopeKey: GROUP_SCOPE })).toBeNull();
  const check = spyOn(BudgetService.prototype, "assert");
  check.mockImplementationOnce(() => { throw new BudgetExhaustedError({
    kind: "chat", subject: GROUP_SCOPE, limit: { tokens: 1, usd: 0 }, spent: { tokens: 1, costMicroUsd: 0 },
  }); });
  expect(index.budgetStop?.({ scopeKey: GROUP_SCOPE })).toBe("chat");
  check.mockImplementationOnce(() => { throw Error("storage unavailable"); });
  expect(() => index.budgetStop?.({})).toThrow("storage unavailable");
  expect(importer.documentSlot()).toBeNull();
  expect(importer.carriesSecret("ordinary notes")).toBe(false);
  importer.files.write(GROUP_SCOPE, "sample.md", "Sample");
  expect(importer.repos.kb.getDocument(GROUP_SCOPE, "sample.md")).toBeTruthy();
  importer.files.remove(GROUP_SCOPE, "sample.md");
  expect(importer.repos.kb.getDocument(GROUP_SCOPE, "sample.md")).toBeNull();
  await first.promise;
  expect(menus[0]).toContain("help");
  const late = new FakeChannel("late");
  const published = Promise.withResolvers<string[]>();
  late.port.setCommands = async commands => published.resolve(commands.map(c => c.name));
  channels.register(late);
  await channels.start("late");
  admin.pluginScopes!.set("demo", GROUP_SCOPE, true, "test");
  await retry.promise;
  expect(await published.promise).toEqual(menus[0]!);
  expect(menus).toHaveLength(2);
  expect(menus[1]).toEqual(menus[0]!);
  spyOn(TaskTracker.prototype, "drain").mockResolvedValue(false);
  process.emit("SIGTERM");
  expect(await exited.promise).toBe(0);
  expect(inbound.shutdown.aborted).toBe(true);
  expect(channel.isRunning()).toBe(false);
  expect(late.isRunning()).toBe(false);
  expect(events.filter(e => /shutdown|in-flight work|closing database/.test(e))).toEqual([
    "shutdown requested", "background tasks did not settle before shutdown", "goal wakeups did not settle before shutdown",
    "in-flight work did not finish in time; aborting it", "closing database failed", "shutdown complete",
  ]);
});

test("an unusable data directory terminates the real service with exit code one", () => {
  const file = join(temporary(), "not-a-directory");
  fs.writeFileSync(file, "unchanged");
  const child = Bun.spawnSync([process.execPath, "src/index.ts"], {
    env: { ...process.env, DATA_DIR: file, ADMIN_WEB_BIND: loopback, ADMIN_WEB_PORT: "0" }, timeout: 5000,
  });
  expect(child.exitCode).toBe(1);
  expect(child.stderr.toString() + child.stdout.toString()).toContain("fatal startup error");
  expect(fs.readFileSync(file, "utf8")).toBe("unchanged");
}, 8000);

test.skipIf(process.platform === "win32")("missing job directory behind a dangling link stays untouched", () => {
  const sandbox = runner();
  sandbox.writeFile("marker", "ok");
  const dir = join(sandbox.root, ".jobs");
  fs.symlinkSync("absent", dir);
  expect(sandbox.jobLog("job_12345678", 10, 10)).toBeNull();
  expect(sandbox.pruneJobLogs(() => false)).toBe(0);
  expect(fs.readlinkSync(dir)).toBe("absent");
});
