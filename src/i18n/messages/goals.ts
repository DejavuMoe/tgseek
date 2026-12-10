import { messages } from "../define";

export const goals = messages(
  {
    // Validation errors of goal changes (console and tool results).
    "goals.error.cadence": "心跳间隔必须为 0（不定时）或 {min} 至 {max} 分钟。",
    "goals.error.noScope": "目标必须属于一个具体会话。",
    "goals.error.titleAndObjective": "目标需要标题和具体目标描述。",
    "goals.error.limitCreate": "本会话进行中的目标已达上限（{max} 个），请先完成或取消一些。",
    "goals.error.limitResume": "本会话进行中的目标已达上限（{max} 个）。",
    "goals.error.notFound": "未找到此目标。",
    "goals.error.emptyTitle": "标题不能为空。",
    "goals.error.emptyObjective": "目标描述不能为空。",
    // Stored run summaries.
    "goals.run.invalidScope": "目标所属会话无效，已暂停。",
    "goals.run.creatorLostCaps": "创建者已不再拥有 {caps} 权限，目标已暂停。",
    "goals.run.timedOut": "执行超时。",
    "goals.run.failed": "执行失败：{error}",
    "goals.run.skipped": "模型判断本次无需发送（[SKIP]）。",
    "goals.run.empty": "模型没有输出内容。",
    "goals.run.cancelled": "目标已在运行期间取消，未发送。",
    "goals.run.sendFailed": "发送失败：{error}",
    "goals.run.pausedAfterFailures": "{reason}（连续 {n} 次失败，目标已暂停）",
    // A follow-up line appended to a goal's progress notes.
    "goals.followup.note": "- 跟进（{at}）：{title}",
    "goals.followup.noteWithDetail": "- 跟进（{at}）：{title}：{note}",
  },
  {
    "goals.error.cadence": "The heartbeat interval must be 0 (no fixed schedule) or {min} to {max} minutes.",
    "goals.error.noScope": "A goal must belong to a specific conversation.",
    "goals.error.titleAndObjective": "A goal needs a title and an objective.",
    "goals.error.limitCreate": "This conversation already has the maximum of {max} active goals. Complete or cancel some first.",
    "goals.error.limitResume": "This conversation already has the maximum of {max} active goals.",
    "goals.error.notFound": "Goal not found.",
    "goals.error.emptyTitle": "The title cannot be empty.",
    "goals.error.emptyObjective": "The objective cannot be empty.",
    "goals.run.invalidScope": "The goal's conversation is not valid; the goal was paused.",
    "goals.run.creatorLostCaps": "The creator no longer has the {caps} permission; the goal was paused.",
    "goals.run.timedOut": "The run timed out.",
    "goals.run.failed": "The run failed: {error}",
    "goals.run.skipped": "The model decided nothing needed sending this time ([SKIP]).",
    "goals.run.empty": "The model produced no output.",
    "goals.run.cancelled": "The goal was cancelled during the run; nothing was sent.",
    "goals.run.sendFailed": "Sending failed: {error}",
    "goals.run.pausedAfterFailures": "{reason} ({n} failures in a row; the goal was paused)",
    "goals.followup.note": "- Follow-up ({at}): {title}",
    "goals.followup.noteWithDetail": "- Follow-up ({at}): {title}: {note}",
  },
);
