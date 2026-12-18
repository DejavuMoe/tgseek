import { describe, expect, test } from "bun:test";
import { registerSecret } from "../src/logger";
import { hiddenMarker, PrivacyGuard } from "../src/privacy";
import { createToolExecutor } from "../src/tools";
import { dmScope, freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_DM, silentLog, toolCtx } from "./helpers";

const SERVER_V4 = "203.0.113.45";
const SERVER_V6 = "2a01:4f8:c17:1234::1";

/** Only the owner's own direct chat may see server details. */
const options = { isOwnerDm: (scopeKey: string) => scopeKey === OWNER_DM, log: silentLog, detectPublicIp: false };

function guard(): PrivacyGuard {
  const g = new PrivacyGuard(options);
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
      expect(g.hideServerDetails(text)).toContain(hiddenMarker());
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
      expect(out).toContain(hiddenMarker());
      expect(out).not.toMatch(/1234/);
    }
    expect(g.hideServerDetails("[2a01:4f8:c17:1234::1]:443")).toBe(`[${hiddenMarker()}]:443`);
    for (const text of ["2a01:4f8:c17:9999::1", "12:30:45", "fe80::1", "::1", "a:b:c"]) {
      expect(g.hideServerDetails(text)).toBe(text);
    }
  });

  test("link-local and short values are not registered", () => {
    const g = new PrivacyGuard(options);
    expect(g.add("fe80::1234")).toBe(false);
    expect(g.add("abc")).toBe(false);
    expect(g.add(" vps.example.org ")).toBe(true);
    expect(g.add("VPS.example.org")).toBe(false);
    expect(g.size).toBe(1);
    expect(g.hideServerDetails("登录 VPS.Example.ORG 看看")).toBe(`登录 ${hiddenMarker()} 看看`);
  });

  test("secrets are masked everywhere; server details only outside the owner's chat", () => {
    const g = guard();
    registerSecret("tok-very-secret-value-42");
    const text = `ip ${SERVER_V4} key tok-very-secret-value-42 sk-abcdefghijklmnop`;
    expect(g.forChat(OWNER_DM, text)).toBe(`ip ${SERVER_V4} key ${hiddenMarker()} ${hiddenMarker()}`);
    expect(g.forChat(GROUP_SCOPE, text)).toBe(`ip ${hiddenMarker()} key ${hiddenMarker()} ${hiddenMarker()}`);
    expect(g.forChat(dmScope("4242"), text)).toBe(`ip ${hiddenMarker()} key ${hiddenMarker()} ${hiddenMarker()}`); // someone else's private chat
    // The same user id on another channel instance is somebody else.
    expect(g.forChat(dmScope("1000", "other"), text)).toBe(`ip ${hiddenMarker()} key ${hiddenMarker()} ${hiddenMarker()}`);
    expect(g.forModel(text, true)).toBe(`ip ${SERVER_V4} key ${hiddenMarker()} ${hiddenMarker()}`);
    expect(g.forModel(text, false)).toBe(`ip ${hiddenMarker()} key ${hiddenMarker()} ${hiddenMarker()}`);
  });

  test("detects public egress addresses directly, bypassing proxies", async () => {
    const inits: RequestInit[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      inits.push(init);
      if (url.includes("[")) throw new Error("no IPv6 route");
      return new Response("fl=1\nip=198.51.100.200\nwarp=off\n");
    }) as unknown as typeof fetch;
    const g = new PrivacyGuard({ ...options, detectPublicIp: true, fetchImpl });
    await g.start();
    g.stop();
    expect(inits).toHaveLength(2);
    expect(inits.every((i) => (i as { proxy?: unknown }).proxy === false)).toBe(true);
    expect(g.forChat(GROUP_SCOPE, "我的 IP 是 198.51.100.200")).toBe(`我的 IP 是 ${hiddenMarker()}`);
  });

  test("the send gateway scrubs messages to public chats", async () => {
    const repos = freshRepos();
    const g = guard();
    const { port, fake } = makePort(repos, undefined, g);
    await port.sendHtml(GROUP_SCOPE, `<b>服务器</b> ${SERVER_V4}`);
    await port.sendPlain(GROUP_SCOPE, `登录 vps.example.org`);
    await port.sendHtml(OWNER_DM, `<b>服务器</b> ${SERVER_V4}`);
    await port.editHtml(GROUP_SCOPE, "1", `改成 ${SERVER_V6}`);
    const texts = fake.calls.map((c) => (c.args[c.method === "edit" ? 2 : 1] as { text: string }).text);
    expect(texts).toEqual([`<b>服务器</b> ${hiddenMarker()}`, `登录 ${hiddenMarker()}`, `<b>服务器</b> ${SERVER_V4}`, `改成 ${hiddenMarker()}`]);
    // The stored copy (later context for the model) is scrubbed too.
    const stored = repos.db.query<{ content: string }, [string]>("SELECT content FROM messages WHERE scope_key = ? ORDER BY message_id").all(GROUP_SCOPE);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.map((r) => r.content).join("\n")).not.toContain(SERVER_V4);
  });

  test("tool results are scrubbed before the model sees them, except in the owner's chat", async () => {
    const repos = freshRepos();
    const { port } = makePort(repos);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { privacy: guard() });
    const group = toolCtx(services, { callerId: "7", scopeKey: GROUP_SCOPE, caps: ["chat"] });
    const save = await executor.execute({ id: "1", name: "memory_save", argumentsJson: JSON.stringify({ fact: `机房在 ${SERVER_V4}` }) }, group);
    expect(save.isError).toBe(false);
    const found = await executor.execute({ id: "2", name: "memory_search", argumentsJson: JSON.stringify({ keyword: "机房" }) }, group);
    expect(found.content).toContain(hiddenMarker());
    expect(found.content).not.toContain(SERVER_V4);

    const dm = toolCtx(services, { caps: ["chat"] });
    await executor.execute({ id: "3", name: "memory_save", argumentsJson: JSON.stringify({ fact: `机房在 ${SERVER_V4}` }) }, dm);
    const own = await executor.execute({ id: "4", name: "memory_search", argumentsJson: JSON.stringify({ keyword: "机房" }) }, dm);
    expect(own.content).toContain(SERVER_V4);
  });
});

describe("a text that is still being written", () => {
  test("shows nothing that may be the beginning of a protected value", () => {
    registerSecret("s3cr3t! pass$word");
    const g = guard();
    g.add("Acme Internal");
    // A registered secret with characters no word has: its first half is held back, the whole is the scrub's to hide.
    expect(g.settled("the key is s3cr3t! pa")).toBe("the key is ");
    expect(g.settled("the key is s3")).toBe("the key is ");
    expect(g.settled("the key is s3cr3t! pass$word. ")).toBe("the key is s3cr3t! pass$word. ");
    expect(g.forChat(GROUP_SCOPE, "the key is s3cr3t! pass$word. ")).not.toContain("pass$word");
    // A configured literal, whatever its case.
    expect(g.settled("we work at ACME Int")).toBe("we work at ");
    expect(g.settled("hosted on vps.exam")).toBe("hosted on ");
    // A character whose lower-case form is longer only holds back the end a literal could reach.
    expect(g.settled(`${"A long sentence that is safely in the past. ".repeat(3)}\u0130stanbul`)).toStartWith("A long sentence that is safely in the past. A long");
    // An address written with separators.
    expect(g.settled("it is 203 . 0 . 11")).toBe("it is ");
    expect(g.settled("it is 203。0。")).toBe("it is ");
    expect(g.settled("it is 203 dot 0 dot")).toBe("it is ");
    // Ordinary text is shown as it comes; a number only waits for what follows it. (The texts end in a
    // space: any letter may be the first of some secret registered elsewhere in this test run.)
    expect(g.settled("There are three dots here. ")).toBe("There are three dots here. ");
    expect(g.settled("Step 2")).toBe("Step ");
    expect(g.settled("Step 2 is next. ")).toBe("Step 2 is next. ");
  });

  test("a guard that protects no address holds no number back", () => {
    const g = new PrivacyGuard(options);
    expect(g.settled("Step 2 ")).toBe("Step 2 ");
  });
});
