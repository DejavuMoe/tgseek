# Persona and skills

English | [简体中文](../zh-CN/guide/persona-and-skills.md)

Use the persona for instructions that apply to every answer. Use a skill for a job the bot does from time to time, such as turning meeting notes into a list of decisions. Neither grants permission to use a tool.

## Change the way the bot answers

Open **Agent & RBAC → Persona**. Put who the bot is and how it speaks in **Identity & style**, how it should answer and use tools in **Behavior rules**, and your standing requests in **Owner preferences**. You can leave the last one empty.

Under **Per-chat overrides**, choose a conversation and replace just the layers you need. For example, give the support group a different identity. It will still pick up changes to the global rules. Replacing the rules would hide the whole global rules layer in that group. Save before checking the preview.

## Try a skill in one conversation

1. Open **Agent & RBAC → Skills → New skill**. Give it the ID `minutes` and put this in `SKILL.md`. The header needs a name and description. You can also add `triggers`.

   ```markdown
   ---
   name: Minutes
   description: Turn meeting notes into decisions and next steps.
   ---
   List decisions first. For each next step, give the person and due date.
   Mark missing details as unknown.
   ```

2. Replace **Global** with the conversation where you want to try it. Enable the skill and save. You can also choose all groups, all channels or all direct chats. A disabled skill is unavailable everywhere.
3. Send `/skill` there to find the ID, then try `/skill minutes We agreed to ship on Friday. Jo will write the announcement.` The request goes to the model as an ordinary turn. The bot can also pick a skill from its catalog and read the full instructions with `skill_read`.

Already have a file? Read it first. **Import from HTTPS URL** takes a direct link to the `SKILL.md` file. Choose the scope **before importing**. The console starts with **Global** selected and enables the skill on import.

## Scripts and changes

An owner can ask the bot to create or change a skill, including its script files (`skill_create`, `skill_update`). Only owners can make these changes through chat. Anyone allowed to use the [sandbox](sandbox.md) where the skill is enabled can read and run its scripts at `$TGSEEK_SKILLS_DIR/<id>/<path>`. The copy is read-only even for owners. A script runs with the caller's workspace, network access and limits. Keep secrets out of it.

For changes the owner asks the bot to make, `learningMode` set to `confirm` leaves a draft for approval. Check the instructions, scripts and scope before approving or rejecting it. With `auto` the change applies immediately. With `off` the bot stops proposing skills on its own, but an explicit owner request still produces a draft. To undo a change, open the skill's history and roll back to an earlier revision. This restores the text, files and scopes as a new revision. See [Learning](learning.md) for changes the bot proposes on its own.
