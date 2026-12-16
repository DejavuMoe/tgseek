/**
 * Guidance instead of silence.
 *
 * A member who mentions the assistant in a group that is not open to members
 * gets one short notice per group every six hours, and the owners get a
 * private message with three buttons: open the group to everyone, to its
 * admins, or keep it closed. The same buttons come with the "added to a group"
 * notice. A button is an action token bound to that owner's direct chat; the
 * pipeline re-checks ownership before the handler here runs.
 *
 * Nothing a member wrote is passed on to the owner, and a private message from
 * a stranger never reaches this code (it is dropped at the inbound gate).
 */
import { z } from "zod";
import { closedChats, setChatAccess } from "../auth/chat-access";
import type { ActionPort } from "../channels/action-port";
import type { ButtonRows } from "../channels/types";
import type { Repos } from "../db/repo";
import type { ActionTokenStore } from "../format/action-tokens";
import { escapeHtml } from "../format/html";
import { chatLocale, t, type Key, type Locale } from "../i18n";
import type { Logger } from "../logger";
import { parseScopeKey, type Scope } from "../scope";

export const ACCESS_ACTION = "access_grant";
/** One notice per group in this time, however many members mention the assistant. */
export const ACCESS_NOTICE_INTERVAL_MS = 6 * 3_600_000;
const MAX_TRACKED = 2_000;
/** A button stays usable this long. */
const BUTTON_TTL_MS = 7 * 86_400_000;

const GRANTS = ["everyone", "chat_admin", "ignore"] as const;
type Grant = (typeof GRANTS)[number];
const payloadSchema = z.object({ chat: z.string().min(1).max(300), grant: z.enum(GRANTS) });

export interface AccessGuideDeps {
  repos: Pick<Repos, "acl" | "settings">;
  /** Without a token store the notices are sent without buttons. */
  actions?: Pick<ActionTokenStore, "issue" | "registerKind">;
  port: Pick<ActionPort, "sendHtml">;
  /** The owners' direct chats on one channel instance. */
  ownerDms: (instanceId: string) => Scope[];
  log?: Pick<Logger, "warn" | "info">;
  now?: () => number;
  /** Removes the member notice later when the group's rules say so (DU-92). */
  removeNoticeLater?: (scopeKey: string, messageIds: readonly string[]) => void;
}

export class AccessGuide {
  private readonly lastNotice = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: AccessGuideDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The three buttons for one owner and one group; undefined when buttons cannot be issued. */
  buttons(ownerDm: Scope, chatScopeKey: string, locale: Locale): ButtonRows | undefined {
    const { actions } = this.deps;
    if (!actions) return undefined;
    const issue = (grant: Grant) =>
      actions.issue({
        kind: ACCESS_ACTION,
        scopeKey: ownerDm.key,
        requiredCaps: "owner",
        allowedUserId: ownerDm.chatId,
        payload: { chat: chatScopeKey, grant },
        ttlMs: BUTTON_TTL_MS,
      });
    return [
      [
        { text: t(locale, "access.button.everyone"), data: issue("everyone") },
        { text: t(locale, "access.button.admins"), data: issue("chat_admin") },
      ],
      [{ text: t(locale, "access.button.ignore"), data: issue("ignore") }],
    ];
  }

  /**
   * A member without the `chat` capability addressed the assistant in a group.
   * Resolves once the notices are sent; never throws.
   */
  async refused(input: { scope: Scope; chatTitle: string; messageId: string; threadId?: string }): Promise<void> {
    const { scope } = input;
    if (scope.type !== "chat") return;
    const now = this.now();
    if (now - (this.lastNotice.get(scope.key) ?? -Infinity) < ACCESS_NOTICE_INTERVAL_MS) return;
    this.lastNotice.delete(scope.key);
    this.lastNotice.set(scope.key, now);
    while (this.lastNotice.size > MAX_TRACKED) this.lastNotice.delete(this.lastNotice.keys().next().value!);
    const { port, repos, log } = this.deps;
    const sends: Array<Promise<unknown>> = [
      port.sendHtml(scope.key, t(chatLocale(repos.settings, scope.key), "access.member.notEnabled"), {
        replyTo: input.messageId, threadId: input.threadId, record: false, markdown: false,
      }).then((ids) => this.deps.removeNoticeLater?.(scope.key, ids)),
    ];
    if (!(scope.key in closedChats(repos.settings))) {
      for (const owner of this.deps.ownerDms(scope.instanceId)) {
        const locale = chatLocale(repos.settings, owner.key);
        sends.push(port.sendHtml(owner.key, t(locale, "access.owner.prompt", { title: escapeHtml(input.chatTitle) }), {
          buttons: this.buttons(owner, scope.key, locale), record: false, markdown: false,
        }));
      }
    }
    for (const result of await Promise.allSettled(sends)) {
      if (result.status === "rejected") log?.warn("access notice could not be sent", { scopeKey: scope.key, err: result.reason });
    }
  }

  /** Registers the handler of the buttons; the returned function removes it. */
  register(): () => void {
    const { actions, repos, port, log } = this.deps;
    if (!actions) return () => {};
    return actions.registerKind(ACCESS_ACTION, async ({ scope, fromId, payload }) => {
      const reply = (key: Key, params?: Record<string, string>) =>
        port
          .sendHtml(scope.key, t(chatLocale(repos.settings, scope.key), key, params), { record: false, markdown: false })
          .then(() => undefined, (err: unknown) => log?.warn("access reply failed", { err }));
      const { chat: chatScopeKey, grant } = payloadSchema.parse(payload);
      const chatScope = parseScopeKey(chatScopeKey);
      const chat = chatScope ? repos.settings.getChat(chatScopeKey) : null;
      // An owner of one channel instance decides nothing on another, and nothing about a chat the bot has left.
      if (!chatScope || chatScope.type !== "chat" || chatScope.instanceId !== scope.instanceId || !chat || chat.isMember === false) {
        return reply("access.gone");
      }
      const title = escapeHtml(chat.title || chatScope.chatId);
      // The same change the console makes: "group admins only" takes the group away from everyone else, "keep it closed" from both.
      setChatAccess(repos, chatScopeKey, grant === "ignore" ? "owner" : grant, fromId, this.now());
      if (grant === "ignore") return reply("access.ignored", { title });
      log?.info("group opened from an owner's button", { scopeKey: chatScopeKey, role: grant, by: fromId });
      return reply(grant === "everyone" ? "access.granted.everyone" : "access.granted.admins", { title });
    });
  }
}
