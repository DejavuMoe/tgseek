/**
 * Shared fixtures of the learning tests (v0.6.2): a fixed clock, a port that
 * records what the owner is sent, a scripted model that answers by system
 * prompt, and the whole learning wiring (`createLearning`) over fakes.
 */
import { OwnerDirectory } from "../src/auth";
import type { ButtonRows } from "../src/channels/types";
import type { Repos } from "../src/db/repo";
import type { NewEpisode } from "../src/db/repo/episodes";
import type { NewTurnOutcome } from "../src/db/repo/outcomes";
import type { SessionEvent, SessionTurn } from "../src/db/repo/session-events";
import { ActionTokenStore } from "../src/format/action-tokens";
import { LearningLedger } from "../src/learning/ledger";
import type { SkillLifecycleDeps } from "../src/learning/skills";
import { createLearning, type Learning, type LearningWiringDeps } from "../src/learning/wiring";
import type { LlmGenerateParams } from "../src/llm/types";
import type { KnowledgeBase } from "../src/memory/kb";
import { scopeFromKey, type Capability } from "../src/scope";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettingsValues } from "../src/settings";
import { SkillManager } from "../src/skills/manager";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, OWNER_DM, OWNER_ID, silentLog } from "./helpers";

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** 2026-12-10 12:00 in Asia/Shanghai. */
export const T0 = Date.UTC(2026, 11, 10, 4, 0, 0);

export class Clock {
  constructor(public t = T0) {}
  readonly now = (): number => this.t;
  advance(ms: number): number {
    this.t += ms;
    return this.t;
  }
}

const open: Repos[] = [];

/** A fresh in-memory database (owner `OWNER_ID` on `INSTANCE`), closed by `closeAll`. */
export function newRepos(): Repos {
  const repos = freshRepos();
  open.push(repos);
  return repos;
}

export function closeAll(): void {
  for (const repos of open.splice(0)) {
    try {
      repos.db.close();
    } catch {
      // already closed
    }
  }
}

export interface Sent {
  scopeKey: string;
  html: string;
  buttons?: ButtonRows;
}

/** The part of `ActionPort` the learning services use, recording every message. */
export function fakePort(): { sent: Sent[]; port: { sendHtml: (scopeKey: string, html: string, opts?: { buttons?: ButtonRows }) => Promise<string[]> } } {
  const sent: Sent[] = [];
  return {
    sent,
    port: {
      sendHtml: async (scopeKey, html, opts) => {
        sent.push({ scopeKey, html, ...(opts?.buttons ? { buttons: opts.buttons } : {}) });
        return [String(sent.length)];
      },
    },
  };
}

/** Lets queued promise callbacks (notices, button replies) run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await Bun.sleep(0);
}

/** The button `data` of one sent message, in order. */
export function buttonsOf(message: Sent | undefined): Array<{ text: string; data: string }> {
  return (message?.buttons ?? []).flat().map((b) => ({ text: b.text, data: (b as { data?: string }).data ?? "" }));
}

/** Presses a button as the owner in their own direct chat. */
export async function press(actions: ActionTokenStore, data: string, by = OWNER_ID, scopeKey = OWNER_DM): Promise<void> {
  const token = actions.get(data);
  if (!token) throw new Error(`no token ${data}`);
  await token.run(scopeFromKey(scopeKey), by);
}

/** A ledger with an owner DM, a recording port and (optionally) button tokens. */
export function ledgerSetup(opts: { actions?: boolean; weeklySummary?: () => boolean; clock?: Clock; repos?: Repos } = {}) {
  const repos = opts.repos ?? newRepos();
  const clock = opts.clock ?? new Clock();
  const { sent, port } = fakePort();
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const ledger = new LearningLedger({
    repos,
    ownerScopes: () => [scopeFromKey(OWNER_DM)],
    port,
    ...(opts.actions === false ? {} : { actions }),
    ...(opts.weeklySummary ? { weeklySummary: opts.weeklySummary } : {}),
    log: silentLog,
    now: clock.now,
  });
  return { repos, clock, sent, port, actions, ledger };
}

export type Responder = (system: string, input: string, params: LlmGenerateParams) => unknown;

/**
 * A model that answers by system prompt: `respond` returns an object (sent as
 * JSON), a string (sent as is) or an `Error` (thrown, a provider failure).
 */
export function scriptedLlm(respond: Responder): FakeLlm {
  return new FakeLlm((params) => {
    const system = String(params.messages[0]?.content ?? "");
    const input = String(params.messages[1]?.content ?? "");
    const answer = respond(system, input, params);
    if (answer instanceof Error) throw answer;
    return { text: typeof answer === "string" ? answer : JSON.stringify(answer) };
  });
}

/** The system prompts a `scriptedLlm` saw, in order. */
export function promptsOf(llm: FakeLlm): string[] {
  return llm.calls.map((c) => String(c.messages[0]?.content ?? ""));
}

export interface WorldOptions {
  settings?: Partial<RuntimeSettingsValues>;
  /** Tool names the executor knows and offers. */
  tools?: string[];
  kb?: Pick<KnowledgeBase, "read" | "write">;
  slots?: (slot: string) => boolean;
  respond?: Responder;
  /** The owner's sandbox workspace a skill draft reads scripts from (SK-3). */
  scripts?: SkillLifecycleDeps["scripts"];
  /** Similarity by meaning of live lessons to a text, standing for the embedding index (DU-97). */
  similarities?: LearningWiringDeps["lessonSimilarities"];
}

/** The whole learning wiring over an in-memory database and fakes, as `src/index.ts` builds it. */
export function learningWorld(opts: WorldOptions = {}) {
  const repos = newRepos();
  const clock = new Clock();
  const { sent, port } = fakePort();
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const settings: { values: RuntimeSettingsValues } = { values: { ...DEFAULT_RUNTIME_SETTINGS, ...opts.settings } };
  const tools = new Set(opts.tools ?? ["web_fetch", "kb_write", "github_search"]);
  /** A tool's schema fingerprint as the executor would give it; tests change it to stand for a new schema. */
  const toolVersions = new Map<string, string>();
  const skills = new SkillManager({ repo: repos.skills, revisions: repos.skillRevisions, drafts: repos.skillDrafts, log: silentLog });
  const tasks = new TaskTracker();
  const state = { respond: opts.respond ?? ((): unknown => new Error("no model answer scripted")) };
  // What the access rules grant a person (the owner needs none): set per test to move someone's role.
  const grants = new Map<string, Set<Capability>>();
  const llm = scriptedLlm((system, input, params) => state.respond(system, input, params));
  const learning: Learning = createLearning({
    repos,
    llm,
    slotAvailable: (slot) => (opts.slots ? opts.slots(slot) : true),
    settings,
    port,
    actions,
    owners: new OwnerDirectory(repos.owners),
    auth: { capabilitiesFor: async (userId) => new Set(grants.get(userId ?? "") ?? []) },
    ...(opts.kb ? { kb: opts.kb } : {}),
    skills,
    ...(opts.scripts ? { scripts: opts.scripts } : {}),
    ...(opts.similarities ? { lessonSimilarities: opts.similarities } : {}),
    executor: { has: (name) => tools.has(name), visibleNames: () => [...tools], onFailure: () => {}, schemaVersion: (name) => (tools.has(name) ? (toolVersions.get(name) ?? "v1") : null) },
    tasks,
    timeZone: "Asia/Shanghai",
    scrub: (text) => text,
    log: silentLog,
    now: clock.now,
  });
  return { repos, clock, sent, port, actions, settings, tools, toolVersions, skills, tasks, llm, learning, state, grants };
}

let eventSeq = 1;

/** A transcript event as `SessionEventsRepo` returns it. */
export function sessionEvent(turn: { turnId: string; laneKey: string; scopeKey: string; callerId: string | null }, kind: SessionEvent["kind"], content: string, seq: number, toolName: string | null = null): SessionEvent {
  return {
    id: eventSeq++, scopeKey: turn.scopeKey, threadId: "", laneKey: turn.laneKey, turnId: turn.turnId, callerId: turn.callerId,
    seq, kind, messageId: null, toolName, content, meta: {}, tokensEst: 0, createdAt: T0,
  };
}

/** One transcript turn of the owner in their direct chat. */
export function ownerTurn(turnId: string, request: string, at = T0): SessionTurn {
  const base = { turnId, laneKey: OWNER_DM, scopeKey: OWNER_DM, callerId: OWNER_ID };
  return {
    ...base,
    startedAt: at,
    events: [
      sessionEvent(base, "user", request, 0),
      sessionEvent(base, "tool_call", "{}", 1, "github_search"),
      sessionEvent(base, "tool_result", "12 merged pull requests", 2, "github_search"),
      sessionEvent(base, "assistant", "Done: the notes are written.", 3),
    ],
  };
}

/** A turn outcome with the fields tests rarely care about filled in. */
export function outcome(over: Partial<NewTurnOutcome> & { turnId: string }): NewTurnOutcome {
  return {
    scopeKey: OWNER_DM, laneKey: OWNER_DM, callerId: OWNER_ID, origin: "owner", triggerMessageId: null, status: "ok",
    toolCalls: 0, toolErrors: 0, hitLimit: false, guardFired: false, lessons: [], skills: [], startedAt: T0, endedAt: T0 + 1_000,
    ...over,
  };
}

/** An owner's episode, stored; returns it with its id. */
export function storeEpisode(repos: Repos, over: Partial<NewEpisode> = {}): NewEpisode & { id: number } {
  const e: NewEpisode = {
    scopeKey: OWNER_DM, threadId: "", laneKey: OWNER_DM, callerId: OWNER_ID, authority: { owner: true },
    title: "Weekly release notes", request: "Write the weekly release notes from the merged pull requests",
    actions: "Searched the merged pull requests, grouped them by area and wrote the notes", result: "Release notes written", outcome: "done",
    tools: [{ name: "github_search", calls: 3, errors: 0 }, { name: "web_fetch", calls: 2, errors: 0 }, { name: "kb_write", calls: 1, errors: 0 }],
    turnCount: 1, firstEventId: 1, lastEventId: 4, startedAt: T0, endedAt: T0 + 60_000, createdAt: T0,
    ...over,
  };
  return { ...e, id: repos.episodes.insert(e) };
}
