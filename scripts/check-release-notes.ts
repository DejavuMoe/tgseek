/**
 * Release-notes rule (AGENTS.md §3.8): every release section of CHANGELOG.md
 * and docs/zh-CN/CHANGELOG.md has a "Configuration Changes" / "配置变更" part
 * that covers compose.yaml and .env.example since the previous tag. For each
 * file it either says "No changes" / "无变更", or shows every changed line in
 * a ```diff block.
 *
 *   bun run scripts/check-release-notes.ts           # v<package.json version>, against the working tree
 *   bun run scripts/check-release-notes.ts v0.3.0    # an existing tag, against that tag
 *
 * CI runs it on tag pushes, before images and the GitHub Release are published.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CONFIG_FILES = ["compose.yaml", ".env.example"] as const;
export type ConfigFile = (typeof CONFIG_FILES)[number];
export type ConfigChanges = Record<ConfigFile, string[]>;

export interface ChangelogSpec {
  path: string;
  heading: string;
  /** Matches a line stating that a file did not change. */
  none: RegExp;
}

export const CHANGELOGS: readonly ChangelogSpec[] = [
  { path: "CHANGELOG.md", heading: "### Configuration Changes", none: /\bno changes\b/i },
  { path: "docs/zh-CN/CHANGELOG.md", heading: "### 配置变更", none: /无变更/ },
];

const lines = (text: string) => text.split(/\r?\n/);

/** The body of `## [tag] …` up to the next `## ` heading: the same text the release job publishes. */
export function releaseSection(changelog: string, tag: string): string | null {
  const all = lines(changelog);
  const start = all.findIndex((l) => l.startsWith("## ") && l.includes(`[${tag}]`));
  if (start < 0) return null;
  const end = all.findIndex((l, i) => i > start && l.startsWith("## "));
  return all.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

/** Release tags with a section in the changelog, newest first. */
export function releaseTags(changelog: string): string[] {
  return lines(changelog).flatMap((l) => /^## \[(v\d+\.\d+\.\d+[^\]]*)\]/.exec(l)?.[1] ?? []);
}

/** Text under `heading` up to the next `##`/`###` heading. */
export function subsection(section: string, heading: string): string | null {
  const all = lines(section);
  const start = all.findIndex((l) => l.trim() === heading);
  if (start < 0) return null;
  const end = all.findIndex((l, i) => i > start && /^#{2,3} /.test(l));
  return all.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

/** `+`/`-` lines inside the hunks of a `git diff` output (never file headers), without blank lines. */
export function changedLines(diff: string): string[] {
  const changed: string[] = [];
  let inHunk = false;
  for (const line of lines(diff)) {
    if (line.startsWith("diff ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-]/.test(line) && line.slice(1).trim() !== "") changed.push(line.trimEnd());
  }
  return changed;
}

function diffBlockLines(text: string): Set<string> {
  const found = new Set<string>();
  let inDiff = false;
  for (const line of lines(text)) {
    const fence = /^\s*```(\w*)/.exec(line);
    if (fence) {
      inDiff = !inDiff && fence[1] === "diff";
      continue;
    }
    if (inDiff) found.add(line.trim());
  }
  return found;
}

/**
 * Problems with one changelog's release section. With `changes` (from git),
 * every changed line must be shown; without it only the shape is checked:
 * each file is mentioned and either marked unchanged or backed by a diff block.
 */
export function checkConfigNotes(section: string | null, spec: ChangelogSpec, changes?: ConfigChanges): string[] {
  if (section === null) return [`${spec.path}: no section for this release`];
  const notes = subsection(section, spec.heading);
  if (notes === null) return [`${spec.path}: missing "${spec.heading}"`];
  const diff = diffBlockLines(notes);
  const prose = lines(notes).filter((l) => !diff.has(l.trim()));
  const problems: string[] = [];
  for (const file of CONFIG_FILES) {
    const mentions = prose.filter((l) => l.includes(file));
    if (mentions.length === 0) {
      problems.push(`${spec.path}: "${spec.heading}" does not mention ${file}`);
      continue;
    }
    const unchanged = mentions.some((l) => spec.none.test(l));
    if (!changes) {
      if (!unchanged && diff.size === 0) problems.push(`${spec.path}: ${file} needs "${spec.none.source}" or a diff block`);
      continue;
    }
    const changed = changes[file];
    if (changed.length === 0) {
      if (!unchanged) problems.push(`${spec.path}: ${file} did not change; say "${spec.none.source}"`);
      continue;
    }
    if (unchanged) problems.push(`${spec.path}: ${file} changed but is marked as unchanged`);
    for (const line of changed) {
      if (!diff.has(line.trim())) problems.push(`${spec.path}: ${file} change missing from the diff block: ${line}`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const read = (path: string) => readFileSync(root + path, "utf8");
  const git = (...args: string[]): string => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString().trim()}`);
    return result.stdout.toString();
  };

  const tag = process.argv[2] ?? `v${(JSON.parse(read("package.json")) as { version: string }).version}`;
  const tagged = git("tag", "--list", tag).trim() !== "";
  const previous = git("describe", "--tags", "--abbrev=0", "--exclude", tag, tagged ? tag : "HEAD").trim();
  // Before tagging, compare with the working tree so uncommitted edits count too.
  const range = tagged ? [previous, tag] : [previous];
  const changes = Object.fromEntries(
    CONFIG_FILES.map((file) => [file, changedLines(git("diff", "--no-color", "--no-ext-diff", "-U0", ...range, "--", file))]),
  ) as ConfigChanges;

  for (const file of CONFIG_FILES) {
    console.log(`${file}: ${changes[file].length} changed line(s) since ${previous}`);
    for (const line of changes[file]) console.log(`  ${line}`);
  }
  const problems = CHANGELOGS.flatMap((spec) => checkConfigNotes(releaseSection(read(spec.path), tag), spec, changes));
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`);
    console.error(`\nRelease notes for ${tag} must list compose.yaml and .env.example changes (see AGENTS.md §3.8).`);
    process.exit(1);
  }
  console.log(`✓ release notes for ${tag} cover compose.yaml and .env.example changes since ${previous}`);
}
