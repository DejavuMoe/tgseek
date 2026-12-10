import { messages } from "../define";

/** Join verification: the quiz, the answers to button presses and the outcome of a join request. */
export const verify = messages(
  {
    "verify.member.prompt":
      "👋 欢迎 {user}！为防止广告机器人，请在 <b>{seconds} 秒</b>内点击正确答案完成验证（共 {attempts} 次机会）：\n\n<b>{question}</b>",
    "verify.joinRequest.prompt":
      "你好，{name}！你申请加入「<b>{chat}</b>」。\n请在 <b>{seconds} 秒</b>内点击正确答案完成入群验证（共 {attempts} 次机会）：\n\n<b>{question}</b>",
    "verify.answer.invalidButton": "无效的按钮",
    "verify.answer.expired": "这条验证已失效",
    "verify.answer.notYours": "这不是你的入群验证题",
    "verify.answer.passed": "✅ 验证通过，欢迎！",
    "verify.answer.wrong": "❌ 答错了，还剩 {n} 次机会",
    "verify.answer.failed": "❌ 验证未通过",
    "verify.joinRequest.someGroup": "群组",
    "verify.joinRequest.approved": "✅ 验证通过，已批准你加入「<b>{chat}</b>」。",
    "verify.joinRequest.gone": "⚠️ 验证通过，但入群申请已失效或已被处理，请重新申请。",
    "verify.joinRequest.declined": "❌ 验证未通过（{why}），入群申请已被拒绝。你可以稍后重新申请。",
    "verify.reason.timeout": "超时",
    "verify.reason.wrong": "答错次数过多",
  },
  {
    "verify.member.prompt":
      "👋 Welcome, {user}! To keep spam bots out, tap the right answer within <b>{seconds} seconds</b> ({attempts} tries):\n\n<b>{question}</b>",
    "verify.joinRequest.prompt":
      "Hi {name}! You asked to join <b>{chat}</b>.\nTap the right answer within <b>{seconds} seconds</b> to complete the check ({attempts} tries):\n\n<b>{question}</b>",
    "verify.answer.invalidButton": "Invalid button",
    "verify.answer.expired": "This check has expired",
    "verify.answer.notYours": "This check is not for you",
    "verify.answer.passed": "✅ Passed. Welcome!",
    "verify.answer.wrong": "❌ Wrong answer. {n} try left|❌ Wrong answer. {n} tries left",
    "verify.answer.failed": "❌ Check failed",
    "verify.joinRequest.someGroup": "the group",
    "verify.joinRequest.approved": "✅ Passed. Your request to join <b>{chat}</b> was approved.",
    "verify.joinRequest.gone": "⚠️ Passed, but the join request has expired or was already handled. Please apply again.",
    "verify.joinRequest.declined": "❌ Check failed ({why}); the join request was declined. You can apply again later.",
    "verify.reason.timeout": "time ran out",
    "verify.reason.wrong": "too many wrong answers",
  },
);
