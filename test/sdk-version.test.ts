/**
 * A change to what goes into the npm packages needs a new SDK_VERSION
 * (docs/roadmap.md §4.1). The git-based check runs in `pnpm run release:check`
 * and in CI on tag pushes; this test covers the rule and keeps the list of
 * inputs complete.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { checkSdkVersion, SDK_INPUTS, SDK_VERSION_FILE, sdkInputs, sdkVersionOf } from "../scripts/check-sdk-version";
import { SDK_VERSION } from "../src/sdk/contract/manifest";

const ROOT = join(import.meta.dir, "..");

describe("SDK version rule", () => {
  test("reads SDK_VERSION from the manifest source", () => {
    expect(sdkVersionOf(readFileSync(join(ROOT, SDK_VERSION_FILE), "utf8"))).toBe(SDK_VERSION);
    expect(() => sdkVersionOf("export const SDK_VERSION = SOMETHING;")).toThrow();
  });

  test("only package inputs count, never build output or the rest of the core", () => {
    expect(sdkInputs([
      "src/sdk/contract/plugin.ts",
      "src/sdk/testing/index.ts",
      "packages/sdk/README.md",
      "packages/create-tgseek-plugin/templates/tool/src/index.ts",
      "packages/sdk/dist/index.js",
      "NOTICE",
      "LICENSE.md",
      "src/sdk/runtime.ts",
      "src/agent/inbound.ts",
      "docs/plugin-sdk.md",
    ])).toEqual([
      "src/sdk/contract/plugin.ts",
      "src/sdk/testing/index.ts",
      "packages/sdk/README.md",
      "packages/create-tgseek-plugin/templates/tool/src/index.ts",
      "NOTICE",
    ]);
  });

  const base = { previous: "2.2.0", since: "v0.6.5" };

  test("a change to the packages needs a higher version", () => {
    const problems = checkSdkVersion({ ...base, current: "2.2.0", changed: ["src/sdk/contract/plugin.ts", "src/agent/inbound.ts"] });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("SDK_VERSION is still 2.2.0");
    expect(problems[0]).toContain("src/sdk/contract/plugin.ts");
    expect(problems[0]).not.toContain("src/agent/inbound.ts");
    expect(checkSdkVersion({ ...base, current: "2.2.1", changed: ["src/sdk/contract/plugin.ts"] })).toEqual([]);
    expect(checkSdkVersion({ ...base, current: "2.10.0", changed: ["src/sdk/contract/plugin.ts"] })).toEqual([]);
  });

  test("no change needs no new version, and a version never goes down", () => {
    expect(checkSdkVersion({ ...base, current: "2.2.0", changed: ["src/agent/inbound.ts", "packages/sdk/dist/cli.js"] })).toEqual([]);
    expect(checkSdkVersion({ ...base, current: "2.3.0", changed: [] })).toEqual([]);
    expect(checkSdkVersion({ ...base, current: "2.1.9", changed: [] })).toEqual(["SDK_VERSION went down from 2.2.0 (v0.6.5) to 2.1.9"]);
  });

  test("a long list is cut", () => {
    const changed = Array.from({ length: 13 }, (_, i) => `packages/sdk/src/f${i}.ts`);
    expect(checkSdkVersion({ ...base, current: "2.2.0", changed })[0]).toContain("… and 3 more");
  });

  // If a package started importing a file outside SDK_INPUTS, a change to that
  // file would reach npm without the check asking for a new version.
  test("the packages import nothing from the repository outside SDK_INPUTS", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return name === "dist" || name === "node_modules" || name === "templates" ? [] : files(path);
        return /\.ts$/.test(name) ? [path] : [];
      });
    const sources = SDK_INPUTS.filter((input) => input.endsWith("/")).flatMap((dir) => files(join(ROOT, dir)));
    expect(sources.length).toBeGreaterThan(10);
    const outside: string[] = [];
    for (const file of sources) {
      for (const [, spec] of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
        const target = relative(ROOT, resolve(dirname(file), spec!)).replaceAll("\\", "/");
        // A folder import ("../contract") resolves to its index.ts.
        if (!SDK_INPUTS.some((dir) => `${target}/`.startsWith(dir))) outside.push(`${relative(ROOT, file).replaceAll("\\", "/")} → ${spec}`);
      }
    }
    expect(outside).toEqual([]);
    // The declarations are emitted from the same two folders.
    const types = JSON.parse(readFileSync(join(ROOT, "packages/sdk/tsconfig.types.json"), "utf8")) as { include: string[] };
    expect(types.include).toEqual(["../../src/sdk/contract", "../../src/sdk/testing"]);
  });
});
