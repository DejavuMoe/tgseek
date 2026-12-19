# Moderation and join verification

English | [简体中文](../zh-CN/guide/moderation.md)

Open **Agent & RBAC → RBAC & verification** and select the group. Check that the channel supports moderation and that the bot is an administrator with the rights it needs, such as deleting messages, restricting members or unpinning posts. Test with an ordinary member's account. Owners and group admins are exempt from member rules.

## Set rules that work without a model

**Group rules** start off. Turn on one at a time and check the **Rule log**. Only the console can change these rules.

- The **Flooding** rule mutes a member who reaches the message count within the time you set. You can also delete the messages that triggered it.
- Lock links, forwards, stickers, media or commands for other bots. The link check covers visible text and the first 50 link targets the channel reports, including links hidden behind other words. **Blocked words** also delete matching messages. A term made up of ASCII letters and digits matches a whole word. Other terms match anywhere.
- Use `{name}` and `{group}` in a welcome. It waits for verification and stays quiet during a raid. Set how many minutes the welcome stays and, separately, how many seconds notices stay. The latter also covers rate-limit and closed-group notices.
- Let a member call the admins with `@admin` or `@admins`, at most once every five minutes per group.
- Set a join count and time window for the **Raid switch**. It mutes the newcomers who triggered it and those who arrive during the raid until it ends. A pending quiz keeps control of the member's restriction. Restarting clears the raid timer.

On Telegram, where the driver supports it, remove selected service messages, delete posts sent as another chat or delete them and ban that chat, and unpin automatic forwards from the linked channel. The sender-chat rule exempts the group itself and its linked channel.

If the bot cannot confirm that an ordinary sender is a member rather than an admin, it skips the action. A confirmed anonymous member (`anonymous_member`) can have messages deleted, even for flooding, but cannot be muted by these rules. An anonymous admin is exempt.

## Check first posts for spam

Choose **Check first posts for spam → Log only** in the selected group. Review the **Rule log** before allowing deletion or permanent bans. The setting starts off. The bot must receive ordinary group messages and be able to check live member roles. Automatic actions also require a driver with public profile lookup, such as Telegram. A ban requires successful deletion first. The platform may also erase earlier posts when banning.

Each member gets three posts across all topics in this group. Existing history counts. Deleting a reviewed post or restarting does not reset the count. Edits cancel a pending review and never start another. Later posts are outside this check, even with links. No wake words or permission to chat with the assistant are needed. Fixed group rules still run first.

The guard model (chat if unset) receives the post, links and available public profile, plus the first picture or static sticker and avatar when vision is available. Each check uses the model budget. Only clear advertising at 0.95 confidence or higher qualifies. A profile funnel needs both an avatar and a bio. The score is a model estimate. Check for mistakes. Reviews do not change rules or train the model. A busy service (8 reviews in progress or 30 per minute in one group), missing evidence or a failed check can leave a post unreviewed without extending the three-post window.

## Check newcomers

Enable join verification for the group and choose a timeout. A member who has already joined is restricted and answers in the group. Someone requesting entry answers privately and is admitted on success. Two wrong answers or a timeout lead to removal or a declined request. Pending checks survive a restart.

The `guard` model writes questions by language. Each question can be used 25 times. Without a guard model or with an empty library, the bot uses built-in questions. In **Question library**, **Generate** adds questions and **Rotate** replaces the most used ones. Writing questions costs tokens. An owner can also ask in a live chat to check or replenish the library (`sys_verify_questions`). It reports counts and times without revealing the questions or answers.

## Ask the bot to act

- With `mod` permission, reply to a message and ask “Mute this member for ten minutes” (`mod_restrict`). Other requests include removing or banning a member (`mod_kick_ban`), deleting recent messages (`mod_delete_batch`), passing a pending check (`mod_pass_verify`) and changing verification settings (`mod_config_chat`).
- Under **What members may do to themselves**, allow members who can chat to request a mute up to your limit (`self_mute`), leave (`self_kick`) or delete their own recent messages or the bot's replies to them (`self_delete`). They need no moderation grant.
- To let members ask the moderators for help instead, a moderator tells the bot in the group to allow moderation requests (`mod_config_chat` `allowModRequests`, off by default). A member who can chat but has no `mod` grant may then ask the bot to pin or unpin a message, delete up to five messages, or mute another member for 1 to 60 minutes (`mod_request`). The bot posts the request with **Approve** and **Decline** buttons; nothing happens until a moderator approves it. The action runs as that moderator, within their own limits, and appears in the rule log with both names. A member may make three requests in 10 minutes. Requests never target an owner, an admin or the bot, and need a platform with buttons.
- Ask “What did the automatic rules do here?” A moderator can read this group's last 30 days of actions with `mod_rule_log`. In the console, distinguish a skipped action from a failed one. If at least three actions failed in 24 hours and the latest action failed, the dashboard may show `rules_failing`. Check the bot's platform permissions and the error in the log.

## If a curfew leaves the group locked

A `mod_curfew` job saves the group's original posting permissions when it locks the group. Overlapping curfews share one lock record. The last one to end restores the permissions from before the first lock.

If the platform refuses to unlock, owners get one private notice for that lock. Restore the bot's permissions. The scheduler retries after 1, 5 and 15 minutes, then every hour, and checks at startup even for paused jobs. While the lock cannot be lifted, you can pause the job but cannot delete it or change its group or times. See [Automation](automation.md).
