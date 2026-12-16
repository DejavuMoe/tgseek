import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { coreTools } from "../scripts/gen-reference";
import { runAgentLoop } from "../src/llm/agent-loop";
import { CAPABILITIES, type Capability } from "../src/scope";
import { ALL_TOOLS } from "../src/tools";
import { ToolExecutor, type AnyToolSpec } from "../src/tools/executor";
import { DEFER_ABOVE, LANE_GROUPS_IDLE_MS, TOOL_GROUPS, TOOL_LOAD, knownToolGroup, toolGroupOf } from "../src/tools/groups";
import { FakeChannel, FakeLlm, freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_DM, OWNER_ID, addOwner, silentLog, toolCtx } from "./helpers";

function setup(extra: AnyToolSpec[] = []) {
  const repos = freshRepos();
  addOwner(repos);
  const { port } = makePort(repos, new FakeChannel());
  const services = makeServices(repos, port);
  let clock = 1_000_000;
  const executor = new ToolExecutor([...ALL_TOOLS, ...extra], silentLog, () => clock);
  const ownerDm = toolCtx(services, { callerId: OWNER_ID, scopeKey: OWNER_DM });
  const ctxFor = (callerId: string, caps: readonly Capability[], scopeKey = GROUP_SCOPE) => toolCtx(services, { callerId, caps, scopeKey });
  return { executor, ownerDm, ctxFor, advance: (ms: number) => { clock += ms; } };
}

/** An owner-only tool of the `admin` group that needs no service. */
const ping: AnyToolSpec = {
  name: "sys_ping",
  description: "Answers pong.",
  schema: z.object({}),
  anyOf: ["system"],
  scopes: ["dm"],
  ownerDmOnly: true,
  readOnly: true,
  execute: async () => ({ pong: true }),
};

const names = (tools: Array<{ name: string }>) => tools.map((tool) => tool.name);
const call = (name: string, args: unknown = {}) => ({ id: `c-${name}`, name, argumentsJson: JSON.stringify(args) });

describe("tool groups (MG-5)", () => {
  test("every core tool has a place in the table, and a tool nobody placed stays attached", () => {
    for (const spec of coreTools()) {
      expect([spec.name, knownToolGroup(spec.name) !== null]).toEqual([spec.name, true]);
      expect(TOOL_GROUPS as readonly string[]).toContain(toolGroupOf(spec));
    }
    expect(toolGroupOf({ name: "weather_now" })).toBe("core");
    expect(toolGroupOf({ name: "weather_now", group: "plugin:weather" })).toBe("plugin:weather");
    expect(toolGroupOf({ name: "self_kick" })).toBe("core");
  });

  test("an owner's direct chat starts with the core group and a catalog of the rest", () => {
    const { executor, ownerDm } = setup();
    const all = names(executor.getVisibleTools(ownerDm));
    expect(all.length).toBeGreaterThan(DEFER_ABOVE);
    expect(all).not.toContain(TOOL_LOAD);

    const offered = executor.runner(ownerDm, undefined, { lane: "lane-a" }).definitions();
    expect(offered.length).toBeLessThanOrEqual(15);
    expect(names(offered)).toContain("memory_save");
    expect(names(offered)).toContain("web_fetch_clean");
    expect(names(offered).some((name) => name.startsWith("sys_") || name.startsWith("acl_"))).toBe(false);
    const load = offered.find((tool) => tool.name === TOOL_LOAD)!;
    expect(load.description).toContain("- admin (");
    expect(load.description).toContain("sys_status");
    expect(load.description).toContain("- automation (");
    // Nothing is listed that the caller cannot use here: moderation tools are not offered in a direct chat.
    expect(load.description).not.toContain("- moderation");
    // Every visible tool is either attached or in the catalog.
    for (const name of all) expect(names(offered).includes(name) || load.description.includes(name)).toBe(true);
    // Without a lane (tests, tools that list what a caller has) nothing is deferred.
    expect(names(executor.runner(ownerDm).definitions())).toEqual(all);
  });

  test("a small tool set is offered whole, without tool_load", () => {
    const { executor, ctxFor } = setup();
    const member = ctxFor("7", ["chat"]);
    const all = names(executor.getVisibleTools(member));
    expect(all.length).toBeLessThanOrEqual(DEFER_ABOVE);
    expect(names(executor.runner(member, undefined, { lane: "m" }).definitions())).toEqual(all);
  });

  test("tool_load attaches a group for the lane, in a stable order", async () => {
    const { executor, ownerDm } = setup([ping]);
    const runner = executor.runner(ownerDm, undefined, { lane: "lane-a" });
    const before = names(runner.definitions());
    const loaded = await runner.run(call(TOOL_LOAD, { group: "admin" }));
    expect(loaded.isError).toBe(false);
    expect(JSON.parse(loaded.content).tools).toContain("sys_ping");
    const after = runner.definitions();
    // The core tools keep their places; the group follows them.
    expect(names(after).slice(0, before.length - 1)).toEqual(before.slice(0, -1));
    expect(names(after)).toContain("sys_ping");
    expect(after.find((tool) => tool.name === TOOL_LOAD)!.description).not.toContain("- admin");
    // A later turn of the same lane still has it; another lane does not.
    expect(names(executor.runner(ownerDm, undefined, { lane: "lane-a" }).definitions())).toEqual(names(after));
    expect(names(executor.runner(ownerDm, undefined, { lane: "lane-b" }).definitions())).toEqual(before);
    // Loading it again is harmless and says what it holds.
    expect((await runner.run(call(TOOL_LOAD, { group: "admin" }))).isError).toBe(false);
    const unknown = await runner.run(call(TOOL_LOAD, { group: "moderation" }));
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toContain("automation");
    expect((await executor.runner(ownerDm, undefined, { lane: "lane-a" }).run(call("sys_ping"))).content).toContain("pong");
  });

  test("a call to a deferred tool attaches its group and runs; deferral is never an authorization", async () => {
    const { executor, ownerDm, ctxFor } = setup([ping]);
    const runner = executor.runner(ownerDm, undefined, { lane: "lane-a" });
    expect(names(runner.definitions())).not.toContain("sys_ping");
    const outcome = await runner.run(call("sys_ping"));
    expect(outcome).toEqual({ content: '{"pong":true}', isError: false });
    expect(names(runner.definitions())).toContain("sys_ping");

    // A moderator has many tools too, but not this one: the call is refused and attaches nothing.
    const mod = ctxFor("8", ["chat", "mod", "acl", "task"]);
    const modRunner = executor.runner(mod, undefined, { lane: "lane-a" });
    const refused = await modRunner.run(call("sys_ping"));
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("does not exist");
    // The owner's attached group, kept under the same lane name, shows a moderator only what a moderator may use.
    const modTools = names(modRunner.definitions());
    expect(modTools.some((name) => name.startsWith("sys_"))).toBe(false);
    const sandbox = await modRunner.run(call(TOOL_LOAD, { group: "sandbox" }));
    expect(sandbox.isError).toBe(true);
    // Outside a turn with deferred groups the tool does not exist.
    expect((await executor.execute(call(TOOL_LOAD, { group: "admin" }), ownerDm)).isError).toBe(true);
    expect(executor.visibleNames(ownerDm)).not.toContain(TOOL_LOAD);
  });

  test("a job's frozen tool set is never deferred", () => {
    const { executor, ownerDm } = setup();
    const allow = new Set(["web_fetch_clean", "sys_status", "job_manage"]);
    const tools = names(executor.runner(ownerDm, allow, { lane: "job:1" }).definitions());
    expect(tools.sort()).toEqual([...allow].sort());
  });

  test("attached groups are forgotten after the lane has been idle", async () => {
    const { executor, ownerDm, advance } = setup([ping]);
    const first = executor.runner(ownerDm, undefined, { lane: "lane-a" });
    await first.run(call(TOOL_LOAD, { group: "admin" }));
    advance(LANE_GROUPS_IDLE_MS - 1_000);
    // A turn within the window keeps the lane alive.
    expect(names(executor.runner(ownerDm, undefined, { lane: "lane-a" }).definitions())).toContain("sys_ping");
    advance(LANE_GROUPS_IDLE_MS - 1_000);
    expect(names(executor.runner(ownerDm, undefined, { lane: "lane-a" }).definitions())).toContain("sys_ping");
    advance(LANE_GROUPS_IDLE_MS + 1_000);
    expect(names(executor.runner(ownerDm, undefined, { lane: "lane-a" }).definitions())).not.toContain("sys_ping");
  });

  test("the tools of an MCP server and of a plugin are groups of their own", async () => {
    const remote: AnyToolSpec = { ...ping, name: "gh_search", group: "mcp:github" };
    const plugin: AnyToolSpec = { ...ping, name: "weather_now", group: "plugin:weather" };
    const { executor, ownerDm } = setup([remote, plugin]);
    const runner = executor.runner(ownerDm, undefined, { lane: "lane-a" });
    const load = runner.definitions().find((tool) => tool.name === TOOL_LOAD)!;
    expect(load.description).toContain("- mcp:github: gh_search");
    expect(load.description).toContain("- plugin:weather: weather_now");
    expect(names(runner.definitions())).not.toContain("gh_search");
    expect((await runner.run(call(TOOL_LOAD, { group: "mcp:github" }))).isError).toBe(false);
    expect(names(runner.definitions())).toContain("gh_search");
    expect(names(runner.definitions())).not.toContain("weather_now");
  });

  test("nothing else may take the name tool_load", () => {
    const { executor } = setup();
    expect(() => executor.register({ ...ping, name: TOOL_LOAD })).toThrow("duplicate tool name");
    expect(() => new ToolExecutor([{ ...ping, name: TOOL_LOAD }], silentLog)).toThrow("duplicate tool name");
  });

  test("the agent loop offers an attached group in the next request of the same turn", async () => {
    const { executor, ownerDm } = setup([ping]);
    const llm = new FakeLlm((_params, n) => {
      if (n === 0) return { toolCalls: [call(TOOL_LOAD, { group: "admin" })] };
      if (n === 1) return { toolCalls: [call("sys_ping")] };
      return { text: "pong it is" };
    });
    const result = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "ping" }],
      tools: executor.runner(ownerDm, undefined, { lane: "lane-a" }),
    });
    expect(result.text).toBe("pong it is");
    expect(result.toolRuns).toEqual([{ name: TOOL_LOAD, isError: false }, { name: "sys_ping", isError: false }]);
    const offered = llm.calls.map((params) => (params.tools ?? []).map((tool) => tool.name));
    expect(offered[0]).not.toContain("sys_ping");
    expect(offered[1]).toContain("sys_ping");
    expect(offered[2]).toEqual(offered[1]);
  });
});
