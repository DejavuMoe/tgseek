import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { runAgentLoop } from "../src/llm/agent-loop";
import { denialSentences, looksLikeToolDenial } from "../src/llm/guards";
import { registerSecret } from "../src/logger";
import { SANDBOX_READ_PAGE_BYTES, SandboxRunner } from "../src/sandbox/runner";
import { DEFAULT_RUNTIME_SETTINGS, RuntimeSettings } from "../src/settings";
import { ALL_TOOLS } from "../src/tools";
import { ToolAuditRecorder } from "../src/tools/audit";
import { ToolExecutor, type AnyToolSpec } from "../src/tools/executor";
import { DEFER_ABOVE, LANE_GROUPS_IDLE_MS, TOOL_LOAD, groupsForTopic } from "../src/tools/groups";
import { createSandboxTools } from "../src/tools/sandbox";
import { laneToolNames } from "../src/agent/transcript";
import { FakeChannel, FakeLlm, freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_DM, OWNER_ID, addOwner, silentLog, toolCtx } from "./helpers";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

/** An owner-only tool of the `admin` group that needs no service. */
const ping: AnyToolSpec = {
  name: "sys_ping", description: "Answers pong.", schema: z.object({}), anyOf: ["system"], scopes: ["dm"], ownerDmOnly: true, readOnly: true,
  execute: async () => ({ pong: true }),
};

function setup(specs: AnyToolSpec[] = [...ALL_TOOLS, ping]) {
  const repos = freshRepos();
  addOwner(repos);
  const { port } = makePort(repos, new FakeChannel());
  const services = makeServices(repos, port);
  let clock = 1_000_000;
  const executor = new ToolExecutor(specs, silentLog, () => clock);
  const ownerDm = toolCtx(services, { callerId: OWNER_ID, scopeKey: OWNER_DM });
  return { repos, services, executor, ownerDm, advance: (ms: number) => { clock += ms; } };
}

const names = (tools: Array<{ name: string }>) => tools.map((tool) => tool.name);
const call = (name: string, args: unknown = {}) => ({ id: `c-${name}`, name, argumentsJson: JSON.stringify(args) });

/** `n` tools anyone may use: the first `core` of the core group, the rest of a plugin's group. */
function tools(n: number, core: number): AnyToolSpec[] {
  return Array.from({ length: n }, (_, i) => ({
    name: `t_${i}`, description: "x", schema: z.object({}), anyOf: ["chat"], scopes: ["dm", "chat"], readOnly: true,
    ...(i >= core ? { group: "plugin:extra" } : {}),
    execute: async () => "ok",
  }));
}

describe("tool discovery (DU-113)", () => {
  test(`${DEFER_ABOVE} tools are offered whole; one more defers the groups beyond the core`, () => {
    const at = setup(tools(DEFER_ABOVE, 10));
    expect(names(at.executor.runner(at.ownerDm, undefined, { lane: "l" }).definitions())).toHaveLength(DEFER_ABOVE);
    const over = setup(tools(DEFER_ABOVE + 1, 10));
    const offered = names(over.executor.runner(over.ownerDm, undefined, { lane: "l" }).definitions());
    expect(offered).toContain(TOOL_LOAD);
    expect(offered.filter((name) => name.startsWith("t_"))).toHaveLength(10);
    expect(over.executor.explain(over.ownerDm, undefined, { lane: "l" }).deferred).toEqual([{ group: "plugin:extra", tools: expect.any(Array) }]);
  });

  test("a group the lane used is attached again after it lapsed, and only for a caller who may use it", () => {
    const { executor, ownerDm, services, advance } = setup();
    const lane = "dm-lane";
    expect(names(executor.runner(ownerDm, undefined, { lane }).definitions())).not.toContain("sys_ping");
    advance(LANE_GROUPS_IDLE_MS + 1);
    expect(executor.warm(ownerDm, lane, ["sys_ping", "memory_save", "not_a_tool"])).toEqual(["admin"]);
    expect(names(executor.runner(ownerDm, undefined, { lane }).definitions())).toContain("sys_ping");
    // A member of a group never gets an owner's tool attached by a name in a transcript.
    const member = toolCtx(services, { callerId: "7", caps: ["chat"], scopeKey: GROUP_SCOPE });
    expect(executor.warm(member, "m-lane", ["sys_ping", "acl_grant"])).toEqual([]);
  });

  test("explain says why each missing tool is missing, and reads only", () => {
    const { executor, services, ownerDm } = setup();
    const member = toolCtx(services, { callerId: "7", caps: ["chat"], scopeKey: GROUP_SCOPE });
    const seen = executor.explain(member);
    expect(seen.excluded.scope ?? []).toContain("sys_ping");
    const job = executor.explain(ownerDm, new Set(["memory_save", "gone_tool"]));
    expect(job.offered).toEqual(["memory_save"]);
    expect(job.missing).toEqual(["gone_tool"]);
    expect(job.excluded.not_in_job).toContain("web_fetch_clean");
    // Nothing was attached by asking.
    expect(names(executor.runner(ownerDm, undefined, { lane: "fresh" }).definitions())).not.toContain("sys_ping");
  });

  test("a reply that says a tool is missing gets one correction, with the tools the caller has; not a second", async () => {
    const { executor, ownerDm } = setup();
    let corrections = 0;
    const llm = new FakeLlm((_params, n) => {
      if (n === 0) return { text: "Sorry, I don't have a tool to change the plugin settings." };
      if (n === 1) return { toolCalls: [call("sys_ping")] };
      return { text: "done" };
    });
    const audit = new ToolAuditRecorder({
      turnId: "t1", laneKey: "lane-c", runKind: "live", initiator: "mention", identity: { callerId: OWNER_ID, role: "owner" },
      executionScope: OWNER_DM, slot: "chat", availability: executor.explain(ownerDm, undefined, { lane: "lane-c" }),
    });
    const result = await runAgentLoop(llm, {
      purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "change the plugin settings" }],
      tools: executor.runner(ownerDm, undefined, { lane: "lane-c" }), request: "change the plugin settings",
      onRequest: (info) => audit.request(info), onCorrection: (c) => { corrections++; audit.correction(c); },
      onToolRun: (c, o) => audit.call(c, o),
    });
    expect(result.text).toBe("done");
    expect(result.denialCorrected).toBe(true);
    expect(corrections).toBe(1);
    expect(names(llm.calls[1]!.tools ?? [])).toContain("sys_ping");
    expect(String(llm.calls[1]!.messages.at(-1)!.content)).toContain("[system check]");
    expect(audit.record.correction?.groups).toEqual(["admin"]);
    expect(audit.record.calls).toEqual([{ name: "sys_ping", status: "ok" }]);

    // Said again after the correction: it stands, and no third request is made for it.
    const stubborn = new FakeLlm(() => ({ text: "I don't have a tool to change plugins." }));
    const again = await runAgentLoop(stubborn, {
      purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "change the plugin settings" }],
      tools: executor.runner(ownerDm, undefined, { lane: "lane-d" }), request: "change the plugin settings",
    });
    expect(stubborn.calls).toHaveLength(2);
    expect(again.text).toContain("don't have a tool");
  });

  test("no correction when the tool was already used, when nothing fits, or for a caller without the tool", async () => {
    const { executor, ownerDm, services } = setup();
    const used = new FakeLlm((_p, n) => (n === 0 ? { toolCalls: [call(TOOL_LOAD, { group: "admin" })] } : n === 1 ? { toolCalls: [call("sys_ping")] } : { text: "I don't have a tool to change plugins." }));
    await runAgentLoop(used, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "plugins" }], tools: executor.runner(ownerDm, undefined, { lane: "u" }), request: "plugins" });
    expect(used.calls).toHaveLength(3);
    const unrelated = new FakeLlm(() => ({ text: "I don't have a tool for the weather." }));
    await runAgentLoop(unrelated, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "weather?" }], tools: executor.runner(ownerDm, undefined, { lane: "w" }), request: "weather?" });
    expect(unrelated.calls).toHaveLength(1);
    const member = toolCtx(services, { callerId: "7", caps: ["chat"], scopeKey: GROUP_SCOPE });
    const denied = new FakeLlm(() => ({ text: "I don't have a tool to change plugins." }));
    await runAgentLoop(denied, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "change plugin settings" }], tools: executor.runner(member, undefined, { lane: "m" }), request: "change plugin settings" });
    expect(denied.calls).toHaveLength(1);
  });

  test("the denial and topic patterns read Chinese and English, and ordinary answers are left alone", () => {
    expect(looksLikeToolDenial("抱歉，本轮对话没有提供读取文件的工具。")).toBe(true);
    expect(looksLikeToolDenial("我无法读取文件 hn/collected.md")).toBe(true);
    expect(looksLikeToolDenial("The tools are not available in this conversation.")).toBe(true);
    expect(looksLikeToolDenial("Here is today's brief: three stories.")).toBe(false);
    expect(looksLikeToolDenial("这个插件没有提供配置项，所以不用改。")).toBe(false);
    // Typographic apostrophes, and a few more English wordings.
    expect(looksLikeToolDenial("I can\u2019t read files here.")).toBe(true);
    expect(looksLikeToolDenial("I'm not able to run commands in this chat.")).toBe(true);
    expect(looksLikeToolDenial("I don't have access to the file system.")).toBe(true);
    // What the denial is about comes from its own sentence, not from the rest of the reply.
    expect(denialSentences("Here are your settings and documents. I can't read files here.")).toBe("I can't read files here.");
    expect(groupsForTopic(`summarize\n${denialSentences("Your settings look fine. I don't have the ability to feel emotions.")}`, ["sandbox", "admin"])).toEqual([]);
    expect(groupsForTopic("读取 hn/collected.md", ["core", "sandbox", "admin"])).toEqual(["sandbox"]);
    expect(groupsForTopic("use the weather plugin", ["plugin:weather", "mcp:github"])).toEqual(["plugin:weather"]);
  });

  test("the lane's tool names come from the turns its prompt replays", () => {
    const turn = (trigger: string | null, tool: string) => ({
      turnId: "x", events: [
        { id: 1, kind: "user", content: "q", toolName: null, messageId: trigger, meta: {} },
        { id: 2, kind: "tool_call", content: "{}", toolName: tool, meta: {} },
        { id: 3, kind: "tool_result", content: "r", toolName: tool, meta: {} },
      ],
    });
    expect(laneToolNames([turn("5", "sys_ping"), turn(null, "acl_grant")] as never)).toEqual(["sys_ping"]);
  });
});

describe("sandbox_read_file pages (HN file side issue)", () => {
  function sandbox() {
    const dataDir = mkdtempSync(path.join(tmpdir(), "tgseek-pages-"));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const settings = { ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_dm" as const };
    return new SandboxRunner({ dataDir, settings: () => settings });
  }

  test("a 41 KB list is read whole page by page, and its end with tail; every page is whole UTF-8", () => {
    const s = sandbox();
    const lines = Array.from({ length: 1300 }, (_, i) => `- 第${i}条 story ${"x".repeat(i % 17)}`);
    const text = `${lines.join("\n")}\n`;
    expect(Buffer.byteLength(text)).toBeGreaterThan(30_000);
    s.writeFile("hn/collected.md", text);
    let offset: number | null = 0;
    let joined = "";
    let seen = "";
    let pages = 0;
    while (offset !== null) {
      const page = s.readRange("hn/collected.md", { offset });
      expect(page.content).not.toContain("\uFFFD");
      expect(page.bytes).toBeLessThanOrEqual(SANDBOX_READ_PAGE_BYTES);
      joined += Buffer.from(text).subarray(page.offset, page.offset + page.bytes).toString("utf8");
      // What the reader sees, page after page, is the file: no line is lost or glued at a page edge.
      seen += page.content;
      offset = page.nextOffset;
      pages++;
    }
    expect(joined).toBe(text);
    expect(seen).toBe(text);
    expect(pages).toBeGreaterThan(1);
    const tail = s.readRange("hn/collected.md", { tail: 200 });
    expect(tail.nextOffset).toBeNull();
    expect(tail.truncated).toBe(true);
    expect(text.endsWith(tail.content)).toBe(true);
    expect(tail.content).toContain("第1299条");
    const whole = s.readRange("hn/collected.md", { length: 65_536 });
    expect(whole.size).toBe(Buffer.byteLength(text));
  });

  test("short pages of lines and of wide characters lose nothing and always move on", () => {
    const s = sandbox();
    const lines = `${Array.from({ length: 40 }, (_, i) => `item-${i} ${"y".repeat(i % 9)}`).join("\n")}\n`;
    const wide = "你好世界你好🙂";
    for (const [name, text, length] of [["lines.txt", lines, 100], ["wide.txt", wide, 2], ["wide2.txt", wide, 1], ["long.txt", "z".repeat(700), 64]] as const) {
      s.writeFile(name, text);
      let offset: number | null = 0;
      let seen = "";
      for (let guard = 0; offset !== null; guard++) {
        expect(guard).toBeLessThan(1000);
        const page = s.readRange(name, { offset, length });
        expect(page.bytes).toBeGreaterThan(0);
        expect(page.nextOffset === null || page.nextOffset > page.offset).toBe(true);
        seen += page.content;
        offset = page.nextOffset;
      }
      expect(seen).toBe(text);
    }
  });

  test("a protected value cut by a page edge is never half shown", () => {
    const s = sandbox();
    const secret = "page-edge-secret-4c1f9a";
    registerSecret(secret);
    const before = "a".repeat(100);
    s.writeFile("note.txt", `${before}${secret} tail text`);
    for (let length = 101; length < 100 + secret.length; length++) {
      const page = s.readRange("note.txt", { length });
      for (let n = 6; n <= secret.length; n++) expect(page.content).not.toContain(secret.slice(0, n));
    }
    for (let offset = 101; offset < 100 + secret.length; offset++) {
      const page = s.readRange("note.txt", { offset });
      for (let n = 6; n <= secret.length; n++) expect(page.content).not.toContain(secret.slice(-n));
    }
  });

  test("reading page after page near protected values loses nothing and never shows half of one", () => {
    const s = sandbox();
    const secret = "page-walk-secret-7d2e0b";
    const long = `long-walk-secret-${"q".repeat(120)}`;
    registerSecret(secret);
    registerSecret(long);
    // Values whose ends look like the start of ordinary lines must not make a page drop them.
    registerSecret("decoy-value-ending-in- ");
    registerSecret("decoy-value-ending-in-l");
    const text = `${"b".repeat(90)}\n${"c".repeat(10)}${secret} end\n- next line\nline of text\n${long}\n- last\n`;
    s.writeFile("walk.txt", text);
    const whole = s.readRange("walk.txt", { length: 65_536 }).content;
    expect(whole).not.toContain(secret);
    expect(whole).toContain("- next line\nline of text\n");
    for (let length = 8; length <= 200; length += 3) {
      let offset: number | null = 0;
      let seen = "";
      for (let guard = 0; offset !== null; guard++) {
        expect(guard).toBeLessThan(500);
        const page = s.readRange("walk.txt", { offset, length });
        expect(page.offset).toBe(offset);
        for (const value of [secret, long]) for (let n = 6; n <= value.length; n++) {
          expect(page.content).not.toContain(value.slice(0, n));
          expect(page.content).not.toContain(value.slice(-n));
        }
        seen += page.content;
        offset = page.nextOffset;
      }
      expect(seen).toBe(whole);
    }
  });

  test("the tool returns a page the executor does not cut", async () => {
    const repos = freshRepos();
    const settings = new RuntimeSettings(repos.settings);
    settings.update({ sandboxMode: "owner_dm" });
    const dataDir = mkdtempSync(path.join(tmpdir(), "tgseek-pages-"));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const runner = new SandboxRunner({ dataDir, settings: () => settings.values });
    const executor = new ToolExecutor(createSandboxTools(runner), silentLog);
    const { port } = makePort(repos);
    const services = makeServices(repos, port, { tools: executor });
    runner.writeFile("big.md", `${"line of text\n".repeat(3_000)}`);
    const owner = toolCtx(services);
    const out = await executor.execute(call("sandbox_read_file", { path: "big.md", length: 30_000 }), owner);
    const page = JSON.parse(out.content);
    // The page ends after its last whole line (13 bytes each), not in the middle of one.
    expect(page).toMatchObject({ offset: 0, bytes: 29_991, nextOffset: 29_991, size: 39_000 });
    const tail = JSON.parse((await executor.execute(call("sandbox_read_file", { path: "big.md", tail: 26 }), owner)).content);
    expect(tail.content).toBe("line of text\nline of text\n");
    expect((await executor.execute(call("sandbox_read_file", { path: "big.md", tail: 5, offset: 3 }), owner)).isError).toBe(true);
    // Switched off, the reason is recorded for the record.
    settings.update({ sandboxMode: "off" });
    expect(executor.explain(owner).excluded["unavailable:sandbox_off"]).toContain("sandbox_read_file");
  });
});
