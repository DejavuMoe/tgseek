import { randomInt } from "node:crypto";
import type { ActionPort, SendOptions } from "../channels/action-port";

export interface DraftOptions extends SendOptions {
  intervalMs?: number;
  /** The previews are an answer still being written (Markdown), not compiled HTML. */
  markdown?: boolean;
}

/** Owns the ephemeral preview and cancellation signal for one generation turn. */
export class DraftStreamer {
  readonly draftId = randomInt(1, 2 ** 31);
  private readonly controller = new AbortController();
  private inFlight?: Promise<void>;
  private final?: Promise<string[]>;
  private typing?: ReturnType<typeof setInterval>;
  private lastText?: string;
  private pending?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private lastSentAt = -Infinity;
  private stoppedByReader = false;

  constructor(
    private readonly port: Pick<ActionPort, "sendDraft" | "sendTyping" | "sendHtml">,
    private readonly scopeKey: string,
    private readonly options: DraftOptions = {},
  ) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** The reader stopped the draft on the platform: generation is cancelled, what was written is kept. */
  get stopped(): boolean {
    return this.stoppedByReader;
  }

  clearPending(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  abort(): void {
    this.clearPending();
    this.controller.abort();
    clearInterval(this.typing);
  }

  /** Coalesce cumulative previews while the channel is busy or throttled. */
  async update(html: string): Promise<void> {
    if (this.signal.aborted || this.final || this.typing) return;
    this.pending = html;
    if (this.inFlight || this.timer) return;
    const now = performance.now();
    const delay = this.lastSentAt + (this.options.intervalMs ?? 250) - now;
    if (delay > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, delay);
      this.timer.unref?.();
      return;
    }
    this.pending = undefined;
    if (html === this.lastText) return;
    this.lastSentAt = now;
    this.inFlight = this.send(html);
    try {
      await this.inFlight;
      this.lastText = html;
    } finally {
      this.inFlight = undefined;
      this.flush();
    }
  }

  private flush(): void {
    const html = this.pending;
    this.pending = undefined;
    if (html !== undefined) void this.update(html).catch(() => undefined);
  }

  private async send(html: string): Promise<void> {
    const { threadId, markdown } = this.options;
    try {
      const shown = await this.port.sendDraft(this.scopeKey, this.draftId, html, { threadId, signal: this.signal, ...(markdown ? { markdown } : {}) });
      if (shown === "stopped" && !this.final && !this.signal.aborted) {
        this.stoppedByReader = true;
        this.abort();
      }
      if (shown) return;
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
    this.clearPending();
    this.final ??= (async () => {
      // A preview completing after the final send would briefly restore the draft.
      await this.inFlight?.catch(() => {});
      // A draft the reader stopped still gets its final message: the part that was written.
      if (this.signal.aborted && !this.stoppedByReader) return [];
      const { intervalMs: _interval, markdown: _markdown, ...send } = this.options;
      // The final message names its draft, so a driver that edits the preview into it adopts exactly this one (OP-49).
      return this.port.sendHtml(this.scopeKey, finalHtml, { ...send, draftId: this.draftId });
    })();
    return this.final;
  }
}
