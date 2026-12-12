import type { ChatConfig, ChatConfigPatch, SettingsRepo } from "../db/repo/settings";
import { SELF_SERVICE_KINDS, type SelfServiceKind } from "../tools/groups";

export const SELF_REQUESTS = "self_service_requests";
export const DAY = 86_400_000;
const MAX_ENTRIES = 300;
const RETENTION = 30 * DAY;

/** The only changes a private owner button may make. */
export const SWITCHES = {
  self_mute: { selfMuteMaxSec: 600 },
  self_kick: { selfKick: true },
  self_delete: { selfDeleteMaxMin: 60 },
  self_remind: { selfRemind: true },
} as const satisfies Record<SelfServiceKind, ChatConfigPatch>;

export function enabled(chat: ChatConfig, kind: SelfServiceKind): boolean {
  switch (kind) {
    case "self_mute": return chat.selfMuteMaxSec > 0;
    case "self_kick": return chat.selfKick;
    case "self_delete": return chat.selfDeleteMaxMin > 0;
    case "self_remind": return chat.selfRemind;
  }
}

interface Signal {
  count: number;
  lastAt: number;
  noticeAt?: number;
  resolvedAt?: number;
  keptOffAt?: number;
}

export const requestKey = (scopeKey: string, kind: SelfServiceKind) => scopeKey + "|" + kind;
export const keptOff = (row: Signal, now: number) => row.keptOffAt !== undefined && now - row.keptOffAt < RETENTION;

/** No identities, prompts, titles or message text. A single save can cover many groups. */
export function requests(settings: SettingsRepo, now: number): Map<string, Signal> {
  const rows = new Map<string, Signal>();
  try {
    const stored = JSON.parse(settings.get(SELF_REQUESTS) ?? "{}") as Record<string, Signal>;
    for (const [key, row] of Object.entries(stored)) {
      if (Number.isSafeInteger(row?.count) && row.count > 0 && Number.isFinite(row.lastAt) &&
          (now - row.lastAt < RETENTION || keptOff(row, now))) rows.set(key, row);
    }
  } catch {
    // A damaged hint has no effect on the switches.
  }
  return rows;
}

export function record(rows: Map<string, Signal>, key: string, now: number): Signal | undefined {
  const previous = rows.get(key);
  // Dropping an active cooldown would allow repeated notices. Prefer missing a hint instead.
  if (!previous && rows.size >= MAX_ENTRIES) {
    const oldest = [...rows].find(([, row]) => !keptOff(row, now) && now - (row.noticeAt ?? -Infinity) >= DAY);
    if (!oldest) return;
    rows.delete(oldest[0]);
  }
  const row = { ...previous, resolvedAt: undefined, count: (previous?.resolvedAt === undefined ? previous?.count ?? 0 : 0) + 1, lastAt: now };
  rows.delete(key);
  rows.set(key, row);
  return row;
}

export function saveRequests(settings: SettingsRepo, rows: Map<string, Signal>): void {
  settings.set(SELF_REQUESTS, JSON.stringify(Object.fromEntries(rows)));
}

export function wanted(settings: SettingsRepo, groups: ChatConfig[], now: number) {
  const rows = requests(settings, now);
  const hints = [];
  if (!rows.size) return [];
  for (const chat of groups) {
    for (const kind of SELF_SERVICE_KINDS) {
      const row = rows.get(requestKey(chat.scopeKey, kind));
      if (!row || row.resolvedAt !== undefined || now - row.lastAt >= 7 * DAY || keptOff(row, now) || enabled(chat, kind)) continue;
      hints.push({ code: "self_service_wanted" as const, scopeKey: chat.scopeKey, title: chat.title || chat.chatId, kind, count: row.count });
    }
  }
  return hints;
}
