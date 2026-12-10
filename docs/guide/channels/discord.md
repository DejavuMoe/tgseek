# Discord

English | [简体中文](../../zh-CN/guide/channels/discord.md)

Plugin: `channel-discord`. Install it from **Extensions → Marketplace** and switch it on first, as described in [Getting started](../getting-started.md).

## What you need on the platform side

Everything below happens in the Discord Developer Portal. Menu names change from time to time; see Discord's documentation if one is missing.

1. Create an application, then add a bot to it. Copy the bot token (reset it if the portal no longer shows it). Treat it like a password.
2. In the bot's settings, switch on the privileged gateway intents:
   - Message Content Intent: lets the bot read messages that do not mention it.
   - Server Members Intent: lets the bot see members joining, which join verification needs.

   If an intent is off in the portal but on in tgseek, the connection is refused with "disallowed intents". Either switch the intent on in the portal, or turn the matching setting off in the instance (see below). Without Message Content, the bot reads only messages that mention it and direct messages.
3. Invite the bot to your server with an invite link made in the portal's OAuth2 section, using the `bot` scope. Choose permissions for what you want it to do. The plugin uses these:
   - Send Messages, Embed Links, Attach Files, and the thread permissions (Create Public Threads, Create Private Threads, Send Messages in Threads) for answers.
   - Manage Messages, Kick Members, Ban Members and Moderate Members (timeouts) for moderation.
   - Manage Roles, only if you use a quarantine role to mute members.
   - Manage Channels, Manage Threads and Manage Webhooks only if you want the Discord-specific tools that lock channels or manage threads.

   Give only what you need. The bot's role must also sit above the roles it is supposed to manage.
4. Reactions as feedback (👍 or 👎 on an answer, see [Learning](../learning.md)) need nothing: the two reaction intents are not privileged and the plugin asks for them when it connects. There is no switch in the portal and no need to invite the bot again.
5. Optional: to use the Interactions endpoint (buttons answered over HTTP instead of the gateway), copy the application's public key from the portal's general information page. You do not need it for normal use: the gateway connection also receives button presses.

## Fields and secrets

In **Channels → New instance**, choose the platform **Discord**. The form labels each setting with its name.

| Field | What to enter |
| --- | --- |
| `tokenSecret` (credential) | The bot token. Choose **Create a new secret…**; the kind `discord_bot_token` is filled in for you. |
| `publicKey` | Optional. The application's 64-character public key. Setting it turns on the Interactions endpoint. |
| `memberIntent` | On by default. Turn it off if you did not enable the Server Members Intent in the portal. Join verification then does not work. |
| `messageContentIntent` | On by default. Turn it off if you did not enable the Message Content Intent. |
| `verifyChannelId` | Optional. The ID of the channel where join verification questions are posted. Default: each server's system channel. |
| `quarantineRoleId` | Optional. The ID of a role used to mute members. Default: Discord timeouts. |
| `streaming` | On by default. Streams the answer by editing a preview message. |

To copy a channel or role ID, switch on Developer Mode in Discord's own settings, then use the copy-ID entry of the item's menu.

## Addresses to register

The default gateway connection needs no public address. Only if you set `publicKey`, enter this address as the Interactions endpoint URL in the portal:

- `https://<your-host>/webhooks/channel/<instanceId>`

The address is also shown under **Inbound addresses** in the instance form. Discord checks every call with a signature; tgseek verifies it with the public key.

## Check that it works

1. The instance shows **Running**. If it shows an error mentioning intents, see step 2 above.
2. Send `/pair XXXX-XXXX` to the bot in a direct message (you must share a server with it). The code comes from **Channels → Owner identities → Generate pairing code**.
3. In a server channel, grant **Chat** as described in [Getting started](../getting-started.md), then mention the bot or reply to one of its messages.

If the bot is silent, see [Troubleshooting](../troubleshooting.md).

## Known limits

- Discord bans have no expiry: a timed ban is not possible.
- Muting uses Discord timeouts, or a quarantine role if you set one.
- The privileged intents are limited by Discord for large bots; check Discord's rules if your bot grows.
- A bot can only read channels its role is allowed to view.
