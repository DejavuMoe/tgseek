import { describe, expect, test } from "bun:test";
import { registerSecret } from "../src/logger";
import { HIDDEN, PrivacyGuard } from "../src/privacy";
import { scopeForChat } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog, richText } from "./helpers";

const SERVER_V4 = "203.0.113.45";
const SERVER_V6 = "2a01:4f8:c17:1234::1";

function guard(): PrivacyGuard {
  const g = new PrivacyGuard({ ownerId: OWNER_ID, log: silentLog });
  g.add(SERVER_V4);
  g.add(SERVER_V6);
  g.add("vps.example.org");
  return g;
}

describe("privacy guard (§6.5)", () => {
  test("hides the server's IPv4 address, including common obfuscations", () => {
    const g = guard();
    for (const text of [
      `服务器是 ${SERVER_V4}`,
      `ip=${SERVER_V4}.`,
      "203[.]0[.]113[.]45",
      "203。0。113。45",
      "203 . 0 . 113 . 45",
      "203(dot)0(dot)113(dot)45",
      "http://203.0.113.45:8080/x",
      "::ffff:203.0.113.45",
    ]) {
      expect(g.hideServerDetails(text)).not.toMatch(/45(?!\d)/);
      expect(g.hideServerDetails(text)).toContain(HIDDEN);
    }
    // Neighbours and longer numbers stay.
    for (const text of ["203.0.113.4", "203.0.113.450", "1203.0.113.45", "版本 203.0.113.46", "8.8.8.8"]) {
      expect(g.hideServerDetails(text)).toBe(text);
    }
  });

  test("hides the server's IPv6 /64 in any spelling", () => {
    const g = guard();
    for (const text of [
      SERVER_V6,
      "2A01:4F8:C17:1234::1",
      "2a01:04f8:0c17:1234:0000:0000:0000:0001",
      "2a01:4f8:c17:1234::dead:beef",
      "address:2a01:4f8:c17:1234::1.",
    ]) {
      const out = g.hideServerDetails(text);
      expect(out).toContain(HIDDEN);
      expect(out).not.toMatch(/1234/);
    }
    expect(g.hideServerDetails("[2a01:4f8:c17:1234::1]:443")).toBe(`[${HIDDEN}]:443`);
    for (const text of ["2a01:4f8:c17:9999::1", "12:30:45", "fe80::1", "::1", "a:b:c"]) {
      expect(g.hideServerDetails(text)).toBe(text);
    }
  });

  test("link-local and short values are not registered", () => {
    const g = new PrivacyGuard({ ownerId: OWNER_ID, log: silentLog });
    expect(g.add("fe80::1234")).toBe(false);
    expect(g.add("abc")).toBe(false);
    expect(g.add(" vps.example.org ")).toBe(true);
    expect(g.add("VPS.example.org")).toBe(false);
    expect(g.size).toBe(1);
    expect(g.hideServerDetails("登录 VPS.Example.ORG 看看")).toBe(`登录 ${HIDDEN} 看看`);
  });

  test("secrets are masked everywhere; server details only outside the owner's chat", () => {
    const g = guard();
    registerSecret("tok-very-secret-value-42");
    const text = `ip ${SERVER_V4} key tok-very-secret-value-42 sk-abcdefghijklmnop`;
    expect(g.forChat(OWNER_ID, text)).toBe(`ip ${SERVER_V4} key ${HIDDEN} ${HIDDEN}`);
    expect(g.forChat(GROUP_ID, text)).toBe(`ip ${HIDDEN} key ${HIDDEN} ${HIDDEN}`);
    expect(g.forChat(4242, text)).toBe(`ip ${HIDDEN} key ${HIDDEN} ${HIDDEN}`); // someone else's private chat
    expect(g.forModel(text, true)).toBe(`ip ${SERVER_V4} key ${HIDDEN} ${HIDDEN}`);
    expect(g.forModel(text, false)).toBe(`ip ${HIDDEN} key ${HIDDEN} ${HIDDEN}`);
  });

  test("detects public egress addresses directly, bypassing proxies", async () => {
    const inits: RequestInit[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      inits.push(init);
      if (url.includes("[")) throw new Error("no IPv6 route");
      return new Response("fl=1\nip=198.51.100.200\nwarp=off\n");
    }) as unknown as typeof fetch;
    const g = new PrivacyGuard({ ownerId: OWNER_ID, log: silentLog, detectPublicIp: true, fetchImpl });
    await g.start();
    g.stop();
    expect(inits).toHaveLength(2);
    expect(inits.every((i) => (i as { proxy?: unknown }).proxy === false)).toBe(true);
    expect(g.forChat(GROUP_ID, "我的 IP 是 198.51.100.200")).toBe(`我的 IP 是 ${HIDDEN}`);
  });

  test("the send gateway scrubs messages to public chats", async () => {
    const repos = freshRepos();
    const g = guard();
    const { fake } = makePort(repos);
    const { TelegramActionPort } = await import("../src/bot/action-port");
    const port = new TelegramActionPort(fake.api, repos, silentLog, () => ({ id: 999, name: "b", username: "b" }), g);
    await port.sendHtml(GROUP_ID, `<b>服务器</b> ${SERVER_V4}`);
    await port.sendPlain(GROUP_ID, `登录 vps.example.org`);
    await port.sendHtml(OWNER_ID, `<b>服务器</b> ${SERVER_V4}`);
    await port.editHtml(GROUP_ID, 1, `改成 ${SERVER_V6}`);
    const texts = fake.calls.map((c) => richText(c.args[c.method === "editMessageText" ? 2 : 1]));
    expect(texts).toEqual([`<b>服务器</b> ${HIDDEN}`, `登录 ${HIDDEN}`, `<b>服务器</b> ${SERVER_V4}`, `改成 ${HIDDEN}`]);
    // The stored copy (later context for the model) is scrubbed too.
    expect(repos.db.query<{ content: string }, []>("SELECT content FROM messages WHERE chat_id = -100123 ORDER BY msg_id").all().map((r) => r.content)).not.toContain(
      `<b>服务器</b> ${SERVER_V4}`,
    );
  });

  test("tool results are scrubbed before the model sees them, except in the owner's chat", async () => {
    const repos = freshRepos();
    const { port } = makePort(repos);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { privacy: guard() });
    const ctx = (chat: Parameters<typeof scopeForChat>[0], callerId: number): ToolContext => ({
      caller: { id: callerId, displayName: "u", caps: new Set(["chat"]), isOwner: callerId === OWNER_ID },
      scope: scopeForChat(chat),
      chatTitle: "",
      isOwnerDm: chat.type === "private" && callerId === OWNER_ID,
      services,
      log: silentLog,
    });
    const group = ctx({ id: GROUP_ID, type: "supergroup" }, 7);
    const save = await executor.execute({ id: "1", name: "memory_save", argumentsJson: JSON.stringify({ fact: `机房在 ${SERVER_V4}` }) }, group);
    expect(save.isError).toBe(false);
    const found = await executor.execute({ id: "2", name: "memory_search", argumentsJson: JSON.stringify({ keyword: "机房" }) }, group);
    expect(found.content).toContain(HIDDEN);
    expect(found.content).not.toContain(SERVER_V4);

    const dm = ctx({ id: OWNER_ID, type: "private" }, OWNER_ID);
    await executor.execute({ id: "3", name: "memory_save", argumentsJson: JSON.stringify({ fact: `机房在 ${SERVER_V4}` }) }, dm);
    const own = await executor.execute({ id: "4", name: "memory_search", argumentsJson: JSON.stringify({ keyword: "机房" }) }, dm);
    expect(own.content).toContain(SERVER_V4);
  });
});
