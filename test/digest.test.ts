import { describe, expect, test } from "bun:test";
import { DigestService, digestLabel, messageLink, resolveMessageLinks } from "../src/features/digest";
import { messageTextOf } from "../src/llm/types";
import { BOT, FakeLlm, freshRepos, GROUP_ID, silentLog } from "./helpers";

const TZ = "Asia/Shanghai";
const NOW = Date.parse("2026-12-07T14:00:00Z"); // 22:00 local

function seed(count: number, opts: { chatId?: number; long?: boolean } = {}) {
  const repos = freshRepos();
  const chatId = opts.chatId ?? GROUP_ID;
  repos.settings.ensureChat(chatId, chatId === -100777 ? "channel" : "supergroup", "测试群");
  for (let i = 1; i <= count; i++) {
    repos.messages.upsert({
      chatId,
      msgId: i,
      senderId: i % 3,
      senderName: `用户${i % 3}`,
      replyToMsgId: null,
      kind: "text",
      content: opts.long ? `第${i}条 ${"很长的聊天内容".repeat(30)}` : `第${i}条消息`,
      createdAt: NOW - (count - i) * 60_000,
    });
  }
  // Noise that must not reach the model.
  repos.messages.upsert({ chatId, msgId: 9001, senderId: 5, senderName: "x", replyToMsgId: null, kind: "media", content: "[图片]", createdAt: NOW - 1000 });
  repos.messages.upsert({ chatId, msgId: 9002, senderId: BOT.id, senderName: "bot", replyToMsgId: null, kind: "text", content: "机器人自己的话", createdAt: NOW - 500 });
  return repos;
}

describe("digest helpers", () => {
  test("labels, links and link resolution", () => {
    expect(digestLabel(24)).toBe("日报");
    expect(digestLabel(168)).toBe("周报");
    expect(digestLabel(6)).toBe("近 6 小时摘要");
    expect(messageLink(-1001234567890, 42)).toBe("https://t.me/c/1234567890/42");
    expect(messageLink(-4321, 42)).toBeNull();
    const html = '• A <a href="msg:5">↗</a> • B <a href="msg:#99">↗</a> • C <a href=\'msg:6\'>原文</a>';
    expect(resolveMessageLinks(html, -100123, new Set([5]))).toBe('• A <a href="https://t.me/c/123/5">↗</a> • B  • C 原文');
  });

  test("Markdown msg: citations are resolved too; unknown ids lose the link", () => {
    const md = "• A [↗](msg:5) • B [↗](msg:#99) • C [原文](msg:6) • D [详情](msg:5)";
    expect(resolveMessageLinks(md, -100123, new Set([5]))).toBe("• A [↗](https://t.me/c/123/5) • B  • C 原文 • D [详情](https://t.me/c/123/5)");
    expect(resolveMessageLinks("• A [↗](msg:5)", -4321, new Set([5]))).toBe("• A ");
  });

  test("a Markdown msg: citation never reaches Telegram as a msg: link", async () => {
    const llm = new FakeLlm(() => ({ text: "• 大家在聊天 [↗](msg:3) [假的](msg:777)\n:::details 详情\n**闲聊** [↗](msg:3)\n:::" }));
    const r = await new DigestService(seed(10), llm, TZ, silentLog, () => BOT.id).generate({ sourceChatId: GROUP_ID, hours: 24, sessionKey: "s", now: NOW });
    expect(r.html).not.toContain("msg:");
    expect(r.html).toContain("假的");
  });
});

describe("DigestService", () => {
  test("skips quiet windows", async () => {
    const llm = new FakeLlm(() => ({ text: "x" }));
    const r = await new DigestService(seed(3), llm, TZ, silentLog, () => BOT.id).generate({ sourceChatId: GROUP_ID, hours: 24, sessionKey: "s", now: NOW });
    expect(r.html).toBeNull();
    expect(llm.calls.length).toBe(0);
  });

  test("single pass: header from code, body links resolved, noise excluded", async () => {
    const llm = new FakeLlm(() => ({ text: '• 大家在聊天 <a href="msg:3">↗</a>\n<blockquote expandable><b>闲聊</b>\n细节 <a href="msg:777">↗</a></blockquote>' }));
    const r = await new DigestService(seed(10), llm, TZ, silentLog, () => BOT.id).generate({ sourceChatId: GROUP_ID, hours: 24, sessionKey: "sess", now: NOW, instruction: "关注约饭" });
    expect(llm.calls.length).toBe(1);
    const call = llm.calls[0]!;
    expect(call.slot).toBe("digest");
    expect(call.sessionKey).toBe("sess");
    expect(call.messages[0]?.content).toContain("日报");
    expect(call.messages[0]?.content).toContain("额外关注：关注约饭");
    expect(call.messages[0]?.content).toContain("本鲸点评");
    const material = call.messages[1]!.content;
    expect(material).toContain("[#1 ");
    expect(material).not.toContain("[图片]");
    expect(material).not.toContain("机器人自己的话");
    expect(r.messageCount).toBe(10);
    expect(r.participants).toBe(3);
    expect(r.html).toStartWith("<b>📋 测试群 日报 · 12月7日</b>\n<i>10 条消息 · 3 人参与</i>\n\n");
    expect(r.html).toContain('<a href="https://t.me/c/123/3">↗</a>');
    expect(r.html).not.toContain("msg:");
  });

  test("long windows are summarized per chunk, then reduced", async () => {
    const llm = new FakeLlm((p) => ({ text: messageTextOf(p.messages[0]?.content ?? "").includes("纯文本要点") ? "- 要点（#2）" : "• 汇总" }));
    const r = await new DigestService(seed(400, { long: true }), llm, TZ, silentLog, () => BOT.id).generate({ sourceChatId: GROUP_ID, hours: 168, sessionKey: "s", now: NOW });
    const mapCalls = llm.calls.filter((c) => messageTextOf(c.messages[0]?.content ?? "").includes("纯文本要点")).length;
    expect(mapCalls).toBeGreaterThan(1);
    expect(llm.calls.length).toBe(mapCalls + 1);
    expect(llm.calls.at(-1)?.messages[1]?.content).toContain("- 要点（#2）");
    expect(r.html).toContain("周报 · 11月30日 – 12月7日");
  });

  test("channels get a channel header", async () => {
    const llm = new FakeLlm(() => ({ text: "• 帖子" }));
    const r = await new DigestService(seed(6, { chatId: -100777 }), llm, TZ, silentLog, () => BOT.id).generate({ sourceChatId: -100777, hours: 24, sessionKey: "s", now: NOW });
    expect(r.html).toStartWith("<b>📰 测试群 日报 · 12月7日</b>\n<i>6 篇帖子</i>");
  });
});
