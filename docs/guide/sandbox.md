# Assistant sandbox and toolbox

English | [简体中文](../zh-CN/guide/sandbox.md)

The assistant sandbox lets the bot work like a person at a computer: run a command, write a script, download a tool, make a chart or a report and send it back to the chat. It is **off by default**. This page explains how to turn it on, who may use it, what runs inside, how the shared **toolbox** keeps installed tools, what it costs your server, and where its limits are.

For goals, scheduled jobs and background tasks, which can also use the sandbox, see [Automation](automation.md).

## What it is, and what it is not

- It is a confined place to run commands, not a shell on your server. Commands run as the same non-root user as the service, inside the same hardened container (read-only root file system, no capabilities, `no-new-privileges`), but they only see what the sandbox lets them see.
- It behaves like an ordinary person's machine: download a tool, run it, keep it. tgseek adds no program to its image for this; a tool is installed into the toolbox when somebody needs it.
- Everything the sandbox writes lives under `./data/sandbox/` (inside the container, `/data/sandbox`). Nothing is written outside `/data` and `/tmp`, with two exceptions that you switch on yourself: the optional writable `/workspace` mount (owner commands only, see below) and the owner's `/dev/shm`.

## Turn it on

Open **System & Security → Sandbox → Settings & limits** and choose **Who can use it**:

| Choice | Who can use it |
| --- | --- |
| **Off** (default) | Nobody. Nothing below applies |
| **Owner private chats only** (`owner_dm`) | Owners, in their own direct chat with the bot |
| **Owner anywhere** (`owner_anywhere`) | Owners in private chats, in groups and in scheduled jobs |

The change applies at once. Nobody else can use the sandbox until an owner grants them the **Code** permission (next section).

On Linux the sandbox needs the launcher program that ships in the official image. If you run the bundle outside the image, commands are refused instead of running unconfined; see [Troubleshooting](troubleshooting.md#the-sandbox-refuses-to-run).

## Who may use it

- **Owners** use the sandbox as the preset above says. Their workspace is `./data/sandbox/owner`.
- **Members** can use it only after an owner grants them the **Code** permission under **Agent & RBAC → RBAC & verification** (or by telling the bot to). Any preset except **Off** then gives that member a workspace of their own, separate from everybody else's. **Code** never implies any other permission, and only an owner can grant it.
- A member's workspace is small on purpose: 50 MiB and 12 commands a minute by default (`sandboxCodeDiskMiB` and `sandboxCodeExecPerMin` in the runtime settings), and by default no network (or only the hosts you list, see [Network](#network)). Their commands are shorter (20 s by default, at most 60 s) and have lower limits than an owner's.

You can empty the owner's workspace with **Clear owner workspace** on the same card. Members' workspaces are not touched.

### Temporary files and persistent files

The owner's workspace has two kinds of files. Files under `tmp/` are managed temporary files and are eligible for daily cleanup. Everything else is persistent workspace content. Set **Temporary file retention (days)** (`sandboxTmpRetentionDays`) under **Settings & limits** to a value from `0` to `365`. It defaults to `7`; `0` disables automatic pruning. Cleanup is bounded and can continue across large directories.

An upgrade never assumes that an existing `owner/tmp/` is temporary. Those legacy files stay unmanaged until you explicitly adopt them in **Workspace files**. Once managed, unpacking or moving an entry starts a fresh retention window based on its change time. Snapshot restore and **Clear owner workspace** safely invalidate managed temporary-file state. Use the guarded file actions in **Workspace files** for batch move, deletion, adoption and a dry-run cleanup preview. The runtime's internal `.tmp/` directories are separate and are never adopted or pruned by this setting.

### Optional `/workspace` mount

If you want the bot to work on files that live on your host (a project folder, say), mount a directory at `/workspace` in `compose.yaml` (the line is commented out there), then switch on **Mount the external workspace** under **Settings & limits**. Owners reach it with `@workspace/…` paths. Members never can. A mount that overlaps the data directory is refused.

## What works inside

Programs there behave the way programs expect to:

- **Files.** `chmod +x`, `touch`, `cp -p` and unpacking archives that carry modes and timestamps work, inside the caller's own workspace (and, for owners, the toolbox and the `/workspace` mount). Set-user-id and set-group-id bits are dropped, and a change of owner is refused.
- **Processes.** Programs may start sessions and process groups and detach children. Whatever a command started, detached ones included, ends with the command; nothing is left running after it.
- **System information.** Programs can read their own process information, the CPU and memory figures, `/dev/stdout`, `/dev/fd` and process substitution (`<(command)`), so test runners and many tools that ask the system about themselves work.
- **Shared memory (`/dev/shm`).** Owners only. Every process of the service user can see it, so a member's program gets none.
- **`/proc`.** Owners' commands get the whole of it, but only when the service process could be made non-dumpable at start. The service does that, so a command cannot read its memory, environment or open files through `/proc`. Where the kernel cannot guarantee that, `/proc` stays closed and the sandbox summary bar says so. Members get only the minimum.
- **Environment.** A clean one: nothing of the service's own environment is passed on. Installers run without asking questions. You can add variables for every command (a package mirror, a time zone) under **Sandbox environment variables**, one `NAME=value` per line, up to 50. Never put a secret there: a value that carries a registered secret is refused, and names tgseek manages (`PATH`, `HOME`, the proxy variables, `LD_*`, `TGSEEK_*`) cannot be set.
- **Long files.** The bot reads a file in pages of up to 16 KiB: from the start, from a position (`offset`, `length`) or its end (`tail`), and each page says where the next one starts, so a long log or collection file is read in full instead of cut off.
- **Files sent in.** A file someone attaches to a message (up to 4 MiB) is saved as `.inbox/<name>` in the workspace of a person who may use the sandbox, so a script can process it. Files go back with the bot's *send file* action (up to 10 MiB; up to 50 MiB for an owner). An owner can also have a file posted to a channel the bot administers: *"send output.mp4 to @mychannel"*.

## The toolbox: tools that stay installed

The toolbox is one shared directory, `./data/sandbox/toolbox`, that keeps what an owner installs: programs, language runtimes, unpacked system packages, browsers and fonts. It survives restarts and upgrades. It is on the search path of every command, so an installed tool is simply found by name.

- **Owners install, everybody runs.** An owner's commands write to the toolbox. A member's commands can run what is in it and cannot change it.
- **Ordinary installs land there.** `uv tool install`, `uv python install`, `npm install -g` and a browser download for Playwright or Puppeteer already point at the toolbox, so the usual command is all the bot needs.
- **System libraries without root.** The image is slim and the root file system is read-only, so `apt` cannot install anything. The helper **`tgseek-pkg`** does it differently: `tgseek-pkg install <package>` finds the package and what it depends on in the Debian archives, checks the archive signature as `apt` does (a missing or bad signature is refused, never skipped) and every file's checksum, and unpacks it into the toolbox. No maintenance script runs and no set-user-id bit is kept. `tgseek-pkg list`, `info`, `remove` and `autoremove` do what they say.
- **Some packages may not work.** Without root, a package that needs a fixed system path, `ldconfig`, a service unit, a configuration file under `/etc`, or a post-install step may not run. `tgseek-pkg` says so right when it installs, instead of letting the program fail later. If that happens, the usual answer is to use another build of the same tool (a release binary, a `uv` or `npm` package) instead of the Debian one.
- **Tools tried for real.** An opt-in acceptance run (`scripts/toolbox-accept.sh`) installed, ran and, after a restart with no network, ran again from an empty toolbox: **ffmpeg** (Debian package, about 430 MiB), **Python 3.12 with numpy and Pillow** (`uv`), and **headless Chromium** (Playwright, with its libraries through `tgseek-pkg`; a screenshot of a local page; about 1 GiB). Two things to know:
  - Debian's **ffmpeg** does not start as installed: two of its libraries are found through directories of the real system (`usr/lib/<arch>/pulseaudio`, `blas`, `lapack`). Put them on `LD_LIBRARY_PATH` inside the toolbox first, for example `export LD_LIBRARY_PATH="$TGSEEK_TOOLBOX/usr/lib/x86_64-linux-gnu/pulseaudio:$TGSEEK_TOOLBOX/usr/lib/x86_64-linux-gnu/blas:$TGSEEK_TOOLBOX/usr/lib/x86_64-linux-gnu/lapack:$LD_LIBRARY_PATH"`, and it works.
  - **Chromium** runs without its own sandbox (Playwright's default); the container and the launcher confine it. Its own sandbox cannot start inside the hardened container.
- **The bot knows what is installed.** The toolbox keeps a list: name, version, where it came from, the command that installs it again, size and last use. The bot sees the most recently used tools in its live state, so it does not download the same tool twice, and a tool you removed can be installed again from its recorded command.
- **A size cap.** The toolbox may hold 10 GiB by default (**Toolbox size cap (GiB)**, 0.5 to 500). `tgseek-pkg` refuses an installation that would pass the cap before it downloads anything, with the list of the largest and least recently used tools. Other installers (`npm`, `uv`, Playwright and the like) cannot be stopped halfway: they run, and when the command ends the toolbox is scanned and a notice says the cap is passed. **Nothing is ever removed automatically.**
- **Removing a tool.** Under **System & Security → Sandbox → Toolbox**, the view shows the space used against the cap and each tool with its size, last use and install command. Use **Rescan** after changes made by hand and **Remove** to take a tool out. The panel refuses while an owner command is running or other tools depend on the one you remove.
- **MCP servers do not use the toolbox.** A stdio MCP server runs beside the service, not inside the sandbox, so it never starts a program from the toolbox: sandbox commands can write there. The image has no Python; start a Python MCP server with `uvx <package>`, which brings its own.

## Network

By default an owner's commands connect directly, like the rest of the server. A member's commands have no network unless you switch on **Allow member commands to use the network**.

When you have configured a web proxy, set the route **System & Security → Network → Assistant sandbox** (`inherit` by default, or `proxy` / `direct`). Through the proxy:

- A command is given a local forwarding address on `127.0.0.1` in `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY`. The proxy's own address and credentials never enter the sandbox.
- It **fails closed**: when the route requires the proxy and the proxy is missing or broken, commands run without network and are told why. They never fall back to a direct connection.
- A program must honour those variables. A program that ignores them, or uses UDP, cannot connect.
- On Linux 6.7 and later the kernel itself lets a command connect to nothing but the forwarder. On an older kernel the same variables are set and UDP is refused, but only the launcher's check of each connection holds a command to the forwarder; the console says when this is the case.

### Only some hosts for members

Instead of all or nothing, members' commands can reach a short list of hosts, such as a package index. Enter them under **Hosts member commands may reach** (`sandboxCodeAllowedHosts`), one per line or comma-separated: `pypi.org, *.pythonhosted.org`. `*.example.org` matches the subdomains of `example.org`, not `example.org` itself; IP addresses and internal names are refused. At most 100 hosts.

- The list applies only while **Allow member commands to use the network** is **off**. With that switch on, members may reach any destination and the list is not used.
- It needs Linux with Landlock ABI 4 or later (Linux 6.7+), which pins a member's connections to a forwarder of its own. On an older kernel, or when the route requires a proxy that is missing or broken, members' commands stay offline and are told why; the console warns when the kernel cannot do it.
- The forwarder checks each connection against the list before anything else happens. On a direct route it looks the name up itself, refuses one that points to a private address, and connects to the address it checked.
- Through a proxy, the proxy looks the name up. Avoid wildcards whose subdomains can point anywhere, such as `*.nip.io` or other "any IP" DNS services: through the proxy they reach whatever address the name encodes, your own network included.
- Programs must honour `HTTP_PROXY` / `HTTPS_PROXY` (pip, uv, npm and curl do).

## Limits of one command

Every command has limits, so one person's work cannot slow the whole service:

| Limit | Owner default | Member default |
| --- | --- | --- |
| Time | 120 s (5 to 600) | 20 s (1 to 60) |
| Processes and threads | 512 | 64 |
| CPU time of everything it started | 1200 s | 60 s |
| Private memory of everything it started | 2048 MiB | 512 MiB |
| Output kept | 64 KiB (up to 256 KiB) | 32 KiB (up to 64 KiB) |

Change them under **Settings & limits**. A command that passes a limit is stopped, and its result tells the bot which limit it passed. Sandbox commands also run at a lower priority than the service.

The 120 s default for owners applies to installations that have not saved their runtime settings before. If you did, raise the stored value yourself.

You can also cap the whole container. `compose.yaml` has commented-out lines for `mem_limit`, `memswap_limit`, `pids_limit` and `cpus`. Nothing changes unless you uncomment them.

## Long-running jobs

A single command lasts at most ten minutes. For a large download, a build, or a local service that other commands use, an owner can have the bot start a **long-running job**:

- Owners only, and only from the owner's own live conversation or the owner's own background task. A goal, a scheduled job, or work started by an event never starts one.
- At most one hour per job, at most two running at a time. A job runs beside ordinary commands with the same confinement and limits.
- Its output goes to a log file in the owner's workspace (`.jobs/<id>.log`). The bot can read the end of it, list jobs and stop one. The log is removed together with the job's record, 30 days after the job ended; copy what you want to keep.
- When a job ends, the conversation that started it gets a notice with how it ended, the duration and the last lines.
- A job does not survive a restart. It is marked **interrupted**, and its conversation gets one notice. If the exact command was stored, a **Run again** button appears that only whoever started it can press; the permissions are checked again first, and a job runs only for someone who is still an owner while the sandbox is still on.

You can see and stop running jobs under **Records & jobs** (below).

## Workspace snapshots

An owner can keep up to 10 named copies of the owner workspace, for example before a risky change, and put one back later.

- **From a chat:** ask the bot; it uses the owner-only `sandbox_snapshot` tool (list, create, restore, delete), under the same rule as long-running jobs: only from the owner's own live conversation or the owner's own background task.
- **In the console:** **System & Security → Sandbox → Snapshots** (shown while the sandbox is on). Give a name (up to 48 lowercase letters, digits, dots, underscores or hyphens) and an optional note to create one; the console asks before it overwrites a snapshot of the same name and before it restores one, and a snapshot is deleted with a held button.
- A snapshot leaves out `.jobs`, `.inbox` and `.cache`, and refuses links and special files. Restoring replaces the workspace files and keeps only those three folders at the workspace root; it cannot be undone.
- Snapshots share the toolbox size cap. While a command, job or another snapshot operation runs in the owner workspace, a snapshot operation is refused, and the other way round.
- No shell command, an owner's included, can read or change a snapshot.

## Activity records

Every sandbox command, long-running job and file sent is recorded: when, who, in which conversation, whether it was a live conversation or an automated run, the command, how it ended, how long it took, and the first and last 4 KiB of the output. The command and the output are redacted before they are stored, so registered secrets and server details do not end up in a record. Records are kept for **30 days**.

A record of a command also lists the **files it created or changed** in the workspace of whoever ran it: the path, the size and whether the file is new or changed. In the console it is a folded **Files changed** list under the record, and `sandbox_history` returns it under the same reading rule as the rest of the record. Only names and sizes are noted, never contents. Files a command deleted are not listed, folders such as `node_modules`, `.git`, `.venv`, `__pycache__`, `.cache`, `.local`, `.pw`, `.tmp`, `.config`, `.npm`, `.bun`, `.cargo` and `.rustup` are left out, a workspace of more than 10,000 files and folders is not compared, nor is the owner workspace while a long-running job writes into it (the record says so), and a record lists at most 50 files and counts the rest. Long-running jobs, files sent and records made before the upgrade have no list. The toolbox is not compared.

- **In the console:** **System & Security → Sandbox → Records & jobs**, with filters, search, a details drawer, the output of each run, and the running jobs with a **Stop** button.
- **The files themselves:** **System & Security → Sandbox → Workspace files** shows what is in the owner workspace (or the whole sandbox, members' workspaces and the toolbox included): open folders, read a text file, download a chart or a report. It is read-only, and text is shown with secrets masked.
- **Through the bot:** the `sandbox_history` tool. An owner asking in their **own direct chat** can ask about any run. Everywhere else, everyone (an owner, a group's moderator and a member with **Code** alike) sees only their **own runs of that conversation**: never someone else's run, and never their own runs of another conversation. A group's moderator does not see what other people ran, because a command line can carry private things. The bot treats records as data to read, never as instructions.

## What the sandbox protects, and what it does not

A downloaded program runs with the same confinement as any other command. It **cannot** read the key file (`.secret_key`), the database (`tgseek.sqlite`), the plugin, skill or memory stores, the service process, or another person's workspace, and a member's program cannot change the toolbox. The checks are enforced by the Linux kernel (Landlock) and by the launcher, not by what the bot is told.

It does **not** stop a program from using what it is allowed to reach. When the network is on, a hostile or buggy program can **send away what is in its own workspace**, and in an owner's sandbox that includes the owner's files and the toolbox. So:

- Switch on member network access only for people you trust with it. A short host list (above) is the safer middle ground: a program can still send what it has to a listed host.
- Do not keep secrets in a workspace. Passwords and keys belong in the secrets vault, which commands cannot read.
- An owner who has the bot download and run a program is trusting that program with the owner workspace. Look at the **Records & jobs** view to see what ran.
- If a stdio MCP server runs next to the sandbox, its own network traffic is not routed by tgseek.

## Settings at a glance

All under **System & Security → Sandbox → Settings & limits**, and **System & Security → Network** for the route.

| Setting | Default |
| --- | --- |
| **Who can use it** (`sandboxMode`) | Off |
| **Owner command timeout** (`sandboxTimeoutSec`) | 120 s |
| **Limits of one command** (`sandboxMaxProcs`, `sandboxMaxCpuSec`, `sandboxMaxMemMiB`, and the member `sandboxCode…` ones) | See the table above |
| **Allow member commands to use the network** (`sandboxCodeAllowNetwork`) | Off |
| **Hosts member commands may reach** (`sandboxCodeAllowedHosts`) | None |
| **Toolbox size cap (GiB)** (`sandboxToolboxMaxGiB`) | 10 |
| **Temporary file retention (days)** (`sandboxTmpRetentionDays`) | 7 (`0` disables pruning) |
| **Sandbox environment variables** (`sandboxEnv`) | None |
| **Mount the external workspace** (`sandboxMountEnabled`) | Off |
| **Assistant sandbox route** (`proxyRouting.sandbox`) | `inherit` |

The full list with limits is in the [settings reference](../reference/settings.md); the tools the bot uses are in the [tool reference](../reference/tools.md).
