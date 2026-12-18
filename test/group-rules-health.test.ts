import { afterEach, expect, test } from "bun:test";
import { describeHint, healthHints, hintId, isHintId, type IdentifiedHint } from "../src/features/health";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { sysStatus } from "../src/tools/system";
import { handleAdminApi, type WebAdminDeps } from "../src/web-admin/routes";
import { BOT, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, PLATFORM, TEST_KEY, toolCtx } from "./helpers";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const { port, fake } = makePort(repos);
  const services = makeServices(repos, port);
  const deps: WebAdminDeps = {
    repos, port, owners: services.owners, llm: services.llm, jobs: services.jobs,
    playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
  };
  const now = Date.now();
  function group(chatId = GROUP_ID) {
    const { scopeKey } = repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId, chatType: "group", title: "Ops" });
    repos.moderation.saveRulesJson(scopeKey, JSON.stringify({ locks: { links: true } }));
    return scopeKey;
  }
  group();
  function record(outcome = "failed", at = now, scopeKey = GROUP_SCOPE) {
    repos.moderation.record({ scopeKey, action: "delete", rule: "lock", outcome }, at);
  }
  const hints = () => healthHints({ repos, now: () => now }).filter((hint) => hint.code === "rules_failing");
  async function api(path = "chats/" + encodeURIComponent(GROUP_SCOPE) + "/rules", method = "GET") {
    const url = new URL("/api/" + path, "http://localhost");
    const req = new Request(url, { method, headers: { "content-type": "application/json" }, body: method === "PUT" ? "{}" : undefined });
    const res = await handleAdminApi(req, url, deps);
    expect(res.status).toBe(200);
    return await res.json() as { channel: unknown; hints: IdentifiedHint[] };
  }
  return { repos, services, fake, now, group, record, hints, api, deps };
}

const hint = { code: "rules_failing", scopeKey: GROUP_SCOPE, title: "Ops", failures: 3, windowHours: 24 } as const;

test("three failures in a day trigger a hint until the latest action succeeds, even within one millisecond", async () => {
  const { services, now, record, hints, api } = fixture();
  record("failed", now - 86_400_001);
  record();
  record();
  expect(hints()).toEqual([]);
  record("failed", now - 1000);
  expect(hints()).toEqual([hint]);
  expect((await api("onboarding")).hints).toContainEqual({ ...hint, id: hintId(hint) });
  services.llm.cooldowns = () => [];
  services.llm.keyCooldowns = () => [];
  const status = await sysStatus.execute({}, toolCtx(services)) as { hints: string[] };
  expect(status.hints).toContain(describeHint(hint));
  expect(describeHint(hint)).toContain(GROUP_SCOPE);
  record("done");
  expect(hints()).toEqual([]);
  expect((await api()).channel).toMatchObject({ recentFailures: 3 });
});

test("disabled rules and departed groups never count toward the five hints", () => {
  const { repos, record, group, hints, now } = fixture();
  for (let i = 0; i < 3; i++) record();
  repos.settings.setMembership(GROUP_SCOPE, false);
  expect(hints()).toEqual([]);
  repos.settings.setMembership(GROUP_SCOPE, true);
  repos.moderation.saveRulesJson(GROUP_SCOPE, "{}");
  expect(hints()).toEqual([]);
  for (let i = 1; i <= 6; i++) {
    const key = group("-" + i);
    for (let j = 0; j < 3; j++) record("failed", now, key);
  }
  expect(hints()).toHaveLength(5);
});

test("rule hint ids accept only a conversation or its digest", () => {
  expect(hintId(hint)).toBe("rules_failing:" + GROUP_SCOPE);
  expect(isHintId(hintId(hint))).toBe(true);
  const id = hintId({ ...hint, scopeKey: "main:chat:!room" });
  expect(id).toMatch(/^rules_failing:h[0-9a-f]{16}$/);
  expect(isHintId(id)).toBe(true);
  for (const part of ["", "global", "h123", "main:chat:", "main:chat:1:2", "main:bad:1", "main:chat:!room"]) {
    expect(isHintId("rules_failing:" + part)).toBe(false);
  }
});

test("GET rules checks the bot itself and treats missing or unavailable membership separately", async () => {
  const { fake, api, record } = fixture();
  fake.port.moderation!.unpin = async () => {};
  const moderation = { unpin: true, banSenderChat: false };
  for (const status of ["admin", "owner", "member", "restricted", "left", "banned"] as const) {
    fake.memberStatus.set(BOT.id, status);
    const botStatus = ["admin", "owner"].includes(status) ? "admin" : ["left", "banned"].includes(status) ? "not_member" : "member";
    expect((await api()).channel).toEqual({ moderation, botStatus, recentFailures: 0 });
  }
  expect(fake.calls[0]?.args).toEqual([GROUP_ID, BOT.id]);
  fake.handlers.getMember = () => ({ role: "admin" });
  expect((await api()).channel).toMatchObject({ botStatus: "admin" });
  fake.handlers.getMember = () => null;
  expect((await api()).channel).toMatchObject({ botStatus: "not_member" });
  fake.handlers.getMember = () => { throw new Error("offline"); };
  expect((await api()).channel).toMatchObject({ botStatus: "unknown" });
  fake.running = false;
  const calls = fake.calls.length;
  expect((await api()).channel).toMatchObject({ botStatus: "unknown" });
  fake.running = true;
  record();
  expect((await api(undefined, "PUT")).channel).toEqual({ moderation, recentFailures: 1 });
  Object.assign(fake.port, { moderation: undefined });
  expect((await api()).channel).toMatchObject({ moderation: null, botStatus: "unknown" });
  expect(fake.calls).toHaveLength(calls);
});

test("GET rules tolerates missing optional dependencies", async () => {
  const { deps, api } = fixture();
  deps.repos = { ...deps.repos, moderation: undefined };
  deps.port = undefined;
  expect((await api()).channel).toEqual({ moderation: null, botStatus: "unknown", recentFailures: 0 });
});

test("GET rules cancels only the slow lookup even when a driver ignores cancellation", async () => {
  const { fake, api } = fixture();
  let fast: AbortSignal | undefined;
  fake.port.directory!.getMember = async (_chat, _user, s) => {
    fast = s;
    return null;
  };
  expect((await api()).channel).toMatchObject({ botStatus: "not_member" });
  let signal: AbortSignal | undefined;
  fake.port.directory!.getMember = (_chat, _user, s) => {
    signal = s;
    return new Promise(() => {});
  };
  expect((await api()).channel).toMatchObject({ botStatus: "unknown" });
  expect(signal?.aborted).toBe(true);
  expect(fast?.aborted).toBe(false);
}, 4000);
