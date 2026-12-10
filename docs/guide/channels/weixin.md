# WeChat (ClawBot)

English | [简体中文](../../zh-CN/guide/channels/weixin.md)

Plugin: `channel-weixin`, for personal WeChat (微信) through Tencent's official iLink Bot service (ClawBot). Install it from **Extensions → Marketplace** and switch it on first, as described in [Getting started](../getting-started.md).

## What you need on the platform side

- A personal WeChat account on your phone that can use ClawBot. See WeChat's documentation for how to enable it for your account.
- Nothing else. There is no public address, and you do not create a token by hand: you bind the account by scanning a QR code in the console.

## Fields and secrets

In **Channels → New instance**, choose the platform **WeChat (微信 ClawBot)**. The form labels each setting with its name.

| Field | What to enter |
| --- | --- |
| `tokenSecret` (credential, optional) | Leave it empty and bind with the QR code. Only if you already have a bot token, store it as a secret of kind `weixin_bot_token` and pick it here. |
| `apiBase` | Leave at the default `https://ilinkai.weixin.qq.com`. |
| `cdnBase` | Leave at the default. The address of the encrypted media server. |
| `botType` | Leave at the default `3`. Used when the QR code is requested. |
| `pollTimeoutSec` | 5 to 60, default 35. How long one polling request waits. |

## Addresses to register

None. The plugin polls the service itself, so nothing on the platform calls your server.

## Check that it works

1. Create the instance and start it with `tokenSecret` left empty. The instance shows **Awaiting QR scan**, and a **Scan QR code to connect** panel with a QR code appears on **Channels**.
2. Scan the code with WeChat on your phone, and confirm on the phone. The code refreshes by itself when it expires.
3. The instance changes to **Running**.
4. In WeChat, open the conversation with the bot and send `/pair XXXX-XXXX`. The code comes from **Channels → Owner identities → Generate pairing code**.

Every ClawBot conversation is one-to-one, so there is no group to add the bot to. Anyone who is not an owner needs the **Chat** permission to be answered; grant it as described in [Getting started](../getting-started.md). If the bot is silent, see [Troubleshooting](../troubleshooting.md).

## Known limits

- Private conversations only: there are no groups, so group moderation, join verification and group digests do not apply.
- Answers are plain text, with no buttons and no message editing.
- Voice notes cannot be sent by the bot; audio goes out as a file.
- If the binding is lost, start the instance again and scan a new QR code.
