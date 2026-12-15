import { describe, expect, test } from "bun:test";
import { DigestService, digestLabel, resolveMessageLinks, type MessageLinker } from "../src/features/digest";
import { messageTextOf } from "../src/llm/types";
import { scopeKeyOf } from "../src/scope";
import { BOT, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, PLATFORM, silentLog } from "./helpers";

const TZ = "Asia/Shanghai";
const NOW = Date.parse("2026-12-07T14:00:00Z"); // 22:00 local

const CHANNEL_SCOPE = scopeKeyOf(INSTANCE, "channel", "-100777");
/** What a channel plugin's port offers the digest: the bot's identity and message links. */
const channel = {
  identity: () => BOT,
  messageLink: (scopeKey: string, _chat: unknown, messageId: string) => `https://chat.example/${scopeKey.split(":").at(-1)}/${messageId}`,
};
const link: MessageLinker = (id) => `https://chat.example/c/${id}`;
const noLinks: MessageLinker = () => null;

function seed(count: number, opts: { channel?: boolean; long?: boolean } = {}) {
  const repos = freshRepos();
  const scopeKey = opts.channel ? CHANNEL_SCOPE : GROUP_SCOPE;
  repos.settings.ensureChat({
    instanceId: INSTANCE, platform: PLATFORM, chatId: opts.channel ? "-100777" : GROUP_ID, chatType: opts.channel ? "channel" : "group", title: "测试群",
  });
  for (let i = 1; i <= count; i++) {
    repos.messages.upsert({
      scopeKey,
      messageId: String(i),
      senderId: String(i % 3),
      senderName: `用户${i % 3}`,
      replyToId: null,
      kind: "text",
      content: opts.long ? `第${i}条 ${"很长的聊天内容".repeat(30)}` : `第${i}条消息`,
      createdAt: NOW - (count - i) * 60_000,
    });
  }
  // Noise that must not reach the model.
  repos.messages.upsert({ scopeKey, messageId: "9001", senderId: "5", senderName: "x", replyToId: null, kind: "media", content: "[图片]", createdAt: NOW - 1000 });
  repos.messages.upsert({ scopeKey, messageId: "9002", senderId: BOT.id, senderName: "bot", replyToId: null, kind: "text", content: "机器人自己的话", createdAt: NOW - 500 });
  return repos;
}

test("a window with more messages than the digest reads keeps its recent end", () => {
  const repos = seed(10);
  expect(repos.messages.latestBetween(GROUP_SCOPE, 0, NOW + 1, 3).map((m) => m.messageId)).toEqual(["9001", "9002", "10"]);
  expect(repos.messages.latestBetween(GROUP_SCOPE, 0, NOW + 1, 100)).toHaveLength(12);
});

describe("digest helpers", () => {
  test("labels, links and link resolution", () => {
    expect(digestLabel(24)).toBe("日报");
    expect(digestLabel(168)).toBe("周报");
    expect(digestLabel(6)).toBe("近 6 小时摘要");
    const html = '• A <a href="msg:5">↗</a> • B <a href="msg:#99">↗</a> • C <a href=\'msg:6\'>原文</a>';
    expect(resolveMessageLinks(html, link, new Set(["5"]))).toBe('• A <a href="https://chat.example/c/5">↗</a> • B  • C 原文');
    // Message ids are opaque strings, not only numbers.
    expect(resolveMessageLinks('<a href="msg:abc-1.2@x">原文</a>', link, new Set(["abc-1.2@x"]))).toBe('<a href="https://chat.example/c/abc-1.2@x">原文</a>');
  });

  test("Markdown msg: citations are resolved too; unknown ids lose the link", () => {
    const md = "• A [↗](msg:5) • B [↗](msg:#99) • C [原文](msg:6) • D [详情](msg:5)";
    expect(resolveMessageLinks(md, link, new Set(["5"]))).toBe("• A [↗](https://chat.example/c/5) • B  • C 原文 • D [详情](https://chat.example/c/5)");
    // A channel without message links loses every citation.
    expect(resolveMessageLinks("• A [↗](msg:5)", noLinks, new Set(["5"]))).toBe("• A ");
  });

  test("a Markdown msg: citation never reaches the chat as a msg: link", async () => {
    const llm = new FakeLlm(() => ({ text: "• 大家在聊天 [↗](msg:3) [假的](msg:777)\n:::details 详情\n**闲聊** [↗](msg:3)\n:::" }));
    const r = await new DigestService(seed(10), llm, TZ, silentLog, channel).generate({ sourceScopeKey: GROUP_SCOPE, hours: 24, sessionKey: "s", now: NOW });
    expect(r.html).not.toContain("msg:");
    expect(r.html).toContain("假的");
  });
});

describe("DigestService", () => {
  test("skips quiet windows", async () => {
    const llm = new FakeLlm(() => ({ text: "x" }));
    const r = await new DigestService(seed(3), llm, TZ, silentLog, channel).generate({ sourceScopeKey: GROUP_SCOPE, hours: 24, sessionKey: "s", now: NOW });
    expect(r.html).toBeNull();
    expect(llm.calls.length).toBe(0);
  });

  test("single pass: header from code, body links resolved, noise excluded", async () => {
    const llm = new FakeLlm(() => ({ text: '• 大家在聊天 <a href="msg:3">↗</a>\n<blockquote expandable><b>闲聊</b>\n细节 <a href="msg:777">↗</a></blockquote>' }));
    const r = await new DigestService(seed(10), llm, TZ, silentLog, channel).generate({ sourceScopeKey: GROUP_SCOPE, hours: 24, sessionKey: "sess", now: NOW, instruction: "关注约饭" });
    expect(llm.calls.length).toBe(1);
    const call = llm.calls[0]!;
    expect(call.slot).toBe("digest");
    expect(call.sessionKey).toBe("sess");
    expect(call.messages[0]?.content).toContain("daily digest");
    expect(call.messages[0]?.content).toContain("Extra focus: 关注约饭");
    expect(call.messages[0]?.content).not.toContain("点评");
    const material = call.messages[1]!.content;
    expect(material).toContain("[#1 ");
    expect(material).not.toContain("[图片]");
    expect(material).not.toContain("机器人自己的话");
    expect(r.messageCount).toBe(10);
    expect(r.participants).toBe(3);
    expect(r.html).toStartWith("<b>📋 测试群 日报 · 12月7日</b>\n<i>10 条消息 · 3 人参与</i>\n\n");
    expect(r.html).toContain('<a href="https://chat.example/-100123/3">↗</a>');
    expect(r.html).not.toContain("msg:");
  });

  test("long windows are summarized per chunk, then reduced", async () => {
    const llm = new FakeLlm((p) => ({ text: messageTextOf(p.messages[0]?.content ?? "").includes("plain-text list of key points") ? "- 要点（#2）" : "• 汇总" }));
    const r = await new DigestService(seed(400, { long: true }), llm, TZ, silentLog, channel).generate({ sourceScopeKey: GROUP_SCOPE, hours: 168, sessionKey: "s", now: NOW });
    const mapCalls = llm.calls.filter((c) => messageTextOf(c.messages[0]?.content ?? "").includes("plain-text list of key points")).length;
    expect(mapCalls).toBeGreaterThan(1);
    expect(llm.calls.length).toBe(mapCalls + 1);
    expect(llm.calls.at(-1)?.messages[1]?.content).toContain("- 要点（#2）");
    expect(r.html).toContain("周报 · 11月30日 – 12月7日");
  });

  test("channels get a channel header", async () => {
    const llm = new FakeLlm(() => ({ text: "• 帖子" }));
    const r = await new DigestService(seed(6, { channel: true }), llm, TZ, silentLog, channel).generate({ sourceScopeKey: CHANNEL_SCOPE, hours: 24, sessionKey: "s", now: NOW });
    expect(r.html).toStartWith("<b>📰 测试群 日报 · 12月7日</b>\n<i>6 篇帖子</i>");
  });
});
