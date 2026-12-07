/**
 * Release notes must list compose.yaml and .env.example changes (AGENTS.md §3.8).
 * The git-based check runs in CI on tag pushes (`pnpm run release:check`); this
 * test keeps every release section from v0.3.0 on in the required shape.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  changedLines,
  CHANGELOGS,
  checkConfigNotes,
  releaseSection,
  releaseTags,
  type ConfigChanges,
} from "../scripts/check-release-notes";

const ROOT = join(import.meta.dir, "..");
const [EN, ZH] = CHANGELOGS as [(typeof CHANGELOGS)[number], (typeof CHANGELOGS)[number]];
/** The first release made under this rule. */
const SINCE = [0, 3, 0];

const atLeast = (tag: string) => {
  const parts = tag.slice(1).split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) if (parts[i] !== SINCE[i]) return parts[i]! > SINCE[i]!;
  return true;
};

describe("release notes", () => {
  for (const spec of CHANGELOGS) {
    test(`${spec.path} lists configuration changes for every release since v0.3.0`, () => {
      const changelog = readFileSync(join(ROOT, spec.path), "utf8");
      const tags = releaseTags(changelog).filter(atLeast);
      expect(tags.length).toBeGreaterThan(0);
      for (const tag of tags) expect({ tag, problems: checkConfigNotes(releaseSection(changelog, tag), spec) }).toEqual({ tag, problems: [] });
    });
  }

  test("both languages cover the same releases", () => {
    const en = releaseTags(readFileSync(join(ROOT, EN.path), "utf8"));
    const zh = releaseTags(readFileSync(join(ROOT, ZH.path), "utf8"));
    expect(zh.filter(atLeast)).toEqual(en.filter(atLeast));
  });

  const section = (body: string) => `### Added\n\n- Something.\n\n${body}\n\n### Upgrade Notes\n\n- Nothing.\n`;
  const none: ConfigChanges = { "compose.yaml": [], ".env.example": [] };
  const envChanged: ConfigChanges = { "compose.yaml": [], ".env.example": ["-# TGSEEK_VERSION=v0.2.2", "+# TGSEEK_VERSION=v0.3.0"] };
  const documented = section([
    "### Configuration Changes",
    "",
    "- `compose.yaml`: No changes.",
    "- `.env.example`: the image tag example points to this release.",
    "",
    "```diff",
    "-# TGSEEK_VERSION=v0.2.2",
    "+# TGSEEK_VERSION=v0.3.0",
    "```",
  ].join("\n"));

  test("the git check requires every changed line in a diff block", () => {
    expect(checkConfigNotes(documented, EN, envChanged)).toEqual([]);
    expect(checkConfigNotes(documented, EN, {
      ...envChanged, ".env.example": [...envChanged[".env.example"], "+NEW_OPTION=1"],
    })).toEqual(["CHANGELOG.md: .env.example change missing from the diff block: +NEW_OPTION=1"]);
    expect(checkConfigNotes(documented, EN, { ...envChanged, "compose.yaml": ["+    init: true"] })).toEqual([
      "CHANGELOG.md: compose.yaml changed but is marked as unchanged",
      "CHANGELOG.md: compose.yaml change missing from the diff block: +    init: true",
    ]);
    expect(checkConfigNotes(documented, EN, none)).toEqual(['CHANGELOG.md: .env.example did not change; say "\\bno changes\\b"']);
  });

  test("missing sections and unmentioned files are reported", () => {
    expect(checkConfigNotes(null, EN)).toEqual(["CHANGELOG.md: no section for this release"]);
    expect(checkConfigNotes(section(""), EN)).toEqual(['CHANGELOG.md: missing "### Configuration Changes"']);
    expect(checkConfigNotes(section("### 配置变更\n\n- `compose.yaml`：无变更。"), ZH, none)).toEqual([
      "docs/zh-CN/CHANGELOG.md: \"### 配置变更\" does not mention .env.example",
    ]);
    expect(checkConfigNotes(section("### 配置变更\n\n- `compose.yaml`、`.env.example`：无变更。"), ZH, none)).toEqual([]);
  });

  test("changed lines skip git headers and blank lines", () => {
    const diff = [
      "diff --git c/.env.example w/.env.example",
      "--- c/.env.example",
      "+++ w/.env.example",
      "@@ -50 +50,2 @@",
      "-# TGSEEK_VERSION=v0.2.2",
      "+# TGSEEK_VERSION=v0.3.0   ",
      "+",
      "diff --git a/compose.yaml b/compose.yaml",
      "--- a/compose.yaml",
      "+++ b/compose.yaml",
    ].join("\n");
    expect(changedLines(diff)).toEqual(["-# TGSEEK_VERSION=v0.2.2", "+# TGSEEK_VERSION=v0.3.0"]);
  });

  test("the release section matches what the release job publishes", () => {
    const changelog = "# Changelog\n\n## [Unreleased]\n\n## [v0.3.0] - 2026-12-08\n\nbody\n\n## [v0.2.2] - 2026-12-07\n\nold\n";
    expect(releaseSection(changelog, "v0.3.0")).toBe("\nbody\n");
    expect(releaseTags(changelog)).toEqual(["v0.3.0", "v0.2.2"]);
  });
});
