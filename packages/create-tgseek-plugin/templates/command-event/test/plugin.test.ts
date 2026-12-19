import { expect, test } from "bun:test";
import { createTestHost, TEST_CHAT, type CallOptions } from "@tgseek/sdk/testing";
import plugin from "../src/index";

const MOD = { caller: { id: "7", name: "Mod", capabilities: ["chat", "mod"] } } satisfies CallOptions;

test("a moderator sets the message and newcomers are greeted with it", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT] });
  const [saved] = await host.command("/welcome Hi {name}, read the rules!", MOD);
  expect(saved?.markdown).toBe("Welcome message saved.");

  const [greeting] = await host.member({ kind: "joined", user: { id: "42", name: "New_Person" } });
  // The name is escaped for Markdown.
  expect(greeting?.markdown).toBe("Hi New\\_Person, read the rules!");
  expect(greeting?.buttons).toEqual([[{ text: "👋 Wave", action: "wave", data: "42" }]]);

  const [wave] = await host.press(greeting!, "wave", { user: { id: "8", name: "Old Hand" } });
  expect(wave?.markdown).toBe("Old Hand waves 👋");
  // The newcomer pressing their own button says nothing.
  expect(await host.press(greeting!, "wave", { user: { id: "42", name: "New_Person" } })).toEqual([]);
});

test("without the capability the command is refused, and leaving members are ignored", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT] });
  const [refused] = await host.command("/welcome hello");
  expect(refused?.markdown).toContain("lacks the capability");
  expect(await host.member({ kind: "left" })).toEqual([]);
});

test("greetings can be switched off, and the default comes from the settings", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT], config: { defaultText: "Hello {name}" } });
  expect((await host.member({ kind: "joined" }))[0]?.markdown).toBe("Hello Tester");
  await host.command("/welcome off", MOD);
  expect(await host.member({ kind: "joined" })).toEqual([]);
  await host.command("/welcome default", MOD);
  expect((await host.member({ kind: "joined" }))[0]?.markdown).toBe("Hello Tester");
});

test("the plugin does nothing in a group it was not switched on for", async () => {
  const host = await createTestHost(plugin);
  expect(await host.member({ kind: "joined" })).toEqual([]);
});

test("FP-27 welcome and preview treat replacement patterns literally", async () => {
  const host = await createTestHost(plugin, { enabledIn: [TEST_CHAT], config: { defaultText: "Hi {name}!" } });
  const user = { id: "7", name: "$& $$ $'" };
  const expected = "Hi " + user.name + "!";
  const [message] = await host.command("/welcome", { caller: { ...user, capabilities: ["mod"] } });
  expect((await host.member({ kind: "joined", user }))[0]?.markdown).toBe(expected);
  expect((await host.press(message!, "preview", { user }))[0]?.markdown).toBe(expected);
});
