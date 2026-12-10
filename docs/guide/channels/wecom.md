# WeCom

English | [简体中文](../../zh-CN/guide/channels/wecom.md)

Plugin: `channel-wecom`, for WeCom (企业微信). Install it from **Extensions → Marketplace** and switch it on first, as described in [Getting started](../getting-started.md).

The plugin has two modes. Pick one per instance:

- `aibot` (default): a WeCom AI Bot connected over a long connection. No public address and no IP allow-list. Supports streamed answers and card buttons. Use this first.
- `app`: a self-built app. WeCom calls your server for incoming messages, and tgseek answers through the WeCom REST API. Needs a public HTTPS address. No streaming and no buttons.

## What you need on the platform side

Work in the WeCom admin console. Menu names change; see WeCom's documentation for the current ones.

For `aibot` mode:

1. Create an AI Bot (智能机器人) and set its API mode to the long connection.
2. Copy the Bot ID and the long-connection Secret.
3. Add the bot to the people or group chats that should use it. In a group chat, WeCom only delivers messages that mention the bot.

For `app` mode:

1. Create a self-built app. Copy the Corp ID (the company ID), the app's AgentId and its Secret.
2. In the app's receive-message settings, set a Token and an EncodingAESKey (43 characters), and enter the callback address shown below.
3. WeCom may require your server's outgoing IP address to be on the app's trusted IP list before it accepts REST calls. See WeCom's documentation.

## Fields and secrets

In **Channels → New instance**, choose the platform **WeCom (企业微信)**. The form labels each setting with its name.

| Field | Mode | What to enter |
| --- | --- | --- |
| `mode` | both | `aibot` (default) or `app`. |
| `botId` | `aibot` | The Bot ID. |
| `botSecretSecret` (credential) | `aibot` | The long-connection Secret, kind `wecom_bot_secret`. |
| `wsUrl` | `aibot` | Leave at the default `wss://openws.work.weixin.qq.com` unless WeCom tells you otherwise. |
| `streaming` | `aibot` | On by default. Streams the answer. |
| `corpId` | `app` | The Corp ID. |
| `agentId` | `app` | The app's AgentId, a whole number. |
| `corpSecretSecret` (credential) | `app` | The app Secret, kind `wecom_corp_secret`. |
| `callbackTokenSecret` (credential) | `app` | The receive-message Token, kind `wecom_callback_token`. |
| `encodingAesKeySecret` (credential) | `app` | The EncodingAESKey, kind `wecom_encoding_aes_key`. |
| `apiBase` | `app` | Leave at the default `https://qyapi.weixin.qq.com`. |

For each credential field choose **Create a new secret…**; the kind is filled in for you.

## Addresses to register

`aibot` mode needs nothing. In `app` mode, enter this as the receive-message callback URL in the app settings:

- `https://<your-host>/webhooks/channel/<instanceId>`

The address is also shown under **Inbound addresses** in the instance form. WeCom checks it when you save: it sends a verification request, and tgseek answers it using the Token and EncodingAESKey. Enter the same Token and EncodingAESKey in tgseek before you save the URL in WeCom.

## Check that it works

1. The instance shows **Running**.
2. Send `/pair XXXX-XXXX` to the bot in a private chat. The code comes from **Channels → Owner identities → Generate pairing code**.
3. In a group chat, grant **Chat** as described in [Getting started](../getting-started.md), then mention the bot.

If the bot is silent, see [Troubleshooting](../troubleshooting.md).

## Known limits

- WeCom bots have no group moderation and no message edit or delete: join verification and moderation tools are not available on this channel.
- `app` mode answers with Markdown text only. It has no streaming and no buttons.
- In group chats the bot only receives messages that mention it, so it cannot summarize the rest.
- Proactive pushes and image decryption are handled by the plugin in `aibot` mode; a public URL is not needed there.
