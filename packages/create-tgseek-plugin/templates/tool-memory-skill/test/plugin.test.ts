import { expect, test } from "bun:test";
import { PluginScopeError } from "@tgseek/sdk";
import { createTestHost, TEST_CHAT } from "@tgseek/sdk/testing";
import plugin from "../src/index";

test("a decision is saved to the memory of its own conversation and found again", async () => {
  // A plugin that uses memory is on nowhere until it is switched on.
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT] });
  expect(await host.callTool("decision_record", { decision: "Releases go out on Tuesdays" })).toEqual({ status: "saved" });
  expect(host.memories(TEST_CHAT)).toMatchObject([{ fact: "Decision: Releases go out on Tuesdays", category: "event", source: "plugin:decision-log" }]);
  expect(await host.callTool("decision_find", { topic: "releases" })).toMatchObject({ decisions: [{ decision: "Releases go out on Tuesdays" }] });
  // Facts other people saved are not decisions.
  host.seedMemory(TEST_CHAT, "The releases channel is #ship");
  expect(await host.callTool("decision_find", { topic: "releases" })).toMatchObject({ decisions: [{ decision: "Releases go out on Tuesdays" }] });
});

test("another conversation is out of reach", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT] });
  await expect(host.callTool("decision_record", { decision: "Something for the other group" }, { scopeKey: "test:chat:2" })).rejects.toThrow(PluginScopeError);
  expect(host.memories("test:chat:2")).toEqual([]);
});

test("with review switched on, a decision waits for the operator", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT], memoryMode: "confirm" });
  expect(await host.callTool("decision_record", { decision: "Stand-up moves to ten" })).toEqual({ status: "pending" });
  expect(host.memories(TEST_CHAT)).toEqual([]);
});

test("the plugin ships its guide as a skill", async () => {
  const host = await createTestHost(plugin);
  expect(host.skills).toMatchObject([{ id: "guide", name: "Decision log" }]);
  expect(host.skills[0]!.content).toContain("decision_record");
});
