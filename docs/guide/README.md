# User guide

English | [简体中文](../zh-CN/guide/README.md)

A guide for people who run tgseek. It assumes you have never seen the code. For the product overview and the command reference, see the [README](../../README.md).

## Start here

- [Getting started](getting-started.md): from an empty directory to the first answer in a group.

- [Models, costs and daily budgets](models.md) explains conversation overrides, backup providers and cost estimates.
- [Voice, images and search by meaning](multimodal.md): the `stt`, `tts`, `image` and `embedding` slots, voice replies, the image and speech tools, speech prices and embedding batches.

## Channels

- [Telegram](channels/telegram.md): bot token, group privacy mode, polling or webhook.
- [Discord](channels/discord.md): application, intents, invite permissions.
- [Slack](channels/slack.md): app scopes, Socket Mode or event subscriptions.
- [Feishu / Lark](channels/feishu.md): app permissions, event subscription, long connection or webhook.
- [WeCom](channels/wecom.md): AI Bot long connection or self-built app.
- [WeChat (ClawBot)](channels/weixin.md): QR code binding, private chats only.
- [OneBot v11 (QQ)](channels/onebot.md): connecting NapCat, Lagrange.OneBot, LLOneBot or go-cqhttp.

## Who may talk, and what it can look up

- [Who may talk to the bot](access.md): owners, the choice per group, the notice and buttons for a closed group, follow-up or strict answering, the language of notices, streaming answers, voice replies, a new message while an answer is being written.
- [Moderation and join verification](moderation.md): group rules, the question library, self-service and curfews.
- [Web search](web-search.md): SearXNG, Brave, Tavily or the model's own search, who may search, cited sources, reading whole pages.

## Memory and knowledge

- [Memory](memory.md): what the bot remembers about a conversation and about each person, who can see it, records of earlier work, and what it costs.
- [Knowledge base](knowledge-base.md): importing documents, cited answers, strict mode for FAQ groups, sharing global documents.
- [Learning](learning.md): how the bot learns from corrections and reactions and from its own automated work, who can teach it what, the learning log with undo, skills (with script files) that write and retire themselves, and what it costs.
- [Persona and skills](persona-and-skills.md): conversation overrides, importing skills, running scripts and rolling back changes.

## Automation and the sandbox

- [Automation](automation.md): goals that wake up on their own, scheduled jobs, background tasks and what a restart does to them, long-running sandbox jobs, budgets and learning.
- [Assistant sandbox and toolbox](sandbox.md): turning the sandbox on, who may use it, the shared toolbox of installed tools, network and proxy, limits, activity records, and what it does and does not protect.

## Extending the bot

- [Plugins](plugins.md): installing a plugin, the permission review, choosing the conversations it runs in, slash commands, the model budget, deprecated and retired plugins.
- [Knowledge sync (`kb-sync`)](kb-sync.md): keep the knowledge base in step with a website, a GitHub repository or Notion pages.
- [Feed watch (`feed-watch`)](feed-watch.md): post new entries of an RSS or Atom feed and new GitHub releases.
- [Writing a plugin](writing-plugins.md): from a template to a plugin running in your own tgseek, development mode, publishing.
- [MCP servers](mcp.md): choosing a transport, binding credentials and approving tools.
- [Browser through MCP](browser-through-mcp.md): attach a browser as an MCP server, and what the hardened container allows.

## Running the service and troubleshooting

- [Secrets vault and network egress](vault-and-proxy.md): who can read a credential, which traffic uses a proxy and who may fetch directly.
- [Backup and upgrade](backup-and-upgrade.md): copying the data directory, updating the container and plugins, restoring a backup.
- [Troubleshooting](troubleshooting.md): silent bot, members not answered in a group, answers that do not stream, missing web search, model errors, console access, lost password, key file, proxy, memory, knowledge base, plugins, MCP, sandbox and logs.
