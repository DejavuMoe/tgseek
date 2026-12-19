# Slack

English | [简体中文](../../zh-CN/guide/channels/slack.md)

Plugin: `channel-slack`. Install it from **Extensions → Marketplace** and switch it on first, as described in [Getting started](../getting-started.md).

## What you need on the platform side

You create a Slack app in your workspace at the Slack API site (see Slack's documentation for the current menu names).

1. Create an app for your workspace and add a bot user to it.
2. Add bot token scopes. The plugin calls these Slack methods, and each method documents the scope it needs on Slack's own method page:
   - Sending, editing and deleting messages (`chat.postMessage`, `chat.update`, `chat.delete`, `chat.postEphemeral`): `chat:write`.
   - Updating assistant thread status (`assistant.threads.setStatus`): `assistant:write`.
   - Reading messages: `app_mentions:read`, and the history scopes for the places the bot should listen (`channels:history`, `groups:history`, `im:history`, `mpim:history`).
   - Reading channel and user information (`conversations.info`, `users.info`, `users.list`): the `channels:read`, `groups:read`, `im:read`, `mpim:read` and `users:read` scopes.
   - Opening direct messages (`conversations.open`): `im:write` and `mpim:write`.
   - Reactions and pins: `reactions:read` (needed for reactions as feedback, see [Learning](../learning.md)), `reactions:write`, `pins:write`.
   - Files: `files:read` (required: without it Slack answers with a sign-in page) and `files:write`.
   - Moderation and channel info (`conversations.kick`, `conversations.setTopic`, `conversations.setPurpose`): `channels:manage` and `groups:write`.

   Add only what you need. A missing scope makes the matching feature fail with an error in the log; it does not stop the instance.
3. Install the app to the workspace. Slack then shows the bot token, which starts with `xoxb-`.
4. Choose how tgseek receives events:
   - Socket Mode (default): tgseek opens a connection to Slack. No public address is needed. Switch on Socket Mode in the app, and create an app-level token (it starts with `xapp-`) with the Socket Mode connection scope.
   - Events API: Slack calls your server. You need a public HTTPS address. Copy the app's signing secret from its basic information page.
5. Subscribe the app to these bot events: `message.channels`, `message.groups`, `message.im`, `message.mpim`, `app_mention`, `member_joined_channel` and `member_left_channel`, and, for reactions as feedback, `reaction_added` and `reaction_removed` (in Socket Mode too). After adding a scope or an event, reinstall the app to the workspace. In Socket Mode, also switch on Interactivity so buttons work. In Events API mode the addresses are below.
6. Invite the bot into each channel it should answer in (type `/invite @yourbot` in the channel). To talk to it in a direct message, make sure the app allows messages from its Home tab; see Slack's documentation.

## Fields and secrets

In **Channels → New instance**, choose the platform **Slack**. The form labels each setting with its name.

| Field | What to enter |
| --- | --- |
| `botTokenSecret` (credential) | The `xoxb-` bot token. Choose **Create a new secret…**; the kind `slack_bot_token` is filled in for you. Required. |
| `mode` | `socket` (default) or `events`. |
| `appTokenSecret` (credential) | Socket Mode only. The `xapp-` token, kind `slack_app_token`. |
| `signingSecret` (credential) | Events API mode only. The signing secret, kind `slack_signing_secret`. |
| `streaming` | On by default. Streams the answer by updating a preview message. |

Socket Mode needs `botTokenSecret` and `appTokenSecret`. Events API mode needs `botTokenSecret` and `signingSecret`.

## Addresses to register

Socket Mode needs nothing. In Events API mode, enter the same address in two places in the app settings:

- Event Subscriptions, Request URL: `https://<your-host>/webhooks/channel/<instanceId>`
- Interactivity, Request URL: `https://<your-host>/webhooks/channel/<instanceId>`

The address is also shown under **Inbound addresses** in the instance form. tgseek checks the Slack signature of every call and rejects requests older than five minutes. Slack's first check (the URL verification) is answered automatically once the instance is running, so start the instance before you save the Request URL.

## Check that it works

1. The instance shows **Running**.
2. Send `/pair XXXX-XXXX` to the bot in a direct message. The code comes from **Channels → Owner identities → Generate pairing code**.
3. In a channel the bot was invited to, grant **Chat** as described in [Getting started](../getting-started.md), then mention the bot (`@yourbot`).

If the bot is silent, see [Troubleshooting](../troubleshooting.md).

## Known limits

- Slack bots cannot mute a member. A mute hides the member's messages until it ends. A ban removes the member, and the member is removed again if they rejoin.
- Threads follow Slack's `thread_ts`: a reply in a thread stays in that thread.
- Streaming works by updating one message with `chat.update`.
- Only reactions on messages count as feedback; reactions on files are ignored.
- The scope list above comes from the methods the plugin calls; check each against Slack's documentation before you rely on it.
