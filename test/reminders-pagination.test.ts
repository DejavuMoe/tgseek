import { expect, test } from "bun:test";
import { ReminderService } from "../src/features/reminders";
import { freshRepos, silentLog } from "./helpers";

test("500 offline reminders do not block a healthy channel in the same tick", async () => {
  const repos = freshRepos();
  const now = Date.now();
  for (const instanceId of ["offline", "online"]) {
    const scopeKey = instanceId + ":chat:-123";
    repos.settings.ensureChat({ instanceId, platform: "telegram", chatId: "-123", chatType: "group", title: "Group" });
    repos.settings.updateChatConfig(scopeKey, { selfRemind: true });
    for (let i = 0; i < (instanceId === "offline" ? 500 : 1); i++) {
      repos.reminders.create({ scopeKey, userId: String(i), userName: "Ann", text: "note", dueAt: now, replyToId: null }, now);
    }
  }
  const service = new ReminderService({ repos, log: silentLog, now: () => now,
    port: { isAvailable: (scope) => scope.startsWith("online:"), sendHtml: async () => ["sent"] } });
  expect(await service.tick()).toBe(1);
  expect(repos.reminders.due(now, 501)).toHaveLength(500);
  repos.db.close();
});
