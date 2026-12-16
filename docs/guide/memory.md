# Memory

English | [简体中文](../zh-CN/guide/memory.md)

tgseek remembers in layers. Each layer has one job, one owner and one place where it may be used. This page explains what each layer holds, who can see it, how to look at it in the console, and what it costs.

## The layers at a glance

| Layer | What it holds | Who it reaches |
| --- | --- | --- |
| **Global rules** | Up to 10 rules from the owner ("always answer briefly") | Every conversation |
| **Profile of a person** | Only what that person said about themselves | Only that person's own turns |
| **Conversation memory** | Facts, decisions and rules of one group, channel or direct chat | Only that conversation |
| **Standing notes** | A short `MEMORY.md` per conversation, the owner's `USER.md`, lessons in `LESSONS.md` ([Learning](learning.md)) | The conversation they belong to; `USER.md` and `LESSONS.md` only the owner |
| **Work records** (episodes) | Records of work the bot did earlier: the request, the tools, the result | Only the person the work was done for |
| **Session transcript** | The recent turns with their tool calls and results | Only the same person in the same chat or topic |
| **Summary** | Older talk of a busy conversation, folded into a few headings | That conversation |

Nothing crosses from one conversation into another, and a user id on one channel means nothing on another channel.

## What the bot learns on its own

After a turn with real content, a small model call looks for facts worth keeping. Where a fact may be stored is decided by the program, not by the model:

- Something a person says **about themselves** goes into their profile.
- Something about the **group or the work** goes into that conversation's memory.
- A **rule** ("from now on, …") is kept only when it comes from an owner, a moderator, or a person in their own direct chat. A member cannot set a group rule by saying it.
- A rule the owner states in their own direct chat is **proposed** with **Pin** and **Discard** buttons. Once pinned it applies everywhere.

When a new fact is close to one the bot already has, it decides whether to add it, fold it into the old one, replace the old one or skip it. It can never replace a pinned memory, a rule from someone who may not set rules, or a memory about another person.

Under **System & Security → General → Self-learning & evolution → Learning modes → Facts and profiles** you can set this to **Ask first** (each fact waits for an owner under **Agent & RBAC → Learning**) or **Off**. The same small call also notices when a message corrects or praises the answer before it; what the bot does with that is described in [Learning](learning.md).

## Profiles: what the bot knows about a person

A profile holds up to 30 entries, and every entry is one of two kinds:

- **Everywhere**: how to address and answer the person (name, language, tone, length). It follows them into every group on the same channel.
- **Direct chat only**: everything else (where they live, what they work on). It is used only in their own direct chat with the bot.

A profile is used only when that person is the one speaking. Other members never receive it, and the bot will not tell one member what it knows about another.

Anyone can ask the bot *"What do you know about me?"* and *"Forget that about me"* or *"Forget everything about me"*. In a group the bot lists only the entries that are used everywhere.

In the console, **Agent & RBAC → Memory & chats** has **People** in the list on the left. It shows everyone with a profile; **View** opens a person to read or delete entries.

## Nothing is forgotten silently

A memory that is replaced by a newer fact, merged with a duplicate, pushed out when the limit is reached, or archived after half a year without use is **retired**. A retired memory is no longer recalled, but it is kept for 30 days.

Under **Agent & RBAC → Memory & chats**, open a conversation (or a person under **People**) and press **Retired (n)** to see what was retired, why, and what replaced it. **Restore** puts it back. Restoring is refused when the same text already exists, or when a person's profile is full.

Every night the bot tidies each conversation's memory: exact duplicates and near duplicates are merged, expired entries are removed. Pinned memories and the owner's global rules are left alone, apart from removing exact unpinned duplicates. A conversation's rules are never reworded or merged by the model either; only rules with the same text are joined.

**When the global rules are full.** There are at most 10, because every conversation carries them. When you ask for an eleventh, the bot does not refuse: it merges the new rule into the rule most like it, or, if it is like none of them, merges the two most alike rules into one and keeps the new one beside it. It tells you the merged text, and **Agent & RBAC → Learning** lists the merge with **Undo**, which puts the original rules back. A rule the persona already says is not stored twice; in **Memory & chats**, a global rule that repeats the persona is marked **Also in persona**, so you can drop one of them.

## Recall: when memories are used

Before answering, the bot looks for memories about the message. It matches words and, when an [embedding model](#models-and-cost) is assigned, meaning. A memory is added to the prompt only when the match passes a floor, so a question about something else gets no memories at all. Pinned memories and rules are always included.

Each memory in the console shows where it came from (stated by a person, learned from a conversation, written by the owner in the console), how often it was used and when it was last used.

## Standing notes

- `MEMORY.md` in a conversation is a short note written from that conversation's memories and refreshed at night when they change. A note the bot wrote starts with a marker line (`<!-- tgseek:generated … -->`). Delete that line, or write the file yourself, and the bot never overwrites it again.
- `USER.md` (global) is the owner's own note about themselves. It is read on the owner's turns.
- `LESSONS.md` (global) mirrors the general lessons the bot learned ([Learning](learning.md)): it is rewritten when they change, and a line you add or delete there adds or retires a lesson. The lessons that fit a message are picked for each turn; the file itself is not pasted into prompts.

All three are plain Markdown files in the knowledge base and can be edited under **Agent & RBAC → Memory & chats** in the **Knowledge** view, where they carry the label **Bot's note**. They are not searched and cannot be shared.

## Work records: looking up earlier work

When a person stops talking to the bot for half an hour, or after 12 turns in a row, the bot writes a short record of that stretch: what was asked, which tools ran, the result and how it ended.

Later the person can ask *"What did you find when you checked the server last week?"* and the bot looks the record up. While the transcript of that work is still kept, it can also show the steps.

- A person finds only **their own** records, in the conversation where the work happened.
- A record of work that needed special rights is shown only while the person still has those rights.
- Anyone can ask the bot to forget their own records. The owner can clear a conversation's records for everyone.
- A conversation keeps its latest 2 000 records.

In **Agent & RBAC → Memory & chats**, switch the view to **Sessions** and open the **Work records** tab. It lists the records of a conversation, deletes them, and has **Record now**, which writes the records of all finished work without waiting for the half hour.

**System & Security → General → Self-learning & evolution → Work records** has the mode (the setting `episodeMode`):

| Mode | What happens |
| --- | --- |
| **Summary** (`summary`, default) | A small model call writes the title and result of a stretch that used tools or ran for three turns or more. Shorter exchanges are recorded without a model. |
| **Outline** (`outline`) | No model call. The record is built from the request, the tool names and the end of the reply. |
| **Off** (`off`) | No records are written. Existing ones stay until you delete them. |

Work records come to mind by themselves: when a message resembles earlier work of the same person in the same conversation, the turn carries up to two one-line notes (date, title, how it ended) and a hint that `session_search` has the details. They are found by words and, with an `embedding` slot assigned, by meaning. **Off** switches the notes off too.

## Searching the chat history

Every member who may talk to the bot can ask it to find an earlier message of the conversation by keyword (*"find the message about the invoice"*). The bot answers with short snippets and links. Listing everything a person wrote, listing a time range and exporting the history stay with moderators and the owner.

## Models and cost

One chat model is enough for everything on this page. Two optional slots under **Models** change what it costs and how well it works:

- **`fast`**: a cheap model for the background work above (extracting memories, deciding how to store them, summaries of work records). When it is empty, the `digest` model answers, then `guard`, then `chat`.
- **`embedding`**: an embedding model adds search by meaning to memory recall and to the [knowledge base](knowledge-base.md). Without it, both work by words only.

What the background work adds:

| Work | Model calls |
| --- | --- |
| Extracting memories (and noticing corrections) | One small call per answered turn with real content; a second one when similar memories already exist |
| Learning from a turn | One small call, only for a turn that was corrected, recovered from a failure, used three or more tools or was asked to be remembered ([Learning](learning.md)) |
| Work records in **Summary** mode | One small call per stretch that used tools or ran for three turns or more |
| Nightly tidy-up and notes | A few calls per conversation whose memories changed |

The **Dashboard** shows model use by purpose (chat, memory extraction, compaction, learning, digests, goals, background tasks, jobs, imports), so you can see what each part costs.

## Where the data lives

Memories, profiles and work records are in `./data/tgseek.sqlite`. The notes are Markdown files under `./data/memory/`. Back up the whole `./data` directory together with `.secret_key`.

When a conversation is removed in the console, its memories, work records, notes and summary go with it.
