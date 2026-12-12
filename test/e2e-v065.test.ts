import { afterAll, expect, test } from "bun:test";
import { CHAT_MODEL, G1, G1_SCOPE, G2, MEMBER, OWNER, enc, setupLoopback, type Step } from "./e2e-loopback";

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

// One process, two groups on the same instance and the actual console and channel APIs.
test("v0.6.5: routing, keys, prefix, tool loading, delegation and a localized budget stop", async () => {
  const scripts: Record<string, Step[]> = {
    permissions: [{ tool: "acl_list", args: {} }],
    remind: [{ tool: "self_remind", args: { text: "stand up", delayMinutes: 60 } }],
  };
  const alternate = "group-model";
  const { models, app, admin, chat } = await setupLoopback(cleanups, scripts, { alternate, rotateOn: "rotate" });
  const turn = async (marker: string, speaker = OWNER, group = G1) => {
    const event = await chat.group(group, speaker, `[[e2e:${marker}]]`, true);
    expect(event.accepted).toBe(true);
    await chat.delivered(group, `e2e-final:${marker}`);
    return models.of(marker);
  };

  await admin.ok("PUT", `/api/chats/${enc(G1_SCOPE)}/conversation`, {
    modelOverride: { providerId: "mock", modelId: alternate }, selfRemind: true,
  });
  const rotated = await turn("rotate");
  expect(rotated.map((r) => r.key)).toEqual(["primary", "alternate"]);
  expect(rotated.map((r) => r.model)).toEqual([alternate, alternate]);
  const [again] = await turn("repeat");
  expect(again!.key).toBe("alternate");
  expect(again!.system[0]!.length).toBeGreaterThan(100);
  expect(again!.system[0]).toBe(rotated[1]!.system[0]);
  expect((await turn("other", OWNER, G2))[0]!.model).toBe(CHAT_MODEL);

  const list = await turn("permissions");
  expect(list[0]!.attached).toContain("tool_load");
  expect(list[0]!.attached).not.toContain("acl_list");
  expect(list[0]!.toolNames).toContain("acl_list");
  expect(list[1]!.attached).toContain("acl_list");
  expect(list.at(-1)!.toolResults).toHaveLength(1);

  const reminder = await turn("remind", MEMBER);
  expect(reminder[0]!.toolNames).not.toContain("mod_delete_batch");
  expect(JSON.parse(reminder.at(-1)!.toolResults[0]!)).toMatchObject({ action: "reminder_set", waiting: 1 });

  await admin.ok("PUT", "/api/acl", {
    scopeKey: G1_SCOPE, subject: MEMBER.userId, capabilities: ["mod"],
    limits: { mod: { only: ["mod_delete_batch"], deleteWindowMin: 15 } },
  });
  const recent = await chat.group(G1, { userId: "9010", name: "Other" }, "a recent message");
  scripts.remove = [{ tool: "mod_delete_batch", args: { msgIds: [recent.seq, "unknown"] } }];
  const removal = await turn("remove", MEMBER);
  expect(removal[0]!.toolNames).toContain("mod_delete_batch");
  expect(removal[0]!.toolNames).not.toContain("mod_kick_ban");
  expect(JSON.parse(removal.at(-1)!.toolResults[0]!)).toMatchObject({
    submittedForDeletion: 1, skippedOutsideGrantWindow: 1, grantWindowMinutes: 15,
  });
  expect((await chat.outbox()).filter((e) => e.kind === "delete").map((e) => e.id)).toEqual([recent.seq]);

  await admin.ok("PUT", "/api/settings", { budgetMemberDailyTokens: 1 });
  expect((await chat.group(G1, MEMBER, "[[e2e:over]]", true)).accepted).toBe(true);
  await chat.delivered(G1, "Today's usage allowance is used up.");
  expect((await turn("exempt"))[0]!.model).toBe(alternate);
  expect(models.of("over")).toHaveLength(0);

  const exit = await app.stop();
  if (process.platform !== "win32") {
    expect(exit).toBe(0);
    expect(app.output().includes("shutdown complete")).toBe(true);
  }
}, 120_000);
