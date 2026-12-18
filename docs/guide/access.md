# Who may talk to the bot

English | [简体中文](../zh-CN/guide/access.md)

In a new installation only owners get answers. Everyone else is ignored until you open the group. This page explains how to open a group, what members and owners see while it is closed, and the per-conversation settings that decide when the bot joins in, in which language it posts its own notices, whether answers appear while they are written, and whether members may ask to be muted themselves.

For finer permissions (moderation, tasks, the sandbox), see [Getting started](getting-started.md#9-let-members-talk-to-the-bot) and **Agent & RBAC → RBAC & verification**.

## Owners and everyone else

- **Owners** are people you paired with a one-time code (**Channels → Owner identities**). They can always talk to the bot, in private chats and in every group, and only they can change settings by chat.
- **Everyone else** needs the **Chat** permission in the place where they write. Without it the bot does not answer. In a private chat a person without **Chat** is dropped before anything is stored, and nothing is sent back.

## One choice per group

For each group the bot is in, you choose one of three:

| Choice | Who gets answers |
| --- | --- |
| **Owners only** | Only owners. This is where every group starts. |
| **Group admins** | Owners and the administrators of that group, as the platform reports them. |
| **Everyone** | Every member of the group. |

The choice sets only the **Chat** permission of the **Group admins** and **Everyone** rows of that group. Other permissions and rules you gave to single people are not touched. Narrowing a choice removes only **Chat**.

One exception: a rule that gives group admins **Chat** for every conversation (set under the permissions page, or by the bot with `acl_grant`, scope `global`) opens every group to its admins. The choice for one group cannot take that away, so the console shows **Group admins** for such a group even after you pick **Owners only**. Remove that rule to close the groups again.

You can make the choice in three places. They all do the same thing.

1. **The Dashboard.** The checklist step **Decide who may talk to the bot** (and the card **Who may talk to the bot**) lists every group the bot is in. Pick a choice per group; it is saved at once. The step is done when no group is left without a choice. A group the bot has not joined yet is not listed: when the bot is added, the owners are asked in their private chat.
2. **Buttons in a private chat.** See the next section.
3. **Agent & RBAC → RBAC & verification.** The permission matrix has the same choice as a shortcut for the group, next to the full table.

## When a member talks to a closed group

If someone without **Chat** mentions the bot or replies to it in a group, two things happen:

- **The member** gets one short notice, "not enabled for members here yet", at most once every six hours per group. Nothing else is said and nothing the member wrote is kept for answering.
- **The owners** of that channel instance get a private message from the bot with three buttons: **everyone**, **group admins only** or **keep it closed**. One press makes exactly the same change as the choice on the Dashboard. The message does not contain what the member wrote.

**Keep it closed** takes **Chat** away from both **Group admins** and **Everyone**, so the group really is closed afterwards. It is also remembered: the owners are not asked about that group again. The member notice still appears, throttled as above. You can change your mind at any time on the Dashboard.

Buttons work for seven days. When you press one, the bot checks again that you are an owner, that the group is still known and that the bot is still in it.

The notice that the bot was added to a group carries the same buttons while the group is not open yet. It is sent when someone else added the bot, and also when an owner added it.

Direct messages from strangers are still dropped without any notice: nothing is stored and nothing is sent.

## The Dashboard checklist

The first-run checklist now has five steps: model, channel, owner, **Decide who may talk to the bot**, and **Send a test message**. The last one sends a short message to the private chat of every owner, so you know the bot can reach you. If no owner is paired yet it asks you to finish the owner step first. The Dashboard also shows hints under **Worth a look**; one of them says that the bot is in groups but none is open to members or group admins. It shows only while at least one group is still undecided; groups you chose to keep closed do not trigger it.

## When the bot joins in

This is set per conversation and matters in groups only. Open **Agent & RBAC → Memory & chats**, pick the conversation and press **Conversation**.

| Setting | What it does |
| --- | --- |
| **Keep listening after an answer** (`followup`, the default) | After the bot answered a member, that member's next messages in the same conversation and topic get an answer without a mention, for **Keep listening for (seconds)**: 180 by default, 30 to 900. |
| **Only when called** (`strict`) | The bot answers only a mention, a reply to one of its messages or a wake keyword. Random remarks and self-service requests such as *"mute me"* still work when you turned them on. |

In `followup` mode the window closes by itself:

- when anyone else writes in between (another member, an anonymous group admin, another bot, a slash command),
- when the member replies to someone else, mentions someone else, forwards a message or sends a command to another bot,
- after three follow-ups in a row without addressing the bot (only a mention, a reply to the bot or its wake word starts the count over; an answer never does),
- when you change the group's mode,
- when the time is up.

A message that is only a photo or a file, without text, and a slash command never count as a follow-up. A command for another bot (`/help@other_bot`) is left to that bot. There is one window per group and topic, for the member who was answered last. The rules are fixed; no model decides whether a message was meant for the bot.

A turn that nobody asked for (a random remark, a follow-up or a self-service request without a wake word) fails silently: if it runs into a limit or an error, the bot says nothing instead of posting a notice. A random remark never uses tools.

A moderator or owner can also set this in chat, for example *"in this group, only answer when mentioned"* (`mod_config_chat`).

## Members muting themselves

Muting, banning, deleting messages, pinning and the group's settings all belong to one permission, **Moderation** (`mod`). Give it to **Everyone** and every member can mute or ban any other member through the bot. Do not do that for a game.

For the common case there is a separate switch that needs no **Moderation** at all: a member asks the bot to mute *them*, for example in a "mute me" lottery that a rule or the persona describes.

- **Where:** **Conversation → Members muting themselves**. Pick the longest mute a member may ask for: up to 10 minutes, 1 hour or 1 day. **Not allowed** is the default.
- **In chat:** a moderator or owner can say *"let members mute themselves here, 10 minutes at most"* (`mod_config_chat`).
- **No wake word needed:** once a self-service action is on in a group, a message that opens with the request (*"mute me"*, *"mute me for 5 minutes"*, *"kick me"*, *"delete my last message"*, *"remind me in 10 minutes"*, and the usual Chinese wordings) is answered without a mention or a wake word. The phrases are a fixed list. A request for a mute, for leaving or for deleting has to be the whole message, with at most a duration or a number and a word of courtesy; a reminder has to open with the request. A forwarded message, one that replies to or mentions someone else, *"don't mute me"* or *"he muted me"* does not count. This works in every engagement mode. Checking a message against the list calls no model; a wording that is not on the list simply needs a mention or a wake word, as before.

What it does and does not do:

- Only the person who asked is muted. The bot has no way to point this at someone else, whatever the message says.
- It works for anyone who may talk to the bot in that group (see the choice above). Someone the bot does not serve gets nothing.
- A request for longer than the limit is shortened to the limit, and the bot says how long the mute really is. The shortest mute is 30 seconds.
- Owners, the group's creator and its admins are never muted; platforms do not let a bot mute them.
- A member cannot lift their own mute. A moderator does that (*"unmute him"*), or it ends by itself.
- It happens only in answer to the member's own message, never from a scheduled job, a goal or a background task.

If a rule or the persona promises members an action and this switch is off, the bot declines and says that the member may not have it do that here.

## Self-service and limited moderation

Select a group in the permission matrix or open its conversation settings. Each of the four switches starts off. Members need `chat` and the bot needs the corresponding platform rights. `/me` and `/help` show which actions are available here.

| What a member asks | What the switch allows |
| --- | --- |
| Mute me for ten minutes | A mute up to the group's limit. Members cannot lift their own mute. |
| Let me leave | Remove the speaker and allow them to rejoin. No ban. |
| Delete my last message | Delete only the speaker's recent messages and the bot's own answers to them within the configured window. |
| Remind me to drink water in an hour | A **public reply in this group**. Up to three pending reminders per person per group, at most 30 days ahead. Members can list or cancel their own reminders. Keep private information out. If the platform times out, the bot skips any automatic retry to avoid a duplicate. |

To **let a helper delete only messages from the last 15 minutes**, grant that person `mod`, select only `mod_delete_batch` and set a 15-minute window. Messages of unknown age are skipped. You can also cap mute duration. Grants combine and the widest applicable grant wins. Check for full access through another role first. Limited moderators cannot pass that grant on.

Giving `mod` to everyone lets members act on others. The chat tool refuses this grant and the console asks for separate confirmation. Use the group switches for self-service.

If a member asks for a disabled self-service action, the bot can notify owners at most once per group and category every 24 hours. The private notice contains the group name, the category and buttons. **Keep off** suppresses that suggestion for 30 days. Changing the group's self-service switches invalidates earlier buttons. A rule, persona or skill saved through a tool can also prompt a warning about a missing switch. The save succeeds and the switch stays unchanged.

## Group rules

Some moderation should happen on every message without asking a model: it costs no tokens and is the same every time. Each group has its own set of such rules, all off until you switch them on.

- **Where:** **Agent & RBAC → RBAC & verification**, choose the group, **Group rules**. Change what you need and press **Save**. Only the console changes these rules; the bot cannot, whatever anyone tells it.
- **Too many messages in a row:** a member who reaches the set number of messages within a few seconds is muted for a while; optionally the burst is removed too.
- **What members may not send:** links, forwarded messages, stickers, photos, videos and files, or commands meant for another bot. Such a message is removed; optionally the bot says why in the group. Links are read from the text: a link hidden behind other words is not seen.
- **Blocked words:** a message with one of the words (one per line) is removed. Case and full-width or half-width forms do not matter. An English word counts only as a whole word (`ass` does not catch `class`); anything else counts wherever it appears.
- **Welcome:** a greeting when someone joins, with `{name}` for the newcomer and `{group}` for the group. With join verification on, it is sent after the newcomer passed. Someone who leaves and joins again is not greeted again within ten minutes. It can remove itself after some minutes.
- **Remove notices after a while:** the rules' own notices, and the "slow down" and "this group is not open" notices, are removed after the time you choose.
- **@admin:** a member who writes `@admin` or `@admins` makes the bot mention the group's admins, at most once every 5 minutes per group.
- **Raid:** when many people join within a short time, they and everyone who joins in the next minutes are muted until it is over; a newcomer answering join verification is held by the quiz instead, and passing it lifts both. A restart ends a raid.
- **On Telegram only** (needs `channel-telegram` `2.7.0` or newer): remove service messages (joined, left, pinned, title or photo changed, video chat, topics); a message sent as a channel that is not the group's own linked channel is removed, or removed and that channel banned (this needs `2.7.0`: an older plugin cannot tell the linked channel apart, so the rule does nothing there); posts the linked channel pins in the group are unpinned.

Who is never touched: owners, the group's admins, anonymous admins and other bots. The bot acts on a member only when the platform confirms they are not an admin; when it cannot tell, it does nothing and writes that down. The bot needs the platform's rights to delete messages, restrict members and pin; a channel that cannot moderate at all shows a notice above the rules.

**Rule log**, below the rules, lists what the rules did in the last 30 days: the rule, what was done, to whom and whether it worked. A moderator of the group can also ask the bot (*"what did the rules do today?"*).

## Join verification questions

When join verification is on for a group, a new member answers one short multiple-choice question. The questions are written by the model in the **Join guard** slot and kept in a library, one per language:

- **They accumulate.** A question stays in the library and is asked again, in random order and never twice in a row. Once the library is full (30 questions per language by default), verifying a new member costs no tokens.
- **They wear out.** A question is dropped after it was asked 25 times, and one new question is written in its place, so answers that were passed around stop working.
- **You can ask for more.** In your direct chat with the bot or in a group, say *"write 20 more verification questions"* or *"replace 10 verification questions"*; *"how many verification questions are there?"* shows the library. The bot answers with counts only, never a question. A language holds at most 200.
- **In the console**, **Agent & RBAC → RBAC & verification → Question library** shows how many questions each language holds and when they were written, with **Generate** and **Rotate**.
- **Without a model** in the Join guard slot, questions come from built-in generators (dates, numbers, word meaning). They cost nothing and are different every time.

## The language of the bot's own notices

What the bot posts on its own comes in Simplified Chinese or English: pairing, error and status notices, rate limits, join verification (the questions too), the access notices above and learning notices. The language is chosen per conversation, so a group sees notices in its own language.

- **Default for every conversation:** **System & Security → General → Default notice language**. A new installation takes the language you chose in the setup.
- **One conversation:** **Conversation → Notice language**, or ask the bot in a private chat.

This does not change the language of answers: the bot still answers in the language people write in (unless the persona says otherwise). The console shows its error messages in its own language.

## Streaming answers

By default an answer appears while it is written: as a draft that grows in a private chat, and by editing the "thinking" message in a group, on platforms that can do that. Where a platform can do neither, the bot shows the typing indicator and sends the finished answer. While tools run, one short line tells what the bot is doing, such as "Searching the web…".

To get only the finished answer in one conversation, set **Conversation → How answers appear → Only the finished answer**. The "thinking" message still shows.

On platforms that let a reader stop a draft (Telegram, with `channel-telegram` `2.2.0`), stopping it ends the answer: what was written so far stays as the reply and no error notice follows. See [Telegram](channels/telegram.md).

If answers do not stream, see [Troubleshooting](troubleshooting.md#answers-do-not-stream).

## Voice replies

The bot can send its answer once more as a voice message. It needs a speech model in the `tts` slot (**Models**) and a platform that can send voice messages. Set **Conversation → Voice replies** for one conversation:

- **Off** (default): text only.
- **When asked by voice**: an answer to a voice message is also sent as a voice message.
- **Always**: every answer someone asked for is also sent as a voice message.

The text answer is always sent first and stays the answer of record: it is what the bot remembers and what you can search. What the text hides or cannot be read out is not spoken: a spoiler, a collapsed block, code and tables are left out. An answer too long to speak (more than about 4,000 characters) is sent as text only, and so is every answer when the speech model fails or the asker's daily budget is already used up; no notice follows. Speech counts against the daily budgets of the person it was read to: the text read aloud is counted as input tokens, and its cost is recorded when the speech model has a price per million characters. Keep that in mind before choosing **Always** in a busy group. See [Voice, images and search by meaning](multimodal.md).

## A new message while an answer is being written

By default a message you send while the bot is still working on your previous one waits: it is answered next, as its own turn.

Set **Conversation → A new message while an answer is being written → Add it to the current answer** to change that for one conversation. The words of your new message then reach the answer in progress the next time the bot finishes a step (a search, a tool), as your own addition: "also check last year", "make it shorter". The bot marks such a message with 👀 where the platform has reactions.

- **Only your own answer.** In a group, a message joins only the answer to the person who sent it, in the same topic. Nobody adds to an answer meant for someone else.
- **Only your own plain words.** A message with a picture, a file or a voice note, a command, a forwarded message and a reply to someone else's message still wait for their own turn.
- **Nothing is lost.** A message that comes too late (the bot is already writing its final answer) is answered next, in the order it was sent.
- In a group the message has to address the bot (a mention, a reply to it, a wake word). A remark the bot would only pick up in its follow-up window is not added to the answer.
