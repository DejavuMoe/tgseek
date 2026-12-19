import type { Db } from "./client";

interface Migration {
  version: number;
  name: string;
  sql: string;
  /** Guarded steps SQLite cannot express idempotently (`ALTER TABLE … ADD COLUMN`); runs after `sql` in the same transaction. */
  apply?: (db: Db) => void;
}

/** Adds a column unless it already exists, so a migration step stays idempotent. */
function addColumn(db: Db, table: string, column: string, ddl: string): void {
  const exists = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!exists) db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

/**
 * v1 is the clean-slate multi-channel schema of tgseek v0.4.0. Nothing here is
 * tied to one chat platform: conversations are addressed by `scope_key`
 * (`<instanceId>:<chat|channel|dm>:<chatId>` or `global`) and every platform
 * id (user, chat, message, thread) is TEXT.
 *
 * Databases of v0.3.x (`bot.sqlite`) are not upgraded; v0.4.0 starts from an
 * empty `tgseek.sqlite`.
 */
const V1_INIT = `
-- Web Admin Console ---------------------------------------------------------

CREATE TABLE IF NOT EXISTS admin_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL DEFAULT 'admin',
  password_hash TEXT,
  bootstrap_token_hash TEXT,
  must_setup INTEGER NOT NULL DEFAULT 1,
  totp_secret_enc TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  recovery_codes_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  nonce TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  csrf TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);

-- Plugins and channels ------------------------------------------------------

CREATE TABLE IF NOT EXISTS installed_plugins (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 2,
  kind TEXT NOT NULL,
  risk TEXT NOT NULL,
  source_id TEXT,
  sha256 TEXT NOT NULL,
  bundle_path TEXT,
  manifest_json TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}',
  installed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_kv (
  plugin_id TEXT NOT NULL,
  scope_key TEXT NOT NULL DEFAULT '',
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, scope_key, key)
);

CREATE TABLE IF NOT EXISTS channel_instances (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}',
  proxy_mode TEXT NOT NULL DEFAULT 'inherit',
  status_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_identities (
  channel_instance_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  platform_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  verified_via TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_instance_id, platform_user_id)
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- People, conversations and permissions -------------------------------------

CREATE TABLE IF NOT EXISTS known_users (
  platform TEXT NOT NULL,
  user_id TEXT NOT NULL,
  username TEXT,
  display_name TEXT NOT NULL,
  is_bot INTEGER NOT NULL DEFAULT 0,
  last_seen_scope TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (platform, user_id)
);
CREATE INDEX IF NOT EXISTS idx_known_users_username ON known_users(username COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS chat_configs (
  scope_key TEXT PRIMARY KEY,
  channel_instance_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  chat_type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  username TEXT,
  is_member INTEGER NOT NULL DEFAULT 1,
  session_uuid TEXT NOT NULL,
  verify_config_json TEXT NOT NULL DEFAULT '{}',
  persona_override_json TEXT,
  wake_config_json TEXT NOT NULL DEFAULT '{}',
  quiet_hours_json TEXT NOT NULL DEFAULT '{}',
  last_message_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_configs_instance ON chat_configs(channel_instance_id, chat_id);
CREATE INDEX IF NOT EXISTS idx_chat_configs_username ON chat_configs(username COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS acl_rules (
  scope_key TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, subject_type, subject_id)
);

-- Messages and memory -------------------------------------------------------

CREATE TABLE IF NOT EXISTS messages (
  scope_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  sender_id TEXT,
  sender_name TEXT NOT NULL DEFAULT '',
  reply_to_id TEXT,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, message_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_scope_time ON messages(scope_key, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_scope_thread_time ON messages(scope_key, thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_scope_sender_time ON messages(scope_key, sender_id, created_at);

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  target_user_id TEXT,
  fact TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'fact',
  pinned INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  supersedes_id INTEGER,
  consolidated_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope_key, target_user_id);
CREATE INDEX IF NOT EXISTS idx_memories_scope_pinned ON memories(scope_key, pinned, id DESC);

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

CREATE TABLE IF NOT EXISTS chat_summaries (
  scope_key TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  last_msg_id TEXT NOT NULL DEFAULT '',
  msg_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, thread_id)
);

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

CREATE TABLE IF NOT EXISTS pending_verifications (
  scope_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  prompt_ref_json TEXT NOT NULL DEFAULT '{}',
  correct_idx INTEGER NOT NULL,
  attempts_left INTEGER NOT NULL DEFAULT 2,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, user_id)
);
CREATE INDEX IF NOT EXISTS idx_verifications_expires ON pending_verifications(expires_at);

-- LLM gateway ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  protocol TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT NOT NULL,
  extra_headers_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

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

CREATE TABLE IF NOT EXISTS model_slots (
  slot TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE RESTRICT,
  model_id TEXT NOT NULL,
  temperature REAL NOT NULL DEFAULT 0.7,
  max_tokens INTEGER NOT NULL DEFAULT 4096,
  timeout_ms INTEGER NOT NULL DEFAULT 45000,
  updated_at INTEGER NOT NULL
);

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

-- Secrets, skills and MCP ---------------------------------------------------

CREATE TABLE IF NOT EXISTS secrets (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  allowed_consumers_json TEXT NOT NULL DEFAULT '[]',
  policy_json TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  scopes_json TEXT NOT NULL DEFAULT '["global"]',
  content_md TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport TEXT NOT NULL,
  command TEXT,
  args_json TEXT NOT NULL DEFAULT '[]',
  url TEXT,
  env_secrets_json TEXT NOT NULL DEFAULT '{}',
  headers_json TEXT NOT NULL DEFAULT '{}',
  secret_name TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  capabilities_json TEXT NOT NULL DEFAULT '["chat"]',
  scopes_json TEXT NOT NULL DEFAULT '["chat","dm"]',
  owner_dm_only INTEGER NOT NULL DEFAULT 0,
  allowed_write_tools_json TEXT NOT NULL DEFAULT '[]',
  allowed_destructive_tools_json TEXT NOT NULL DEFAULT '[]',
  proxy_mode TEXT NOT NULL DEFAULT 'inherit',
  options_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

-- Scheduler and playbooks ---------------------------------------------------

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  channel_instance_id TEXT NOT NULL DEFAULT '',
  job_kind TEXT NOT NULL,
  playbook_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  cron_expr TEXT,
  run_at INTEGER,
  instruction_prompt TEXT NOT NULL DEFAULT '',
  allowed_tools_json TEXT NOT NULL DEFAULT '[]',
  params_json TEXT NOT NULL DEFAULT '{}',
  state_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER,
  last_error TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_scope ON scheduled_jobs(scope_key, enabled);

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

CREATE TABLE IF NOT EXISTS action_tokens (
  token TEXT PRIMARY KEY,
  action_kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_action_tokens_expires ON action_tokens(expires_at);

-- Runtime settings ----------------------------------------------------------

CREATE TABLE IF NOT EXISTS kv_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const V2_MEMORY = `
-- v1 already includes the trigram index and its synchronization triggers.
INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');

CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_memory_embeddings_fact AFTER UPDATE OF fact ON memories
WHEN old.fact IS NOT new.fact BEGIN
  DELETE FROM memory_embeddings WHERE memory_id = new.id;
END;
`;

/**
 * v3: skill evolution. Every saved `SKILL.md` is snapshotted into
 * `skill_revisions` (rollback in the Web Admin Console), and changes proposed
 * by the agent while `learningMode` is `confirm` wait in `skill_drafts`.
 */
const V3_SKILL_EVOLUTION = `
CREATE TABLE IF NOT EXISTS skill_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id TEXT NOT NULL,
  content TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  source TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_revisions_skill ON skill_revisions(skill_id, created_at DESC);

CREATE TABLE IF NOT EXISTS skill_drafts (
  id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL,
  action TEXT NOT NULL,
  content TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_skill_drafts_status ON skill_drafts(status, created_at DESC);
`;

/**
 * v4: self-learning traces. Compact, redacted records of tool failures, owner
 * corrections and multi-step tool workflows, read by the daily reflection job
 * and pruned after 30 days by housekeeping.
 */
const V4_AGENT_TRACES = `
CREATE TABLE IF NOT EXISTS agent_traces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  caller_is_owner INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  tool_name TEXT,
  ok INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_traces_created ON agent_traces(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_traces_scope ON agent_traces(scope_key, created_at DESC);
`;

/**
 * v5: persistent goals. A goal wakes on its heartbeat (`cadence_min`), on a
 * one-shot follow-up time (`next_wake_at`) or on a matching chat event, and
 * keeps its own Markdown progress notes; `goal_runs` logs every wakeup.
 */
const V5_GOALS = `
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  by_owner INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  success_criteria TEXT NOT NULL DEFAULT '',
  cadence_min INTEGER NOT NULL DEFAULT 0,
  event_trigger_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  state_md TEXT NOT NULL DEFAULT '',
  next_wake_at INTEGER,
  last_run_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goals_due ON goals(status, next_wake_at);
CREATE INDEX IF NOT EXISTS idx_goals_scope ON goals(scope_key, status);

CREATE TABLE IF NOT EXISTS goal_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goal_runs_goal ON goal_runs(goal_id, started_at DESC);
`;

/**
 * v6: session transcript and context budget (v0.6.0). `session_events` keeps
 * every event of a turn (user text, tool calls, tool results, the reply and
 * lane compactions) keyed by its lane, so later turns of the same caller can
 * see what earlier turns did. Tool traces are private to their lane; the reply
 * text stays shared through `messages`. Model rows gain the context window,
 * output limit and a per-model token-estimate ratio; `chat_configs` gains a
 * per-chat agent settings object.
 */
const V6_SESSION = `
CREATE TABLE IF NOT EXISTS session_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  lane_key TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  caller_id TEXT,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  message_id TEXT,
  tool_name TEXT,
  content TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  tokens_est INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_events_lane ON session_events(lane_key, id);
CREATE INDEX IF NOT EXISTS idx_session_events_scope ON session_events(scope_key, id);
CREATE INDEX IF NOT EXISTS idx_session_events_turn ON session_events(turn_id, seq);
CREATE INDEX IF NOT EXISTS idx_session_events_created ON session_events(created_at);
`;

function applyV6(db: Db): void {
  addColumn(db, "provider_models", "context_window", "INTEGER");
  addColumn(db, "provider_models", "max_output_tokens", "INTEGER");
  addColumn(db, "provider_models", "token_ratio", "REAL");
  addColumn(db, "chat_configs", "agent_config_json", "TEXT NOT NULL DEFAULT '{}'");
}

/**
 * v7: layered memory and knowledge (v0.6.1).
 *
 * - `usage_events` records what a model call was for (`purpose`) and in which
 *   conversation, so background work can be counted.
 * - `memories` gains provenance and life-cycle columns. A memory that was
 *   replaced, merged, evicted or archived keeps its row with `superseded_at`
 *   set and is never recalled; it can be restored until it is purged.
 *   Self-stated profiles live in the same table under the memory-only scope
 *   `<instanceId>:user:<userId>`.
 * - `messages_fts` is a trigram index over stored messages (history search).
 * - `episodes` keeps one record per finished stretch of a lane (what was
 *   asked, what was done, how it ended), private to that lane like the
 *   transcript it summarizes.
 * - `kb_documents`, `kb_chunks`, `kb_chunks_fts`, `kb_embeddings` index the
 *   Markdown knowledge base under `<DATA_DIR>/memory/`; the files stay the
 *   source of truth. `kb_bindings` shares a global document or folder with
 *   chosen conversations, read-only.
 */
const V7_LAYERED_MEMORY = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  scope_key UNINDEXED,
  content,
  content='messages',
  content_rowid='rowid',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS trg_messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, scope_key, content) VALUES (new.rowid, new.scope_key, new.content);
END;
CREATE TRIGGER IF NOT EXISTS trg_messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, scope_key, content) VALUES ('delete', old.rowid, old.scope_key, old.content);
END;
CREATE TRIGGER IF NOT EXISTS trg_messages_fts_au AFTER UPDATE OF content ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, scope_key, content) VALUES ('delete', old.rowid, old.scope_key, old.content);
  INSERT INTO messages_fts(rowid, scope_key, content) VALUES (new.rowid, new.scope_key, new.content);
END;

CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  lane_key TEXT NOT NULL,
  caller_id TEXT,
  authority_json TEXT NOT NULL DEFAULT '{}',
  title TEXT NOT NULL DEFAULT '',
  request TEXT NOT NULL DEFAULT '',
  actions TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT 'done',
  tools_json TEXT NOT NULL DEFAULT '[]',
  turn_count INTEGER NOT NULL DEFAULT 0,
  first_event_id INTEGER NOT NULL DEFAULT 0,
  last_event_id INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodes_lane ON episodes(lane_key, last_event_id);
-- How far a lane has been read. Kept apart from the episodes, so that a deleted record is not written again.
CREATE TABLE IF NOT EXISTS episode_cursors (
  lane_key TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  covered_id INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episode_cursors_scope ON episode_cursors(scope_key);
CREATE INDEX IF NOT EXISTS idx_episodes_scope ON episodes(scope_key, ended_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
  lane_key UNINDEXED,
  title,
  request,
  actions,
  result,
  content='episodes',
  content_rowid='id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS trg_episodes_fts_ai AFTER INSERT ON episodes BEGIN
  INSERT INTO episodes_fts(rowid, lane_key, title, request, actions, result)
  VALUES (new.id, new.lane_key, new.title, new.request, new.actions, new.result);
END;
CREATE TRIGGER IF NOT EXISTS trg_episodes_fts_ad AFTER DELETE ON episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, lane_key, title, request, actions, result)
  VALUES ('delete', old.id, old.lane_key, old.title, old.request, old.actions, old.result);
END;

CREATE TABLE IF NOT EXISTS kb_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL DEFAULT 'note',
  source_ref TEXT NOT NULL DEFAULT '',
  sha256 TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  chunk_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  indexed_at INTEGER,
  UNIQUE (scope_key, path)
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  heading_path TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  tokens_est INTEGER NOT NULL DEFAULT 0,
  UNIQUE (document_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_scope ON kb_chunks(scope_key, document_id);

CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
  scope_key UNINDEXED,
  heading_path,
  text,
  content='kb_chunks',
  content_rowid='id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS trg_kb_chunks_fts_ai AFTER INSERT ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(rowid, scope_key, heading_path, text) VALUES (new.id, new.scope_key, new.heading_path, new.text);
END;
CREATE TRIGGER IF NOT EXISTS trg_kb_chunks_fts_ad AFTER DELETE ON kb_chunks BEGIN
  INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, scope_key, heading_path, text)
  VALUES ('delete', old.id, old.scope_key, old.heading_path, old.text);
END;

CREATE TABLE IF NOT EXISTS kb_embeddings (
  chunk_id INTEGER PRIMARY KEY REFERENCES kb_chunks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_bindings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (path, scope_key)
);
CREATE INDEX IF NOT EXISTS idx_kb_bindings_scope ON kb_bindings(scope_key);
`;

function applyV7(db: Db): void {
  addColumn(db, "usage_events", "scope_key", "TEXT");
  addColumn(db, "usage_events", "purpose", "TEXT NOT NULL DEFAULT ''");
  db.run("CREATE INDEX IF NOT EXISTS idx_usage_events_purpose ON usage_events(purpose, created_at)");

  const hadSource = db.query<{ name: string }, []>("PRAGMA table_info(memories)").all().some((c) => c.name === "source");
  addColumn(db, "memories", "source", "TEXT NOT NULL DEFAULT 'tool'");
  addColumn(db, "memories", "confidence", "REAL NOT NULL DEFAULT 1");
  addColumn(db, "memories", "use_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "memories", "last_used_at", "INTEGER");
  addColumn(db, "memories", "superseded_at", "INTEGER");
  addColumn(db, "memories", "superseded_by", "INTEGER");
  addColumn(db, "memories", "superseded_reason", "TEXT");
  addColumn(db, "memories", "visibility", "TEXT NOT NULL DEFAULT 'scope'");
  db.run("CREATE INDEX IF NOT EXISTS idx_memories_scope_live ON memories(scope_key, superseded_at, id DESC)");
  if (!hadSource) {
    // Provenance of rows written before v7, from the actor that created them.
    db.run("UPDATE memories SET source = 'auto', confidence = 0.7 WHERE created_by = 'system:auto-extract'");
    db.run("UPDATE memories SET source = 'admin' WHERE created_by = 'system:web-admin'");
  }
  db.run("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
}

/**
 * v8: learning and evolution (v0.6.2).
 *
 * - `turn_outcomes`: one row per conversation turn, keyed by the transcript's
 *   `turn_id`: how it ended, what its tools did, the feedback it got later (a
 *   reaction, a correction or praise in the next message, a rephrased request)
 *   and which lessons and skills it carried. No message text is stored here.
 * - `turn_replies`: which message the agent sent for which turn, so a
 *   reaction on a reply finds its turn.
 * - `lessons`: what the agent learned about how to work, one row per lesson,
 *   with its reach (`kind`, `scope_key`, `subject`), its origin, evidence,
 *   confidence and use. A lesson is retired, not deleted.
 * - `learning_events`: the ledger of every learned change with the state
 *   before and after, so each entry can be approved, rejected or undone.
 * - `agent_traces` gains the turn, the caller and the origin of a trace;
 *   `skills` gains use counters.
 */
const V8_LEARNING = `
CREATE TABLE IF NOT EXISTS turn_outcomes (
  turn_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  lane_key TEXT NOT NULL,
  caller_id TEXT,
  origin TEXT NOT NULL DEFAULT 'member',
  trigger_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_errors INTEGER NOT NULL DEFAULT 0,
  hit_limit INTEGER NOT NULL DEFAULT 0,
  guard_fired INTEGER NOT NULL DEFAULT 0,
  feedback INTEGER NOT NULL DEFAULT 0,
  feedback_source TEXT,
  retried INTEGER NOT NULL DEFAULT 0,
  lessons_json TEXT NOT NULL DEFAULT '[]',
  skills_json TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_outcomes_lane ON turn_outcomes(lane_key, ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_turn_outcomes_scope ON turn_outcomes(scope_key, ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_turn_outcomes_ended ON turn_outcomes(ended_at);

CREATE TABLE IF NOT EXISTS turn_replies (
  scope_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, message_id)
);
CREATE INDEX IF NOT EXISTS idx_turn_replies_created ON turn_replies(created_at);

CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  origin TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'turn',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  confidence REAL NOT NULL DEFAULT 0.7,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retired_at INTEGER,
  retired_reason TEXT,
  superseded_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_lessons_reach ON lessons(scope_key, kind, subject, retired_at);
CREATE INDEX IF NOT EXISTS idx_lessons_retired ON lessons(retired_at);

CREATE TABLE IF NOT EXISTS learning_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  target_id TEXT,
  summary TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  origin TEXT NOT NULL,
  origin_user_id TEXT,
  source TEXT NOT NULL DEFAULT 'turn',
  resolved_by TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_learning_events_created ON learning_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_learning_events_status ON learning_events(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_learning_events_scope ON learning_events(scope_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_learning_events_target ON learning_events(kind, target_id);
`;

function applyV8(db: Db): void {
  const hadOrigin = db.query<{ name: string }, []>("PRAGMA table_info(agent_traces)").all().some((c) => c.name === "origin");
  addColumn(db, "agent_traces", "turn_id", "TEXT");
  addColumn(db, "agent_traces", "caller_id", "TEXT");
  addColumn(db, "agent_traces", "origin", "TEXT NOT NULL DEFAULT 'member'");
  db.run("CREATE INDEX IF NOT EXISTS idx_agent_traces_turn ON agent_traces(turn_id)");
  // Traces written before v8 know only whether an owner was the caller.
  if (!hadOrigin) db.run("UPDATE agent_traces SET origin = 'owner' WHERE caller_is_owner = 1");

  addColumn(db, "skills", "use_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "skills", "last_used_at", "INTEGER");
  // Uses and failed uses since the skill's text last changed (its track record).
  addColumn(db, "skills", "recent_uses", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "skills", "recent_fails", "INTEGER NOT NULL DEFAULT 0");
  // When counting began for this text; an unused skill is judged from here, not from before v8.
  addColumn(db, "skills", "tracked_since", "INTEGER");
  db.run("UPDATE skills SET tracked_since = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE tracked_since IS NULL");
}

/**
 * v9 (tgseek v0.6.4): where a plugin is switched on, and knowledge-base sources.
 *
 * `plugin_scopes` holds one row per plugin and conversation where the operator
 * or a moderator decided differently from the plugin's default (a plugin that
 * reads messages or memory is off everywhere until it is switched on).
 * `kb_sources` are the places a plugin's importer pulls documents from on a
 * schedule; `kb_source_docs` remembers what each source delivered, so a
 * document that is gone from the source can be removed.
 */
const V9_PLUGIN_SDK = `
CREATE TABLE IF NOT EXISTS plugin_scopes (
  plugin_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, scope_key)
);
CREATE INDEX IF NOT EXISTS idx_plugin_scopes_scope ON plugin_scopes(scope_key);

CREATE TABLE IF NOT EXISTS kb_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plugin_id TEXT NOT NULL,
  importer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  folder TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  interval_minutes INTEGER NOT NULL DEFAULT 360,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  last_ok_at INTEGER,
  last_status TEXT NOT NULL DEFAULT 'never',
  last_error TEXT,
  last_stats_json TEXT,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_key, folder)
);
CREATE INDEX IF NOT EXISTS idx_kb_sources_plugin ON kb_sources(plugin_id);

CREATE TABLE IF NOT EXISTS kb_source_docs (
  source_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  kb_path TEXT NOT NULL,
  hash TEXT NOT NULL,
  content_hash TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, path)
);
`;

function applyV9(db: Db): void {
  // Model tokens a plugin may use per day; NULL means the default budget.
  addColumn(db, "installed_plugins", "llm_daily_tokens", "INTEGER");
}

/**
 * v10 (tgseek v0.6.5): what a model can do and costs, and narrower grants.
 *
 * - `provider_models` gains capability flags, prices per million tokens and
 *   where that knowledge came from (`meta_source`). NULL means "nobody said":
 *   the bundled catalog of model families answers then.
 * - `model_slots` gains a reasoning effort and the slot's own ordered backup
 *   models; `providers` gains further API keys beside `api_key`.
 * - `usage_events` gains who the call was for and what it cost, so budgets can
 *   be kept per conversation and per person.
 * - `acl_rules.limits_json` narrows a rule to part of a capability. NULL means
 *   the whole capability, which is what every earlier rule keeps meaning.
 * - `reminders` are the one-shot notes a member asked the bot to post back to
 *   them; they are sent as written, without a model.
 */
const V10_MODEL_GATEWAY = `
CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  thread_id TEXT,
  reply_to_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_at);
CREATE INDEX IF NOT EXISTS idx_reminders_user ON reminders(scope_key, user_id, status);
CREATE INDEX IF NOT EXISTS idx_usage_events_scope ON usage_events(scope_key, created_at);
`;

function applyV10(db: Db): void {
  // The transcript may advance created_at past a summary watermark. Never use it as evidence of message age.
  addColumn(db, "messages", "sent_at", "INTEGER");
  db.run("CREATE INDEX IF NOT EXISTS idx_messages_personal ON messages(scope_key, sender_id, thread_id, sent_at)");
  for (const flag of ["supports_tools", "supports_streaming", "supports_documents", "supports_reasoning", "supports_json_schema", "native_search"]) {
    addColumn(db, "provider_models", flag, "INTEGER");
  }
  // USD per million tokens.
  for (const price of ["price_in", "price_out", "price_cached"]) addColumn(db, "provider_models", price, "REAL");
  // Every row written before v10 was written by the operator.
  addColumn(db, "provider_models", "meta_source", "TEXT NOT NULL DEFAULT 'manual'");

  addColumn(db, "model_slots", "reasoning_effort", "TEXT");
  addColumn(db, "model_slots", "fallbacks_json", "TEXT NOT NULL DEFAULT '[]'");
  addColumn(db, "providers", "api_keys_json", "TEXT NOT NULL DEFAULT '[]'");

  addColumn(db, "usage_events", "caller_key", "TEXT");
  // NULL: the model had no known price when the call was made.
  addColumn(db, "usage_events", "cost_micro_usd", "INTEGER");
  db.run("CREATE INDEX IF NOT EXISTS idx_usage_events_caller ON usage_events(caller_key, created_at)");

  addColumn(db, "acl_rules", "limits_json", "TEXT");
}

/**
 * v11 (tgseek v0.6.6): the working computer.
 *
 * - `sandbox_runs` keeps a bounded record of every sandbox command and file
 *   action (what ran, for whom, how it ended and how much of its output).
 * - `durable_tasks` stores background tasks and sandbox jobs with their steps,
 *   so a restart can tell what was interrupted.
 * - `skills`, `skill_revisions` and `skill_drafts` gain `files_json`: the script
 *   files that travel with a `SKILL.md`.
 * - `episode_embeddings` and `lesson_embeddings` hold vectors beside the word
 *   index of episodes and lessons, as `memory_embeddings` does for memories.
 * - `turn_outcomes` gains the kind of run (a live turn, a goal, a job, a background
 *   task) and who created an autonomous run; `lessons` gains how often a turn that
 *   carried the lesson was later corrected or praised.
 */
const V11_WORKING_COMPUTER = `
CREATE TABLE IF NOT EXISTS sandbox_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  caller_id TEXT,
  caller_is_owner INTEGER NOT NULL DEFAULT 0,
  run_origin TEXT NOT NULL DEFAULT 'live',
  command TEXT NOT NULL DEFAULT '',
  exit_code INTEGER,
  status TEXT NOT NULL DEFAULT 'done',
  limit_exceeded TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  stdout_head TEXT NOT NULL DEFAULT '',
  stdout_tail TEXT NOT NULL DEFAULT '',
  stderr_head TEXT NOT NULL DEFAULT '',
  stderr_tail TEXT NOT NULL DEFAULT '',
  artifact_path TEXT,
  artifact_bytes INTEGER,
  job_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sandbox_runs_created ON sandbox_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sandbox_runs_scope ON sandbox_runs(scope_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sandbox_runs_caller ON sandbox_runs(caller_id, created_at DESC);

CREATE TABLE IF NOT EXISTS durable_tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  caller_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  steps_json TEXT NOT NULL DEFAULT '[]',
  result_summary TEXT,
  error TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_durable_tasks_status ON durable_tasks(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_durable_tasks_scope ON durable_tasks(scope_key, created_at DESC);

CREATE TABLE IF NOT EXISTS episode_embeddings (
  episode_id INTEGER PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lesson_embeddings (
  lesson_id INTEGER PRIMARY KEY REFERENCES lessons(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

-- A reworded lesson no longer means what its vector said.
CREATE TRIGGER IF NOT EXISTS trg_lesson_embeddings_text AFTER UPDATE OF text ON lessons
WHEN old.text IS NOT new.text BEGIN
  DELETE FROM lesson_embeddings WHERE lesson_id = new.id;
END;
`;

function applyV11(db: Db): void {
  for (const table of ["skills", "skill_revisions", "skill_drafts"]) addColumn(db, table, "files_json", "TEXT NOT NULL DEFAULT '{}'");
  // 'live' for every turn written before v11; a goal, job or background task writes its own kind.
  addColumn(db, "turn_outcomes", "run_kind", "TEXT NOT NULL DEFAULT 'live'");
  // Who created an autonomous run, and the origin their authority had when it was created.
  addColumn(db, "turn_outcomes", "creator_user_id", "TEXT");
  addColumn(db, "turn_outcomes", "creator_origin", "TEXT NOT NULL DEFAULT ''");
  // Which polarities of a turn's feedback were already counted on its lessons (1 corrected, 2 praised), so each counts once.
  addColumn(db, "turn_outcomes", "feedback_counted", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "lessons", "corrected_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "lessons", "praised_count", "INTEGER NOT NULL DEFAULT 0");
}

/**
 * v12 (tgseek v0.6.7): daily use.
 *
 * - `sandbox_runs` gains `changes_json`: the files a command created or changed
 *   (names and sizes, bounded), empty for every earlier record.
 * - `goals` gains `settings_json`: settings of a goal that are not its schedule
 *   or its trigger (its active hours).
 */
function applyV12(db: Db): void {
  addColumn(db, "sandbox_runs", "changes_json", "TEXT NOT NULL DEFAULT '{}'");
  addColumn(db, "goals", "settings_json", "TEXT NOT NULL DEFAULT '{}'");
}

/**
 * v13 (tgseek v0.6.9): accounting the operator can act on.
 *
 * - `usage_events` gains `job_id`: the scheduled job a model call was made for
 *   (DU-94), so a run's and a job's tokens and cost can be read; null for every
 *   earlier row and for calls outside a job run.
 * - `lessons` gains `subject_version` (DU-97): the tool schema a tool lesson was
 *   learned against; empty until the first nightly care stamps it.
 * - `usage_events` gains `error_class` (DU-99): why a failed call failed; empty
 *   for calls that worked and for earlier rows.
 * - `provider_models` gains `kind` (DU-98: what the model is for; null reads its
 *   name) and `price_per_mchars` (DU-91: a speech price per million characters).
 */
function applyV13(db: Db): void {
  addColumn(db, "usage_events", "job_id", "TEXT");
  db.run("CREATE INDEX IF NOT EXISTS idx_usage_events_job ON usage_events(job_id, created_at) WHERE job_id IS NOT NULL");
  // DU-97: the version of the tool a tool lesson was learned against; a lesson outlives no change of it.
  addColumn(db, "lessons", "subject_version", "TEXT NOT NULL DEFAULT ''");
  // DU-99: why a failed model call failed (a class, never the provider's text); empty for calls that worked.
  addColumn(db, "usage_events", "error_class", "TEXT NOT NULL DEFAULT ''");
  // DU-98: what a model is for (chat, embedding, stt, tts, image); null leaves it to the catalog and the name.
  addColumn(db, "provider_models", "kind", "TEXT");
  // DU-91: USD per million characters a speech model reads aloud.
  addColumn(db, "provider_models", "price_per_mchars", "REAL");
  // DU-92: a group's rules that need no model (`GroupRules`), what they did, and the notices they remove later.
  addColumn(db, "chat_configs", "rules_json", "TEXT NOT NULL DEFAULT '{}'");
  db.run(`CREATE TABLE IF NOT EXISTS moderation_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_key TEXT NOT NULL,
    rule TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT,
    target_name TEXT NOT NULL DEFAULT '',
    message_id TEXT,
    detail TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT 'done',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_moderation_actions_scope ON moderation_actions(scope_key, created_at DESC)");
  db.run("CREATE INDEX IF NOT EXISTS idx_moderation_actions_created ON moderation_actions(created_at)");
  db.run(`CREATE TABLE IF NOT EXISTS scheduled_deletions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_key TEXT NOT NULL,
    message_id TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_scheduled_deletions_due ON scheduled_deletions(due_at)");
}

/**
 * v14 (tgseek v0.6.10): scheduled work that says what it did (DU-108 to DU-112).
 *
 * - `scheduled_jobs` gains `delivery_scope_key` (an agent job's result goes there
 *   while it keeps running where `scope_key` says; null delivers where it runs,
 *   which is what every earlier job does), `failure_scope_key` (where a failed run
 *   is reported; null: the creator's private chat) and `requires_json` (the tools
 *   a job declares it needs, checked before and after each run; empty for every
 *   earlier job).
 * - `task_runs` gains `outcome` (why a run ended as it did; empty for earlier
 *   rows), `turn_id` (the run's transcript turn and tool record) and
 *   `detail_json` (delivery and notice, bounded, no message text). `status` may
 *   now also be `uncertain`: a result may have reached its target.
 * - `tool_audits`: per turn or run, which tools were authorized, offered,
 *   deferred, loaded and called (names and reasons only), kept two weeks.
 */
function applyV14(db: Db): void {
  addColumn(db, "scheduled_jobs", "delivery_scope_key", "TEXT");
  addColumn(db, "scheduled_jobs", "failure_scope_key", "TEXT");
  addColumn(db, "scheduled_jobs", "requires_json", "TEXT NOT NULL DEFAULT '[]'");
  addColumn(db, "task_runs", "outcome", "TEXT NOT NULL DEFAULT ''");
  addColumn(db, "task_runs", "turn_id", "TEXT");
  addColumn(db, "task_runs", "detail_json", "TEXT NOT NULL DEFAULT '{}'");
  db.run(`CREATE TABLE IF NOT EXISTS tool_audits (
    turn_id TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL,
    lane_key TEXT NOT NULL,
    run_kind TEXT NOT NULL,
    job_id TEXT,
    created_at INTEGER NOT NULL,
    audit_json TEXT NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_tool_audits_scope ON tool_audits(scope_key, created_at DESC)");
  db.run("CREATE INDEX IF NOT EXISTS idx_tool_audits_created ON tool_audits(created_at)");
  db.run("CREATE INDEX IF NOT EXISTS idx_jobs_delivery ON scheduled_jobs(delivery_scope_key) WHERE delivery_scope_key IS NOT NULL");
}

function applyV16(db: Db): void {
  addColumn(db, "providers", "endpoint_caps_json", "TEXT NOT NULL DEFAULT '{}'");
  addColumn(db, "provider_models", "capabilities_json", "TEXT NOT NULL DEFAULT '{}'");
  addColumn(db, "provider_models", "last_probed_at", "INTEGER");
  addColumn(db, "provider_models", "last_probe_ok", "INTEGER CHECK (last_probe_ok IN (0, 1))");
  db.run(`CREATE TABLE IF NOT EXISTS media_sessions (
    id TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    media_kind TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    transport TEXT NOT NULL,
    interaction_id TEXT,
    thought_signature TEXT,
    parent_id TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`);
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_media_sessions_msg ON media_sessions (scope_key, message_id)");
  db.run("CREATE INDEX IF NOT EXISTS idx_media_sessions_exp ON media_sessions (expires_at)");
  db.run("CREATE INDEX IF NOT EXISTS idx_media_sessions_scope ON media_sessions (scope_key, created_at DESC)");
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "init", sql: V1_INIT },
  { version: 2, name: "memory-v4", sql: V2_MEMORY },
  { version: 3, name: "skill-evolution", sql: V3_SKILL_EVOLUTION },
  { version: 4, name: "agent-traces", sql: V4_AGENT_TRACES },
  { version: 5, name: "goals", sql: V5_GOALS },
  { version: 6, name: "session-transcript", sql: V6_SESSION, apply: applyV6 },
  { version: 7, name: "layered-memory", sql: V7_LAYERED_MEMORY, apply: applyV7 },
  { version: 8, name: "learning", sql: V8_LEARNING, apply: applyV8 },
  { version: 9, name: "plugin-sdk-2-2", sql: V9_PLUGIN_SDK, apply: applyV9 },
  { version: 10, name: "model-gateway", sql: V10_MODEL_GATEWAY, apply: applyV10 },
  { version: 11, name: "working-computer", sql: V11_WORKING_COMPUTER, apply: applyV11 },
  { version: 12, name: "daily-use", sql: "SELECT 1;", apply: applyV12 },
  { version: 13, name: "accounting", sql: "SELECT 1;", apply: applyV13 },
  { version: 14, name: "scheduled-integrity", sql: "SELECT 1;", apply: applyV14 },
  { version: 15, name: "spam-review", sql: `
    CREATE TABLE IF NOT EXISTS spam_review_messages (
      scope_key TEXT NOT NULL, sender_id TEXT NOT NULL, message_id TEXT NOT NULL,
      PRIMARY KEY (scope_key, sender_id, message_id)
    ) WITHOUT ROWID;
  ` },
  { version: 16, name: "provider-capabilities-media-sessions", sql: "SELECT 1;", apply: applyV16 },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export function currentSchemaVersion(db: Db): number {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  return row?.user_version ?? 0;
}

/**
 * Applies pending migrations in order, each inside its own transaction, and
 * records progress in `PRAGMA user_version`. Safe to call on every start.
 * Later versions must stay additive and idempotent.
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
      m.apply?.(db);
      db.run(`PRAGMA user_version = ${m.version}`);
    })();
  }
  return { from, to: currentSchemaVersion(db) };
}
