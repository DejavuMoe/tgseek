/**
 * `/new`: a fresh context for the caller, without deleting anything.
 *
 * What a turn carries comes from two places. The caller's own lane (the
 * session transcript: tool work of earlier turns and the lane note) is cut by
 * an empty compaction event that covers everything recorded so far, so later
 * reads start after it. In a direct chat the conversation itself is the
 * caller's too: the summary's watermark moves to the newest stored message
 * and the summary is emptied, so no earlier message is sent again.
 *
 * In a group only the lane is cut. The group's history and summary belong to
 * everyone there and are left as they are. Stored messages, episodes, memory
 * and lessons are untouched everywhere.
 */
import { randomUUID } from "node:crypto";
import type { Repos } from "../db/repo";
import type { Scope } from "../scope";
import { turnQueueKey } from "./conversation";

export type FreshContextRepos = Pick<Repos, "sessionEvents" | "summaries" | "messages">;

export interface FreshContextResult {
  /** The lane had recorded work that is no longer replayed. */
  lane: boolean;
  /** Direct chat only: earlier messages and the summary are no longer sent. */
  conversation: boolean;
}

export function startFreshContext(
  repos: FreshContextRepos,
  scope: Scope,
  callerId: string | null,
  threadId: string | undefined,
  now = Date.now(),
): FreshContextResult {
  const laneKey = turnQueueKey(scope, callerId, threadId);
  const lastId = repos.sessionEvents.lastId(laneKey, threadId ?? "");
  const lane = lastId > 0;
  // A direct chat is always marked, also with nothing recorded: a turn being prepared notices the cut by this event.
  if (lane || scope.type === "dm") {
    // Read by `latestCompaction`: no note, and turns only after `throughId`.
    repos.sessionEvents.append({
      scopeKey: scope.key, threadId, laneKey, turnId: randomUUID(), callerId, seq: 0, kind: "compaction", content: "",
      meta: { throughId: lastId, fresh: true, threadId: threadId ?? "" }, createdAt: now,
    });
  }
  let conversation = false;
  if (scope.type === "dm") {
    const newest = repos.messages.recentForContext(scope.key, 1, threadId).at(-1);
    const prev = repos.summaries.get(scope.key, threadId);
    const lastMsgId = newest?.messageId ?? prev?.lastMsgId;
    if (lastMsgId !== undefined && (prev?.lastMsgId !== lastMsgId || prev.summary.trim())) {
      repos.summaries.upsert({ scopeKey: scope.key, threadId, summary: "", lastMsgId, msgCount: prev?.msgCount ?? 0, updatedAt: now });
      conversation = true;
    }
  }
  return { lane, conversation };
}
