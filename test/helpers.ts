import { reachableTools } from "./e2e-tool-load";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { ActionPort } from "../src/channels/action-port";
import { ChannelRegistry } from "../src/channels/registry";
import type {
  ButtonRows, ChannelAdapter, ChannelCapabilities, ChannelChatInfo, ChannelDirectory, ChannelIdentity, ChannelMember,
  ChannelModeration, ChannelPort, ChannelUserProfile, InboundEvent, InboundMessage, InboundSender, InboundSink, OutboundMessage, OutboundOptions,
} from "../src/channels/types";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import type { JobPatch, NewJob } from "../src/db/repo/jobs";
import type { LlmRegistry } from "../src/llm/registry";
import type { LlmClient, LlmGenerateParams, LlmGenerateResult } from "../src/llm/types";
import { Logger, setLogSink } from "../src/logger";
import { PrivacyGuard } from "../src/privacy";
import type { JobControl } from "../src/scheduler/jobs";
import { deriveMasterKeys, type MasterKeys } from "../src/secrets/keyfile";
import { CAPABILITIES, scopeFromKey, scopeKeyOf, type Capability, type ChatType } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext, ToolServices } from "../src/tools/types";

export const logLines: string[] = [];
setLogSink((line) => logLines.push(line));

export const silentLog = new Logger({ test: true });

/** The one channel instance most tests talk to; its platform name is arbitrary to the core. */
export const INSTANCE = "main";
export const PLATFORM = "fake";
export const BOT: ChannelIdentity = { platform: PLATFORM, id: "999", name: "tgseek", username: "tgseek_bot" };
export const OWNER_ID = "1000";
export const GROUP_ID = "-100123";
export const GROUP_SCOPE = scopeKeyOf(INSTANCE, "chat", GROUP_ID);
export const OWNER_DM = scopeKeyOf(INSTANCE, "dm", OWNER_ID);
export const dmScope = (userId: string, instanceId = INSTANCE): string => scopeKeyOf(instanceId, "dm", userId);
export const groupScope = (chatId: string, instanceId = INSTANCE): string => scopeKeyOf(instanceId, "chat", chatId);

/** Subkeys of a fixed master key (the bytes 0..31), as `loadOrCreateMasterKey` would derive them. */
export const TEST_MASTER_HEX = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join("");
export const TEST_KEYS: MasterKeys = deriveMasterKeys(TEST_MASTER_HEX);
/** The `vault` subkey: what `SecretsVault` takes as `key`. */
export const TEST_KEY = TEST_KEYS.vault;

/** An in-memory database at the latest schema. With `owner`, `OWNER_ID` owns the `INSTANCE` channel. */
export function freshRepos(opts: { owner?: boolean } = {}): Repos {
  const db = openDatabase(":memory:");
  migrate(db);
  const repos = createRepos(db);
  if (opts.owner !== false) addOwner(repos);
  return repos;
}

export function addOwner(repos: Repos, userId = OWNER_ID, instanceId = INSTANCE): void {
  repos.owners.add({ channelInstanceId: instanceId, platform: PLATFORM, platformUserId: userId, displayName: "owner", verifiedVia: "test" });
}

export interface ApiCall {
  method: string;
  args: unknown[];
}

export const FAKE_CAPABILITIES: ChannelCapabilities = {
  richFormat: "html",
  maxMessageLength: 4096,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: true,
  supportsButtons: true,
  supportsModeration: true,
};

/**
 * A channel plugin for tests: records every outbound call and lets a test push
 * inbound events. Behaviour per method can be overridden through `handlers`;
 * by default calls succeed with plausible results.
 */
export class FakeChannel implements ChannelAdapter {
  calls: ApiCall[] = [];
  nextMessageId = 500;
  /** Administrators of every chat (the fake has one list for all chats). */
  admins: Array<{ id: string; status: "owner" | "admin" }> = [];
  memberStatus = new Map<string, ChannelMember["status"]>();
  /** Chats `lookupChat` knows, by lower-cased handle or chat id. */
  publicChats = new Map<string, ChannelChatInfo>();
  /** Profiles `getUserProfile` returns, by user id (unknown users resolve to null). */
  profiles = new Map<string, ChannelUserProfile>();
  /** Documents sent with sendDocument: file name and decoded UTF-8 content. */
  documents: Array<{ chatId: string; filename: string; content: string; caption?: string }> = [];
  handlers: Partial<Record<string, (...args: any[]) => unknown>> = {};
  capabilities: ChannelCapabilities = { ...FAKE_CAPABILITIES };
  running = false;
  private sink: InboundSink | undefined;

  readonly port: ChannelPort;

  constructor(
    readonly instanceId: string = INSTANCE,
    readonly platform: string = PLATFORM,
    readonly identity: ChannelIdentity = { ...BOT, platform },
  ) {
    const self = this;
    const call = async <T>(method: string, args: unknown[], fallback: () => T | Promise<T>): Promise<T> => {
      self.calls.push({ method, args });
      const h = self.handlers[method];
      return (h ? await h(...args) : await fallback()) as T;
    };
    const moderation: ChannelModeration = {
      mute: (chatId, userId, untilMs) => call("mute", [chatId, userId, untilMs], () => undefined),
      unmute: (chatId, userId) => call("unmute", [chatId, userId], () => undefined),
      ban: (chatId, userId, opts) => call("ban", [chatId, userId, opts], () => undefined),
      unban: (chatId, userId) => call("unban", [chatId, userId], () => undefined),
      kick: (chatId, userId) => call("kick", [chatId, userId], () => undefined),
      lockChat: (chatId, mode) => call("lockChat", [chatId, mode], () => ({ previous: "open" }) as unknown),
      unlockChat: (chatId, snapshot) => call("unlockChat", [chatId, snapshot], () => undefined),
      approveJoinRequest: (chatId, userId) => call("approveJoinRequest", [chatId, userId], () => undefined),
      declineJoinRequest: (chatId, userId) => call("declineJoinRequest", [chatId, userId], () => undefined),
    };
    const directory: ChannelDirectory = {
      lookupChat: (query) => call("lookupChat", [query], () => self.publicChats.get(query.replace(/^@/, "").toLowerCase()) ?? null),
      getMember: (chatId, userId) =>
        call("getMember", [chatId, userId], (): ChannelMember | null => {
          const admin = self.admins.find((a) => a.id === userId);
          return { id: userId, name: `user${userId}`, isBot: false, status: admin?.status ?? self.memberStatus.get(userId) ?? "member" };
        }),
      listAdministrators: (chatId) =>
        call("listAdministrators", [chatId], (): ChannelMember[] =>
          self.admins.map((a) => ({ id: a.id, name: `admin${a.id}`, isBot: false, status: a.status })),
        ),
      getUserProfile: (userId) => call("getUserProfile", [userId], () => self.profiles.get(userId) ?? null),
    };
    this.port = {
      instanceId,
      platform,
      get capabilities() { return self.capabilities; },
      identity,
      send: (chatId: string, message: OutboundMessage, opts?: OutboundOptions) =>
        call("send", [chatId, message, opts], () => String(self.nextMessageId++)),
      edit: (chatId: string, messageId: string, message: OutboundMessage, opts?: { buttons?: ButtonRows }) =>
        call("edit", [chatId, messageId, message, opts], () => undefined),
      deleteMessage: (chatId: string, messageId: string) => call("deleteMessage", [chatId, messageId], () => true),
      sendDocument: (chatId: string, file: { name: string; bytes: Uint8Array }, caption?: string, opts?: OutboundOptions) =>
        call("sendDocument", [chatId, file, caption, opts], () => {
          self.documents.push({ chatId, filename: file.name, content: new TextDecoder().decode(file.bytes), caption });
          return String(self.nextMessageId++);
        }),
      sendTyping: (chatId: string, threadId?: string) => call("sendTyping", [chatId, threadId], () => undefined),
      sendDraft: (chatId: string, draftId: number, message: OutboundMessage) =>
        call("sendDraft", [chatId, draftId, message], () => false),
      answerAction: (actionId: string, text?: string, alert?: boolean) => call("answerAction", [actionId, text, alert], () => undefined),
      messageLink: (chat: ChannelChatInfo, messageId: string) => (chat.username ? `https://chat.example/${chat.username}/${messageId}` : null),
      moderation,
      directory,
    };
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(sink: InboundSink): Promise<void> {
    this.sink = sink;
    this.running = true;
  }

  async stop(): Promise<void> {
    this.running = false;
  }

  /** Delivers an event the way the platform would. */
  async emit(event: InboundEvent): Promise<void> {
    if (!this.sink) throw new Error("FakeChannel is not started");
    await this.sink(event);
  }

  callsOf(method: string): ApiCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** Every message sent so far: chat id, text (rich or plain) and options. */
  get sent(): Array<{ chatId: string; text: string; format: string; opts: OutboundOptions | undefined }> {
    return this.callsOf("send").map((c) => {
      const message = c.args[1] as OutboundMessage;
      return { chatId: c.args[0] as string, text: message.text, format: message.format, opts: c.args[2] as OutboundOptions | undefined };
    });
  }

  /** Text of every sent message, with `<br>` turned back into newlines. */
  get sentTexts(): string[] {
    return this.sent.map((m) => m.text.replace(/<br\s*\/?>/g, "\n"));
  }
}

/** A registry holding one started `FakeChannel`, and the core `ActionPort` over it. */
export function makePort(
  repos: Repos,
  fake = new FakeChannel(),
  privacy?: Pick<PrivacyGuard, "forChat">,
): { port: ActionPort; fake: FakeChannel; channels: ChannelRegistry } {
  const channels = new ChannelRegistry();
  channels.register(fake);
  fake.running = true;
  return { port: new ActionPort(channels, repos, silentLog, privacy), fake, channels };
}

let messageSeq = 1;

export function sender(id: string, over: Partial<InboundSender> = {}): InboundSender {
  return { id, name: `user${id}`, isBot: false, ...over };
}

/** An incoming message of the fake channel; a private chat's id is the sender's id. */
export function inbound(over: Partial<InboundMessage> & { text: string; from?: string }): InboundMessage {
  const { from, ...rest } = over;
  const who = rest.sender ?? sender(from ?? OWNER_ID);
  const chatType: ChatType = rest.chatType ?? (rest.chatId === undefined ? "private" : "group");
  return {
    instanceId: INSTANCE,
    platform: PLATFORM,
    chatId: chatType === "private" ? who.id : GROUP_ID,
    chatType,
    chatTitle: chatType === "private" ? who.name : "Test Group",
    messageId: String(messageSeq++),
    sender: who,
    kind: "text",
    timestampMs: Date.now(),
    ...rest,
  };
}

/**
 * Every tool a request lets its caller use: those attached to it and those of
 * the groups its `tool_load` lists (MG-5), without `tool_load` itself.
 */
export function reachableToolNames(tools: ReadonlyArray<{ name: string; description?: string }> | undefined): string[] {
  return reachableTools(tools?.map((tool) => ({ function: tool })));
}

/** A scripted answer; with `chunks` it is streamed piece by piece to a caller that asked for deltas. */
export type FakeLlmAnswer = Partial<LlmGenerateResult> & { chunks?: string[] };
type Responder = (params: LlmGenerateParams, call: number) => FakeLlmAnswer | Promise<FakeLlmAnswer>;

/** Scripted LLM: each `generate` call is answered by `responder` and recorded. */
export class FakeLlm implements LlmClient {
  calls: LlmGenerateParams[] = [];
  /** Pause after each streamed chunk, so that a throttled preview has time to show it. */
  chunkDelayMs = 0;
  constructor(private readonly responder: Responder) {}

  async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    this.calls.push({ ...params, messages: [...params.messages] });
    const { chunks, ...r } = await this.responder(params, this.calls.length - 1);
    if (!chunks) return { text: "", toolCalls: [], latencyMs: 1, ...r };
    for (const chunk of chunks) {
      // A cancelled request ends the way a real stream does: with the caller's abort.
      params.abortSignal?.throwIfAborted();
      params.onDelta?.({ type: "text", text: chunk });
      if (this.chunkDelayMs) await Bun.sleep(this.chunkDelayMs);
    }
    params.abortSignal?.throwIfAborted();
    return { text: chunks.join(""), toolCalls: [], latencyMs: 1, ...r };
  }
}

/** Job control backed by the repository only (no timers); records runNow calls. */
export class RepoJobs implements JobControl {
  ran: string[] = [];
  constructor(private readonly repos: Repos) {}
  create(job: NewJob) {
    return this.repos.jobs.create(job);
  }
  async update(id: string, patch: JobPatch) {
    return this.repos.jobs.update(id, patch);
  }
  async setEnabled(id: string, enabled: boolean) {
    this.repos.jobs.setEnabled(id, enabled);
    return this.repos.jobs.get(id);
  }
  async remove(id: string) {
    return this.repos.jobs.delete(id);
  }
  runNow(id: string) {
    this.ran.push(id);
    return true;
  }
  nextRun() {
    return null;
  }
}

/** A complete ToolServices with inert defaults; override what a test exercises. */
export function makeServices(repos: Repos, port: ActionPort, over: Partial<ToolServices> & { channels?: ChannelRegistry } = {}): ToolServices {
  const { channels, ...rest } = over;
  const owners = new OwnerDirectory(repos.owners);
  const admins = rest.admins ?? new AdminCache(channels ?? { findPort: () => undefined }, silentLog);
  return {
    repos,
    port,
    llm: {} as LlmRegistry,
    fallback: {
      status: () => ({ mode: "auto", allowTraining: true, providerId: null, modelId: null, training: null, selectedAt: null, checkedAt: null, note: "", candidates: [], backups: [] }),
      refresh: async function () {
        return this.status();
      },
      pin: async function () {
        return { state: this.status() };
      },
      setChain: async function () {
        return { state: this.status(), probes: [] };
      },
      disable: function () {
        return { ...this.status(), mode: "off" as const };
      },
    },
    admins,
    owners,
    verification: { passManually: async () => true },
    auth: new AuthService(repos.acl, admins, owners),
    jobs: new RepoJobs(repos),
    digest: { generate: async () => ({ html: null, messageCount: 0, participants: 0, reason: "stub" }) },
    web: {
      fetchImage: async () => { throw new Error("network disabled in tests"); },
      fetchClean: async () => {
        throw new Error("network disabled in tests");
      },
    },
    tools: createToolExecutor(silentLog),
    privacy: new PrivacyGuard({ isOwnerDm: (scopeKey) => owners.isOwnerDm(scopeKey), log: silentLog, detectPublicIp: false }),
    timeZone: "Asia/Shanghai",
    ...rest,
  };
}

/**
 * A trusted tool context. Defaults to the owner in their own direct chat with
 * every capability; pass `callerId` / `scopeKey` / `caps` for anyone else.
 */
export function toolCtx(
  services: ToolServices,
  opts: { callerId?: string | null; scopeKey?: string; caps?: readonly Capability[]; isOwner?: boolean; chatTitle?: string } = {},
): ToolContext {
  const callerId = opts.callerId === undefined ? OWNER_ID : opts.callerId;
  const scope = scopeFromKey(opts.scopeKey ?? dmScope(callerId ?? OWNER_ID));
  const isOwner = opts.isOwner ?? services.owners.isOwner(scope.instanceId, callerId);
  return {
    caller: { id: callerId, displayName: callerId === null ? "anonymous admin" : `u${callerId}`, caps: new Set(opts.caps ?? (isOwner ? CAPABILITIES : ["chat"])), isOwner },
    scope,
    chatTitle: opts.chatTitle ?? "",
    isOwnerDm: isOwner && scope.type === "dm" && scope.chatId === callerId,
    services,
    log: silentLog,
  };
}
