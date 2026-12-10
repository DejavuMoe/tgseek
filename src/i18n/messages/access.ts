import { messages } from "../define";

/** Who may talk to the assistant: the notice to a member it does not answer, and the owner's choice. */
export const access = messages(
  {
    "access.member.notEnabled": "🙂 我在这个群里还没有对成员开放，暂时不能回复。已经通知管理我的人了。",
    "access.owner.prompt": "👋 群「{title}」里有成员 @ 了我，但这个群还没有对成员开放，所以我没有回复。\n\n要允许谁在这个群里和我对话？",
    "access.owner.addedPrompt": "要允许谁在这个群里和我对话？现在只有你可以。",
    "access.button.everyone": "所有成员",
    "access.button.admins": "仅群管理员",
    "access.button.ignore": "保持不开放",
    "access.granted.everyone": "✅ 群「{title}」的所有成员现在都可以和我对话。",
    "access.granted.admins": "✅ 群「{title}」的群管理员现在可以和我对话。",
    "access.ignored": "好的，群「{title}」保持不开放，之后不再为它提醒你。随时可以在控制台的权限设置里修改。",
    "access.gone": "这个群我已经不在里面了，没有做任何修改。",
    "access.test.message": "✅ 测试消息：控制台已经可以把消息发到这里。以后有需要你处理的事（新加入的群、待确认的改动），我会在这个私聊里告诉你。",
  },
  {
    "access.member.notEnabled": "🙂 I am not enabled for members of this group yet, so I cannot answer here. The person who runs me has been told.",
    "access.owner.prompt": "👋 Someone mentioned me in the group “{title}”, but it is not open to members yet, so I did not answer.\n\nWho may talk to me in this group?",
    "access.owner.addedPrompt": "Who may talk to me in this group? Right now only you can.",
    "access.button.everyone": "Everyone",
    "access.button.admins": "Group admins only",
    "access.button.ignore": "Keep it closed",
    "access.granted.everyone": "✅ Everyone in the group “{title}” can talk to me now.",
    "access.granted.admins": "✅ The admins of the group “{title}” can talk to me now.",
    "access.ignored": "All right, the group “{title}” stays closed and I will not ask about it again. You can change this in the console's access settings at any time.",
    "access.gone": "I am no longer in that group; nothing was changed.",
    "access.test.message": "✅ Test message: the console can reach you here. When something needs your decision (a new group, a change waiting for approval), I will tell you in this private chat.",
  },
);
