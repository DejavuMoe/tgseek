/**
 * Runs the documentation checks of `scripts/check-docs.ts` (`pnpm run docs:check`)
 * against the repository, plus unit tests for the anchor and heading helpers.
 */
import { describe, expect, test } from "bun:test";
import {
  anchorsOf,
  checkCompanions,
  checkLinks,
  checkNames,
  checkReference,
  checkStamps,
  docFiles,
  format,
  githubSlug,
  headingsOf,
  registeredTools,
  runtimeSettingKeys,
} from "../scripts/check-docs";

const none = (problems: ReturnType<typeof checkStamps>) => expect(problems.map(format)).toEqual([]);

describe("docs:check helpers", () => {
  test("githubSlug follows GitHub's anchor rules", () => {
    expect(githubSlug("4. Release Checklist")).toBe("4-release-checklist");
    expect(githubSlug("1. v0.6.x Roadmap — Self-Learning Agent")).toBe("1-v06x-roadmap--self-learning-agent");
    expect(githubSlug("`PluginApi` and `ctx`")).toBe("pluginapi-and-ctx");
    expect(githubSlug("4. 发版检查清单")).toBe("4-发版检查清单");
  });

  test("anchorsOf numbers repeated headings and ignores fenced code", () => {
    const anchors = anchorsOf("# A\n\n## Same\n\n```\n# not a heading\n```\n\n## Same\n");
    expect([...anchors]).toEqual(["a", "same", "same-1"]);
    expect(headingsOf("# A\n```\n## x\n```\n### B").map((h) => h.level)).toEqual([1, 3]);
  });

  test("the code exposes tools and settings to check against", () => {
    expect(registeredTools().has("memory_save")).toBe(true);
    expect(registeredTools().has("sandbox_exec")).toBe(true);
    expect(runtimeSettingKeys().has("sandboxMode")).toBe(true);
    expect(docFiles()).toContain("docs/spec.md");
    expect(docFiles().some((f) => f.includes("/archive/"))).toBe(false);
  });
});

describe("documentation", () => {
  test("version and schema stamps match package.json and LATEST_SCHEMA_VERSION", () => none(checkStamps()));
  test("relative links and anchors resolve", () => none(checkLinks()));
  test("tool, setting and environment variable names exist in the code", () => none(checkNames()));
  test("Chinese companions have the same headings as the English files", () => none(checkCompanions()));
  test("the generated reference says what the code says (pnpm run docs:gen)", () => none(checkReference()));
});
