import { messages } from "../define";

/** Group rules that need no model (DU-92): what they say in the group when they act. */
export const rules = messages(
  {
    "rules.notice.flood": "🔇 {user} 发言太快，已禁言 {minutes} 分钟。",
    "rules.notice.lock.links": "{user}，本群不允许发链接，消息已删除。",
    "rules.notice.lock.forwards": "{user}，本群不允许转发消息，消息已删除。",
    "rules.notice.lock.stickers": "{user}，本群不允许发贴纸，消息已删除。",
    "rules.notice.lock.media": "{user}，本群不允许发图片、视频或文件，消息已删除。",
    "rules.notice.lock.botCommands": "{user}，本群不允许给其他机器人发命令，消息已删除。",
    "rules.notice.blocklist": "{user}，你的消息含有本群不允许的词语，已删除。",
    "rules.notice.raid": "🛡️ 短时间内有很多人入群。接下来 {minutes} 分钟内新入群的成员会先被禁言，由管理员处理。",
    "rules.notice.callAdmins": "📣 {user} 呼叫管理员：{admins}",
    "rules.notice.callAdminsUnknown": "📣 {user} 呼叫管理员，但没能取得本群的管理员名单。",
  },
  {
    "rules.notice.flood": "🔇 {user} is sending messages too fast and is muted for {minutes} min.",
    "rules.notice.lock.links": "{user}, links are not allowed here; the message was removed.",
    "rules.notice.lock.forwards": "{user}, forwarded messages are not allowed here; the message was removed.",
    "rules.notice.lock.stickers": "{user}, stickers are not allowed here; the message was removed.",
    "rules.notice.lock.media": "{user}, pictures, videos and files are not allowed here; the message was removed.",
    "rules.notice.lock.botCommands": "{user}, commands for other bots are not allowed here; the message was removed.",
    "rules.notice.blocklist": "{user}, your message contained words this group does not allow; it was removed.",
    "rules.notice.raid": "🛡️ Many people joined at once. For the next {minutes} min, new members are muted until an admin looks at them.",
    "rules.notice.callAdmins": "📣 {user} is calling the admins: {admins}",
    "rules.notice.callAdminsUnknown": "📣 {user} is calling the admins, but the list of this group's admins could not be read.",
  },
);
