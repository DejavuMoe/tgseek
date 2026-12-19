# Automation

English | [简体中文](../zh-CN/guide/automation.md)

Most of what tgseek does starts with a message. Automation is everything that starts without one: a **goal** that keeps working toward an objective, a **scheduled job** that runs at fixed times, a **background task** that carries slow work off the conversation, and a **long-running sandbox job** for a big download or a build. This page explains each, what it is allowed to do, what happens after a restart, and how it counts against budgets and learning.

Open **Automation** in the console. It has three sections: **Scheduled jobs**, **Goals** and **Background tasks**. Long-running sandbox jobs are under **System & Security → Sandbox → Records & jobs** ([Assistant sandbox and toolbox](sandbox.md)).

## One rule for all of them: authority never grows

An automated run acts for **whoever created it**, with at most what that person may do:

- Every time a goal wakes up or a scheduled job runs, tgseek looks the creator's permissions up again. When a permission is gone, the goal is paused and the job stops running; it does not keep going on old rights.
- Work started by an **event** (the text other members wrote, a member joining, a webhook) never carries owner authority, and never has the `system`, `acl` or `code` permissions.
- A background task is confined to the conversation it was started in, unless an owner started it.
- A goal can hand slow work to a background task (under its creator's authority). A scheduled job or a background task cannot start another background task, so work cannot fan out further.

Created in the console, an item acts with owner authority.

## Goals

A goal is a long-running objective: *"Watch the release branch and tell the group when the build is green."* It wakes up on its own, keeps **notes** (a short Markdown page it reads and updates every time), and reports to its conversation.

### Creating and changing goals

- **In chat**, say what you want. The bot uses the `goal_manage` tool (it needs the **Task** permission, or an owner). Non-owners see only the goals of their own conversation and change only the ones they created. A conversation can have up to 20 active goals.
- **In the console**, **Automation → Goals → Create goal** has the same fields, and lets you edit the notes and triggers, **Run now**, **Pause** and **Resume**, and read the run history.

### When a goal wakes up

| Trigger | How it works |
| --- | --- |
| **Heartbeat** | Every N minutes (5 to 43 200), or never (0: only events and manual runs wake it). The service checks for due goals every 30 seconds |
| **Follow-up** | The bot can plan one more wakeup for itself with `schedule_followup` ("check this again in two hours"). A goal that was only a follow-up is finished once it has fired |
| **Chat keywords** | Words that appear in the conversation, not case-sensitive |
| **A member joins** | Groups only |
| **A webhook tag** | A webhook event with that tag arrives |
| **Manual** | **Run now** in the console |

Events are checked off the normal chat path, so a trigger never slows a conversation down. After an event wakes a goal it cannot be woken by an event again for five minutes.

### Active hours

A goal can have **active hours**, a daily window such as 09:00 to 18:00, so it does not wake you at night. Set it with two optional time fields in **Automation → Goals** (**Active hours start** and **Active hours end**), or ask the bot in chat; leave both empty for no limit. Times are `HH:MM` in the server's time zone (`TZ`), and the window may run past midnight (22:00 to 06:00).

Outside the window a heartbeat or follow-up that falls due does not run; the goal waits and its next wakeup moves to when the window opens. An event outside the window (a keyword, a member joining, a webhook tag) does not wake the goal, and it is not kept for later. **Run now** is not limited. Active hours change only when a goal may wake on its own; they give it no new permission.

### What a run does

A run is a short working session with the goal, its success criteria, its notes, its recent runs and related memories. The bot may use its tools, update the notes, plan a follow-up, mark the goal completed, or answer that there is nothing to do, in which case **nothing is sent**. Anything else is posted to the conversation as `🎯 <goal title>`. A run takes at most five minutes and at most three goals run at once.

If a run fails, it is tried again at the next wakeup. **Three failures in a row pause the goal** and the console shows why; fix the cause and **Resume**.

## Scheduled jobs

A scheduled job is something that happens at a time you choose (a cron schedule in the server's time zone), saved across restarts. The hours a job runs at are part of its cron expression (`0 9-18 * * *` runs every hour from 09:00 to 18:00), so a job has no separate active-hours setting. Create them in chat ("every weekday at 9 post the open issues") or in **Automation → Scheduled jobs**, which also offers a template wizard, **Run** (once now), **Dry run** (without sending anything), and **History**.

| Kind | What it does |
| --- | --- |
| **Digest** (`digest`) | A topic-grouped summary of a group or channel for a time window |
| **Web push** (`web_push`) | Fetches web pages or RSS feeds and posts what they say |
| **Active chat** (`active_chat`) | Starts a topic in a quiet group; it respects quiet hours |
| **Curfew** (`mod_curfew`) | Locks a group at night and restores its previous permissions in the morning |
| **Agent task** (`agent`) | Runs the bot with a plain-language instruction, using a fixed, safe subset of its tools (never the job, permission or system tools) |
| **Template** (`playbook`) | A read-only check provided by a plugin, such as watching a GitHub repository or a feed. The baseline moves only after the report was delivered |

Rules that apply to all of them:

- Non-owners can hold at most **five** jobs where they have the **Task** permission.
- Each run re-checks its creator's current permissions.
- **A one-time job** (a run time and no schedule) runs at most once. If the service restarts while it runs, it is not run again on its own, since that could repeat what it had already done. Its conversation gets one notice with **Run again**, for the person who created the job (a job made in the console has no button). Pressing it checks that person's permissions again and runs the job once; a second press does nothing.
- **Ended jobs and goals.** A one-time job that ran (or was missed, or cut off by a restart) is shown as **Ended**, not as paused, and a completed or cancelled goal likewise. They leave the default list: **Automation** lists them under **Ended** for 7 days and under **Archived** after that. Nothing is deleted and nothing runs again; the bot's own job and goal lists leave the archived ones out too.
- **History and cost.** **Record** shows every run of a job: when it ran, the outcome, the error, and the tokens and cost of its model calls. The list shows each job's tokens and cost over the last 7 days (a model without a price is shown as unpriced). An agent job's name and instruction, where it posts, its required tools and where failures are told can be changed with **Edit**; the schedule stays, and the job still runs with its creator's permissions. Hold **Delete** to remove a job.
- **Work records of scheduled runs.** A scheduled run adds to **Memory & chats → Sessions → Work records** only when it failed or when its result differs from the job's previous run; a check that found the same thing again leaves no record, and these records are never summarized by a model.
- **Five failures in a row pause a job**, or one permanent error does, and the owner is told.
- **A curfew that cannot lift the mute** (for example the bot is no longer an administrator in that group) keeps trying: after 1, 5 and 15 minutes, then every hour. The owners get one message in their direct chat the first time it fails. Until the mute is lifted the curfew cannot be deleted, moved to another group or given other times, because it holds the permissions to put back. Make the bot an administrator again and the group is unmuted by itself, or lift the mute by hand on the platform.

### Where an agent job runs and where it posts

An agent job has two places:

- **Runs in**: the conversation whose tools, files, memory and permissions the job uses. The sandbox and its files are there only when the job runs where the sandbox is allowed, normally an owner's private chat.
- **Posts to**: where its result goes. By default the same conversation.

An owner can keep a job running in their own private chat and have it post to a group or channel of the same platform account: in chat ("run it here and post to the channel"; `job_manage` `runIn` and `target`), or with **Edit** in **Automation → Scheduled jobs**. Changing only where it posts never changes its tools. Changing where it runs re-plans its tools for the new place, removes the ones that do not work there and says so; it never adds a tool by itself. Name a tool to add it. Before every run the bot checks both places again: the creator's permissions where it runs, and that the bot is still in the destination and may post there.

A result posted elsewhere may carry what the job read where it runs; the instruction decides what goes into it. Only an owner can send a job's result to another conversation.

### Tools a job must use

If a job depends on a tool (reading `notes/collected.md`, fetching a page, publishing to a channel), declare it as **required**, with an argument when it matters (`sandbox_read_file` with `path=notes/collected.md`). Then:

- a run that cannot use the tool where it runs stops before it asks a model, with the reason and what to change;
- a run that never called it, or whose call failed, counts as failed, whatever the model's reply says;
- the bot never swaps in another source for a required input.

The bot may suggest a requirement it read from the instruction (a path or an address it mentions). Suggestions are marked as such and change nothing until you accept them. A job that only writes text needs nothing.

### How a run ended

**History** shows each run's outcome:

| Outcome | Meaning |
| --- | --- |
| Posted | The result was sent |
| Done by its tools | Its own tools published or changed something (for example `channel_publish`), then it had nothing more to send. Nothing is posted twice |
| Nothing to post | It looked and found nothing worth sending |
| Missing tool | A required tool is not available where it runs |
| Step not done / step failed | A required tool was not called, or its call failed |
| The model could not do it | The model answered `[FAIL]` or called `job_finish` with `fail`; what it said goes only to the creator, in private |
| Model without tools | The job needs tools and only a model without tool support answered |
| Model error / timeout | The provider failed, or the run took too long |
| Destination unavailable / post failed | The bot is not running on that platform, left the chat, may not post there, or the platform refused the message |
| Post may have arrived | The send timed out or only part of a long message went out. It is never sent again by itself; **Run now** asks you first |

An automated run (a job, a goal wakeup, a background task) may also end with the `job_finish` tool: `skip` and `fail` work like `[SKIP]` and `[FAIL]`, and a `fail` stands even when the reply looks normal; `done` never replaces a required tool. Only automated runs have this tool.

A run that did not finish never counts as a success for the pause counter or for learning. The details of a run also list the tools it called and the tools it could not use, with the reason.

### When a run fails

The job's creator gets a short private message on the first failure of a streak and on every run whose result may have arrived: the reason, and what the run already did. An owner gets it in their own private chat; a member only if they already talk with the bot in private; a job made in the console tells every owner. An owner can send these messages to another chat of the same platform account, or switch them off (**Edit → Failure notices**). They never go to a channel, are sent once and never repeated. After five failures in a row the job is paused, as before, with its own notice.

### Checking a job

**Check** (or "check my jobs" in chat, `job_manage check`) reads a job without changing it and says what is wrong: a creator who lost a permission, a destination that is gone, a required tool that cannot be used, a file the instruction mentions but the job cannot read, a failed or uncertain last run. When a safe fix exists, it shows the change first: add tools the creator may use there, or, for an owner's job, run it in the owner's private chat and keep posting where it posts. **Apply** makes that change only if the job is still as it was checked; **Undo** puts it back while nobody changed the job since. **Check all** does the same for every job at once (the last run and where it posts for every kind; tools as well for agent jobs) and lists the ones that need attention. The dashboard says when a job's last run failed or may have arrived.

## Background tasks

A **background task** is slow, multi-step work that runs next to the conversation instead of in it, so the chat stays responsive. The bot starts one on its own judgement for long research or coding work, or because you asked ("do this in the background"), using `spawn_background_task`. A turn that reaches its time limit hands the rest of its work to a background task the same way.

- **Who can start one:** an owner, or a member with **Task** or **Code**.
- **Limits:** up to 2 running tasks per conversation and 4 in all, 30 to 1 800 seconds each (600 by default), at most 50 rounds of tool calls by default (**Background task max rounds**, `bgMaxIterations`, 5 to 100, under **System & Security → General**).
- **Result:** when a task ends, a summary is posted to the conversation it came from. If delivering fails, the task is marked failed. Files are not sent on their own: a task or sandbox job sends a file only when it asks for it explicitly (the *send file* action).
- **What others see:** the task's instruction and step log are shown only to whoever started it and to an owner. Other members of the conversation see the status, the title and the posted result.
- **Cancel:** ask the bot, or press **Stop task** in **Automation → Background tasks**.
- **History:** every task is stored with its steps, so **Background tasks** in the console shows the history after a restart too.

### After a restart

tgseek never resumes work in the middle. When the service starts again, every background task and sandbox job that was queued or running is marked **interrupted**, and so is a one-time scheduled job whose run was cut off (it is not run again on its own). Its conversation gets **one** notice with a **Run again** button:

- The button belongs to **whoever started the task** in that conversation. Pressing it checks that person's permissions again. The new run gets at most what they hold now (and what the first run had), and never `system`, `acl` or `code` when the original run came from an event. A sandbox job runs again only for someone who is still an owner, while the sandbox is on, and only with its exact original command. If that command could not be stored word for word (it carried a protected value), the notice has no button.
- The button works for seven days. Notices for a chat whose channel is down are retried, so they are not lost; a notice that is still undelivered after the seven days is dropped (and logged).

## Long-running sandbox jobs

An owner can have the bot start a command that runs for up to an hour next to ordinary commands (a large download, a build, a local service). They are started only from an owner's live conversation or the owner's own background task, never from a goal or a scheduled job. Two at a time, with a notice in the chat when one ends. Details are in [Assistant sandbox and toolbox](sandbox.md#long-running-jobs).

## Budgets and learning

- **Daily budgets apply.** Every model call of an automated run is counted against the daily token and cost budgets ([Models, costs and daily budgets](models.md)) before it starts. A run that is stopped by the budget is a stop, not a failure to retry. The optional owner exemption applies only to live work by an owner, not to goals, jobs or tasks.
- **Which model.** Goals, background tasks and agent jobs use the **Agent** model slot. When it is empty, the **Planner** model stands in, then the chat model. A digest uses the `digest` slot. See [Models](models.md).
- **Automated runs can teach, with care.** A finished goal run, agent job or background task may propose a lesson or a skill revision, judged by the **creator's current role**, and **every proposal waits for approval**. An owner's proposals arrive in the owner's private chat; a moderator's or a member's are listed only in the console under **Agent & RBAC → Learning**, and never reach an owner's chat. A run started by an event teaches nothing. The switch is **Learn from automated runs**; see [Learning](learning.md#learning-from-goals-jobs-and-background-tasks).
- **Where it is recorded.** Goals and their runs, jobs and their history, and every background task are stored in `./data/tgseek.sqlite`.

## When something does not run

| What you see | Likely reason |
| --- | --- |
| A goal is paused | Three runs failed in a row, or its creator lost the permission it needed. Read the run history, fix it, press **Resume** |
| A goal never reports | It woke up and had nothing to say. Look at its run history: **Nothing to do** is normal |
| A job reports "missing tool" | A tool it requires is not available where it runs. **Check** says why and what to change |
| A job's result did not appear, and history says it may have arrived | The send timed out. Look in the destination before you press **Run now**; it asks first so nothing is posted twice |
| A job stopped on its own | Five failures in a row, or a permanent error such as a plugin that was switched off. The owner got a notice; **History** has the reason |
| "Today's model budget is used up" | Raise the daily limit or wait for midnight; see [Models](models.md) |
| A task shows **Interrupted by a restart** | The service restarted while it ran. Press **Run again** in the chat notice, or ask the bot to do it again |
