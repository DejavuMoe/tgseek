import { randomInt } from "node:crypto";
import type { SendOptions, TelegramActionPort } from "../bot/action-port";

export interface DraftOptions extends SendOptions {
  intervalMs?: number;
  canStop?: boolean;
  keepOnStop?: boolean;
}

/** Owns the ephemeral preview and cancellation signal for one generation turn. */
export class DraftStreamer {
  readonly draftId = randomInt(1, 2 ** 31);
  private readonly controller = new AbortController();
  private inFlight?: Promise<void>;
  private final?: Promise<number[]>;
  private typing?: ReturnType<typeof setInterval>;
  private lastText?: string;
  private lastSentAt = -Infinity;

  constructor(
    private readonly port: Pick<TelegramActionPort, "sendDraft" | "sendTyping" | "sendHtml">,
    private readonly chatId: number,
    private readonly options: DraftOptions = {},
  ) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  abort(): void {
    this.controller.abort();
    clearInterval(this.typing);
  }

  /** Receives the cumulative HTML preview, with intermediate frames dropped while busy. */
  async update(html: string): Promise<void> {
    if (this.signal.aborted || this.final || this.inFlight || this.typing) return;
    const now = performance.now();
    if (now - this.lastSentAt < (this.options.intervalMs ?? 250) || html === this.lastText) return;
    this.lastSentAt = now;
    this.inFlight = this.send(html);
    try {
      await this.inFlight;
      this.lastText = html;
    } finally {
      this.inFlight = undefined;
    }
  }

  private async send(html: string): Promise<void> {
    const { threadId, canStop, keepOnStop } = this.options;
    try {
      if (await this.port.sendDraft(this.chatId, this.draftId, html, {
        threadId, canStop, keepOnStop, signal: this.signal,
      })) return;
    } catch (err) {
      if (this.signal.aborted) return;
      throw err;
    }
    if (this.signal.aborted || this.final) return;
    this.typing = setInterval(() => void this.port.sendTyping(this.chatId, threadId), 4_500);
    this.typing.unref();
    await this.port.sendTyping(this.chatId, threadId);
  }

  finish(finalHtml: string): Promise<number[]> {
    clearInterval(this.typing);
    this.final ??= (async () => {
      // A preview completing after the final send would briefly restore the draft.
      await this.inFlight?.catch(() => {});
      if (this.signal.aborted) return [];
      return this.port.sendHtml(this.chatId, finalHtml, this.options);
    })();
    return this.final;
  }
}
