import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enc, G1, G1_SCOPE, G2, G2_SCOPE, INSTANCE, MEMBER, OWNER, setupLoopback, until, type Step } from "./e2e-loopback";

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

// Linux requires the real launcher. Point only this child at a private build of the
// same C source the image installs, without writing to /usr/local/bin or changing the service.
function linuxLauncher() {
  if (process.platform !== "linux") return;
  const dir = mkdtempSync(join(tmpdir(), "tgseek-launcher-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const launcher = join(dir, "tgseek-sandbox-exec");
  const built = Bun.spawnSync(["cc", "-O2", "-o", launcher, join(import.meta.dir, "../src/sandbox/exec-linux.c")]);
  if (!built.success) throw new Error(built.stderr.toString());
  const preload = join(dir, "launcher.ts");
  writeFileSync(preload, `import { SandboxRunner } from ${JSON.stringify(join(import.meta.dir, "../src/sandbox/runner.ts"))};
Object.defineProperty(SandboxRunner.prototype, "launcher", { value: ${JSON.stringify(launcher)} });
`);
  return preload;
}

const windows = process.platform === "win32";
const script = windows ? "report.cmd" : "report.sh";
const command = windows ? 'pushd %TGSEEK_SKILLS_DIR%\\river-report && call report.cmd' : 'sh "$TGSEEK_SKILLS_DIR/river-report/report.sh"';
const lesson = "Compare river gauges by sampling date before ranking the readings.";
const topic = "Compare river gauges by sampling date";
const result = "Willow station matched the April sample";
const other = { userId: "9003", name: "Rory" };
const research = ["gauges", "stations", "samples"].map((keyword) => ({ tool: "memory_search", args: { keyword } }));
const goal = (marker: string, schedule: Record<string, unknown>): Step => ({
  tool: "goal_manage",
  args: { action: "create", title: `[[e2e:${marker}]] River gauges`, objective: topic, ...schedule },
});

test("v0.6.6: script reuse, private history and recall, /learned, restart recovery and autonomous learning", async () => {
  const scripts: Record<string, Step[]> = {
    create: [{
      tool: "skill_create",
      args: {
        content: "---\nname: river-report\ndescription: Prepare the river report.\n---\nRun the attached report script.",
        scopes: [G1_SCOPE], files: { [script]: windows ? "@echo river-sample-37\r\n" : "echo river-sample-37\n" },
      },
    }],
    reuse: [{ tool: "skill_read", args: { id: "river-report" } }, { tool: "sandbox_exec", args: { command } }],
    history: [{ tool: "sandbox_history", args: { conversation: G1_SCOPE, withOutput: true } }],
    member: [{ tool: "sandbox_history", args: { withOutput: true } }],
    survey: research,
    profile: [
      { tool: "memory_save", args: { scope: "me", interaction: true, fact: "Call me Cedar." } },
      { tool: "memory_save", args: { scope: "me", interaction: false, fact: "I collect seashells." } },
    ],
    launch: [{ tool: "spawn_background_task", args: { title: "Station inventory", instruction: "[[e2e:blocked]] Count the stations." } }],
    schedule: [goal("scheduled", { cadence_minutes: 60 }), goal("event", { keywords: ["gauge-alert"] })],
    scheduled: research,
    event: research,
  };
  const blocked = Promise.withResolvers<void>();
  const { models, app, admin, chat, start } = await setupLoopback(cleanups, scripts, {
    preload: linuxLauncher(),
    respond(request) {
      if (request.marker === "blocked") return blocked.promise;
      if (request.kind === "episode" && request.conversation.includes(topic)) {
        return { title: topic, request: topic, actions: "Checked stations", result, outcome: "done" };
      }
      if (request.kind === "autonomous") return {
        lessons: [{ text: lesson, about: "conversation", subject: null, basis: "outcome", fromToolOutput: false, replaces: null }],
        skillRevision: null,
      };
    },
  });
  cleanups.push(() => blocked.resolve());
  await admin.ok("PUT", "/api/settings", {
    sandboxMode: "owner_anywhere", defaultLocale: "en", learningMode: "auto", lessonLearningMode: "auto",
    autonomousLearningEnabled: true, episodeMode: "summary", learningDailyTokens: 0,
  });
  await chat.dm(OWNER, "hello");
  await chat.delivered(OWNER.userId, "plain-ok");
  await admin.ok("PUT", `/api/chats/${enc(`${INSTANCE}:dm:${OWNER.userId}`)}/conversation`, { streaming: "off", locale: "en" });
  const turn = async (marker: string, who = OWNER, group = G1, text = "") => {
    const message = `[[e2e:${marker}]] ${text}`;
    const sent = group ? await chat.group(group, who, message, true) : await chat.dm(who, message);
    expect(sent.accepted).toBe(true);
    await chat.delivered(group || who.userId, `e2e-final:${marker}`);
    return models.of(marker).at(-1)!;
  };

  // Only this member has done the work. The result exists only in the episode summary.
  expect((await turn("survey", MEMBER, G2, topic)).toolResults).toHaveLength(3);
  await until("the member's episode", async () => {
    await admin.ok("POST", "/api/episodes/sweep");
    const { episodes } = await admin.ok("GET", `/api/episodes?scope=${enc(G2_SCOPE)}`);
    return episodes.find((e: { callerId: string; result: string }) => e.callerId === MEMBER.userId && e.result === result);
  });
  const recall = (await turn("again", MEMBER, G2, topic)).system.join("\n");
  expect(recall).toContain("## Earlier work you did here");
  expect(recall).toContain("Call session_search");
  expect(recall).toContain(`— ${topic}: ${result}`);
  const separate = await turn("separate", other, G2, topic);
  expect(separate.system.join("\n")).not.toContain("## Earlier work you did here");
  expect(separate.raw).not.toContain(result);

  // /learned goes directly to the router. Verify another member really has a profile here.
  const profile = await turn("profile", other, G2, "Call me Cedar. I collect seashells.");
  expect(profile.toolResults).toHaveLength(2);
  for (const saved of profile.toolResults) expect(JSON.parse(saved)).toMatchObject({ ok: true, profile: true });
  // Finish the prior turn's asynchronous extraction before counting requests from the command.
  await until("profile extraction", () => models.ofKind("extract").find((r) => r.conversation.includes("[[e2e:profile]]")));
  const calls = models.requests.length;
  expect((await chat.group(G2, MEMBER, "/learned")).accepted).toBe(true);
  const learned = await chat.delivered(G2, "What I have learned here");
  expect(learned).toContain("Records of earlier work for you in this conversation: 1");
  expect(learned).toContain("This list is read only");
  expect(learned).toContain("/forget me");
  expect(learned).not.toContain("Cedar");
  expect(learned).not.toContain("seashells");
  expect(models.requests).toHaveLength(calls);

  // Create and enable in one turn. The next turn only reads and runs the stored file.
  expect(JSON.parse((await turn("create")).toolResults[0]!)).toMatchObject({
    applied: true, enabled: true, skillId: "river-report", scopes: [G1_SCOPE],
  });
  const reused = await turn("reuse");
  expect(reused.toolResults).toHaveLength(2);
  expect(JSON.parse(reused.toolResults[0]!).scripts).toMatchObject({
    files: [{ path: script, sandboxPath: expect.stringContaining(`/river-report/${script}`) }],
    note: expect.stringContaining("TGSEEK_SKILLS_DIR"),
  });
  expect(JSON.parse(reused.toolResults[1]!)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("river-sample-37") });

  // The owner can look across chats from their DM. The member sees only their own runs.
  await admin.ok("PUT", "/api/acl", { scopeKey: G1_SCOPE, subject: MEMBER.userId, capabilities: ["code"] });
  const history = async (marker: string, who: typeof OWNER, group: string) => {
    const { toolResults } = await turn(marker, who, group);
    expect(toolResults).toHaveLength(1);
    return JSON.parse(toolResults[0]!.split("\n").at(-1)!);
  };
  expect(await history("history", OWNER, "")).toMatchObject({
    count: 1, runs: [{ conversation: G1_SCOPE, callerId: OWNER.userId, command, exitCode: 0, stdoutHead: expect.stringContaining("river-sample-37") }],
  });
  expect(await history("member", MEMBER, G1)).toEqual({ count: 0, runs: [] });

  // Make the heartbeat due for the next startup. A separate event goal has no cooldown from this run.
  await turn("schedule");
  const { goals } = await admin.ok("GET", "/api/goals");
  const scheduled = goals.find((g: { cadenceMin: number }) => g.cadenceMin === 60);
  const event = goals.find((g: { cadenceMin: number }) => g.cadenceMin === 0);
  for (const g of [scheduled, event]) expect(g).toMatchObject({ byOwner: true, ownerId: OWNER.userId, scopeKey: G1_SCOPE });

  await turn("launch");
  await until("the background model request", () => models.of("blocked")[0]);
  const tasks = async () => (await admin.ok("GET", "/api/background-tasks")).tasks;
  const [task] = await tasks();
  expect(task).toMatchObject({ title: "Station inventory", status: "running" });
  const due = Date.now() + 1_000;
  await admin.ok("PATCH", `/api/goals/${scheduled.id}`, { nextWakeAt: due });
  const exit = await app.stop();
  blocked.resolve();
  if (!windows) {
    expect(exit).toBe(0);
    expect(app.output()).toContain("shutdown complete");
  }
  await until("the scheduled wake time", () => Date.now() >= due);
  const restarted = await start();
  expect(await tasks()).toMatchObject([{ id: task.id, status: "interrupted" }]);
  await chat.delivered(G1, "Interrupted by a restart");
  const notices = async () => (await chat.outbox()).filter((e) => e.text?.includes("Interrupted by a restart"));
  expect(await notices()).toMatchObject([{
    chatId: G1, text: expect.stringContaining(task.id), buttons: [[{ text: "Run again", data: expect.any(String) }]],
  }]);

  const events = async () => (await admin.ok("GET", "/api/learning/events")).events as Array<{ id: number; summary: string }>;
  const lessons = async () => (await admin.ok("GET", `/api/learning/lessons?scope=${enc(G1_SCOPE)}`)).lessons;
  const runOf = async (id: string) => (await admin.ok("GET", `/api/goals/${id}/runs`)).runs[0];
  const pending = await until("the scheduled proposal", async () => (await events()).find((e) => e.summary === lesson));
  expect(await runOf(scheduled.id)).toMatchObject({ trigger: "heartbeat", status: "acted" });
  expect(models.ofKind("autonomous")[0]!.conversation).toContain("Signals: tools");
  expect(pending).toMatchObject({ status: "pending", source: "autonomous", originUserId: OWNER.userId });
  expect(await lessons()).toEqual([]);
  expect((await turn("before", OWNER, G1, topic)).system.join("\n")).not.toContain(lesson);
  const notice = await until("a private confirmation", async () =>
    (await chat.outbox()).find((e) => e.chatId === OWNER.userId && e.text?.includes(lesson)));
  const keep = notice.buttons!.flat().find((b) => b.text.includes("Keep"))!;
  expect((await chat.press(OWNER, keep.data)).accepted).toBe(true);
  await until("the active lesson", async () => (await lessons()).find((l: { text: string }) => l.text === lesson));
  expect((await turn("after", OWNER, G1, topic)).system.join("\n")).toContain(lesson);

  const beforeEvent = await events();
  expect((await chat.group(G1, MEMBER, "gauge-alert")).accepted).toBe(true);
  expect(await until("the keyword run", () => runOf(event.id))).toMatchObject({ trigger: "event", status: "acted" });
  expect(models.of("event").at(-1)!.toolResults).toHaveLength(3);
  expect(await events()).toEqual(beforeEvent);
  expect(await notices()).toHaveLength(1);
  expect(models.of("blocked")).toHaveLength(1);
  const stopped = await restarted.stop();
  if (!windows) expect(stopped).toBe(0);
  expect(models.ofKind("autonomous")).toHaveLength(1);
}, 120_000);
