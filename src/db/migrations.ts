import type { Db } from "./client";

interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * v1 creates every table the three phases need (§4.2), so later phases only
 * activate code paths and never require a destructive migration.
 */
const V1_INIT = `
CREATE TABLE IF NOT EXISTS kv_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_configs (
  chat_id INTEGER PRIMARY KEY,
  chat_type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  session_uuid TEXT NOT NULL,
  verify_enabled INTEGER NOT NULL DEFAULT 1,
  verify_timeout_sec INTEGER NOT NULL DEFAULT 120,
  wake_keywords_json TEXT NOT NULL DEFAULT '[]',
  random_reply_prob REAL NOT NULL DEFAULT 0.0,
  random_cooldown_sec INTEGER NOT NULL DEFAULT 300,
  quiet_hours_json TEXT NOT NULL DEFAULT '{"enabled":false,"start":"01:00","end":"08:00"}',
  last_message_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  protocol TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT NOT NULL,
  extra_headers_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS model_slots (
  slot TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE RESTRICT,
  model_id TEXT NOT NULL,
  temperature REAL NOT NULL DEFAULT 0.7,
  max_tokens INTEGER NOT NULL DEFAULT 4096,
  timeout_ms INTEGER NOT NULL DEFAULT 45000,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS acl_rules (
  scope_key TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  granted_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, subject_type, subject_id)
);

CREATE TABLE IF NOT EXISTS known_users (
  tg_id INTEGER PRIMARY KEY,
  username TEXT,
  display_name TEXT NOT NULL,
  is_bot INTEGER NOT NULL DEFAULT 0,
  last_seen_chat_id INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_known_users_username ON known_users(username);

CREATE TABLE IF NOT EXISTS messages (
  chat_id INTEGER NOT NULL,
  msg_id INTEGER NOT NULL,
  sender_id INTEGER,
  sender_name TEXT NOT NULL DEFAULT '',
  reply_to_msg_id INTEGER,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, msg_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(chat_id, sender_id, created_at);

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  target_user_id INTEGER,
  fact TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope_key, target_user_id);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  scope_key UNINDEXED,
  fact,
  content='memories',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, scope_key, fact) VALUES (new.id, new.scope_key, new.fact);
END;
CREATE TRIGGER IF NOT EXISTS trg_memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, scope_key, fact) VALUES ('delete', old.id, old.scope_key, old.fact);
END;
CREATE TRIGGER IF NOT EXISTS trg_memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, scope_key, fact) VALUES ('delete', old.id, old.scope_key, old.fact);
  INSERT INTO memories_fts(rowid, scope_key, fact) VALUES (new.id, new.scope_key, new.fact);
END;

CREATE TABLE IF NOT EXISTS pending_verifications (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  mode TEXT NOT NULL,
  prompt_chat_id INTEGER NOT NULL,
  prompt_msg_id INTEGER NOT NULL,
  correct_idx INTEGER NOT NULL,
  attempts_left INTEGER NOT NULL DEFAULT 2,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_verifications_expires ON pending_verifications(expires_at);

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  job_kind TEXT NOT NULL,
  cron_expr TEXT,
  run_at INTEGER,
  instruction_prompt TEXT NOT NULL,
  allowed_tools_json TEXT NOT NULL,
  target_chat_id INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  last_error TEXT,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;

/** v2: the whale sticker index (short ids the model can reference in replies). */
const V2_STICKERS = `
CREATE TABLE IF NOT EXISTS stickers (
  short_id TEXT PRIMARY KEY,
  file_unique_id TEXT NOT NULL UNIQUE,
  file_id TEXT NOT NULL,
  pack_name TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '',
  meaning TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
`;

/**
 * v3 (Phase 2/3): structured job parameters, run state (dedupe sets, curfew
 * snapshots) and a consecutive-failure counter. Additive only.
 */
const V3_JOB_STATE = `
ALTER TABLE scheduled_jobs ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE scheduled_jobs ADD COLUMN params_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE scheduled_jobs ADD COLUMN state_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE scheduled_jobs ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_jobs_scope ON scheduled_jobs(scope_key, enabled);
`;

/**
 * v0.1.1: public @username of groups/channels (target resolution, forward
 * sources) and whether the bot is still in the chat. Rows known only from a
 * forwarded message or a lookup start with is_member = 0.
 */
const V4_CHAT_IDENTITY = `
ALTER TABLE chat_configs ADD COLUMN username TEXT;
ALTER TABLE chat_configs ADD COLUMN is_member INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_chat_configs_username ON chat_configs(username COLLATE NOCASE);
`;

const V5_USAGE_EVENTS = `
CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  slot TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  is_fallback INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_usage_events_time ON usage_events(created_at);
`;

/**
 * Smarter memory and forum-topic awareness (additive only):
 * - memories gain a category, a pin flag (always injected for the scope), an
 *   optional expiry (expired rows are excluded from recall) and an update time;
 * - messages gain the Telegram forum topic id so topics never mix histories.
 * The existing FTS5 update trigger keeps `memories_fts` in sync on edits.
 */
const V6_SMART_MEMORY_AND_THREADS = `
ALTER TABLE memories ADD COLUMN category TEXT NOT NULL DEFAULT 'fact';
ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memories ADD COLUMN expires_at INTEGER;
ALTER TABLE memories ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN thread_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_memories_scope_pinned ON memories(scope_key, pinned, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_chat_thread_time ON messages(chat_id, thread_id, created_at);
`;

const V7_TASK_ENGINE_V2 = `
CREATE TABLE IF NOT EXISTS secrets (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  allowed_playbooks_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_states (
  job_id TEXT PRIMARY KEY REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
  playbook_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  state_json TEXT NOT NULL DEFAULT '{}',
  last_successful_run_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  coverage_gaps_json TEXT NOT NULL DEFAULT '[]',
  prev_state_json TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_runs_job_time ON task_runs(job_id, started_at DESC);

ALTER TABLE scheduled_jobs ADD COLUMN playbook_id TEXT;
`;

/**
 * v8 (Phase 6): tiered memory v3 (§12.4.1). `chat_summaries` holds the L1
 * rolling summary per conversation; `thread_id = 0` is the main chat (not
 * NULL, so the composite primary key stays deterministic). Memories gain the
 * L2 consolidation trail.
 */
const V8_TIERED_MEMORY_V3 = `
CREATE TABLE IF NOT EXISTS chat_summaries (
  chat_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  last_msg_id INTEGER NOT NULL DEFAULT 0,
  msg_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, thread_id)
);
ALTER TABLE memories ADD COLUMN supersedes_id INTEGER;
ALTER TABLE memories ADD COLUMN consolidated_at INTEGER;
`;

/** v9 (Phase 6): per-plugin settings and inline-button action tokens that survive restarts. */
const V9_PLUGIN_CONFIGS_AND_ACTIONS = `
CREATE TABLE IF NOT EXISTS plugin_configs (
  plugin_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS action_tokens (
  token TEXT PRIMARY KEY,
  action_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_by INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_action_tokens_expires ON action_tokens(expires_at);
`;

/** v10: per-provider model catalog with optional protocol, base URL, and vision overrides. */
const V10_PROVIDER_MODELS = `
CREATE TABLE IF NOT EXISTS provider_models (
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  protocol TEXT,
  base_url TEXT,
  supports_vision INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_models_provider ON provider_models(provider_id, enabled, model_id);
`;

/** v11: key/value storage of extension plugins, namespaced by plugin and chat scope (§8.3). */
const V11_PLUGIN_KV = `
CREATE TABLE IF NOT EXISTS plugin_kv (
  plugin_id TEXT NOT NULL,
  scope_key TEXT NOT NULL DEFAULT '',
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, scope_key, key)
);
`;

const V12_VAULT_POLICY_AND_CONSOLIDATION = `
ALTER TABLE secrets ADD COLUMN policy_json TEXT;
CREATE TABLE IF NOT EXISTS consolidation_runs (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  mode TEXT NOT NULL,
  scope_key TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  report_json TEXT
);
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "init", sql: V1_INIT },
  { version: 2, name: "stickers", sql: V2_STICKERS },
  { version: 3, name: "job-state", sql: V3_JOB_STATE },
  { version: 4, name: "chat-identity", sql: V4_CHAT_IDENTITY },
  { version: 5, name: "usage-events", sql: V5_USAGE_EVENTS },
  { version: 6, name: "smart-memory-and-threads", sql: V6_SMART_MEMORY_AND_THREADS },
  { version: 7, name: "task-engine-v2", sql: V7_TASK_ENGINE_V2 },
  { version: 8, name: "tiered-memory-v3", sql: V8_TIERED_MEMORY_V3 },
  { version: 9, name: "plugin-configs-and-actions", sql: V9_PLUGIN_CONFIGS_AND_ACTIONS },
  { version: 10, name: "provider-models", sql: V10_PROVIDER_MODELS },
  { version: 11, name: "plugin-kv", sql: V11_PLUGIN_KV },
  { version: 12, name: "vault-policy-and-consolidation", sql: V12_VAULT_POLICY_AND_CONSOLIDATION },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export function currentSchemaVersion(db: Db): number {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  return row?.user_version ?? 0;
}

/**
 * Applies pending migrations in order, each inside its own transaction, and
 * records progress in `PRAGMA user_version`. Safe to call on every start.
 */
export function migrate(db: Db): { from: number; to: number } {
  const from = currentSchemaVersion(db);
  if (from > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `database schema v${from} is newer than this binary supports (v${LATEST_SCHEMA_VERSION}); refusing to start`,
    );
  }
  for (const m of MIGRATIONS) {
    if (m.version <= from) continue;
    db.transaction(() => {
      db.run(m.sql);
      db.run(`PRAGMA user_version = ${m.version}`);
    })();
  }
  return { from, to: currentSchemaVersion(db) };
}
