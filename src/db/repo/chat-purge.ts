import type { Db } from "../client";
import { SettingsRepo } from "./settings";
import { requests, saveRequests } from "../../features/self-service";

export interface ChatPurgeOptions {
  memories?: boolean;
  summaries?: boolean;
  history?: boolean;
  acl?: boolean;
  deleteJobs?: boolean;
  removeChat?: boolean;
}

/** Deletes only the requested data of one conversation. An absent result means jobs blocked the purge. */
export function purgeDepartedChat(db: Db, scopeKey: string, options: ChatPurgeOptions) {
  return db.transaction(() => {
    if (!options.deleteJobs && db.query(
      "SELECT 1 FROM scheduled_jobs WHERE scope_key = ? AND (enabled = 1 OR ? = 1) LIMIT 1",
    ).get(scopeKey, options.removeChat ? 1 : 0)) {
      return null;
    }
    const removedJobs = options.deleteJobs
      ? db.query<{ id: string }, [string]>("DELETE FROM scheduled_jobs WHERE scope_key = ? RETURNING id").all(scopeKey)
      : [];
    const deleted = {
      memories: options.memories ? db.query("DELETE FROM memories WHERE scope_key = ?").run(scopeKey).changes : 0,
      summaries: options.summaries ? db.query("DELETE FROM chat_summaries WHERE scope_key = ?").run(scopeKey).changes : 0,
      messages: options.history ? db.query("DELETE FROM messages WHERE scope_key = ?").run(scopeKey).changes : 0,
      sessionEvents: options.history ? db.query("DELETE FROM session_events WHERE scope_key = ?").run(scopeKey).changes : 0,
      // Episodes summarize the transcript, so they leave with it.
      episodes: options.history ? db.query("DELETE FROM episodes WHERE scope_key = ?").run(scopeKey).changes : 0,
      acl: options.acl ? db.query("DELETE FROM acl_rules WHERE scope_key = ?").run(scopeKey).changes : 0,
      jobs: removedJobs.length,
      chatRemoved: false,
    };
    if (options.history || options.removeChat) db.query("DELETE FROM spam_review_messages WHERE scope_key = ?").run(scopeKey);
    // The cursors of its lanes point into the transcript that was just deleted.
    if (options.history) db.query("DELETE FROM episode_cursors WHERE scope_key = ?").run(scopeKey);
    // What the turns' outcomes and traces describe is gone with the transcript.
    if (options.history) {
      db.query("DELETE FROM turn_replies WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM turn_outcomes WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM agent_traces WHERE scope_key = ?").run(scopeKey);
      // So do the tool records of its turns and runs.
      db.query("DELETE FROM tool_audits WHERE scope_key = ?").run(scopeKey);
    }
    // Lessons are long-term memory of the conversation; their ledger entries leave with them.
    if (options.memories) {
      db.query("DELETE FROM lessons WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM learning_events WHERE scope_key = ?").run(scopeKey);
    }
    if (options.removeChat) {
      db.query("DELETE FROM pending_verifications WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM action_tokens WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM plugin_kv WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM plugin_scopes WHERE scope_key = ?").run(scopeKey);
      // A source that filled this conversation's knowledge base has nowhere to write to.
      db.query("DELETE FROM kb_source_docs WHERE source_id IN (SELECT id FROM kb_sources WHERE scope_key = ?)").run(scopeKey);
      db.query("DELETE FROM kb_sources WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM goals WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM reminders WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM moderation_actions WHERE scope_key = ?").run(scopeKey);
      db.query("DELETE FROM scheduled_deletions WHERE scope_key = ?").run(scopeKey);
      // A job that told its failures here tells its creator in private again (DU-114); one that posts here pauses at
      // its next run, when it finds the conversation gone.
      db.query("UPDATE scheduled_jobs SET failure_scope_key = NULL WHERE failure_scope_key = ?").run(scopeKey);
      const settings = new SettingsRepo(db);
      const signals = requests(settings, Date.now());
      for (const key of signals.keys()) if (key.slice(0, key.lastIndexOf("|")) === scopeKey) signals.delete(key);
      saveRequests(settings, signals);
      // Shared documents were bound to a conversation that no longer exists.
      db.query("DELETE FROM kb_bindings WHERE scope_key = ?").run(scopeKey);
      db.query("UPDATE known_users SET last_seen_scope = NULL WHERE last_seen_scope = ?").run(scopeKey);
      deleted.chatRemoved = db.query("DELETE FROM chat_configs WHERE scope_key = ?").run(scopeKey).changes > 0;
    }
    return { deleted, removedJobs };
  }).immediate();
}
