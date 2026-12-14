/**
 * The reply of one turn as the reader sees it arrive.
 *
 * A private chat gets a draft that follows the answer every quarter of a
 * second. A group gets a placeholder message that is edited as the answer
 * grows, seldom enough not to flood the chat. A platform with neither shows
 * nothing until the reply is sent. While tools run, the preview carries one
 * status line; it comes from the tool's fixed `activity` label and the chat's
 * locale, never from what the model passed to the tool.
 */
import type { ActionPort, SendOptions } from "../channels/action-port";
import { DraftStreamer } from "../format/draft";
import { completeMarkdown } from "../format/partial";
import { t, type Locale } from "../i18n";
import type { AgentLoopStream } from "../llm/agent-loop";
import type { Logger } from "../logger";
import type { ToolActivity } from "../tools/types";

/** `draft`: an ephemeral preview (direct chats); `edit`: a placeholder message that is edited (groups); `none`: no preview. */
export type ReplyStreamMode = "draft" | "edit" | "none";

export const DRAFT_INTERVAL_MS = 250;
/** A group placeholder is edited at most this often… */
export const EDIT_INTERVAL_MS = 1_500;
/** …and only once the answer grew by this much (a status line shows without it). */
export const EDIT_MIN_NEW_CHARS = 80;
/** A preview stays one message: text past this is shown when the reply is sent. */
export const PREVIEW_MAX_CHARS = 3_500;
/** Edits that failed in a row before the placeholder is left alone until the reply. */
const EDIT_MAX_FAILURES = 2;

export interface ReplyStreamOptions {
  port: Pick<ActionPort, "sendDraft" | "sendTyping" | "sendHtml" | "editHtml" | "replaceHtml" | "deleteMessage">;
  scopeKey: string;
  mode: ReplyStreamMode;
  /** Show the answer while it is written. Off keeps the "thinking" preview until the reply is sent. */
  streaming: boolean;
  /**
   * No "thinking" preview up front: a group placeholder appears with the first
   * text or status line (a turn that may well end without a reply, such as a
   * follow-up nobody addressed to the assistant).
   */
  lazy?: boolean;
  locale: Locale;
  /** How the final reply is sent (`replyTo`, `threadId`). */
  reply: SendOptions;
  /** The status label of a tool by its name (`ToolExecutor.activityOf`). */
  activityOf?: (toolName: string) => ToolActivity;
  maxPreviewChars?: number;
  /**
   * Leaves out an end that may be the beginning of a protected value
   * (`ActionPort.settle`); applied on top of `settledText`.
   */
  settle?: (text: string) => string;
  log?: Pick<Logger, "debug">;
  now?: () => number;
  draftIntervalMs?: number;
  editIntervalMs?: number;
  editMinNewChars?: number;
}

/**
 * The end of an unfinished answer may be the first half of something the
 * privacy scrub hides once it is complete (an address, a host name, a key): the
 * scrub cannot match half a value. A run of token characters at the very end is
 * therefore held back until something follows it. Text in scripts without
 * spaces ends in no such run and is shown as it comes.
 */
const UNFINISHED_TOKEN_RE = /[A-Za-z0-9._:/@+=%~#?&-]+$/;

/** The part of an unfinished answer that is safe to show: everything up to the last unfinished token. */
export function settledText(text: string): string {
  return text.replace(UNFINISHED_TOKEN_RE, "");
}

export class ReplyStream {
  /** Handed to the agent loop when the answer is shown while it is written; absent otherwise. */
  readonly sink?: AgentLoopStream;
  private readonly draft: DraftStreamer | null;
  private readonly never = new AbortController();
  private readonly draftIntervalMs: number;
  private readonly editIntervalMs: number;
  private readonly editMinNewChars: number;
  private readonly maxPreviewChars: number;
  private readonly now: () => number;

  /** The text of the response being written. */
  private buffer = "";
  private status: ToolActivity | null = null;
  /** Tools were announced: the next text starts a new response. */
  private betweenResponses = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;

  private placeholder: Promise<string | undefined> = Promise.resolve(undefined);
  private placeholderId?: string;
  private halted = false;
  private readonly halting: AbortSignal;
  private placeholderAsked = false;
  private editing?: Promise<void>;
  private lastEditAt = -Infinity;
  private shown = "";
  private shownChars = 0;
  private shownStatus: ToolActivity | null = null;
  private editFailures = 0;

  constructor(private readonly opts: ReplyStreamOptions) {
    this.draftIntervalMs = opts.draftIntervalMs ?? DRAFT_INTERVAL_MS;
    this.editIntervalMs = opts.editIntervalMs ?? EDIT_INTERVAL_MS;
    this.editMinNewChars = opts.editMinNewChars ?? EDIT_MIN_NEW_CHARS;
    this.maxPreviewChars = opts.maxPreviewChars ?? PREVIEW_MAX_CHARS;
    this.now = opts.now ?? (() => performance.now());
    this.draft = opts.mode === "draft"
      ? new DraftStreamer(opts.port, opts.scopeKey, { ...opts.reply, intervalMs: this.draftIntervalMs, markdown: true })
      : null;
    this.halting = this.draft ? AbortSignal.any([this.draft.signal, this.never.signal]) : this.never.signal;
    if (opts.streaming && opts.mode !== "none") {
      this.sink = {
        text: (delta) => this.onText(delta),
        activity: (toolNames) => this.onActivity(toolNames),
        reset: () => this.onReset(),
      };
    }
  }

  /** Aborted when the reader stops the draft or the turn (`stop()`), and by `abort()`. Generation should stop with it. */
  get signal(): AbortSignal {
    return this.halting;
  }

  /** The reader stopped the draft on the platform, or the turn with `/stop`. */
  get stopped(): boolean {
    return this.halted || (this.draft?.stopped ?? false);
  }

  /** The reader asked for the turn to end (`/stop`): what was written so far is kept as the reply, as with a stopped draft. */
  stop(): boolean {
    if (this.closed || this.stopped) return false;
    this.halted = true;
    this.never.abort();
    return true;
  }

  /** Shows the first sign of life: the "thinking" draft, or the placeholder message that later becomes the reply. */
  start(): void {
    if (this.opts.lazy) return;
    const thinking = t(this.opts.locale, "chat.turn.thinking");
    if (this.draft) void this.draft.update(thinking).catch(() => undefined);
    else if (this.opts.mode === "edit") this.openPlaceholder(thinking);
  }

  /** Sends the message that previews are edited into and that the reply replaces. */
  private openPlaceholder(html: string): void {
    this.placeholderAsked = true;
    this.shown = html;
    this.shownChars = this.buffer.length;
    this.shownStatus = this.status;
    this.placeholder = this.opts.port
      .sendHtml(this.opts.scopeKey, html, { ...this.opts.reply, record: false })
      .then((ids) => {
        this.placeholderId = ids[0];
        this.lastEditAt = this.now();
        if (this.placeholderId !== undefined) this.push();
        return this.placeholderId;
      })
      .catch(() => undefined);
  }

  /**
   * What was written of the answer so far, without an unfinished last word and
   * with open marks closed: the reply of a turn the reader stopped. Empty while tools are running or nothing
   * was written: a note before a tool call is not an answer.
   */
  partial(): string {
    return this.betweenResponses ? "" : completeMarkdown(this.settled(this.buffer)).trim();
  }

  /** The part of an unfinished text that may be shown: no unfinished last word, no beginning of a protected value. */
  private settled(text: string): string {
    const settle = this.opts.settle;
    return settle ? settledText(settle(settledText(text))) : settledText(text);
  }

  /** Sends the reply in place of the preview; returns the ids of the message(s) that carry it. */
  async finish(reply: string): Promise<string[]> {
    this.close();
    const { port, scopeKey } = this.opts;
    if (this.draft) return this.draft.finish(reply);
    await this.editing?.catch(() => undefined);
    const id = await this.placeholder;
    // From here on the placeholder is the reply: a notice after a failure must not overwrite what was delivered.
    this.placeholder = Promise.resolve(undefined);
    return id !== undefined ? port.replaceHtml(scopeKey, id, reply, this.opts.reply) : port.sendHtml(scopeKey, reply, this.opts.reply);
  }

  /**
   * The turn ends without a reply: the preview goes away. Where the platform cannot delete it, `instead` takes its
   * place, so a preview that was refused as a reply does not stay on screen.
   */
  async discard(instead?: string): Promise<void> {
    this.close();
    this.draft?.abort();
    await this.editing?.catch(() => undefined);
    const id = await this.placeholder;
    if (id === undefined) return;
    const { port, scopeKey } = this.opts;
    const gone = await port.deleteMessage(scopeKey, id).catch(() => false);
    if (!gone && instead) await port.replaceHtml(scopeKey, id, instead, { ...this.opts.reply, record: false }).catch(() => undefined);
  }

  /** The turn failed: the preview is replaced by a notice that is not kept in the history. */
  async notice(html: string): Promise<void> {
    this.close();
    this.draft?.abort();
    await this.editing?.catch(() => undefined);
    const id = await this.placeholder;
    const { port, scopeKey } = this.opts;
    if (id !== undefined) await port.replaceHtml(scopeKey, id, html, { ...this.opts.reply, record: false });
    else await port.sendHtml(scopeKey, html, { ...this.opts.reply, record: false });
  }

  /** Stops the previews without sending anything (the caller decides what follows). */
  abort(): void {
    this.close();
    this.draft?.abort();
  }

  private close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private onText(delta: string): void {
    if (this.closed || !delta) return;
    if (this.betweenResponses) {
      this.buffer = "";
      this.betweenResponses = false;
    }
    this.status = null;
    this.buffer += delta;
    this.push();
  }

  private onActivity(toolNames: string[]): void {
    if (this.closed) return;
    const labels = toolNames.map((name) => this.opts.activityOf?.(name) ?? "work");
    this.betweenResponses = true;
    // Several tools at once show the first one that says more than "working".
    this.status = labels.find((label) => label !== "work") ?? "work";
    this.push();
  }

  private onReset(): void {
    if (this.closed) return;
    this.buffer = "";
    this.status = null;
    this.betweenResponses = false;
    this.push();
  }

  /** The preview as Markdown: the answer so far, then the status line; "thinking" while there is neither. */
  private preview(): string {
    // A response that ended (its tools are running) is complete: nothing of it is unfinished.
    const settled = this.betweenResponses ? this.buffer : this.settled(this.buffer);
    // A long answer is cut at the end of a word, for the same reason: the scrub must never see half a value.
    const text = settled.length > this.maxPreviewChars ? `${this.settled(settled.slice(0, this.maxPreviewChars))}…` : settled;
    const body = completeMarkdown(text).trim();
    const status = this.status ? `<i>${t(this.opts.locale, `stream.activity.${this.status}`)}</i>` : "";
    // A turn nobody asked for shows no "thinking" line: it may end with nothing to say.
    if (!body && !status) return this.opts.lazy ? "" : t(this.opts.locale, "chat.turn.thinking");
    return body && status ? `${body}\n\n${status}` : body || status;
  }

  private push(): void {
    if (this.closed) return;
    if (this.draft) this.pushDraft();
    else if (this.opts.mode === "edit") this.pushEdit();
  }

  private pushDraft(): void {
    const draft = this.draft!;
    const preview = this.preview();
    if (!preview || preview === this.shown) return;
    this.shown = preview;
    void draft.update(preview).catch(() => undefined);
    // The streamer drops a frame that comes too soon or while one is on its way: the latest one is sent again later.
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.closed) return;
      void draft.update(this.shown).catch(() => undefined);
    }, this.draftIntervalMs + 20);
    this.timer.unref?.();
  }

  private pushEdit(): void {
    if (!this.placeholderAsked) {
      const first = this.preview();
      // Nothing to show yet (lazy): no placeholder before there are words or work to show.
      if (first) this.openPlaceholder(first);
      return;
    }
    const id = this.placeholderId;
    if (id === undefined || this.editing || this.editFailures >= EDIT_MAX_FAILURES) return;
    const preview = this.preview();
    // An answer that starts over keeps what is shown until there is something new.
    if (!preview || preview === this.shown) return;
    const grown = this.buffer.length - this.shownChars;
    // A new status line, or a response that starts over, shows at once; an answer that grows waits for enough new text.
    if (this.status === this.shownStatus && grown >= 0 && grown < this.editMinNewChars) return;
    const wait = this.lastEditAt + this.editIntervalMs - this.now();
    if (wait > 0) {
      if (this.timer) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.pushEdit();
      }, wait);
      this.timer.unref?.();
      return;
    }
    this.lastEditAt = this.now();
    this.shown = preview;
    this.shownChars = this.buffer.length;
    this.shownStatus = this.status;
    this.editing = this.opts.port
      .editHtml(this.opts.scopeKey, id, preview)
      .then(
        () => {
          this.editFailures = 0;
        },
        (err: unknown) => {
          this.editFailures++;
          this.opts.log?.debug("placeholder preview edit failed", { scopeKey: this.opts.scopeKey, err });
        },
      )
      .finally(() => {
        this.editing = undefined;
        if (!this.closed) this.pushEdit();
      });
  }
}
