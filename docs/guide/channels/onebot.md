# OneBot v11 (QQ)

English | [简体中文](../../zh-CN/guide/channels/onebot.md)

Plugin: `channel-onebot`. It talks to a QQ client that speaks the OneBot v11 protocol, such as NapCat, Lagrange.OneBot, LLOneBot or go-cqhttp. tgseek does not run QQ itself: you run one of these programs separately and connect it to tgseek. Install the plugin from **Extensions → Marketplace** and switch it on first, as described in [Getting started](../getting-started.md).

## What you need on the platform side

1. A QQ account for the bot, logged in to a OneBot v11 implementation that you run yourself. Follow that program's own documentation to install and log in.
2. Choose how the two programs are connected. There are three modes:
   - `reverse` (default): the OneBot program connects to tgseek over a WebSocket. Use this when the OneBot program can reach the tgseek console port.
   - `forward`: tgseek connects to the OneBot program's WebSocket address. Use this when only tgseek can reach the other side.
   - `http`: the OneBot program sends events to tgseek over HTTP, and tgseek calls its HTTP API. Events are signed with HMAC-SHA1.
3. In the OneBot program, set an access token if you want the connection protected. In `reverse` mode a token is required by the plugin. We recommend one in every mode.
4. Add the bot's QQ account to the groups it should serve.

## Fields and secrets

In **Channels → New instance**, choose the platform **OneBot v11 (QQ)**. The form labels each setting with its name.

| Field | What to enter |
| --- | --- |
| `mode` | `reverse` (default), `forward` or `http`. |
| `url` | `forward` mode. The OneBot program's `ws://` or `wss://` address. |
| `httpApiUrl` | `http` mode. The `http://` or `https://` base address of the OneBot program's HTTP API. |
| `accessTokenSecret` (credential) | The OneBot program's access token, kind `onebot_access_token`. Required in `reverse` mode, optional in the others. |
| `signatureSecret` (credential) | `http` mode. The HMAC-SHA1 secret the OneBot program signs events with, kind `onebot_secret`. Required in `http` mode. |
| `selfId` | Optional. The bot's QQ number (5 to 12 digits). Connections from other accounts are refused. |
| `verifyMuteMode` | `soft` (default) or `hard`. How new members are muted during join verification (see below). |
| `segmentDelayMs` | 0 to 5000, default 400. Pause between the parts of a long answer. |

For each credential field choose **Create a new secret…**; the kind is filled in for you.

## Addresses to register

Enter these in the OneBot program, not in tgseek. Replace the host with an address from which the OneBot program can reach the tgseek console port (for example the container name, when both run on the same Docker network).

- `reverse` mode, WebSocket: `ws://<host>:8787/ws/channel/<instanceId>`, with the access token in the Authorization header or as the `access_token` parameter, as OneBot v11 implementations do. Use `wss://` if you put HTTPS in front of the console.
- `http` mode, event address: `http://<host>:8787/webhooks/channel/<instanceId>`, with the signing secret configured to match `signatureSecret`. The OneBot program's own HTTP API address goes into `httpApiUrl` in tgseek.
- `forward` mode: nothing to register; tgseek connects out.

The addresses are also shown under **Inbound addresses** in the instance form.

## Check that it works

1. The instance shows **Running**. In `reverse` mode it becomes active once the OneBot program connects.
2. Send `/pair XXXX-XXXX` to the bot in a private chat on QQ. The code comes from **Channels → Owner identities → Generate pairing code**.
3. In a group, grant **Chat** as described in [Getting started](../getting-started.md), then mention the bot with an at (@).

If the bot is silent, see [Troubleshooting](../troubleshooting.md).

## Known limits

- QQ messages cannot be edited, so answers arrive in parts without streaming.
- QQ has no buttons. Options are listed as `1.`, `2.` and so on, and a person answers with the number (in the group, or privately to the bot).
- A muted QQ member cannot answer a verification question. So by default (`soft`) new members are not muted; their other messages are recalled until they answer. `hard` uses a real mute.
- QQ has no timed ban: a ban removes the member, refuses their join requests and removes them again while the ban lasts.
- Reactions need an implementation that supports them (NapCat, LLOneBot and Lagrange do). Others refuse them with an error; the rate-limit notice then falls back to a short text.
