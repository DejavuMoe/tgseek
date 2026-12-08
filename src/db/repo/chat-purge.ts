import type { Scope } from "../../scope";
import type { Db } from "../client";

export interface ChatPurgeOptions {
  memories?: boolean;
  summaries?: boolean;
  history?: boolean;
  acl?: boolean;
  deleteJobs?: boolean;
  removeChat?: boolean;
}

/** Deletes only the requested chat data. An absent result means jobs blocked the purge. */
export function purgeDepartedChat(db: Db, scope: Scope, options: ChatPurgeOptions) {
  const { chatId, key } = scope;
  return db.transaction(() => {
    if (!options.deleteJobs && db.query(
      "SELECT 1 FROM scheduled_jobs WHERE (scope_key = ? OR target_chat_id = ?) AND (enabled = 1 OR ? = 1) LIMIT 1",
    ).get(key, chatId, options.removeChat ? 1 : 0)) {
      return null;
    }
    const removedJobs = options.deleteJobs
      ? db.query<{ id: string }, [string, number]>(
        "DELETE FROM scheduled_jobs WHERE scope_key = ? OR target_chat_id = ? RETURNING id",
      ).all(key, chatId)
      : [];
    const deleted = {
      memories: options.memories ? db.query("DELETE FROM memories WHERE scope_key = ?").run(key).changes : 0,
      summaries: options.summaries ? db.query("DELETE FROM chat_summaries WHERE chat_id = ?").run(chatId).changes : 0,
      messages: options.history ? db.query("DELETE FROM messages WHERE chat_id = ?").run(chatId).changes : 0,
      acl: options.acl ? db.query("DELETE FROM acl_rules WHERE scope_key = ?").run(key).changes : 0,
      jobs: removedJobs.length,
      chatRemoved: false,
    };
    if (options.removeChat) {
      db.query("DELETE FROM pending_verifications WHERE chat_id = ?").run(chatId);
      db.query("DELETE FROM action_tokens WHERE scope_key = ?").run(key);
      db.query("DELETE FROM plugin_kv WHERE scope_key = ?").run(key);
      db.query("UPDATE known_users SET last_seen_chat_id = NULL WHERE last_seen_chat_id = ?").run(chatId);
      deleted.chatRemoved = db.query("DELETE FROM chat_configs WHERE chat_id = ?").run(chatId).changes > 0;
    }
    return { deleted, removedJobs };
  }).immediate();
}
