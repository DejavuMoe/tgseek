# Plugins

English | [简体中文](../zh-CN/guide/plugins.md)

A plugin adds something tgseek does not do by itself: a chat platform, a tool, a slash command, a scheduled report, a source of knowledge-base documents. This page explains how to install one, what the permission review means, how to choose the conversations a plugin runs in, how slash commands work, how much a plugin may spend on a model, and what to check when a plugin does not do what you expect.

To write a plugin, see [Writing a plugin](writing-plugins.md).

## How it works

A plugin is a small program that runs inside tgseek. You install it in the Web Admin Console while the service runs: no rebuild, no restart. Nothing comes pre-installed, and a plugin you install is **off** until you switch it on.

Three things limit what a plugin can do:

1. **What it may use.** Before you install a plugin you see a list of everything it asks for: which tools it adds, which hosts it reaches, which secrets it uses, whether it reads messages. It gets exactly that list. An update that asks for more waits for your approval.
2. **Where it runs.** You choose the conversations a plugin acts in. A plugin that reads conversations starts switched off everywhere.
3. **What it spends.** A plugin that calls a model has a daily limit of its own.

A plugin never sees your secrets in plain text (only a channel plugin receives the credentials of its own platform), cannot run commands or read files on the server, and cannot give anyone a permission they do not have.

## Install a plugin

Open **Extensions**.

**From the marketplace.** The **Marketplace** tab lists the official plugins and the ones from any source you added. Pick one and choose **Install**. The console downloads it, checks it against the checksum in the list and shows the review.

**By hand.** **Manual install** (in the page header) takes the two files of a plugin, a `.mjs` file and its `plugin.json`, as an upload or as two HTTPS addresses. Use this for a plugin you built yourself or got from someone you trust.

**The review.** Read it before you approve:

| You see | It means |
| --- | --- |
| Risk tier **safe** | Tools, its own storage and timers. Nothing leaves the service. |
| Risk tier **standard** | It reaches the network, answers commands, sends messages on its own, calls a model, or reads history or memory. |
| Risk tier **elevated** | It uses secrets from the vault, connects a chat platform, or reads every message of the conversations you switch it on in. |
| Tools | The tools the bot gains. Who may use each tool is still decided by your access rules. |
| Network | The hosts it may contact. `*` means any public host. |
| Secrets | The kinds of secret it may use. It can use one only after you also release that secret to the plugin in the vault. |
| Storage | `plugin` and `chat`: its own data. `chat-history`: recent messages of a conversation. `memory`: the facts the bot remembers about a conversation. |
| Automation | Timers, webhooks, messages it starts itself, slash commands, reading messages, member changes or reactions, model calls, search, knowledge-base sources, bundled skills. |

Plugins are code you allow to run inside the service. The review limits what that code can reach, but it is not a sandbox: install only plugins from people you trust.

**Switch it on.** After approval the plugin is listed under **Installed**, switched off. Fill in its settings if it has any, then switch it on. If it fails to start, the row shows why.

## Choose where a plugin runs

Open **Extensions → Installed**, find the plugin and choose **Runtime**. The first section is **Where it runs**.

- A plugin that reads conversations (messages, member changes, reactions, history or memory) is **off everywhere** when you enable it. Pick a conversation and choose **Switch on here**.
- Every other plugin is **on in every conversation**. Pick a conversation and choose **Switch off here** to keep it out of that one.
- **Back to default** removes a conversation's own choice.

Where a plugin is switched off, the bot does not offer its tools or commands there, the plugin receives nothing from that conversation and cannot post into it.

A group moderator can do the same for their own group by asking the bot, for example "which plugins are on here?" or "switch the recap plugin off in this group". The bot answers only for the conversation it is asked in, and the console shows who made the choice.

A channel plugin (Telegram, Discord and so on) has no such switch: it is the platform itself. Manage its accounts under **Channels**.

Switching a plugin off in a conversation also stops its scheduled jobs there: a job of that plugin shows **skipped** with "The plugin of this job is switched off in this conversation" until you switch the plugin on again, and nothing it had recorded is lost. A plugin you chose as the web search backend gets no query from a conversation it is off in, so the bot has no web search there. Sync sources of the knowledge base are your own setting and keep running; switch a source off on the source itself.

## Slash commands

Some things are quicker as a command than as a sentence. Commands work the same on every platform.

| Command | What it does |
| --- | --- |
| `/help` | Lists the commands you may use in this conversation. |
| `/me` | Shows your role here, what you may use, and what the bot remembers about you. What you told the bot in private is shown only in your direct chat. |
| `/learned` | Shows what the bot has learned here about you and for you: how it answers you, what it noted about you in this conversation, the parts of your profile shown here. An owner also sees what it learned for the whole conversation. It only shows; to delete what the bot remembers about you send `/forget me`, and undoing a single learned item is up to an owner. |
| `/forget me` | Deletes what the bot remembers about you: your profile and its records of earlier work for you in this conversation. |
| `/new` | Starts over. In a direct chat the earlier talk is no longer carried into the bot's answers; in a group only the work it did for you starts over, and the group's conversation stays as it is for everyone. Nothing is deleted: messages stay searchable, memory and what the bot learned are kept. |
| `/retry` | Does your last request again: the one the bot last worked on for you in this conversation, as a new answer and with what you may use now. A request that came with a picture, a file or a voice message, or that replied to someone else's message, cannot be done again from the record: the bot asks you to send it once more. After `/new` there is nothing to do again. |
| `/skill` | `/skill` lists the skills enabled in this conversation. `/skill <id> <request>` handles the request with that skill: the bot reads it first and follows it. It works only for a skill that is enabled here, and a skill never lets anyone do more than they may. |
| `/model` | For an owner, in their direct chat: shows the model this chat answers with and a numbered list of the models you set up under Models. `/model <number>` or `/model <provider>/<model>` switches this chat to one of them; `/model default` goes back to the default. Nothing outside the list can be chosen, and no model is called. |
| `/think` | For an owner, in their direct chat: shows the reasoning effort this chat asks its model for. `/think off`, `/think low`, `/think medium` or `/think high` sets it; `/think default` goes back to the `chat` slot's setting. It applies to this chat's answers only and reaches only a model that takes a reasoning effort. No model is called. |
| `/stop` | Stops the answer the bot is writing for you right now. What it wrote so far stays as the answer. Nobody can stop an answer meant for someone else. |
| `/usage` | For an owner, in their direct chat: model calls, tokens and cost of the last 24 hours, with the five busiest models. |

A plugin can add commands of its own. They appear in `/help` only where the plugin is switched on and only for people who may use them; on Telegram the same list is shown in the command menu. The **Runtime** view of a plugin lists its commands, who may use each one and where it works.

A command runs no model, so it costs nothing and answers at once. Someone the bot does not serve in a conversation gets no answer to a command either.

## The model budget

A plugin that summarizes or classifies text asks for permission to call a model. It uses the model of the **Fast** slot, cannot use tools, and has a daily limit of its own: 200 000 tokens unless you change it.

Open **Runtime → Model budget** to see what the plugin used today and to set another limit. `0` allows no calls at all. When the limit is reached the plugin makes no more calls until midnight (in the service's time zone); the plugin tells the person who asked.

A plugin's model use is recorded under its own name (`plugin:<id>`), apart from the bot's own conversations.

## Settings, updates and removal

- **Settings.** A plugin's settings can be edited while it is off. Never put a password or token into a plugin's settings: store it in the vault and give the setting the secret's name.
- **Updates.** An update that asks for nothing new is installed directly. One that adds a permission or raises the risk tier shows the review again, with the difference marked. A running plugin switches to the new version without a restart; if the new version does not start, the old one keeps running.
- **Removal.** Uninstalling keeps the plugin's stored data unless you tick the option to delete it. A channel plugin that still has channels cannot be removed: delete its channels first.

## Deprecated and retired plugins

- **Deprecated** means the maintainers recommend another plugin instead. The plugin still installs and keeps working; the console shows a badge and names the replacement. Move over when it suits you: install the replacement, set it up, then uninstall the old one.
- **Retired** means the plugin is no longer maintained. It cannot be installed any more. A copy you already run keeps running, with a notice.

## Official plugins

The official marketplace lists the channel plugins (see the channel pages of this guide) and feature plugins. Each feature plugin has its own page:

- [Knowledge sync (`kb-sync`)](kb-sync.md): keep the knowledge base in step with a website, a GitHub repository or Notion pages.
- [Feed watch (`feed-watch`)](feed-watch.md): post new entries of an RSS or Atom feed, and new releases of a GitHub repository.

## Troubleshooting

**The plugin is on, but the bot does not use it in a group.** Check **Runtime → Where it runs**: a plugin that reads conversations is off everywhere until you switch it on in that group. Then check that the person asking may use the tool or command (`/me` shows what they may use).

**A command gets no answer.** The command is offered only where its plugin is switched on, and only to people it is meant for. `/help` shows what is available to you in that conversation. In a group that is not open to members, the bot does not answer members at all; see [Who may talk to the bot](access.md).

**"Today's model budget is used up".** The plugin reached its daily limit. Raise it under **Runtime → Model budget**, or wait until midnight.

**The plugin does not start.** The row under **Installed** shows the reason. The usual ones: a required setting is missing, a secret it needs is not released to it (open the secret in the vault and add the plugin to the consumers allowed to use it), or the plugin needs a newer tgseek.

**The vault marks a consumer "gone" or "wrong kind".** "Gone" means the secret is still granted to something that no longer exists, such as an uninstalled plugin or a deleted channel; **Clean up** in that row removes those grants and leaves the value and every other consumer as they are. Nothing is removed until you ask. "Wrong kind" means the plugin or channel reads only the secret kinds it declares and this secret is another kind, so it will never get it: open the secret and pick one of the kinds the form lists under the consumer.

**An update keeps asking for approval.** The new version asks for a permission the installed one does not have. Read the marked difference in the review, then approve or keep the version you have.

**Its requests fail after you set a proxy.** A plugin's web requests follow your network settings. With a proxy configured they go through it and never fall back to a direct connection; fix the proxy under **System & Security → Network egress**.

**Events are counted as dropped.** **Runtime** shows how many events a plugin handled, failed, timed out on or dropped. A plugin has two seconds per event; one that falls behind loses the oldest waiting events instead of slowing the bot down. Report it to the plugin's author.
