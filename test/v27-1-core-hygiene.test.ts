import { afterEach, expect, test } from "bun:test";
import { CommandRouter } from "../src/agent/commands";
import { turnQueueKey, turnSessionKey } from "../src/agent/conversation";
import { startFreshContext } from "../src/agent/fresh-context";
import { recordInbound } from "../src/agent/inbound";
import { ReplyStream } from "../src/agent/reply-stream";
import { collectEvidence } from "../src/learning/evidence";
import { FAILING_MIN_USES } from "../src/learning/skills";
import { Logger, redact, registerSecret } from "../src/logger";
import { ProfileStore } from "../src/memory/profile";
import { hiddenMarker, PrivacyGuard } from "../src/privacy";
import { scopeFromKey } from "../src/scope";
import { GROUP_SCOPE, inbound, logLines, makePort, OWNER_DM, OWNER_ID, silentLog } from "./helpers";
import { closeAll, DAY, learningWorld, newRepos, outcome } from "./learning-helpers";

afterEach(closeAll);

test("/new resets only DM topic 10, leaving topic 20's lane, summary and upstream session alone", () => {
  const repos = newRepos();
  const dm = scopeFromKey(OWNER_DM);
  const lane = (thread?: string) => turnQueueKey(dm, OWNER_ID, thread);
  const session = (thread?: string) => turnSessionKey("base", dm, OWNER_ID, thread);
  expect(lane()).toBe(OWNER_DM);
  expect(session()).toBe("base");
  expect(session("10")).not.toBe(session());
  expect(session("10")).not.toBe(session("20"));
  expect(session("20")).toBe(turnSessionKey("base", dm, null, "20"));

  const seed = (threadId: string) => {
    recordInbound(repos, inbound({ threadId, messageId: threadId, text: "request " + threadId }));
    repos.summaries.upsert({ scopeKey: OWNER_DM, threadId, summary: "summary " + threadId, lastMsgId: "1", msgCount: 1 });
    return repos.sessionEvents.append({
      scopeKey: OWNER_DM, threadId, laneKey: lane(threadId), callerId: OWNER_ID, turnId: threadId,
      seq: 0, kind: "user", content: "request " + threadId,
    });
  };
  const throughId = seed("10");
  seed("20");
  const summary = repos.summaries.get(OWNER_DM, "20");
  expect(startFreshContext(repos, dm, OWNER_ID, "10")).toEqual({ lane: true, conversation: true });
  expect(repos.sessionEvents.latestCompaction(lane("10"))).toMatchObject({ content: "", meta: { fresh: true, throughId } });
  expect(repos.sessionEvents.laneTurns(lane("10"), 20, throughId)).toEqual([]);
  expect(repos.summaries.get(OWNER_DM, "10")).toMatchObject({ summary: "", lastMsgId: "10" });
  expect(repos.sessionEvents.latestCompaction(lane("20"))).toBeNull();
  expect(repos.sessionEvents.laneTurns(lane("20")).map(t => t.turnId)).toEqual(["20"]);
  expect(repos.summaries.get(OWNER_DM, "20")).toEqual(summary);
});

test("/new in the main DM ignores newer topics and keeps its watermark when main history expires", () => {
  const repos = newRepos();
  const dm = scopeFromKey(OWNER_DM);
  const topic = turnQueueKey(dm, OWNER_ID, "A");
  const shared = { scopeKey: OWNER_DM, laneKey: OWNER_DM, callerId: OWNER_ID, seq: 0 };
  const old = repos.sessionEvents.append({ ...shared, kind: "user", turnId: "old", threadId: "A", content: "old" });
  const marker = repos.sessionEvents.append({ ...shared, kind: "compaction", turnId: "reset", content: "",
    meta: { fresh: true, throughId: old } });
  expect(repos.sessionEvents.latestCompaction(topic, "A")?.id).toBe(marker);
  let main = 0;
  for (const [i, threadId] of [undefined, "A", undefined, "A"].entries()) {
    const messageId = String(i + 1);
    recordInbound(repos, inbound({ threadId, messageId, text: messageId, timestampMs: 100 + i }));
    const id = repos.sessionEvents.append({ ...shared, threadId, turnId: messageId, kind: "user", content: messageId });
    if (!threadId) main = id;
  }
  expect(startFreshContext(repos, dm, OWNER_ID, undefined)).toEqual({ lane: true, conversation: true });
  expect(repos.sessionEvents.latestCompaction(OWNER_DM, "")?.meta.throughId).toBe(main);
  expect(repos.sessionEvents.latestCompaction(topic, "A")?.id).toBe(marker);
  expect(repos.summaries.get(OWNER_DM)).toMatchObject({ summary: "", lastMsgId: "3" });
  expect(repos.messages.recent(OWNER_DM, 1)[0]?.messageId).toBe("4");
  expect(repos.messages.after(OWNER_DM, undefined, "3")).toEqual([]);
  repos.messages.deleteMany(OWNER_DM, ["1", "3"]);
  repos.summaries.upsert({ scopeKey: OWNER_DM, summary: "expired", lastMsgId: "3", msgCount: 2 });
  expect(startFreshContext(repos, dm, OWNER_ID, undefined).conversation).toBe(true);
  expect(repos.summaries.get(OWNER_DM)).toMatchObject({ summary: "", lastMsgId: "3", msgCount: 2 });
  expect(startFreshContext(repos, dm, OWNER_ID, undefined).conversation).toBe(false);
});

test("old shared DM transcripts remain available only in their topic until a fresh cut", () => {
  const repos = newRepos();
  const dm = scopeFromKey(OWNER_DM);
  for (const threadId of ["10", "20"]) {
    repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey: OWNER_DM, threadId, callerId: OWNER_ID,
      turnId: threadId, seq: 0, kind: "user", content: threadId });
  }
  const lane = turnQueueKey(dm, OWNER_ID, "10");
  expect(repos.sessionEvents.laneTurns(lane, 20, 0, "10").map(t => t.turnId)).toEqual(["10"]);
  // Evidence uses the lane recorded on the outcome, without a topic filter.
  const now = Date.now();
  repos.outcomes.record(outcome({ turnId: "10", startedAt: now, endedAt: now }));
  const evidence = collectEvidence(repos, {
    kind: "owner", scopeKey: OWNER_DM, callerId: OWNER_ID, traces: [{ id: 1, turnId: "10" }],
  }, { now, scrub: text => text });
  expect(evidence.transcripts.join("")).toContain("user: 10");
  expect(evidence.transcripts.join("")).not.toContain("user: 20");
  repos.summaries.upsert({ scopeKey: OWNER_DM, threadId: "10", summary: "expired history", lastMsgId: "7", msgCount: 7 });
  expect(startFreshContext(repos, dm, OWNER_ID, "10")).toEqual({ lane: true, conversation: true });
  expect(repos.summaries.get(OWNER_DM, "10")?.summary).toBe("");
  const cut = repos.sessionEvents.latestCompaction(lane, "10")!;
  expect(repos.sessionEvents.laneTurns(lane, 20, Number(cut.meta.throughId), "10")).toEqual([]);
});

test("reactivation gives a failing skill a fresh track record exactly once", () => {
  const { skills, repos, learning } = learningWorld({ settings: { learningMode: "auto" } });
  const id = "brief";
  skills.create({ id, content: "---\nname: Brief\ndescription: Summarize\n---\nWrite a summary." });
  const fail = () => {
    repos.skills.markUsed([id]);
    repos.skills.markFailed([id]);
  };
  for (let i = 0; i < FAILING_MIN_USES; i++) fail();
  const now = Date.now();
  expect(learning.skillLifecycle.retireStale(now)).toBe(1);
  const retired = repos.skills.get(id)!;
  expect(retired.enabled).toBe(false);
  expect(repos.skills.setEnabled(id, true)).toBe(true);
  const fresh = repos.skills.get(id)!;
  expect(fresh).toMatchObject({ enabled: true, recentUses: 0, recentFails: 0, useCount: FAILING_MIN_USES });
  expect(fresh.trackedSince!).toBeGreaterThan(retired.trackedSince!);
  expect(learning.skillLifecycle.retireStale(now + DAY)).toBe(0);
  for (let i = 1; i < FAILING_MIN_USES; i++) fail();
  repos.skills.setEnabled(id, true);
  expect(repos.skills.get(id)).toMatchObject({
    trackedSince: fresh.trackedSince, recentUses: FAILING_MIN_USES - 1, recentFails: FAILING_MIN_USES - 1,
  });
  expect(learning.skillLifecycle.retireStale(now + 2 * DAY)).toBe(0);
  fail();
  expect(learning.skillLifecycle.retireStale(now + 3 * DAY)).toBe(1);
  expect(repos.skills.get(id)?.enabled).toBe(false);
});

test("media strips format controls from tags and masks split credentials without breaking caption emoji", async () => {
  const repos = newRepos();
  const privacy = new PrivacyGuard({ isOwnerDm: key => key === OWNER_DM, log: silentLog });
  const { fake, port } = makePort(repos, undefined, privacy);
  registerSecret("sk-secret-123456");
  const split = "sk-sec\u200Bret-123456";
  const family = "👨‍👩‍👧‍👦";
  const controls = "\u200B\u200C\u200D\u202E\u2060\uFEFF";
  const caption = family + " " + split + " " + family;
  const safe = family + " " + hiddenMarker() + " " + family;
  fake.port.sendMedia = async (_, media) => {
    expect(media).toMatchObject({ title: "Track " + hiddenMarker(), performer: hiddenMarker(), caption: safe });
    return "123";
  };
  await port.sendMedia(GROUP_SCOPE, { kind: "audio", bytes: Uint8Array.of(1), filename: "track.mp3",
    title: "Track" + controls + " " + split, performer: split + controls, caption });
  expect(repos.messages.get(GROUP_SCOPE, "123")?.content).toContain(safe);
  expect(privacy.forChat(OWNER_DM, caption)).toBe(safe);
  expect(privacy.settled(family + " sk-sec\u200Bret")).toBe(family + " ");
  expect(redact("a secret\u202Eonly " + family)).toBe("a secret\u202Eonly " + family);
  expect(redact("sk-sec" + controls + "ret-123456")).toBe("<redacted>");
  expect(redact("Bearer abcd\u2060efgh")).toBe("Bearer <redacted>");
  expect(redact("Bearer abcd\u2060efgh\nNext line")).toBe("Bearer <redacted>\nNext line");
  expect(redact("sk-sec\nret-123456")).toBe("<redacted>");
});

test("streaming withholds a credential across control-only chunks and scrubs the reply and log", async () => {
  const repos = newRepos();
  const privacy = new PrivacyGuard({ isOwnerDm: () => true, log: silentLog });
  const { fake, port } = makePort(repos, undefined, privacy);
  registerSecret("alpha!beta gamma");
  const family = "👨‍👩‍👧‍👦";
  const stream = new ReplyStream({ port, mode: "draft", scopeKey: OWNER_DM, streaming: true,
    locale: "en", reply: {}, settle: text => port.settle(text) });
  let text = family + " ";
  stream.sink!.text(text);
  for (const piece of ["alpha!", "\u200B", "be", "\u2060\u200D", "ta ", "gam"]) {
    stream.sink!.text(piece);
    text += piece;
    expect(port.settle(text)).toBe(family + " ");
    expect(stream.partial()).toBe(family);
  }
  const end = "ma " + family;
  stream.sink!.text(end);
  text += end;
  await stream.finish(text);
  expect(fake.sentTexts.at(-1)).toBe(family + " " + hiddenMarker() + " " + family);
  new Logger().warn(text, { note: "alpha!be\u0000ta gamma" });
  expect(JSON.parse(logLines.at(-1)!)).toMatchObject({ msg: family + " <redacted> " + family, note: "<redacted>" });
});

test("/usage reports every slot separately even on a shared model, with failures and missing prices", async () => {
  const repos = newRepos();
  const scope = recordInbound(repos, inbound({ text: "/usage" }));
  repos.settings.updateChatConfig(scope.key, { locale: "en" });
  const base = { providerId: "p", modelId: "shared" };
  for (const slot of ["decision", "music", "image", "tts", "stt", "embedding"]) {
    repos.usage.record({ ...base, slot, costMicroUsd: 250_000 });
  }
  repos.usage.record({ ...base, slot: "music", ok: false });
  repos.usage.record({ ...base, slot: "video", costMicroUsd: null });
  const { port, fake } = makePort(repos);
  const router = new CommandRouter({ repos, port, profiles: new ProfileStore(repos), log: silentLog });
  await router.run(router.match("/usage", scope, undefined)!, {
    scope, chatTitle: "DM", messageId: "1",
    caller: { id: OWNER_ID, name: "Owner", isOwner: true, isAdmin: false, caps: new Set(["chat"]) },
  });
  const text = fake.sentTexts.join("\n");
  expect(text).toContain("Calls 8 · Failed 1");
  expect(text).toContain("Estimated cost · $1.50 · Unpriced calls 1");
  expect(text).toContain("<code>decision</code> Decisions — Calls 1 · Failed 0 · $0.25");
  expect(text).toContain("<code>music</code> Music generation — Calls 2 · Failed 1 · $0.25");
  expect(text).toContain("<code>video</code> Video generation — Calls 1 · Failed 0 · no price");
  for (const slot of ["image", "tts", "stt", "embedding"]) expect(text).toContain("<code>" + slot + "</code>");
  expect(text).toContain("<code>p/shared</code> — Calls 8 · Failed 1 · $1.50 · Unpriced calls 1");
});
