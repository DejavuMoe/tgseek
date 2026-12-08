import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db/client";
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, MIGRATIONS, migrate } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { MAX_STORED_CONTENT } from "../src/db/repo/messages";
import { trigramsOf } from "../src/db/repo/memories";
import { freshRepos } from "./helpers";

describe("migrations", () => {
  test("creates all tables and is idempotent", () => {
    const repos = freshRepos();
    expect(currentSchemaVersion(repos.db)).toBe(LATEST_SCHEMA_VERSION);
    expect(migrate(repos.db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
    const tables = repos.db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts_%'")
      .all()
      .map((r) => r.name)
      .sort();
    expect(tables).toEqual([
      "acl_rules",
      "action_tokens",
      "chat_configs",
      "chat_summaries",
      "consolidation_runs",
      "known_users",
      "kv_settings",
      "memories",
      "memories_fts",
      "messages",
      "model_slots",
      "pending_verifications",
      "plugin_configs",
      "plugin_kv",
      "provider_models",
      "providers",
      "scheduled_jobs",
      "secrets",
      "stickers",
      "task_runs",
      "task_states",
      "usage_events",
    ]);
  });
});

describe("upgrades from v1", () => {
  test("a v1 database gains the stickers table and job columns and keeps its data", () => {
    const db = openDatabase(":memory:");
    db.run(MIGRATIONS[0]!.sql);
    db.run("PRAGMA user_version = 1");
    db.run(
      `INSERT INTO scheduled_jobs (id, scope_key, job_kind, cron_expr, instruction_prompt, allowed_tools_json, target_chat_id, created_by, created_at)
       VALUES ('old', 'chat:-1', 'digest', '0 22 * * *', '', '[]', -1, 1, 0)`,
    );
    db.run("INSERT INTO kv_settings (key, value, updated_at) VALUES ('base_persona', 'keep me', 0)");
    expect(migrate(db)).toEqual({ from: 1, to: LATEST_SCHEMA_VERSION });
    const repos = createRepos(db);
    expect(repos.settings.get("base_persona")).toBe("keep me");
    expect(repos.stickers.count()).toBe(0);
    expect(repos.jobs.get("old")).toMatchObject({ title: "", params: {}, state: {}, failCount: 0, cronExpr: "0 22 * * *" });
  });

  test("a populated v4 database (v0.1.1) upgrades to the latest and keeps memories searchable", () => {
    const db = openDatabase(":memory:");
    for (const m of MIGRATIONS.slice(0, 4)) db.run(m.sql);
    db.run("PRAGMA user_version = 4");
    db.run("INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at) VALUES ('chat:-1', NULL, '我们群每周五晚上打游戏', 1, 1000)");
    db.run("INSERT INTO messages (chat_id, msg_id, sender_id, sender_name, kind, content, created_at) VALUES (-1, 7, 1, '张三', 'text', '旧消息', 2000)");
    expect(migrate(db)).toEqual({ from: 4, to: LATEST_SCHEMA_VERSION });
    const repos = createRepos(db);
    const [old] = repos.memories.search("chat:-1", "打游戏", 5, 3000);
    expect(old).toMatchObject({ fact: "我们群每周五晚上打游戏", category: "fact", pinned: false, expiresAt: null });
    // Edits after the upgrade go through the FTS update trigger with the new columns.
    repos.memories.update("chat:-1", old!.id, { fact: "我们群每周六晚上打游戏", pinned: true, updatedAt: 4000 });
    expect(repos.memories.search("chat:-1", "周六", 5, 5000).map((m) => m.fact)).toEqual(["我们群每周六晚上打游戏"]);
    expect(repos.memories.search("chat:-1", "周五", 5, 5000)).toEqual([]);
    expect(repos.memories.listPinned("chat:-1", 5, 5000).map((m) => m.id)).toEqual([old!.id]);
    expect(repos.messages.recent(-1, 20).map((m) => m.content)).toEqual(["旧消息"]);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM usage_events").get()?.n).toBe(0);
  });
});

describe("memories hybrid search (§4.3)", () => {
  const A = "chat:-1001";
  const B = "chat:-1002";

  function seed() {
    const repos = freshRepos();
    repos.memories.save({ scopeKey: A, targetUserId: null, fact: "张三最喜欢吃火锅和烧烤", createdBy: 1 });
    repos.memories.save({ scopeKey: A, targetUserId: 42, fact: "群里大家管老王叫王哥", createdBy: 1 });
    repos.memories.save({ scopeKey: A, targetUserId: null, fact: "每周五晚上群友一起打游戏", createdBy: 1 });
    repos.memories.save({ scopeKey: B, targetUserId: null, fact: "B 群的张三讨厌火锅", createdBy: 2 });
    return repos;
  }

  test("2-character keywords use LIKE", () => {
    const repos = seed();
    const hits = repos.memories.search(A, "火锅");
    expect(hits.map((m) => m.fact)).toEqual(["张三最喜欢吃火锅和烧烤"]);
  });

  test("1-character keyword works", () => {
    const repos = seed();
    expect(repos.memories.search(A, "王").length).toBe(1);
  });

  test("3+ character keywords use the FTS5 trigram index", () => {
    const repos = seed();
    const hits = repos.memories.search(A, "吃火锅");
    expect(hits.map((m) => m.fact)).toEqual(["张三最喜欢吃火锅和烧烤"]);
    expect(repos.memories.search(A, "打游戏")[0]?.fact).toBe("每周五晚上群友一起打游戏");
  });

  test("never leaks across scopes", () => {
    const repos = seed();
    for (const kw of ["火锅", "张三", "讨厌火锅", "火锅 王哥"]) {
      for (const m of repos.memories.search(A, kw)) expect(m.scopeKey).toBe(A);
    }
    expect(repos.memories.search(A, "讨厌火锅")).toEqual([]);
    expect(repos.memories.search(B, "王哥")).toEqual([]);
    expect(repos.memories.related(B, "大家喜欢吃火锅吗").every((m) => m.scopeKey === B)).toBe(true);
  });

  test("mixed keywords combine FTS and LIKE results", () => {
    const repos = seed();
    const facts = repos.memories.search(A, "王哥 打游戏").map((m) => m.fact).sort();
    expect(facts).toEqual(["每周五晚上群友一起打游戏", "群里大家管老王叫王哥"].sort());
  });

  test("FTS special characters are treated literally", () => {
    const repos = seed();
    expect(() => repos.memories.search(A, '"火锅" OR NOT *')).not.toThrow();
    expect(() => repos.memories.related(A, 'AND OR NOT "(*)"')).not.toThrow();
  });

  test("deletes are scope-bound and keep the FTS index in sync", () => {
    const repos = seed();
    const target = repos.memories.search(A, "吃火锅")[0];
    expect(target).toBeDefined();
    expect(repos.memories.delete(B, target!.id)).toBe(false);
    expect(repos.memories.delete(A, target!.id)).toBe(true);
    expect(repos.memories.search(A, "吃火锅")).toEqual([]);
  });

  test("related() ranks by trigram overlap once the scope is large", () => {
    const repos = freshRepos();
    for (let i = 0; i < 20; i++) {
      repos.memories.save({ scopeKey: A, targetUserId: null, fact: `无关的记忆条目编号${i}`, createdBy: 1 });
    }
    repos.memories.save({ scopeKey: A, targetUserId: null, fact: "小李养了一只橘猫叫大橘", createdBy: 1 });
    const hits = repos.memories.related(A, "你还记得小李的橘猫叫什么吗", 3);
    expect(hits[0]?.fact).toBe("小李养了一只橘猫叫大橘");
  });

  test("trigramsOf ignores punctuation and caps output", () => {
    expect(trigramsOf("你好，世界！")).toEqual([]);
    expect(trigramsOf("abcd")).toEqual(["abc", "bcd"]);
    expect(trigramsOf("a".repeat(10) + "一二三四五六七八九十".repeat(10), 5).length).toBe(5);
  });
});

describe("acl repo", () => {
  test("grant unions capabilities and revoke removes them", () => {
    const repos = freshRepos();
    repos.acl.grant("chat:-1", "user", "5", ["chat"], 1);
    const rule = repos.acl.grant("chat:-1", "user", "5", ["mod", "chat"], 1);
    expect(rule.capabilities).toEqual(["chat", "mod"]);
    expect(repos.acl.revoke("chat:-1", "user", "5", ["mod"]).remaining?.capabilities).toEqual(["chat"]);
    expect(repos.acl.revoke("chat:-1", "user", "5").removed).toBe(true);
    expect(repos.acl.getRule("chat:-1", "user", "5")).toBeNull();
    expect(repos.acl.revoke("chat:-1", "user", "5").removed).toBe(false);
  });

  test("known users resolve by username and display name", () => {
    const repos = freshRepos();
    repos.acl.upsertUser({ tgId: 7, username: "@Alice_X", displayName: "爱丽丝", isBot: false, lastSeenChatId: -1 });
    expect(repos.acl.searchUsers("alice_x")[0]?.tgId).toBe(7);
    expect(repos.acl.searchUsers("@ALICE_X")[0]?.tgId).toBe(7);
    expect(repos.acl.searchUsers("丽丝")[0]?.tgId).toBe(7);
    expect(repos.acl.searchUsers("bob")).toEqual([]);
    expect(repos.acl.searchUsers("%")).toEqual([]);
  });
});

describe("messages repo", () => {
  test("stores, truncates, orders and filters by sender/time", () => {
    const repos = freshRepos();
    const base = Date.now() - 60_000;
    for (let i = 1; i <= 25; i++) {
      repos.messages.upsert({
        chatId: -1,
        msgId: i,
        senderId: i % 2 === 0 ? 10 : 20,
        senderName: "x",
        replyToMsgId: null,
        kind: "text",
        content: i === 25 ? "y".repeat(MAX_STORED_CONTENT + 100) : `m${i}`,
        createdAt: base + i * 1000,
      });
    }
    const recent = repos.messages.recent(-1, 20);
    expect(recent.length).toBe(20);
    expect(recent[0]?.msgId).toBe(6);
    expect(recent[19]?.msgId).toBe(25);
    expect(recent[19]?.content.length).toBe(MAX_STORED_CONTENT);
    expect(repos.messages.userMessageIdsSince(-1, 10, base + 20_000)).toEqual([20, 22, 24]);
    // Edits replace content only.
    repos.messages.upsert({ ...recent[0]!, content: "edited", createdAt: 0 });
    expect(repos.messages.get(-1, 6)?.content).toBe("edited");
    expect(repos.messages.get(-1, 6)?.createdAt).toBe(base + 6000);
    expect(repos.messages.purgeOlderThan(base + 10_500)).toBe(10);
  });
});

describe("verifications repo", () => {
  test("claim is exclusive and attempts count down", () => {
    const repos = freshRepos();
    repos.verifications.put({
      chatId: -1,
      userId: 5,
      mode: "member",
      promptChatId: -1,
      promptMsgId: 77,
      correctIdx: 2,
      attemptsLeft: 2,
      expiresAt: Date.now() + 1000,
    });
    expect(repos.verifications.consumeAttempt(-1, 5)).toBe(1);
    expect(repos.verifications.consumeAttempt(-1, 5)).toBe(0);
    expect(repos.verifications.consumeAttempt(-1, 5)).toBeNull();
    expect(repos.verifications.claim(-1, 5)?.promptMsgId).toBe(77);
    expect(repos.verifications.claim(-1, 5)).toBeNull();
  });
});

describe("settings repo", () => {
  test("ensureChat keeps a stable session uuid and updates titles", () => {
    const repos = freshRepos();
    const a = repos.settings.ensureChat(-5, "supergroup", "Old");
    const b = repos.settings.ensureChat(-5, "supergroup", "New");
    expect(b.sessionUuid).toBe(a.sessionUuid);
    expect(b.title).toBe("New");
    const updated = repos.settings.updateChatConfig(-5, { wakeKeywords: ["小助手"], randomReplyProb: 0.1 });
    expect(updated?.wakeKeywords).toEqual(["小助手"]);
    expect(updated?.verifyEnabled).toBe(true);
  });
});
