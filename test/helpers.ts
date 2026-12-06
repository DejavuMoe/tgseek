import { TelegramActionPort, type BotIdentity, type TelegramApi } from "../src/bot/action-port";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import type { LlmClient, LlmGenerateParams, LlmGenerateResult } from "../src/llm/types";
import { Logger, setLogSink } from "../src/logger";

export const logLines: string[] = [];
setLogSink((line) => logLines.push(line));

export const silentLog = new Logger({ test: true });

export const BOT: BotIdentity = { id: 999, name: "tgseek", username: "tgseek_bot" };
export const OWNER_ID = 1000;
export const GROUP_ID = -100123;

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
      sendMessage: record("sendMessage", (chatId, text) => ({
        message_id: self.nextMessageId++,
        chat: { id: chatId },
        text,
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
      getChat: record("getChat", (chatId) => ({ id: chatId, type: "supergroup", permissions: self.defaultPermissions })),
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
