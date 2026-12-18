import type { ActionPort } from "../channels/action-port";
import type { Repos } from "../db/repo";
import type { Reminder } from "../db/repo/reminders";
import { escapeHtml } from "../format/html";
import { chatLocale, t } from "../i18n";
import type { Logger } from "../logger";

/** A member's waiting reminders per conversation. */
export const MAX_PENDING_REMINDERS = 3;
/** The furthest a reminder may lie ahead: 30 days. */
export const REMINDER_MAX_DELAY_MIN = 43_200;
export const REMINDER_TEXT_MAX = 300;
export const REMINDER_POLL_INTERVAL_MS = 30_000;
/** A reminder that could not be posted within a day of its time (the service was down) is dropped, not posted late. */
const REMINDER_LATE_MS = 86_400_000;
const DUE_BATCH = 20;

export interface ReminderServiceDeps {
  repos: Pick<Repos, "reminders" | "settings">;
  port: Pick<ActionPort, "sendHtml"> & Partial<Pick<ActionPort, "isAvailable">>;
  log: Pick<Logger, "info" | "warn" | "error">;
  now?: () => number;
  pollIntervalMs?: number;
}

/**
 * Posts the reminders members set for themselves (`self_remind`). A
 * reminder is the member's own note, posted back as it was stored, in the
 * conversation it was set in and as a reply to the message that asked for it.
 * No model runs and nothing but that note is sent. A reminder is posted only
 * while the group still has the switch on (`selfRemind`).
 */
export class ReminderService {
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private nextPrune = 0;
  private running = false;
  private closed = false;

  constructor(private readonly deps: ReminderServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.tick(), this.deps.pollIntervalMs ?? REMINDER_POLL_INTERVAL_MS);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Posts every reminder whose time has come; returns how many were posted. Never throws. */
  async tick(): Promise<number> {
    if (this.running || this.closed) return 0;
    this.running = true;
    let sent = 0;
    try {
      const now = this.now();
      if (now >= this.nextPrune) {
        this.deps.repos.reminders.prune(now);
        this.nextPrune = now + 86_400_000;
      }
      // Read past the batch: notes that wait for a channel that is away must not keep the others from being posted.
      let tried = 0;
      let after: Reminder | undefined;
      const pageSize = DUE_BATCH * 25;
      while (!this.closed && tried < DUE_BATCH) {
        const page = this.deps.repos.reminders.due(now, pageSize, after);
        for (const reminder of page) {
          if (this.closed || tried >= DUE_BATCH) break;
          const result = await this.deliver(reminder, now);
          if (result === "waiting") continue;
          tried++;
          if (result === "sent") sent++;
        }
        if (page.length < pageSize) break;
        after = page.at(-1);
      }
    } catch (err) {
      this.deps.log.error("reminder delivery failed", { err });
    } finally {
      this.running = false;
    }
    return sent;
  }

  private async deliver(reminder: Reminder, now: number): Promise<"sent" | "waiting" | "closed"> {
    const { repos, port, log } = this.deps;
    const chat = repos.settings.getChat(reminder.scopeKey);
    if (!chat?.selfRemind || !chat.isMember || now - reminder.dueAt > REMINDER_LATE_MS) {
      repos.reminders.finish(reminder.id, chat?.selfRemind && chat.isMember ? "expired" : "cancelled", now);
      return "closed";
    }
    // The channel is restarting or switched off: nothing was sent, so the note waits for a later round (until it is too late).
    if (port.isAvailable && !port.isAvailable(reminder.scopeKey)) return "waiting";
    // Claim before posting. A crash leaves an uncertain delivery, never a second send.
    if (!repos.reminders.finish(reminder.id, "sending", now)) return "closed";
    const html = t(chatLocale(repos.settings, reminder.scopeKey), "chat.reminder.due", {
      name: escapeHtml(reminder.userName || reminder.userId),
      text: escapeHtml(reminder.text),
    });
    // The note is text, not markup: it is escaped above and never compiled as Markdown.
    const thread = reminder.threadId ? { threadId: reminder.threadId } : {};
    try {
      try {
        await port.sendHtml(reminder.scopeKey, html, { ...thread, ...(reminder.replyToId ? { replyTo: reminder.replyToId } : {}), markdown: false });
      } catch (err) {
        // The message that asked may be gone by now: the note is then posted on its own.
        if (!reminder.replyToId || !(err instanceof Error) || !/\b(?:reply target|message to (?:be )?repl(?:y|ied)(?: to)?) (?:was )?not found\b/i.test(err.message)) throw err;
        await port.sendHtml(reminder.scopeKey, html, { ...thread, markdown: false });
      }
      repos.reminders.delivered(reminder.id, "sent", now);
      log.info("reminder posted", { scopeKey: reminder.scopeKey, id: reminder.id });
      return "sent";
    } catch (err) {
      repos.reminders.delivered(reminder.id, "failed", now);
      log.warn("posting a reminder failed", { scopeKey: reminder.scopeKey, id: reminder.id, err });
      return "closed";
    }
  }
}
