import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { openStorage } from "../src/bootstrap";
import { DB_FILE_NAME } from "../src/config";
import { closeDatabase, openDatabase } from "../src/db/client";
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, migrate, MIGRATIONS } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { purgeDepartedChat } from "../src/db/repo/chat-purge";
import { SandboxRunsRepo } from "../src/db/repo/sandbox-runs";
import { ADMIN_ACTOR, globalSubjectId, scopeKeyOf } from "../src/scope";
import { dmScope, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, OWNER_DM, OWNER_ID, PLATFORM } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TABLES = [
  "acl_rules", "action_tokens", "admin_auth", "admin_sessions", "agent_traces", "channel_instances", "chat_configs", "chat_summaries",
  "consolidation_runs", "durable_tasks", "episode_cursors", "episode_embeddings", "episodes", "goal_runs", "goals", "installed_plugins", "kb_bindings", "kb_chunks", "kb_documents", "kb_embeddings",
  "kb_source_docs", "kb_sources",
  "known_users", "kv_settings", "learning_events", "lesson_embeddings", "lessons", "mcp_servers", "media_sessions", "memories", "memory_embeddings", "messages", "model_slots", "moderation_actions",
  "owner_identities", "pairing_codes", "pending_verifications", "plugin_kv", "plugin_scopes", "provider_models", "providers", "reminders", "sandbox_runs", "scheduled_deletions", "scheduled_jobs",
  "secrets", "session_events", "skill_drafts", "skill_revisions", "skills", "spam_review_messages", "task_runs", "task_states", "tool_audits", "turn_outcomes", "turn_replies", "usage_events",
];
/** The trigram indexes (FTS5 virtual tables; their shadow tables are left out of `TABLES`). */
const FTS_TABLES = ["episodes_fts", "kb_chunks_fts", "memories_fts", "messages_fts"];
const isFts = (name: string) => /_fts($|_)/.test(name);

const columnsOf = (db: ReturnType<typeof openDatabase>, table: string) =>
  db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((c) => c.name);

describe("schema v16", () => {
  test("fresh migrations create every table from an empty file", () => {
    const db = openDatabase(":memory:");
    using _db = db;
    expect(LATEST_SCHEMA_VERSION).toBe(16);
    expect(MIGRATIONS.map(({ version }) => version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(currentSchemaVersion(db)).toBe(0);
    expect(migrate(db)).toEqual({ from: 0, to: LATEST_SCHEMA_VERSION });
    expect(currentSchemaVersion(db)).toBe(16);
    const names = (type: string) => db
      .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all(type).map((row) => row.name);
    const tables = names("table").filter((name) => !isFts(name));
    expect(tables).toEqual(TABLES);
    expect(names("table").filter((name) => FTS_TABLES.includes(name))).toEqual(FTS_TABLES);
    // Nothing of the Telegram-only v0.3.x schema is created.
    for (const legacy of ["stickers", "sticker_packs", "tg_users", "heartbeat", "schema_migrations"]) expect(tables).not.toContain(legacy);
    // Running it again changes nothing.
    expect(migrate(db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
    expect(names("table").filter((name) => !isFts(name))).toEqual(TABLES);
  });

  test("v1 upgrades to v2 with populated trigram recall", () => {
    using db = openDatabase(":memory:");
    db.run(MIGRATIONS[0]!.sql);
    db.run("PRAGMA user_version = 1");
    // A v1 row, written with the v1 columns only.
    const id = db
      .query<{ id: number }, [string, string]>(
        "INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at, updated_at) VALUES (?, NULL, '部署指南', ?, 1, 0) RETURNING id",
      )
      .get(GROUP_SCOPE, OWNER_ID)!.id;
    // Emulate an old database whose memories predate its populated FTS index.
    db.run("INSERT INTO memories_fts(memories_fts) VALUES ('delete-all')");
    expect(migrate(db)).toEqual({ from: 1, to: LATEST_SCHEMA_VERSION });
    const { memories } = createRepos(db);
    const note = memories.get(GROUP_SCOPE, id)!;
    expect(note).toMatchObject({ fact: "部署指南", source: "tool", confidence: 1, supersededAt: null, visibility: "scope" });
    expect(memories.search(GROUP_SCOPE, "部署指")).toEqual([note]);
  });

  test("v5 upgrades keeping its rows, and the column steps can run again", () => {
    using db = openDatabase(":memory:");
    for (const m of MIGRATIONS.slice(0, 5)) db.run(m.sql);
    db.run("PRAGMA user_version = 5");
    db.run("INSERT INTO providers (id, protocol, base_url, api_key, updated_at) VALUES ('p', 'openai', 'https://example.com', 'k', 1)");
    db.run("INSERT INTO provider_models (provider_id, model_id, updated_at) VALUES ('p', 'm', 1)");
    expect(migrate(db)).toEqual({ from: 5, to: LATEST_SCHEMA_VERSION });
    const columns = (table: string) => columnsOf(db, table);
    expect(columns("provider_models")).toEqual(expect.arrayContaining(["context_window", "max_output_tokens", "token_ratio"]));
    expect(columns("chat_configs")).toContain("agent_config_json");
    expect(columns("session_events")).toEqual(expect.arrayContaining(["lane_key", "turn_id", "kind", "tokens_est"]));
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM provider_models WHERE context_window IS NULL").get()?.n).toBe(1);
    // A crash between the statements and the version bump must not break the next start.
    db.run("PRAGMA user_version = 5");
    expect(migrate(db)).toEqual({ from: 5, to: LATEST_SCHEMA_VERSION });
  });

  test("v6 upgrades through v7 on a populated database: rows kept, new columns defaulted, provenance backfilled, history indexed", () => {
    using db = openDatabase(":memory:");
    for (const m of MIGRATIONS.slice(0, 6)) {
      db.run(m.sql);
      m.apply?.(db);
    }
    db.run("PRAGMA user_version = 6");
    const insertMemory = db.query<{ id: number }, [string, number, string]>(
      `INSERT INTO memories (scope_key, target_user_id, fact, category, pinned, created_by, created_at, updated_at)
       VALUES ('${GROUP_SCOPE}', NULL, ?, 'fact', ?, ?, 1000, 0) RETURNING id`,
    );
    const auto = insertMemory.get("Alice drinks oat milk", 0, "system:auto-extract")!.id;
    const admin = insertMemory.get("The group meets on Fridays", 1, ADMIN_ACTOR)!.id;
    const tool = insertMemory.get("Bob is the release manager", 0, "42")!.id;
    db.run(`INSERT INTO memory_embeddings (memory_id, model, dim, vector, updated_at) VALUES (${tool}, 'm', 1, x'0000803f', 1)`);
    const insertMessage = db.query<unknown, [string, string, number]>(
      `INSERT INTO messages (scope_key, message_id, sender_id, sender_name, kind, content, created_at) VALUES ('${GROUP_SCOPE}', ?, '7', 'Alice', 'text', ?, ?)`,
    );
    insertMessage.run("1", "the staging deployment broke again", 1_000);
    insertMessage.run("2", "部署流水线明天修", 2_000);
    db.run(`INSERT INTO messages (scope_key, message_id, sender_id, sender_name, kind, content, created_at)
      VALUES ('${groupScope("-100456")}', '1', '9', 'Eve', 'text', 'deployment elsewhere', 3000)`);
    db.run("INSERT INTO usage_events (created_at, slot, provider_id, model_id, input_tokens, output_tokens) VALUES (5000, 'chat', 'p', 'm', 10, 2)");

    expect(migrate(db)).toEqual({ from: 6, to: LATEST_SCHEMA_VERSION });
    const columns = (table: string) => columnsOf(db, table);
    expect(columns("usage_events")).toEqual(expect.arrayContaining(["scope_key", "purpose"]));
    expect(columns("memories")).toEqual(expect.arrayContaining([
      "source", "confidence", "use_count", "last_used_at", "superseded_at", "superseded_by", "superseded_reason", "visibility",
    ]));

    const repos = createRepos(db);
    // Provenance comes from the actor that wrote the row; everything else keeps the defaults.
    expect(repos.memories.get(GROUP_SCOPE, auto)).toMatchObject({ source: "auto", confidence: 0.7, useCount: 0, lastUsedAt: null, supersededAt: null, visibility: "scope" });
    expect(repos.memories.get(GROUP_SCOPE, admin)).toMatchObject({ source: "admin", confidence: 1, pinned: true });
    expect(repos.memories.get(GROUP_SCOPE, tool)).toMatchObject({ source: "tool", confidence: 1, fact: "Bob is the release manager" });
    expect(repos.memories.countByScope(GROUP_SCOPE, 2_000)).toBe(3);
    expect(repos.memories.embeddingModels(GROUP_SCOPE)).toEqual(["m"]);
    // Old usage rows have no purpose and no conversation; they are reported as `other`.
    expect(db.query<{ purpose: string; scope_key: string | null }, []>("SELECT purpose, scope_key FROM usage_events").get())
      .toEqual({ purpose: "", scope_key: null });
    expect(repos.usage.summarize(0).byPurpose).toMatchObject([{ purpose: "other", calls: 1, inputTokens: 10 }]);

    // The rebuilt history index finds the old messages, scoped to their conversation.
    const fts = (text: string) => db
      .query<{ scope_key: string; message_id: string }, [string]>(
        `SELECT m.scope_key, m.message_id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
         WHERE messages_fts MATCH ? ORDER BY m.scope_key, m.message_id`,
      )
      .all(`"${text}"`)
      .map((row) => `${row.scope_key}/${row.message_id}`);
    expect(fts("deployment")).toEqual([`${GROUP_SCOPE}/1`, `${groupScope("-100456")}/1`]);
    expect(fts("流水线")).toEqual([`${GROUP_SCOPE}/2`]);
    expect(repos.messages.searchText({ scopeKey: GROUP_SCOPE, text: "deployment", limit: 10 }).map((m) => m.message.messageId)).toEqual(["1"]);
    // ...and follows inserts, edits and deletes from now on.
    repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: "3", senderId: "8", senderName: "Bob", replyToId: null, kind: "text", content: "rollback plan ready", createdAt: 4_000 });
    expect(fts("rollback")).toEqual([`${GROUP_SCOPE}/3`]);
    repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: "3", senderId: "8", senderName: "Bob", replyToId: null, kind: "text", content: "hotfix plan ready", createdAt: 4_000 });
    expect(fts("rollback")).toEqual([]);
    expect(fts("hotfix")).toEqual([`${GROUP_SCOPE}/3`]);
    expect(repos.messages.deleteMany(GROUP_SCOPE, ["3"])).toBe(1);
    expect(fts("hotfix")).toEqual([]);

    // Running the v7 steps again is harmless: no new rows, no second backfill, the index stays exact.
    repos.memories.update(GROUP_SCOPE, auto, { confidence: 0.95 });
    const v7 = MIGRATIONS[6]!;
    for (let i = 0; i < 2; i++) {
      db.transaction(() => {
        db.run(v7.sql);
        v7.apply?.(db);
      })();
    }
    db.run("PRAGMA user_version = 6");
    expect(migrate(db)).toEqual({ from: 6, to: LATEST_SCHEMA_VERSION });
    expect(repos.memories.get(GROUP_SCOPE, auto)).toMatchObject({ source: "auto", confidence: 0.95 });
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM memories").get()?.n).toBe(3);
    expect(fts("deployment")).toEqual([`${GROUP_SCOPE}/1`, `${groupScope("-100456")}/1`]);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM usage_events").get()?.n).toBe(1);
  });

  test("v7 upgrades to v8 on a populated database: traces and skills keep their rows, owner traces get their origin, the steps can run again", () => {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, 7)) {
      db.transaction(() => {
        db.run(migration.sql);
        migration.apply?.(db);
      })();
    }
    db.run("PRAGMA user_version = 7");
    // Rows written by v0.6.1, with the v7 columns only.
    db.run(
      `INSERT INTO agent_traces (scope_key, caller_is_owner, kind, summary, tool_name, ok, created_at)
       VALUES ('${OWNER_DM}', 1, 'correction', 'answer shorter', NULL, 0, 1000), ('${GROUP_SCOPE}', 0, 'tool_error', 'timeout', 'web_fetch', 0, 2000)`,
    );
    db.run(
      `INSERT INTO skills (id, name, description, content_md, scopes_json, enabled, updated_at)
       VALUES ('deploy', 'deploy', 'how to deploy', '---\nname: deploy\ndescription: how to deploy\n---\n# Deploy', '["global"]', 1, 1000)`,
    );
    expect(migrate(db)).toEqual({ from: 7, to: LATEST_SCHEMA_VERSION });
    expect(columnsOf(db, "agent_traces")).toEqual(expect.arrayContaining(["turn_id", "caller_id", "origin"]));
    expect(columnsOf(db, "skills")).toEqual(expect.arrayContaining(["use_count", "last_used_at", "recent_uses", "recent_fails", "tracked_since"]));
    const repos = createRepos(db);
    // Whose evidence an old trace is follows from who it was recorded for.
    expect(repos.traces.recent().map((t) => [t.kind, t.origin, t.turnId])).toEqual([["tool_error", "member", null], ["correction", "owner", null]]);
    // Skills are tracked from the upgrade on: an old skill is not "unused for 90 days" the next night.
    const skill = repos.skills.get("deploy")!;
    expect(skill).toMatchObject({ useCount: 0, lastUsedAt: null, recentUses: 0, recentFails: 0 });
    expect(skill.trackedSince).toBeGreaterThan(1000);
    for (const table of ["turn_outcomes", "turn_replies", "lessons", "learning_events"]) {
      expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
    }

    // The v8 steps again: no second backfill, nothing lost.
    repos.traces.record({ scopeKey: GROUP_SCOPE, kind: "retry", summary: "again", origin: "moderator", callerId: "7", turnId: "t1" });
    db.run("UPDATE agent_traces SET origin = 'member' WHERE id = 1");
    const tracked = skill.trackedSince;
    const v8 = MIGRATIONS[7]!;
    for (let i = 0; i < 2; i++) {
      db.transaction(() => {
        db.run(v8.sql);
        v8.apply?.(db);
      })();
    }
    expect(repos.traces.recent().map((t) => t.origin)).toEqual(["moderator", "member", "member"]);
    expect(repos.skills.get("deploy")!.trackedSince).toBe(tracked);
  });

  test("v8 upgrades to v9 on a populated database: installed plugins keep their rows and get no budget of their own, the steps can run again", () => {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, 8)) {
      db.transaction(() => {
        db.run(migration.sql);
        migration.apply?.(db);
      })();
    }
    db.run("PRAGMA user_version = 8");
    // A plugin installed by v0.6.3, with the v8 columns only.
    db.run(
      `INSERT INTO installed_plugins (id, version, kind, risk, sha256, manifest_json, permissions_json, enabled, installed_at, updated_at)
       VALUES ('feed-watch', '1.0.0', 'extension', 'standard', '${"a".repeat(64)}', '{}', '{}', 1, 1000, 1000)`,
    );
    expect(migrate(db)).toEqual({ from: 8, to: LATEST_SCHEMA_VERSION });
    expect(columnsOf(db, "installed_plugins")).toContain("llm_daily_tokens");
    const repos = createRepos(db);
    // No budget was ever set: the plugin runs on the default one.
    expect(repos.plugins.get("feed-watch")).toMatchObject({ version: "1.0.0", enabled: true, llmDailyTokens: null });
    for (const table of ["plugin_scopes", "kb_sources", "kb_source_docs"]) {
      expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
    }
    expect(repos.plugins.setLlmBudget("feed-watch", 50_000)).toBe(true);
    repos.pluginScopes.set("feed-watch", GROUP_SCOPE, true, OWNER_ID);
    const source = repos.kbSources.create({
      pluginId: "kb-sync", importerId: "web", name: "Docs", scopeKey: GROUP_SCOPE, folder: "docs", config: { url: "https://example.org" }, intervalMinutes: 360, enabled: true, createdBy: "admin",
    });
    repos.kbSources.putDoc(source.id, { path: "a.md", kbPath: "sources/docs/a.md", hash: "h1", contentHash: "c1" });

    // The v9 steps again: nothing lost, the budget and the switches stay.
    const v9 = MIGRATIONS[8]!;
    for (let i = 0; i < 2; i++) {
      db.transaction(() => {
        db.run(v9.sql);
        v9.apply?.(db);
      })();
    }
    expect(repos.plugins.get("feed-watch")!.llmDailyTokens).toBe(50_000);
    expect(repos.pluginScopes.all()).toMatchObject([{ pluginId: "feed-watch", scopeKey: GROUP_SCOPE, enabled: true, updatedBy: OWNER_ID }]);
    expect(repos.kbSources.list()).toMatchObject([{ id: source.id, folder: "docs", config: { url: "https://example.org" }, lastStatus: "never" }]);
    expect(repos.kbSources.docs(source.id).map((doc) => doc.kbPath)).toEqual(["sources/docs/a.md"]);
    // A source owns its folder of a collection.
    expect(() => repos.kbSources.create({ ...source, name: "Again" })).toThrow();
  });

  test("v9 upgrades to v10 on a populated database: providers, models, slots and usage keep their rows, nothing is priced or limited by itself, the steps can run again", () => {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, 9)) {
      db.transaction(() => {
        db.run(migration.sql);
        migration.apply?.(db);
      })();
    }
    db.run("PRAGMA user_version = 9");
    // What v0.6.4 wrote, with the v9 columns only.
    db.run("INSERT INTO providers (id, protocol, base_url, api_key, updated_at) VALUES ('main', 'openai', 'https://llm.example/v1', 'sk-old-key-123456', 1000)");
    db.run("INSERT INTO provider_models (provider_id, model_id, supports_vision, context_window, updated_at) VALUES ('main', 'm-1', 1, 64000, 1000)");
    db.run("INSERT INTO model_slots (slot, provider_id, model_id, updated_at) VALUES ('chat', 'main', 'm-1', 1000)");
    db.run(
      `INSERT INTO usage_events (created_at, slot, provider_id, model_id, input_tokens, output_tokens, cached_tokens, scope_key, purpose)
       VALUES (5000, 'chat', 'main', 'm-1', 100, 20, 10, '${GROUP_SCOPE}', 'chat')`,
    );
    db.run(`INSERT INTO acl_rules (scope_key, subject_type, subject_id, capabilities_json, granted_by, created_at) VALUES ('${GROUP_SCOPE}', 'role', 'everyone', '["chat"]', 'admin', 1000)`);
    expect(migrate(db)).toEqual({ from: 9, to: LATEST_SCHEMA_VERSION });

    const repos = createRepos(db);
    expect(repos.providers.get("main")).toMatchObject({ apiKey: "sk-old-key-123456", apiKeys: [] });
    expect(repos.providers.getSlot("chat")).toMatchObject({ modelId: "m-1", reasoningEffort: null, fallbacks: [] });
    // A capability nobody stated stays unknown, and so does a price.
    expect(repos.providers.getModel("main", "m-1")).toMatchObject({
      supportsVision: true, contextWindow: 64000, supportsTools: null, supportsStreaming: null, supportsDocuments: null,
      supportsReasoning: null, supportsJsonSchema: null, nativeSearch: null, priceIn: null, priceOut: null, priceCached: null, metaSource: "manual",
    });
    // An old call has no caller and no cost: it counts as tokens, never as money.
    expect(repos.usage.spend(0)).toEqual({ tokens: 120, costMicroUsd: 0 });
    expect(repos.usage.spend(0, { callerKey: `${INSTANCE}:42` })).toEqual({ tokens: 0, costMicroUsd: 0 });
    expect(columnsOf(db, "acl_rules")).toContain("limits_json");
    expect(db.query<{ limits_json: string | null }, []>("SELECT limits_json FROM acl_rules").get()?.limits_json).toBeNull();
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM reminders").get()?.n).toBe(0);

    repos.providers.assignSlot({ slot: "chat", providerId: "main", modelId: "m-1", temperature: 0.7, maxTokens: 4096, timeoutMs: 45000, reasoningEffort: "low", fallbacks: [{ providerId: "main", modelId: "m-2" }] });
    repos.usage.record({ slot: "chat", providerId: "main", modelId: "m-1", inputTokens: 10, outputTokens: 5, cachedTokens: 0, latencyMs: 1, ok: true, isFallback: false, scopeKey: GROUP_SCOPE, callerKey: `${INSTANCE}:42`, costMicroUsd: 37, purpose: "chat" });

    // The v10 steps again: nothing lost.
    const v10 = MIGRATIONS[9]!;
    for (let i = 0; i < 2; i++) {
      db.transaction(() => {
        db.run(v10.sql);
        v10.apply?.(db);
      })();
    }
    expect(repos.providers.getSlot("chat")).toMatchObject({ reasoningEffort: "low", fallbacks: [{ providerId: "main", modelId: "m-2" }] });
    expect(repos.usage.spend(0, { callerKey: `${INSTANCE}:42` })).toEqual({ tokens: 15, costMicroUsd: 37 });
    expect(repos.usage.spend(0, { scopeKey: GROUP_SCOPE })).toEqual({ tokens: 135, costMicroUsd: 37 });
  });

  test("v10 upgrades to v11 on a populated database: rows kept, new columns defaulted, new tables empty, the steps can run again", () => {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, 10)) {
      db.transaction(() => {
        db.run(migration.sql);
        migration.apply?.(db);
      })();
    }
    db.run("PRAGMA user_version = 10");
    db.run("INSERT INTO skills (id, name, content_md, updated_at) VALUES ('deploy', 'Deploy', '# Deploy', 1)");
    db.run(
      `INSERT INTO turn_outcomes (turn_id, scope_key, lane_key, caller_id, origin, started_at, ended_at)
       VALUES ('t-1', '${GROUP_SCOPE}', 'lane', '42', 'member', 1, 2)`,
    );
    db.run(
      `INSERT INTO lessons (kind, scope_key, text, origin, created_at, updated_at)
       VALUES ('answer', '${GROUP_SCOPE}', 'Answer briefly.', 'member', 1, 1)`,
    );
    expect(migrate(db)).toEqual({ from: 10, to: LATEST_SCHEMA_VERSION });

    expect(columnsOf(db, "skills")).toContain("files_json");
    expect(columnsOf(db, "skill_revisions")).toContain("files_json");
    expect(columnsOf(db, "skill_drafts")).toContain("files_json");
    expect(columnsOf(db, "turn_outcomes")).toEqual(expect.arrayContaining(["run_kind", "creator_user_id", "creator_origin"]));
    expect(columnsOf(db, "lessons")).toEqual(expect.arrayContaining(["corrected_count", "praised_count"]));
    // An old turn is a live turn without a creator; an old lesson has no counted feedback.
    expect(db.query<{ run_kind: string; creator_user_id: string | null; creator_origin: string }, []>("SELECT run_kind, creator_user_id, creator_origin FROM turn_outcomes").get())
      .toEqual({ run_kind: "live", creator_user_id: null, creator_origin: "" });
    expect(db.query<{ corrected_count: number; praised_count: number }, []>("SELECT corrected_count, praised_count FROM lessons").get())
      .toEqual({ corrected_count: 0, praised_count: 0 });
    for (const table of ["sandbox_runs", "durable_tasks", "episode_embeddings", "lesson_embeddings"]) {
      expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, table).toBe(0);
    }

    // The v11 steps again: nothing lost.
    const v11 = MIGRATIONS[10]!;
    for (let i = 0; i < 2; i++) {
      db.transaction(() => {
        db.run(v11.sql);
        v11.apply?.(db);
      })();
    }
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM lessons").get()?.n).toBe(1);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM turn_outcomes").get()?.n).toBe(1);
  });

  test("v11 upgrades to v12 on a populated database: records and goals kept, the new columns empty, the step can run again", () => {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, 11)) {
      db.transaction(() => {
        db.run(migration.sql);
        migration.apply?.(db);
      })();
    }
    db.run("PRAGMA user_version = 11");
    db.run(`INSERT INTO sandbox_runs (kind, scope_key, command, created_at) VALUES ('command', '${GROUP_SCOPE}', 'ls', 1)`);
    db.run(
      `INSERT INTO goals (id, scope_key, owner_id, title, objective, created_at, updated_at)
       VALUES ('g-1', '${GROUP_SCOPE}', '42', 'Watch', 'Watch the feed', 1, 1)`,
    );
    expect(migrate(db)).toEqual({ from: 11, to: LATEST_SCHEMA_VERSION });
    expect(columnsOf(db, "sandbox_runs")).toContain("changes_json");
    expect(columnsOf(db, "goals")).toContain("settings_json");
    expect(db.query<{ changes_json: string }, []>("SELECT changes_json FROM sandbox_runs").get()).toEqual({ changes_json: "{}" });
    expect(db.query<{ settings_json: string }, []>("SELECT settings_json FROM goals").get()).toEqual({ settings_json: "{}" });
    // An earlier record reads as one whose files were not compared.
    expect(new SandboxRunsRepo(db).list()[0]).toMatchObject({ command: "ls", changes: null });
    const v12 = MIGRATIONS[11]!;
    for (let i = 0; i < 2; i++) {
      db.transaction(() => {
        db.run(v12.sql);
        v12.apply?.(db);
      })();
    }
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sandbox_runs").get()?.n).toBe(1);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM goals").get()?.n).toBe(1);
  });

  test("v12 upgrades to v13 on a populated database: usage kept with no job, lessons with no tool version, failures with no class, the index made, the step can run again", () => {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, 12)) {
      db.transaction(() => {
        db.run(migration.sql);
        migration.apply?.(db);
      })();
    }
    db.run("PRAGMA user_version = 12");
    db.run("INSERT INTO usage_events (created_at, slot, provider_id, model_id, input_tokens, output_tokens) VALUES (1, 'chat', 'p', 'm', 5, 2)");
    db.run("INSERT INTO lessons (kind, scope_key, subject, text, origin, source, created_at, updated_at) VALUES ('tool', 'global', 'web_fetch', 'Pass the full URL', 'owner', 'turn', 1, 1)");
    db.run("INSERT INTO providers (id, protocol, base_url, api_key, updated_at) VALUES ('p', 'openai', 'https://x.example/v1', '', 1)");
    db.run("INSERT INTO provider_models (provider_id, model_id, updated_at) VALUES ('p', 'tts-1', 1)");
    db.run("INSERT INTO chat_configs (scope_key, channel_instance_id, platform, chat_id, chat_type, session_uuid, updated_at) VALUES ('tg:chat:-1', 'tg', 'telegram', '-1', 'group', 'u', 1)");
    expect(migrate(db)).toEqual({ from: 12, to: LATEST_SCHEMA_VERSION });
    // DU-92: a group that had no rules has none switched on, and nothing was recorded or scheduled yet.
    expect(db.query<{ rules_json: string }, []>("SELECT rules_json FROM chat_configs").get()).toEqual({ rules_json: "{}" });
    expect(db.query<{ n: number }, []>("SELECT (SELECT COUNT(*) FROM moderation_actions) + (SELECT COUNT(*) FROM scheduled_deletions) AS n").get()?.n).toBe(0);
    // DU-98 / DU-91: a saved model has no stated kind (its name decides) and no price per character.
    expect(db.query<{ kind: string | null; price_per_mchars: number | null }, []>("SELECT kind, price_per_mchars FROM provider_models").get())
      .toEqual({ kind: null, price_per_mchars: null });
    // A tool lesson learned before versions were kept is bound to its tool by the first nightly care.
    expect(db.query<{ subject_version: string }, []>("SELECT subject_version FROM lessons").get()).toEqual({ subject_version: "" });
    expect(columnsOf(db, "usage_events")).toContain("job_id");
    expect(db.query<{ job_id: string | null }, []>("SELECT job_id FROM usage_events").get()).toEqual({ job_id: null });
    // DU-99: a failure written before classes were kept has none (the console reads it as "other").
    expect(db.query<{ error_class: string }, []>("SELECT error_class FROM usage_events").get()).toEqual({ error_class: "" });
    expect(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_usage_events_job'").get()?.name)
      .toBe("idx_usage_events_job");
    const v13 = MIGRATIONS[12]!;
    for (let i = 0; i < 2; i++) {
      db.transaction(() => {
        db.run(v13.sql);
        v13.apply?.(db);
      })();
    }
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM usage_events").get()?.n).toBe(1);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM lessons").get()?.n).toBe(1);
  });

  test("v13 upgrades to v14 on a populated database: jobs keep running where they ran, runs keep their status, the step can run again", () => {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, 13)) {
      db.transaction(() => {
        db.run(migration.sql);
        migration.apply?.(db);
      })();
    }
    db.run("PRAGMA user_version = 13");
    db.run(`INSERT INTO scheduled_jobs (id, title, scope_key, channel_instance_id, job_kind, cron_expr, instruction_prompt, allowed_tools_json, params_json, state_json, created_by, created_at, enabled)
      VALUES ('j1', 'brief', 'tg:channel:-100', 'tg', 'agent', '20 7 * * *', 'post the brief', '["channel_publish","web_fetch_clean"]', '{}', '{}', '42', 1, 1)`);
    db.run("INSERT INTO task_runs (id, job_id, started_at, finished_at, status, summary, coverage_gaps_json) VALUES ('r1', 'j1', 1, 2, 'success', '', '[]')");
    expect(migrate(db)).toEqual({ from: 13, to: LATEST_SCHEMA_VERSION });
    // DU-108: an existing job runs and posts where it did; nothing is widened, moved or declared for it.
    const job = db.query<Record<string, unknown>, []>("SELECT scope_key, delivery_scope_key, failure_scope_key, requires_json, allowed_tools_json FROM scheduled_jobs").get();
    expect(job).toEqual({
      scope_key: "tg:channel:-100", delivery_scope_key: null, failure_scope_key: null, requires_json: "[]",
      allowed_tools_json: '["channel_publish","web_fetch_clean"]',
    });
    // DU-110: an old run keeps its status, with no outcome or detail made up for it.
    expect(db.query<Record<string, unknown>, []>("SELECT status, outcome, turn_id, detail_json FROM task_runs").get())
      .toEqual({ status: "success", outcome: "", turn_id: null, detail_json: "{}" });
    expect(columnsOf(db, "tool_audits")).toEqual(expect.arrayContaining(["turn_id", "scope_key", "lane_key", "run_kind", "job_id", "created_at", "audit_json"]));
    const v14 = MIGRATIONS[13]!;
    for (let i = 0; i < 2; i++) {
      db.transaction(() => {
        db.run(v14.sql);
        v14.apply?.(db);
      })();
    }
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM scheduled_jobs").get()?.n).toBe(1);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM task_runs").get()?.n).toBe(1);
  });

  test("v14 upgrades with spam review off and the existing join checks intact", () => {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, 14)) {
      db.run(migration.sql);
      migration.apply?.(db);
    }
    db.run("PRAGMA user_version = 14");
    db.run(`INSERT INTO chat_configs (scope_key, channel_instance_id, platform, chat_id, chat_type, session_uuid, verify_config_json, updated_at)
      VALUES ('tg:chat:-1', 'tg', 'telegram', '-1', 'group', 'u', '{"enabled":true,"profileCheck":true}', 1)`);
    expect(migrate(db)).toEqual({ from: 14, to: LATEST_SCHEMA_VERSION });
    const repos = createRepos(db);
    const key = "tg:chat:-1";
    expect(repos.settings.getChat(key)).toMatchObject({ spamReview: "off", profileCheckEnabled: true, verifyEnabled: true });
    expect(repos.moderation.claimSpamReview(key, "7", "1")).toBe(true);
    expect(repos.moderation.claimSpamReview(key, "7", "1")).toBe(false);
    purgeDepartedChat(db, key, { history: true });
    expect(repos.moderation.claimSpamReview(key, "7", "1")).toBe(true);
    purgeDepartedChat(db, key, { removeChat: true });
    expect(db.query("SELECT * FROM spam_review_messages").all()).toHaveLength(0);
  });

  test("v15 providers and models survive v16 and replay of the additive step", () => {
    using db = openDatabase(":memory:");
    for (const m of MIGRATIONS.slice(0, 15)) {
      db.run(m.sql);
      m.apply?.(db);
    }
    db.run("PRAGMA user_version = 15");
    db.run("INSERT INTO providers (id, protocol, base_url, api_key, updated_at) VALUES ('p', 'openai', 'https://example.org', 'k', 42)");
    db.run(`INSERT INTO provider_models (provider_id, model_id, kind, supports_vision, updated_at)
      VALUES ('p', 'm', 'chat', 1, 43), ('p', 'n', 'image', 0, 44)`);
    const rows = (table: string) => db.query<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY rowid`).all();
    const providers = rows("providers");
    const models = rows("provider_models");
    expect(migrate(db)).toEqual({ from: 15, to: LATEST_SCHEMA_VERSION });
    expect(rows("providers")).toEqual(providers.map((row) => ({ ...row, endpoint_caps_json: "{}" })));
    expect(rows("provider_models")).toEqual(models.map((row) => ({
      ...row, capabilities_json: "{}", last_probed_at: null, last_probe_ok: null,
    })));
    const repos = createRepos(db);
    repos.providers.updateEndpointCaps("p", { files: true });
    repos.providers.recordModelProbe("p", "n", false, 45);
    MIGRATIONS[15]!.apply!(db);
    expect(repos.providers.get("p")?.endpointCaps).toEqual({ files: true });
    expect(repos.providers.getModel("p", "n")).toMatchObject({ lastProbedAt: 45, lastProbeOk: false, capabilities: {} });
  });

  test("a future database is refused by this binary and left untouched", () => {
    using db = openDatabase(":memory:");
    migrate(db);
    db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
    expect(() => migrate(db)).toThrow("newer than this binary supports");
    expect(currentSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION + 1);
  });

  test("an external correction is included when the next local write refreshes a balance", () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-usage-"));
    dirs.push(dir);
    const path = join(dir, DB_FILE_NAME);
    using db = openDatabase(path);
    migrate(db);
    const { usage } = createRepos(db);
    const event = { slot: "chat", providerId: "p", modelId: "m", inputTokens: 5, costMicroUsd: 2 };
    usage.record(event);
    const first = usage.spendSnapshot(0, {});
    using other = openDatabase(path);
    other.run("UPDATE usage_events SET input_tokens = 10, cost_micro_usd = 20");
    usage.record(event);
    const corrected = usage.spendSnapshot(0, {}, first);
    expect(corrected.spend).toEqual({ tokens: 15, costMicroUsd: 22 });
    usage.record(event);
    expect(usage.spendSnapshot(0, {}, corrected).spend).toEqual({ tokens: 20, costMicroUsd: 24 });
  });

  test("ids are TEXT and conversations are keyed by scope_key", () => {
    const db = openDatabase(":memory:");
    using _db = db;
    migrate(db);
    const columns = (table: string) => new Map(db
      .query<{ name: string; type: string; pk: number }, []>(`PRAGMA table_info(${table})`).all().map((c) => [c.name, c]));
    const expectText = (table: string, ...names: string[]) => {
      const info = columns(table);
      for (const name of names) expect(info.get(name)?.type, `${table}.${name}`).toBe("TEXT");
    };
    expectText("chat_configs", "scope_key", "channel_instance_id", "platform", "chat_id");
    expectText("messages", "scope_key", "message_id", "thread_id", "sender_id", "reply_to_id");
    expectText("known_users", "platform", "user_id");
    expectText("owner_identities", "channel_instance_id", "platform_user_id");
    expectText("acl_rules", "scope_key", "subject_id", "granted_by");
    expectText("scheduled_jobs", "id", "scope_key", "channel_instance_id", "created_by");
    expectText("memories", "scope_key", "target_user_id", "created_by");
    expectText("pending_verifications", "scope_key", "user_id");
    expectText("chat_summaries", "scope_key", "thread_id", "last_msg_id");
    expect(columns("chat_configs").get("scope_key")?.pk).toBe(1);
    // No table still carries a Telegram-shaped numeric chat or user column.
    for (const table of TABLES) {
      for (const name of columns(table).keys()) expect(name, table).not.toMatch(/^(tg_|target_chat_id$|chat_id_int$|owner_tg)/);
    }
  });

  test("a database written by a newer binary is refused untouched", () => {
    const db = openDatabase(":memory:");
    using _db = db;
    migrate(db);
    db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
    expect(() => migrate(db)).toThrow("newer than this binary supports");
    expect(currentSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION + 1);
  });

  test("storage lives in <DATA_DIR>/tgseek.sqlite in WAL mode and survives a reopen", () => {
    const dataDir = join(mkdtempSync(join(tmpdir(), "tgseek-db-")), "nested", "data");
    dirs.push(join(dataDir, "..", ".."));
    const config = { dataDir, dbPath: join(dataDir, DB_FILE_NAME) };
    const first = openStorage(config);
    expect(first.schema).toEqual({ from: 0, to: LATEST_SCHEMA_VERSION });
    expect(existsSync(join(dataDir, "tgseek.sqlite"))).toBe(true);
    expect(existsSync(join(dataDir, "bot.sqlite"))).toBe(false);
    expect(first.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(first.db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    first.repos.settings.set("marker", "kept");
    for (const id of ["1", "2", "3"]) expect(first.repos.moderation.claimSpamReview(GROUP_SCOPE, "7", id)).toBe(true);
    const session = first.repos.settings.get("guard_session_uuid");
    closeDatabase(first.db);

    const second = openStorage(config);
    expect(second.schema).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
    expect(second.repos.settings.get("marker")).toBe("kept");
    expect(second.repos.moderation.claimSpamReview(GROUP_SCOPE, "7", "4")).toBe(false);
    expect(second.repos.settings.get("guard_session_uuid")).toBe(session);
    closeDatabase(second.db);
  });
});

describe("v1 repositories", () => {
  test("channel instances, owner identities and pairing codes", () => {
    const repos = freshRepos({ owner: false });
    using _db = repos.db;
    expect(repos.channels.count()).toBe(0);
    const main = repos.channels.create({ id: "main", pluginId: "channel-fake", platform: PLATFORM, name: "Main", config: { mode: "polling" } });
    expect(main).toMatchObject({ id: "main", platform: PLATFORM, enabled: false, config: { mode: "polling" }, proxyMode: "inherit", status: {} });
    repos.channels.create({ id: "second", pluginId: "channel-fake", platform: "other", name: "Second", enabled: true });
    expect(() => repos.channels.create({ id: "main", pluginId: "x", platform: "x", name: "dup" })).toThrow();
    expect(() => repos.channels.create({ id: "has:colon", pluginId: "x", platform: "x", name: "bad" })).toThrow("invalid channel instance id");
    expect(repos.channels.list().map((c) => c.id)).toEqual(["main", "second"]);
    expect(repos.channels.listEnabled().map((c) => c.id)).toEqual(["second"]);
    expect(repos.channels.platformOf("second")).toBe("other");
    expect(repos.channels.platformOf("missing")).toBeNull();
    expect(repos.channels.update("main", { enabled: true, status: { lastError: "boom" }, proxyMode: "direct" }))
      .toMatchObject({ enabled: true, status: { lastError: "boom" }, proxyMode: "direct", config: { mode: "polling" } });
    expect(repos.channels.update("missing", { enabled: true })).toBeNull();

    // The same platform user id is a different person on another channel instance.
    repos.owners.add({ channelInstanceId: "main", platform: PLATFORM, platformUserId: "42", displayName: "Ann", verifiedVia: "pairing_code" });
    repos.owners.add({ channelInstanceId: "second", platform: "other", platformUserId: "u-abc", displayName: "Bo", verifiedVia: "pairing_code" });
    expect(repos.owners.isOwner("main", "42")).toBe(true);
    expect(repos.owners.isOwner("second", "42")).toBe(false);
    expect(repos.owners.isOwner("second", "u-abc")).toBe(true);
    repos.owners.add({ channelInstanceId: "main", platform: PLATFORM, platformUserId: "42", displayName: "Ann B.", verifiedVia: "web_admin" });
    expect(repos.owners.list("main")).toMatchObject([{ platformUserId: "42", displayName: "Ann B.", verifiedVia: "web_admin" }]);
    expect(repos.owners.list()).toHaveLength(2);
    expect(repos.owners.remove("main", "42")).toBe(true);
    expect(repos.owners.remove("main", "42")).toBe(false);
    // Deleting an instance takes its owner identities with it.
    expect(repos.channels.delete("second")).toBe(true);
    expect(repos.owners.list()).toEqual([]);
    expect(repos.channels.delete("second")).toBe(false);

    const now = 1_000_000;
    repos.pairingCodes.create("ABCD-EFGH", now + 60_000);
    repos.pairingCodes.create("OLD0-CODE", now - 1);
    expect(repos.pairingCodes.listActive(now).map((c) => c.code)).toEqual(["ABCD-EFGH"]);
    expect(repos.pairingCodes.consume("OLD0-CODE", now)).toBe(false);
    expect(repos.pairingCodes.consume("ABCD-EFGH", now)).toBe(true);
    expect(repos.pairingCodes.consume("ABCD-EFGH", now)).toBe(false);
    expect(repos.pairingCodes.purgeExpired(now)).toBe(1);
  });

  test("admin account and sessions", () => {
    const repos = freshRepos({ owner: false });
    using _db = repos.db;
    expect(repos.adminAuth.get()).toBeNull();
    expect(() => repos.adminAuth.update({ username: "x" })).toThrow();
    expect(repos.adminAuth.beginSetup("hash-1")).toMatchObject({
      username: "admin", passwordHash: null, bootstrapTokenHash: "hash-1", mustSetup: true, totpSecretEnc: null, totpEnabled: false, recoveryCodeHashes: [],
    });
    expect(repos.adminAuth.hasEncryptedSecret()).toBe(false);
    repos.adminAuth.update({
      username: "root", passwordHash: "$argon2id$x", bootstrapTokenHash: null, mustSetup: false,
      totpSecretEnc: "v1.a.b.c", totpEnabled: true, recoveryCodeHashes: ["h1", "h2"],
    });
    expect(repos.adminAuth.hasEncryptedSecret()).toBe(true);
    expect(repos.adminAuth.consumeRecoveryCode("h1")).toBe(true);
    expect(repos.adminAuth.consumeRecoveryCode("h1")).toBe(false);
    expect(repos.adminAuth.consumeRecoveryCode("nope")).toBe(false);
    expect(repos.adminAuth.get()).toMatchObject({ username: "root", recoveryCodeHashes: ["h2"], mustSetup: false });
    // A reset keeps the username and drops every credential.
    expect(repos.adminAuth.beginSetup("hash-2")).toMatchObject({
      username: "root", passwordHash: null, bootstrapTokenHash: "hash-2", mustSetup: true, totpSecretEnc: null, totpEnabled: false, recoveryCodeHashes: [],
    });

    const now = Date.now();
    const a = repos.adminSessions.create({ nonce: "nonce-a", scope: "setup_only", csrf: "csrf-a", expiresAt: now + 1000 });
    repos.adminSessions.create({ nonce: "nonce-b", scope: "admin", csrf: "csrf-b", expiresAt: now + 1000 });
    repos.adminSessions.create({ nonce: "nonce-old", scope: "admin", csrf: "csrf-c", expiresAt: now - 1 });
    expect(a).toMatchObject({ scope: "setup_only", revoked: false });
    expect(repos.adminSessions.setScope("nonce-a", "admin")).toBe(true);
    expect(repos.adminSessions.get("nonce-a")?.scope).toBe("admin");
    expect(repos.adminSessions.revoke("nonce-a")).toBe(true);
    expect(repos.adminSessions.setScope("nonce-a", "setup_only")).toBe(false);
    expect(repos.adminSessions.get("nonce-a")?.revoked).toBe(true);
    expect(repos.adminSessions.purgeExpired(now)).toBe(1);
    expect(repos.adminSessions.get("nonce-old")).toBeNull();
    repos.adminSessions.create({ nonce: "nonce-c", scope: "admin", csrf: "csrf-d", expiresAt: now + 1000 });
    expect(repos.adminSessions.revokeAll("nonce-b")).toBe(1);
    expect(repos.adminSessions.get("nonce-b")?.revoked).toBe(false);
    expect(repos.adminSessions.revokeAll()).toBe(1);
  });

  test("chats, messages and summaries are isolated per channel instance", () => {
    const repos = freshRepos();
    using _db = repos.db;
    const here = { instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group" as const, title: "Here", username: "here_chat" };
    const there = { instanceId: "second", platform: "other", chatId: GROUP_ID, chatType: "group" as const, title: "There" };
    const cfg = repos.settings.ensureChat(here);
    expect(cfg).toMatchObject({ scopeKey: GROUP_SCOPE, instanceId: INSTANCE, chatId: GROUP_ID, chatType: "group", title: "Here", username: "here_chat", isMember: true });
    // No default wake keywords: a group wakes the bot by mention or reply unless the operator adds keywords.
    expect(cfg.wakeKeywords).toEqual([]);
    const other = repos.settings.ensureChat(there);
    expect(other.scopeKey).toBe(groupScope(GROUP_ID, "second"));
    expect(other.sessionUuid).not.toBe(cfg.sessionUuid);
    // Seeing the chat again keeps its row, session and handle.
    expect(repos.settings.ensureChat({ ...here, username: undefined, title: "Here 2" })).toMatchObject({ title: "Here 2", username: "here_chat", sessionUuid: cfg.sessionUuid });
    expect(repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "Owner" }).scopeKey).toBe(OWNER_DM);
    expect(repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-100555", chatType: "channel", title: "News" }).scopeKey)
      .toBe(scopeKeyOf(INSTANCE, "channel", "-100555"));
    expect(repos.settings.findChat(INSTANCE, GROUP_ID)?.scopeKey).toBe(GROUP_SCOPE);
    expect(repos.settings.findChat("third", GROUP_ID)).toBeNull();
    expect(repos.settings.findByUsername("HERE_CHAT", INSTANCE)?.scopeKey).toBe(GROUP_SCOPE);
    expect(repos.settings.findByUsername("here_chat", "second")).toBeNull();
    expect(repos.settings.listChats(["group"]).map((c) => c.scopeKey).sort()).toEqual([GROUP_SCOPE, other.scopeKey].sort());
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { verifyEnabled: false, wakeKeywords: ["hey"] })).toMatchObject({ verifyEnabled: false, wakeKeywords: ["hey"] });
    expect(repos.settings.getChat(other.scopeKey)).toMatchObject({ verifyEnabled: true });
    repos.settings.setMembership(GROUP_SCOPE, false);
    expect(repos.settings.getChat(GROUP_SCOPE)?.isMember).toBe(false);

    for (const [scopeKey, text] of [[GROUP_SCOPE, "here"], [other.scopeKey, "there"]] as const) {
      // Message ids only have to be unique inside one conversation, and need not be numbers.
      repos.messages.upsert({ scopeKey, messageId: "m-1", senderId: "u-7", senderName: "Sam", replyToId: null, kind: "text", content: text, createdAt: 1 });
      repos.messages.upsert({ scopeKey, messageId: "9007199254740993", threadId: "topic-a", senderId: null, senderName: "anon", replyToId: "m-1", kind: "text", content: text + " 2", createdAt: 2 });
    }
    expect(repos.messages.recent(GROUP_SCOPE, 10).map((m) => m.content)).toEqual(["here", "here 2"]);
    expect(repos.messages.recent(other.scopeKey, 10, "topic-a")).toMatchObject([{ messageId: "9007199254740993", threadId: "topic-a", senderId: null, replyToId: "m-1" }]);
    repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: "m-1", senderId: "u-7", senderName: "Sam", replyToId: null, kind: "text", content: "edited", createdAt: 99 });
    expect(repos.messages.recent(GROUP_SCOPE, 10)[0]).toMatchObject({ content: "edited", createdAt: 1 });
    expect(repos.messages.countByScope(GROUP_SCOPE)).toBe(2);

    repos.summaries.upsert({ scopeKey: GROUP_SCOPE, summary: "main thread", lastMsgId: "m-1", msgCount: 1 });
    repos.summaries.upsert({ scopeKey: GROUP_SCOPE, threadId: "topic-a", summary: "topic", lastMsgId: "9007199254740993", msgCount: 1 });
    expect(repos.summaries.get(GROUP_SCOPE)).toMatchObject({ threadId: "", summary: "main thread" });
    expect(repos.summaries.get(GROUP_SCOPE, "topic-a")).toMatchObject({ lastMsgId: "9007199254740993" });
    expect(repos.summaries.get(other.scopeKey)).toBeNull();
    expect(repos.summaries.delete(GROUP_SCOPE, "topic-a")).toBe(true);
    expect(repos.summaries.list()).toHaveLength(1);
  });

  test("ACL rules, known users and memories", () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat"], OWNER_ID);
    expect(repos.acl.grant(GROUP_SCOPE, "user", "7", ["task"], ADMIN_ACTOR)).toMatchObject({ capabilities: ["chat", "task"], grantedBy: ADMIN_ACTOR });
    repos.acl.grant("global", "user", globalSubjectId(INSTANCE, "7"), ["chat"], OWNER_ID);
    repos.acl.grant(GROUP_SCOPE, "role", "chat_admin", ["mod"], OWNER_ID);
    expect(repos.acl.getRule(GROUP_SCOPE, "user", "7")?.capabilities).toEqual(["chat", "task"]);
    expect(repos.acl.getRule(groupScope(GROUP_ID, "second"), "user", "7")).toBeNull();
    expect(repos.acl.getRule("global", "user", "7")).toBeNull();
    expect(repos.acl.getRule("global", "user", `${INSTANCE}:7`)).not.toBeNull();
    expect(repos.acl.list(GROUP_SCOPE)).toHaveLength(2);
    expect(repos.acl.revoke(GROUP_SCOPE, "user", "7", ["task"])).toMatchObject({ removed: true, remaining: { capabilities: ["chat"] } });
    expect(repos.acl.revoke(GROUP_SCOPE, "user", "7")).toEqual({ removed: true, remaining: null });

    repos.acl.upsertUser({ platform: PLATFORM, userId: "7", username: "@Sam_7", displayName: "Sam", isBot: false, lastSeenScope: GROUP_SCOPE });
    repos.acl.upsertUser({ platform: "other", userId: "7", displayName: "Other Sam", isBot: false });
    expect(repos.acl.getUser(PLATFORM, "7")).toMatchObject({ displayName: "Sam", lastSeenScope: GROUP_SCOPE });
    expect(repos.acl.getUser("other", "7")).toMatchObject({ displayName: "Other Sam", username: null, lastSeenScope: null });
    repos.acl.upsertUser({ platform: PLATFORM, userId: "7", username: "sam_7", displayName: "Sam R.", isBot: false });
    expect(repos.acl.getUser(PLATFORM, "7")).toMatchObject({ displayName: "Sam R.", lastSeenScope: GROUP_SCOPE });
    expect(repos.acl.searchDirectory("sam", 10, 0).total).toBe(2);

    const mine = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: "7", fact: "likes tea", createdBy: OWNER_ID });
    repos.memories.save({ scopeKey: groupScope(GROUP_ID, "second"), targetUserId: "7", fact: "likes coffee", createdBy: "u-1" });
    repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "be kind", createdBy: ADMIN_ACTOR, category: "rule", pinned: true });
    expect(mine).toMatchObject({ scopeKey: GROUP_SCOPE, targetUserId: "7", createdBy: OWNER_ID });
    expect(repos.memories.forUser(GROUP_SCOPE, "7").map((m) => m.fact)).toEqual(["likes tea"]);
    expect(repos.memories.search(GROUP_SCOPE, "coffee")).toEqual([]);
    expect(repos.memories.listPinned("global")).toMatchObject([{ fact: "be kind", createdBy: ADMIN_ACTOR }]);
    expect(repos.memories.get(groupScope(GROUP_ID, "second"), mine.id)).toBeNull();
    expect(repos.memories.update(GROUP_SCOPE, mine.id, { fact: "likes green tea" })?.fact).toBe("likes green tea");
    expect(repos.memories.delete(GROUP_SCOPE, mine.id)).toBe(true);
    expect(repos.memories.listScopes().sort()).toEqual(["global", groupScope(GROUP_ID, "second")].sort());
  });

  test("jobs, task state, verifications, plugin storage and action tokens", () => {
    const repos = freshRepos();
    using _db = repos.db;
    const job = repos.jobs.create({
      title: "Digest", scopeKey: GROUP_SCOPE, jobKind: "digest", cronExpr: "0 22 * * *", runAt: null,
      instructionPrompt: "", allowedTools: [], params: { hours: 24 }, createdBy: OWNER_ID,
    });
    expect(job).toMatchObject({ scopeKey: GROUP_SCOPE, channelInstanceId: INSTANCE, enabled: true, createdBy: OWNER_ID, state: {}, failCount: 0 });
    expect(repos.jobs.find(job.id.slice(-8))?.id).toBe(job.id);
    expect(repos.jobs.list(GROUP_SCOPE)).toHaveLength(1);
    expect(repos.jobs.list(OWNER_DM)).toEqual([]);
    // Moving a job to another conversation moves it to that conversation's channel instance.
    expect(repos.jobs.update(job.id, { scopeKey: groupScope("-5", "second"), title: "Moved" }))
      .toMatchObject({ scopeKey: groupScope("-5", "second"), channelInstanceId: "second", title: "Moved", params: { hours: 24 } });
    repos.jobs.saveState(job.id, { locked: true, saved: { previous: "open" } });
    expect(repos.jobs.get(job.id)?.state).toEqual({ locked: true, saved: { previous: "open" } });
    expect(repos.jobs.recordRun(job.id, 5, "boom")).toBe(1);
    expect(repos.jobs.recordRun(job.id, 6, null)).toBe(0);
    expect(repos.jobs.setEnabled(job.id, false)).toBe(true);
    expect(repos.jobs.countEnabled()).toBe(0);

    repos.taskStates.commitSuccess({
      jobId: job.id, playbookId: "watch", schemaVersion: 1, nextState: { seen: ["a"] }, lastSuccessfulRunAt: 10,
      run: { startedAt: 9, finishedAt: 10, status: "success", summary: "ok", coverageGaps: [] },
    });
    repos.taskStates.recordFailure({ jobId: job.id, startedAt: 11, finishedAt: 12, error: "down" });
    expect(repos.taskStates.getState(job.id)).toMatchObject({ playbookId: "watch", state: { seen: ["a"] }, lastSuccessfulRunAt: 10 });
    expect(repos.taskStates.listRuns(job.id).map((r) => r.status)).toEqual(["failed", "success"]);
    expect(repos.taskStates.resetState(job.id)).toBe(true);
    expect(repos.jobs.delete(job.id)).toBe(true);

    repos.verifications.put({
      scopeKey: GROUP_SCOPE, userId: "77", mode: "member", promptRef: { instanceId: INSTANCE, chatId: GROUP_ID, messageId: "m-9" },
      correctIdx: 2, attemptsLeft: 2, expiresAt: 1000,
    });
    expect(repos.verifications.get(GROUP_SCOPE, "77")).toMatchObject({ promptRef: { messageId: "m-9" }, attemptsLeft: 2 });
    expect(repos.verifications.get(groupScope(GROUP_ID, "second"), "77")).toBeNull();
    expect(repos.verifications.consumeAttempt(GROUP_SCOPE, "77")).toBe(1);
    expect(repos.verifications.listExpired(2000).map((v) => v.userId)).toEqual(["77"]);
    expect(repos.verifications.claim(GROUP_SCOPE, "77")?.userId).toBe("77");
    expect(repos.verifications.claim(GROUP_SCOPE, "77")).toBeNull();
    expect(repos.verifications.count()).toBe(0);

    repos.pluginKv.set("notes", GROUP_SCOPE, "k", JSON.stringify({ n: 1 }));
    repos.pluginKv.set("notes", dmScope("7"), "k", JSON.stringify({ n: 2 }));
    expect(repos.pluginKv.get("notes", GROUP_SCOPE, "k")).toBe('{"n":1}');
    expect(repos.pluginKv.get("other", GROUP_SCOPE, "k")).toBeNull();
    expect(repos.pluginKv.keys("notes", dmScope("7"))).toEqual(["k"]);
    expect(repos.pluginKv.count("notes")).toBe(2);
    repos.pluginKv.purge("notes");
    expect(repos.pluginKv.count("notes")).toBe(0);

    repos.actionTokens.save({ token: "tok-1", actionKind: "demo", scopeKey: GROUP_SCOPE, payload: { a: 1 }, createdBy: "7", expiresAt: 500 });
    repos.actionTokens.save({ token: "tok-2", actionKind: "demo", scopeKey: GROUP_SCOPE, payload: null, createdBy: null, expiresAt: 5000 });
    expect(repos.actionTokens.get("tok-1")).toMatchObject({ payload: { a: 1 }, createdBy: "7" });
    expect(repos.actionTokens.purgeExpired(1000)).toBe(1);
    expect(repos.actionTokens.get("tok-2")).toMatchObject({ createdBy: null });
    expect(repos.actionTokens.delete("tok-2")).toBe(true);
  });

  test("providers, slots, usage, secrets, plugins, skills and MCP servers", () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert({ id: "gateway", protocol: "openai", baseUrl: "https://llm.example/v1", apiKey: "sk-one", extraHeaders: { "x-a": "b" }, enabled: true });
    expect(repos.providers.upsert({ id: "gateway", protocol: "openai", baseUrl: "https://llm.example/v2", apiKey: "sk-two", extraHeaders: {}, enabled: false }))
      .toMatchObject({ baseUrl: "https://llm.example/v2", apiKey: "sk-two", enabled: false });
    expect(repos.providers.count()).toBe(1);
    repos.providers.upsertModel({ providerId: "gateway", modelId: "m-1", displayName: "M1", protocol: null, baseUrl: null, supportsVision: true, enabled: true });
    expect(repos.providers.assignSlot({ slot: "chat", providerId: "gateway", modelId: "m-1", temperature: 0.5, maxTokens: 100, timeoutMs: 1000 }))
      .toMatchObject({ slot: "chat", modelId: "m-1" });
    expect(repos.providers.getSlot("digest")).toBeNull();
    expect(repos.providers.listModels("gateway")).toMatchObject([{ modelId: "m-1", supportsVision: true }]);
    expect(repos.providers.deleteModel("gateway", "m-1")).toBe(true);

    repos.usage.record({ slot: "chat", providerId: "gateway", modelId: "m-1", inputTokens: 10, outputTokens: 5, latencyMs: 100 });
    expect(repos.usage.summarize(0)).toMatchObject({ calls: 1, inputTokens: 10, outputTokens: 5 });

    repos.secrets.upsert({ name: "s1", kind: "bearer", ciphertext: "c", iv: "i", authTag: "t", allowedConsumers: ["channel:main", "mcp:docs"], updatedAt: 1, policyJson: null });
    expect(repos.secrets.get("s1")).toMatchObject({ allowedConsumers: ["channel:main", "mcp:docs"], ciphertext: "c" });
    expect(repos.secrets.list()).toHaveLength(1);
    expect(repos.secrets.delete("s1")).toBe(true);

    expect(repos.plugins.upsert("chat-notes", true, { maxNotes: 3 })).toMatchObject({ id: "chat-notes", enabled: true, config: { maxNotes: 3 } });
    expect(repos.plugins.setEnabled("chat-notes", false)).toBe(true);
    expect(repos.plugins.list()).toMatchObject([{ id: "chat-notes", enabled: false, config: { maxNotes: 3 } }]);
    expect(repos.plugins.delete("chat-notes")).toBe(true);

    expect(repos.skills.upsert({ id: "triage", name: "Triage", contentMd: "# Steps", scopes: ["chat", GROUP_SCOPE] }))
      .toMatchObject({ id: "triage", enabled: true, scopes: ["chat", GROUP_SCOPE], sourceUrl: null });
    expect(repos.skills.setEnabled("triage", false)).toBe(true);
    expect(repos.skills.listEnabled()).toEqual([]);
    expect(repos.skills.delete("triage")).toBe(true);

    expect(repos.mcpServers.upsert({ id: "docs", name: "Docs", transport: "streamable-http", url: "https://mcp.example/mcp", secretName: "s1" }))
      .toMatchObject({ id: "docs", transport: "streamable-http", url: "https://mcp.example/mcp", secretName: "s1", enabled: true, proxyMode: "inherit" });
    expect(repos.mcpServers.list()).toHaveLength(1);
    expect(repos.mcpServers.delete("docs")).toBe(true);
    expect(createRepos(repos.db).mcpServers.get("docs")).toBeNull();
  });
});
