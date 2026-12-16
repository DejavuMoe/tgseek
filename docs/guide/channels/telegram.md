# Telegram

English | [简体中文](../../zh-CN/guide/channels/telegram.md)

Plugin: `channel-telegram`. Install it from **Extensions → Marketplace** and switch it on first, as described in [Getting started](../getting-started.md).

## What you need on the platform side

1. In Telegram, open a chat with `@BotFather` and create a bot with `/newbot`. BotFather gives you the bot token. Treat it like a password.
2. Decide how tgseek will receive messages:
   - Long polling (default): tgseek asks Telegram for new messages. No public address is needed. Use this unless you have a reason not to.
   - Webhook: Telegram calls your server. You need a public HTTPS address that reaches the console port (see [Getting started](../getting-started.md)). Telegram only delivers webhooks to a few ports (443, 80, 88 and 8443); see the Bot API documentation.
3. Check the group privacy mode. It is on by default for every bot. With it on, in a group the bot only sees commands meant for it, replies to its own messages and messages that mention it. That is enough for "mention the bot and get an answer". To let the bot see every message (needed for keyword wake-ups, random remarks and digests of a whole group), either make the bot an administrator of the group, or send `/setprivacy` to `@BotFather` and turn privacy off. After changing the privacy setting, remove the bot from the group and add it again. Telegram only applies the change to groups the bot joins afterwards.
4. For moderation and join verification, make the bot an administrator with the rights it needs, such as restricting members and deleting messages.
5. For the stop button under a streamed answer and a hint on the **Dashboard** when group privacy hides messages from the bot, update `channel-telegram` to `2.2.0`: from that version the plugin reports when a reader stopped a draft, and reports `group_privacy` when `getMe` says the bot cannot read all group messages. Older versions keep working; the stop button then does not end generation.
6. For reactions as feedback (👍 or 👎 on an answer, see [Learning](../learning.md)), the bot must be an administrator of the group: Telegram sends reactions in groups only to administrators. Private chats need nothing.

## Fields and secrets

In **Channels → New instance**, choose the platform **Telegram**. The form labels each setting with its name.

| Field | What to enter |
| --- | --- |
| `tokenSecret` (credential) | The bot token from BotFather. Choose **Create a new secret…**; the kind `telegram_bot_token` is filled in for you. |
| `mode` | `polling` (default) or `webhook`. |
| `publicUrl` | Webhook mode only. The public HTTPS address of your console, for example `https://bot.example.com`. A path prefix is allowed. |
| `webhookSecret` (credential, optional) | Webhook mode only. A secret of kind `telegram_webhook_secret` that Telegram sends with every call. Leave it empty and tgseek derives one from the bot token. |
| `streaming` | On by default. Streams the answer as it is written, where Telegram allows it (private chats). |
| `draftStopButton` | Off by default. Shows a stop button under a streamed answer. Pressing it ends generation and keeps what was written as the reply from `channel-telegram` `2.2.0` on. |
| `draftKeepOnStop` | On by default. Keeps the partial answer visible for a moment after the stop button is pressed. |
| `unpinChannelPosts` | Off by default. From `channel-telegram` `2.6.0`: when a linked channel's post is forwarded into its discussion group, Telegram pins it there; with this on the bot unpins it at once. It uses no model and no scheduled job, and applies to every discussion group this bot is in. The bot must be an administrator there with the right to pin messages. |
| `dropPendingUpdates` | Off by default. When on, messages that arrived while the bot was offline are skipped at start. |
| `pollTimeoutSec` | 1 to 50, default 30. How long one polling request waits. |

Leave the **Outbound network** setting on its default unless you route Telegram traffic through a proxy on purpose.

## Addresses to register

Long polling needs nothing. In webhook mode you do not register the address yourself: when the instance starts, tgseek tells Telegram to call `publicUrl` followed by `/webhooks/channel/<instanceId>`, with the secret token attached. The address is also shown under **Inbound addresses** in the instance form. Your reverse proxy must pass that path through to the console port. In long polling mode the address answers with an error on purpose.

## Check that it works

1. The instance shows **Running** on **Channels** and on the **Dashboard**.
2. Open a private chat with the bot and send `/pair XXXX-XXXX` with a code from **Channels → Owner identities → Generate pairing code**. The bot confirms.
3. Add the bot to a group, grant **Chat** as described in [Getting started](../getting-started.md), and mention it by its `@username`.

If the bot is silent, see [Troubleshooting](../troubleshooting.md). Who may talk in a group is set on the **Dashboard**: [Who may talk to the bot](../access.md).

## Known limits

- Streamed drafts work in private chats. In groups the bot edits its "thinking" message instead, at most every 1.5 seconds. A conversation can turn streaming off ([Who may talk to the bot](../access.md#streaming-answers)).
- A bot cannot start a private chat with someone who has never written to it.
- Files and media sent to the bot are read in memory with a 20 MiB cap.
- With group privacy on, messages that do not mention the bot or reply to it are invisible to the bot, so it cannot summarize them.
- Only emoji reactions by a person count as feedback. Custom and paid reactions, anonymous reactions made in the name of a group or channel, and reaction counts are ignored.
