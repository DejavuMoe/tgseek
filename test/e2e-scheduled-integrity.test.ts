import { afterAll, expect, test } from "bun:test";
import { enc, G1, G1_SCOPE, G2, G2_SCOPE, INSTANCE, MEMBER, OWNER, setupLoopback, until, type Step } from "./e2e-loopback";

// DU-115: scheduled-run integrity through the real process, the loopback channel and a scripted model.
// An owner's job runs in the owner's private chat (sandbox files) and posts to a group; a required file read
// decides whether a run is done; a run that failed posts nothing and tells the owner privately; changing only the
// destination keeps the job's tools; a member cannot post a job's result elsewhere; a chat reply that says a tool
// is missing while the owner has it is sent back once.

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const OWNER_DM = `${INSTANCE}:dm:${OWNER.userId}`;
const FILE = "notes/collected.md";
const DENIAL = "I don't have a file tool in this conversation, so I cannot read that file.";

test("scheduled-run integrity: where a job runs and posts, required tools, true outcomes, private notices, denial correction", async () => {
  const scripts: Record<string, Step[]> = {
    write: [{ tool: "sandbox_write_file", args: { path: FILE, content: "- story-alpha\n- story-beta\n" } }],
    create: [{
      tool: "job_manage",
      args: {
        action: "create", kind: "agent", title: "Morning brief", cron: "20 7 * * *",
        instruction: "[[e2e:brief]] Read notes/collected.md and write a short brief of it.",
        runIn: "here", target: G1, requires: [{ tool: "sandbox_read_file", args: { path: FILE } }],
      },
    }],
    brief: [{ tool: "sandbox_read_file", args: { path: FILE } }],
    "create-broken": [{
      tool: "job_manage",
      args: {
        action: "create", kind: "agent", title: "Broken brief", cron: "30 7 * * *",
        instruction: "[[e2e:broken]] Read notes/missing.md and write a short brief of it.",
        runIn: "here", target: G1, requires: [{ tool: "sandbox_read_file", args: { path: "notes/missing.md" } }],
      },
    }],
    broken: [{ tool: "sandbox_read_file", args: { path: "notes/missing.md" } }],
    "member-create": [{
      tool: "job_manage",
      args: { action: "create", kind: "agent", title: "Member post", cron: "0 9 * * *", instruction: "Say hello.", target: G1 },
    }],
    deny: [{ tool: "sandbox_read_file", args: { path: FILE } }],
  };
  const { models, admin, chat } = await setupLoopback(cleanups, scripts, {
    respond(request) {
      // The first answer of the "deny" turn claims a missing tool; the turn's correction note brings the script back.
      if (request.marker === "deny" && request.step === 0 && !request.conversation.includes("[system check]")) return DENIAL;
    },
  });
  await admin.ok("PUT", "/api/settings", { sandboxMode: "owner_anywhere", defaultLocale: "en" });
  await chat.dm(OWNER, "hello");
  await chat.delivered(OWNER.userId, "plain-ok");
  await admin.ok("PUT", `/api/chats/${enc(OWNER_DM)}/conversation`, { streaming: "off", locale: "en" });

  const turn = async (marker: string, who = OWNER, group = "") => {
    const message = `[[e2e:${marker}]] go`;
    const sent = group ? await chat.group(group, who, message, true) : await chat.dm(who, message);
    expect(sent.accepted).toBe(true);
    await chat.delivered(group || who.userId, `e2e-final:${marker}`);
    return models.of(marker).at(-1)!;
  };
  const jobs = async () => (await admin.ok("GET", "/api/jobs")).jobs as Array<Record<string, any>>;
  const jobNamed = async (title: string) => (await jobs()).find((job) => job.title === title)!;
  const runs = async (id: string) => (await admin.ok("GET", `/api/jobs/${id}/runs`)).runs as Array<Record<string, any>>;
  const runNow = async (id: string, count: number) => {
    expect((await admin.call("POST", `/api/jobs/${id}/run`, {})).status).toBe(202);
    return until(`run ${count} of ${id}`, async () => {
      const list = await runs(id);
      return list.length >= count && list[0]!.finishedAt ? list[0] : undefined;
    }, 30_000);
  };
  const texts = async (chatId: string) => (await chat.texts(chatId)).join("\n");

  // ---- Matrix A: runs in the owner's private chat, posts to a group --------------------------------------------
  expect(JSON.parse((await turn("write")).toolResults[0]!)).toMatchObject({ path: FILE });
  const created = (await turn("create")).toolResults[0]!;
  expect(created).not.toContain("\"error\"");
  const brief = await jobNamed("Morning brief");
  expect(brief).toMatchObject({ scopeKey: OWNER_DM, deliveryScopeKey: G1_SCOPE, requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] });
  // The job keeps the tools of the private chat it runs in: the sandbox file tools are there.
  expect(brief.allowedTools).toContain("sandbox_read_file");
  expect(brief.allowedTools).not.toContain("job_manage");
  const toolsBefore = [...brief.allowedTools].sort();

  const first = await runNow(brief.id, 1);
  expect(first).toMatchObject({ status: "success", outcome: "done" });
  expect(first.detail).toMatchObject({ executionScopeKey: OWNER_DM, deliveryScopeKey: G1_SCOPE, delivery: "sent" });
  expect(first.audit).toMatchObject({ runKind: "job", executionScope: OWNER_DM, deliveryScope: G1_SCOPE, calls: [{ name: "sandbox_read_file", status: "ok" }] });
  expect(first.audit.verdict).toMatchObject({ status: "success", outcome: "done" });
  // The run's request had the job prompt that names both places and the file's content as a tool result.
  const runRequest = models.of("brief").at(-1)!;
  expect(runRequest.system.join("\n")).toContain("Your final reply is posted as it is to");
  expect(runRequest.toolResults.join("\n")).toContain("story-alpha");
  // Posted to the group only, once; nothing about the run reached the owner's private chat.
  expect((await chat.texts(G1)).filter((text) => text.includes("e2e-final:brief"))).toHaveLength(1);
  expect(await texts(OWNER.userId)).not.toContain("e2e-final:brief");
  // The record keeps names and codes, never the file's content.
  expect(JSON.stringify(first.audit)).not.toContain("story-alpha");

  // ---- Matrix A: changing only the destination keeps the tools ------------------------------------------------
  await admin.ok("PATCH", `/api/jobs/${brief.id}`, { deliveryScopeKey: G2_SCOPE });
  const moved = await jobNamed("Morning brief");
  expect(moved).toMatchObject({ scopeKey: OWNER_DM, deliveryScopeKey: G2_SCOPE });
  expect([...moved.allowedTools].sort()).toEqual(toolsBefore);
  const second = await runNow(brief.id, 2);
  expect(second).toMatchObject({ status: "success", outcome: "done" });
  await chat.delivered(G2, "e2e-final:brief");
  expect((await chat.texts(G1)).filter((text) => text.includes("e2e-final:brief"))).toHaveLength(1);

  // ---- Matrix B: a required read that fails ends the run as failed, posts nothing, tells the owner ------------
  await turn("create-broken");
  const broken = await jobNamed("Broken brief");
  const failed = await runNow(broken.id, 1);
  expect(failed).toMatchObject({ status: "failed", outcome: "required_step_failed" });
  expect(failed.detail).toMatchObject({ delivery: "none", notice: "sent", noticeScopeKey: OWNER_DM });
  expect(failed.audit.calls).toEqual([{ name: "sandbox_read_file", status: "error", ms: expect.any(Number) }]);
  expect(await texts(G1)).not.toContain("e2e-final:broken");
  const notice = await chat.delivered(OWNER.userId, "Broken brief");
  expect(notice).toContain(broken.id);
  // The second failure of the streak sends no further notice.
  const noticesBefore = (await chat.texts(OWNER.userId)).filter((text) => text.includes("Broken brief")).length;
  const again = await runNow(broken.id, 2);
  expect(again).toMatchObject({ status: "failed", outcome: "required_step_failed" });
  expect(again.detail).toMatchObject({ notice: "suppressed" });
  expect((await chat.texts(OWNER.userId)).filter((text) => text.includes("Broken brief"))).toHaveLength(noticesBefore);
  expect((await jobNamed("Broken brief")).lastRun).toMatchObject({ status: "failed", outcome: "required_step_failed" });

  // ---- Review: read-only, the findings name the failed last run ----------------------------------------------
  const review = await admin.ok("GET", `/api/jobs/${broken.id}/review`);
  expect(JSON.stringify(review)).toContain("last_run_failed");
  expect((await jobNamed("Broken brief")).allowedTools).toEqual(broken.allowedTools);

  // ---- Matrix A: a member cannot post a job's result in another conversation ---------------------------------
  await admin.ok("PUT", "/api/acl", { scopeKey: G2_SCOPE, subject: MEMBER.userId, capabilities: ["chat", "task"] });
  const before = (await jobs()).length;
  const refused = (await turn("member-create", MEMBER, G2)).toolResults[0]!;
  expect(refused.toLowerCase()).toMatch(/owner/);
  expect((await jobs()).length).toBe(before);

  // ---- Matrix C: a reply that says a tool is missing, while the owner has it, goes back once ------------------
  const deny = await turn("deny");
  expect(deny.toolResults.join("\n")).toContain("story-alpha");
  const denyRequests = models.of("deny");
  expect(denyRequests.filter((r) => r.conversation.includes("[system check]")).length).toBeGreaterThan(0);
  const { turns } = await admin.ok("GET", `/api/sessions?scope=${enc(OWNER_DM)}&limit=10`);
  const audited = (turns as Array<{ toolAudit: any }>).map((t) => t.toolAudit).find((a) => a?.correction);
  expect(audited.correction.tools).toContain("sandbox_read_file");
  expect(audited.calls).toEqual(expect.arrayContaining([expect.objectContaining({ name: "sandbox_read_file", status: "ok" })]));
  // An ordinary turn makes no extra call: one model request, no correction.
  const plainCount = models.requests.filter((r) => r.kind === "chat").length;
  await chat.dm(OWNER, "[[e2e:plain]] hello again");
  await chat.delivered(OWNER.userId, "e2e-final:plain");
  expect(models.requests.filter((r) => r.kind === "chat").length).toBe(plainCount + 1);
}, 180_000);
