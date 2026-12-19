/**
 * How a reply reaches the reader while it is written: draft
 * frames in a direct chat, throttled placeholder edits in a group, a localized
 * status line while tools run, and a stopped draft that keeps what was written.
 */
import { describe, expect, test } from "bun:test";
import type { SendOptions } from "../src/channels/action-port";
import { ReplyStream, settledText, type ReplyStreamMode, type ReplyStreamOptions } from "../src/agent/reply-stream";
import type { ToolActivity } from "../src/tools/types";

interface Call {
  op: "draft" | "send" | "edit" | "replace" | "delete" | "typing";
  text?: string;
  id?: string;
  opts?: Record<string, unknown>;
}

function fakePort(over: { draft?: (text: string, n: number) => boolean | "stopped" | Promise<boolean | "stopped">; edit?: (text: string, n: number) => void | Promise<void> } = {}) {
  const calls: Call[] = [];
  const draftIds = new Set<number>();
  let drafts = 0;
  let edits = 0;
  let nextId = 100;
  const port: ReplyStreamOptions["port"] = {
    sendDraft: async (_scope, draftId, html, opts) => {
      draftIds.add(draftId);
      calls.push({ op: "draft", text: html, opts: { ...opts, signal: undefined } });
      return over.draft ? over.draft(html, drafts++) : true;
    },
    sendTyping: async () => {
      calls.push({ op: "typing" });
    },
    sendHtml: async (_scope, html, opts: SendOptions = {}) => {
      const id = String(nextId++);
      calls.push({ op: "send", text: html, id, opts: { ...opts } });
      return [id];
    },
    editHtml: async (_scope, id, html) => {
      calls.push({ op: "edit", text: html, id });
      await over.edit?.(html, edits++);
    },
    replaceHtml: async (_scope, id, html, opts: SendOptions = {}) => {
      calls.push({ op: "replace", text: html, id, opts: { ...opts } });
      return [id];
    },
    deleteMessage: async (_scope, id) => {
      calls.push({ op: "delete", id });
      return true;
    },
  };
  return { port, calls, draftIds, of: (op: Call["op"]) => calls.filter((call) => call.op === op) };
}

const ACTIVITIES: Record<string, ToolActivity> = { web_search: "search", web_fetch_clean: "read", kb_search: "kb" };

function stream(mode: ReplyStreamMode, port: ReplyStreamOptions["port"], over: Partial<ReplyStreamOptions> = {}) {
  return new ReplyStream({
    port,
    scopeKey: "main:dm:42",
    mode,
    streaming: true,
    locale: "en",
    reply: { replyTo: "7", threadId: "t1" },
    activityOf: (name) => ACTIVITIES[name] ?? "work",
    draftIntervalMs: 15,
    editIntervalMs: 40,
    editMinNewChars: 10,
    ...over,
  });
}

const settle = (ms = 60) => Bun.sleep(ms);

describe("draft previews (direct chat)", () => {
  test("the answer arrives in frames, open marks closed, and the reply replaces the draft", async () => {
    const f = fakePort();
    const s = stream("draft", f.port);
    s.start();
    await settle(25);
    s.sink!.text("Here is **bold te");
    await settle(25);
    s.sink!.text("xt** and `co");
    await settle(25);
    s.sink!.text("de` done. ");
    await settle(40);
    const frames = f.of("draft").map((call) => call.text);
    expect(frames[0]).toBe("<i>Thinking…</i>");
    expect(frames.length).toBeGreaterThanOrEqual(4);
    // An open mark is closed; the word that is still being written waits for its end.
    expect(frames).toContain("Here is **bold**");
    expect(frames).toContain("Here is **bold text** and");
    expect(frames.at(-1)).toBe("Here is **bold text** and `code` done.");
    expect(f.of("draft")[1]!.opts).toMatchObject({ threadId: "t1", markdown: true });

    const ids = await s.finish("Here is **bold** and `code` done.");
    expect(ids).toEqual(["100"]);
    // The final message names the draft it finalizes (OP-49): the one id every preview frame was shown under.
    expect([...f.draftIds]).toHaveLength(1);
    expect(f.of("send")).toEqual([{ op: "send", id: "100", text: "Here is **bold** and `code` done.", opts: { replyTo: "7", threadId: "t1", draftId: [...f.draftIds][0] } }]);
    // Nothing follows the reply.
    const count = f.calls.length;
    s.sink!.text("late");
    await settle(40);
    expect(f.calls.length).toBe(count);
  });

  test("a frame dropped by the throttle is sent once the interval has passed", async () => {
    const f = fakePort();
    const s = stream("draft", f.port, { draftIntervalMs: 30 });
    s.start();
    await settle(5);
    s.sink!.text("one ");
    s.sink!.text("two ");
    s.sink!.text("three ");
    expect(f.of("draft").map((call) => call.text)).not.toContain("one two three");
    await settle(90);
    expect(f.of("draft").at(-1)!.text).toBe("one two three");
    s.abort();
  });

  test("a status line per tool run, in the chat's language, never the arguments", async () => {
    const f = fakePort();
    const s = stream("draft", f.port, { locale: "zh-CN" });
    s.start();
    await settle(25);
    s.sink!.text("Let me look that up.");
    await settle(25);
    s.sink!.activity(["web_search"]);
    await settle(25);
    expect(f.of("draft").at(-1)!.text).toBe("Let me look that up.\n\n<i>🔍 正在联网搜索…</i>");
    // The note before the tools is not an answer.
    expect(s.partial()).toBe("");
    s.sink!.activity(["sys_status", "web_fetch_clean"]);
    await settle(25);
    expect(f.of("draft").at(-1)!.text).toBe("Let me look that up.\n\n<i>📄 正在读取网页…</i>");
    s.sink!.activity(["plugin_tool"]);
    await settle(25);
    expect(f.of("draft").at(-1)!.text).toEndWith("<i>⏳ 正在处理…</i>");
    // The next text is a new response: the note and the status line go.
    s.sink!.text("The answer ");
    await settle(25);
    expect(f.of("draft").at(-1)!.text).toBe("The answer");
    expect(s.partial()).toBe("The answer");
    s.abort();
  });

  test("a response that starts over clears the preview", async () => {
    const f = fakePort();
    const s = stream("draft", f.port);
    s.start();
    await settle(25);
    s.sink!.text("First try");
    await settle(25);
    s.sink!.reset();
    await settle(25);
    expect(f.of("draft").at(-1)!.text).toBe("<i>Thinking…</i>");
    expect(s.partial()).toBe("");
    s.sink!.text("Second try ");
    await settle(25);
    expect(f.of("draft").at(-1)!.text).toBe("Second try");
    s.abort();
  });

  test("a stopped draft cancels generation and keeps what was written as the reply", async () => {
    const f = fakePort({ draft: (_text, n) => (n >= 2 ? "stopped" : true) });
    const s = stream("draft", f.port);
    s.start();
    await settle(25);
    s.sink!.text("Part one. ");
    await settle(25);
    expect(s.stopped).toBe(false);
    s.sink!.text("Part **two and thr");
    await settle(25);
    expect(s.stopped).toBe(true);
    expect(s.signal.aborted).toBe(true);
    // What is kept ends with the last finished word, its open mark closed.
    expect(s.partial()).toBe("Part one. Part **two and**");
    const ids = await s.finish(s.partial());
    expect(ids).toHaveLength(1);
    expect(f.of("send").at(-1)!.text).toBe("Part one. Part **two and**");
  });

  test("a draft aborted by a failure sends nothing on finish; a platform without drafts falls back to typing", async () => {
    const f = fakePort();
    const s = stream("draft", f.port);
    s.start();
    await settle(25);
    s.abort();
    expect(s.signal.aborted).toBe(true);
    expect(s.stopped).toBe(false);
    expect(await s.finish("late")).toEqual([]);
    expect(f.of("send")).toEqual([]);

    const none = fakePort({ draft: () => false });
    const t = stream("draft", none.port);
    t.start();
    await settle(25);
    t.sink!.text("text that is not previewed");
    await settle(40);
    expect(none.of("draft")).toHaveLength(1);
    expect(none.of("typing").length).toBeGreaterThanOrEqual(1);
    expect(await t.finish("the reply")).toEqual(["100"]);
  });

  test("a long answer stays one preview message", async () => {
    const f = fakePort();
    const s = stream("draft", f.port, { maxPreviewChars: 50 });
    s.start();
    await settle(25);
    s.sink!.text("word ".repeat(40));
    await settle(40);
    // Cut at the end of a word, never inside one.
    expect(f.of("draft").at(-1)!.text).toBe(`${"word ".repeat(10)}…`);
    const frames = f.of("draft").length;
    s.sink!.text("more ".repeat(20));
    await settle(40);
    expect(f.of("draft").length).toBe(frames);
    expect(s.partial()).toBe(("word ".repeat(40) + "more ".repeat(20)).trim());
    s.abort();
  });
});

describe("a turn stopped by its reader (/stop)", () => {
  test("in a group the generation is cancelled and what was written stays as the reply", async () => {
    const f = fakePort();
    const s = stream("edit", f.port, { scopeKey: "main:chat:-1", editIntervalMs: 20, editMinNewChars: 5 });
    s.start();
    await settle(5);
    s.sink!.text("Part one. Part **two and thr");
    await settle(40);
    expect(s.stopped).toBe(false);
    expect(s.signal.aborted).toBe(false);
    expect(s.stop()).toBe(true);
    // A second /stop while the first is taking effect has nothing left to stop.
    expect(s.stop()).toBe(false);
    expect(s.stopped).toBe(true);
    expect(s.signal.aborted).toBe(true);
    expect(s.partial()).toBe("Part one. Part **two and**");
    const ids = await s.finish(s.partial());
    expect(ids).toEqual(["100"]);
    expect(f.of("replace").at(-1)!.text).toBe("Part one. Part **two and**");
    // The turn has ended: there is nothing left to stop.
    expect(s.stop()).toBe(false);
  });

  test("a draft and a reply without a preview are stopped the same way", async () => {
    const draft = stream("draft", fakePort().port);
    draft.start();
    await settle(5);
    expect(draft.stop()).toBe(true);
    expect(draft.signal.aborted).toBe(true);
    expect(draft.partial()).toBe("");
    const none = stream("none", fakePort().port);
    none.start();
    expect(none.stop()).toBe(true);
    expect(none.signal.aborted).toBe(true);
    none.abort();
    expect(none.stop()).toBe(false);
  });
});

describe("placeholder edits (group)", () => {
  test("the placeholder is edited seldom and only for enough new text, then becomes the reply", async () => {
    const f = fakePort();
    const s = stream("edit", f.port, { scopeKey: "main:chat:-1", editIntervalMs: 60, editMinNewChars: 20 });
    s.start();
    await settle(5);
    expect(f.of("send")).toEqual([{ op: "send", id: "100", text: "<i>Thinking…</i>", opts: { replyTo: "7", threadId: "t1", record: false } }]);
    // Too little text: no edit however long it waits.
    s.sink!.text("short");
    await settle(90);
    expect(f.of("edit")).toEqual([]);
    // Enough text: one edit, and the pieces that follow within the interval are folded into the next.
    s.sink!.text(" and now clearly more than twenty characters");
    await settle(10);
    expect(f.of("edit")).toHaveLength(1);
    for (let i = 0; i < 5; i++) s.sink!.text(` more words in piece ${i}. `);
    await settle(10);
    expect(f.of("edit")).toHaveLength(1);
    await settle(90);
    expect(f.of("edit")).toHaveLength(2);
    expect(f.of("edit").at(-1)).toMatchObject({ id: "100", text: expect.stringContaining("piece 4") });

    const ids = await s.finish("final reply");
    expect(ids).toEqual(["100"]);
    expect(f.of("replace")).toEqual([{ op: "replace", id: "100", text: "final reply", opts: { replyTo: "7", threadId: "t1" } }]);
    expect(f.of("draft")).toEqual([]);
  });

  test("a status line shows without waiting for more text, but still not faster than the interval", async () => {
    const f = fakePort();
    const s = stream("edit", f.port, { editIntervalMs: 50, editMinNewChars: 500 });
    s.start();
    await settle(5);
    s.sink!.activity(["kb_search"]);
    expect(f.of("edit")).toEqual([]);
    await settle(80);
    expect(f.of("edit").map((call) => call.text)).toEqual(["<i>📚 Checking the knowledge base…</i>"]);
    s.sink!.text("Answer follows ");
    await settle(80);
    // A new response replaces the status line at once, although it is short.
    expect(f.of("edit").at(-1)!.text).toBe("Answer follows");
    s.abort();
  });

  test("an edit never overtakes the final reply, and failing edits stop the previews", async () => {
    let release = () => {};
    const slow = fakePort({ edit: () => new Promise<void>((resolve) => { release = resolve; }) });
    const s = stream("edit", slow.port, { editIntervalMs: 0, editMinNewChars: 1 });
    s.start();
    await settle(5);
    s.sink!.text("preview text");
    await settle(5);
    expect(slow.of("edit")).toHaveLength(1);
    const done = s.finish("the reply");
    await settle(20);
    expect(slow.of("replace")).toEqual([]);
    release();
    await done;
    expect(slow.calls.at(-1)).toMatchObject({ op: "replace", text: "the reply" });

    const failing = fakePort({ edit: () => { throw new Error("429"); } });
    const u = stream("edit", failing.port, { editIntervalMs: 0, editMinNewChars: 1 });
    u.start();
    await settle(5);
    for (let i = 0; i < 6; i++) {
      u.sink!.text(`piece ${i} `);
      await settle(5);
    }
    expect(failing.of("edit")).toHaveLength(2);
    expect(await u.finish("still delivered")).toEqual(["100"]);
  });

  test("no reply deletes the placeholder; a failure turns it into a notice that is not recorded", async () => {
    const f = fakePort();
    const s = stream("edit", f.port);
    s.start();
    await s.discard();
    expect(f.of("delete")).toEqual([{ op: "delete", id: "100" }]);

    // Where the platform cannot delete, the preview is replaced instead of left readable.
    const k = fakePort();
    k.port.deleteMessage = async () => false;
    const kept = stream("edit", k.port);
    kept.start();
    await kept.discard("Stopped.");
    expect(k.of("replace")).toMatchObject([{ id: "100", text: "Stopped.", opts: { record: false } }]);

    const g = fakePort();
    const u = stream("edit", g.port);
    u.start();
    await u.notice("⚠️ unavailable");
    expect(g.of("replace")).toEqual([{ op: "replace", id: "100", text: "⚠️ unavailable", opts: { replyTo: "7", threadId: "t1", record: false } }]);
  });
});

describe("what of an unfinished answer may be shown", () => {
  test("a last word that may still grow is held back: the privacy scrub cannot match half a value", async () => {
    expect(settledText("The address is 203.0.113")).toBe("The address is ");
    expect(settledText("key sk-live-abc")).toBe("key ");
    expect(settledText("see https://internal.exa")).toBe("see ");
    expect(settledText("done. ")).toBe("done. ");
    expect(settledText("code(")).toBe("code(");
    // Scripts without spaces end in no such run.
    expect(settledText("\u4f60\u597d\uff0c\u4e16\u754c")).toBe("\u4f60\u597d\uff0c\u4e16\u754c");
    expect(settledText("")).toBe("");

    // In a preview: the half-written value never reaches the platform, in a frame or in a long answer's cut.
    const f = fakePort();
    const s = stream("draft", f.port, { maxPreviewChars: 30 });
    s.start();
    await settle(25);
    s.sink!.text("The server is at 203.0.1");
    await settle(25);
    s.sink!.text("13.7 and it is fine. ");
    await settle(40);
    const frames = f.of("draft").map((call) => call.text ?? "");
    expect(frames).toContain("The server is at");
    for (const frame of frames) expect(frame).not.toMatch(/203\.0\.1(?!13\.7)/);
    // The cut of a long preview falls after a whole word, too.
    expect(frames.at(-1)).toBe("The server is at 203.0.113.7 …");
    s.abort();

    // While tools run, the response before them is complete and shown whole.
    const g = fakePort();
    const u = stream("draft", g.port);
    u.start();
    await settle(25);
    u.sink!.text("Let me check");
    u.sink!.activity(["web_search"]);
    await settle(40);
    expect(g.of("draft").at(-1)!.text).toBe("Let me check\n\n<i>🔍 Searching the web…</i>");
    u.abort();
  });
});

describe("a lazy preview (an unasked follow-up)", () => {
  test("nothing shows until the answer starts; silence leaves no trace", async () => {
    const f = fakePort();
    const s = stream("edit", f.port, { lazy: true });
    s.start();
    await settle(20);
    expect(f.calls).toEqual([]);
    // Blank output is not yet an answer: no "thinking" line for a turn that may say nothing.
    s.sink!.text("\n ");
    await settle(20);
    expect(f.calls).toEqual([]);
    s.sink!.text("Here is the first part of it. ");
    await settle(20);
    // The first words open the message that the reply later replaces: no "thinking" line before them.
    expect(f.of("send").map((call) => call.text)).toEqual(["Here is the first part of it."]);
    s.sink!.text("And the second part of it. ");
    await settle();
    expect(f.of("edit").at(-1)!.text).toBe("Here is the first part of it. And the second part of it.");
    expect(await s.finish("final")).toEqual(["100"]);
    expect(f.of("replace")).toHaveLength(1);

    // A first word that is not finished yet (no space after it) is no reason for a "thinking" line either.
    const w = fakePort();
    const word = stream("edit", w.port, { lazy: true });
    word.start();
    word.sink!.text("Done");
    await settle(20);
    expect(w.calls).toEqual([]);
    await word.discard();
    expect(w.calls).toEqual([]);

    const g = fakePort();
    const quiet = stream("edit", g.port, { lazy: true });
    quiet.start();
    await quiet.discard();
    expect(g.calls).toEqual([]);

    const h = fakePort();
    const draft = stream("draft", h.port, { lazy: true });
    draft.start();
    await settle(20);
    expect(h.calls).toEqual([]);
    draft.sink!.text("Straight to the answer ");
    await settle(20);
    expect(h.of("draft").map((call) => call.text)).toEqual(["Straight to the answer"]);
  });
});

describe("no preview", () => {
  test("streaming switched off keeps the thinking preview and hands the loop no sink", async () => {
    const f = fakePort();
    const s = stream("draft", f.port, { streaming: false });
    expect(s.sink).toBeUndefined();
    s.start();
    await settle(25);
    expect(f.of("draft").map((call) => call.text)).toEqual(["<i>Thinking…</i>"]);
    await s.finish("reply");
    expect(f.of("send").at(-1)!.text).toBe("reply");
  });

  test("a platform without drafts or edits only gets the reply, or the notice", async () => {
    const f = fakePort();
    const s = stream("none", f.port);
    expect(s.sink).toBeUndefined();
    s.start();
    expect(s.signal.aborted).toBe(false);
    expect(await s.finish("reply")).toEqual(["100"]);
    expect(f.calls).toEqual([{ op: "send", id: "100", text: "reply", opts: { replyTo: "7", threadId: "t1" } }]);
    const g = fakePort();
    await stream("none", g.port).notice("⚠️ failed");
    expect(g.calls).toEqual([{ op: "send", id: "100", text: "⚠️ failed", opts: { replyTo: "7", threadId: "t1", record: false } }]);
  });
});

describe("what the privacy guard holds back", () => {
  /** Stands in for `ActionPort.settle`: cuts an end that is the beginning of the protected words. */
  const settleFor = (value: string) => (text: string) => {
    for (let k = Math.min(value.length - 1, text.length); k > 0; k--) if (text.endsWith(value.slice(0, k))) return text.slice(0, -k);
    return text;
  };

  test("neither a preview nor a stopped reply shows the beginning of a protected value", async () => {
    const { port, of } = fakePort();
    const s = stream("draft", port, { settle: settleFor("top secret words") });
    s.start();
    s.sink!.text("The phrase is top secret wo");
    await settle();
    expect(of("draft").at(-1)!.text).toBe("The phrase is");
    expect(s.partial()).toBe("The phrase is");
    // Once the text moves on, it was not that value after all.
    s.sink!.text("od and more ");
    await settle();
    expect(of("draft").at(-1)!.text).toBe("The phrase is top secret wood and more");
    s.abort();
  });

  test("a notice after the reply went out does not overwrite it", async () => {
    const { port, of } = fakePort();
    const s = stream("edit", port);
    s.start();
    await settle();
    expect(await s.finish("The reply.")).toEqual(["100"]);
    await s.notice("Something failed afterwards.");
    expect(of("replace").map((call) => call.text)).toEqual(["The reply."]);
    expect(of("send").at(-1)).toMatchObject({ text: "Something failed afterwards.", opts: { record: false } });
  });
});
