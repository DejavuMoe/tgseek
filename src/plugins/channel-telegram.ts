import { TELEGRAM_PLUGIN_ID } from "./ids";
/**
 * `channel-telegram` (§12.2.1): the Telegram runtime as a Cordis plugin.
 *
 * The bot instance and its `TelegramActionPort` are created by the bootstrap
 * (`bot.init()` fails fast on a bad token, and core services such as owner
 * notifications and scheduled jobs deliver through the port), then provided as
 * the `telegram` service. This plugin owns everything update-facing: the
 * gate → record → handlers pipeline, the `ChannelRegistry` adapter, long
 * polling and the background runner (verification sweep, housekeeping,
 * heartbeat). Disposing its fiber stops polling, detaches the pipeline and
 * unregisters the adapter in LIFO order.
 */
import type { Context } from "cordis";
import { Composer, type Bot, type Context as GrammyContext } from "grammy";
import type { Message } from "grammy/types";
import { z } from "zod";
import type { PromptRuntime } from "../agent/conversation";
import type { BotIdentity, TelegramActionPort } from "../bot/action-port";
import { registerCallbackHandlers } from "../bot/handlers/callback";
import { createChatHandler } from "../bot/handlers/chat";
import { registerMemberHandlers } from "../bot/handlers/member";
import { ALLOWED_UPDATES } from "../bot/instance";
import { dmGate, type AdminCache, type AuthService } from "../bot/middlewares/auth";
import { describeMedia, displayNameOf, recorder } from "../bot/middlewares/recorder";
import type { StickerService } from "../bot/stickers";
import type { VerificationService } from "../bot/verification";
import type { VerifyPool } from "../bot/verify-pool";
import { TelegramChannelPort } from "../channels/telegram";
import type { ChannelAdapter, ChannelPort, InboundMessage } from "../channels/types";
import type { ActionTokenStore } from "../format/action-tokens";
import { definePlugin } from "../kernel/plugin-manager";
import { useChannel } from "../kernel/context";
import { Runner } from "../scheduler/runner";
import type { ToolServices } from "../tools/types";
import type { ChatRateLimiter } from "../util/ratelimit";

/** Telegram-specific objects the bootstrap builds around the bot; provided as the `telegram` service. */
export interface TelegramRuntime {
  bot: Bot;
  port: TelegramActionPort;
  identity: BotIdentity;
  auth: AuthService;
  admins: AdminCache;
  verification: VerificationService;
  pool: VerifyPool;
  stickers: StickerService;
  services: ToolServices;
  /** Aborted when in-flight work must stop (shutdown grace period exceeded). */
  shutdown: AbortSignal;
  /** Version and chat-slot model for the self-description line. */
  runtime?: () => PromptRuntime;
  rateLimiter?: Pick<ChatRateLimiter, "check">;
  /** Scoped inline-button action tokens (§12.2.2). */
  actions?: ActionTokenStore;
  consolidation?: import("../memory/consolidator").ConsolidationCoordinator;
  /** Long polling died after it had started (network, 409 conflict, …). */
  onPollingError?: (err: unknown) => void;
}

declare module "cordis" {
  interface Context {
    telegram: TelegramRuntime;
  }
}

export const TelegramChannelConfig = z.object({
  /** Start long polling (off in tests or when another process polls). */
  polling: z.boolean().default(true),
  /** Run the verification sweep / housekeeping / heartbeat runner once polling starts. */
  runner: z.boolean().default(true),
});
export type TelegramChannelConfig = z.infer<typeof TelegramChannelConfig>;

/** Normalizes a Telegram message for platform-agnostic channel listeners. */
export function toInboundMessage(msg: Message): InboundMessage {
  const chat = msg.chat;
  const from = msg.from;
  const text = msg.text ?? msg.caption ?? describeMedia(msg) ?? "";
  return {
    platform: "telegram",
    chatId: String(chat.id),
    chatType: chat.type === "private" ? "dm" : chat.type === "channel" ? "channel" : "chat",
    chatTitle: chat.type === "private" ? (from ? displayNameOf(from) : "") : (chat.title ?? ""),
    ...(msg.is_topic_message && msg.message_thread_id !== undefined ? { threadId: String(msg.message_thread_id) } : {}),
    messageId: String(msg.message_id),
    senderId: String(from?.id ?? msg.sender_chat?.id ?? chat.id),
    senderName: from ? displayNameOf(from) : (msg.sender_chat?.title ?? chat.title ?? ""),
    ...(from?.username ? { senderUsername: from.username } : {}),
    isBot: from?.is_bot ?? false,
    text,
    ...(msg.reply_to_message ? { replyToMessageId: String(msg.reply_to_message.message_id) } : {}),
    timestampMs: msg.date * 1000,
    raw: msg,
  };
}

/**
 * grammY cannot remove middleware, so each bot gets one permanent dispatcher
 * that forwards to whichever pipeline the plugin currently has mounted.
 */
interface PipelineSlot {
  current: Composer<GrammyContext> | null;
}
const slots = new WeakMap<Bot, PipelineSlot>();

export function pipelineSlot(bot: Bot): PipelineSlot {
  let slot = slots.get(bot);
  if (!slot) {
    const created: PipelineSlot = { current: null };
    slot = created;
    slots.set(bot, created);
    bot.use((ctx, next) => (created.current ? created.current.middleware()(ctx, next) : next()));
  }
  return slot;
}

const POLLING_STOP_GRACE_MS = 3_000;

/** Telegram long polling as a `ChannelAdapter`. */
export class TelegramChannelAdapter implements ChannelAdapter {
  readonly platform = "telegram" as const;
  readonly port: ChannelPort;
  private polling: Promise<void> | undefined;
  private listener: ((msg: InboundMessage) => void | Promise<void>) | undefined;

  constructor(
    private readonly bot: Bot,
    port: TelegramActionPort,
    private readonly hooks: { onStart?: (info: { id: number; username?: string }) => void; onError?: (err: unknown) => void } = {},
  ) {
    this.port = new TelegramChannelPort(port);
  }

  isRunning(): boolean {
    return this.bot.isRunning();
  }

  /** Forwards a normalized inbound message to the registry's handler (never throws). */
  deliver(msg: InboundMessage): void {
    const listener = this.listener;
    if (!listener) return;
    void Promise.resolve()
      .then(() => listener(msg))
      .catch(() => undefined);
  }

  /** Starts long polling; resolves once polling is running, rejects if it fails before that. */
  start(onMessage: (msg: InboundMessage) => void | Promise<void>): Promise<void> {
    this.listener = onMessage;
    if (this.polling) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let started = false;
      this.polling = this.bot
        .start({
          allowed_updates: ALLOWED_UPDATES,
          onStart: (info) => {
            started = true;
            this.hooks.onStart?.(info);
            resolve();
          },
        })
        .catch((err: unknown) => {
          if (started) this.hooks.onError?.(err);
          else reject(err);
        })
        .finally(() => {
          this.polling = undefined;
        });
    });
  }

  /** Stops polling; waits at most a few seconds for the pending getUpdates to return. */
  async stop(): Promise<void> {
    this.listener = undefined;
    const polling = this.polling;
    if (!polling) return;
    const stopping = this.bot.isRunning() ? this.bot.stop().catch(() => undefined) : Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, POLLING_STOP_GRACE_MS);
    });
    await Promise.race([Promise.all([stopping, polling]), grace]);
    clearTimeout(timer);
  }
}

export const channelTelegram = definePlugin<TelegramChannelConfig>({
  id: TELEGRAM_PLUGIN_ID,
  name: "Telegram",
  description: "Telegram Bot API channel: update pipeline, long polling and background runner.",
  defaultEnabled: true,
  configSchema: TelegramChannelConfig,
  inject: ["telegram", "channels", "repos", "appConfig", "llm", "tools", "tasks", "log"],
  async apply(ctx: Context, cfg) {
    const tg = ctx.telegram;
    const { repos, appConfig: config, tasks, log } = ctx;
    const { bot, port, auth, admins, verification, pool, services } = tg;

    // ---- pipeline: gate → record → handlers --------------------------------
    let adapter: TelegramChannelAdapter | undefined;
    const pipeline = new Composer<GrammyContext>();
    pipeline.use(dmGate(auth, log.child({ mod: "gate" })));
    pipeline.use(recorder(repos, log.child({ mod: "recorder" })));
    pipeline.on("message", (gctx, next) => {
      adapter?.deliver(toInboundMessage(gctx.message));
      return next();
    });
    // The handler modules take a `Bot` but only use the Composer API (`on`, `callbackQuery`).
    const target = pipeline as unknown as Bot;
    registerMemberHandlers(target, {
      repos,
      port,
      admins,
      verification,
      tasks,
      ownerId: config.ownerId,
      log: log.child({ mod: "member" }),
    });
    registerCallbackHandlers(target, {
      verification,
      port,
      actions: tg.actions,
      auth,
      log: log.child({ mod: "callback" }),
    });
    pipeline.on(
      "message",
      createChatHandler({
        config,
        repos,
        port,
        llm: ctx.llm,
        auth,
        executor: ctx.tools,
        services,
        tasks,
        shutdown: tg.shutdown,
        log: log.child({ mod: "chat" }),
        runtime: tg.runtime,
        rateLimiter: tg.rateLimiter,
      }),
    );

    const slot = pipelineSlot(bot);
    ctx.effect(() => {
      slot.current = pipeline;
      bot.catch((err) => log.error("unhandled update error", { updateId: err.ctx.update.update_id, err: err.error }));
      return () => {
        if (slot.current === pipeline) slot.current = null;
      };
    }, "telegram:pipeline");

    // ---- background runner (heartbeat etc.), started with polling ------------
    const runner = cfg.runner
      ? new Runner({
          repos,
          verification,
          pool,
          dataDir: config.dataDir,
          isHealthy: () => bot.isRunning(),
          timeZone: config.timeZone,
          memoryLlm: ctx.llm,
          consolidation: tg.consolidation,
          log: log.child({ mod: "runner" }),
        })
      : null;
    if (runner) ctx.effect(() => () => runner.stop(), "telegram:runner");

    // ---- channel registry + polling ---------------------------------------------
    adapter = new TelegramChannelAdapter(bot, port, {
      onStart: (info) => {
        runner?.start();
        log.info("polling started", { bot: `@${info.username ?? ""}`, botId: info.id, owner: config.ownerId });
      },
      onError: (err) => {
        log.error("polling stopped with an error", { err });
        tg.onPollingError?.(err);
      },
    });
    const channel = adapter;
    useChannel(ctx, channel);
    if (cfg.polling) {
      ctx.effect(() => () => channel.stop(), "telegram:polling");
      try {
        await channel.start(() => undefined);
      } catch (err) {
        log.error("polling stopped with an error", { err });
        throw err;
      }
    }
  },
});
