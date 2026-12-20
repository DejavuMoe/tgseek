# Roadmap & Progress

English | [简体中文](zh-CN/roadmap.md)

> **Current baseline**: `v0.6.37` released on `master`, schema `v16` (`tgseek.sqlite`, provider and model capabilities, probe history and media sessions). `@tgseek/sdk` and `create-tgseek-plugin` are at `2.8.0` (§4.1). The official plugins live in [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins); its `marketplace.json` lists their versions.
>
> **Checks every release passes**: `pnpm run build:ui` · `pnpm run typecheck` · `pnpm test` · `pnpm run build` · `pnpm run test:ui-e2e` · `pnpm run smoke` · `pnpm run docs:check` · `pnpm run release:check` · in `plugins/`: `bun test` and `build-plugins.ts --check`.
>
> **This document holds the plan only.** What shipped is in [CHANGELOG.md](../CHANGELOG.md), and how it works is in [spec.md](spec.md). Item and decision ids of earlier plans (`M1` – `M24`, `E1` – `E19`, `CV-`, `ME-`, `KB-`, `LE-`, `SR-`, `OB-`, `PR-`, `PL-`, `MG-`, `AD-0` – `AD-5`, `FX-`) are defined in the roadmap as it was at the tag `v0.6.5` (`git show v0.6.5:docs/roadmap.md`).

---

## 1. `v0.6.6` — A Working Computer and a Closed Learning Loop

> **Status**: shipped on 2026-12-13 as `v0.6.6`. Scope and product decisions were taken with the maintainer on 2026-12-12 (§1.3).

tgseek is a self-hosted personal assistant that learns and evolves with use; conversations and memory are isolated per person and per conversation (D2). `v0.6.0` – `v0.6.5` gave it a session transcript, layered memory, a knowledge base, a learning loop, streaming, search, the plugin SDK and a model gateway. Three things still hold it back in daily use:

1. **The sandbox is not a usable computer.** A downloaded program cannot be made executable, many installers fail, a browser does not start, downloads ignore the configured proxy, nothing keeps running after a command, and the agent does not know what it installed last time.
2. **What it learns stays words.** A skill is one `SKILL.md`, so a script that worked is written again next time. Goals, scheduled jobs and background tasks teach nothing, and nothing shows whether a lesson helped.
3. **The documents carry more history than plan**, and they disagree about what tgseek is.

`v0.6.6` fixes the causes, not single programs. ffmpeg, Python and headless Chromium are the examples the maintainer named; the test for every sandbox item is that an ordinary tool nobody planned for works the same way.

### 1.1 Problems this milestone solves

Every row was read in the `v0.6.5` source. The sandbox rows were not reproduced in a running container yet; SB-0 does that first.

| # | What the user sees | Cause in the code | Fixed by |
| --- | --- | --- | --- |
| 1 | `chmod +x` fails on a downloaded program; `pip` and `npm` fail on packages that install an executable; unpacking an archive reports errors; `touch` and `cp -p` fail. | The launcher's syscall filter refuses every change of mode, owner and timestamp (`src/sandbox/exec-linux.c`). The sandbox runs as the same user as the service, and Landlock does not cover these calls, so they were closed for every path. | SB-1 |
| 2 | Browsers, daemons and many test runners do not start. | `setsid` and `setpgid` are refused, because the runner ends a command by killing its process group. | SB-2 |
| 3 | CPU and memory cannot be read; Python multiprocessing fails; `/dev/stdout` and process substitution fail; fonts and MIME types are missing. | Landlock allows a short list of system paths. Of `/proc` only `/proc/self/maps` of the first process; no `/dev/shm`, `/dev/fd`, `/etc/fonts`. | SB-3 |
| 4 | An installed tool is found only by its full path. | `PATH` is fixed to `/usr/local/bin:/usr/bin:/bin` (`childEnv` in `src/sandbox/runner.ts`). | SB-4, TB-1 |
| 5 | Downloads time out or cannot connect where a proxy is needed. | The sandbox strips proxy variables and connects directly; the `ProxyRouter` is not asked. | SB-5 |
| 6 | A downloaded program reports a missing `.so`. | The image is `debian:13-slim` without the libraries such programs need; there is no root and the root file system is read-only, so `apt` cannot install them. | TB-2 |
| 7 | A large download does not finish; a service cannot be started and then used. | Every `sandbox_exec` is one command with a time limit of at most 600 s (30 s by default), without input, and everything it started is killed when it ends. | SB-7 |
| 8 | A member with `code` cannot install even Python. | A member's workspace holds at most 50 MiB, and tools are installed per workspace. | TB-1 |
| 9 | The agent downloads the same tool again, or tries again what failed last week. | Nothing records what is installed, and nothing lists what ran in the sandbox. | TB-3, SB-8 |
| 10 | One member's command can make the whole service slow. | A command has no limit on memory, CPU time or processes; only a member's file size is capped. | SB-6 |
| 11 | A background task is gone after a restart or an upgrade, without a word. | `BackgroundTaskManager` keeps tasks in memory only (`src/agent/background.ts`). | DT-1 |
| 12 | A script the agent wrote and used is written again next time. | A skill is one `SKILL.md` file of text (`src/skills/manager.ts`); the skills directory is closed to the sandbox. | SK-1 – SK-3 |
| 13 | It does not remember by itself that it did this task before. | An episode reaches the model only when the model calls `session_search`; episodes and lessons are found by matching words, not meaning. | RM-1, RM-2 |
| 14 | Goals, scheduled jobs and background tasks never make it better. | `reachFor` returns nothing for the `autonomous` origin (`src/learning/safety.ts`); such runs write no `turn_outcomes`, and a skill they read is not counted. | LN-1 |
| 15 | Nobody can tell whether a lesson helped. | A lesson's confidence moves by 0.1 on a correction or on praise; nothing shows how often it was carried and what followed. | LN-2 |
| 16 | A member cannot see what the bot learned about them here. | The command router knows `/help`, `/me` and `/forget`; `/learned` was never built. | LN-3 |
| 17 | Reflection misses what really happened in a turn. | It reads one line of at most 400 characters per trace, never the episode or the transcript. | LN-4 |

### 1.2 Scope and non-goals

- **In scope** (D4): everything in §1.4, as one milestone with one additive migration (`v11`): the documentation cleanup, the sandbox and its toolbox, skills with scripts, recall, learning from autonomous work, and background tasks that are not lost silently.
- **Not in `v0.6.6`** (§2.1): the approval gate and what waits for it (a member's request passed to a moderator, write HTTP for plugins), agent profiles and handoff, resuming a turn in the middle after a restart, routines, a sandbox that is root in its own system (D7).
- **Not a direction**: regression cases for learning with an `eval:learning` run (D21); a knowledge graph of entities and relations (cost and error rate are out of proportion at this scale); a browser as a second container or inside the image (D6); a social group bot.
- **Unchanged**: the image gains no program (D6), `compose.yaml` keeps its hardening (non-root, read-only root, `cap_drop: ALL`, `no-new-privileges`), three runtime dependencies, no native addon besides the existing sandbox launcher, additive migrations. Groups, moderation, join verification and RBAC keep working and keep being maintained; they are not the headline (D2).

### 1.3 Decision log

**D** = decided by the maintainer on 2026-12-12. **P** = engineering proposal chosen for this plan; change it when evidence says otherwise.

| # | Topic | Decision | Reason |
| --- | --- | --- | --- |
| D1 | Documents | One current roadmap. The records of shipped milestones, the `v0.5.x` record, the release table and `docs/archive/` are removed. History lives in the changelog and in git. | About four fifths of the roadmap was history, and parts of it had gone stale. |
| D2 | Positioning | "A self-hosted personal assistant that learns and evolves with use; conversations and memory are isolated per person and per conversation." Used in `README*.md`, `AGENTS.md` §1 and `docs/spec.md` §1.1. | The documents said three different things. |
| D3 | Prompt scorecard | The `pnpm run eval:prompts` scorecard is no longer a release gate. The script stays as an optional tool. | It was waived for six releases; a gate that is always waived is worse than none. |
| D4 | Scope | Everything agreed on 2026-12-12 ships in `v0.6.6`. | One milestone, one migration. |
| D5 | Learning from autonomous work | A goal run, a scheduled agent job and a background task may teach, under the authority of whoever created them, checked again when the item is learned. A run started by an event (text of other members, a webhook) still teaches nothing. The evidence is the run's own outcome, never text it read. Every item waits for confirmation. | Most multi-step work happens there, and nobody watches it, so nothing takes effect without a person. |
| D6 | Sandbox principle | The sandbox behaves like an ordinary user's machine: download a tool, run it, keep it. No program is added to the image and no second container is added. A browser is downloaded and run the same way as any other tool. This closes the earlier open choice between a sidecar container and MCP only. | Every program built into the image, and every special case, covers one tool; the next one fails again. |
| D7 | System libraries | Installed without root into the toolbox (Debian packages unpacked there, next to `uv`, `npm` and release binaries). A sandbox that is root in its own system is not built now; the design leaves room for it. | It keeps the container hardening unchanged. What it cannot run is collected first, then the other option is weighed. |
| D8 | Who installs | Only an owner installs into the toolbox. A member with `code` uses it read-only. | A member's workspace is small on purpose, and a shared tool must not be changed by a member. |
| D9 | Toolbox size | A total cap, 10 GiB by default and adjustable. The console shows the use per tool and removes a tool on request. | A disk that fills up stops the service. |
| D10 | Sandbox records | Every command, long-running job and file sent from the sandbox is recorded. The console lists the records, and an owner can ask the agent about them. | The operator must be able to see what ran on their server, and so must the agent. |
| D11 | Skill scripts | A skill may carry script files. Only an owner creates or changes them. Anyone who may use the sandbox and for whom the skill is on may run them; they are read-only there. | A script is the part of a skill that saves the most work. A script grants nothing: it runs under the caller's own sandbox limits. |
| D12 | Long-running jobs | Owner only: at most one hour per job, two at a time, with a notice in the chat when a job ends. | Enough for a large download or a build, and small enough to watch. |
| D13 | Confirming what an autonomous run proposes | An owner's runs: the owner confirms in chat. A moderator's or a member's runs: listed for the operator under **Learning** in the console, with no chat notice. | A learning notice must not carry a member's text into an owner's chat. |
| D14 | Keeping sandbox records | 30 days; the first and the last 4 KiB of a command's output. | Enough to see what happened, small enough to keep for every command. |
| D15 | Reading sandbox records | Owners, and each person their own runs. A group's moderator does not see other people's runs. | A command line can carry private things; the server belongs to its owner. |
| D16 | Starting a long-running job | From an owner's live turn or the owner's background task. Not from a goal or a scheduled job. | A job that nobody asked for just now should not start by itself. |
| D17 | Shared memory | Opened for owners only in this version; a member's program gets none. | Every process of the same user can see it, so members would see each other's. |
| D18 | Resource limits | The defaults are measured in SB-0. `compose.yaml` gains container-wide limits as commented-out lines; no deployment has to change. | A default that is guessed either starves ordinary tools or protects nothing. |
| D19 | `/learned` | Read only, with a pointer to `/forget me`. Undo stays with the owner. | One place decides what is unlearned. |
| D20 | Time limit of one command | 120 s by default for owners (30 s before); members unchanged. | A download or an installation rarely fits into 30 s. |
| D21 | Regression cases for learning | Not built: no `eval:learning`, no saved cases. The record per lesson (LN-2) is the measurement. | Decided together with D3. |
| P1 | Mode and timestamp changes | The launcher serves them for the command, and only for a path inside the caller's writable directories; set-user-id and set-group-id bits are dropped and a change of owner stays refused. | The reason for the blanket refusal (the service's own files) stays covered, also for programs that do not use the C library. |
| P2 | Ending a command | The launcher adopts every process the command leaves behind and ends them all, instead of relying on the process group. | Needed before `setsid` can be allowed. |
| P3 | Sandbox egress | A new routing domain `sandbox` (`inherit`, `proxy`, `direct`). With a proxy in use, the command gets a local address that forwards through `ProxyRouter`; the proxy's own address and credentials never enter the sandbox. | Same rule as every other egress of the service. |
| P4 | Resource limits | Per command: a cap on processes, on CPU time and on the memory of everything it started, and a lower scheduling priority than the service. Defaults differ for owners and members. | No control group is available inside the hardened container, so the launcher watches the command itself. |
| P5 | Episode and lesson search | Embeddings beside the existing word index, merged by rank as for memories; without an `embedding` slot the word index alone is used. | The code path exists for memories; no new dependency. |
| P6 | Restart and background tasks | A task is stored; one that was running when the service stopped is marked as interrupted, and its chat gets one notice with a button to run it again. Nothing resumes in the middle. | Resuming a turn needs the persisted turn state planned for `v0.7`. |

### 1.4 Work packages

The order is the order of work. Each package is one or more pull requests; DA-1 is this document.

#### Documentation cleanup

- [x] **DA-1 · One roadmap** (D1, D3): this rewrite, in both languages. The release checklist (§4) keeps its numbering, because the CI messages and `AGENTS.md` cite it.
- [x] **DA-2 · Remove `docs/archive/`** in both languages, and the mention of it in `AGENTS.md`.
- [x] **DA-3 · One positioning** (D2): the first lines of `README.md` and `README.zh-CN.md`, `AGENTS.md` §1, `docs/spec.md` §1.1, `docs/README.md` and the image label in the `Dockerfile` say the same thing.
- [x] **DA-4 · README truth pass**: seven platforms in the opening line (it names five); the upgrade paragraph that still speaks of `v0.4.x` / `v0.5.x`; the sentence about which end-to-end tests `pnpm test` runs; the two `v0.6.5` bullets that sit above the highlights table.
- [x] **DA-5 · `AGENTS.md` tidy**, wording only, no rule weakened: the rows appended at the end of the repository map go into the rows of their directories; the two bullets on self-service in invariant 3 become one; the marketplace block moves out from between the heading of §3 and its first sentence. This touches §3, so it gets an independent review.
- [x] **DA-6 · Specification and hub**: `docs/spec.md` §14 lists `test/e2e-v065.test.ts`; `docs/README.md` describes the roadmap as it is now and names the models page in the guide summary.
- [x] **DA-7 · `docs/manual-test.md` §9f** in the form of the other sections (exact prompts, expected results); the list of end-to-end tests in its introduction is completed.
- [x] **DA-8 · Comments that cite retired ids**: the source files and tests that name an item of an earlier plan (`E3`, `CV-1`, …) say what they mean in words, or name the section of the specification.
- [x] **DA-9 · Guide pages for this milestone**: a page on the sandbox and its toolbox, and a page on automation (goals, scheduled jobs, background tasks); the learning page gains D5; both languages.
- [x] **DA-10 · `pnpm run docs:check`** stays green after every step. No check is weakened.

#### Fixes found while planning

- [x] **HY-1 · Early reflection counts only evidence that can teach.** `pendingSignals` (`src/db/repo/traces.ts`) counts a plugin's report and an event run's tool error towards the three signals that start a pass which then finds nothing to read.
- [x] **HY-2 · Remove `CuratedNotes.lessonsTail()`** (`src/memory/notes.ts`), which nothing calls, and correct the file header that says the tail of `LESSONS.md` is injected.
- [x] **HY-3 · A character budget for injected memories.** A turn injects up to 28 memory lines by count only.
- [x] **HY-4 · The `python3` launcher of stdio MCP servers.** The allowlist names it and the image does not have it: resolve it through the toolbox (TB-1) or say so where the server is configured.

#### Sandbox: an ordinary machine

- [x] **SB-0 · Reproduce first.** A test that runs inside the image (extending `scripts/smoke.sh`, or a test of its own) with one case per row 1 – 8 of §1.1. Each case fails before its fix and passes after. It runs against local fixtures and needs no internet.
- [x] **SB-1 · Modes and timestamps** (P1). `chmod`, `fchmodat`, `utimensat` and their relatives work on paths inside the workspace, the owner's toolbox and the owner's `/workspace` mount, and nowhere else.
  - **Done when**: download, `chmod +x`, run; unpacking an archive that carries modes; a Python package and an npm package that install an executable; `touch` and `cp -p`. A mode change on a file of `DATA_DIR` outside those directories fails, for an owner and for a member.
- [x] **SB-2 · Sessions and process groups** (P2). `setsid` and `setpgid` are allowed. When a command ends or runs out of time, nothing it started is left, also when a program detached itself.
  - **Done when**: a program that starts a detached child works, and no process of it exists one second after the command ended.
- [x] **SB-3 · What a program may see.** Read access to the process information of the sandbox's own processes, to the CPU description, to shared memory, to `/dev/fd`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`, `/dev/zero` and `/dev/full`, and to the missing entries of `/etc` (fonts, MIME types, protocols and services, the package manager's configuration).
  - A test proves for every kernel interface version the launcher supports that a command cannot read anything of the service process (its environment, memory, open files, working directory), the key file or the database. Where a kernel cannot guarantee it, the path stays closed on that kernel and the runtime snapshot says what is missing.
  - Shared memory is visible to every process of the same user, so it is opened for owners only; a member's program gets none (D17).
- [x] **SB-4 · Environment.** The toolbox directories are on `PATH` and on the library and font search paths (TB-1). Installers run without questions (non-interactive defaults). The operator may set environment variables for the sandbox in the console (package mirrors, for example); a value that carries a registered secret is refused.
- [x] **SB-5 · Egress through the proxy router** (P3). Routing domain `sandbox`, `inherit` by default. With a proxy in use the sandbox fails closed: on a kernel with Landlock network rules a command can connect only to the local forwarder; on an older kernel the same variables are set and UDP is refused, but only the launcher's check of each connection holds a command to the forwarder (the kernel cannot pin the port), and the console and the snapshot say so. A member stays offline unless `sandboxCodeAllowNetwork` is on, as today.
- [x] **SB-6 · Resource limits** (P4, D18). Settings for owners and for members, with defaults measured in SB-0 that leave the service responsive. A command that passes a limit is ended, and its result says which limit. `compose.yaml` gains container-wide limits as commented-out lines, recorded under Configuration Changes in both changelogs.
- [x] **SB-7 · Long-running jobs and time limits** (D12, D16, D20). A job is started with a title and a time limit of at most one hour; its output goes to a file in the workspace; the agent can read the end of the output, list jobs and stop one. At most two run at a time. When a job ends the chat that started it gets a notice with the exit status and the last lines. A job does not survive a restart: it is recorded as interrupted (DT-1).
  - Owner only, from a live turn or from the owner's background task; never from a goal or a scheduled job (D16).
  - The default time limit of a single command becomes 120 s for owners; members keep theirs (D20).
- [x] **SB-8 · Records** (D10, D14, D15; schema `v11`: `sandbox_runs`). One row per command, job and file sent: when, who, in which conversation, whether in a live turn or an autonomous run, the command (redacted and bounded), the exit status, the duration, and the first and last part of the output (redacted and bounded).
  - Console: **Sandbox → Activity** with filters, the running jobs with a stop button, and the toolbox (TB-4).
  - Tool `sandbox_history`: an owner asks about any run, and gets other people's runs only in the owner's own direct chat; a member with `code` gets their own runs of that conversation. Records are data for the agent, not instructions.
  - Kept for 30 days, with the first and the last 4 KiB of the output (D14). A group's moderator does not see other people's runs (D15).

#### Toolbox: tools on demand

- [x] **TB-1 · A persistent toolbox** (D6, D8). One directory under `<DATA_DIR>/sandbox/` that keeps what was installed: programs, language runtimes, unpacked system packages, browsers, fonts. An owner's commands write to it; a member's commands read and execute it. Each installer is pointed at it through its own settings (`uv`, `npm`, a browser download), so that an ordinary install command puts things there.
- [x] **TB-2 · System packages without root** (D7). A helper on `PATH` resolves a Debian package with its dependencies, checks the archive signatures as `apt` does, and unpacks it into the toolbox; no maintainer script runs. A package that needs a fixed system path or a post-install step may not work, and the helper says so instead of failing later.
- [x] **TB-3 · The agent knows what is installed.** A manifest (name, version, where it came from, the commands that installed it, size, last use), written by the helper and completed by a scan. The runtime snapshot carries a bounded list for callers who may use the sandbox. A tool removed to make room can be installed again from its recorded commands.
- [x] **TB-4 · Size and cleanup** (D9). Setting for the total cap (10 GiB by default); an installation that would pass it is refused with the list of the largest and least used tools. The console shows the use per tool and removes one on request. Nothing is removed automatically.
- [x] **TB-5 · Proof with real tools**, as an opt-in acceptance run that needs the internet (not in CI): in an empty toolbox the agent installs and uses ffmpeg, a Python with a package that carries native code, and headless Chromium (a screenshot of a page); after a restart all three work without a download. The run ends with a list of what did not work, which decides D7's open half.
  - **Run on 2026-12-12** with `bash scripts/toolbox-accept.sh` (`scripts/toolbox-accept/driver.ts`): the hardened container of `compose.yaml` on Docker Desktop (WSL2, Linux `6.x`, x86_64), an empty toolbox, the owner sandbox, the real launcher. It then recreates the container on the same `/data` volume with **no network interface** and uses all three again. Result: **ffmpeg, Python and Chromium all installed, ran and ran again after the restart without a download**; a Chromium-only run from an empty toolbox passes too. Nothing needed root.
  - **ffmpeg** (`tgseek-pkg install ffmpeg`, Debian 13): 184 packages, about 430 MiB unpacked, 30–50 s. **It does not start as installed**, for two reasons that are not a missing package: `libpulse.so.0` finds `libpulsecommon-17.0.so` through an absolute `RUNPATH` (`/usr/lib/<arch>/pulseaudio`, the image's directory), and `libblas.so.3` / `liblapack.so.3` exist only behind `update-alternatives` links (`usr/lib/<arch>/blas`, `…/lapack`), which no post-install step creates. With those three directories on `LD_LIBRARY_PATH` (the run's workaround) a 1 s WAV is written and probed and a 1 s H.264 MP4 is encoded. `tgseek-pkg` warned only about skipped dpkg triggers, not about these two cases.
  - **Python**: `uv python install 3.12` (CPython 3.12.16, 3–30 s), a `uv venv` in the toolbox and `uv pip install numpy pillow` (wheels with native code, 2–5 s) work; an `import` of both and a matrix product and a Pillow resize pass. `uv run --offline --with pillow` also works after the restart, from the `uv` cache, which lives in the owner workspace (`.cache`, about 130 MiB), not in the toolbox: clearing the owner workspace drops that cache, not the venv.
  - **Headless Chromium** (`npm install -g playwright`, `playwright install chromium`, then the libraries through `tgseek-pkg install`: Playwright's Debian 13 list of 21 packages): the download takes 75–220 s (about 340 MiB); with the libraries from an empty toolbox it takes 14 s more, and `ldd` finds every library of both Chromium binaries. A PNG screenshot of a page served on `127.0.0.1` works with Playwright's defaults, which pass `--no-sandbox`. **Chromium's own sandbox does not start** (`chromiumSandbox: true` → "Chromium sandboxing failed"): expected in the hardened container, and the container and the launcher are the sandbox here.
  - **Size**: the three together 1.3 GiB in the toolbox (browsers 719 MiB, Debian packages 421 MiB, `uv` 99 MiB, the venv 76 MiB); Chromium alone 960 MiB.
  - **For D7 (§2.1)**: no case needed root. The two failures were library lookups, and an environment change fixes them; they point at two small follow-ups, not at a root sandbox (§2.1).

#### Skills with scripts

- [x] **SK-1 · Files in a skill** (D11; schema `v11`). A skill is `SKILL.md` plus script files, with caps on their number and size. Revisions and rollback cover the files. `skill_create` and `skill_update` accept them from an owner; the learning lifecycle may propose them under the existing `learningMode`. A file passes the same screening as learned text, and one that carries a registered secret is refused.
- [x] **SK-2 · Running them.** The scripts of the skills that are on for the trusted conversation are visible in the sandbox at a fixed path, read-only, for a caller who may use the sandbox. `skill_read` lists them. Invariant 3 holds: a script is a file; it runs under the caller's own sandbox limits and grants no tool, capability or scope. A plugin's bundled skill stays text only in this version.
- [x] **SK-3 · Drafting.** When the turn a skill draft comes from wrote and ran a script, the draft carries that script.

#### Recall

- [x] **RM-1 · Earlier work comes to mind.** When a request resembles earlier work of the same caller in the same conversation, the turn carries at most two one-line notes (date, title, how it ended) and the hint that `session_search` has the details. The privacy rule of episodes is unchanged: only the caller's own records, and only while the caller still holds the authority the work ran under.
- [x] **RM-2 · Search by meaning** (P5; schema `v11`) for episodes and lessons.

#### Learning

- [x] **LN-1 · Autonomous work teaches** (D5).
  - A goal run, an agent job and a background task write an outcome like a turn does, with the creator and the kind of run; a skill they read is counted.
  - The reach of what such a run may teach is the creator's reach (`reachFor`), and the creator's role is checked again when the item is learned. A run started by an event stays `untrusted`.
  - Evidence is the run's own record: what it was asked, which tools it called, what failed and what worked. Text it read stays untrusted and is screened out as today.
  - Every proposal waits for confirmation, whatever the learning mode of its kind; the setting can also switch this off. An owner's runs are confirmed by the owner in chat; a moderator's or a member's are listed for the operator under **Learning** in the console, with no chat notice (D13).
  - Inside the daily learning budget, in the ledger, and undone like every other learned item.
- [x] **LN-2 · A record per lesson.** How often it was carried, how often the turn that carried it was corrected or praised, when it was last used. Shown under **Learning → Lessons**, with a hint on lessons that are corrected often.
- [x] **LN-3 · `/learned`.** What the bot learned in this conversation about and for the caller; an owner sees the conversation's items. No model runs. It is read only and points to `/forget me`; undo stays with the owner (D19).
- [x] **LN-4 · Reflection reads what happened.** For the evidence of a group it reads the episodes and bounded excerpts of the transcript of those lanes, not one line per trace.

#### Background tasks that are not lost silently

- [x] **DT-1 · Stored tasks** (P6; schema `v11`). A background task and a sandbox job are rows with their steps. After a restart, one that was running is marked as interrupted; its chat gets one notice with a **Run again** button bound to whoever started it, whose capabilities are checked again. The console shows the history.

### 1.5 Contract changes to make when the work lands

- **`AGENTS.md` §1**: the identity follows D2.
- **`AGENTS.md` invariant 1**: the toolbox is part of `<DATA_DIR>/sandbox`; the launcher serves mode and timestamp changes inside the caller's writable directories; the image still carries no tool beyond today's.
- **`AGENTS.md` invariant 3**:
  - "an autonomous run … teach[es] nothing" becomes the rule of D5 (the creator's reach, checked again; event runs teach nothing; always confirmed);
  - a skill's scripts are files that run only in the sandbox under the caller's limits and grant nothing;
  - who may read sandbox records (SB-8).
- **`AGENTS.md` invariant 4**: schema `v11`.
- **`AGENTS.md` invariant 5**: sandbox egress is routed by `ProxyRouter` and fails closed with a proxy in use.
- **`AGENTS.md` repository map**, **`docs/spec.md`** (sandbox, skills, learning, data model, routing) and the specification version.
- **`README*.md`, `docs/manual-test.md`, both changelogs**, and `docs/reference/` through `pnpm run docs:gen` (new tools and settings).

### 1.6 Verification gates

`v0.6.6` ships only when:

- `pnpm run typecheck`, `pnpm test`, `pnpm run build`, `pnpm run test:ui-e2e` and `pnpm run smoke` pass, together with the real-process test `test/e2e-v066.test.ts` and the in-image sandbox test (SB-0);
- `pnpm run docs:check` and `pnpm run release:check` pass;
- the migration is additive and a `v0.6.5` database upgrades in the boot test;
- the changes to the sandbox launcher, to invariant 3 and to routing have an independent review (`AGENTS.md` §6);
- both languages of every touched document are updated, and §1.5 is applied.

`test/e2e-v066.test.ts` covers: a skill with a script that a second turn runs instead of writing it again; an earlier episode carried into a similar request and not into another caller's; a goal run whose proposal waits for the owner and reaches nothing before it is confirmed, and an event run that proposes nothing; a background task marked as interrupted after a restart, with its notice; a sandbox record found through `sandbox_history` by the owner and hidden from a member who did not run it; `/learned`.

### 1.7 Risks

| Risk | Mitigation |
| --- | --- |
| Opening the sandbox opens a way to the service's own files. | Each opening is scoped to the caller's directories in code (P1) and comes with a test that tries the service's files from inside (SB-1, SB-3); the launcher change is reviewed independently. |
| A downloaded program is hostile. | It runs under the same confinement as any command: no key file, no database, no other workspace. With the network on, it can send away what is in its own workspace; that boundary is unchanged, and the guide page says so. |
| A package unpacked without root does not run. | The helper says so (TB-2); TB-5 collected the cases (two library lookups, no need for root); the other option of D7 is not planned. |
| The toolbox fills the disk. | A cap, refusal with a list, removal in the console (TB-4). |
| An autonomous run learns something wrong, or is steered by what it read. | The creator's reach, checked again; event runs teach nothing; text it read is screened out; nothing takes effect without confirmation; the ledger with undo (LN-1). |
| A script in a skill is used to act for someone else. | It runs in the caller's own sandbox under the caller's limits (SK-2); only an owner writes one (D11). |
| Sandbox records keep something private. | Redacted and bounded when written; other people's runs are shown only to an owner, in the console or the owner's direct chat (SB-8). |
| One milestone carries too much. | The packages are ordered and separately mergeable; the migration is written once and extended while the milestone is unreleased. |

---

## 2. Beyond `v0.6.6`

The three provider and media phases are complete (§2.5). The next patches are planned in §2.6–§2.8. The longer-term direction is in §2.1–§2.3 and §2.9.

### 2.1 `v0.7` preview — Agent Teams, Approvals and Durable Turns

Not committed. The list records the direction.

- [ ] **Agent profiles**: an agent as a first-class entity (persona, model slots, tool and skill set, memory namespace, workspace). One conversation can host several; a channel instance maps to one agent or shares one.
- [ ] **Handoff and routing**: a `handoff(agent, brief)` tool, a router for messages that address nobody, and a shared thread with per-agent memory.
- [x] **Approval gate**: a tool policy of `ask` sends buttons to an approver and resumes the turn after the decision. It builds on `ActionTokenStore` and the persisted lanes of the session transcript.
  - **Done in `v0.6.22`** (`ApprovalService`, `src/agent/approvals.ts`): a request is a card with paired, persisted Approve / Decline action tokens (15 minutes, kept across a restart); pressing either revokes both, a request being decided cannot run twice, and the approver's live capabilities are checked again before anything runs. A platform without buttons gets no card and nothing runs. The action runs once with its frozen arguments and the card is edited with who decided and the redacted outcome; the turn that asked does not resume (that stays with **Durable turns**). First uses: MCP tools on a server's `askTools` list (spec §11) and member requests to moderators (AD-6). `v0.6.23` Open requests survive a restart in the list, and the console lists and cancels them (**Automation → Approvals**) and sets `askTools` per tool.
- [x] **Asking a moderator instead of a flat refusal** (earlier id: AD-6): a member's request for a withheld action becomes a request to the group's moderators with approve and decline buttons. The action then runs under the approver's authority, with the member's request recorded as its reason. First use of the approval gate.
- [ ] **Durable turns**: a suspended turn, a goal run and a background task resume where they stopped after a restart. `v0.6.6` only records the interruption (DT-1).
- [ ] **Write-capable connectors**: write HTTP for plugins, behind the approval gate; this is the planned change to "feature-plugin egress is read-only" (invariant 7). MCP write tools already work through the operator's allowlist; the gate adds a per-call question.
- [ ] **Routines**: jobs (six kinds), goals, follow-ups, playbooks and plugin intervals become one concept: a trigger, an instruction, an agent and a target conversation.
- [ ] **A sandbox that is root in its own system** (the open half of D7). TB-5 (§1.4) found no tool that needs it: ffmpeg, Python with native packages and headless Chromium all run without root. Only two library-lookup cases needed a workaround (a private `RUNPATH` directory and `update-alternatives` directories). Not planned; reopen only if a real tool needs root. It would need relaxed container security options in `compose.yaml` and depends on the host's kernel.
- [x] **Library directories of unpacked Debian packages** (TB-5) `v0.6.13` Unpacked Debian packages contribute private library directories to subsequent toolbox commands.
- [x] **Network by destination for members** `v0.6.23`: a member's sandbox may reach a list of hosts (package indexes, for example) instead of all or nothing (`sandboxCodeAllowedHosts`; needs Landlock ABI 4+, otherwise offline; spec §7.3).
- [ ] **Proactive feed**: agent-initiated suggestions and progress notes governed by a plain-language urgency preference.

### 2.2 Later stage — cross-platform clients as channel plugins

Not committed and not scheduled. A first-party client (web, desktop or mobile) talks to a tgseek server through a channel plugin, the same way a chat platform does. The core gains no client-specific code.

- [ ] **Client channel plugin**: a channel driver that serves the client over the existing channel ingress (`/ws/channel/<instanceId>`). A device signs in with the existing one-time pairing codes.
- [ ] **What the driver contract must carry by then**: streamed text and tool activity, attachments in both directions, the caller's own session list and transcript, and the learning ledger of the caller's conversations.
- [ ] **Clients**: built outside the core repository; which platforms come first is decided when this stage starts.

### 2.3 Long-term backlog

- [ ] **Additional official channel plugins**: DingTalk (钉钉), Matrix and LINE in `DejavuMoe/tgseek-plugins`.
- [ ] **Marketplace `template` packages**: standalone playbook template packages (manifest `kind` reserved in `schemaVersion: 2`).
- [ ] **Remote plugins over MCP**: roadmap-only until requested.
- [ ] **Documentation site**: a static site generated from `docs/guide/` and `docs/reference/`.
- [x] **Guide pages still missing** `v0.6.14` All six are written in both languages: persona and skills, MCP servers, moderation and join verification, the secrets vault with proxy and egress, voice, images and search by meaning (the multimodal slots), backup and upgrade.
- [ ] **Linking one person's identities across channel instances**: opt-in and verified by the person, so a profile can follow them between platforms.

### 2.4 `v0.6.7` proposal — Daily Use

> **Status**: proposed on 2026-12-14 from the maintainer's field report on `v0.6.6` and a comparison with other self-hosted assistants (Hermes Agent, OpenClaw). Items marked done shipped on 2026-12-15 as `v0.6.7`; the open ones are carried forward. The maintainer's decisions of 2026-12-15 are listed below; ids are `DU-`.

`v0.6.6` works, but daily use still stumbles over small things: the bot has to be addressed for what is plainly a request to it, a running answer cannot be stopped, a quota failure reads like an outage, and the console asks for too many confirmations in too many places. This milestone is about those, not about new subsystems.

**Decided by the maintainer on 2026-12-15**

1. **DU-60 · A command after a mention**: the SDK's inbound message gets an optional field in which a driver reports the text with a leading mention of the assistant removed; the core matches commands on that field only and no longer reads the mention out of the text. The six official channel plugins set it. `usage` joins the reserved command names in the same SDK version (DU-70).
2. **DU-61 · Curfew**: one lock record per group (which curfew holds it, which permissions to restore), kept in the jobs' existing state, no migration. On top of it: a failed unlock is tried again, and a curfew that still holds its group locked cannot be deleted.
3. **DU-62 · A one-time job interrupted by a restart** stays at most once: it is not run again on its own. Its creator gets the notice an interrupted background task gets, with **Run again** bound to them and their live capabilities checked when it is pressed (`TaskRecovery`).
4. **Schema v12 in `v0.6.7`**, one migration: the files a sandbox command created or changed (DU-51) and a settings column for goals (active hours, DU-21 and DU-69).
5. **Daily commands first**: `/new` (DU-10), `/retry` (DU-11), `/skill` (DU-13) and `/model` (DU-14), none of which needs the migration or the SDK change. A message while a turn runs (DU-12) and voice replies (DU-15) come after them, DU-12 with its own design and review of the transcript's privacy boundary.
6. **Console**: the menu in three groups (DU-40) and folded log lines (DU-43) first. Hold to delete (DU-41) waits until its interaction is agreed with the maintainer.

Also settled: a stopped `sandbox_exec` is recorded as `cancelled` (DU-63) and job logs without a task row are removed in the daily housekeeping (DU-64); both are plain fixes.

**Order of work**: the fixes that need no decision (DU-63, DU-64, DU-71 to DU-75) → the daily commands (5) → the SDK field and the plugins (1) → the curfew lock record (2) and the interrupted one-time job (3) → schema v12 with DU-51 and DU-21 (4) → the console (6). Every item is a branch and a pull request of its own; what touches §3 of `AGENTS.md` gets an independent review.

**Where the work stands (2026-12-15)**

Steps 1 and 2 of the order of work are done. Everything below is merged into `master` with green CI and an independent review. Nothing is released.

- Merged: DU-71 to DU-75 (#113), DU-63 and DU-64 (#114), `/new` (DU-10, #115), `/retry` (DU-11, #116), `/skill` (DU-13, #117), and `/model` (DU-14). The last commit of #117 (a request keeps its own lines, a suggestion of its review) was pushed after the review and was not reviewed again.
- The draft #106 (text-based mention stripping) is closed without merging: DU-60 replaced it.
- Since then: steps 2 and 3 of the next steps are done (the command names are reserved and a command after a mention is reported by the driver, SDK 2.2.1; five official channel plugins report it). DU-61 (the curfew lock record and unlock retry) and DU-62 (the interrupted one-time job) are done, and so is `/think` (the second half of DU-14). Schema v12 with DU-51 and the goal settings column (DU-69) is done; DU-21 (active hours) is done. Step 6, the console: DU-40 (the menu in three groups) and DU-43 (folded log lines) are done; DU-41 (hold to delete) is done after the maintainer named the reference.

What the reviews found and what was done about it:

- `/new` met a turn that was running across the cut: the stopped turn's earlier tool results were replayed, and a turn still being prepared could write a newer lane note from what it had read before. Fixed in #115 (`laneTurns` returns only events after the cut, `refreshLane`, `/new` waits for the turn it stopped).
- `/retry` lost the pictures, files and the replied-to message of the original request, so the model could have guessed them (a moderator's "mute him", say). Fixed in #116: such a request is not run again, the sender is asked to send it once more; a record made before requests were marked counts as such a request.

**Next steps, in order**

1. **`/model` and `/think` (DU-14): done.** An owner chooses, in their own direct chat, which of the configured models that chat answers with (`CommandRouter.model`): the `chat` slot's model, its backups and the `agent` and `fast` models of enabled providers, by number or by `<provider>/<model>`; `/model default` clears the choice. No probe call, budgets unchanged. `/think` is done too (`CommandRouter.think`): the reasoning effort of that chat, stored in the conversation's settings next to its model, so it needs no column and no migration.
2. **Reserve the new command names for plugins: done.** `learned`, `new`, `retry`, `skill`, `model` and `usage` are in `RESERVED_COMMANDS`, and `think` is reserved ahead of its command, together with the SDK field of DU-60 in one SDK version, 2.2.1 (DU-70). A plugin that declares one of them is refused by the manifest check.
3. **The SDK field for text after a leading mention (DU-60): done.** `InboundMessage.textAfterMention` and `commandTextOf` in the core; `channel-telegram` `2.4.2`, `channel-discord` `2.1.4`, `channel-slack` `2.1.2`, `channel-feishu` `2.1.2` and `channel-onebot` `2.0.2` set it from the platform's own mark (an entity, the mention markup, the mention record, the `at` segment). `channel-wecom` already removes the leading mention and `channel-weixin` has no group mentions, so five plugins changed, not six. The draft #106 is closed. Not tried on a live platform yet (DU-81).
4. **The curfew lock record (DU-61) and the interrupted one-time job (DU-62): done.**
5. **Schema v12: done** (DU-51 and the goal settings column, DU-69). The migration, DU-51 and DU-21 (active hours, in `goals.settings_json`) exist. The reasoning effort per conversation (`/think`) is not part of it: conversation settings are JSON in `chat_configs`.
6. **Console**: DU-40, DU-43 and DU-41 done.

Small things noticed on the way and not done (none blocks a release):

- [x] `v0.6.18` `/retry` after `/skill` keeps the note that names the skill, checked again when the turn starts (a skill switched off while the request waited is dropped with a notice), and `/retry` within five minutes counts as a sign that the earlier answer missed, without the rephrase test.
- `/new` in a direct chat with topics cuts the lane of the whole chat but the summary of the current topic only.
- [x] `v0.6.18` A member's sandbox command that ends over its disk quota is recorded in `sandbox_runs` with `limit/disk` and its real exit code.
- In learning mode `auto`, a skill the owner switched back on after an automatic retirement is retired again the next night while it keeps failing (found while reviewing #113).
- [x] `v0.6.18` A one-time job paused in the middle of its run and cut off by a restart is closed as interrupted at startup, so switching it on again answers `closed_missed` and only its creator's **Run again** repeats it. A notice of an interrupted one-time job that was moved, given to someone else or deleted carries no **Run again** button and says why.
- [x] `v0.6.14` A Claude model asked for adaptive thinking is sent no temperature, so a slot's reasoning effort and `/think` no longer make those turns fail.
- [x] In `v0.6.13` the conversation drawer sets the same reasoning effort as `/think`.
- [x] `v0.6.14` Tests drive `/skill` listing and invocation through the real `SkillManager` with SQLite and plugin scopes.
- DU-77 is done. Decided by the maintainer on 2026-12-15: DU-41 follows the in-place feedback of the copy button on their blog; DU-76 follows usual practice (fold a repeated proposal into the pending one); DU-12 and DU-15 are built in `v0.6.7`; the maintainer runs DU-81 on real platforms later; `v0.6.7` is released once these are merged.

**Done (released in `v0.6.7`)**

- [x] **DU-1 · Self-service without a wake word.** A message that is, as a whole, a request for a self-service action the group switched on wakes the bot (rules only, `selfRequest`).
- [x] **DU-2 · A stored library of join-verification questions** with **generate N** / **rotate N** (`sys_verify_questions`).
- [x] **DU-3 · Files to a channel.** An owner sends a workspace file to a channel, up to 50 MiB.
- [x] **DU-4 · A file view of the sandbox** in the console (read only).
- [x] **DU-5 · `/stop` and `/usage`.** Stop the answer being written for you; an owner sees the last 24 hours of model use.
- [x] **DU-6 · Stickers on Telegram** (`channel-telegram` `2.4.0`: `tg_sticker`).
- [x] **DU-7 · Gateway fixes**: provider reset times honoured, backups rest, embedding failures explained and retried once.
- [x] **DU-8 · Scheduler, goal, digest and reminder fixes**: a recurring job cut short by a restart is not counted as failed; a digest of a busy period reads its recent end; a web push keeps what its links still list in its memory; resuming a goal starts its failure count over and only timed runs count; a reminder due while its channel is away waits.
- [x] **DU-9 · Sandbox records never show half a protected value**: a job log is cut once as a whole or read as two windows that do not meet, and what a cut leaves of a protected value is dropped, for job logs and for command output past the output limit; the answer to **Run again** goes to its topic; a UTF-16 text file is not sent as audio.

**Conversation control** (what other assistants have and people use every day)

- [x] **DU-10 · `/new`.** Starts a fresh context in the caller's own lane: the transcript and the lane note before the cut are no longer replayed, and in a direct chat neither the earlier messages nor the compacted summary are sent. Stored messages, episodes, memory and lessons stay (`/forget me` deletes); the summary text of a direct chat is emptied, it was derived from messages that stay. In a group it cuts only the caller's lane, never the group's shared history for others. The names `new`, `retry`, `skill`, `model` are reserved for plugins together with `usage` and `think` (DU-70, done).
- [x] **DU-11 · `/retry`.** Runs the caller's last request of their own lane again as a new turn, under the capabilities they hold now. The earlier answer stays in the chat and in the history the model reads. A request that carried a picture, a file or a voice message, or replied to another message, is not run again from the record: the sender is asked to send it once more. Still open: reading the original attachments again.
- [x] **DU-12 · A message while a turn runs.** Per conversation `whileBusy`: `queue` (default, as before) or `steer` (the words are handed to the running loop before its next model call as the caller's own addition). Never across lanes: the box lives under the lane key, takes only plain words from that lane's caller, keeps arrival order and returns what it could not hand over to the queue.
- [x] **DU-13 · `/skill <id> <request>`**: the request runs as a turn that is told to read that skill first; only a skill enabled for the trusted conversation, checked in code and again by `skill_read`. It is still prompt text only (invariant 3). `/skill` alone lists the enabled skills. `v0.6.23` A scheduled agent job (`params_json.skills`) and a goal (`settings_json.skills`) may name up to five skills, checked where they run when saved and again before every run, which fails closed when one is gone or disabled.
- [x] **DU-14 · `/model` and `/think` for an owner in their direct chat.** `/model` (`CommandRouter.model`) chooses, from the configured models of the `chat`, `agent` and `fast` slots, the model that chat answers with. `/think` (`CommandRouter.think`) shows or sets the reasoning effort of that chat (`off`, `low`, `medium`, `high`, or `default` for the `chat` slot's setting). It is stored in the conversation's settings (`ChatConfig.reasoningEffort`, no schema change), applies to that chat's answers only, whichever model answers them, and is sent only to a model that takes a reasoning effort. Neither command calls a model, and budgets apply unchanged.
- [x] **DU-15 · Voice reply mode** per conversation (`voiceReply`: `off` / `voice` when asked by voice / `always`), using the `tts` slot, sent after the text, which stays in the transcript and is the reply of record.

**Scheduled work**

- [x] **DU-20 · Quiet results.** Already there: an agent job, a web push and a goal run end with `[SKIP]` when there is nothing to send; nothing is posted and the run is recorded as skipped. Done here: the marker is recognized however the model dresses it up.
- [x] **DU-21 · Active hours**: a goal may have a daily window (`HH:MM` to `HH:MM`, may run past midnight) in `goals.settings_json`; outside it a due timed wakeup moves to the window's next start, an event does not wake the goal and is not kept, and a manual run is not limited. A job's hours are expressed in its cron expression. Both use the service's time zone, since tgseek has no per-chat time zone.
- [ ] **DU-22 · Routines** stay in `v0.7` (§2.1: one concept for jobs, goals, follow-ups, playbooks).

**Model gateway**

- [ ] **DU-30 · Model kinds.** A model row states what it is for (`chat`, `embedding`, `stt`, `tts`, `image`) so a slot only offers models of its kind; discovery fills the kind from the catalogue where it knows it.
- [x] **DU-31 · Speech and image providers as plugins.** A plugin may register a `tts` / `stt` / `image` provider through the SDK, the way a search provider is registered today (network permission, metered, no tools). `v0.6.21` Done with `@tgseek/sdk` `2.6.0`: `api.ttsProvider` / `sttProvider` / `imageProvider` behind the permissions `provider:tts` / `provider:stt` / `provider:image`, and the runtime setting `mediaPlugins` choosing the plugin that serves each slot (spec §9.10). An official Edge TTS plugin is planned next.
- [ ] **DU-32 · Model providers as plugins** (the request behind "magpie"): only after DU-31 shows the provider contract holds. A plugin provider never sees another provider's key and is routed through the `ProxyRouter`.
- [x] **DU-33 · Fallback as rotation.** `v0.6.13` Cooldown records explain skipped models with `reason`.
- [x] **DU-34 · Prices from a catalogue.** `v0.6.14` **Models → Refresh catalog** downloads the `models.dev` listing through the guarded web fetcher (16 MiB cap, `webAndPlugins` routing) and keeps it as a stored overlay over the bundled catalogue; **Reset** returns to the bundled one. A call without a price is shown as having none, not as zero.
- [x] **DU-35 · Prompt cache that is visible.** `v0.6.13` The Models page shows the seven-day cache rate and `low_prompt_cache` flags low reuse.
- [x] **DU-36 · Native search made plain.** `v0.6.13` `nativeSearchProviders` controls each provider. Search diagnostics explain `auto` fallback.
- [x] **DU-37 · Embedding batches.** `v0.6.14` OpenAI-compatible and Gemini embeddings go in batches of up to 16 texts and 24,000 characters, grouped by budget subject, with a single-text fallback and a memo of models that take single texts only. `Retry-After-Ms` is read for chat calls, and an embedding model rests as long as its provider asked.

**Console**

- [x] **DU-40 · Menu in three groups**: after the Dashboard, *Conversations* (access, memory and chats, learning), *Assistant* (persona, models, skills, automation, extensions, MCP servers, channels), *System* (general, account, vault, network, web search, playground). Each link opens a page or one of its tabs; today's pages keep their addresses and their tabs. What has no address of its own today (the knowledge base, the sandbox, logs, backup) stays inside its page.
- [x] **DU-41 · Hold to delete instead of a confirmation dialog and a toast**: a destructive button fills while held and acts when full; the result is shown in place (the button reads done, an error is written beside it), after the copy button of the maintainer's blog. Done for deleting a goal, a skill, a channel, an episode, an MCP server, a marketplace source and a knowledge-base binding. Actions whose dialog explains a consequence keep it; moving more of them over is future work.
- [x] **DU-42 · Hints that cost nothing.** `v0.6.13` The service remembers dismissed hints and the console can restore them.
- [x] **DU-43 · Log terminal**: a recurring warning or error (same level, module and message) is folded into one line with a count and the first and last time; a button switches folding off, and copy and download keep every entry. There is no separate logs page: this is the terminal docked under every page.

**Sandbox**

- [x] **DU-50 · Workspace snapshots** `v0.6.14` The owner-only `sandbox_snapshot` tool keeps up to 10 named copies of the owner workspace under `<DATA_DIR>/sandbox/snapshots/`, counted against the toolbox cap, out of reach of every shell command (Landlock). `v0.6.16` adds the console's **Workspace snapshots** panel beside the toolbox (`/api/sandbox/snapshots`: list, create or overwrite after confirmation, restore, hold-to-delete).
- [x] **DU-51 · What a command changed**: the record of each `sandbox_exec` command lists the files it created or changed in the caller's workspace (relative path, size, `created` or `changed`; at most 50, a workspace of more than 10,000 files and folders is not compared, nor is the owner workspace while a long-running job writes into it; names and sizes only, from a listing before and after the command). It is shown in the console's sandbox activity and returned by `sandbox_history` under the same reading rule. Jobs, files sent and older records carry no list.

**Found while fixing, still open**

- [x] **DU-60 · A command after a mention** (`@Bot /stop`). A group that reaches the bot only by mention cannot use slash commands. Reading the mention back out of the message text is unsound (six review rounds on pull request #106, kept as a draft): OneBot writes the bot's group card into the text, Telegram marks a message as a mention from a `/cmd@bot` entity alone, and Feishu joins adjacent mentions without a space. Needs the driver to report the text with a leading mention of the assistant removed; that is a new optional field of the SDK's inbound message. Done: the optional field `InboundMessage.textAfterMention` (SDK 2.2.1), the core reading it (`commandTextOf`: only a slash command, only with `mentionsSelf`, not from a forward), and the official Telegram, Discord, Slack, Feishu and OneBot plugins setting it; WeCom already removed the mention.
- [x] **DU-61 · A curfew whose unlock fails.** It is not tried again until its next daily edge, so the group stays muted for a day; deleting a locked curfew while the platform refuses the unlock drops the saved permissions for good. A retry was written and withdrawn: with several curfews in one group it could put back the wrong snapshot. Needs one lock record per group (who holds it, which permissions to restore) instead of one per job. Done: one lock record per group in the job state (no migration), a second curfew takes it over instead of locking again, a refused unlock is retried after 1, 5, 15 and then every 60 minutes (also for a paused curfew, and once at start), the owners get one notice at the first failure, and a curfew that still holds its lock cannot be deleted or moved (`CurfewLockedError`).
- [x] **DU-62 · A one-time job interrupted by a restart** was closed as failed with nothing said. Running it again on its own could repeat what it had already done (a second follow-up, a second post). Done (decision: at most once): a one-time job is marked in its state and gets a `durable_tasks` record of the kind `scheduled_job` while it runs; a restart in the middle closes it as before and does not run it, and its creator gets the notice of an interrupted background task with **Run again**, bound to them and checked against their live capabilities when pressed (`TaskRecovery`, `JobScheduler.rerunOneShot`: only while the job is still theirs and still in that conversation). No migration.
- [x] **DU-63 · A stopped `sandbox_exec` is recorded.** A command ended by `/stop`, a turn timeout or a cancelled background task is written to `sandbox_runs` with the status `cancelled` and what it printed until then.
- [x] **DU-64 · Job logs are removed with their record.** The daily housekeeping removes `.jobs/<id>.log` in the owner workspace once the job's row is gone (30 days after the job ended) and nothing wrote to the log for a day.
- [x] **DU-65 · A reminder due while its channel is registered but not connected** (a OneBot instance waiting for its reverse WebSocket) is marked failed. Needs a way for a driver to say "not sent" apart from "may have been sent". **Done** (`v0.6.11`): `ActionPort.isAvailable` also asks the adapter's `isRunning`, so reminders and recovery notices wait for a channel that is not connected instead of failing; `channel-onebot` `2.0.3` reports itself running only once its API socket is up (HTTP mode as before).
- [x] **DU-66 · A recurring job turned into a one-time job** kept its old last-run time, so a missed run of the new schedule was not caught up after a restart. Whether a one-time run happened is now read against its own time (`lastRunAt >= runAt`).
- [x] **DU-67 · Channel plugins**: Feishu never marks a reply to the bot's own message (`replyTo.fromSelf`), so a reply does not wake it (to be checked against the platform); the last frame of a streamed preview can be dropped by the throttle on Discord and Slack; Telegram retries a draft as plain text inside the throttle window. **Done** (official plugins, `v0.6.11`): Feishu marks a reply to a message the bot sent in that chat as `fromSelf` (`channel-feishu` `2.1.3`); Discord and Slack send the last preview frame the throttle held back (`channel-discord` `2.1.5`, `channel-slack` `2.1.3`); Telegram resets its draft throttle when a draft fails on formatting, so the plain-text retry goes out at once (`channel-telegram` `2.7.1`).
- [x] **DU-68 · One protected value inside another at a cut.** When a registered value contains a shorter registered value and a cut goes through the longer one, redaction changes the piece before it is recognised as half a value. Not worse than before DU-9; needs the half-value check to run on the text before redaction as well. **Done** (`v0.6.11`): a sandbox output cut and a file page edge are checked on the raw text before redaction (`PrivacyGuard.unfinishedTail` / `unfinishedHead` / `protectedAround`), for registered secrets, configured literals and registered IPv4 addresses, looking only as far back as the longest value, so a value inside another is held back or read whole; the owner's direct chat still sees the server's own details.
- [x] **DU-69 · Goals have no column for settings such as active hours** (DU-21): `goals.settings_json` exists since schema v12 (default `'{}'`). DU-21 (active hours) reads it.
- [x] **DU-70 · `usage` is not in the SDK's reserved command names**, so a plugin could declare `/usage` and the core command won. Done: `usage` is reserved with `learned`, `new`, `retry`, `skill`, `model` and `think` (SDK 2.2.1).
- [x] **DU-71 · A profile entry is no longer archived as unused.** A learned entry such as "answer me in Chinese" is carried into its owner's turns without being recalled, so it was retired after 180 days. Profile entries are kept out of the unused sweep. A conversation's memories about the person speaking, shown every turn the same way, are now kept current too (`v0.6.11`): showing one updates its `last_used_at` without raising its use count or recall rank (`MemoriesRepo.touch`).
- [x] **DU-72 · A declined proposal to disable a skill is not made again** (learning mode `confirm`) until the skill is used or changed after the owner declined. A proposal that lapsed unanswered is made again.
- [x] **DU-73 · Undoing an approved lesson that already existed no longer retires the earlier lesson.** A duplicate found on approval names no lesson, as facts and preferences already do.
- [x] **DU-77 · A merged rule was still worded by the model.** The nightly merge joined rules only with rules, but the merged sentence came from the model, which also read the members' facts of the same batch. Rules are now kept out of the model's merge altogether: not shown, and a plan naming one is skipped.
- [x] **DU-76 · The same lesson is proposed once while the first proposal is pending.** A repeat with the same reach and the same text (a reworded one may be a correction and is asked about on its own), by the same author and from the same kind of work, joins the pending entry: no second entry, no second notice, no use of the learning budget. A second author, and a proposal confirmed elsewhere (console-only against the owner's chat), stay separate entries, so no author's proposal is silently merged under another's name.
- [x] **DU-74 · A thumbs-down switched on and off counts once.** A skill failure and a feedback trace are written once per turn for a reaction, as lessons already were.
- [x] **DU-75 · The nightly merge never rewrites a rule from a fact and never makes a rule.** A group with a rule in it merges only with rules, and a model's plan cannot set the category `rule` (invariant 3: a rule only from someone who may set it).

**Not yet looked at**

- [x] **DU-80 · Read-only audits**, the way DU-8 and DU-9 were found. `v0.6.14` The functional audits of the plugin engine and SDK facade (`src/plugins/`, `src/sdk/`; DU80-01 to DU80-15, two-phase revocation of retained handles) and of the console backend (WA-01 to WA-20) are done and fixed with regression tests. A security penetration test and the live-platform checks stay separate. **Done on 2026-12-15**: the rest of memory, the knowledge base, MCP and the console API. Fixed at once: quadratic patterns in the knowledge-base converters and chunker, line breaks of a stored memory in the prompt, a stdio MCP server starting a Python from the sandbox-writable toolbox (removed; see DU-82), a channel's status stored unmasked, `allowPrivateNetwork` skipping the proxy for a public address, an approved destructive MCP tool losing its guard when the server drops the hint. Left open as DU-82 to DU-86. `v0.6.18` The functional audit of all 14 official plugins (`DejavuMoe/tgseek-plugins`) is done: 58 defects fixed with regression tests (518 plugin tests), together with the core follow-ups CV-01 to CV-07 and OP-41. `v0.6.19` The functional audits of formatting, connectors, the key file, playbooks and the npm packages (FP-01 to FP-28) and of the scheduler, goals, repositories and sandbox (SD-01 to SD-32) are done: 60 defects fixed with regression tests. `v0.6.20` Twelve audited batches are done, each with an independent review and regression tests: quality and safety fixes W0-1 to W0-4 (sandbox file tools and shell failures, least-privilege jobs and goals, gateway, moderation and SSRF guards, console clarity), W1-1 to W1-4 (scheduled jobs and goals, prompt and tool truth, autonomous learning, health hints and vault, ACL and plugin host guards) and R1 to R4 (learning and memory isolation, learning hardening, channel and health truth for operators, the System → Sandbox workbench with the console Playground page removed). `v0.6.21` Four more audited batches, each with an independent review and regression tests: W2-1 (`context_inspect`, lossless JSON pages in `web_fetch_clean`, live channel state), W2-2 (`job_finish`, configurable member sandbox quotas, `RLIMIT_CORE` 0, `.inbox/` link-race hardening), W2-3 (lessons that notice a changed environment, contradicting lessons superseded with undo, ledger evidence) and W2-4 (SDK `2.6.0`, DU-31, OP-49). `v0.6.22` Five more batches, each with an independent review and regression tests: the optional first-post spam review (schema `v15`), DU-82 (stdio MCP servers in the Linux launcher), the approval gate with MCP `askTools` and AD-6 `mod_request` (V22-2), the DU-113 core-group correction with scoped media slots (V22-4) and the console workbench (V22-3: reply diagnostics, effective permissions, a recall test, the media plugin picker, skill use counts, ledger evidence). `v0.6.23` Four more batches, each with an independent review and regression tests: V23-1 (member network by destination, `sandboxCodeAllowedHosts`), V23-2 (named skills in jobs and goals, DU-13; pending approvals listed and cancelled; V22-2 follow-ups), V23-3 (SDK `2.7.0`: guarded `wss:` sockets for media providers; MCP confinement in the server view) and V23-4 (console controls: MCP `askTools` and the DU-82 badge, **Approvals**, `allowModRequests`, the member host list).
- [x] **DU-82 · A stdio MCP server through the sandbox launcher.** An MCP child runs as the service user with no confinement. Run it through the launcher (Landlock, its own working directory, the proxy forwarder); only then may it use a Python from the toolbox again.
  - **Done in `v0.6.22`**: on Linux with a launcher that confirms Landlock, a stdio server runs through `exec-linux --exec` (its argv without a shell, standard input kept), writable only in `<DATA_DIR>/mcp-work/<id>`, the toolbox read and run only, with the seccomp filter, no core dumps, the subreaper and supervisor, 128 processes, 1 GiB of memory, no CPU-time limit and nice 10. Its network follows its proxy mode: direct, a loopback forwarder to the proxy (including `socks5h://`), or offline when a required proxy is missing or broken. Only a confined server may start `python3` or `uvx` from the toolbox. Shell commands outside `--exec` now always read `/dev/null`. Elsewhere (no launcher, no Landlock, not Linux) a server still runs unconfined, as before.
- [x] **DU-83 · Knowledge-base quotas per conversation.** The 50,000-chunk cap is install-wide, so one conversation can use it up, and an edit that would pass the cap clears the document's old chunks (`src/kb/index.ts`). Give each scope a share, and keep the old chunks when the new ones do not fit. **Done:** a conversation may hold a fifth of the limit (the whole of a limit up to 1 000), `global` only the limit; a version that does not fit leaves the indexed one searchable.
- [x] **DU-84 · One copy of the `global` vectors.** The knowledge-base vector cache copies every `global` vector for each conversation that searches (`src/kb/index.ts`). Share them. **Done:** vectors are cached per scope, `global` once; a write drops only its own scope.
- [x] **DU-85 · Knowledge-base model work counts against the caller.** PDF import and embedding from `kb_import` / `kb_write` are not charged to the member's daily budget (`src/kb/pdf.ts`, `src/kb/import.ts`, `src/tools/kb.ts`). **Done**: the PDF conversion carries the caller, and the embedding of what a member just wrote or imported counts against that member (a caller key kept in memory per document for the first embedding, not the stored author, so later re-embedding is never charged to them); a budget that is used up holds that conversation or member back instead of stopping the pass.
- [x] **DU-86 · Console sign-in lockout.** The lockout counts per socket address only: behind a reverse proxy one visitor locks the operator out, and there is no per-account or overall back-off and no `Host` check. Also small: the console's "unreviewed" memory count still includes rules, which the nightly pass never reviews. **Done:** a browser that signed in before carries a signed device cookie bound to the current credentials and is counted on its own; other browsers by address, with an overall pause after 20 of their failures in 15 minutes that never holds up a known browser; account changes count per session; an optional `adminHosts` list refuses other `Host` names (`421`), IP addresses and `localhost` always pass; rules are no longer counted as unreviewed.
- [x] **DU-87 · Speech counts against the budgets.** `audio/speech` reports no usage, so `media_generate_speech` and voice replies (DU-15) are checked against the daily budgets but add nothing to them. Estimate the cost from the characters spoken (a price per million characters on the model), and record it with the caller. **Done differently**: the text spoken is recorded as estimated input tokens with no new price column; a cost is recorded only when the model has both prices set, and the estimate counts text, not audio, so it under-reports what a provider bills for speech.
- [x] **DU-88 · Sticker images for the model.** A plugin tool can show the model images beside its result (`ctx.images`, `@tgseek/sdk` `2.3.0`), and `tg_sticker` has a `view` action that shows a set's pictures a few at a time (`channel-telegram` `2.5.0`; an animated sticker as its still).
- [x] **DU-89 · Why a reply ran out of time.** Every model call and tool run of a turn is timed: the session replay shows the time of a turn and of each tool, and a reply that runs out of time logs the breakdown (`chat turn ran out of time`).
- [x] **DU-90 · Console components still doubled.** Left from the layout review: one tab control instead of tabs, segmented controls and pills; one key-value list; column widths of the wide tables; the empty states of Installed and Channels. Done: the fade where a tab row overflows on a phone, and the refresh button of background tasks. **Done**: what a page or a section shows is switched by one control (`Tabs`, a line for a page's sections and pills inside a section: the filters of jobs, goals, the learning parts, lessons, sync sources, the marketplace categories and the memory views), and `Segmented` only chooses a value; the small key-value lists of episodes, learned changes and retirement reasons are one `kv compact`; the job and goal tables keep their short columns' widths whatever the filter shows; the empty states of Installed and Channels use a secondary button like the others.
- [x] **DU-91 · A price for speech.** Decided 2026-12-16. Speech adds estimated text tokens to the budgets (DU-87), which under-reports what a provider bills. Give a model a price per million characters, used for the `tts` slot instead of the token prices. Needs a column on `provider_models`: it goes into the next milestone's one migration (`v13`), with whatever else that milestone changes in the schema. Done: `provider_models.price_per_mchars`, set in the model form for a speech model; the speech call is charged characters times that price, else its token prices as before.
- [x] **DU-92 · Group rules that need no model.** Asked for on 2026-12-16 after `unpinChannelPosts` (`channel-telegram` `2.6.0`): what a moderation bot does on every message should cost no tokens and need no scheduled job. `unpinChannelPosts` is one switch for the whole bot; the rules below need a setting per group, so the first step is where a group's rules live and how the console edits them. The list comes from what the common Telegram group bots (Rose, GroupHelp, Combot, Shieldy) offer, written from knowledge of them, not from a fresh survey. Already there: join verification, the night curfew (`mod_curfew`), self-service mute, manual moderation tools.
  - *In the Telegram plugin, because only Telegram has them:* delete service messages (joined, left, pinned, title or photo changed, video chat, topic changes); messages sent as a channel that is neither the group itself nor its linked channel (delete, optionally ban that channel; `tg_ban_sender_chat` does it by hand today); `unpinChannelPosts` per group instead of per bot.
  - *In the core, because every channel has them (the driver only deletes and restricts):* flood control (so many messages in so many seconds: mute for a while); locks by kind of message for members who are not admins (links, forwards, stickers, media, commands meant for other bots); a blocklist of words or patterns (delete, optionally warn); a welcome message that removes itself; the bot's own notices removed after a while; `@admin` to call the admins; a raid switch (many joins in a short time: join requests only, for a while).
  - *Rules for all of them:* decided by code from the channel event, never by a model; owners and admins are never acted on; every action is a moderation record a moderator can read; off by default per group; no rule is learned or changed by a model.
  - **Done**: a group's rules live in `chat_configs.rules_json` (`v13`) and are edited only in the console (**RBAC & verification**, `PUT /api/chats/<key>/rules`); `GroupRuleEngine` (`src/features/group-rules.ts`) applies them in the inbound pipeline, every action is a `moderation_actions` record (30 days; **Rule log**, `mod_rule_log` for moderators), and delayed removals (welcome, notices) are `scheduled_deletions` swept every 10 s, so they survive a restart. All the core rules above, plus the three Telegram ones decided in the core from what the driver reports (SDK `2.3.0`: the `service` event, `automaticForward`, `linkedChannel`, `banSenderChat`; `channel-telegram` `2.7.0`). **Done differently**: the raid switch mutes everyone who joins while it holds instead of switching the group to join requests (no platform-neutral call for that); the bot-wide `unpinChannelPosts` of the Telegram instance stays beside the per-group rule.
- [x] **DU-93 · The question pool where the owner is.** Found 2026-12-16 on a live instance: asked in a group how many verification questions there are, the bot had no tool for it (`sys_verify_questions` exists only in the owner's direct chat), read source files in the sandbox to guess, started a background task that could not succeed and pasted file names into the group. Decided: (a) the console's join-verification section shows the pool (count per language, age) with **Generate** and **Rotate**; (b) the three actions of `sys_verify_questions` are offered to an owner in a group too (they return counts, never a question or an answer); (c) when a tool the owner holds is offered only in the direct chat, the runtime snapshot of a group turn says so in one line, so the model says "ask me in our direct chat" instead of working around the scope. **Done**: (a) **RBAC & verification → Question library** (`/api/verification/pool`), (b) `sys_verify_questions` for an owner in a group, with the times of the oldest and newest question, (c) one line in an owner's group turn naming what waits in the direct chat and forbidding a workaround.
- [x] **DU-94 · Scheduled runs: record, cost, editing.** Found 2026-12-16: scheduled jobs took 39% of a week's tokens, more than replies; every hourly run wrote a work record (252 and 184 records in two conversations, nearly all repeats); the **Record** drawer of a digest or agent job says "no runs yet" although the job ran; an agent job shows neither its instruction nor an edit or delete action in the console. Decided: a scheduled run writes a work record only when it failed or when its result differs from the previous run of the same job; every job kind gets a run history (time, outcome, tokens, cost, error) in the drawer; the list shows each job's tokens and cost over seven days; an agent job's instruction can be read and edited, and a job deleted, in the console. **Done**: `v13` adds `job_id` to `usage_events` (set for the calls of a job's run through `AsyncLocalStorage`, an accounting label only); `JobScheduler` writes a `task_runs` row for every run except template runs (they write their own) and idle-chat or curfew runs that had nothing to do; the episode writer keeps a `job:` lane's run only when it failed or differs from the previous one, without a model; `GET /api/jobs` carries `spend7d`, runs carry `spend`, `PATCH /api/jobs/:id` takes `title` and, for an agent job, `instruction`, and `DELETE /api/jobs/:id` removes a job (a curfew holding a mute answers `409`).
- [x] **DU-95 · Finished one-time jobs and goals.** Found 2026-12-16: six of nine "paused" jobs were one-time jobs that had run, and all four goals were completed follow-ups. Decided: a one-time job that ran and a completed goal are shown as **Ended**, kept out of the default list and archived after 7 days (the record stays for the interrupted-task rule of invariant 3; nothing is run again). **Done**: `jobEndedAt` (switched off, its time passed), **Ended** / **Archived** filters for jobs and goals in the console, and `job_manage` / `goal_manage` lists leave archived ones out (still found by id). No schema change.
- [x] **DU-96 · Global rules merge themselves.** Found 2026-12-16: the ten pinned global rules were full, three of them repeated the persona, and a lesson taught the model to juggle slots by hand. Decided: the cap stays (it bounds the prompt); when a save would pass it, the write path merges the new rule into the closest existing one (or the two closest existing ones) without asking, as a `learning_events` entry with both originals retired and restorable; a rule that repeats a persona layer is reported in the console instead of stored twice. Only an owner's rule takes part, and a pinned rule is merged only by this owner-started write, never by a nightly pass (invariant 3). **Done**: `GlobalRuleWriter` (`src/memory/rule-merge.ts`) behind `memory_save` in an owner's live turn and the **Pin** button of a rule proposal; the merged text from the `fast` slot when it is short enough and redaction leaves it alone, else the two rules joined; `fact` / `merge` ledger entries whose undo pins the originals again; `personaRepeat` refuses a rule a persona sentence already says and marks existing ones in the console. No schema change.
- [x] **DU-97 · Lessons that look after themselves.** Found 2026-12-16: 128 live lessons, 175 added and 47 retired in a week, many never used, several pairs saying the same thing, some contradicting a newer rule, and two that taught reading source code to answer questions about the running service. Recommended and accepted in principle (little manual work; the owner steps in only when something looks off): (a) a new lesson close to a live one reinforces or rewrites that one instead of being added (similarity by the embedding index, word overlap without it); (b) a lesson never selected in 30 days, or corrected at least twice with more corrections than praise, is retired automatically; (c) a tool lesson is bound to its tool and retired when that tool is gone or its schema changed; (d) a lesson that contradicts a pinned rule or a persona layer is not stored; (e) a soft target of 60 live global lessons, above which the least used are retired first; (f) every such change is in the ledger with undo and appears only in the weekly summary. No lesson may tell the model to read the service's source to answer about its state. **Done**: `LessonStore.care` in the nightly pass (`unused`, `corrected`, `tool-changed`, `evicted`; ledger source `housekeeping`, counted in the weekly summary; undo of a `corrected` or `tool-changed` retirement starts the lesson afresh); `nearOf` asks the embedding index for a live lesson of the same reach (cosine ≥ 0.88) before `propose`, which reinforces it when worded alike and rewrites it otherwise, and a word match in the opposite sense is a correction, never a repetition; `contradicted` against pinned global rules and the persona and `teachesSourceReading` refuse a lesson; a tool lesson records `subject_version` (a fingerprint of the tool's argument schema, `ToolExecutor.schemaVersion`), added to the v13 migration. Operator lessons (`admin`, `file`) are never touched.
- [x] **DU-98 · Models have a kind.** Found 2026-12-16: the image slot held a chat model, a speech model and embedding models were listed as "Chat Completions, text only, window", and a provider's base URL ended in `/audio/speech`. Decided: a model carries a kind (chat, embedding, speech-to-text, text-to-speech, image), guessed from the catalogue and editable; a slot offers only models of its kind and refuses another; the provider form recognises an endpoint path at the end of a base URL and offers to cut it. Belongs in the next milestone's v13 migration with DU-91. Done: `provider_models.kind` (null reads the name); the slot form, the fallback chain, `sys_slot_assign` and `sys_chat_model` refuse a model whose known kind is another, and let through one whose kind nobody knows; the slot table marks a slot that holds another kind; the provider and model forms offer to cut an endpoint path.
- [x] **DU-99 · Usage the operator can act on.** Found 2026-12-16: purpose "other" held 817 calls and 19 M tokens; embedding failed 319 times in 1,649, compaction 63 in 246, with no place to see why; the usage chart counts days in UTC and the budget in local time; the dashboard and the learning page give different numbers for the same week; `global` and a profile key appear as conversations. Decided: every model call has a named purpose (no "other" for the core's own calls); a failures view by model and purpose with the last error class (timeout, refusal, rate limit, bad request; never a provider's raw text with a key in it); one day boundary, the local one; one source for the weekly learning numbers; scope keys shown by name everywhere. **Done**: `purpose` is required by the type of every model request and of the agent loop (the probe and the agent loop's own calls were the gaps); `usage_events.error_class` (added to the v13 migration) with `usageErrorClass`, and a **Why calls failed** table on the dashboard; the daily trend summed from 15-minute steps into the service's local days; the week's lesson figures of the learning page taken from the ledger like the dashboard's; `scopeNaming` for the spending list. Scope names elsewhere in the console already went through `learningScopeName`.
- [x] **DU-100 · Who may use a secret, kept tidy.** Found 2026-12-16: a GitHub token listed two channel instances, two channel plugins and five tools of a plugin that is no longer installed. Decided: a consumer that no longer exists is marked and can be removed in one action (never removed silently); the form warns when a secret's kind does not match what a chosen consumer declares. Release rules of invariant 5 do not change. **Done**: `consumerPresence` decides gone consumers (channel, plugin, tool, MCP server, template; a disabled plugin and its tools still exist), `GET /api/secrets` lists them as `missingConsumers` and `POST /api/secrets/<name>/prune` removes exactly those after the operator confirms, keeping the value and the other metadata; the consumer catalog carries a plugin's declared `kinds`, the console a channel's from its driver, and the vault list and the secret form mark a kind the consumer will not read.
- [x] **DU-101 · Console details from the live review.** Found 2026-12-16: log field names broken across lines (`sign`/`als`); the native disclosure triangle on the permissions page; the models page's usage table cutting model names beside an empty card; an empty left column under **Session records**; plugin and channel descriptions in English in a Chinese console (a manifest gets localized descriptions); words that mean nothing to an operator ("data-volume plugin", "last mounted", "state baseline"); the eight-screen **General** page, with learning settings repeated on the learning page. **Done**: the learning and memory settings moved from **General** to **Agent & RBAC → Learning → Settings** (an old link lands there); the fallback card and the usage table of **Models** are stacked so the table has the full width; plugin states and job history say "started", "not started", "stopping" and "last result" instead of mounting, registered, draining and baseline, and "installed plugin" replaces "data-volume plugin". Already fixed in the `v0.6.8` code and to be confirmed on the live instance (DU-102): log field names (a key never breaks), the disclosure triangle (hidden globally), the session records column (it says why it is empty). Localized plugin descriptions are DU-103.
- [ ] **DU-102 · Re-check after the upgrade.** The reviewed instance ran `v0.6.7`; it runs `v0.6.8` since 2026-12-16, so this can be done now, best after it moves to `v0.6.9`. Check the search status with a DeepSeek chat model, default scrollbars and textarea handles, speech with the corrected base URL, and **Turn replay** (the page stopped answering during the review and was not captured).
- [x] **DU-103 · Plugin descriptions in the console's language.** Split from DU-101: a manifest may carry a name and a description per language beside the English ones, the marketplace index and the console show the one of the console's language, and the official plugins get Chinese ones. A change to the SDK contract (`SDK_VERSION`) and to the plugin repository, released in that order. **Core side done** (SDK `2.3.0`, released with `v0.6.9`): `names` / `descriptions` in `definePlugin` and the manifest, carried by the plugin view, the marketplace item and the channel driver list, shown by the console. **Plugin side done** (plugin repository `c8ae2bc`, with `v0.6.11`): all 14 official plugins carry Chinese names and descriptions, `scripts/schema.ts` accepts `names` / `descriptions` and requires `minCoreVersion` `0.6.9` or newer for a manifest that declares them, the index builder copies them into `marketplace.json`, and every plugin raised its own version.
- [ ] **DU-104 · Group rules on a live group.** `v0.6.9` shipped the group rules (DU-92) and `channel-telegram` `2.7.0` tested against mocks only. On a real Telegram group with the bot as an administrator: rows 8.5 to 8.8 of `docs/manual-test.md`, a raid with join verification on, a linked channel's post and a comment written as that channel, the rule log and `mod_rule_log`, and a restart with a welcome waiting to be removed.
- [x] **DU-105 · Hidden links for the link lock.** `v0.6.13` The link lock checks masked targets in `InboundMessage.links`.
- [x] **DU-106 · A group whose rules the bot cannot carry out.** `v0.6.13` Rules show bot status and recent failures. Repeated failures raise `rules_failing`.
- [x] **DU-107 · Anonymous senders on QQ.** `v0.6.13` OneBot reports `anonymous_member` for deletion-only enforcement.
- [ ] **DU-81 · Verification owed for merged work**: an independent review of pull requests #100 to #108 and of the plugin repository's #17 to #19; tests for the Feishu preview sweep and the two Discord fixes of `channel-discord` `2.1.1`; the dashboard's "no price" cells seen in a browser; one run of `pnpm run accept:live` and of `docs/manual-test.md` against real platforms before `v0.6.7`.

**Scheduled agents and tool reliability (2026-12-17)**

A morning brief moved to a channel lost its sandbox tools. For three days it fetched web pages without reading the collection. On the fourth day it reported the missing tool, made no tool calls and still recorded `ok`. The workaround runs in the owner's private chat and publishes to the channel. The following work remains open.

DU-108 to DU-112 and DU-114 are built and covered by tests on real processes with a scripted model and the loopback channel; what only a live instance can show is DU-117.

- [x] **DU-108 · P0 · Separate execution from delivery.** Give agent jobs an execution scope and a delivery scope. Keep both at the original scope for existing jobs until explicitly changed. Changing only the destination must preserve the workspace, memory boundary and tool ceiling. Recheck the creator's authority to run and publish separately at run time. Send only the intended public result. Keep channel sandbox access closed.
  - **Done**: `scope_key` is where a job runs, `delivery_scope_key` where it posts; existing jobs keep both at their old scope. A new destination keeps the tool list, a move of where it runs never widens it, every run checks both places again, and only the creator or an owner changes what a job does. Covered by `test/scheduled-integrity.test.ts` and `test/e2e-scheduled-integrity.test.ts`; not yet run against a real platform.
- [x] **DU-109 · P0 · Check required tools.** On creation, edits, moves and before each run, compare declared dependencies with the saved list and live availability. Explain what is missing to the creator. Never grant tools automatically or silently substitute web results for a required file.
  - **Done**: required tools are declared (`requires_json`), checked at create, update, move and before each run, and a missing one fails the run with its reason before any model call. A review may suggest one from the instruction, labelled inferred; nothing is granted from it.
- [x] **DU-110 · P0 · Track completion separately from delivery.** Verify required steps from tool results. Distinguish a completed task, an intentional skip, a failed task and delivery of a failure notice in history, failure counters and learning. A successful publish followed by `[SKIP]` must not cause a second post. Allow text-only jobs to succeed without tools.
  - **Done**: a run's outcome comes from its real tool calls and its delivery (`src/scheduler/completion.ts`): done, done by its tools, skipped, missing dependency, required step missing or failed, model failure or reported failure, model unsuitable, timeout, delivery failed, uncertain. A result that may have arrived is not sent again without a person's confirmation. No exactly-once guarantee: a send that times out may still have arrived.
- [x] **DU-111 · P0 · Review existing jobs.** Report stale tool lists and missing dependencies without changing grants. Flag inferred dependencies for owner review and show the proposed changes before repair.
  - **Done**: `job_manage check`, the console's **Check** and **Check all** read a job without changing it; a fix is bound to the job's fingerprint and can be undone once.
- [x] **DU-112 · P1 · Explain tool availability.** In turn replay show which tools were authorized, offered, deferred, loaded and called per model request, with exclusion reasons and outcomes. Omit private content and credentials.
  - **Done**: the tool record of a turn or run (`tool_audits`, 14 days, names, codes and counts only) is shown in the session replay and a job's history.
- [ ] **DU-113 · P1 · Investigate false claims of missing tools in chat.** Compare cold and warm conversations across models and fallbacks. Where a tool is demonstrably available, test one bounded correction within the original budget. Respect denials and never repeat side effects.
  - **Done so far**: a reply that says a tool is missing is checked once in code and corrected only with tools the caller is offered or could load (`correctDenial`), and every turn keeps its tool record (DU-112). **Left**: the comparison of cold and warm conversations across real models and fallbacks (no real-model evaluation was run). `v0.6.22` A reply that claims a core tool is missing (`web_search`, memory, `kb_search`, chat history, `context_inspect`) is corrected too, naming only tools the caller is offered; a tool of that kind (or of its deferred sibling group) that already ran in the turn silences both the core check and the group correction, and the denied groups come from the reply's own denial sentences, not from words of the request.
- [x] **DU-114 · P1 · Route failures privately.** Let owners choose a separate failure destination. Keep diagnostics out of public posts. If a send is unconfirmed, notify the owner before any retry.
  - **Done**: failure notices go to the creator's private chat by default, or to an owner's own private chat or a group an owner chose, never a channel; the first failure of a streak, and every uncertain run, is told once.
- [ ] **DU-115 · P1 · Exercise the full publishing flow.** Test collection, file read, formatting and exactly one channel post. Cover a destination change, missing or unreadable input, revoked rights, uncertain delivery and duplicate suppression. Verify counters and learning outcomes.
  - **Done so far**: real-process runs with the loopback channel and a scripted model cover a job in the owner's private chat posting to a group, a destination change, a failed required read, a member refused and a denial corrected; unit runs cover uncertain sends, duplicate suppression and the upgrade from schema `v13`; the console's new views were checked in a browser in both languages, on a desktop and a phone width. **Left**: a run on a real platform and real models: DU-117.
- [x] **DU-116 · P2 · Read growing files from where the last run stopped.** `v0.6.13` `sandbox_read_file` resumes with `since_last` and restarts with `cursor_reset`.
- [ ] **DU-117 · Scheduled-run integrity on the live instance.** After the upgrade to `v0.6.10`, on a test channel and a test group first: rows 11b.1 to 11b.17 of `docs/manual-test.md`; move the morning brief from the workaround (it runs in the owner's private chat and publishes with `channel_publish`, then `[SKIP]`) to the job's own destination (row 11b.11) and watch three scheduled runs (one post each, **Done**, nothing in history marked uncertain); then the DU-113 comparison: the same questions cold (a new session) and warm (after a file tool was used), on the chat model and on each backup, Chinese and English, counting replies that deny a tool the person has and the corrections in the tool record.
- [x] **DU-118 · Small follow-ups from the review of DU-108 to DU-114.** (a) A fix applied while someone edits the job writes the reviewed shape over that edit, and a run that saves its state at the same moment can drop the record an undo needs: apply both in one transaction. (b) A post by a channel's own native tool (not through the core's sending port) is not noted, so its result could be posted again: note sends at the driver boundary. (c) Someone who is not the creator resuming a paused one-time job may start it at once when its time passed less than six hours ago: say so, or ask the creator. (d) A failure notice sent to a group an owner chose may carry a provider's error text: word it from the error class only. (e) A job made by someone who is no longer an owner but still posts elsewhere cannot be edited until its destination is cleared: say so in the refusal. (f) The edit drawer saves where it posts and its other fields in two requests: one request. (g) The tool record in the console could open with a one-line verdict. **Done in `v0.6.11`**: (a) a repair re-reads the job after the review's awaits, is refused as stale when the job's shape or instruction changed, and writes the change with its undo record in one update (undo too); (c) switching a job on reports what the scheduler decided (`ran_now`, `closed_missed`, `scheduled`, `unchanged`) in the tool result and the console; (d) a failure notice in a group is worded from the outcome code only; (e) the refusal says to point the destination back where the job runs; (f) the drawer saves in one `PATCH`, every field checked before anything is written. **Done in `v0.6.12`** (g). When a tool record has a verdict, `ToolAuditView` leads the collapsed summary with the outcome and any supporting facts. **Done in `v0.6.13`** (b). Native tools report delivery through `ChannelToolResult`.

**Not planned** (looked at and declined): commands on the host or without confinement, a model approving its own commands, credentials in environment variables or files, identity or rule files a model may write, skills applied without the owner, platform adapters inside the core, sign-in with a consumer subscription, self-update.

### 2.5 `v0.6.24` – `v0.6.26` — Provider management and next-generation multimodal

Confirmed by the maintainer on 2026-12-19 with decisions 1A to 5A. All three phases are complete with separate reviews and regression tests. Only Phase 2 changes the schema.

- [x] **Phase 1 · `v0.6.24` · provider management (no migration).**
  - Classify models by ten `ModelKind` values, with corrected family and vision detection and manual overrides.
  - Page through `/models` for up to five pages and 2,000 models, lifting the old limit of 200.
  - Search, filter and fold dated snapshots in `UpstreamPicker`, import a selection, review missing entries and remove models in batches. Under decision 2A the default batch check runs live probes only for chat, embedding and decision models.
  - The optional `decision` slot uses the Decisions API (`POST /v1/decisions`) through `DecisionClient` and falls back to structured classification when the endpoint is missing.
  - The official store adds `edge-tts` `1.0.0`. `channel-weixin` `2.1.1` keeps its cursor across idle polls.
- [x] **Phase 2 · `v0.6.25` · media sessions (additive schema `v16`).**
  - The Models page can probe provider routes, override capabilities, show the last live model test and set media limits.
  - Gemini and OpenAI Responses accept native audio and video. Decision 3A defaults `openaiVideoReadMode` to `auto` with Files cleanup and a sandbox FFmpeg preview fallback.
  - The Gemini Interactions API and `generateContent` preserve `Part.thought_signature` for follow-up edits.
  - `media_sessions` lets the creator continue editing a Nano Banana 3 picture in the same conversation and request the original file.
  - `MediaJobManager` limits concurrent and daily jobs, supports cancellation and marks unfinished work interrupted on restart without replay.
- [x] **Phase 3 · `v0.6.26` · SDK and Telegram media (schema `v16` unchanged).**
  - SDK `2.8.0` adds title, performer and thumbnail fields to `OutboundMedia`. `channel-telegram` `2.9.0` supports them and `sendChatAction`.
  - An independent `music` slot (`Lyria 4`, `v1beta`, 30–300 s tracks, optional 3–300 s instrumental WAV or MP3 reference, sent with `sendAudio` and collapsible lyrics).
  - An independent `video` slot (`Gemini Omni 1.2 Flash`, 3–15 s, up to six reference images including optional first and last frames, output up to 48 MiB, sent with `sendVideo`).
  - The console configures both slots separately. Access defaults to owners, with group opt-in for each kind and daily quotas per person and kind (4A).

The official channel plugins also include `channel-discord`, `channel-slack` and `channel-feishu` (Feishu and Lark). All three match a streamed preview to its final message by draft id.

### 2.6 `v0.6.27` — Live Multimodal Fixes, Console Popover & Pool Fixes, Official Store Retirement & Core Hygiene

Released on 2026-12-20 against `v0.6.26`. Schema `v16` stays unchanged.

- [x] Correct the native Interactions request format for Lyria and the aspect ratio and resolution sent in Omni’s `VideoResponseFormat`. Lyria 3.x stays single-turn while Lyria 4 keeps edit compatibility. For HTTP 400 and 422, show bounded reasons without echoing prompts, credentials or raw provider errors.
- [x] Probe only the sub-endpoints of the selected protocol. Keep manual `endpointCaps` pins separate from TTL runtime and probe observations in `detectedEndpointCaps`, reset pins to Auto, and use one `testMode` policy for unavailable model tests and per-item `unsupported_kind` results.
- [x] Open every console `Select` in the browser’s top layer and clamp `BarChart` tooltips so drawers and cards cannot clip their content. In `VerifyPoolCard`, validate numeric input after it is cleared and retyped, show target and rotation deltas, and keep refill polling bounded.
- [x] Retire `release-watch` and `rss-watch` from the official store and direct users to `feed-watch`. Add the localized `media_job` badge and update official Discord and Slack to `2.2.3` and Feishu to `2.2.2` for SDK `2.8.0`.
- [x] Give each DM topic its own turn queue, upstream session and `/new` boundary. Break down `/usage` by slot and flag unpriced calls, including media with no tokens. Mask secrets split by zero-width characters in logs, replies and media labels while keeping emoji intact in message text. Cover skill reactivation grace behavior and refresh the bilingual roadmap.

### 2.7 `v0.6.28` — Sandbox File Manager Overhaul

Released on 2026-12-20 against `v0.6.27`. Schema `v16` stays unchanged.

- [x] Separate an explicitly managed `tmp/` in the owner workspace from persistent files. Daily housekeeping expires temporary files according to `sandboxTmpRetentionDays`, with upgrade-safe adoption, `ctimeMs`-aware retention and safe invalidation after snapshot restore or workspace reset.
- [x] Add guarded owner-only file management APIs with containment, symlink and no-clobber protections, ETag concurrency, operation locks and administrator audit records. Add multi-select move and confirmation-protected deletion with previews, while keeping the all-workspaces view read-only.
- [x] Make the dotfile count a unified interactive toggle that works when every match is hidden, and provide accurate match and visibility counts. Add the `tmp/` status bar and retention setting to the Web Admin Console.

### 2.8 `v0.6.29` — Native Gemini TTS, OpenAI Image Edits, Task/Audit APIs & Lesson Ranking

Released on 2026-12-20 against `v0.6.28`. Schema `v16` stays unchanged.

- [x] Add native Gemini TTS with audio container validation, WAVE wrapping and character-based usage metering.
- [x] Add native OpenAI image edits for reference images, consistent media credential redaction, and opt-in attached-image inputs for Lyria 3.5 music generation.
- [x] Add redacted task projections, the read-only sandbox administrator audit API, and a bounded negative-feedback penalty to lesson ranking.
- [x] Update official `channel-slack` to `2.2.4` and `channel-feishu` to `2.2.3`, and move the `plugins` pointer to `4d43f25`.

### 2.9 `v0.6.30` — Deep Security & Reliability Hardening

Released on 2026-12-20 against `v0.6.29`. Schema `v16` stays unchanged.

- [x] Harden media job cleanup and admin cancellation, and reject duplicate or incomplete native OpenAI Decisions answer names.
- [x] Make OpenAI video uploads recover bounded orphan files, prevent stacked duplicate plugin media requests after timeouts, and preserve DM topic isolation in history search.
- [x] Abort disconnected or timed-out provider probes, fence probe writes against concurrent provider edits, map busy sandbox resets to HTTP 409, and retry temporary-file pruning only after the workspace is idle.

### 2.10 `v0.6.31` — Unified Console Icon System & Motion Polish

- [x] Self-host the MIT-licensed `kubai-icons-static` icons. Render the layered SVGs as Svelte templates under the existing strict CSP, without `{@html}`.
- [x] Apply consistent, subtle hover animations across all console routes. Respect `prefers-reduced-motion` and keep keyboard focus visible without motion.

### 2.11 `v0.6.32` — Operational Health Diagnostics & Sandbox Audit Visibility

- [x] Add `sandbox_tmp_unmanaged`, deduplicated `slot_provider_disabled`, and `media_slot_failing` diagnostics with privacy-safe provider failure handling, and wire them through health hints, overview and onboarding APIs, `sys_status`, and `dismissedHints` dismissal handling.
- [x] Add localized Dashboard health-hint cards with empty-slot safeguards and direct links to Sandbox Files and Models, plus the collapsible Sandbox Management Log in **System → Sandbox → Files** backed by the redacted audit API.
- [x] Keep default batch probes from testing expensive Gemini TTS models unless `includeExpensive` is explicitly requested.

### 2.12 `v0.6.33` — CI Chromium Resilience, Sandbox Audit Metadata & Official Plugin Hardening

- [x] Add path-free sandbox administrator audit metadata for operation phase, moved item count, destination and cleanup mode, with backward compatibility for pre-`v0.6.33` records and the audit API.
- [x] Polish the Sandbox Files console with stable loading subtitles, paired `opId` audit rows, visible crash-interrupted pending rows, directional move and cleanup labels, and moved item counts.
- [x] Harden headless Chromium installation against transient Ubuntu third-party Microsoft apt mirror 403 responses with a bounded retry, and update the official plugins submodule through 12 audited reliability and hardening fixes.

### 2.13 `v0.6.34` — Core Security & Reliability Hardening

Released on 2026-12-20 against `v0.6.33`. Schema `v16` stays unchanged.

- [x] Harden `TurnTranscript.scrubArguments` against malformed JSON and nested secret values, and omit unsafe arguments from `session_events`.
- [x] Add per-query embedding cancellation through `MemoryRecall`, `KbIndex` and `MultimodalClient`, while preserving the 60 s memo hit path.
- [x] Make MCP stdio flush failures safe, roll back stale knowledge-base sync pulls, and bound group-rule state with retrying notice deletion.
- [x] Advance the official plugins submodule to `bb827e2` with the remaining six plugin audit hardening fixes.

### 2.14 `v0.6.35` — Sandbox, Authorization, Memory & Knowledge-Base Security Hardening

Released on 2026-12-20 against `v0.6.34`. Schema `v16` stays unchanged.

- [x] Harden the pure-JS fallback Debian archive extractor against duplicate paths, directory-on-symlink collisions and hardlinks targeting symlinks, use exclusive no-follow regular-file creation, and strip setuid, setgid and sticky bits.
- [x] Resolve `sandbox_send_file` destinations before reading, scan binary artifacts for registered secrets and configured sensitive literals in UTF-8, UTF-16LE and UTF-16BE, and allow server details only for the owner's own direct chat.
- [x] Bound stale `AdminCache` administrator fallback to a 15-minute grace period, require `canManage(ctx)` for every `memory_save` rule, and isolate KB rollback file and tracking-row cleanup.

### 2.16 `v0.6.37` — Web Admin Accessibility, Async Race Hardening & Deterministic TOTP Tests

Released on 2026-12-20 against `v0.6.36`. Schema `v16` stays unchanged.

- [x] Add bare-click confirmation fallback to all 18 hold-to-delete controls, preserve pointer and keyboard press-and-hold behavior, isolate the mobile drawer background with `inert`, restore focus on close, and extend the drawer focus trap to `summary`, `select` and editable content.
- [x] Add truncated-name tooltips and responsive toolbar wrapping to Sandbox Files, and harden MCP, model, vault, memory, consolidation and plugin-detail asynchronous state against overlapping mutations and stale responses.
- [x] Inject an optional `AdminAuth` clock so TOTP replay-protection tests remain deterministic across 30-second wall-clock boundaries.
### 2.15 `v0.6.36` — Direct HTTP Egress Pinning & Fail-Closed Runtime Settings

Released on 2026-12-20 against `v0.6.35`. Schema `v16` stays unchanged.

- [x] Pin resolved public IPv4/IPv6 addresses for every direct `ReadOnlyHttpClient` request and redirect hop, preserve `Host`, share bracket-stripped TLS `serverName` handling with `WebFetcher`, and keep `socks5h://` remote DNS and proxy routes intact.
- [x] Fail closed when an existing `runtime_settings` row is corrupt, routing all four domains through the proxy with no direct web access, while retaining fresh-install defaults and clean recovery after a valid update.

### 2.17 `v0.7.0+` — Durable Turns, Proactive Feed, Routines & Guarded Write Connectors


The direction in §2.1 remains open. Resume suspended work after a restart or approval, let people set the urgency of proactive updates, and bring scheduled and event-driven work together as routines. Write connectors depend on explicit approval and a fresh permission check. Plugin HTTP access stays read-only until that work lands.

---

## 3. Shipped

This document does not record shipped work (D1). Every release from `v0.4.0` on is described in [CHANGELOG.md](../CHANGELOG.md) ([简体中文](zh-CN/CHANGELOG.md)); the architecture as built is in [spec.md](spec.md) and [plugin-sdk.md](plugin-sdk.md). The plan each `v0.6.x` release was built from is in git (`git show v0.6.5:docs/roadmap.md`). Releases before `v0.4.0` used a Telegram-only architecture with an incompatible schema and no migration path.

---

## 4. Release Checklist

Before pushing any `vX.Y.Z` tag:

- [ ] Plugin repository first: open a pull request in `DejavuMoe/tgseek-plugins` for every pending plugin change and merge it into `master`. Only then move the `plugins` submodule pointer in `tgseek` to that `master` commit and go on with the release.
- [ ] If anything that goes into the npm packages changed since the previous tag (`src/sdk/contract/`, `src/sdk/testing/`, `packages/sdk/`, `packages/create-tgseek-plugin/`), raise `SDK_VERSION` and the versions that follow it (§4.1). `pnpm run release:check` and the tag build refuse the release otherwise.
- [ ] If the version in `packages/sdk/package.json` or `packages/create-tgseek-plugin/package.json` is not on npm yet, prepare its publication (§4.1).
- [ ] Bump `package.json` `version` (and `TGSEEK_VERSION` in `.env.example` / `README*.md` if applicable).
- [ ] Move `[Unreleased]` into `## [vX.Y.Z] - YYYY-MM-DD` in both `CHANGELOG.md` and `docs/zh-CN/CHANGELOG.md`, including exact `### Configuration Changes` / `### 配置变更` diffs for `compose.yaml` and `.env.example`.
- [ ] Update the baseline in `docs/roadmap.md` and `docs/zh-CN/roadmap.md`.
- [ ] Run `pnpm run build:ui`, `pnpm run typecheck`, `pnpm test`, `pnpm run build`, `pnpm run release:check`, and `bash scripts/smoke.sh` (on Linux/WSL).
- [ ] Run `pnpm run docs:check`.
- [ ] Push annotated tag `vX.Y.Z`; verify CI publishes the GHCR multi-arch image, the GitHub Release archive and, when their version is new, the two npm packages with their provenance checked.

### 4.1 Publishing the npm packages

`@tgseek/sdk` and `create-tgseek-plugin` are published only by the `npm` job of `.github/workflows/ci.yml`: on a release tag (not a pre-release) or in a run started by hand on `master`, and only a version the registry does not have. Nobody publishes from a workstation.

The job publishes as an npm [trusted publisher](https://docs.npmjs.com/trusted-publishers). npm exchanges the job's OIDC token for a credential that lives a few minutes and attaches provenance, so no registry token is stored anywhere. The job installs and builds nothing; it uploads the tarballs that the `sdk-pack` job packed.

**The first publication of a package name** (once: npm can attach a trusted publisher only to a package that exists).

1. On npmjs.com, create the organization `tgseek` (the free plan; it owns the scope `@tgseek`).
2. Create a granular access token: packages and scopes "Read and write (publish and stage)" for all packages (a name that does not exist yet cannot be selected), "Bypass two-factor authentication" on, the shortest expiry offered. The bypass is off unless you tick it, and without it the publish stops with `EOTP`.
3. Add it as the Actions secret `NPM_TOKEN` of `DejavuMoe/tgseek`. It is written nowhere else, and it is never an application variable.
4. Push the release tag. The job uses the token only for a name the registry does not have, and says so in a warning. If the release is already out, start the workflow by hand on `master` instead (`gh workflow run ci.yml --ref master`, or **Run workflow** on the Actions page): it runs the tests, packs both packages from `master` and publishes the versions the registry does not have; it builds no image and makes no release. Do it while `master` still carries the SDK version of that release. Otherwise the next release tag publishes whatever the registry still lacks.
5. The same day: revoke the token on npmjs.com, delete the secret, and for each package choose Settings → Publishing access → "Require two-factor authentication and disallow tokens".

npm has announced that a token which bypasses two-factor authentication will lose direct publishing ([target: January 2027](https://github.blog/changelog/2026-07-31-restricting-npm-bypass-2fa-granular-access-tokens/)). The two existing packages are not affected, because they publish as a trusted publisher. A new package name after that date needs another first step, to be worked out when one is added.

If the job fails with `TLOG_CREATE_ENTRY_ERROR`, the transparency log that records provenance refused the entry. Nothing was uploaded for that package: run the failed job again (`gh run rerun <run-id> --failed`); a version the registry already has is skipped.

**Every later version.**

A release raises the SDK version when anything that goes into the packages changed since the previous tag: `src/sdk/contract/`, `src/sdk/testing/`, `packages/sdk/` and `packages/create-tgseek-plugin/` (templates and READMEs included), and the `LICENSE` and `NOTICE` files the builds copy in. The job publishes only a version the registry does not have, so without the raise it skips both packages and npm keeps serving the old ones. Raise `SDK_VERSION` in `src/sdk/contract/manifest.ts` (a patch for a fix, a minor version for a new ability), the `version` of both `package.json` files and the `@tgseek/sdk` range of the templates; `test/sdk-package.test.ts` checks that they agree. `pnpm run release:check` runs `scripts/check-sdk-version.ts` and the tag build runs it again: it refuses a tag whose package files changed while `SDK_VERSION` did not, and a version that goes down. A pre-release tag is never the base it compares with. `test/sdk-version.test.ts` checks that the package sources import nothing from the repository outside that list.

1. Check the trusted publisher of both packages with `npm trust list <package>`. If one is missing, add it: package → Settings → Trusted Publisher → GitHub Actions, with organization or user `DejavuMoe`, repository `tgseek`, workflow filename `ci.yml`, no environment, and `npm publish` allowed. Both were added on 2026-12-12. From a signed-in terminal the same is `npm trust github <package> --repo DejavuMoe/tgseek --file ci.yml --allow-publish`.
2. Add it at most two days before the tag: a new trusted publisher expires unless it publishes within two days. Once it has published, it stays, and only the check of step 1 is left.
3. Push the tag. If the job fails because the trusted publisher is missing or has expired, add it and run the job again (or start the workflow by hand on `master`); the image and the GitHub release do not wait for it.
4. After each upload the job reads the version back from the registry and checks its provenance: a SLSA statement over the exact bytes it uploaded, made by this repository's `ci.yml` at the ref of the run. It waits up to five minutes for the registry. If the check fails, the version is already public and cannot be published again: look at it on npmjs.com, and if it is not what CI built, deprecate it (`npm deprecate`) and publish the next patch version. Running the job again does not hide the failure: a version the registry already has with the same bytes as this run's tarball is checked again (any ref of this repository's `ci.yml` is accepted then, since a later release may carry an unchanged package).

The trusted publisher is bound to the repository name, to the workflow file name `ci.yml` and to the `repository.url` of both `package.json` files, and it needs a GitHub-hosted runner and npm 11.5.1 or later (the Node pinned in `mise.toml` brings it). Change any of these only together with the trusted publisher.

A stricter choice is to leave `npm publish` off in the trusted publisher. The job then has to run `npm stage publish`, and a maintainer approves each version with two-factor authentication (`npm stage approve`).
