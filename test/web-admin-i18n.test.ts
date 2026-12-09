/**
 * The console ships two languages. Every `t("…")` call in the Svelte and TypeScript sources must name a key
 * that exists in both dictionaries, and the two dictionaries must carry exactly the same keys.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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

describe("web admin i18n", () => {
  test("zh and en carry the same keys", () => {
    const zh = Object.keys(ZH).sort();
    const en = Object.keys(EN).sort();
    expect(en.filter((key) => !(key in ZH))).toEqual([]);
    expect(zh.filter((key) => !(key in EN))).toEqual([]);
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
