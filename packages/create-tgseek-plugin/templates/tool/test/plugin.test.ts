import { expect, test } from "bun:test";
import { PluginToolError } from "@tgseek/sdk";
import { createTestHost, TEST_CHAT, type CallOptions } from "@tgseek/sdk/testing";
import plugin from "../src/index";

test("notes are kept per conversation and capped by the setting", async () => {
  const host = await createTestHost(plugin, { config: { maxNotes: 2 } });
  await host.callTool("notes_add", { text: "buy milk" });
  await host.callTool("notes_add", { text: "call the bank" });
  expect(await host.callTool("notes_add", { text: "water the plants" })).toEqual({ saved: true, total: 2 });
  expect(await host.callTool("notes_list")).toMatchObject({ total: 2, notes: [{ text: "water the plants" }, { text: "call the bank" }] });
  // Another conversation has its own notes.
  expect(await host.callTool("notes_list", {}, { scopeKey: "test:chat:2" })).toEqual({ total: 0, notes: [] });
  expect(host.storage(TEST_CHAT).keys()).toEqual(["notes"]);
});

test("only a moderator clears the notes", async () => {
  const host = await createTestHost(plugin);
  await host.callTool("notes_add", { text: "one" });
  await expect(host.callTool("notes_clear", { confirm: true })).rejects.toThrow(PluginToolError);
  const moderator = { caller: { capabilities: ["chat", "mod"] } } satisfies CallOptions;
  expect(await host.callTool("notes_clear", { confirm: true }, moderator)).toEqual({ cleared: true });
  await expect(host.callTool("notes_clear", { confirm: true }, moderator)).rejects.toThrow("no notes yet");
});

test("FP-16 long notes stay within the UTF-8 storage budget", async () => {
  const host = await createTestHost(plugin);
  let result;
  for (let i = 0; i < 50; i++) result = await host.callTool("notes_add", { text: "字".repeat(498) + i });
  const kept = host.storage(TEST_CHAT).get<string[]>("notes")!;
  expect(new TextEncoder().encode(JSON.stringify(kept)).length).toBeLessThanOrEqual(56000);
  expect(kept.at(-1)).toMatchObject({ text: "字".repeat(498) + "49" });
  expect(result).toEqual({ saved: true, total: kept.length });
});
