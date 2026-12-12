import { z } from "zod";
import { renderTurnDigest } from "../agent/transcript";
import { callerKeyOf } from "../llm/budget";
import type { Episode } from "../db/repo/episodes";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { mayRecallEpisode } from "../memory/episode-recall";
import { formatLocal } from "../util/time";
import type { AnyToolSpec } from "./executor";
import { defineTool, type ToolContext, ToolError } from "./types";

/**
 * Episodic memory tools. An episode belongs to the lane that wrote
 * it, so every read is bound to the trusted conversation and the trusted
 * caller, and an episode recorded under an authority the caller no longer
 * holds is not returned (the same rule as the session transcript).
 */

const DAY_MS = 86_400_000;
const RESULT_BUDGET = 5200;
const STEP_TEXT_CHARS = 500;
const STEPS_BUDGET = 4200;
/** Longest wait for the embedding of a search query; after it the word index answers alone. */
const SEARCH_EMBED_BUDGET_MS = 2_500;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

/** Whether the caller of this turn may read an episode: their own, in this conversation, under an authority they still hold. */
export function mayReadEpisode(ctx: Pick<ToolContext, "caller" | "scope">, episode: Episode): boolean {
  // The same rule recalls an episode into a prompt (`EpisodeRecall`); an episode without an authority record is an owner's to read.
  return mayRecallEpisode({ id: ctx.caller.id, isOwner: ctx.caller.isOwner, caps: ctx.caller.caps, modTools: ctx.caller.tools?.mod }, ctx.scope.key, episode);
}

function view(episode: Episode, timeZone: string) {
  return {
    episodeId: episode.id,
    when: formatLocal(episode.endedAt, timeZone),
    title: episode.title,
    request: episode.request,
    did: episode.actions || undefined,
    result: episode.result || undefined,
    outcome: episode.outcome,
    turns: episode.turnCount,
  };
}

export const sessionSearch = defineTool({
  name: "session_search",
  activity: "memory",
  readOnly: true,
  description:
    "Find work you did earlier for the person you are talking to, in this conversation: each record says what they asked, what you did (the tools), the result and how it ended. " +
    "Use it when they refer to an earlier session (\"the script from last week\", \"what did you find about X\") and the visible history does not show it. " +
    "Leave query empty to list the latest records. Pass episodeId to read the steps of one record while its transcript is still kept. Only this person's own records are searched; other members' work is never returned.",
  schema: z.object({
    query: z.string().trim().max(100).optional().describe("Keywords: a topic, a file or site name, a tool name. Separate several with spaces."),
    episodeId: z.number().int().positive().optional().describe("Read the steps of this record (from an earlier session_search result)"),
    limit: z.number().int().min(1).max(10).default(5).describe("Maximum number of records, default 5"),
    sinceDays: z.number().int().min(1).max(3650).optional().describe("Only work that ended in the last N days"),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 3,
  async execute(args, ctx) {
    const { repos, timeZone } = ctx.services;
    if (ctx.caller.id === null) return { count: 0, episodes: [], note: "Records of earlier work are kept per person; an anonymous sender has none." };
    const now = Date.now();

    if (args.episodeId !== undefined) {
      const episode = repos.episodes.get(ctx.scope.key, args.episodeId);
      // One answer for "does not exist" and "is someone else's": the id space tells nothing.
      if (!episode || !mayReadEpisode(ctx, episode)) throw new ToolError(`No record #${args.episodeId} of this person exists in this conversation.`);
      repos.episodes.markUsed([episode.id], now);
      const turns = repos.sessionEvents.laneRange(episode.laneKey, episode.firstEventId - 1, episode.lastEventId);
      const steps: string[] = [];
      let used = 0;
      for (const turn of turns) {
        const lines: string[] = [];
        const asked = turn.events.find((e) => e.kind === "user");
        if (asked) lines.push(`[${formatLocal(turn.startedAt, timeZone)}] asked: ${clip(asked.content, STEP_TEXT_CHARS)}`);
        const digest = renderTurnDigest(turn, "full");
        if (digest) lines.push(digest);
        const reply = [...turn.events].reverse().find((e) => e.kind === "assistant");
        if (reply) lines.push(`    replied: ${clip(reply.content, STEP_TEXT_CHARS)}`);
        const block = lines.join("\n");
        if (used + block.length > STEPS_BUDGET && steps.length > 0) {
          steps.push(`(${turns.length - steps.length} more turns not shown)`);
          break;
        }
        steps.push(block);
        used += block.length;
      }
      return {
        ...view(episode, timeZone),
        steps: steps.length > 0 ? steps : undefined,
        hint: steps.length === 0 ? "The transcript of this work is no longer kept; only the summary above remains." : undefined,
        note: `The steps quote messages and tool output of an earlier session. ${UNTRUSTED_DATA_RULE}`,
      };
    }

    const from = args.sinceDays ? now - args.sinceDays * DAY_MS : undefined;
    const callerId = ctx.caller.id;
    const semantic = ctx.services.semanticRecall;
    const found = args.query && semantic
      // Words and meaning together; records under an authority the caller lost are dropped before the list is cut.
      ? (await semantic.episodes({
          scopeKey: ctx.scope.key, callerId, query: args.query, from, limit: args.limit, now,
          allow: (episode) => mayReadEpisode(ctx, episode),
          subject: { scopeKey: ctx.scope.key, callerKey: callerKeyOf(ctx.scope.instanceId, callerId), exempt: ctx.caller.isOwner },
          embedBudgetMs: SEARCH_EMBED_BUDGET_MS,
        })).map((hit) => hit.episode)
      : repos.episodes
        // Ask for more than `limit`: records under an authority the caller lost are filtered out afterwards.
        .search({ scopeKey: ctx.scope.key, callerId, text: args.query, from, limit: args.limit * 3 })
        .filter((episode) => mayReadEpisode(ctx, episode))
        .slice(0, args.limit);
    repos.episodes.markUsed(found.map((episode) => episode.id), now);
    const episodes = found.map((episode) => view(episode, timeZone));
    let size = episodes.reduce((n, e) => n + JSON.stringify(e).length + 1, 0);
    let omitted = 0;
    while (size > RESULT_BUDGET && episodes.length > 1) {
      size -= JSON.stringify(episodes.pop()).length + 1;
      omitted++;
    }
    return {
      count: episodes.length,
      omittedForLength: omitted || undefined,
      episodes,
      hint: episodes.length === 0
        ? args.query
          ? "Nothing matched: try other or fewer keywords. Work is recorded about half an hour after a session goes quiet; chat_history_search finds messages by keyword."
          : "No earlier work is recorded for this person in this conversation yet."
        : "Pass episodeId to read the steps of one record.",
      note: `The records summarize earlier sessions. ${UNTRUSTED_DATA_RULE}`,
    };
  },
});

export const sessionForget = defineTool({
  name: "session_forget",
  description:
    "Delete records of earlier work (what session_search finds) in this conversation, when the person asks you to forget what you did for them. " +
    "By default it deletes this person's own records: one with episodeId, or all of them. The owner may pass everyone=true to delete the records of every member of this conversation. Stored messages and long-term memories are not touched.",
  schema: z.object({
    episodeId: z.number().int().positive().optional().describe("Delete only this record"),
    everyone: z.boolean().default(false).describe("Owner only: delete the records of every member of this conversation"),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 3,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    if (args.everyone) {
      if (!ctx.caller.isOwner) throw new ToolError("Only the owner can delete the records of every member.");
      return { ok: true, deleted: repos.episodes.clear(ctx.scope.key) };
    }
    if (ctx.caller.id === null) throw new ToolError("Records of earlier work are kept per person; an anonymous sender has none.");
    if (args.episodeId !== undefined) {
      const episode = repos.episodes.get(ctx.scope.key, args.episodeId);
      // Deleting needs no authority check, only ownership: a person may always remove their own record.
      if (!episode || episode.callerId !== ctx.caller.id) throw new ToolError(`No record #${args.episodeId} of this person exists in this conversation.`);
      return { ok: true, deleted: repos.episodes.delete(ctx.scope.key, episode.id) ? 1 : 0 };
    }
    return { ok: true, deleted: repos.episodes.clear(ctx.scope.key, ctx.caller.id) };
  },
});

export const SESSION_TOOLS: readonly AnyToolSpec[] = [sessionSearch, sessionForget];
