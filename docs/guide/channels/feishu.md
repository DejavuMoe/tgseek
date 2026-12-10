# Feishu / Lark

English | [简体中文](../../zh-CN/guide/channels/feishu.md)

Plugin: `channel-feishu`. It works with both Feishu (open.feishu.cn) and Lark (open.larksuite.com). Install it from **Extensions → Marketplace** and switch it on first, as described in [Getting started](../getting-started.md).

## What you need on the platform side

You create a custom app on the open platform of your region. The menu names there change often; see the platform's documentation for the current ones.

1. Create a custom (self-built) app and switch on its bot capability.
2. Copy the App ID (it starts with `cli_`) and the App Secret from the app's credentials page.
3. Grant the app permissions. The plugin needs to do the following, and the permission page lists each by description, so pick the entries that match:
   - receive messages: from users in private chats, and from group chats where the bot is mentioned (receiving all group messages is a separate, more sensitive permission and only needed for keyword wake-ups and digests of the whole group);
   - send and reply to messages, and edit them (for streamed answers);
   - upload and download images and files;
   - create and update cards (for streaming cards and buttons);
   - pin messages, read group information and members;
   - read basic user information (for names);
   - for reactions as feedback (see [Learning](../learning.md)): read reactions on messages (`im:message.reactions:read`), unless the app may already read private and group messages (`im:message:readonly`).
4. Subscribe to these events:
   - `im.message.receive_v1` (new message);
   - `im.chat.member.user.added_v1`, `im.chat.member.user.deleted_v1` and `im.chat.member.user.withdrawn_v1` (members joining and leaving, needed for join verification);
   - `im.chat.member.bot.added_v1` and `im.chat.member.bot.deleted_v1` (the bot added to or removed from a group);
   - `card.action.trigger` (button presses on cards);
   - `im.message.reaction.created_v1` and `im.message.reaction.deleted_v1` (reactions on messages, for feedback on answers).
5. Choose how events arrive:
   - Long connection (default): tgseek connects to the platform. No public address is needed. In the app's event settings, choose the long connection option.
   - Webhook: the platform calls your server. You need a public HTTPS address. In the event settings, copy the Verification Token and, if you turn on encryption, the Encrypt Key.
6. Create and publish a version of the app. Permission and event changes only take effect after a version is published and approved by your workspace administrator.
7. Add the bot to a group chat from the group's settings.

## Fields and secrets

In **Channels → New instance**, choose the platform **Feishu / Lark**. The form labels each setting with its name.

| Field | What to enter |
| --- | --- |
| `domain` | `feishu` (default) or `lark`. |
| `appId` | The App ID, starting with `cli_`. |
| `appSecretSecret` (credential) | The App Secret. Choose **Create a new secret…**; the kind `feishu_app_secret` is filled in for you. |
| `mode` | `websocket` (long connection, default) or `webhook`. |
| `verificationTokenSecret` (credential) | Webhook mode. The Verification Token, kind `feishu_verification_token`. |
| `encryptKeySecret` (credential) | Webhook mode. The Encrypt Key, kind `feishu_encrypt_key`. |
| `streaming` | On by default. Streams the answer with a streaming card. |

Webhook mode needs at least one of the Verification Token and the Encrypt Key.

## Addresses to register

The long connection needs nothing. In webhook mode, enter this as the event request URL and also as the card callback URL in the app settings:

- `https://<your-host>/webhooks/channel/<instanceId>`

The address is also shown under **Inbound addresses** in the instance form. Start the instance first: the platform sends a verification request when you save the URL, and tgseek answers it once the instance is running.

## Check that it works

1. The instance shows **Running**.
2. Send `/pair XXXX-XXXX` to the bot in a private chat. The code comes from **Channels → Owner identities → Generate pairing code**.
3. In a group, grant **Chat** as described in [Getting started](../getting-started.md), then mention the bot.

If the bot is silent, see [Troubleshooting](../troubleshooting.md).

## Known limits

- Feishu bots cannot mute a member. A mute recalls the member's messages until it ends. A ban removes the member, and the member is removed again if they rejoin.
- If card streaming is not available to your app, answers fall back to editing a card.
- Topics (threads) are supported.
- A reaction counts as feedback only on a reply the bot sent since the channel instance last started: the reaction event does not name its chat, and the plugin remembers its own recent replies in memory.
- The permission list above is described by function, not by exact permission name, because the names are defined by the platform.
