# Troubleshooting

English | [简体中文](../zh-CN/guide/troubleshooting.md)

Find your symptom below. When in doubt, read the log first: see "Where are the logs".

## The bot does not answer in a group

Check these in order. Most cases end at the first or second.

1. **The sender has no Chat permission.** Only owners can talk to the bot at first. A person without **Chat** is ignored silently: nothing is stored and nothing is sent. Open **Agent & RBAC → RBAC & verification**, pick the group (or **Global (every chat)**) as the **Scope**, and tick **Chat** for **Everyone** or **Group admins**, or add the person with **Add a user rule**. Private chats follow the same rule.
2. **The platform hides the message from the bot.** On Telegram, group privacy mode is on by default, and the bot only sees messages that mention it or reply to it; after changing the setting you must remove the bot and add it again. WeCom delivers only messages that mention the bot. Discord needs the Message Content intent to read other messages. See the page of your platform under [the channel pages](README.md).
3. **The message did not mention the bot.** In a group the bot answers a mention or a reply to one of its messages. Other wake-ups (keywords, random remarks) are off until turned on for that chat. On QQ, use a real at (@), not typed text.
4. **The instance is not running.** Open **Channels**: the state must be **Running**. If it shows **Error**, read **Last error**. **Driver unavailable** means the channel plugin is switched off or missing: check **Extensions → Installed**.
5. **No model for the Chat slot.** Under **Models → Model slots**, **Chat** must have a model, and its provider must be enabled. The **Dashboard** warns when this is missing.
6. **You are being rate limited.** See the next section.

## Reactions on messages the bot did not answer

Since `v0.6.0` the bot tells you when it could not answer, instead of staying silent:

- The reaction 😴 means you are over the rate limit. You get this once per window (about a minute), not on every message. Where the platform cannot show reactions, you get one short text instead. Limits are under **System & Security → General → Rate limits**: **Per chat (messages/min)** and **Per user (messages/min)**; 0 means unlimited.
- The reaction 🤯 means your own queue is full: you sent several messages while earlier ones were still being answered. Wait for the answers, then continue.

Both are only given for messages that actually woke the bot. Random remarks stay silent.

## "Model unavailable" or a time-out notice

The bot says two different things, and they have different causes:

- The "model temporarily unavailable" notice means the model provider failed: a wrong key, a provider outage, a network problem or a disabled provider. Open **Models**, choose **Test** on the **Chat** slot, and check the **Dashboard** for failures. A backup model may take over if one is set.
- The time-out notice ("this run timed out and was stopped") means the model was working but the turn ran out of time. This is not a provider fault. Ask a smaller question, or raise the time limit with the runtime setting `chatTurnTimeoutSec` (60 to 900 seconds, default 180) in **System & Security → General → Budgets & limits → Reply time limit (seconds)**.

When a turn is still using tools near the end of its time (at 80 percent), an owner, or a person holding the **Tasks** or **Code** permission, gets the rest of the work continued as a background task. The bot says so in its answer and posts the result in the chat when it is finished. Other people get a wrap-up answer instead.

Both notices are currently written in Chinese, whatever the language of the chat.

If answers lose track of earlier conversation, the runtime setting `contextBudget` (`compact`, `balanced` or `generous`) controls how much conversation a turn carries. Set it in **System & Security → General → Budgets & limits → Context budget**. A single chat may override it: **Agent & RBAC → Memory & chats →** (pick a conversation) **→ Context budget**.

## I cannot open the console

- The default `compose.yaml` publishes the console on `127.0.0.1:8787` of the server only. From your own computer, use an SSH tunnel (`ssh -L 8787:127.0.0.1:8787 your-server`) or an HTTPS reverse proxy that forwards to that port.
- The console refuses a bind address that is not on the loopback interface unless `ADMIN_WEB_TRUST_PROXY_BIND` is `true`. The Docker image defaults to `true` because the port is published on loopback only. If you set it to `false` while `ADMIN_WEB_BIND` is `0.0.0.0` (also the default), tgseek stops at start. Outside Docker, set `ADMIN_WEB_BIND` to `127.0.0.1`, or put a reverse proxy in front and set `ADMIN_WEB_TRUST_PROXY_BIND` to `true`.
- A page that answers `403 ADMIN_SETUP_REQUIRED` means the administrator account does not exist yet. Finish the setup first.
- **Too many attempts. Temporarily locked.** means too many wrong sign-ins from your address. Wait and try again. Sessions last 12 hours.
- Run `docker compose ps` and `docker compose logs tgseek` to check that the container is running.

## I lost the administrator password

Run this on the server:

```bash
docker compose exec tgseek bun run /app/dist/index.js --reset-admin
```

It prints a new one-time `ADMIN_AUTH_TOKEN`, removes the old password, authenticator and recovery codes, and signs out every session. Sign in with the token and go through the setup again. Channels, secrets and chat data are kept.

## tgseek does not start and mentions the key file

The master key lives in `./data/.secret_key` and protects every stored secret. tgseek refuses to start rather than replace it.

- "is missing, but the database holds data encrypted with it": restore `.secret_key` from your backup into `./data`. A new key cannot read old secrets.
- "is corrupt (expected 64 hexadecimal characters)": restore it from your backup. Only if nothing has been encrypted yet may you delete it and restart to get a new one.
- "is readable by other users": tgseek tries to fix the file mode to owner-only. If it cannot, make the file belong to user `10001` with `chmod 600`.
- The **Credential vault** shows "The vault is unavailable" when the key could not be loaded.

Always back up `./data` as a whole, including the hidden `.secret_key`.

## I set a proxy and now requests fail

This is by design. When a web proxy is configured, traffic that should use it never falls back to a direct connection.

1. Open **System & Security → Network egress**. **Active egress** shows **Unusable** when the proxy is set but cannot be used. Fix the address (`socks5://`, `socks5h://` or `http://`) or start the proxy. **Test latency** next to it sends one request through the saved proxy (and one direct request when a rule sends some traffic direct) and shows the round trip or the error.
2. Under **Outbound routing**, each kind of traffic has a rule: inherit, via proxy, or direct. **Web fetching and plugins** and **Chat channels (default)** follow the proxy when set. **Model providers** go direct by default; a single provider or channel instance can have its own setting.
3. A rule set to "via proxy" with no working proxy fails on purpose. Set it to direct only if you accept going out without the proxy.
4. **Who may fetch directly without a proxy** decides who can have the bot fetch pages when no proxy is set.

A stdio MCP server's own traffic is not covered by any of this.

## MCP tools do not show up

Open **Extensions → MCP servers** and look at the server:

- **Connection failed**, **Not synced** or **Off**: read the error, correct the settings, and choose **Sync tools**. A server that drops is retried automatically with growing pauses.
- Tools listed as **Awaiting approval**: choose **Approve**, or switch on **Trust this server's read-only hints** if you fully trust the server. A new tool always waits for you.
- Write tools need **Allow write**. Destructive tools need **Allow destructive**, **Allow dangerous MCP tools** under **System & Security → General**, and **Owner direct chats only** on the server. Until then they show **Allowed, not active**.
- The server's **Capabilities callers need** and **Chat types** hide the tools from everyone else. Test as an owner in a private chat.
- For the first start of a stdio server, raise **Timeout (s)**: downloading the package can be slow.

See [Browser through MCP](browser-through-mcp.md) for more.

## The sandbox refuses to run

The assistant sandbox is off by default and is switched on under **System & Security → General** (**Assistant sandbox**, **Who can use it**). If a command is refused with "Sandbox execution on Linux requires the Landlock launcher, which is not installed" (or "Member sandbox execution requires the Linux Landlock launcher"), tgseek is running without its launcher program. The official image contains it. This happens when you run the bundle outside the image, or with a self-made image. Use the official image, or leave the sandbox off. tgseek never runs member commands without the confinement.

Also check that the person has the permission: owners depend on the **Who can use it** setting (private chats only, or anywhere), and other members need the **Code** permission granted by an owner.

## The bot does not remember, or remembers the wrong thing

See [Memory](memory.md) for how the layers work.

- **Nothing is learned**: check **System & Security → General → Self-learning & evolution → Learning modes** (a kind set to **Off** is never learned, one set to **Ask first** waits under **Agent & RBAC → Learning**), that the conversation's own **Learning** switch is on, that today's learning budget is not used up (**Agent & RBAC → Learning**), and that a model answers for the `fast` slot (**Models** shows which slot stands in when it is empty).
- **A fact from one group is unknown in another**: this is by design. Memory is kept per conversation. Only what a person says about how to address and answer them follows that person.
- **An old fact came back, or a memory disappeared**: open the conversation under **Agent & RBAC → Memory & chats** and press **Retired (n)**. Retired memories can be restored for 30 days.
- **A member's "rule" was not kept**: only an owner, a moderator or a person in their own direct chat can set a rule.
- **The bot learned something wrong**: open **Agent & RBAC → Learning**, find the entry in the **Learning log** and press **Undo**, or retire the lesson under **Lessons**. See [Learning](learning.md).
- **A 👍 or 👎 on an answer changes nothing**: a reaction counts only from the person the answer was for, or from an owner, and only on the bot's own reply. The channel plugin must be `v2.1.0` or later, and Telegram, Slack and Feishu need a platform setting ([Learning](learning.md#reactions-on-each-platform)).
- **A correction by a member is not used for others**: this is by design. A member can only teach the bot how to answer them in that group.

## The bot does not answer from the knowledge base

See [Knowledge base](knowledge-base.md).

- Open **Agent & RBAC → Memory & chats**, switch to the **Knowledge** view and check the document's status. **Indexing failed** shows the reason; a document over the passage limit is stored but not searchable.
- Type the question into the **Search test** tab. If the passage is not found, the wording differs too much: add an embedding model under **Models**, or make the heading and first sentence say what the passage is about.
- A document in the **global** knowledge base is visible in a group only after the owner shared it there.
- "No configured model reads PDF files": assign a model that accepts PDF input to the `digest`, `chat` or `agent` slot, or convert the PDF to text first.
- "The document contains a secret stored in the vault": remove the secret from the document, then import it again.

## Where are the logs

- On the server: `docker compose logs tgseek`. They are JSON lines.
- In the console: the **Live logs** panel under every page shows the latest entries, with values hidden that must stay private. You can filter by level and module, pause, copy and download.
- Detail level: **System & Security → General → Log level** (use the most detailed level while troubleshooting, then set it back).
- To report a problem, copy the relevant lines. Secrets are already removed from logs.
