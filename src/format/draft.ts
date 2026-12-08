import { randomInt } from "node:crypto";
import type { ActionPort, SendOptions } from "../channels/action-port";

export interface DraftOptions extends SendOptions {
  intervalMs?: number;
}

/** Owns the ephemeral preview and cancellation signal for one generation turn. */
export class DraftStreamer {
  readonly draftId = randomInt(1, 2 ** 31);
  private readonly controller = new AbortController();
  private inFlight?: Promise<void>;
  private final?: Promise<string[]>;
  private typing?: ReturnType<typeof setInterval>;
  private lastText?: string;
  private lastSentAt = -Infinity;

  constructor(
    private readonly port: Pick<ActionPort, "sendDraft" | "sendTyping" | "sendHtml">,
    private readonly scopeKey: string,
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
    const { threadId } = this.options;
    try {
      if (await this.port.sendDraft(this.scopeKey, this.draftId, html, { threadId, signal: this.signal })) return;
    } catch (err) {
      if (this.signal.aborted) return;
      throw err;
    }
    if (this.signal.aborted || this.final) return;
    this.typing = setInterval(() => void this.port.sendTyping(this.scopeKey, threadId), 4_500);
    this.typing.unref();
    await this.port.sendTyping(this.scopeKey, threadId);
  }

  finish(finalHtml: string): Promise<string[]> {
    clearInterval(this.typing);
    this.final ??= (async () => {
      // A preview completing after the final send would briefly restore the draft.
      await this.inFlight?.catch(() => {});
      if (this.signal.aborted) return [];
      return this.port.sendHtml(this.scopeKey, finalHtml, this.options);
    })();
    return this.final;
  }
}
