/**
 * The pure helpers and error classes of the SDK contract (`src/sdk/contract/helpers.ts`, `errors.ts`): they ship in
 * `@tgseek/sdk` and run the same way in a plugin author's test run as in the host.
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  ConnectorHttpError, ConnectorTooLargeError, PluginBudgetError, PluginPermissionError, PluginScopeError, PluginStorageError,
  PluginToolError, ReadOnlyViolationError,
} from "../src/sdk/contract/errors";
import {
  extractJsonObject, formatLocal, gapFromError, getJsonPath, isValidTimeZone, localDate, mdLink, mdText, SECRET_NAME_RE, sha256Hex,
} from "../src/sdk/contract/helpers";

describe("SDK contract helpers", () => {
  test("SECRET_NAME_RE takes 2 to 48 lower-case letters, digits, `_` and `-`, starting with a letter or digit", () => {
    for (const good of ["ab", "github_token", "a-b_c", "0key", "x".repeat(48)]) expect(SECRET_NAME_RE.test(good)).toBe(true);
    for (const bad of ["", "a", "Github", "_lead", "-lead", "has space", "dot.ted", "x".repeat(49), "ключ"]) expect(SECRET_NAME_RE.test(bad)).toBe(false);
  });

  test("sha256Hex digests text and bytes alike", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe(createHash("sha256").update("abc").digest("hex"));
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(sha256Hex("abc"));
    expect(sha256Hex("你好")).toMatch(/^[0-9a-f]{64}$/);
  });

  test("getJsonPath follows own fields and numeric indices only", () => {
    const value = { a: { b: [10, { c: "deep" }] }, "": 1, n: null };
    expect(getJsonPath(value, "")).toBe(value);
    expect(getJsonPath(value, "a.b.0")).toBe(10);
    expect(getJsonPath(value, "a.b.1.c")).toBe("deep");
    expect(getJsonPath(value, "a.b.length")).toBeUndefined();
    expect(getJsonPath(value, "a.b.x")).toBeUndefined();
    expect(getJsonPath(value, "a.missing.c")).toBeUndefined();
    expect(getJsonPath(value, "n.x")).toBeUndefined();
    expect(getJsonPath(value, "a.toString")).toBeUndefined();
    expect(getJsonPath(value, "__proto__")).toBeUndefined();
    expect(getJsonPath("text", "length")).toBeUndefined();
    expect(getJsonPath([1, 2], "1")).toBe(2);
  });

  test("mdText collapses whitespace, clips and escapes Markdown", () => {
    expect(mdText("  a\n\tb  ")).toBe("a b");
    expect(mdText("*bold* _it_ `code` [x](y) <b> # ! | ~ \\")).toBe("\\*bold\\* \\_it\\_ \\`code\\` \\[x\\]\\(y\\) \\<b\\> \\# \\! \\| \\~ \\\\");
    expect(mdText("abcdef", 3)).toBe("abc…");
    expect(mdText("abc", 3)).toBe("abc");
    expect(mdText("x".repeat(250))).toBe(`${"x".repeat(200)}…`);
  });

  test("mdLink links only a plain http(s) address", () => {
    expect(mdLink("Docs", "https://example.com/a?b=1")).toBe("[Docs](https://example.com/a?b=1)");
    expect(mdLink("Plain", "http://example.com")).toBe("[Plain](http://example.com)");
    for (const url of [null, undefined, "", "javascript:alert(1)", "ftp://example.com", "https://example.com/a b", "https://example.com/(x)", "https://e.com/<x>", "//example.com"]) {
      expect(mdLink("label", url)).toBe("label");
    }
  });

  test("extractJsonObject reads a fenced block or the outermost braces, else null", () => {
    expect(extractJsonObject('Sure:\n```json\n{"a": 1}\n```\nDone')).toEqual({ a: 1 });
    expect(extractJsonObject('```\n{"b": [1, 2]}\n```')).toEqual({ b: [1, 2] });
    expect(extractJsonObject('The answer is {"c": {"d": true}} as asked.')).toEqual({ c: { d: true } });
    // A broken fence falls back to the braces of the whole text.
    expect(extractJsonObject('```json\nnot json\n``` but {"e": 2}')).toEqual({ e: 2 });
    expect(extractJsonObject("no object here")).toBeNull();
    expect(extractJsonObject("{ broken")).toBeNull();
    expect(extractJsonObject("")).toBeNull();
  });

  test("isValidTimeZone accepts IANA zones and refuses others", () => {
    for (const zone of ["UTC", "Asia/Shanghai", "America/New_York", "Europe/Berlin"]) expect(isValidTimeZone(zone)).toBe(true);
    for (const zone of ["Mars/Base", "not a zone", "UTC+99"]) expect(isValidTimeZone(zone)).toBe(false);
  });

  test("formatLocal and localDate write the time of a zone", () => {
    const at = Date.UTC(2026, 11, 7, 6, 3); // 2026-12-07 06:03 UTC, a Monday
    expect(formatLocal(at, "UTC")).toBe("2026-12-07 06:03");
    expect(formatLocal(at, "Asia/Shanghai")).toBe("2026-12-07 14:03");
    expect(formatLocal(at, "America/New_York")).toBe("2026-12-07 01:03");
    expect(formatLocal(at, "UTC", true)).toBe("2026-12-07 06:03 Monday");
    expect(formatLocal(at, "Asia/Shanghai", true, "zh-CN")).toBe("2026-12-07 14:03 星期一");
    // Midnight is 00, never 24.
    expect(formatLocal(Date.UTC(2026, 0, 1, 0, 0), "UTC")).toBe("2026-01-01 00:00");
    expect(localDate(at, "UTC")).toBe("2026-12-07");
    expect(localDate(Date.UTC(2026, 11, 7, 20, 0), "Asia/Shanghai")).toBe("2026-12-08");
    expect(localDate(Date.UTC(2026, 11, 7, 2, 0), "America/Los_Angeles")).toBe("2026-12-06");
  });

  test("gapFromError keeps the area, the repository, an HTTP status and the message", () => {
    expect(gapFromError("issues", new Error("timed out"))).toEqual({ area: "issues", reason: "timed out" });
    expect(gapFromError("issues", new Error("boom"), "a/b")).toEqual({ area: "issues", repo: "a/b", reason: "boom" });
    const http = new ConnectorHttpError("rate limited", 403, "https://api.example.com/x", "");
    expect(gapFromError("pulls", http, "a/b")).toEqual({ area: "pulls", repo: "a/b", status: 403, reason: "rate limited" });
    expect(gapFromError("feed", "plain text")).toEqual({ area: "feed", reason: "plain text" });
    expect(gapFromError("feed", null)).toEqual({ area: "feed", reason: "null" });
    expect(gapFromError("feed", { status: "500" })).toEqual({ area: "feed", reason: "[object Object]" });
  });
});

describe("SDK contract errors", () => {
  test("message-only errors keep their name, message and cause", () => {
    const cause = new Error("root");
    for (const Kind of [PluginToolError, PluginStorageError, ReadOnlyViolationError, ConnectorTooLargeError]) {
      const err = new Kind("went wrong", { cause });
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(Kind);
      expect(err.name).toBe(Kind.name);
      expect(err.message).toBe("went wrong");
      expect(err.cause).toBe(cause);
      expect(new Kind().message).toBe("");
      expect(String(new Kind("x"))).toBe(`${Kind.name}: x`);
    }
  });

  test("errors with fields say what was refused", () => {
    const permission = new PluginPermissionError("probe", "network", "example.com");
    expect(permission).toMatchObject({ name: "PluginPermissionError", pluginId: "probe", domain: "network", entry: "example.com" });
    expect(permission.message).toBe('plugin probe has no "network" permission for example.com');

    const budget = new PluginBudgetError("probe", 1_000, 1_200);
    expect(budget).toMatchObject({ name: "PluginBudgetError", pluginId: "probe", limit: 1_000, used: 1_200 });
    expect(budget.message).toBe("plugin probe has used its daily model budget (1200 of 1000 tokens)");

    const scope = new PluginScopeError("probe", "main:chat:-1");
    expect(scope).toMatchObject({ name: "PluginScopeError", pluginId: "probe", scopeKey: "main:chat:-1" });
    expect(scope.message).toBe("plugin probe is not enabled in main:chat:-1");

    const http = new ConnectorHttpError("not found", 404, "https://api.example.com/x", "{\"message\":\"Not Found\"}", 59, 1_700_000_000, "30", "issues=read");
    expect(http).toMatchObject({
      name: "ConnectorHttpError", message: "not found", status: 404, url: "https://api.example.com/x", bodySnippet: "{\"message\":\"Not Found\"}",
      rateLimitRemaining: 59, rateLimitReset: 1_700_000_000, retryAfter: "30", acceptedPermissions: "issues=read",
    });
    const bare = new ConnectorHttpError("bad", 500, "https://e.com", "");
    expect(bare.rateLimitRemaining).toBeUndefined();
    expect(bare.retryAfter).toBeUndefined();
    for (const err of [permission, budget, scope, http]) expect(err).toBeInstanceOf(Error);
  });
});
