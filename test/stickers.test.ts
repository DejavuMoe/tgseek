import { describe, expect, test } from "bun:test";
import { MAX_PROMPT_STICKERS, STICKER_COOLDOWN_MS, StickerService, formatStickerIndex } from "../src/bot/stickers";
import { scopeForChat, CAPABILITIES } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { FakeApi, freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

function setup() {
  const repos = freshRepos();
  const fake = new FakeApi();
  const { port } = makePort(repos, fake);
  let clock = 1_000_000;
  const stickers = new StickerService(repos, port, silentLog, () => clock);
  return {
    repos,
    fake,
    stickers,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("stickers repo", () => {
  test("upsert assigns short ids, refreshes file ids and keeps meanings", () => {
    const { repos } = setup();
    const first = repos.stickers.upsertMany([
      { fileUniqueId: "U1", fileId: "F1", packName: "p", emoji: "🍚" },
      { fileUniqueId: "U2", fileId: "F2", packName: "p", emoji: "💢" },
    ]);
    expect(first).toEqual({ added: 2, updated: 0, unchanged: 0 });
    repos.stickers.setMeaning("s1", "捧碗讨白饭");
    repos.stickers.setEnabled("s2", false);
    const second = repos.stickers.upsertMany([
      { fileUniqueId: "U1", fileId: "F1-new", packName: "p", emoji: "🍚" },
      { fileUniqueId: "U2", fileId: "F2", packName: "p", emoji: "💢" },
      { fileUniqueId: "U3", fileId: "F3", packName: "p", emoji: "😴" },
    ]);
    expect(second).toEqual({ added: 1, updated: 1, unchanged: 1 });
    const s1 = repos.stickers.get("s1")!;
    expect(s1).toMatchObject({ fileId: "F1-new", meaning: "捧碗讨白饭", enabled: true });
    expect(repos.stickers.get("s2")?.enabled).toBe(false);
    expect(repos.stickers.getByUniqueId("U3")?.shortId).toBe("s3");
    expect(repos.stickers.resolve("S1")?.fileUniqueId).toBe("U1");
    expect(repos.stickers.resolve("U3")?.shortId).toBe("s3");
    expect(repos.stickers.list({ unlabeledOnly: true }).map((s) => s.shortId)).toEqual(["s2", "s3"]);
    expect(repos.stickers.list({ enabledOnly: true }).map((s) => s.shortId)).toEqual(["s1", "s3"]);
  });

  test("short ids keep counting past s9 in numeric order", () => {
    const { repos } = setup();
    repos.stickers.upsertMany(
      Array.from({ length: 12 }, (_, i) => ({ fileUniqueId: `U${i}`, fileId: `F${i}`, packName: "p", emoji: "" })),
    );
    expect(repos.stickers.list().map((s) => s.shortId).slice(-4)).toEqual(["s9", "s10", "s11", "s12"]);
  });

  test("prunePack, delete and deletePack remove stale stickers without touching other packs", () => {
    const { repos } = setup();
    repos.stickers.upsertMany([
      { fileUniqueId: "U1", fileId: "F1", packName: "p1", emoji: "🍚" },
      { fileUniqueId: "U2", fileId: "F2", packName: "p1", emoji: "💢" },
      { fileUniqueId: "U3", fileId: "F3", packName: "p2", emoji: "😴" },
    ]);
    repos.stickers.setMeaning("s1", "保留语义");
    expect(repos.stickers.prunePack("p1", new Set(["U1"]))).toBe(1);
    expect(repos.stickers.get("s1")?.meaning).toBe("保留语义");
    expect(repos.stickers.get("s2")).toBeNull();
    expect(repos.stickers.get("s3")?.packName).toBe("p2");

    expect(repos.stickers.delete("S1")).toBe(true);
    expect(repos.stickers.delete("s1")).toBe(false);
    expect(repos.stickers.deletePack("p2")).toBe(1);
    expect(repos.stickers.count()).toBe(0);
  });
});

describe("sticker service", () => {
  test("syncs a pack idempotently, prunes removed stickers, and formats the prompt index", async () => {
    const { repos, fake, stickers } = setup();
    expect(await stickers.syncStickerPack()).toMatchObject({ pack: "deepseek_whale_girl", total: 3, added: 3, removed: 0 });
    expect(fake.callsOf("getStickerSet")[0]?.args[0]).toBe("deepseek_whale_girl");
    repos.stickers.setMeaning("s1", "捧碗讨白饭");
    expect(await stickers.syncStickerPack()).toMatchObject({ added: 0, unchanged: 3, removed: 0 });
    expect(repos.stickers.get("s1")?.meaning).toBe("捧碗讨白饭");
    expect(formatStickerIndex(repos.stickers.list())).toBe("可用本鲸贴纸：[s1: 🍚 捧碗讨白饭] [s2: 💢] [s3: 😴]");

    // Replace pack contents on Telegram: s2/s3 disappear, U4 appears, s1 meaning is preserved.
    fake.handlers.getStickerSet = () => ({
      name: "deepseek_whale_girl",
      title: "大肥鱼",
      stickers: [
        { file_id: "F1", file_unique_id: "U1", emoji: "🍚" },
        { file_id: "F4", file_unique_id: "U4", emoji: "✨" },
      ],
    });
    expect(await stickers.syncStickerPack()).toMatchObject({ total: 2, added: 1, unchanged: 1, removed: 2 });
    expect(repos.stickers.list().map((s) => s.fileUniqueId)).toEqual(["U1", "U4"]);
    expect(repos.stickers.get("s1")?.meaning).toBe("捧碗讨白饭");

    // Safety guard: an empty remote sticker list must not wipe the local pack.
    fake.handlers.getStickerSet = () => ({ name: "deepseek_whale_girl", title: "大肥鱼", stickers: [] });
    expect(await stickers.syncStickerPack()).toMatchObject({ total: 0, added: 0, removed: 0 });
    expect(repos.stickers.count()).toBe(2);

    await expect(stickers.syncStickerPack("bad name!")).rejects.toThrow("invalid sticker pack name");
  });

  test("syncAll swallows failures", async () => {
    const { fake, stickers } = setup();
    fake.handlers.getStickerSet = () => {
      throw new Error("STICKERSET_INVALID");
    };
    await expect(stickers.syncAll()).resolves.toBeUndefined();
  });

  test("sends the first valid sticker and enforces the per-chat cooldown", async () => {
    const { repos, fake, stickers, advance } = setup();
    await stickers.syncStickerPack();
    repos.stickers.setMeaning("s1", "捧碗讨白饭");
    repos.stickers.setEnabled("s2", false);
    expect(await stickers.sendReferenced(GROUP_ID, ["s99", "s2", "s1"])).toBe("s1");
    expect(fake.callsOf("sendSticker")[0]?.args.slice(0, 2)).toEqual([GROUP_ID, "F1"]);
    // The sent sticker is recorded so later context shows it.
    expect(repos.messages.recent(GROUP_ID).at(-1)).toMatchObject({ kind: "media", content: "[贴纸 🍚 捧碗讨白饭]" });

    expect(stickers.promptBlock(GROUP_ID)).toBeNull();
    expect(await stickers.sendReferenced(GROUP_ID, ["s3"])).toBeNull();
    expect(await stickers.sendReferenced(-100999, ["s3"])).toBe("s3"); // other chats are independent
    advance(STICKER_COOLDOWN_MS + 1);
    expect(stickers.promptBlock(GROUP_ID)).toContain("[s1: 🍚 捧碗讨白饭]");
    expect(stickers.promptBlock(GROUP_ID)).not.toContain("s2:");
    expect(await stickers.sendReferenced(GROUP_ID, ["s3"])).toBe("s3");
    expect(await stickers.sendReferenced(GROUP_ID, [])).toBeNull();
  });

  test("promptBlock caps the index and lists labelled stickers before unlabelled ones", () => {
    const { repos, stickers } = setup();
    expect(MAX_PROMPT_STICKERS).toBe(32);
    repos.stickers.upsertMany(
      Array.from({ length: 50 }, (_, i) => ({ fileUniqueId: `U${i}`, fileId: `F${i}`, packName: "p", emoji: "🐟" })),
    );
    // Labels land on late ids (s41, s45, s50); they must still make the cut.
    for (const id of ["s41", "s45", "s50"]) repos.stickers.setMeaning(id, `语义${id}`);
    repos.stickers.setMeaning("s7", "已停用的语义");
    repos.stickers.setEnabled("s7", false);

    const block = stickers.promptBlock(GROUP_ID)!;
    const ids = [...block.matchAll(/\[(s\d+):/g)].map((m) => m[1]);
    expect(ids.length).toBe(MAX_PROMPT_STICKERS);
    expect(ids.slice(0, 3)).toEqual(["s41", "s45", "s50"]);
    expect(ids.slice(3, 6)).toEqual(["s1", "s2", "s3"]); // unlabelled fill in id order
    expect(ids).not.toContain("s7");
    expect(ids).not.toContain("s40");
    expect(block).toContain("[s41: 🐟 语义s41]");
  });

  test("owner notes describe known and unknown stickers", async () => {
    const { repos, stickers } = setup();
    await stickers.syncStickerPack();
    repos.stickers.setMeaning("s2", "炸毛嘴硬不承认肥");
    const known = stickers.describeForOwner(
      { file_id: "F2", file_unique_id: "U2", emoji: "💢", set_name: "deepseek_whale_girl" } as never,
      "本条消息",
    );
    expect(known).toContain("file_unique_id=U2");
    expect(known).toContain("编号 s2");
    expect(known).toContain("炸毛嘴硬不承认肥");
    const unknown = stickers.describeForOwner({ file_id: "X", file_unique_id: "UX", set_name: "other_pack" } as never, "本条消息");
    expect(unknown).toContain('packName="other_pack"');
  });
});

describe("sys_sticker_manage", () => {
  function ctx(repos: ReturnType<typeof setup>["repos"], stickers: StickerService, port: ReturnType<typeof makePort>["port"]): ToolContext {
    return {
      caller: { id: OWNER_ID, displayName: "主人", caps: new Set(CAPABILITIES), isOwner: true },
      scope: scopeForChat({ id: OWNER_ID, type: "private" }),
      chatTitle: "主人",
      isOwnerDm: true,
      services: makeServices(repos, port, { stickers }),
      log: silentLog,
    };
  }

  test("sync, label, list and disable through the executor", async () => {
    const repos = freshRepos();
    const fake = new FakeApi();
    const { port } = makePort(repos, fake);
    const stickers = new StickerService(repos, port, silentLog);
    const executor = createToolExecutor(silentLog);
    const c = ctx(repos, stickers, port);
    const run = async (args: unknown) => {
      const out = await executor.execute({ id: "t", name: "sys_sticker_manage", argumentsJson: JSON.stringify(args) }, c);
      return { ...out, data: (out.isError ? {} : JSON.parse(out.content)) as Record<string, unknown> };
    };

    expect((await run({ action: "sync" })).data).toMatchObject({ ok: true, added: 3 });
    const labelled = await run({
      action: "label",
      labels: [
        { sticker: "U1", meaning: "捧碗讨白饭" },
        { sticker: "s2", meaning: "甩尾拍飞" },
        { sticker: "nope", meaning: "x" },
      ],
    });
    expect(labelled.isError).toBe(false);
    expect(labelled.data.notFound).toEqual(["nope"]);
    expect(repos.stickers.get("s1")?.meaning).toBe("捧碗讨白饭");
    expect((await run({ action: "list", unlabeledOnly: true })).data).toMatchObject({ total: 1, stickers: [{ id: "s3" }] });
    expect((await run({ action: "disable", stickers: ["s3"] })).data).toMatchObject({ changed: ["s3"] });
    expect(repos.stickers.get("s3")?.enabled).toBe(false);
    expect((await run({ action: "delete", stickers: ["s3", "missing"] })).data).toMatchObject({ deleted: ["s3"], notFound: ["missing"] });
    expect(repos.stickers.get("s3")).toBeNull();
    expect((await run({ action: "delete" })).isError).toBe(true);
    expect((await run({ action: "delete", packName: "deepseek_whale_girl" })).data).toMatchObject({
      pack: "deepseek_whale_girl",
      deletedCount: 2,
    });
    expect(repos.stickers.count()).toBe(0);
    expect((await run({ action: "label" })).isError).toBe(true);

    fake.handlers.getStickerSet = () => {
      throw Object.assign(new Error("400"), { description: "Bad Request: STICKERSET_INVALID" });
    };
    const failed = await run({ action: "sync", packName: "missing_pack" });
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain("STICKERSET_INVALID");
  });

  test("is invisible outside the owner DM", () => {
    const repos = freshRepos();
    const { port } = makePort(repos);
    const stickers = new StickerService(repos, port, silentLog);
    const executor = createToolExecutor(silentLog);
    const group = { ...ctx(repos, stickers, port), scope: scopeForChat({ id: GROUP_ID, type: "supergroup" }), isOwnerDm: false };
    expect(executor.getVisibleTools(group).map((t) => t.name)).not.toContain("sys_sticker_manage");
  });
});
