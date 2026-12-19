/**
 * The console ships two languages. Every `t("…")` call in the Svelte and TypeScript sources must name a key
 * that exists in both dictionaries, the two dictionaries must carry exactly the same keys, and every key must
 * still have a caller.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { SEARCH_PROBLEMS } from "../src/web/search";
import { EN, ZH } from "../web-admin/src/lib/i18n";

const SRC = resolve(import.meta.dir, "../web-admin/src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "i18n" ? [] : sources(path);
    return /\.(svelte|ts)$/.test(entry.name) ? [path] : [];
  });
}

/** Start of a `t(` call (not `.t(` or `at(`). */
const CALL = /(?<![\w.$])t\(/g;
const KEY = /^[a-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/;

/** String literals in the first argument of every `t(…)` call, including both branches of a ternary. */
function keysIn(text: string): string[] {
  const keys: string[] = [];
  for (const call of text.matchAll(CALL)) {
    let depth = 1;
    let i = call.index! + call[0].length;
    const start = i;
    let first = true;
    for (; i < text.length && depth > 0; i++) {
      const ch = text[i]!;
      if (ch === "(" || ch === "{" || ch === "[") depth++;
      else if (ch === ")" || ch === "}" || ch === "]") depth--;
      else if (ch === "," && depth === 1) first = false;
      else if ((ch === '"' || ch === "'") && first) {
        const end = text.indexOf(ch, i + 1);
        if (end < 0) break;
        const literal = text.slice(i + 1, end);
        if (KEY.test(literal)) keys.push(literal);
        i = end;
      }
    }
    void start;
  }
  return keys;
}

/** Enumerate actual results of computed lookups. A prefix alone would also allow e.g. slot.unused. */
const slots = "chat guard digest planner fast agent decision stt tts image music video embedding";
const DYNAMIC = [
  ["`accent.${id}`", "accent.", "blue emerald violet amber rose slate"],
  ['"budget." + preset', "budget.", "compact balanced generous"],
  ["`persona.${memory.repeatsPersona}`", "persona.", "identity rules ownerPrefs"],
  ["`job.status.${s}.tip`", "job.status.", "scheduled disabled blocked ended", ".tip"],
  ['"pstate." + state + suffix', "pstate.", "registered mounting active reloading draining disabled error", "", ".tip"],
  ["`slot.${slot}`", "slot.", slots],
  ["`slot.${slot}.hint`", "slot.", slots, ".hint"],
  ["`rules.senderChats.${mode}`", "rules.senderChats.", "off delete ban"],
  ["`rules.lock.${kind}`", "rules.lock.", "links forwards stickers media botCommands"],
  ["`rules.service.${kind}`", "rules.service.", "joined left pinned chat_changed video_chat topic other"],
  ['label("rules.rule", record.rule)', "rules.rule.", "flood lock blocklist sender_chat service unpin raid call_admins spam"],
  ['label("rules.action", record.action)', "rules.action.", "delete mute ban unpin notice review"],
  ['label("rules.outcome", record.outcome)', "rules.outcome.", "done failed skipped"],
  ["`sact.kind.${", "sact.kind.", "command job artifact"],
  ["`sact.status.${", "sact.status.", "running done failed timeout limit cancelled interrupted"],
  ["`sact.origin.${run.runOrigin}`", "sact.origin.", "live goal job bg"],
  ["`sact.changes.${file.change}`", "sact.changes.", "created changed"],
  ["`sact.${part}`", "sact.", "stdoutHead stdoutTail stderrHead stderrTail"],
  ["`sfiles.type.${entry.type}`", "sfiles.type.", "symlink other"],
  ["`tbx.kind.${kind}`", "tbx.kind.", "deb npm uv binary browser other"],
] as const;

describe("web admin i18n", () => {
  test("zh and en carry the same keys", () => {
    const zh = Object.keys(ZH).sort();
    const en = Object.keys(EN).sort();
    expect(en.filter((key) => !(key in ZH))).toEqual([]);
    expect(zh.filter((key) => !(key in EN))).toEqual([]);
  });

  test("every search problem from the service has a console label", () => {
    const labels = keysIn(readFileSync(join(SRC, "views/labels.ts"), "utf8"));
    for (const code of Object.keys(SEARCH_PROBLEMS)) expect(labels).toContain("srch.problem." + code);
  });

  test("every literal t() key used in the sources exists", () => {
    const missing: string[] = [];
    let scanned = 0;
    for (const file of sources(SRC)) {
      const text = readFileSync(file, "utf8");
      scanned += keysIn(text).length;
      for (const key of keysIn(text)) if (!(key in ZH)) missing.push(`${relative(SRC, file)}: ${key}`);
    }
    expect(missing).toEqual([]);
    // The scanner must really see the calls.
    expect(scanned).toBeGreaterThan(300);
  });

  test("every key is used by the sources", () => {
    // Only count application sources. Ignore block comments and comment lines.
    const text = sources(SRC).map((file) => readFileSync(file, "utf8")
      .replace(/(?<!["'])\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|^\s*\/\/.*$/gm, "")).join("\n");
    const used = new Set([...text.matchAll(/["'`]([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)+)["'`]/g)].map((m) => m[1]!));
    for (const [builder, prefix, values, ...suffixes] of DYNAMIC) {
      expect(text.includes(builder), builder).toBe(true);
      for (const value of values.split(" ")) {
        for (const suffix of suffixes.length ? suffixes : [""]) {
          const key = prefix + value + suffix;
          expect(key in ZH, key).toBe(true);
          used.add(key);
        }
      }
    }
    const keys = Object.keys(ZH);
    expect(keys.filter((key) => !used.has(key))).toEqual([]);
    expect(Object.keys(EN).filter((key) => !used.has(key))).toEqual([]);

    // A key built from a prefix (`area.${value}` or "area." + value) must belong to a family above: nothing here
    // trusts a bare prefix, which would keep every unused key under it.
    const builders = [
      ...[...text.matchAll(/[`"']([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)*\.)\$\{/g)].map((m) => m[1]!),
      ...[...text.matchAll(/["']([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)*\.)["']\s*\+/g)].map((m) => m[1]!),
    ].filter((prefix) => keys.some((key) => key.startsWith(prefix)));
    expect(builders.length).toBeGreaterThan(10);
    expect([...new Set(builders)].filter((prefix) => !DYNAMIC.some((family) => family[1] === prefix))).toEqual([]);
  });

  test("singular|plural forms appear only in English texts that take {n}", () => {
    const zhForms = Object.entries(ZH as Record<string, string>).filter(([, text]) => text.includes("|")).map(([key]) => key);
    const enBroken = Object.entries(EN as Record<string, string>)
      .filter(([, text]) => text.includes("|") && (text.split("|").length !== 2 || !text.split("|").every((form) => form.includes("{n}"))))
      .map(([key]) => key);
    expect(zhForms).toEqual([]);
    expect(enBroken).toEqual([]);
  });

  test("placeholders match between languages", () => {
    // An English text may repeat a placeholder in its singular and plural forms ("{n} job|{n} jobs").
    const names = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))].sort().join(",");
    const mismatched = Object.keys(ZH).filter((key) => names((ZH as Record<string, string>)[key]!) !== names((EN as Record<string, string>)[key]!));
    expect(mismatched).toEqual([]);
  });
});
