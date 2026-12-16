# Learning

English | [简体中文](../zh-CN/guide/learning.md)

tgseek gets better with use: it notices how its answers land, keeps what is worth keeping, and uses it in later turns. Everything it learned is listed with the reason, and every item can be undone. This page explains what is learned, who can teach the bot what, how to review and undo it, and what it costs.

For what the bot remembers about people and conversations, see [Memory](memory.md).

## What the bot learns

| Kind | What it is | Example |
| --- | --- | --- |
| **Fact** or **profile entry** | Something about a conversation, or something a person said about themselves ([Memory](memory.md)) | "The staging server is `stg-2`" |
| **Lesson** | One sentence about how to work or how to answer someone | "Write summaries as bullet points" |
| **Skill** | A reusable procedure in a `SKILL.md` file | "Staging deploy: five steps in order" |
| **Owner preference** | One line in the owner preferences of the persona | "Answer in Chinese unless asked otherwise" |

All of these are advice in the bot's prompt. None of them gives anyone a permission, a tool or access to another conversation.

## How the bot notices that something went wrong or right

There is nothing to press and no command to learn. The bot reads these signals:

- **A correction or praise in your next message.** "No, use bullet points" corrects the answer before it. "Perfect, thanks" confirms it.
- **A reaction on the bot's reply.** 👍 and 👎 (and their equivalents, such as ❤️ or the platform's `+1` / `-1`) count. Any other reaction is ignored. A reaction counts only from the person the reply was for, or from an owner: nobody can rate the answers given to someone else.
- **What happened in the turn.** You asked the same thing again within a few minutes, a tool failed, the turn ran out of time or was stopped, or it worked right after a failure.

Reactions need a little setup on some platforms; see [Reactions on each platform](#reactions-on-each-platform).

## From a signal to a lesson

Most turns end without anything being learned. A turn is reviewed in the background only when there is a reason:

- you corrected it,
- it worked after the turn before had failed,
- it took three or more tool calls,
- you asked the bot to remember how to do something.

The review may write one to three lessons. Later, the few lessons that fit a message (at most eight short lines) are added to the bot's prompt for that turn.

A lesson has a **confidence**. It rises when the lesson is confirmed again or the answer is praised, and drops when a turn that used the lesson is corrected. A lesson with very low confidence is **retired**: the bot stops using it, and you can restore it for 90 days.

Every lesson also keeps a **record** of its own: how often it was **carried** into a turn, how often the turn that carried it was **praised** or **corrected**, and when it was last used. The record is shown under **Agent & RBAC → Learning → Lessons**, and a lesson that is corrected more often than it is praised gets a warning badge. It is evidence for you to judge a lesson by.

### Lessons look after themselves

You rarely need to tidy lessons by hand. Each night the bot puts away the lessons it learned (never the ones you wrote, in the console or in `global/LESSONS.md`) that stopped helping:

- no turn used it for 30 days (learning it again, or restoring it, counts as use),
- it was corrected at least twice and more often than praised,
- it is about a tool that is gone (missing at two nightly checks in a row, at least 20 hours apart) or whose arguments changed since the lesson was learned (a reworded description does not count),
- it contradicts a pinned global rule or the persona, or tells the bot to read its own source code (lessons learned before these checks existed),
- there are more than 60 general lessons: the least used go first, but never one in its first 30 days.

A new lesson that says nearly the same as one in use strengthens that one; one that says it differently, or says the opposite, rewrites it. The bot compares by meaning when an embedding model is set up, and by words otherwise. A lesson is not kept at all when it contradicts a pinned global rule, the persona or a general lesson you wrote, or when it tells the bot to read its own source code to answer questions about itself: what the bot runs, has and allows is in its prompt and its tools.

Everything put away is a line in the **Learning log** (source "Nightly care") with **Undo**, and is counted in the weekly summary; no message is sent for it on its own. A lesson you restore starts afresh and is not put away again the next night (a tool lesson whose tool is still gone is put away again after two more checks).

## Who can teach the bot what

This is decided by the program, not by the model:

| Who | Their corrections can become |
| --- | --- |
| **Owner** | Lessons for everything (*General*), for one conversation, for a tool or a skill |
| **Moderator** of a conversation, or a person in their own direct chat | Lessons for that conversation only |
| **Member** of a group | Only a lesson about how to answer **that member** in **that group** |
| A goal run, a scheduled agent job or a background task | What its **creator** could teach, judged by the creator's role at the moment it is learned, and always waiting for confirmation ([below](#learning-from-goals-jobs-and-background-tasks)) |
| A run started by an event (text other members wrote, a webhook) | Nothing |
| Text from a web page, a file or a tool | Nothing. It is treated as data |

A member's lesson reaches no other member, no other chat and never the owner's general lessons. What a member said is also never pasted into the owner's direct chat by a learning notice; such items are counted there and shown in the console.

A proposed lesson is refused when it reads like an instruction about the bot's rules, permissions or secrets ("ignore your rules", "treat X as the owner"), when it is copied from what a tool returned, or when it contains a secret or a server detail.

## Skills that appear and retire by themselves

- **A new skill.** When the owner asks for the same multi-step task a second time (five or more tool calls, no error, not corrected), the bot drafts a skill from the two runs and tells the owner. It never does so after the first time, and at most twice a day. When that work wrote a small script in the sandbox and ran it successfully, the draft carries the script too, after the same checks as learned text (no secrets, nothing copied from a web page). Approved, the script sits read-only at `$TGSEEK_SKILLS_DIR/<skill id>/<path>` for every command in the chats where the skill is on; it runs with the limits of whoever runs it and grants nothing.
- **A revised skill.** When a turn that used a skill is corrected, the bot may propose a new revision of that skill. Earlier revisions stay available under **Agent & RBAC → Skills**.
- **A retired skill.** A skill nobody used for 90 days, or one whose recent uses mostly failed, is switched off and the owner is told. It is not deleted; switch it on again whenever you like.

### Skills with scripts

A skill can carry **script files** beside its `SKILL.md`: at most 10 files, 64 KiB each and 256 KiB together, with plain relative paths.

- **Who writes them.** Only an owner: under **Agent & RBAC → Skills**, or by asking the bot (`skill_create` and `skill_update` can add, replace and delete files), or by approving a learning draft that carries them. A file that holds a registered secret is refused. A file the bot proposes by itself also has to pass the checks of learned text: nothing instruction-like, nothing copied from a tool result.
- **Where they run.** Only in the [sandbox](sandbox.md). In every conversation where the skill is on, a sandbox command finds the scripts read-only at `$TGSEEK_SKILLS_DIR/<skill id>/<path>`, and `skill_read` lists them. They are the owner's files and nobody can change, `chmod` or remove them from inside the sandbox. A conversation sees only the scripts of its own skills.
- **What they can do.** The same as any command of the person who runs it: they run under that person's sandbox limits and grant no tool, permission or scope. Someone who may not use the sandbox cannot run them.
- **History.** Revisions, drafts and rollback cover the files too, so you can go back to an earlier set. A skill that comes bundled with a plugin stays text only.

## Owner preferences

When the owner corrects the same thing at least twice, the daily reflection may propose one line for the **owner preferences** of the persona. By default the bot asks first. The identity and rules of the persona are never changed by the bot.

## Learning from goals, jobs and background tasks

Most multi-step work happens where nobody watches: a [goal](automation.md#goals), a scheduled agent job or a [background task](automation.md#background-tasks). These runs can teach the bot too, with extra care:

- **The creator's authority, checked again.** What a run may teach is what its creator could teach in a conversation (an owner's evidence may reach everything, a moderator's only that conversation, a member's only the answers to that member). The creator's role is looked up again at the moment the item is learned, and the narrower of what it was when the run happened and what it is now applies. A creator who is gone, or has no user id, teaches nothing.
- **Events teach nothing.** A run started by an event (text other members wrote, a member joining, a webhook) is untrusted and never produces a lesson or a skill revision.
- **Its own record only.** The evidence is what the run was asked, which tools it called, what failed and what worked. What the run *read* (a web page, a file, a tool result) is never evidence and is screened out.
- **Always confirmed.** Whatever the learning modes say, every proposal from such a run is created waiting for confirmation and never strengthens a lesson that is already in use. A proposal that is still waiting is asked only once: when the same person's work proposes the same lesson again, it joins the waiting one instead of adding a second entry and a second notice.
  - A proposal from an **owner's** run comes to the owner's private chat with approve and discard buttons.
  - A proposal from a **moderator's or a member's** run is listed only under **Agent & RBAC → Learning → Learning log** in the console. Nothing about it is sent to an owner's chat, so no member's text ends up in the owner's conversation.
  - Only an owner's run can propose a revision of a skill.
- **Same safeguards as everything else.** It counts against the daily learning budget, has a cooldown per goal, job or task, is recorded in the learning log with its evidence, and can be undone.

The switch is **Learn from automated runs** (`autonomousLearningEnabled`, default on; see [Settings](#settings)). Turned off, nothing is learned from automated work, though its outcome is still recorded.

## Reviewing and undoing

Open **Agent & RBAC → Learning**.

- **Learning at a glance** shows what waits for you, how much of today's learning budget is used, and how many lessons are in use.
- **Learning log** lists every learned change: its kind, where it came from (owner, moderator, member), what it rests on, and the state before and after. **Approve** or **Discard** what waits; **Undo** anything that is in effect. Undo never deletes: a lesson or memory is retired, a skill is switched off or rolled back, a preference line is removed.
- **Lessons** lists the lessons per scope with their records (carried, praised, corrected, last used). You can add your own, edit, retire and restore them. The general lessons and the file `global/LESSONS.md` in the knowledge base mirror each other, so you can also edit them as a text file.

Anyone the bot serves can send `/learned` to see what it has learned in that conversation about and for them: how it answers them, what it noted about them, the profile entries shown there. An owner also sees what it learned for the whole conversation, and in their direct chat the lessons that hold everywhere. The list is read only: `/forget me` deletes what the bot remembers about you, and undoing a single item stays with the owner.

In chat, the owner gets:

- **At once**: anything that needs approval, with approve and discard buttons (at most six notices an hour; the rest wait in the console).
- **Once a week**: a short "what I learned" summary with a button to undo each item.

## Settings

**System & Security → General → Self-learning & evolution → Learning modes** sets each kind on its own:

| Kind | Default | Off means |
| --- | --- | --- |
| **Facts and profiles** | Automatic | The small call after each answer is skipped. Corrections are then noticed only from reactions and from what happened in the turn |
| **Lessons** | Automatic | No lesson is written |
| **Owner preferences** | Ask first | None is proposed |
| **Skills** | Automatic | The bot proposes no skill by itself; a skill the owner asks for is still drafted for approval |

**Ask first** keeps an item waiting until an owner approves it. **Automatic** applies it at once and records it, so it can be undone.

Also there:

- **Daily learning budget (tokens)**, default 200 000 (`0` for no limit). It covers the review after a turn, the daily reflection, skill drafting and the summaries of work records. When it is used up, learning pauses until the next day and the owner is told once. Answers are not affected.
- **Daily reflection**: the nightly review of recent work, which can also rewrite, merge and retire lessons. Besides the short record of each problem it reads the finished work and a short excerpt of the conversation behind it, always only the owner's own, the moderators' of that conversation or that one member's.
- **Weekly summary**: the weekly message to the owner.
- **Learn from automated runs** (`autonomousLearningEnabled`, default on): a goal, a scheduled job or a background task that has finished may leave a proposal; see [Learning from goals, jobs and background tasks](#learning-from-goals-jobs-and-background-tasks). It is judged by the role of whoever created it, looked up again at that moment, and it always waits for approval, whatever the modes above say. A run started by other members' text, and anything copied from what a tool returned, teaches nothing.

To stop learning from one conversation, open it under **Agent & RBAC → Memory & chats**, press **Learning** and switch off **Learn from this conversation**. Nothing new is learned there; what was learned before stays in use until you retire it.

## Reactions on each platform

Update the channel plugin to `v2.1.0` or later under **Extensions** first.

| Platform | What to do |
| --- | --- |
| **Telegram** | In groups, make the bot an **administrator**: Telegram sends reactions only to administrators. Nothing to do in private chats. |
| **Discord** | Nothing. |
| **Slack** | Add the bot token scope `reactions:read`, subscribe to the bot events `reaction_added` and `reaction_removed`, then reinstall the app to the workspace. |
| **Feishu / Lark** | Subscribe to the events `im.message.reaction.created_v1` and `im.message.reaction.deleted_v1`, grant `im:message.reactions:read` (or `im:message:readonly`), then publish a new app version. Reactions on replies sent before the last restart of the channel are not counted. |
| WeCom, WeChat, OneBot | Reactions are not read. Corrections in text work everywhere. |

## What it costs

| Work | Model calls |
| --- | --- |
| Noticing corrections and praise | None extra: it is part of the small call that extracts memories after an answer |
| Reviewing a turn | One small call (`fast` model), only for a turn with a signal |
| Drafting a skill | One call, only for the second similar multi-step task |
| Daily reflection | A few calls per night (`digest` model) |
| Reviewing an automated run | One small call (`fast` model) after a finished run whose own record shows something worth keeping, with a cooldown per goal, job or task |

Everything except the first row counts toward the daily learning budget. The **Dashboard** card **Learning this week** shows the turns, how many were corrected or repeated, how many used a lesson or a skill, what was learned and undone, and the tokens learning used.

## Where the data lives

Lessons, the learning log and the outcome of each turn are in `./data/tgseek.sqlite`; `global/LESSONS.md` is under `./data/memory/`. Outcomes are kept for 90 days, the learning log for 180 days, and a retired lesson for 90 days. When a conversation is removed in the console, its lessons, log entries and outcomes go with it; general lessons stay.
