# Getting started

English | [简体中文](../zh-CN/guide/getting-started.md)

This page takes you from an empty directory to the first answer from the bot in a group chat. It takes about half an hour, most of it spent on the chat platform's own website.

You need a Linux server (or any machine) with Docker and Docker Compose, a key for one AI model provider, and an account on one chat platform where you can create a bot.

## What you will do

1. Start tgseek with Docker Compose.
2. Sign in with the one-time token and create the administrator account.
3. Add a model provider and give a model the **Chat** job.
4. Install and switch on one channel plugin.
5. Create a channel instance (one bot account) and start it.
6. Pair yourself as the owner.
7. Add the bot to a group and allow members to talk to it.

## 1. Start tgseek

Create a directory and download the two files tgseek needs. Nothing has to be filled in first: there is no bot token and no model key in these files.

```bash
mkdir tgseek && cd tgseek
curl -fsSLO https://raw.githubusercontent.com/DejavuMoe/tgseek/master/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/DejavuMoe/tgseek/master/.env.example
mkdir -p ./data && sudo chown 10001:10001 ./data
docker compose up -d
docker compose logs tgseek
```

The `./data` directory holds everything tgseek stores. It must belong to user `10001`, because the container does not run as root.

The console (the Web Admin Console) is published on `127.0.0.1:8787` of the server. That address is reachable only from the server itself. To open it from your own computer, use an SSH tunnel:

```bash
ssh -L 8787:127.0.0.1:8787 your-server
```

Then open `http://127.0.0.1:8787` in your browser. For permanent remote access, put a reverse proxy with HTTPS in front of port 8787. Never publish the port to the internet without one.

Secrets never go into `.env`. It only holds the time zone, the console address and the image version. Everything else is set in the console.

## 2. Sign in with the one-time token

The first start prints a banner in the log:

```text
  ADMIN_AUTH_TOKEN: <token>
```

1. Run `docker compose logs tgseek` and copy the token.
2. Open the console. On the first-time setup screen, paste the token into the **ADMIN_AUTH_TOKEN** field.

The token is shown once. It stops working as soon as you finish the next step. Until then, every other page answers `403 ADMIN_SETUP_REQUIRED`. If you lose the token, see [Troubleshooting](troubleshooting.md).

## 3. Create the administrator account

The setup has three steps: **Account**, **Two-factor** and **Recovery codes**.

1. Under **Account**, choose a **Username** and a **Password** (at least 10 characters), and repeat the password.
2. Under **Two-factor**, choose **Turn on two-factor authentication (optional)**. Scan the QR code with an authenticator app, then type the 6-digit code it shows. You can choose **Skip two-factor for now** instead and turn it on later under **System & Security → Account**. We recommend turning it on.
3. Under **Recovery codes**, save the eight codes somewhere safe. Each one signs you in once if you lose your authenticator. They are shown only now. Tick **I stored the recovery codes somewhere safe**, then choose **Open the console**.

A sign-in session lasts 12 hours.

During the first start tgseek also creates `./data/.secret_key`. This key protects every secret you store. Back it up together with the rest of `./data`. Without it the stored secrets cannot be read, and tgseek refuses to start rather than make a new key.

## 4. Add a model

The bot needs one model before it can answer anything.

1. Open **Models** and choose **Add provider**.
2. Pick a **Preset**, or choose a custom one and fill in **Protocol** and **Endpoint**. Paste your **API key**. The key is write-only: it is never shown again.
3. Under **Model slots**, find the **Chat** slot (the page marks it as required before the bot can answer) and choose **Assign model**. Pick the provider and a model, then save.
4. Choose **Test** on the slot. It sends a real request, so a wrong key or address shows up here.

The other slots (**Join guard**, **Digest**, **Planner** and the optional voice, image and search slots) can wait. You can fill them in later.

## 5. Install and switch on a channel plugin

tgseek itself contains no chat platform. Each platform is a plugin from the official marketplace.

1. Open **Extensions** and the **Marketplace** tab.
2. Find the plugin for your platform: Telegram, Discord, Slack, Feishu / Lark, WeCom, WeChat (ClawBot) or OneBot v11 (QQ).
3. Choose it, read the permissions it asks for (they are listed in six groups, with a risk level), tick **I reviewed and approve these permissions**, and choose **Install**.
4. Open the **Installed** tab and switch the plugin on. A new plugin always starts switched off.

If the marketplace is empty, the server cannot reach the internet, or a web proxy is set and not working. See [Troubleshooting](troubleshooting.md).

## 6. Create a channel instance

A channel instance is one bot account on one platform. You can have several.

1. Open **Channels** and choose **New instance**.
2. Choose the **Platform** and an **Instance ID**, for example `telegram-main`. The ID starts with a lowercase letter and cannot change later.
3. Under **Credentials (Vault)**, each secret field offers **Create a new secret…**. Paste the token or secret from the platform. It is stored encrypted, only this instance may read it, and it is never shown again.
4. Fill in **Instance settings**. Each platform page lists its fields: [Telegram](channels/telegram.md), [Discord](channels/discord.md), [Slack](channels/slack.md), [Feishu / Lark](channels/feishu.md), [WeCom](channels/wecom.md), [WeChat](channels/weixin.md), [OneBot (QQ)](channels/onebot.md).
5. Choose **Validate settings**, then keep **Start right after creating** on and save.

After a few seconds the instance shows **Running**. If it shows **Error**, the **Last error** line says what the platform refused.

## 7. Pair yourself as the owner

The owner has every permission, including managing the bot in plain language. Ownership belongs to one channel instance: being the owner on Telegram means nothing on Discord.

1. Open **Channels** and find **Owner identities**. Choose **Generate pairing code**.
2. The code looks like `XXXX-XXXX`. It works once and expires after 10 minutes.
3. On the platform, open a private chat with the bot and send `/pair XXXX-XXXX` (sending just the code also works).
4. The bot confirms, and you appear in the owner list.

If the bot does not answer your private message, see [Troubleshooting](troubleshooting.md). Open the private chat and write to the bot yourself; most platforms do not let a bot start a conversation.

## 8. Add the bot to a group

Add the bot like any other member, using the platform's own steps. Each platform page lists what to set first: for example Telegram's group privacy mode, Discord's intents and invite permissions, or the Slack event subscriptions.

In a group the bot answers when someone:

- mentions it by name (an @mention), or
- replies to one of its messages.

It does not answer every message. After it answered a member, it also listens to that member's next messages for a few minutes without a mention. Other ways to wake it, such as keywords or random remarks, are off until you turn them on for that chat. See [Who may talk to the bot](access.md).

## 9. Let members talk to the bot

This is the most common reason for a silent bot. Only owners can talk to the bot at first. Every other person has no permission at all until you grant it. A message from a person without the **Chat** permission is dropped before anything is stored.

1. Open **Agent & RBAC** and the **RBAC & verification** tab. The **Permission matrix** is there.
2. Pick the **Scope**: the group, or **Global (every chat)** for all of them. A group should show up in the list once the bot has joined it and seen a message.
3. In the **Group admins** row, or the **Everyone** row, tick **Chat**.
   - **Group admins** lets only the administrators of that group talk to the bot.
   - **Everyone** lets every member talk to it, including newcomers.
4. You can also add a single person with **Add a user rule**, using the **Platform user ID**.

On the **Dashboard**, the checklist step **Decide who may talk to the bot** does the same in one click per group: **Owners only**, **Group admins** or **Everyone**. When a member without **Chat** mentions the bot in a closed group, the owners are asked in their private chat. See [Who may talk to the bot](access.md).

As the owner you can do the same in plain language in a private chat with the bot, for example: "grant chat to the admins of this group".

A private chat follows the same rule. A person who is not an owner needs **Chat** in the matching scope, or the bot ignores the message.

## 10. Say hello

In the group, write a message that mentions the bot, for example `@yourbot hello`. The bot may show a short placeholder first, then the answer.

If nothing happens, go through the list in [Troubleshooting](troubleshooting.md): the first three checks are the **Chat** permission, the platform's privacy settings, and whether the message really mentioned the bot.

## Where to go next

- Open the **Dashboard** and follow the **Getting started** checklist: it ticks off model, channel and owner as you go.
- Read the page for your platform under [the channel pages](README.md).
- Attach a browser or other tools: [Browser through MCP](browser-through-mcp.md).
- Two settings change how long a turn may run and how much conversation it carries: `chatTurnTimeoutSec` (60 to 900 seconds, default 180) and `contextBudget` (`compact`, `balanced` or `generous`; a single chat may override it). Set them in **System & Security → General → Budgets & limits**, as **Reply time limit (seconds)** and **Context budget**; a single chat's own budget is under **Agent & RBAC → Memory & chats →** (pick a conversation) **→ Context budget**.
- After deploying, the [manual test checklist](../manual-test.md) walks through a full acceptance test.
