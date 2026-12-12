import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PLUGIN_LLM_DAILY_TOKENS } from "../src/plugins/host";
import { sdkWorkspace, type SdkWorkspace } from "./sdk-workspace";
import { API_KEY, PASSWORD, INSTANCE, G1, G2, G1_SCOPE, G2_SCOPE, MEMBER, OWNER, enc, upload, until, setupLoopback, type Step, type ModelRequest } from "./e2e-loopback";

/**
 * v0.6.4 end to end (exit test of the Plugin SDK 2.2 milestone): the real
 * entrypoint as a child process on an empty data directory, driven only over
 * HTTP, with a loopback channel and one scripted OpenAI-compatible server.
 * The plugins under test are not fixtures: they are scaffolded with
 * `create-tgseek-plugin`, built with `tgseek-plugin` from the npm package and
 * installed through the console, as a plugin author would.
 *
 *   two scaffolded plugins are built, uploaded and approved (PL-4, PL-5)
 *   → a plugin that reads messages is on nowhere until switched on (PL-2)
 *   → it observes the messages of that one group, answers `/recap` through
 *     the command router with a metered model call (PL-1, PL-3)
 *   → the daily budget stops the next call (PL-1)
 *   → a tool saves a fact to the memory of its own conversation, listed in
 *     the learning ledger and undone there; the bundled skill is offered only
 *     where the plugin is on (PL-1)
 *   → `tgseek-plugin dev` replaces the running plugin without a new approval,
 *     and is refused once the permissions change (PL-5)
 *   → no secret in any request or log line → SIGTERM.
 *
 * The scripted model tells requests apart by their system prompt and, for chat
 * turns, by a `[[e2e:<name>]]` marker in the newest user message that carries
 * one. The steps share one process and run in order.
 */

const CORE_VERSION = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }).version;

const RECAP = "e2e-recap";
const DECISIONS = "e2e-decisions";
const DECISION = "Releases go out on Tuesdays";

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const SCRIPTS: Record<string, Step[]> = {
  decide: [
    { tool: "skill_read", args: { id: `${DECISIONS}-guide` } },
    { tool: "decision_record", args: { decision: DECISION } },
    { tool: "decision_find", args: { topic: "releases" } },
  ],
  elsewhere: [
    { tool: "skill_read", args: { id: `${DECISIONS}-guide` } },
    { tool: "decision_find", args: { topic: "releases" } },
  ],
};

const everything = (r: ModelRequest) => `${r.system.join("\n")}\n${r.conversation}`;

describe("v0.6.4 end to end", () => {
  let ws: SdkWorkspace;
  let models: Awaited<ReturnType<typeof setupLoopback>>["models"];
  let app: Awaited<ReturnType<typeof setupLoopback>>["app"];
  let admin: Awaited<ReturnType<typeof setupLoopback>>["admin"];
  let chat: Awaited<ReturnType<typeof setupLoopback>>["chat"];
  let recapProject = "";
  let devToken = "";
  const built: Record<string, { manifest: Record<string, unknown>; bundle: Uint8Array<ArrayBuffer> }> = {};

  /** The core's own version is raised only by a release: until then a plugin built here says it runs on this build. */
  const BUILD_ARGS = ["--min-core", CORE_VERSION];
  const runtime = async (id: string) => (await admin.ok("GET", `/api/plugins/${id}/runtime`)).runtime as {
    running: boolean;
    conversations: { optIn: boolean; byDefault: boolean; overrides: Array<{ scopeKey: string; enabled: boolean }> };
    commands: Array<{ name: string; anyOf: string[] }>;
    skills: Array<{ id: string; name: string }>;
    events: { delivered: number; failed: number; timedOut: number; dropped: number };
    llm: { limit: number; used: number; remaining: number; custom: boolean } | null;
  };
  const plugin = async (id: string) => ((await admin.ok("GET", "/api/plugins")).plugins as Array<{ id: string; version: string; enabled: boolean; active: boolean; risk: string }>).find((p) => p.id === id);
  const memories = async (scope: string) => (await admin.ok("GET", `/api/memories?scope=${enc(scope)}`)).memories as Array<{ id: number; fact: string; source: string; createdBy: string }>;

  test("setup: the npm packages, two scaffolded plugins, a fresh service with a channel and a model", async () => {
    ws = await sdkWorkspace();
    recapProject = await ws.scaffold("observer-llm", RECAP, "E2E Recap");
    const decisionsProject = await ws.scaffold("tool-memory-skill", DECISIONS, "E2E Decisions");
    built[RECAP] = await ws.build(recapProject, BUILD_ARGS);
    built[DECISIONS] = await ws.build(decisionsProject, BUILD_ARGS);
    expect(built[RECAP]!.manifest).toMatchObject({ id: RECAP, risk: "elevated", minCoreVersion: CORE_VERSION });

    ({ models, app, admin, chat } = await setupLoopback(cleanups, SCRIPTS));
  }, 240_000);

  test("1. a scaffolded plugin needs the operator's approval, and one that reads messages is on nowhere", async () => {
    const pkg = built[RECAP]!;
    // Without an approval nothing is installed.
    expect((await admin.call("POST", "/api/plugins/upload", upload(pkg))).body).toMatchObject({ code: "APPROVAL_REQUIRED" });
    const { preview } = await admin.ok("POST", "/api/plugins/upload?preview=1", upload(pkg));
    expect(preview).toMatchObject({ risk: "elevated" });
    expect(preview.permissions).toMatchObject({ storage: ["chat", "chat-history"], automation: ["command:recap", "llm", "observe:message"] });
    await admin.ok("POST", "/api/plugins/upload", upload(pkg, { approved: "true", permissionsHash: preview.permissionsHash }));
    expect(await plugin(RECAP)).toMatchObject({ version: "1.0.0", enabled: false });
    await admin.ok("POST", `/api/plugins/${RECAP}/enable`);
    expect(await plugin(RECAP)).toMatchObject({ enabled: true, active: true });

    const view = await runtime(RECAP);
    expect(view.running).toBe(true);
    expect(view.conversations).toMatchObject({ optIn: true, byDefault: false, overrides: [] });
    expect(view.commands).toMatchObject([{ name: "recap", anyOf: ["chat"] }]);
    expect(view.llm).toMatchObject({ limit: DEFAULT_PLUGIN_LLM_DAILY_TOKENS, used: 0, custom: false });

    // Running, yet switched on nowhere: it sees no message and offers no command.
    await chat.group(G1, MEMBER, "this was said before the plugin was switched on");
    await chat.group(G1, MEMBER, "/recap");
    await chat.group(G1, OWNER, "/help");
    const help = await chat.delivered(G1, "/help");
    expect(help).toContain("/forget");
    expect(help).not.toContain("/recap");
    expect((await runtime(RECAP)).events.delivered).toBe(0);
    expect((await chat.texts(G1)).some((text) => text.includes("recap"))).toBe(false);
    expect(models.ofKind("plugin")).toHaveLength(0);

    // An unknown conversation cannot be switched on; a known one can.
    expect((await admin.call("PUT", `/api/plugins/${RECAP}/scopes`, { scopeKey: `${INSTANCE}:chat:nowhere`, enabled: true })).status).toBe(404);
    await admin.ok("PUT", `/api/plugins/${RECAP}/scopes`, { scopeKey: G1_SCOPE, enabled: true });
    expect((await runtime(RECAP)).conversations.overrides).toMatchObject([{ scopeKey: G1_SCOPE, enabled: true }]);
  }, 60_000);

  test("2. the plugin observes its group, answers a command and pays for the model call from its budget", async () => {
    await chat.group(G1, MEMBER, "Shall we ship on Friday?");
    await chat.group(G1, OWNER, "Friday works for me");
    await chat.group(G1, MEMBER, "I still need a review of the installer");
    // The other group talks too; the plugin is not switched on there.
    await chat.group(G2, MEMBER, "the-other-group: budget meeting moved to Monday");
    await until("three observed messages", async () => (await runtime(RECAP)).events.delivered >= 3 || undefined);

    const asked = await chat.group(G1, MEMBER, "/recap");
    const recap = await chat.delivered(G1, "e2e-recap-summary");
    expect(recap).toContain("3 new since the last one");
    expect((await chat.outbox()).find((e) => (e.text ?? "").includes("e2e-recap-summary"))).toMatchObject({ chatId: G1, replyTo: asked.seq });

    // One model call, made for the plugin: no tools, only this group's talk, nothing of the other group.
    const [call] = models.ofKind("plugin");
    expect(models.ofKind("plugin")).toHaveLength(1);
    expect(call!.toolNames).toEqual([]);
    expect(call!.conversation).toContain("Mallory: Shall we ship on Friday?");
    expect(call!.conversation).toContain("Owner: Friday works for me");
    expect(call!.conversation).not.toContain("the-other-group");
    // A command runs no chat turn.
    expect(models.requests.filter((r) => r.kind === "chat" && r.conversation.includes("/recap"))).toEqual([]);

    // The call is metered under the plugin's own purpose and counted against its budget.
    const view = await runtime(RECAP);
    expect(view.llm!.used).toBeGreaterThan(0);
    expect(view.llm!.remaining).toBe(DEFAULT_PLUGIN_LLM_DAILY_TOKENS - view.llm!.used);
    const { usage24h } = await admin.ok("GET", "/api/overview");
    expect((usage24h.byPurpose as Array<{ purpose: string; calls: number }>).find((p) => p.purpose === `plugin:${RECAP}`)).toMatchObject({ calls: 1 });
    // The other group was never observed.
    expect(view.events).toMatchObject({ failed: 0, timedOut: 0, dropped: 0 });
    expect((await chat.texts(G2)).some((text) => text.includes("recap"))).toBe(false);
  }, 60_000);

  test("3. a used-up budget stops the next model call", async () => {
    expect((await admin.call("PUT", `/api/plugins/${RECAP}/llm-budget`, { tokens: -1 })).status).toBe(400);
    expect(await admin.ok("PUT", `/api/plugins/${RECAP}/llm-budget`, { tokens: 1 })).toMatchObject({ runtime: { llm: { limit: 1, custom: true, remaining: 0 } } });
    await chat.group(G1, MEMBER, "/recap");
    expect(await chat.delivered(G1, "budget for recaps is used up")).toContain("Try again tomorrow");
    expect(models.ofKind("plugin")).toHaveLength(1);
    // Back to the default: the plugin may call again.
    expect(await admin.ok("PUT", `/api/plugins/${RECAP}/llm-budget`, { tokens: null })).toMatchObject({ runtime: { llm: { limit: DEFAULT_PLUGIN_LLM_DAILY_TOKENS, custom: false } } });
  }, 40_000);

  test("4. a tool saves a fact to its own conversation; the bundled skill is offered only where the plugin is on", async () => {
    const pkg = built[DECISIONS]!;
    const { preview } = await admin.ok("POST", "/api/plugins/upload?preview=1", upload(pkg));
    expect(preview.permissions).toMatchObject({ tools: ["decision_find", "decision_record"], storage: ["memory"], automation: ["skills"] });
    await admin.ok("POST", "/api/plugins/upload", upload(pkg, { approved: "true", permissionsHash: preview.permissionsHash }));
    await admin.ok("POST", `/api/plugins/${DECISIONS}/enable`);
    expect((await runtime(DECISIONS)).skills).toMatchObject([{ id: `${DECISIONS}-guide`, name: "Decision log" }]);
    await admin.ok("PUT", `/api/plugins/${DECISIONS}/scopes`, { scopeKey: G1_SCOPE, enabled: true });

    await chat.group(G1, OWNER, `[[e2e:decide]] we agreed and decided: ${DECISION}`, true);
    await chat.delivered(G1, "e2e-final:decide");
    const turn = models.of("decide");
    const last = turn.at(-1)!;
    expect(turn[0]!.toolNames).toEqual(expect.arrayContaining(["skill_read", "decision_record", "decision_find"]));
    // The skill is in the catalog of this group and readable there.
    expect(everything(turn[0]!)).toContain(`${DECISIONS}-guide`);
    expect(last.toolResults[0]).toContain("Recording decisions");
    expect(JSON.parse(last.toolResults[1]!)).toEqual({ status: "saved" });
    expect(JSON.parse(last.toolResults[2]!)).toMatchObject({ decisions: [{ decision: DECISION }] });

    // The fact is in this group's memory, tagged with the plugin, and nowhere else.
    const saved = (await memories(G1_SCOPE)).filter((m) => m.fact.includes(DECISION));
    expect(saved).toMatchObject([{ fact: `Decision: ${DECISION}`, source: `plugin:${DECISIONS}` }]);
    expect(await memories(G2_SCOPE)).toEqual([]);
    expect(await memories("global")).toEqual([]);

    // The other group: no tool, no skill in the catalog, and the skill cannot be read there.
    await chat.group(G2, OWNER, "[[e2e:elsewhere]] what did we decide about releases? we agreed on something", true);
    await chat.delivered(G2, "e2e-final:elsewhere");
    const other = models.of("elsewhere");
    expect(other[0]!.toolNames).not.toContain("decision_record");
    expect(other[0]!.toolNames).not.toContain("decision_find");
    expect(everything(other[0]!)).not.toContain(`${DECISIONS}-guide`);
    expect(other.at(-1)!.toolResults).toHaveLength(1);
    expect(other.at(-1)!.toolResults[0]).not.toContain("Recording decisions");
    expect(everything(other.at(-1)!)).not.toContain(DECISION);

    // The save is a ledger entry of untrusted origin, and undoing it retires the fact.
    type EventRow = { id: number; kind: string; status: string; scopeKey: string; summary: string; origin: string; source: string };
    const entry = ((await admin.ok("GET", "/api/learning/events?limit=200")).events as EventRow[]).find((e) => e.summary.includes(DECISION));
    expect(entry).toMatchObject({ scopeKey: G1_SCOPE, origin: "untrusted", source: "plugin" });
    await admin.ok("POST", `/api/learning/events/${entry!.id}/undo`);
    expect((await memories(G1_SCOPE)).filter((m) => m.fact.includes(DECISION))).toEqual([]);
    expect(((await admin.ok("GET", `/api/memories/retired?scope=${enc(G1_SCOPE)}`)).memories as Array<{ fact: string }>).some((m) => m.fact.includes(DECISION))).toBe(true);
  }, 80_000);

  test("5. the development loop replaces a running plugin without a new approval, and only while its permissions stay the same", async () => {
    const source = join(recapProject, "src", "index.ts");
    const original = readFileSync(source, "utf8");
    const dev = (env: Record<string, string>) => ws.bun([ws.pluginCli, "dev", "--once", "--url", app.base, ...BUILD_ARGS], recapProject, env);
    writeFileSync(source, original.replace('version: "1.0.0"', 'version: "1.0.1"').replace("**Recap**", "**Recap v2**"));

    // Development mode is off: no token can be made, and nothing is accepted.
    expect((await admin.ok("GET", "/api/plugin-dev"))).toMatchObject({ enabled: false, tokenSet: false });
    expect((await admin.call("POST", "/api/plugin-dev/token")).status).toBe(409);
    const closed = await dev({ TGSEEK_DEV_TOKEN: "tgdev_not-a-token" });
    expect(closed.exitCode).toBe(1);
    expect(closed.output).toContain("upload refused (403");

    await admin.ok("PUT", "/api/settings", { pluginDevMode: true });
    const made = await admin.ok("POST", "/api/plugin-dev/token");
    devToken = made.token as string;
    expect(devToken).toMatch(/^tgdev_[A-Za-z0-9_-]{40,}$/);
    // The token is shown once.
    expect(JSON.stringify(await admin.ok("GET", "/api/plugin-dev"))).not.toContain(devToken);

    const wrong = await dev({ TGSEEK_DEV_TOKEN: `${devToken.slice(0, -4)}AAAA` });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.output).toContain("upload refused (401");
    expect(await plugin(RECAP)).toMatchObject({ version: "1.0.0" });

    const accepted = await dev({ TGSEEK_DEV_TOKEN: devToken });
    expect(accepted.exitCode, accepted.output).toBe(0);
    expect(accepted.output).toContain("uploaded: running");
    expect(accepted.output).not.toContain(devToken);
    expect(await plugin(RECAP)).toMatchObject({ version: "1.0.1", enabled: true, active: true });
    // The new code runs where the old one was switched on, with what it had stored: it counted the decision of step 4 too.
    await chat.group(G1, MEMBER, "one more thing before the weekend");
    await chat.group(G1, MEMBER, "/recap");
    expect(await chat.delivered(G1, "Recap v2")).toContain("2 new since the last one");

    // A build that asks for more is not taken: the operator has to approve it in the console.
    writeFileSync(source, original.replace('version: "1.0.0"', 'version: "1.0.2"').replace('automation: ["command:recap", "llm", "observe:message"]', 'automation: ["command:recap", "llm", "notify", "observe:message"]'));
    const more = await dev({ TGSEEK_DEV_TOKEN: devToken });
    expect(more.exitCode).toBe(1);
    expect(more.output).toContain("APPROVAL_REQUIRED");
    expect(await plugin(RECAP)).toMatchObject({ version: "1.0.1", active: true });

    // A plugin that was never installed cannot arrive this way either.
    const stranger = await ws.scaffold("tool", "e2e-stranger");
    await ws.build(stranger, BUILD_ARGS);
    const unknown = await ws.bun([ws.pluginCli, "dev", "--once", "--url", app.base, ...BUILD_ARGS], stranger, { TGSEEK_DEV_TOKEN: devToken });
    expect(unknown.exitCode).toBe(1);
    expect(unknown.output).toContain("DEV_NOT_INSTALLED");
    expect(await plugin("e2e-stranger")).toBeUndefined();

    // Revoking the token ends it; switching the mode off closes the door.
    await admin.ok("DELETE", "/api/plugin-dev/token");
    writeFileSync(source, original.replace('version: "1.0.0"', 'version: "1.0.3"'));
    expect((await dev({ TGSEEK_DEV_TOKEN: devToken })).output).toContain("upload refused (401");
    await admin.ok("PUT", "/api/settings", { pluginDevMode: false });
    expect(await plugin(RECAP)).toMatchObject({ version: "1.0.1" });
  }, 120_000);

  test("6. uninstalling a plugin takes its switches, commands and skills with it; nothing secret was sent or logged", async () => {
    await admin.ok("DELETE", `/api/plugins/${DECISIONS}?purgeData=1`);
    expect(await plugin(DECISIONS)).toBeUndefined();
    expect((await admin.call("GET", `/api/plugins/${DECISIONS}/runtime`)).status).toBe(404);
    await chat.group(G1, OWNER, "[[e2e:elsewhere]] and what did we decide? we agreed on something", true);
    await until("the turn after the uninstall", () => models.of("elsewhere").length >= 3 || undefined);
    expect(models.of("elsewhere").at(-1)!.toolNames).not.toContain("decision_record");

    for (const request of models.requests) {
      expect(request.raw).not.toContain(API_KEY);
      expect(request.raw).not.toContain(PASSWORD);
      expect(request.raw).not.toContain(devToken);
    }
    const output = app.output();
    for (const secret of [API_KEY, PASSWORD, devToken]) expect(output).not.toContain(secret);
    const exit = await app.stop();
    // Windows ends the child without delivering the signal.
    if (process.platform !== "win32") {
      expect(exit).toBe(0);
      expect(app.output()).toContain("shutdown complete");
    }
  }, 60_000);
});
