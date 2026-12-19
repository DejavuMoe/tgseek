# MCP servers

English | [简体中文](../zh-CN/guide/mcp.md)

An MCP server gives the bot tools from another program. Start with one read-only tool in your own direct chat. For a worked example, see [Browser through MCP](browser-through-mcp.md).

## Choose how to connect

Open **Extensions → MCP servers → Add MCP server**. Choose an ID you can keep. The [vault](vault-and-proxy.md) uses it to decide which credentials the server can read.

- **Streamable HTTP** takes the server's MCP endpoint. Prefer HTTPS when connecting over the internet.
- **SSE** is for older servers. Enter the event stream URL.
- **stdio** starts a program in `<DATA_DIR>/mcp-work/<id>`. Choose `bunx`, `npx`, `uvx`, `bun`, `node`, `uv` or `python3` and enter one argument per line. There is no shell.

For HTTP and SSE, tgseek checks the destination against private addresses and connects to the public address it checked (SSRF protection). The route inherits `webAndPlugins` unless you choose `proxy` or `direct` for this server. Turn on **Allow private network** only for a trusted internal endpoint, such as another container. Private destinations then connect directly. Public ones still follow the route.

On Linux the official image confines a stdio server with the sandbox launcher. The server can write only to its own `<DATA_DIR>/mcp-work/<id>` folder and can read and run the toolbox but not change it. It cannot reach the key file, the database, plugins or sandbox workspaces. Its network follows the server's route: direct, through the configured proxy, or no network when a required proxy is missing. Where the launcher or Landlock is not available, the server runs **outside the assistant sandbox** as the service user and handles its own network traffic. Only run packages you trust either way. The command must be on the service's `PATH`. A confined server can also use `python3` or `uvx` that an owner installed in the sandbox toolbox; an unconfined one cannot. For a Python server published as a command-line package, choose `uvx` as the command and put the package name on the first argument line. The official image includes `uvx`.

## Bind a credential

For HTTP or SSE, select the vault credential for the authentication header. For stdio, bind an environment variable to the credential name, for example `API_KEY=my-vault-secret`. The console grants access to `mcp:<id>` when saving. Check that grant if a credential is refused. Keep the value out of ordinary headers, arguments and environment fields.

## Choose what the bot can do

Keep **Owner direct chats only** on for the first test. Enable the server and use **Sync tools** to refresh the list. Expand it and review each tool.

| What the server reports | What to allow |
| --- | --- |
| Read-only | Choose **Approve** for each tool you need. **Trust this server's read-only hints** also admits future tools it labels read-only. |
| No read-only hint | Choose **Allow write** for the individual tool. |
| Destructive | **Allow destructive** also requires **Owner direct chats only** and **System & Security → General → Allow dangerous MCP tools**. |

To approve every call instead, add the tool's name to the server's `askTools` list through the API (`PATCH /api/mcp/servers/<id>`); the console has no control for it yet. Each call then posts a card with **Approve** and **Decline** buttons in the conversation, and the tool runs once only after an owner presses **Approve**. On a server that grants `mod` in a group, that group's moderators may approve too. The card expires after 15 minutes. Scheduled jobs, goals and background tasks cannot use such a tool, and nothing runs on a platform without buttons.

Approval makes the tool available for repeated use. The server's scope and caller permissions still apply. Ask for a small lookup in your direct chat and check the result before widening access. Disabling the server withdraws its tools.
