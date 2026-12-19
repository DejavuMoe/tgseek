import { expect, test } from "bun:test";
import { PluginScopeError } from "@tgseek/sdk";
import { createTestHost, TEST_CHAT } from "@tgseek/sdk/testing";
import plugin from "../src/index";

const talk = async (host: Awaited<ReturnType<typeof createTestHost>>) => {
  await host.message({ text: "Shall we ship on Friday?", sender: { id: "1", name: "Alice" } });
  await host.message({ text: "Friday works for me", sender: { id: "2", name: "Bob" } });
  await host.message({ text: "I still need a review of the installer", sender: { id: "3", name: "Chen" } });
};

test("/recap sends the recent messages to the model and posts its summary", async () => {
  const host = await createTestHost(plugin, {
    enabledIn: [TEST_CHAT],
    llm: () => "- Shipping on Friday\n- Chen waits for a review of the installer",
  });
  await talk(host);
  expect(host.storage(TEST_CHAT).get("since")).toBe(3);

  const [reply] = await host.command("/recap");
  expect(reply?.markdown).toBe("**Recap** (3 new since the last one)\n\n- Shipping on Friday\n- Chen waits for a review of the installer");
  expect(host.llmCalls).toHaveLength(1);
  expect(host.llmCalls[0]).toMatchObject({ purpose: "recap", scopeKey: TEST_CHAT });
  expect(host.llmCalls[0]!.messages[0]!.content).toBe("Alice: Shall we ship on Friday?\nBob: Friday works for me\nChen: I still need a review of the installer");
  expect(host.llmUsed).toBeGreaterThan(0);
  expect(host.storage(TEST_CHAT).get("since")).toBe(0);
});

test("a short conversation costs no model call", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT] });
  await host.message({ text: "hello" });
  expect((await host.command("/recap"))[0]?.markdown).toBe("There is not enough to recap yet.");
  expect(host.llmCalls).toEqual([]);
});

test("a used-up budget is told to the caller", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT], llmBudget: 1000, llm: () => "- nothing" });
  await talk(host);
  host.llmUsed = 1000;
  expect((await host.command("/recap"))[0]?.markdown).toContain("budget for recaps is used up");
  expect(host.llmCalls).toEqual([]);
});

test("the plugin sees nothing where it is not switched on", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT] });
  await host.message({ scopeKey: "test:chat:2", text: "a message of another group" });
  expect(host.storage("test:chat:2").get("since")).toBeUndefined();
  await expect(host.command("/recap", { scopeKey: "test:chat:2" })).rejects.toThrow(PluginScopeError);
});

test("FP-17 recaps keep arrivals during generation and reject overlapping work", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT], llm: () => { started.resolve(); return finish.promise; } });
  await talk(host);
  const first = host.command("/recap");
  await started.promise;
  await host.message({ text: "later" });
  const second = host.command("/recap");
  finish.resolve("result");
  const replies = await first;
  expect((await second)[0]?.markdown).toContain("already running");
  expect(host.llmCalls).toHaveLength(1);
  expect(replies.some(reply => reply.markdown.includes("3 new"))).toBe(true);
  expect(host.storage(TEST_CHAT).get("since")).toBe(1);
});

test("FP-17 a refused reply keeps the counter", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT], llm: () => { host.disable(TEST_CHAT); return "summary"; } });
  await talk(host);
  await host.command("/recap");
  host.enable(TEST_CHAT);
  expect(host.storage(TEST_CHAT).get("since")).toBe(3);
});
