/**
 * The core words everything a person reads in two languages (`src/i18n/`).
 * The dictionaries must agree with each other, every key must be in use, and
 * no CJK text may live in `src/` outside the dictionaries unless the line says
 * why it is not a text for a reader.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  chatLocale,
  defaultLocale,
  errorParam,
  errorText,
  isLocale,
  joinList,
  LocalizedError,
  msg,
  parseLocale,
  render,
  setDefaultLocale,
  t,
  td,
  weekdayName,
  type Key,
} from "../src/i18n";
import { DECLARED_KEYS, EN, ZH } from "../src/i18n/messages";

const SRC = resolve(import.meta.dir, "../src");
const zh = ZH as Record<string, string>;
const en = EN as Record<string, string>;

function sources(dir: string, skip: (path: string) => boolean): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (skip(path)) return [];
    if (entry.isDirectory()) return sources(path, skip);
    return entry.name.endsWith(".ts") || entry.name.endsWith(".c") ? [path] : [];
  });
}

const rel = (path: string) => relative(SRC, path).replaceAll("\\", "/");
const outsideDictionary = sources(SRC, (path) => rel(path) === "i18n" || rel(path) === "web-admin/assets.generated.ts");

/** Han, kana, Hangul, CJK punctuation and full-width forms. */
const CJK = /[⺀-鿿가-힯豈-﫿＀-￯]/;
const EXEMPT = /i18n-exempt: \S/;
const BLOCK_BEGIN = /i18n-exempt-begin: \S/;
const BLOCK_END = /i18n-exempt-end/;

/** Lines with CJK text that no `i18n-exempt` marker covers. */
export function cjkViolations(text: string): number[] {
  const lines = text.split(/\r?\n/);
  const found: number[] = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (BLOCK_BEGIN.test(line)) inBlock = true;
    else if (BLOCK_END.test(line)) inBlock = false;
    if (!CJK.test(line) || inBlock) continue;
    if (EXEMPT.test(line) || (i > 0 && EXEMPT.test(lines[i - 1]!))) continue;
    found.push(i + 1);
  }
  return found;
}

describe("i18n dictionaries", () => {
  test("zh-CN and en carry the same keys, and no two areas share one", () => {
    expect(Object.keys(en).filter((key) => !(key in zh))).toEqual([]);
    expect(Object.keys(zh).filter((key) => !(key in en))).toEqual([]);
    expect(Object.keys(zh).length).toBe(DECLARED_KEYS);
  });

  test("a key is lower-case words joined by dots", () => {
    expect(Object.keys(zh).filter((key) => !/^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)+$/.test(key))).toEqual([]);
  });

  test("singular|plural forms appear only in English texts that take {n}", () => {
    const zhForms = Object.entries(zh).filter(([, text]) => text.includes("|")).map(([key]) => key);
    const enBroken = Object.entries(en)
      .filter(([, text]) => text.includes("|") && (text.split("|").length !== 2 || !text.split("|").every((form) => form.includes("{n}"))))
      .map(([key]) => key);
    expect(zhForms).toEqual([]);
    expect(enBroken).toEqual([]);
  });

  test("placeholders match between languages", () => {
    const names = (text: string) => [...new Set([...text.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map((m) => m[1]!))].sort().join(",");
    expect(Object.keys(zh).filter((key) => names(zh[key]!) !== names(en[key]!))).toEqual([]);
  });

  test("the English side has no CJK text and the Chinese side is not left in English", () => {
    expect(Object.entries(en).filter(([, text]) => CJK.test(text)).map(([key]) => key)).toEqual([]);
    // A Chinese text may be all symbols, names and placeholders, but most are not.
    const latinOnly = Object.entries(zh).filter(([, text]) => /[A-Za-z]{4,}/.test(text) && !CJK.test(text)).map(([key]) => key);
    expect(latinOnly.length).toBeLessThanOrEqual(Math.ceil(Object.keys(zh).length * 0.05));
  });

  test("every key is used by the sources", () => {
    const text = outsideDictionary.map((file) => readFileSync(file, "utf8")).join("\n");
    // `learning.kind.${kind}` style lookups keep every key under that prefix in use.
    const prefixes = [...text.matchAll(/[`"']([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)*\.)\$\{/g)].map((m) => m[1]!);
    const literals = new Set([...text.matchAll(/["'`]([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)+)["'`]/g)].map((m) => m[1]!));
    const unused = Object.keys(zh).filter((key) => !literals.has(key) && !prefixes.some((prefix) => key.startsWith(prefix)));
    expect(unused).toEqual([]);
  });
});

describe("i18n lookups", () => {
  afterEach(() => setDefaultLocale("zh-CN"));

  // The dictionaries are checked above; these use whatever key is first.
  const first = Object.keys(zh)[0] as Key | undefined;

  test("locales are recognised from language tags", () => {
    expect(isLocale("zh-CN")).toBe(true);
    expect(isLocale("zh")).toBe(false);
    expect(parseLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(parseLocale(" EN-us ")).toBe("en");
    expect(parseLocale("fr")).toBeNull();
    expect(parseLocale(undefined)).toBeNull();
  });

  test("a text is looked up per locale and the default locale can change", () => {
    if (!first) return;
    expect(t("zh-CN", first)).toBe(zh[first]!.replace(/\|.*/, ""));
    expect(defaultLocale()).toBe("zh-CN");
    expect(td(first)).toBe(t("zh-CN", first));
    setDefaultLocale("en");
    expect(td(first)).toBe(t("en", first));
    expect(render("en", msg(first))).toBe(t("en", first));
  });

  test("a conversation's own locale wins over the default", () => {
    const chats = { getChat: (scope: string) => (scope === "a" ? { locale: "en" as const } : scope === "b" ? { locale: null } : null) };
    expect(chatLocale(chats, "a")).toBe("en");
    expect(chatLocale(chats, "b")).toBe("zh-CN");
    expect(chatLocale(chats, "missing")).toBe("zh-CN");
    setDefaultLocale("en");
    expect(chatLocale(chats, "b")).toBe("en");
  });

  test("an error keeps its English message and is worded for its reader", () => {
    const plain = new LocalizedError("from a plugin");
    expect(plain.message).toBe("from a plugin");
    expect(errorText(plain, "zh-CN")).toBe("from a plugin");
    expect(errorText(new Error("x"), "en")).toBe("x");
    expect(errorText("y", "en")).toBe("y");
    expect(errorParam(new Error("z"))).toBe("z");
    if (!first) return;
    const keyed = new LocalizedError(msg(first));
    expect(keyed.message).toBe(t("en", first));
    expect(errorText(keyed, "zh-CN")).toBe(t("zh-CN", first));
    expect(errorParam(keyed)).toEqual(msg(first));
  });

  test("lists and weekdays follow the locale", () => {
    expect(joinList("zh-CN", ["a", "b"])).toBe("a、b");
    expect(joinList("en", ["a", "b"])).toBe("a, b");
    expect(weekdayName("zh-CN", "Mon")).toBe("星期一");
    expect(weekdayName("en", "Sun")).toBe("Sunday");
  });
});

describe("CJK text outside the dictionaries", () => {
  test("the scanner honours line and block markers", () => {
    expect(cjkViolations("const a = '中';")).toEqual([1]);
    expect(cjkViolations("const a = /中/; // i18n-exempt: matches user input")).toEqual([]);
    expect(cjkViolations("// i18n-exempt: stopwords\nconst a = ['的'];\nconst b = '了';")).toEqual([3]);
    expect(cjkViolations("// i18n-exempt-begin: prompt (MG-10)\n'一'\n'二'\n// i18n-exempt-end\n'三'")).toEqual([5]);
    expect(cjkViolations("// i18n-exempt:\nconst a = '中';")).toEqual([2]);
  });

  test("src/ has none that is not marked with its reason", () => {
    const violations = outsideDictionary.flatMap((file) => cjkViolations(readFileSync(file, "utf8")).map((line) => `${rel(file)}:${line}`));
    expect(violations).toEqual([]);
  });
});
