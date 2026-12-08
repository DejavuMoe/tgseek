import { describe, expect, test } from "bun:test";
import type { ChannelModeration } from "../src/channels/types";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, makePort, makeServices, silentLog, toolCtx } from "./helpers";

describe("mod_pin_message", () => {
  function setup(opts: { withUnpinAll?: boolean } = {}) {
    const repos = freshRepos();
    const calls: Array<{ fn: string; args: unknown[] }> = [];
    const fake = new FakeChannel();
    const mod = fake.port.moderation as ChannelModeration & {
      pin?: ChannelModeration["pin"];
      unpin?: ChannelModeration["unpin"];
      unpinAll?: ChannelModeration["unpinAll"];
    };
    mod.pin = async (chatId, messageId, silent) => { calls.push({ fn: "pin", args: [chatId, messageId, silent] }); };
    mod.unpin = async (chatId, messageId) => { calls.push({ fn: "unpin", args: [chatId, messageId] }); };
    if (opts.withUnpinAll !== false) {
      mod.unpinAll = async (chatId) => { calls.push({ fn: "unpinAll", args: [chatId] }); };
    }
    const { port } = makePort(repos, fake);
    const services = makeServices(repos, port);
    const executor = createToolExecutor(silentLog);
    const run = (ctx: ToolContext, args: Record<string, unknown>) =>
      executor.execute({ id: "p1", name: "mod_pin_message", argumentsJson: JSON.stringify(args) }, ctx);
    return { calls, executor, services, run };
  }

  test("hidden from plain chat users and available to moderators", () => {
    const s = setup();
    expect(s.executor.visibleNames(toolCtx(s.services, { callerId: "5", caps: ["chat"], scopeKey: GROUP_SCOPE }))).not.toContain("mod_pin_message");
    expect(s.executor.visibleNames(toolCtx(s.services, { callerId: "5", caps: ["chat", "mod"], scopeKey: GROUP_SCOPE }))).toContain("mod_pin_message");
  });

  test("pins using replyToMessageId, unpins specific or latest, and unpins all", async () => {
    const s = setup();
    const baseCtx = toolCtx(s.services, { callerId: "5", caps: ["chat", "mod"], scopeKey: GROUP_SCOPE });
    const r1 = await s.run({ ...baseCtx, turn: { replyToMessageId: "777" } }, { action: "pin" });
    expect(r1.isError).toBe(false);
    const r2 = await s.run(baseCtx, { action: "unpin", message_id: "777" });
    expect(r2.isError).toBe(false);
    const r3 = await s.run(baseCtx, { action: "unpin" });
    expect(r3.isError).toBe(false);
    const r4 = await s.run(baseCtx, { action: "unpin_all" });
    expect(r4.isError).toBe(false);
    expect(s.calls).toEqual([
      { fn: "pin", args: [GROUP_ID, "777", true] },
      { fn: "unpin", args: [GROUP_ID, "777"] },
      { fn: "unpin", args: [GROUP_ID, undefined] },
      { fn: "unpinAll", args: [GROUP_ID] },
    ]);
  });

  test("returns clear error when channel does not support unpinAll or pin lacks message_id", async () => {
    const s = setup({ withUnpinAll: false });
    const baseCtx = toolCtx(s.services, { callerId: "5", caps: ["chat", "mod"], scopeKey: GROUP_SCOPE });
    const noId = await s.run(baseCtx, { action: "pin" });
    expect(noId.isError).toBe(true);
    const noAll = await s.run(baseCtx, { action: "unpin_all" });
    expect(noAll.isError).toBe(true);
  });
});
