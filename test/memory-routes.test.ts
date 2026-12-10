import { describe, expect, test } from "bun:test";
import type { NewEpisode } from "../src/db/repo/episodes";
import { registerSecret } from "../src/logger";
import { PROFILE_MAX_ENTRIES } from "../src/memory/profile";
import { profileScopeKey } from "../src/scope";
import { handleMemoryApi, type MemoryApiDeps } from "../src/web-admin/memory-routes";
import { freshRepos, GROUP_SCOPE, INSTANCE, PLATFORM } from "./helpers";

const ALICE = "2001";
const BOB = "2002";
const ALICE_PROFILE = profileScopeKey(INSTANCE, ALICE);
const BOB_PROFILE = profileScopeKey(INSTANCE, BOB);

function rig(over: Partial<MemoryApiDeps> = {}) {
  const repos = freshRepos();
  repos.channels.create({ id: INSTANCE, pluginId: "channel-fake", platform: PLATFORM, name: "Main", enabled: true });
  const deps: MemoryApiDeps = { repos, ...over };
  const call = async (method: string, path: string, json?: unknown, contentType = "application/json") => {
    const url = new URL(`http://localhost/api/${path}`);
    const req = new Request(url, {
      method,
      ...(json === undefined ? {} : { headers: { "content-type": contentType }, body: JSON.stringify(json) }),
    });
    const res = await handleMemoryApi(req, url, deps);
    if (res === null) return { status: null as number | null, body: null as any, raw: "" };
    const raw = await res.text();
    return { status: res.status as number | null, body: raw ? JSON.parse(raw) : null, raw };
  };
  const profileFact = (scopeKey: string, userId: string, fact: string, visibility: "private" | "everywhere" = "private") =>
    repos.memories.save({ scopeKey, targetUserId: userId, fact, createdBy: userId, category: "preference", source: "auto", visibility });
  return { repos, deps, call, profileFact };
}

function episode(over: Partial<NewEpisode> = {}): NewEpisode {
  return {
    scopeKey: GROUP_SCOPE, threadId: "", laneKey: `${GROUP_SCOPE}|${ALICE}`, callerId: ALICE, authority: {},
    title: "Checked the server", request: "check the server", actions: "web_fetch_clean", result: "It is up.", outcome: "done",
    tools: [], turnCount: 1, firstEventId: 1, lastEventId: 2, startedAt: 1_000, endedAt: 2_000, ...over,
  };
}

describe("people and profiles", () => {
  test("people lists every profile with the known name, and never a conversation", async () => {
    const r = rig();
    r.repos.acl.upsertUser({ platform: PLATFORM, userId: ALICE, username: "alice", displayName: "Alice A.", isBot: false });
    r.profileFact(ALICE_PROFILE, ALICE, "Call me Al", "everywhere");
    r.profileFact(ALICE_PROFILE, ALICE, "Lives in Lisbon");
    r.profileFact(BOB_PROFILE, BOB, "Works nights");
    r.repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "The group is about gardening", createdBy: ALICE });

    const res = await r.call("GET", "memories/people");
    expect(res.status).toBe(200);
    expect(res.body.maxEntries).toBe(PROFILE_MAX_ENTRIES);
    const people = res.body.people as Array<Record<string, unknown>>;
    expect(people.map((p) => p.scopeKey).sort()).toEqual([ALICE_PROFILE, BOB_PROFILE].sort());
    expect(people.find((p) => p.userId === ALICE)).toMatchObject({
      instanceId: INSTANCE, platform: PLATFORM, displayName: "Alice A.", username: "alice", entries: 2, shared: 1,
    });
    // Someone the bot has no user record of is still listed, without a name.
    expect(people.find((p) => p.userId === BOB)).toMatchObject({ displayName: null, username: null, entries: 1, shared: 0 });
  });

  test("a profile is read and cleared by its own scope key only", async () => {
    const r = rig();
    const kept = r.profileFact(ALICE_PROFILE, ALICE, "Call me Al", "everywhere");
    const gone = r.profileFact(ALICE_PROFILE, ALICE, "Lives in Lisbon");
    r.profileFact(BOB_PROFILE, BOB, "Works nights");

    const shown = await r.call("GET", `memories/profile?scope=${encodeURIComponent(ALICE_PROFILE)}`);
    expect(shown.status).toBe(200);
    expect(shown.body.memories.map((m: { fact: string }) => m.fact).sort()).toEqual(["Call me Al", "Lives in Lisbon"]);

    // A conversation or `global` is not a profile.
    for (const scope of [GROUP_SCOPE, "global", "nonsense"]) {
      const bad = await r.call("GET", `memories/profile?scope=${encodeURIComponent(scope)}`);
      expect(bad.status).toBe(400);
      expect(bad.body).toMatchObject({ code: "INVALID_INPUT", field: "scope" });
    }
    expect((await r.call("GET", "memories/profile")).status).toBe(400);

    const one = await r.call("DELETE", `memories/profile?scope=${encodeURIComponent(ALICE_PROFILE)}&id=${gone.id}`);
    expect(one.body).toEqual({ deleted: 1 });
    expect((await r.call("DELETE", `memories/profile?scope=${encodeURIComponent(ALICE_PROFILE)}&id=${gone.id}`)).status).toBe(404);
    // An entry of another person is not reachable through this profile.
    const bobs = r.repos.memories.listFiltered(BOB_PROFILE)[0]!;
    expect((await r.call("DELETE", `memories/profile?scope=${encodeURIComponent(ALICE_PROFILE)}&id=${bobs.id}`)).status).toBe(404);
    expect((await r.call("DELETE", `memories/profile?scope=${encodeURIComponent(ALICE_PROFILE)}&id=abc`)).status).toBe(400);

    const all = await r.call("DELETE", `memories/profile?scope=${encodeURIComponent(ALICE_PROFILE)}`);
    expect(all.body).toEqual({ deleted: 1 });
    expect(r.repos.memories.get(ALICE_PROFILE, kept.id)).toBeNull();
    expect(r.repos.memories.countByScope(BOB_PROFILE)).toBe(1);
  });

  test("registered secrets are masked in what the console receives", async () => {
    const r = rig();
    const secret = "sk-memory-routes-secret-0001";
    registerSecret(secret);
    r.profileFact(ALICE_PROFILE, ALICE, `My key is ${secret}`);
    const shown = await r.call("GET", `memories/profile?scope=${encodeURIComponent(ALICE_PROFILE)}`);
    expect(shown.raw).not.toContain(secret);
  });
});

describe("retired memories", () => {
  test("lists what was retired with the reason, pages it, and restores it", async () => {
    const r = rig();
    const old = r.repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "The meetup is on Tuesday", createdBy: ALICE });
    const next = r.repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "The meetup is on Thursday", createdBy: ALICE });
    const other = r.repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "Bring snacks", createdBy: ALICE });
    expect(r.repos.memories.retire(GROUP_SCOPE, old.id, "superseded", { by: next.id, at: 5_000 })).toBe(true);
    expect(r.repos.memories.retire(GROUP_SCOPE, other.id, "unused", { at: 6_000 })).toBe(true);

    const listed = await r.call("GET", `memories/retired?scope=${encodeURIComponent(GROUP_SCOPE)}`);
    expect(listed.status).toBe(200);
    expect(listed.body.total).toBe(2);
    const retired = listed.body.memories.find((m: { id: number }) => m.id === old.id);
    expect(retired).toMatchObject({ fact: "The meetup is on Tuesday", supersededAt: 5_000, supersededBy: next.id, supersededReason: "superseded" });

    const page = await r.call("GET", `memories/retired?scope=${encodeURIComponent(GROUP_SCOPE)}&limit=1&offset=1`);
    expect(page.body.total).toBe(2);
    expect(page.body.memories).toHaveLength(1);
    expect((await r.call("GET", `memories/retired?scope=${encodeURIComponent(GROUP_SCOPE)}&limit=0`)).status).toBe(400);
    expect((await r.call("GET", "memories/retired?scope=nonsense")).status).toBe(400);

    const restored = await r.call("POST", "memories/restore", { scopeKey: GROUP_SCOPE, id: old.id });
    expect(restored.status).toBe(200);
    expect(restored.body.memory).toMatchObject({ id: old.id, supersededAt: null });
    expect(r.repos.memories.get(GROUP_SCOPE, old.id)?.fact).toBe("The meetup is on Tuesday");
    expect(r.repos.memories.countRetired(GROUP_SCOPE)).toBe(1);

    // It is live now: a second restore finds nothing retired.
    const again = await r.call("POST", "memories/restore", { scopeKey: GROUP_SCOPE, id: old.id });
    expect(again.status).toBe(404);
    expect(again.body.code).toBe("MEMORY_NOT_FOUND");
  });

  test("restore refuses a live twin, a full profile, another scope's id and malformed requests", async () => {
    const r = rig();
    const old = r.repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "Bring snacks", createdBy: ALICE });
    r.repos.memories.retire(GROUP_SCOPE, old.id, "merged");
    r.repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "bring snacks!", createdBy: ALICE });
    const twin = await r.call("POST", "memories/restore", { scopeKey: GROUP_SCOPE, id: old.id });
    expect(twin.status).toBe(409);
    expect(twin.body.code).toBe("MEMORY_DUPLICATE");
    expect(r.repos.memories.get(GROUP_SCOPE, old.id)).toBeNull();

    // The id belongs to the group, not to this profile.
    expect((await r.call("POST", "memories/restore", { scopeKey: ALICE_PROFILE, id: old.id })).status).toBe(404);

    const spare = r.profileFact(ALICE_PROFILE, ALICE, "Entry that was replaced");
    r.repos.memories.retire(ALICE_PROFILE, spare.id, "superseded");
    for (let i = 0; i < PROFILE_MAX_ENTRIES; i++) r.profileFact(ALICE_PROFILE, ALICE, `Distinct entry number ${i} about topic ${i * 7}`);
    const full = await r.call("POST", "memories/restore", { scopeKey: ALICE_PROFILE, id: spare.id });
    expect(full.status).toBe(409);
    expect(full.body.code).toBe("MEMORY_FULL");

    expect((await r.call("POST", "memories/restore", { scopeKey: GROUP_SCOPE, id: old.id, extra: true })).status).toBe(400);
    expect((await r.call("POST", "memories/restore", { scopeKey: GROUP_SCOPE, id: "1" })).status).toBe(400);
    expect((await r.call("POST", "memories/restore", { scopeKey: GROUP_SCOPE, id: old.id }, "text/plain")).status).toBe(415);
  });
});

describe("episodes", () => {
  test("lists a conversation's records newest first, pages them and masks secrets", async () => {
    const r = rig();
    const secret = "sk-episode-routes-secret-0002";
    registerSecret(secret);
    r.repos.acl.upsertUser({ platform: PLATFORM, userId: ALICE, username: "alice", displayName: "Alice A.", isBot: false });
    const first = r.repos.episodes.insert(episode({ title: "First", lastEventId: 2 }));
    const second = r.repos.episodes.insert(episode({ title: "Second", result: `token ${secret}`, firstEventId: 3, lastEventId: 4 }));
    const third = r.repos.episodes.insert(episode({ title: "Third", callerId: BOB, laneKey: `${GROUP_SCOPE}|${BOB}`, firstEventId: 5, lastEventId: 6 }));

    const page = await r.call("GET", `episodes?scope=${encodeURIComponent(GROUP_SCOPE)}&limit=2`);
    expect(page.status).toBe(200);
    expect(page.body.total).toBe(3);
    expect(page.body.episodes.map((e: { id: number }) => e.id)).toEqual([third, second]);
    expect(page.body.nextBefore).toBe(second);
    expect(page.raw).not.toContain(secret);
    // A caller the bot has seen is named; an unknown one keeps only the id.
    expect(page.body.episodes.map((e: { callerId: string; callerName: string | null }) => [e.callerId, e.callerName])).toEqual([[BOB, null], [ALICE, "Alice A."]]);
    // Internal fields stay inside.
    expect(page.body.episodes[0]).not.toHaveProperty("authority");
    expect(page.body.episodes[0]).not.toHaveProperty("laneKey");

    const rest = await r.call("GET", `episodes?scope=${encodeURIComponent(GROUP_SCOPE)}&limit=2&before=${page.body.nextBefore}`);
    expect(rest.body.episodes.map((e: { id: number }) => e.id)).toEqual([first]);
    expect(rest.body.nextBefore).toBeNull();

    const scopes = await r.call("GET", "episodes/scopes");
    expect(scopes.body.scopes).toEqual([expect.objectContaining({ scopeKey: GROUP_SCOPE, episodes: 3 })]);

    for (const bad of ["episodes", "episodes?scope=global", `episodes?scope=${encodeURIComponent(ALICE_PROFILE)}`, `episodes?scope=${encodeURIComponent(GROUP_SCOPE)}&limit=500`]) {
      expect((await r.call("GET", bad)).status).toBe(400);
    }
  });

  test("deletes one record, one person's records, or all of a conversation", async () => {
    const r = rig();
    const a1 = r.repos.episodes.insert(episode({ lastEventId: 2 }));
    r.repos.episodes.insert(episode({ firstEventId: 3, lastEventId: 4 }));
    r.repos.episodes.insert(episode({ callerId: BOB, laneKey: `${GROUP_SCOPE}|${BOB}`, firstEventId: 5, lastEventId: 6 }));
    const scope = encodeURIComponent(GROUP_SCOPE);

    expect((await r.call("DELETE", `episodes/${a1}?scope=${scope}`)).body).toEqual({ deleted: 1 });
    const missing = await r.call("DELETE", `episodes/${a1}?scope=${scope}`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("EPISODE_NOT_FOUND");
    expect((await r.call("DELETE", `episodes/abc?scope=${scope}`)).status).toBe(400);
    expect((await r.call("DELETE", `episodes/1`)).status).toBe(400);

    expect((await r.call("DELETE", `episodes?scope=${scope}&callerId=${ALICE}`)).body).toEqual({ deleted: 1 });
    expect(r.repos.episodes.count(GROUP_SCOPE)).toBe(1);
    expect((await r.call("DELETE", `episodes?scope=${scope}&callerId=${encodeURIComponent("not an id")}`)).status).toBe(400);
    expect((await r.call("DELETE", `episodes?scope=${scope}`)).body).toEqual({ deleted: 1 });
    expect(r.repos.episodes.count(GROUP_SCOPE)).toBe(0);
  });

  test("the sweep endpoint runs the writer and reports what it did; without one it says so", async () => {
    let runs = 0;
    const r = rig({ recordEpisodes: async () => ({ lanes: 2, written: ++runs, summarized: 0 }) });
    const done = await r.call("POST", "episodes/sweep");
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ lanes: 2, written: 1, summarized: 0 });
    expect((await r.call("GET", "episodes/sweep")).status).toBeNull();

    const off = rig();
    expect((await off.call("POST", "episodes/sweep")).status).toBe(503);
  });
});

describe("routing", () => {
  test("paths of other modules are left alone", async () => {
    const r = rig();
    for (const [method, path] of [
      ["GET", "memories"], ["GET", "memories/scopes"], ["POST", "memories"], ["DELETE", "memories/12"],
      ["GET", "memories/retired/extra/deep"], ["PUT", "memories/people"], ["GET", "providers"], ["POST", "episodes/scopes"],
    ] as const) {
      expect((await r.call(method, path)).status).toBeNull();
    }
  });
});
