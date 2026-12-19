import { expect, test } from "bun:test";
import { PluginPermissionError } from "@tgseek/sdk";
import { createTestHost } from "@tgseek/sdk/testing";
import plugin from "../src/index";

const TOKEN = "test-token-not-a-real-one";
const config = { deliverUrl: "https://bridge.example.com/deliver", tokenSecret: "bridge-token" };
const instance = async (http?: (request: Request) => Response | Promise<Response>) => {
  const host = await createTestHost(plugin);
  return host.channel({ config, secrets: { "bridge-token": TOKEN }, ...(http ? { http } : {}) });
};
const post = (channel: { ctx: { webhookPath: string } }, body: unknown, token = TOKEN) =>
  new Request(`https://console.example.com${channel.ctx.webhookPath}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("an authenticated message reaches the core as a normalized event", async () => {
  const channel = await instance();
  expect(channel.statuses).toEqual([{ state: "connected", webhook: "/webhooks/channel/test" }]);
  const response = await channel.adapter.handleWebhook!(post(channel, {
    chatId: "42", group: true, chatTitle: "Team", messageId: "m1", text: "@assistant what is on today?", sender: { id: "7", name: "Ada" },
  }));
  expect(response.status).toBe(200);
  expect(channel.events).toMatchObject([{
    type: "message",
    message: {
      instanceId: "test", chatId: "42", chatType: "group", chatTitle: "Team", messageId: "m1", kind: "text",
      text: "@assistant what is on today?", mentionsSelf: true, sender: { id: "7", name: "Ada", isBot: false },
    },
  }]);
});

test("a wrong token or a malformed body is refused before anything is delivered", async () => {
  const channel = await instance();
  const message = { chatId: "42", messageId: "m1", text: "hi", sender: { id: "7", name: "Ada" } };
  expect((await channel.adapter.handleWebhook!(post(channel, message, "guess"))).status).toBe(401);
  expect((await channel.adapter.handleWebhook!(post(channel, { ...message, chatId: "../42" }))).status).toBe(400);
  expect((await channel.adapter.handleWebhook!(new Request("https://console.example.com/x", { method: "GET" }))).status).toBe(405);
  expect(channel.events).toEqual([]);
});

test("a reply is posted to the platform with the token", async () => {
  const channel = await instance(() => Response.json({ id: "m2" }));
  expect(await channel.adapter.port.send("42", { format: "plain", text: "Two meetings." }, { replyTo: "m1" })).toBe("m2");
  const [request] = channel.requests;
  expect(request!.url).toBe("https://bridge.example.com/deliver");
  expect(request!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  expect(await request!.json()).toEqual({ chatId: "42", text: "Two meetings.", replyTo: "m1" });
});

test("a failed delivery is an error, and other hosts are out of reach", async () => {
  const failing = await instance(() => new Response("down", { status: 502 }));
  await expect(failing.adapter.port.send("42", { format: "plain", text: "x" })).rejects.toThrow("HTTP 502");

  const host = await createTestHost(plugin);
  const elsewhere = await host.channel({ config: { ...config, deliverUrl: "https://elsewhere.example.org/deliver" }, secrets: { "bridge-token": TOKEN } });
  await expect(elsewhere.adapter.port.send("42", { format: "plain", text: "x" })).rejects.toThrow(PluginPermissionError);
});

test("an instance without its secret does not start", async () => {
  const host = await createTestHost(plugin);
  await expect(host.channel({ config })).rejects.toThrow(PluginPermissionError);
});

test("FP-18 bridge rejects invalid IDs before dispatch", async () => {
  const channel = await instance();
  const send = async (id: string, chatId = "42") => channel.adapter.handleWebhook!(post(channel, {
    chatId, messageId: "1", text: "hi", sender: { id, name: "Ada" },
  }));
  expect((await send("Ada Lee")).status).toBe(400);
  expect((await send("Ada", "a:b")).status).toBe(400);
  expect(channel.events).toHaveLength(0);
  expect((await send("Ada@Lee", "a+b!")).status).toBe(200);
});
