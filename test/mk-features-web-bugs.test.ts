import { expect, test } from "bun:test";
import { DigestService } from "../src/features/digest";
import { VerificationService } from "../src/features/verify";
import { aiQuestionSchema, VerifyPool } from "../src/features/verify-pool";
import { scopeKeyOf } from "../src/scope";
import { searchSettingsSchema } from "../src/settings";
import { WebFetcher } from "../src/web/fetch";
import { type PluginSearchBackend, SEARCH_PER_CHAT_PER_MIN, SearchService } from "../src/web/search";
import { FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, PLATFORM, silentLog } from "./helpers";

const chat = { instanceId: INSTANCE, chatId: GROUP_ID, title: "Quiz" };
const prefix = "A".repeat(29);
const question = { question: "Which option ends in 10?", options: [prefix + "10", prefix + "11", "June", "July"], answerIndex: 0 };

function verification() {
  const repos = freshRepos();
  repos.settings.ensureChat({ ...chat, platform: PLATFORM, chatType: "group" });
  const { fake, port } = makePort(repos);
  const pool = { take: () => ({ ...aiQuestionSchema("en").parse(question), source: "ai" as const }) };
  return { fake, pending: repos.verifications, service: new VerificationService(repos, port, pool, silentLog) };
}

test("MK-13: an awaited kick cannot expire a replacement prompt in the same sweep", async () => {
  const { fake, pending, service } = verification();
  const put = (userId: string, expiresAt: number) => pending.put({
    scopeKey: GROUP_SCOPE, userId, mode: "member", expiresAt, attemptsLeft: 2, correctIdx: 0,
    promptRef: { instanceId: INSTANCE, chatId: GROUP_ID, messageId: String(expiresAt) },
  });
  put("A", 1);
  put("B", 2);
  fake.handlers.kick = async (_, userId) => {
    if (userId === "A") put("B", 5000);
  };
  expect(await service.expireDue(100)).toBe(1);
  expect(fake.callsOf("kick").map((c) => c.args[1])).toEqual(["A"]);
  expect(fake.callsOf("deleteMessage").map((c) => c.args[1])).toEqual(["1"]);
  expect(pending.get(GROUP_SCOPE, "B")?.expiresAt).toBe(5000);
  expect(pending.claimExpired(GROUP_SCOPE, "B", 5000, 2)).toBeNull();
  expect(pending.claimExpired(GROUP_SCOPE, "B", 4999)).toBeNull();
  expect(await service.expireDue(5000)).toBe(1);
});

test("MK-14: English answers differing at the end stay distinct on the actual buttons", async () => {
  const { fake, service } = verification();
  await service.startMemberVerification(chat, { id: "77", name: "New" });
  expect(fake.sent[0]!.opts!.buttons!.flat().map((b) => b.text)).toEqual(question.options);
});

test("MK-14: restore discards only questions with colliding rendered labels", () => {
  const entry = { ...question, addedAt: 1, uses: 0 };
  const long = "A".repeat(40);
  const entries = [entry, { ...entry, options: [long + "1", long + "2", "June", "July"] }];
  const pool = new VerifyPool(new FakeLlm(() => ({ text: "" })), () => "s", silentLog, 2, () => false, {
    load: () => JSON.stringify({ v: 1, shelves: { en: { target: 2, entries } } }), save() {},
  });
  expect(pool.sizeOf("en")).toBe(1);
  expect(pool.take("en").options.sort()).toEqual([...question.options].sort());
});

test("MK-15: channel posts without senders count when the bot identity is unavailable", async () => {
  const repos = freshRepos();
  const sourceScopeKey = scopeKeyOf(INSTANCE, "channel", "1");
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "1", chatType: "channel", title: "News" });
  for (let i = 1; i <= 5; i++) {
    repos.messages.upsert({ scopeKey: sourceScopeKey, messageId: String(i), senderId: null, senderName: "News",
      replyToId: null, kind: "text", content: "Post " + i, createdAt: i });
  }
  const llm = new FakeLlm(() => ({ text: "News digest" }));
  const service = new DigestService(repos, llm, "UTC", silentLog, { identity: () => undefined, messageLink: () => null });
  const result = await service.generate({ sourceScopeKey, hours: 24, sessionKey: "test", now: 100 });
  expect(result.messageCount).toBe(5);
  expect(llm.calls).toHaveLength(1);
});

const url = "https://example.com/content";
function web(contentType: string | null, body: BodyInit) {
  return new WebFetcher({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async () => new Response(body, { headers: contentType ? { "content-type": contentType } : {} }),
  });
}

for (const mime of ["application/json", "application/problem+json; charset=windows-1252"]) {
  test("MK-16: UTF-8 JSON ignores markup and misleading charsets in " + mime, async () => {
    const body = JSON.stringify({ sample: "<meta charset=windows-1252>", name: "café" });
    const fetcher = web(mime, body);
    expect(await fetcher.fetchJsonText(url)).toBe(body);
    // A JSON page is read indented (the content, the UTF-8 decoding and the unescaped markup stay as sent).
    expect((await fetcher.fetchClean(url)).text).toBe(JSON.stringify(JSON.parse(body), null, 2));
  });
}

test("MK-16: headerless HTML honors its meta charset", async () => {
  const bytes = new Uint8Array([...new TextEncoder().encode("<meta charset=windows-1252><body>caf"), 0xe9]);
  expect((await web(null, bytes).fetchClean(url, "article")).text).toBe("café");
});

test("MK-16: headerless JSON ignores an embedded HTML charset", async () => {
  const body = JSON.stringify({ sample: "<meta charset=windows-1252>", name: "café" });
  expect(await web(null, new TextEncoder().encode(body)).fetchJsonText(url)).toBe(body);
});

test("MK-16: plain text containing an XML example stays UTF-8", async () => {
  const body = '<?xml encoding="windows-1252"?> café';
  expect((await web("text/plain", body).fetchDocument(url)).body).toBe(body);
});

test("MK-16: HTML and XML still honor their own document encodings", async () => {
  for (const [mime, declaration] of [
    ["text/html", "<meta charset=windows-1252>"],
    ["application/rss+xml", '<?xml version="1.0" encoding="windows-1252"?>'],
  ] as const) {
    const bytes = new Uint8Array([...new TextEncoder().encode(declaration), 0xe9]);
    expect((await web(mime, bytes).fetchDocument(url)).body).toBe(declaration + "é");
  }
});

test("MK-17: full article clipping includes the ellipsis in the budget and reports truncation", async () => {
  for (const length of [200_050, 200_000]) {
    const result = await web("text/html", "<article>" + "a".repeat(length) + "</article>").fetchClean(url, "article", undefined, { full: true });
    expect(result.truncated).toBe(length > 200_000);
    expect(result.text).toHaveLength(200_000);
    expect(result.text.endsWith("…")).toBe(result.truncated);
  }
});

function pluginSearch(backend: PluginSearchBackend) {
  const service = new SearchService({
    settings: () => searchSettingsSchema.parse({ mode: "backend", backend: "plugin", plugin: "test" }),
    llm: { resolveForRequest() { throw new Error("unused"); }, async generate() { throw new Error("unused"); } },
  });
  service.registerProvider("test", backend);
  return service;
}

const query = { query: "news", count: 1 };
async function expectCancelled(search: Promise<unknown>) {
  const outcome = await Promise.race([search.catch((err) => err.message), Bun.sleep(100).then(() => "pending")]);
  expect(outcome).toBe("the search was cancelled");
}

test("MK-18: pre-cancelled searches never dispatch or spend a chat's allowance", async () => {
  let calls = 0;
  const service = pluginSearch({ name: "test", search: async (_, signal) => {
    calls++;
    if (signal.aborted) return new Promise<never>(() => {});
    return [];
  } });
  for (const scopeKey of [null, GROUP_SCOPE]) {
    await expectCancelled(service.search(query, { scopeKey, signal: AbortSignal.abort() }));
  }
  expect(calls).toBe(0);
  for (let i = 0; i < SEARCH_PER_CHAT_PER_MIN; i++) await service.search(query, { scopeKey: GROUP_SCOPE });
  expect(calls).toBe(SEARCH_PER_CHAT_PER_MIN);
}, 1000);

test("MK-18: synchronous cancellation during plugin dispatch settles a hanging search", async () => {
  const controller = new AbortController();
  const service = pluginSearch({ name: "test", search: () => {
    controller.abort();
    return new Promise<never>(() => {});
  } });
  await expectCancelled(service.search(query, { scopeKey: null, signal: controller.signal }));
}, 1000);

test("MK-18: cancellation inside the scope check prevents plugin dispatch", async () => {
  const controller = new AbortController();
  let calls = 0;
  const service = pluginSearch({
    name: "test",
    enabledIn() { controller.abort(); return true; },
    async search() { calls++; return []; },
  });
  await expectCancelled(service.search(query, { scopeKey: GROUP_SCOPE, signal: controller.signal }));
  expect(calls).toBe(0);
});
