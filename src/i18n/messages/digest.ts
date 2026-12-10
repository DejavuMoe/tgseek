import { messages } from "../define";

/** The header the code writes above a group or channel digest, and why a digest was skipped. */
export const digest = messages(
  {
    "digest.label.daily": "日报",
    "digest.label.weekly": "周报",
    "digest.label.hours": "近 {n} 小时摘要",
    "digest.date": "{month}月{day}日",
    "digest.title.channel": "频道",
    "digest.title.group": "本群",
    "digest.stats.posts": "{n} 篇帖子",
    "digest.stats.messages": "{n} 条消息 · {people} 人参与",
    "digest.skip.tooFew": "这段时间只有 {n} 条消息，不值得生成摘要",
    "digest.skip.empty": "模型没有返回内容",
  },
  {
    "digest.label.daily": "Daily digest",
    "digest.label.weekly": "Weekly digest",
    "digest.label.hours": "Digest of the last {n} hour|Digest of the last {n} hours",
    "digest.date": "{month} {day}",
    "digest.title.channel": "Channel",
    "digest.title.group": "This group",
    "digest.stats.posts": "{n} post|{n} posts",
    "digest.stats.messages": "{n} message · {people} taking part|{n} messages · {people} taking part",
    "digest.skip.tooFew": "Only {n} message in this period, not enough for a digest|Only {n} messages in this period, not enough for a digest",
    "digest.skip.empty": "The model returned nothing",
  },
);
