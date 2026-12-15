# Browser through MCP

English | [简体中文](../zh-CN/guide/browser-through-mcp.md)

tgseek `v0.6.0` ships no browser of its own. If you want the bot to open web pages, click, fill in forms or take screenshots, you attach a browser as an MCP server. MCP (Model Context Protocol) is a standard way to give a bot extra tools. Any MCP server that offers browser tools can be used; this page does not recommend one.

Everything is set up in the console under **Extensions → MCP servers**.

## Two ways to attach a browser

| | stdio child process | Streamable HTTP |
| --- | --- | --- |
| Who runs the browser | tgseek starts the program inside its own container | You run it somewhere else |
| Setting under **Transport** | **stdio child process** | **Streamable HTTP** |
| Good for | Light servers that need no extra system libraries | A real browser (it needs a normal machine) |
| Network traffic of the server | Not routed through tgseek's proxy | Follows the server's **Outbound network** setting |

For a real browser such as Chromium, use Streamable HTTP. See "What works in the container" below for why.

## Way 1: a stdio server started by tgseek

1. Open **Extensions → MCP servers** and choose **Add MCP server**.
2. Set **Transport** to **stdio child process**, and give it a **Server ID** (lowercase letters, digits and hyphens, 2 to 32 characters) and optionally a **Display name**.
3. In **Command**, enter one of the allowed launchers: `bunx`, `npx`, `uvx`, `bun`, `node`, `uv` or `python3`. Any other command is refused. No shell is involved.
4. In **Arguments**, write one argument per line, for example the package name the launcher should run.
5. Put plain settings in **Environment variables** (one `NAME=value` per line). Do not put secrets there. Use **Environment secrets** (one `NAME=secret-name` per line) for them: the secret must be stored in **System & Security → Credential vault** and released to the consumer `mcp:<id>`.
6. Check **Capabilities callers need**, **Chat types** and **Owner direct chats only** (see "Who may use it"), and set **Timeout (s)** (1 to 120 seconds).
7. Save. tgseek tries to connect at once and fetches the tool list.

The program runs in its own directory `/data/mcp-work/<id>`, with a short environment: the path, the time zone, a private home directory inside that folder, and the variables you set. tgseek's own environment variables are not passed on. The program is not otherwise sandboxed: it runs as the same non-root user as tgseek, so only start servers you trust.

## Way 2: a server you run elsewhere

1. Start an MCP server that offers browser tools on a machine where a normal browser can run, and make it reachable over Streamable HTTP. Follow that server's own documentation.
2. Open **Extensions → MCP servers** and choose **Add MCP server**.
3. Set **Transport** to **Streamable HTTP**, and enter the **Server URL**.
4. If the server needs a credential, pick or create a **Secret** and set the **Header name** and **Prefix** (for example `Authorization` and `Bearer`). Saving releases the secret to `mcp:<id>` only. Never put a credential into **Extra headers**.
5. If the server runs on the same Docker network as tgseek and has a private address, turn on **Allow private network**. Keep it off for every other server. Private addresses are reached directly, never through the proxy; the switch does not exempt a public address, which still follows the proxy policy.
6. Use HTTPS whenever the connection leaves your own private network. The console help text asks for an HTTPS address.
7. Save. tgseek connects and fetches the tool list.

The old HTTP+SSE transport (**SSE (legacy)**) is also offered for servers that still use it.

## What works in the container, and what does not

The container is hardened on purpose. It runs as a normal user (not root), its root filesystem is read-only, it has no extra Linux capabilities, and it may only write to `/data` and `/tmp`. The image contains Bun, Node (with `npx`) and `uv` (with `uvx`), and nothing else for browsers.

- Works: small servers written in JavaScript or Python that need nothing outside the container. They are downloaded on first start into the server's own folder under `/data/mcp-work`. The first start needs direct internet access from the container and can take a while; raise **Timeout (s)** if the first connection times out.
- Does not work as far as we know: anything that needs a full desktop browser. The image has no browser, it does not list the system libraries a browser needs, and you cannot install them (read-only filesystem, no root, no capabilities). We have not tested any browser server inside the image, so treat it as unsupported.
- Use Way 2 instead: run the browser in its own container or machine and connect to it.

## Approval of tools

Connecting a server does not hand its tools to the model. For each server, the console shows **Tools** with a list.

- A tool the server marks read-only waits as **Awaiting approval**. Choose **Approve** to offer it to the model.
- If you switch on **Trust this server's read-only hints**, read-only tools of that server are offered without approving each one, including tools the server adds later. Leave it off unless you fully trust the server: a server decides itself what it calls read-only.
- A tool that can change something (**Write**) needs **Allow write**.
- A tool the server flags as **Destructive** needs **Allow destructive**. It also needs **Allow dangerous MCP tools** under **System & Security → General**, and **Owner direct chats only** on that server. Until all three are in place the tool shows **Allowed, not active**.

Browser servers usually offer tools that click, type and submit forms. Those count as write tools, so expect to approve them one by one.

The tools appear to the model under the names `mcp_<server>_<tool>`. A tool switched off is never offered. After you change a server, use **Sync tools** to fetch its list again.

A server may also announce that its tool list changed while it is connected. tgseek then reads the list again on its own, a second or so later and at most once every ten seconds per server. A tool the server dropped is withdrawn; a tool it added follows the same rules as above, so a new tool waits for your approval unless the server is trusted (and then only if it is read-only). If reading the list fails, the tools offered before stay as they were.

## Resources in the knowledge base

Besides tools, a server may offer **resources**: files, pages or records it can show. They are not given to the model as tools. With **Use resources in the knowledge base** ticked in the server's settings, a knowledge-base sync source of the kind **MCP resources** can import them, read-only, on a schedule. The switch is off for every server until you tick it. See [Knowledge base](knowledge-base.md#from-an-mcp-server) for how to add the source.

## Who may use it

- **Capabilities callers need**: only people holding one of these see the server's tools.
- **Chat types**: groups, channels, direct chats or global jobs.
- **Owner direct chats only**: recommended. Write and destructive tools can then only be called by an owner in a private chat.

Ordinary permission rules (see [Getting started](getting-started.md)) are checked again on every call.

## Security notes

- Page content is untrusted data. A web page can contain text that tries to give the bot orders. Keep browser tools away from people and chats you do not trust, and never approve write tools broadly.
- A stdio server's own network traffic does not go through tgseek's web proxy, and the proxy's fail-closed rule does not cover it. The console marks this with **Own network**. A stdio server may connect anywhere the container can.
- A browser can reach your internal network. A browser run next to tgseek can open addresses that are only reachable from inside your network, including other containers and local services. Run it where it cannot reach anything you would not want a web page to reach.
- Secrets are released only to the server that names them, and tgseek removes the credential and secret-looking strings from tool results.
- A browser signed in to your accounts acts as you. Use a separate profile with no saved sign-ins.
- Browser servers are slow. A long browsing task may run out of turn time; owners and people with the **Tasks** or **Code** permission have such work continued as a background task.

## Try it

1. Make sure the server shows **Connected** and its tools are approved.
2. In a private chat with the bot, as the owner, ask for something small, such as "open this page and tell me its title".
3. If the tools do not show up, see [Troubleshooting](troubleshooting.md).
