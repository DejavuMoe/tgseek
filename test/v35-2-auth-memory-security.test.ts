import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { AdminCache, ADMIN_CACHE_MAX_STALE_MS, ADMIN_CACHE_TTL_MS, AuthService, OwnerDirectory } from "../src/auth";
import { KbImporter } from "../src/kb/import";
import { KbSyncError, KbSyncService } from "../src/kb/sync";
import { createToolExecutor } from "../src/tools";
import {
  FakeChannel,
  freshRepos,
  groupScope,
  INSTANCE,
  makePort,
  makeServices,
  OWNER_ID,
  silentLog,
  toolCtx,
} from "./helpers";
import { TaskTracker } from "../src/util/tasks";

const GROUP_SCOPE = groupScope("-100777");
const GROUP = { instanceId: INSTANCE, chatId: "-100777" };

function authWorld() {
  const repos = freshRepos();
  const fake = new FakeChannel();
  const { port, channels } = makePort(repos, fake);
  const admins = new AdminCache(channels, silentLog, { ttlMs: ADMIN_CACHE_TTL_MS, maxStaleMs: ADMIN_CACHE_MAX_STALE_MS });
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { admins, auth });
  return { repos, fake, admins, auth, executor, services };
}

describe("v0.6.35 auth and memory security", () => {
  test("serves a fresh cached administrator list without refetching within the TTL", async () => {
    const { fake, admins } = authWorld();
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      fake.admins = [{ id: "51", status: "admin" }];
      expect((await admins.get(GROUP)).ids.has("51")).toBe(true);
      now += ADMIN_CACHE_TTL_MS - 1;
      fake.admins = [];
      const cached = await admins.get(GROUP);
      expect(cached.ids.has("51")).toBe(true);
      expect(fake.callsOf("listAdministrators")).toHaveLength(1);
      expect(cached.fetchFailed).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });

  test("uses stale administrators only during the bounded grace window and marks the failed refresh", async () => {
    const { fake, admins } = authWorld();
    const realNow = Date.now;
    let now = 2_000_000;
    Date.now = () => now;
    try {
      fake.admins = [{ id: "51", status: "admin" }];
      const fresh = await admins.get(GROUP);
      fake.handlers.listAdministrators = () => { throw new Error("platform unavailable"); };
      now += ADMIN_CACHE_TTL_MS + 1;
      const stale = await admins.get(GROUP);
      expect(stale.ids.has("51")).toBe(true);
      expect(stale.fetchFailed).toBe(true);
      expect(stale.fetchedAt).toBe(fresh.fetchedAt);
      expect(stale.fetchedAt).not.toBe(now);
    } finally {
      Date.now = realNow;
    }
  });

  test("fails closed after stale grace, revoking chat_admin capabilities, then accepts recovered data", async () => {
    const { repos, fake, admins, auth } = authWorld();
    repos.acl.grant(GROUP_SCOPE, "role", "chat_admin", ["chat"], OWNER_ID);
    const realNow = Date.now;
    let now = 3_000_000;
    Date.now = () => now;
    try {
      fake.admins = [{ id: "51", status: "admin" }];
      const fresh = await admins.get(GROUP);
      fake.handlers.listAdministrators = () => { throw new Error("platform unavailable"); };
      now = fresh.fetchedAt + ADMIN_CACHE_MAX_STALE_MS + 1;
      const failed = await admins.get(GROUP);
      expect(failed.listed).toBe(false);
      expect(failed.ids.size).toBe(0);
      expect(failed.fetchFailed).toBe(true);
      expect(await admins.isAdmin(GROUP, "51")).toBe(false);
      expect((await auth.capabilitiesFor("51", { ...GROUP, type: "chat", key: GROUP_SCOPE })).has("chat")).toBe(false);

      fake.handlers.listAdministrators = () => [{ id: "52", name: "new admin", isBot: false, status: "admin" }];
      now += 1;
      const recovered = await admins.get(GROUP);
      expect(recovered.listed).toBe(true);
      expect(recovered.fetchFailed).toBe(false);
      expect(await admins.isAdmin(GROUP, "51")).toBe(false);
      expect(await admins.isAdmin(GROUP, "52")).toBe(true);
    } finally {
      Date.now = realNow;
    }
  });

  test("refuses group rule memory saves by ordinary members but preserves fact saves", async () => {
    const { repos, executor, services } = authWorld();
    const call = (args: unknown) => executor.execute({ id: "save", name: "memory_save", argumentsJson: JSON.stringify(args) }, toolCtx(services, {
      callerId: "7", caps: ["chat"], scopeKey: GROUP_SCOPE,
    }));
    const refused = await call({ scope: "current", category: "rule", pinned: false, fact: "Members must use the shared format." });
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("Only owners, moderators");
    expect(repos.memories.listRecent(GROUP_SCOPE)).toHaveLength(0);

    const saved = await call({ scope: "current", category: "fact", pinned: false, fact: "The group mascot is a quokka." });
    expect(saved.isError).toBe(false);
    expect(repos.memories.listRecent(GROUP_SCOPE).map((m) => m.fact)).toEqual(["The group mascot is a quokka."]);
  });

  test("allows rule memory saves for a group moderator, owner, and the user in their own DM", async () => {
    const { repos, executor, services } = authWorld();
    const save = (callerId: string, caps: NonNullable<Parameters<typeof toolCtx>[1]>["caps"], scopeKey: string, fact: string) =>
      executor.execute({ id: fact, name: "memory_save", argumentsJson: JSON.stringify({ scope: "current", category: "rule", pinned: false, fact }) }, toolCtx(services, { callerId, caps, scopeKey }));
    expect((await save("8", ["chat", "mod"], GROUP_SCOPE, "Moderators may pin notices.")).isError).toBe(false);
    expect((await save(OWNER_ID, ["chat", "mod", "acl", "system"], GROUP_SCOPE, "The owner may set group rules.")).isError).toBe(false);
    const ownDm = `main:dm:7`;
    expect((await save("7", ["chat"], ownDm, "I prefer concise answers.")).isError).toBe(false);
    expect(repos.memories.listRecent(GROUP_SCOPE).filter((m) => m.category === "rule")).toHaveLength(2);
    expect(repos.memories.listRecent(ownDm).map((m) => m.fact)).toEqual(["I prefer concise answers."]);
  });

  test("cleans the source document row when rollback file removal throws", async () => {
    const repos = freshRepos();
    const files = { remove: () => { throw new Error("KB_NOT_FOUND"); } };
    let sync!: KbSyncService;
    const importer: Pick<KbImporter, "importFile"> = {
      importFile: async () => {
        sync.update(source.id, { name: "edited while running" });
        return { replaced: false } as Awaited<ReturnType<KbImporter["importFile"]>>;
      },
    };
    sync = new KbSyncService({ repos, files, importer, tasks: new TaskTracker(), log: silentLog });
    sync.registerImporter({
      pluginId: "test-plugin",
      id: "pages",
      name: "Pages",
      sourceSchema: z.object({}),
      fetch: async () => ({ documents: [{ path: "new.md", content: "# New" }], complete: false }),
    });
    const source = sync.create({
      pluginId: "test-plugin", importerId: "pages", name: "Source", scopeKey: GROUP_SCOPE, folder: "handbook", config: {}, createdBy: "test",
    });
    await expect(sync.run(source.id)).rejects.toMatchObject({ code: "KB_SOURCE_STALE" } satisfies Partial<KbSyncError>);
    expect(repos.kbSources.docs(source.id)).toEqual([]);
  });
});
