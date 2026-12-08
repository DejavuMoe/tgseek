import { TelegramActionPort, type BotIdentity, type TelegramApi } from "../src/bot/action-port";
import { AdminCache, AuthService } from "../src/bot/middlewares/auth";
import { StickerService } from "../src/bot/stickers";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import type { JobPatch, NewJob } from "../src/db/repo/jobs";
import type { LlmRegistry } from "../src/llm/registry";
import type { LlmClient, LlmGenerateParams, LlmGenerateResult } from "../src/llm/types";
import { Logger, setLogSink } from "../src/logger";
import { PrivacyGuard } from "../src/privacy";
import type { JobControl } from "../src/scheduler/jobs";
import { createToolExecutor } from "../src/tools";
import type { ToolServices } from "../src/tools/types";

export const logLines: string[] = [];
setLogSink((line) => logLines.push(line));

export const silentLog = new Logger({ test: true });

export const BOT: BotIdentity = { id: 999, name: "tgseek", username: "tgseek_bot" };
export const OWNER_ID = 1000;
export const GROUP_ID = -100123;

/**
 * Readable text of a `rich_message` sent through the fake API: rich HTML with
 * the `<br>` line breaks turned back into newlines, or the paragraph blocks of
 * the plain-text path joined by blank lines.
 */
export function richText(rich: unknown): string {
  const r = rich as { html?: string; blocks?: Array<{ text?: unknown }> } | undefined;
  if (typeof r?.html === "string") return r.html.replace(/<br>/g, "\n");
  if (Array.isArray(r?.blocks)) return r.blocks.map((b) => String(b.text ?? "")).join("\n\n");
  return String(rich);
}

export function freshRepos(): Repos {
  const db = openDatabase(":memory:");
  migrate(db);
  return createRepos(db);
}

export interface ApiCall {
  method: string;
  args: unknown[];
}

/**
 * Records every Bot API call. Behaviour per method can be overridden through
 * `handlers`; by default calls succeed with plausible results.
 */
export class FakeApi {
  calls: ApiCall[] = [];
  nextMessageId = 500;
  admins: Array<{ id: number; status: "creator" | "administrator" }> = [];
  memberStatus = new Map<number, string>();
  defaultPermissions = { can_send_messages: true, can_send_photos: true };
  stickerSet = {
    name: "deepseek_whale_girl",
    title: "Whale Girl",
    sticker_type: "regular",
    stickers: [
      { file_id: "F1", file_unique_id: "U1", emoji: "🍚", type: "regular", width: 512, height: 512, is_animated: false, is_video: false },
      { file_id: "F2", file_unique_id: "U2", emoji: "💢", type: "regular", width: 512, height: 512, is_animated: false, is_video: false },
      { file_id: "F3", file_unique_id: "U3", emoji: "😴", type: "regular", width: 512, height: 512, is_animated: false, is_video: false },
    ],
  };
  /** getChat answers for "@username" lookups (public chats the bot may not be in). */
  publicChats = new Map<string, { id: number; type: string; title: string; username: string }>();
  /** Documents sent with sendDocument: file name and decoded UTF-8 content. */
  documents: Array<{ chatId: number; filename: string; content: string; caption?: string }> = [];
  handlers: Partial<Record<string, (...args: unknown[]) => unknown>> = {};

  readonly api: TelegramApi;

  constructor() {
    const self = this;
    const record =
      (method: string, fallback: (...args: unknown[]) => unknown) =>
      async (...args: unknown[]) => {
        self.calls.push({ method, args });
        const h = self.handlers[method];
        return h ? h(...args) : fallback(...args);
      };
    this.api = {
      sendRichMessage: record("sendRichMessage", (chatId, rich) => ({
        message_id: self.nextMessageId++,
        chat: { id: chatId },
        rich_message: rich,
        date: Math.floor(Date.now() / 1000),
      })),
      editMessageText: record("editMessageText", () => true),
      deleteMessage: record("deleteMessage", () => true),
      deleteMessages: record("deleteMessages", () => true),
      restrictChatMember: record("restrictChatMember", () => true),
      banChatMember: record("banChatMember", () => true),
      unbanChatMember: record("unbanChatMember", () => true),
      approveChatJoinRequest: record("approveChatJoinRequest", () => true),
      declineChatJoinRequest: record("declineChatJoinRequest", () => true),
      getChat: record("getChat", (chatId) => {
        if (typeof chatId === "string") {
          const hit = self.publicChats.get(chatId.replace(/^@/, "").toLowerCase());
          if (!hit) throw Object.assign(new Error("Bad Request: chat not found"), { error_code: 400, description: "Bad Request: chat not found" });
          return { ...hit };
        }
        return { id: chatId, type: "supergroup", permissions: self.defaultPermissions };
      }),
      getChatMember: record("getChatMember", (_chatId, userId) => {
        const admin = self.admins.find((a) => a.id === userId);
        return { status: admin?.status ?? self.memberStatus.get(userId as number) ?? "member", user: { id: userId } };
      }),
      getChatAdministrators: record("getChatAdministrators", () =>
        self.admins.map((a) => ({ status: a.status, user: { id: a.id, is_bot: false, first_name: `admin${a.id}` } })),
      ),
      answerCallbackQuery: record("answerCallbackQuery", () => true),
      sendChatAction: record("sendChatAction", () => true),
      getStickerSet: record("getStickerSet", () => structuredClone(self.stickerSet)),
      setChatPermissions: record("setChatPermissions", (_chatId, permissions) => {
        self.defaultPermissions = permissions as typeof self.defaultPermissions;
        return true;
      }),
      sendDocument: record("sendDocument", async (chatId, file, other) => {
        const f = file as { filename?: string; toRaw(): Promise<Uint8Array | AsyncIterable<Uint8Array>> };
        const raw = await f.toRaw();
        const chunks: Uint8Array[] = [];
        if (raw instanceof Uint8Array) chunks.push(raw);
        else for await (const c of raw) chunks.push(c);
        const content = new TextDecoder().decode(Buffer.concat(chunks));
        self.documents.push({ chatId: chatId as number, filename: f.filename ?? "", content, caption: (other as { caption?: string })?.caption });
        return { message_id: self.nextMessageId++, chat: { id: chatId }, date: Math.floor(Date.now() / 1000), document: { file_name: f.filename } };
      }),
      sendSticker: record("sendSticker", (chatId, sticker) => ({
        message_id: self.nextMessageId++,
        chat: { id: chatId },
        date: Math.floor(Date.now() / 1000),
        sticker: { file_id: sticker, file_unique_id: `u-${String(sticker)}`, emoji: "🐳" },
      })),
    } as unknown as TelegramApi;
  }

  callsOf(method: string): ApiCall[] {
    return this.calls.filter((c) => c.method === method);
  }
}

export function makePort(repos: Repos, fake = new FakeApi()): { port: TelegramActionPort; fake: FakeApi } {
  return { port: new TelegramActionPort(fake.api, repos, silentLog, () => BOT), fake };
}

type Responder = (params: LlmGenerateParams, call: number) => Partial<LlmGenerateResult> | Promise<Partial<LlmGenerateResult>>;

/** Scripted LLM: each `generate` call is answered by `responder` and recorded. */
export class FakeLlm implements LlmClient {
  calls: LlmGenerateParams[] = [];
  constructor(private readonly responder: Responder) {}

  async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    this.calls.push({ ...params, messages: [...params.messages] });
    const r = await this.responder(params, this.calls.length - 1);
    return { text: "", toolCalls: [], latencyMs: 1, ...r };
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
export function makeServices(repos: Repos, port: TelegramActionPort, over: Partial<ToolServices> = {}): ToolServices {
  const admins = over.admins ?? new AdminCache(port, silentLog);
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
      disable: function () {
        return { ...this.status(), mode: "off" as const };
      },
    },
    admins,
    verification: { passManually: async () => true },
    stickers: new StickerService(repos, port, silentLog),
    auth: new AuthService(repos, admins, OWNER_ID),
    jobs: new RepoJobs(repos),
    digest: { generate: async () => ({ html: null, messageCount: 0, participants: 0, reason: "stub" }) },
    web: {
      fetchImage: async () => { throw new Error("network disabled in tests"); },
      fetchClean: async () => {
        throw new Error("network disabled in tests");
      },
    },
    tools: createToolExecutor(silentLog),
    privacy: new PrivacyGuard({ ownerId: OWNER_ID, log: silentLog }),
    ownerId: OWNER_ID,
    timeZone: "Asia/Shanghai",
    ...over,
  };
}
