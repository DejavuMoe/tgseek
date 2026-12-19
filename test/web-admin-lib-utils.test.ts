/**
 * Unit tests for the console's helper modules: the JSON Schema reader (`schema.ts`), the formatters
 * (`format.ts`, including `joinList`) and the vault secret helpers (`secrets.ts`).
 *
 * `format.ts` and `secrets.ts` reach the console's rune stores (`i18n.svelte.ts`, `ui.svelte.ts`), which expect a
 * browser and the Svelte compiler. They are loaded here behind a small shim (a `$state` that returns its value,
 * an in-memory `localStorage`, a `window`/`document`/`location` that accept listeners) installed for this file
 * only, and through a computed specifier so the service's type check does not follow them into DOM code.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import { fieldsOf } from "../web-admin/src/lib/schema";
import type { Secret, SecretConsumer } from "../web-admin/src/lib/types";

interface FormatModule {
  usageHours(data: Partial<import("../web-admin/src/lib/types").Overview>): Date[];
  compact(n: number | null | undefined): string;
  bytes(n: number): string;
  size(n: number): string;
  list(items: string[], kind?: "and" | "or"): string;
  codeList(items: readonly string[]): string;
  plainSummary(markdown: string): string;
  joinList(parts: (string | undefined | false)[]): string;
  count(n: number | null | undefined): string;
  minutes(total: number): string;
  duration(sec: number): string;
  stopwatch(sec: number): string;
  money(micro: number | null | undefined): string;
  percent(part: number, whole: number): string;
  ms(n: number | null | undefined): string;
  relative(ts: number | null | undefined, now?: number): string;
  datetime(ts: number | null | undefined): string;
  datetimeFull(ts: number | null | undefined): string;
  cronText(expr: string): string;
  clock(ts: number): string;
  chatKind(type: string): string;
  dayLabel(date: string): string;
  oneLine(text: string, max?: number): string;
  tokensShort(n: number): string;
  splitModelKey(key: string): { provider: string; model: string };
}
interface SecretDraft { name: string; kind: string; value: string }
interface SecretsModule {
  SECRET_NAME_RE: RegExp;
  SECRET_KIND_IDS: readonly string[];
  kindRefused(consumer: Pick<SecretConsumer, "kinds"> | undefined, kind: string): boolean;
  draftValid(draft: SecretDraft | null): boolean;
  createSecret(draft: SecretDraft, consumer: string): Promise<void>;
  releaseSecret(secret: Secret, consumer: string): Promise<void>;
}
interface I18nModule { i18n: { lang: "zh-CN" | "en" } }
interface ApiModule { setCsrf(token: string): void }

const lib = (name: string) => pathToFileURL(resolve(import.meta.dir, "../web-admin/src/lib", name)).href;

const SHIMMED = ["$state", "window", "document", "location", "history", "localStorage"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
const savedFetch = globalThis.fetch;

let format: FormatModule;
let secrets: SecretsModule;
let i18n: I18nModule["i18n"];
let api: ApiModule;

beforeAll(async () => {
  const g = globalThis as Record<string, unknown>;
  for (const name of SHIMMED) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  const store = new Map<string, string>([["tgseek-admin-lang", "en"]]);
  const listeners = { addEventListener() {}, removeEventListener() {} };
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("$state", Object.assign(<T>(value: T) => value, { raw: <T>(value: T) => value, snapshot: <T>(value: T) => value }));
  define("localStorage", {
    getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  define("window", listeners);
  define("document", { ...listeners, documentElement: { lang: "", setAttribute() {}, removeAttribute() {} }, visibilityState: "visible" });
  define("location", { hash: "", pathname: "/", search: "" });
  define("history", { state: null, replaceState() {} });
  void g;
  format = (await import(lib("format.ts"))) as FormatModule;
  secrets = (await import(lib("secrets.ts"))) as SecretsModule;
  i18n = ((await import(lib("i18n.svelte.ts"))) as I18nModule).i18n;
  api = (await import(lib("api.ts"))) as ApiModule;
});

afterAll(() => {
  for (const name of SHIMMED) {
    const descriptor = saved.get(name);
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  globalThis.fetch = savedFetch;
});

function withLang<T>(lang: "zh-CN" | "en", fn: () => T): T {
  const before = i18n.lang;
  i18n.lang = lang;
  try { return fn(); } finally { i18n.lang = before; }
}

// ---- schema.ts -----------------------------------------------------------------------------

describe("schema.fieldsOf", () => {
  test("no schema or no properties gives no fields", () => {
    expect(fieldsOf(null)).toEqual([]);
    expect(fieldsOf(undefined)).toEqual([]);
    expect(fieldsOf({ type: "object" })).toEqual([]);
  });

  test("reads kinds, labels, defaults, bounds and required keys", () => {
    const fields = fieldsOf({
      type: "object",
      required: ["token", "count"],
      properties: {
        token: { type: "string", title: "  Bot token ", description: "The token" },
        count: { type: "integer", minimum: 1, maximum: 10, default: 3 },
        ratio: { type: "number" },
        on: { type: "boolean", default: true },
        mode: { type: "string", enum: ["a", "b"] },
        tags: { type: "array", items: { type: "string" } },
        nested: { type: "object", properties: {} },
        numbers: { type: "array", items: { type: "number" } },
      },
    });
    const byKey = Object.fromEntries(fields.map((field) => [field.key, field]));
    expect(byKey.token).toMatchObject({ label: "Bot token", kind: "string", required: true, description: "The token", secret: false });
    expect(byKey.count).toMatchObject({ kind: "integer", min: 1, max: 10, default: 3, required: true, label: "count" });
    expect(byKey.ratio!.kind).toBe("number");
    expect(byKey.on).toMatchObject({ kind: "boolean", default: true, required: false });
    expect(byKey.mode).toMatchObject({ kind: "enum", options: ["a", "b"] });
    expect(byKey.tags!.kind).toBe("stringList");
    expect(byKey.nested!.kind).toBe("json");
    expect(byKey.numbers!.kind).toBe("json");
  });

  test("a nullable or optional union reads as its one remaining branch", () => {
    const [field] = fieldsOf({ type: "object", properties: { limit: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }], title: "Limit" } } });
    expect(field).toMatchObject({ kind: "integer", min: 0, label: "Limit" });
    const [many] = fieldsOf({ type: "object", properties: { x: { oneOf: [{ type: "string" }, { type: "integer" }] } } });
    expect(many!.kind).toBe("json");
  });

  test("a string field ending in Secret names a vault secret, with the kind from its description", () => {
    const fields = fieldsOf({
      type: "object",
      properties: {
        tokenSecret: { type: "string", description: "Vault secret (kind telegram_bot_token)" },
        apiKeySecret: { type: "string" },
        secretCount: { type: "integer" },
        flagSecret: { type: "boolean" },
      },
    });
    expect(fields[0]).toMatchObject({ secret: true, secretKind: "telegram_bot_token" });
    expect(fields[1]).toMatchObject({ secret: true, secretKind: undefined });
    expect(fields[2]!.secret).toBe(false);
    expect(fields[3]!.secret).toBe(false);
  });

  test("properties that are not objects are skipped", () => {
    expect(fieldsOf({ type: "object", properties: { a: true, b: null, c: { type: "string" } } } as never).map((f) => f.key)).toEqual(["c"]);
  });
});

// ---- format.ts -----------------------------------------------------------------------------

describe("format", () => {
  test("a rolling day keeps the first partial UTC hour with or without explicit server bounds", () => {
    const windowStart = Date.parse("2026-03-28T23:45:00Z");
    const hours = format.usageHours({ windowStart, windowEnd: windowStart + 86_400_000 });
    expect(hours).toHaveLength(25);
    expect(hours[0]?.toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(hours.at(-1)?.toISOString()).toBe("2026-03-29T23:00:00.000Z");
    const usageTrendHourly = hours.map((d) => ({ date: d.toISOString().slice(0, 16).replace("T", " "), calls: 0, tokens: 0, latencyMs: 0 }));
    expect(format.usageHours({ usageTrendHourly })).toEqual(hours);
  });
  test("codeList parts terms with a separator, never with a conjunction (I18N-01)", () => {
    withLang("zh-CN", () => {
      expect(format.codeList(["gateway.discord.gg", "media.discordapp.net"])).toBe("gateway.discord.gg、media.discordapp.net");
      expect(format.list(["gateway.discord.gg", "media.discordapp.net"])).toContain("和");
    });
    withLang("en", () => expect(format.codeList(["restock", "back in stock", "notify"])).toBe("restock, back in stock, notify"));
    expect(format.codeList(["only"])).toBe("only");
    expect(format.codeList([])).toBe("");
  });

  test("plainSummary keeps the words of a Markdown text and drops its marks (I18N-04 #3)", () => {
    const text = "## 结论\n\n**没有找到** `web_search` 工具，~~已完成~~ *部分* 完成。\n\n- 见 [发布页](https://example.com/a_(b))\n1. snake_case_name 保持原样\n> 引用\n\n---\n```sh\nls -la\n```";
    expect(format.plainSummary(text)).toBe("结论 没有找到 web_search 工具，已完成 部分 完成。 见 发布页 snake_case_name 保持原样 引用 ls -la");
    expect(format.plainSummary("2 * 3 * 4 = 24, a_b and __init__ stay")).toBe("2 * 3 * 4 = 24, a_b and init stay");
    expect(format.plainSummary("plain text")).toBe("plain text");
    expect(format.plainSummary("")).toBe("");
  });

  test("joinList parts facts with the language's separator and leaves empty parts out", () => {
    withLang("en", () => expect(format.joinList(["a", undefined, "b", false, "", "c"])).toBe(["a", "b", "c"].join(EN["common.sep"])));
    withLang("zh-CN", () => expect(format.joinList(["a", "b"])).toBe("a" + ZH["common.sep"] + "b"));
    expect(format.joinList([])).toBe("");
    expect(format.joinList([false, undefined])).toBe("");
    expect(EN["common.sep"]).not.toBe(ZH["common.sep"]);
  });

  test("list joins items the way the language lists them", () => {
    withLang("en", () => {
      expect(format.list(["a", "b", "c"])).toBe("a, b, and c");
      expect(format.list(["a", "b"], "or")).toBe("a or b");
    });
    withLang("zh-CN", () => expect(format.list(["a", "b"])).toBe("a和b"));
  });

  test("numbers, sizes and money", () => {
    expect(format.compact(999)).toBe("999");
    expect(format.compact(12_345)).toBe("12.3k");
    expect(format.compact(2_000_000)).toBe("2M");
    expect(format.compact(3_400_000_000)).toBe("3.4B");
    expect(format.compact(null)).toBe("0");
    expect(format.bytes(512 * 1024)).toBe("0.5 MB");
    expect(format.bytes(300 * 1024 ** 2)).toBe("300 MB");
    expect(format.bytes(2 * 1024 ** 3)).toBe("2.00 GB");
    // A number and its unit stay on one line: the space between them is U+00A0.
    expect(format.size(800)).toBe("800\u00a0B");
    expect(format.size(1536)).toBe("1.5\u00a0KiB");
    expect(format.size(20 * 1024)).toBe("20\u00a0KiB");
    expect(format.size(3 * 1024 ** 2)).toBe("3\u00a0MiB");
    expect(format.size(1849.8 * 1024 ** 2)).toBe("1.81\u00a0GiB");
    expect(format.size(8 * 1024 ** 3)).toBe("8\u00a0GiB");
    expect(format.size(10240 * 1024 ** 2)).toBe("10\u00a0GiB");
    expect(format.size(12.5 * 1024 ** 3)).toBe("12.5\u00a0GiB");
    withLang("en", () => expect(format.count(16384)).toBe("16,384"));
    expect(format.money(0)).toBe("$0");
    expect(format.money(50)).toBe("<$0.0001");
    expect(format.money(12_300)).toBe("$0.0123");
    expect(format.money(12_345_000)).toBe("$12.35");
    expect(format.money(1_234_500_000)).toBe("$1,235");
    expect(format.percent(1, 0)).toBe("0%");
    expect(format.percent(61, 100)).toBe("61%");
    expect(format.percent(4, 1000)).toBe("0.4%");
    expect(format.ms(0)).toBe("—");
    expect(format.ms(250)).toBe("250ms");
    expect(format.ms(1500)).toBe("1.5s");
    expect(format.ms(12_000)).toBe("12s");
    expect(format.tokensShort(128_000)).toBe("128k");
    expect(format.tokensShort(1_000_000)).toBe("1M");
    expect(format.tokensShort(999)).toBe("999");
  });

  test("durations and times", () => {
    withLang("en", () => {
      expect(format.minutes(90)).toBe(EN["common.everyMinutes"].replace("{n}", "90"));
      expect(format.minutes(120)).toContain("2");
      expect(format.minutes(1440)).toContain("1");
      expect(format.duration(30)).toContain("1");
      expect(format.relative(null)).toBe("—");
      expect(format.relative(1000, 2000)).toBe(EN["common.justNow"]);
    });
    withLang("zh-CN", () => {
      expect(format.minutes(120)).toBe("2 小时");
      expect(format.minutes(2880)).toBe("2 天");
      expect(format.minutes(45)).toBe("45 分钟");
      expect(format.duration(90_000)).toBe("1 天 1 小时");
      expect(format.duration(3720)).toBe("1 小时 2 分");
      expect(format.duration(10)).toBe("1 分钟");
      expect(format.relative(0, 1)).toBe("—");
      expect(format.relative(1_000_000 - 120_000, 1_000_000)).toBe("2\u00a0分钟前");
      expect(format.relative(1_000_000 + 7_200_000, 1_000_000)).toBe("2\u00a0小时后");
    });
    expect(format.stopwatch(65)).toBe("1:05");
    expect(format.stopwatch(3725)).toBe("1:02:05");
    expect(format.stopwatch(-3)).toBe("0:00");
    expect(format.datetime(null)).toBe("—");
    expect(format.datetimeFull(0)).toBe("");
    expect(format.datetimeFull(new Date(2025, 0, 2, 3, 4, 5).getTime())).toBe("2025-01-02 03:04:05");
    expect(format.datetime(new Date(2001, 1, 3, 4, 5).getTime())).toBe("2001-02-03 04:05");
    expect(format.clock(new Date(2025, 0, 1, 1, 2, 3, 4).getTime())).toBe("01:02:03.004");
  });

  test("cron expressions read aloud for the common shapes, raw otherwise", () => {
    withLang("zh-CN", () => {
      expect(format.cronText("* * * * *")).toBe("每分钟");
      expect(format.cronText("*/5 * * * *")).toBe("每 5 分钟");
      expect(format.cronText("0 * * * *")).toBe("每小时整点");
      expect(format.cronText("30 9 * * *")).toBe("每天 09:30");
      expect(format.cronText("0 8 * * 1-5")).toBe("工作日 08:00");
      expect(format.cronText("0 8 15 * *")).toBe("每月 15 日 08:00");
      expect(format.cronText("0 8 * * 1,3")).toContain("08:00");
    });
    // I18N-04 #6: only some hours of the day, as a list of hours and ranges.
    withLang("zh-CN", () => {
      expect(format.cronText("*/15 23,0-7 * * *")).toBe("每 15 分钟（23、0–7 时）");
      expect(format.cronText("0 9-18 * * *")).toBe("每小时整点（9–18 时）");
      expect(format.cronText("30 9,18 * * *")).toBe("每小时第 30 分（9、18 时）");
    });
    withLang("en", () => {
      expect(format.cronText("*/15 23,0-7 * * *")).toBe("Every 15 minutes (hours 23, 0–7)");
      expect(format.cronText("*/15 9 * * *")).toBe("Every 15 minutes (hours 9)");
    });
    for (const odd of ["*/15 24 * * *", "*/15 7-7 * * *", "*/15 9-5 * * *", "*/15 */2 * * *", "0 9-18 * * 1"]) expect(format.cronText(odd)).toBe("");
    expect(format.cronText("0 8 * 1 *")).toBe("");
    expect(format.cronText("bad")).toBe("");
    expect(format.cronText("0 8 1 * 1")).toBe("");
  });

  test("labels and text helpers", () => {
    withLang("zh-CN", () => {
      expect(format.chatKind("channel")).toBe("频道");
      expect(format.chatKind("private")).toBe("私聊");
      expect(format.chatKind("supergroup")).toBe("群");
      expect(format.dayLabel("2025-03-07")).toBe("3月7日");
    });
    withLang("en", () => expect(format.dayLabel("2025-03-07")).toBe("03/07"));
    expect(format.oneLine("first\nsecond")).toBe("first");
    expect(format.oneLine("abcdef", 4)).toBe("abc…");
    expect(format.splitModelKey("openai/gpt/x")).toEqual({ provider: "openai", model: "gpt/x" });
    expect(format.splitModelKey("plain")).toEqual({ provider: "", model: "plain" });
  });
});

// ---- secrets.ts ----------------------------------------------------------------------------

describe("secrets", () => {
  test("secret names follow the vault's rule", () => {
    for (const ok of ["ab", "openai-key", "a_1", "x".repeat(48)]) expect(secrets.SECRET_NAME_RE.test(ok)).toBe(true);
    for (const bad of ["a", "-ab", "Ab", "a b", "x".repeat(49), "a.b"]) expect(secrets.SECRET_NAME_RE.test(bad)).toBe(false);
    expect(secrets.SECRET_KIND_IDS).toContain("custom");
  });

  test("kindRefused: only a consumer that declares kinds, without *, refuses another kind", () => {
    expect(secrets.kindRefused(undefined, "api_key")).toBe(false);
    expect(secrets.kindRefused({ kinds: undefined } as never, "api_key")).toBe(false);
    expect(secrets.kindRefused({ kinds: ["*"] } as never, "api_key")).toBe(false);
    expect(secrets.kindRefused({ kinds: ["github_pat"] } as never, "github_pat")).toBe(false);
    expect(secrets.kindRefused({ kinds: ["github_pat"] } as never, "api_key")).toBe(true);
  });

  test("draftValid needs a valid name, a kind and a value", () => {
    expect(secrets.draftValid(null)).toBe(false);
    expect(secrets.draftValid({ name: "ok-name", kind: "api_key", value: "v" })).toBe(true);
    expect(secrets.draftValid({ name: "Bad", kind: "api_key", value: "v" })).toBe(false);
    expect(secrets.draftValid({ name: "ok-name", kind: "  ", value: "v" })).toBe(false);
    expect(secrets.draftValid({ name: "ok-name", kind: "api_key", value: "" })).toBe(false);
  });

  test("createSecret and releaseSecret send what the vault expects, with the CSRF header", async () => {
    const sent: Array<{ url: string; method: string; body: unknown; csrf: string | null }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      sent.push({ url: String(url), method: String(init?.method), body: JSON.parse(String(init?.body)), csrf: headers.get("x-csrf-token") });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    api.setCsrf("csrf-1");
    await secrets.createSecret({ name: "new-key", kind: " api_key ", value: "v" }, "mcp:files");
    const existing: Secret = { name: "shared", kind: "api_key", allowedConsumers: ["tool:web_search"], updatedAt: 0, description: "d" };
    await secrets.releaseSecret(existing, "channel:main");
    // Already released: nothing is sent.
    await secrets.releaseSecret({ ...existing, allowedConsumers: ["channel:main"] }, "channel:main");
    expect(sent).toEqual([
      {
        url: "/api/secrets", method: "POST", csrf: "csrf-1",
        body: { name: "new-key", kind: "api_key", value: "v", allowedConsumers: ["mcp:files"], description: null, headerHint: null },
      },
      {
        url: "/api/secrets", method: "POST", csrf: "csrf-1",
        body: { name: "shared", allowedConsumers: ["tool:web_search", "channel:main"], description: "d", headerHint: null },
      },
    ]);
    api.setCsrf("");
  });
});
