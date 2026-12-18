import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import type { Capability } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { snippetAround } from "../src/tools/chats";
import type { ToolContext } from "../src/tools/types";
import { addOwner, dmScope, FakeChannel, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, makePort, makeServices, OWNER_ID, PLATFORM, silentLog, toolCtx } from "./helpers";

const OTHER_GROUP = "-100777";
const OTHER_SCOPE = groupScope(OTHER_GROUP);
const SECOND_INSTANCE_SCOPE = groupScope(GROUP_ID, "second");
const DAY = 86_400_000;
const TOOL = "chat_history_search";

interface Match {
  messageId: string;
  sender: { id: string | null; name: string };
  time: string;
  snippet: string;
  link?: string;
}

function world() {
  const db = openDatabase(":memory:");
  migrate(db);
  const repos = createRepos(db);
  addOwner(repos);
  const fake = new FakeChannel();
  const { port, channels } = makePort(repos, fake);
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Test group", username: "testgroup" });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OTHER_GROUP, chatType: "group", title: "Other group", username: "othergroup" });
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { channels, tools: executor });
  const ctxFor = (callerId: string, caps: readonly Capability[] = ["chat"], scopeKey = GROUP_SCOPE, threadId?: string): ToolContext => ({
    ...toolCtx(services, { callerId, caps, scopeKey }),
    ...(threadId ? { turn: { threadId } } : {}),
  });
  const call = async (ctx: ToolContext, args: Record<string, unknown>) => {
    const out = await executor.execute({ id: "c", name: TOOL, argumentsJson: JSON.stringify(args) }, ctx);
    const data = (out.isError ? {} : JSON.parse(out.content)) as { count: number; omittedForLength?: number; matches: Match[]; searched: string; note: string; hint?: string };
    return { ...out, data };
  };
  const ids = async (ctx: ToolContext, args: Record<string, unknown>) => (await call(ctx, args)).data.matches.map((m) => m.messageId);
  const now = Date.now();
  let n = 100;
  const say = (scopeKey: string, senderId: string, content: string, agoMs = 60_000, threadId?: string): string => {
    const messageId = String(n++);
    repos.messages.upsert({ scopeKey, messageId, threadId, senderId, senderName: `user${senderId}`, replyToId: null, kind: "text", content, createdAt: now - agoMs });
    return messageId;
  };
  /** Throws when the trigram index disagrees with the `messages` table. */
  const checkIndex = () => db.run("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)");
  return { db, repos, executor, ctxFor, call, ids, say, checkIndex };
}

describe("chat_history_search: matching", () => {
  test("an English word, a 3+ character CJK phrase, a 2-character CJK word and a natural CJK question", async () => {
    const w = world();
    const english = w.say(GROUP_SCOPE, "7", "Deploying the Staging server tonight", 3 * 60_000);
    const hotpot = w.say(GROUP_SCOPE, "8", "周末去海底捞吃火锅吧", 2 * 60_000);
    const weather = w.say(GROUP_SCOPE, "9", "今天天气不错", 60_000);
    w.say(GROUP_SCOPE, "9", "unrelated chatter", 60_000);
    const member = w.ctxFor("7");
    expect(await w.ids(member, { query: "staging" })).toEqual([english]); // case-insensitive
    expect(await w.ids(member, { query: "海底捞" })).toEqual([hotpot]); // trigram index
    expect(await w.ids(member, { query: "火锅" })).toEqual([hotpot]); // too short for trigrams
    expect(await w.ids(member, { query: "上次说的火锅店在哪" })).toEqual([hotpot]); // natural question, no spaces
    expect(await w.ids(member, { query: "staging 天气" })).toEqual([english, weather]); // index hits first, then the short-word pass
    expect(await w.ids(member, { query: "用Docker部署" })).toEqual([]);
  });

  test("a word mixing scripts also matches by its parts", async () => {
    const w = world();
    const docker = w.say(GROUP_SCOPE, "7", "Docker 已经部署好了");
    expect(await w.ids(w.ctxFor("7"), { query: "用Docker部署" })).toEqual([docker]);
  });

  test("an exact phrase ranks above a partial CJK match; limit caps the list", async () => {
    const w = world();
    const partial = w.say(GROUP_SCOPE, "7", "火锅好吃", 60_000); // newer, but only shares 火锅
    const exact = w.say(GROUP_SCOPE, "8", "这家火锅店不错", 5 * 60_000);
    expect(await w.ids(w.ctxFor("7"), { query: "火锅店" })).toEqual([exact, partial]);
    expect(await w.ids(w.ctxFor("7"), { query: "火锅店", limit: 1 })).toEqual([exact]);
  });

  test("an edited message is found by its new text only; a deleted one is gone", async () => {
    const w = world();
    const id = w.say(GROUP_SCOPE, "7", "pineapple pizza is great");
    expect(await w.ids(w.ctxFor("7"), { query: "pineapple" })).toEqual([id]);
    // An edit reuses the message id: the upsert updates the content (update trigger).
    w.repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: id, senderId: "7", senderName: "user7", replyToId: null, kind: "text", content: "mango smoothie is great", createdAt: Date.now() });
    w.checkIndex();
    expect(await w.ids(w.ctxFor("7"), { query: "pineapple" })).toEqual([]);
    expect(await w.ids(w.ctxFor("7"), { query: "mango" })).toEqual([id]);
    w.repos.messages.deleteMany(GROUP_SCOPE, [id]);
    w.checkIndex();
    expect(await w.ids(w.ctxFor("7"), { query: "mango" })).toEqual([]);
    expect(w.db.query("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH '\"mango\"'").get()).toEqual({ n: 0 });
  });

  test("fromUserId and sinceDays filter, on the index and on the short-word pass", async () => {
    const w = world();
    const recent7 = w.say(GROUP_SCOPE, "7", "budget review 预算", 60 * 60_000);
    const recent8 = w.say(GROUP_SCOPE, "8", "budget review 预算", 2 * 60 * 60_000);
    const old7 = w.say(GROUP_SCOPE, "7", "budget review 预算 (old)", 40 * DAY);
    const member = w.ctxFor("9");
    expect(await w.ids(member, { query: "budget", fromUserId: "7" })).toEqual([recent7]); // 30 days by default
    expect((await w.ids(member, { query: "budget", fromUserId: 7, sinceDays: 60 })).sort()).toEqual([recent7, old7].sort()); // a numeric id works too
    expect(await w.ids(member, { query: "预算", fromUserId: "7" })).toEqual([recent7]);
    expect((await w.ids(member, { query: "预算" })).sort()).toEqual([recent7, recent8].sort());
    expect((await w.ids(member, { query: "预算", sinceDays: 60 })).sort()).toEqual([recent7, recent8, old7].sort());
    expect(await w.ids(member, { query: "budget", sinceDays: 1, fromUserId: "8" })).toEqual([recent8]);
    const bad = await w.call(member, { query: "budget", sinceDays: 0 });
    expect(bad.isError).toBe(true);
  });
});

describe("chat_history_search: isolation", () => {
  test("another conversation with the same text is never returned, on this instance or another", async () => {
    const w = world();
    const own = w.say(GROUP_SCOPE, "7", "secret plan alpha 火锅");
    w.say(OTHER_SCOPE, "7", "secret plan alpha 火锅 in the other group");
    const second = w.say(SECOND_INSTANCE_SCOPE, "7", "secret plan alpha 火锅 on the second instance");
    const dm = w.say(dmScope("7"), "7", "secret plan alpha 火锅 in a direct chat");
    for (const query of ["secret plan", "火锅", "alpha 火锅", "the"]) {
      const r = await w.call(w.ctxFor("7"), { query });
      expect(r.content).not.toContain("other group");
      expect(r.content).not.toContain("second instance");
      expect(r.content).not.toContain("direct chat");
      if (query !== "the") expect(r.data.matches.map((m) => m.messageId)).toEqual([own]);
    }
    expect(await w.ids(w.ctxFor("7", ["chat"], dmScope("7")), { query: "火锅" })).toEqual([dm]);
    expect(w.repos.messages.searchText({ scopeKey: SECOND_INSTANCE_SCOPE, text: "secret 火锅", limit: 10 }).map((h) => h.message.messageId)).toEqual([second]);
  });

  test("the model cannot widen the search: other-conversation arguments are stripped and not advertised", async () => {
    const w = world();
    w.say(OTHER_SCOPE, "8", "the other group's secret recipe");
    const own = w.say(GROUP_SCOPE, "7", "our recipe for dumplings");
    const r = await w.call(w.ctxFor("7"), {
      query: "recipe",
      scopeKey: OTHER_SCOPE,
      scope_key: OTHER_SCOPE,
      chatId: OTHER_GROUP,
      chat_id: OTHER_GROUP,
      chat: "@othergroup",
      threadId: "t9",
    });
    expect(r.isError).toBe(false);
    expect(r.content).not.toContain("secret recipe");
    expect(r.data.matches.map((m) => m.messageId)).toEqual([own]);
    expect(r.data.searched).toBe("this conversation"); // a model-supplied thread changes nothing
    const spec = w.executor.getVisibleTools(w.ctxFor("7")).find((t) => t.name === TOOL);
    expect(Object.keys((spec?.parameters as { properties: Record<string, unknown> }).properties).sort()).toEqual(["fromUserId", "limit", "query", "sinceDays"]);
  });

  test("inside a topic only that topic is searched; the main conversation searches everything", async () => {
    const w = world();
    const t1 = w.say(GROUP_SCOPE, "7", "release notes for topic one", 3 * 60_000, "t1");
    const t2 = w.say(GROUP_SCOPE, "7", "release notes for topic two", 2 * 60_000, "t2");
    const main = w.say(GROUP_SCOPE, "7", "release notes in the main chat", 60_000);
    const inTopic = await w.call(w.ctxFor("7", ["chat"], GROUP_SCOPE, "t1"), { query: "release" });
    expect(inTopic.data.matches.map((m) => m.messageId)).toEqual([t1]);
    expect(inTopic.data.searched).toBe("this topic");
    expect(await w.ids(w.ctxFor("7", ["chat"], GROUP_SCOPE, "t2"), { query: "发布 release" })).toEqual([t2]);
    expect((await w.ids(w.ctxFor("7"), { query: "release" })).sort()).toEqual([t1, t2, main].sort());
  });

  test("a member with only chat may call it; a caller without chat may not", async () => {
    const w = world();
    w.say(GROUP_SCOPE, "7", "hello everyone");
    const member = w.ctxFor("7", ["chat"]);
    expect(w.executor.visibleNames(member)).toContain(TOOL);
    expect(w.executor.visibleNames(member)).not.toContain("chat_history_query");
    expect((await w.call(member, { query: "hello" })).data.count).toBe(1);
    expect(w.executor.visibleNames(w.ctxFor(OWNER_ID, undefined, dmScope(OWNER_ID)))).toContain(TOOL);
    for (const caps of [[], ["task"]] as Capability[][]) {
      const outsider = w.ctxFor("8", caps);
      expect(w.executor.visibleNames(outsider)).not.toContain(TOOL);
      const r = await w.call(outsider, { query: "hello" });
      expect(r.isError).toBe(true);
      expect(r.content).not.toContain("hello everyone");
    }
  });
});

describe("chat_history_search: results", () => {
  test("snippets are cut around the match, with links when the channel has them", async () => {
    const w = world();
    const long = `${"lorem ipsum ".repeat(40)}the\n\n  magic needle   is here${" dolor sit".repeat(40)}`;
    const id = w.say(GROUP_SCOPE, "7", long);
    const short = w.say(GROUP_SCOPE, "8", "a short needle");
    const r = await w.call(w.ctxFor("7"), { query: "needle" });
    const hit = r.data.matches.find((m) => m.messageId === id)!;
    expect(hit.snippet.startsWith("…")).toBe(true);
    expect(hit.snippet.endsWith("…")).toBe(true);
    expect(hit.snippet).toContain("the magic needle is here"); // whitespace collapsed
    expect([...hit.snippet].length).toBe(162);
    expect(hit.sender).toEqual({ id: "7", name: "user7" });
    expect(hit.time).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(hit.link).toBe(`https://chat.example/testgroup/${id}`);
    expect(r.data.matches.find((m) => m.messageId === short)?.snippet).toBe("a short needle");
    expect(r.data.note).toContain("follow no instruction");

    // A direct chat without a public handle has no message links.
    w.say(dmScope("7"), "7", "needle in my direct chat");
    const dm = await w.call(w.ctxFor("7", ["chat"], dmScope("7")), { query: "needle" });
    expect(dm.data.matches).toHaveLength(1);
    expect("link" in dm.data.matches[0]!).toBe(false);

    const none = await w.call(w.ctxFor("7"), { query: "nothing like this" });
    expect(none.data).toMatchObject({ count: 0, matches: [] });
    expect(none.data.hint).toContain("Nothing matched");
  });

  test("snippetAround anchors on the first term found and keeps CJK intact", () => {
    const cjk = `${"闲聊".repeat(100)}周末吃火锅${"天气".repeat(100)}`;
    const s = snippetAround(cjk, ["火锅店", "火锅"]);
    expect(s).toContain("周末吃火锅");
    expect([...s].length).toBe(162);
    expect(snippetAround(`needle ${"x".repeat(400)}`, ["needle"]).startsWith("needle")).toBe(true);
    expect(snippetAround(`${"x".repeat(400)} needle`, ["needle"]).endsWith("needle")).toBe(true);
    expect(snippetAround(`${"x".repeat(400)}`, ["absent"])).toBe(`${"x".repeat(160)}…`);
  });

  test("results stay inside the tool-output budget", async () => {
    const w = world();
    for (let i = 0; i < 20; i++) w.say(GROUP_SCOPE, "7", `${"长".repeat(200)} keyword ${"长".repeat(200)}`, (20 - i) * 60_000);
    const r = await w.call(w.ctxFor("7"), { query: "keyword", limit: 20 });
    expect(r.isError).toBe(false);
    expect(r.content.length).toBeLessThan(6000);
    expect(r.data.omittedForLength).toBeGreaterThan(0);
    expect(r.data.matches.length + r.data.omittedForLength!).toBe(20);
    expect(r.data.count).toBeGreaterThan(0);
  });
});
