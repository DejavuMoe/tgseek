/**
 * SDK version rule (docs/roadmap.md §4.1): when anything that goes into the
 * npm packages `@tgseek/sdk` and `create-tgseek-plugin` changed since the
 * previous tag, the release raises `SDK_VERSION`. The `npm` CI job publishes
 * only a version the registry does not have, so without the raise it skips the
 * packages and npm keeps serving the old ones while the host has moved on.
 *
 * `SDK_VERSION` (src/sdk/contract/manifest.ts) is the one number to raise: the
 * builds and test/sdk-package.test.ts keep both package.json versions and the
 * templates' `^` range equal to it.
 *
 *   bun run scripts/check-sdk-version.ts             # the working tree against the latest release tag
 *   bun run scripts/check-sdk-version.ts v0.6.5      # an existing tag against the release tag before it
 *
 * Without an argument, right after `v<package.json version>` was tagged and
 * while the working tree still matches it, that tag is checked against the one
 * before it. Pre-release tags are never the base: npm gets no pre-release, so a
 * version first used by one is still unpublished.
 *
 * `pnpm run release:check` runs it after the release-notes check, and so does
 * the tag build in CI.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Everything the two packages are built from: folders end in "/", the rest are
 * single files the builds copy in. test/sdk-version.test.ts checks that the
 * package sources import nothing from the repository outside these folders.
 */
export const SDK_INPUTS = ["src/sdk/contract/", "src/sdk/testing/", "packages/sdk/", "packages/create-tgseek-plugin/", "LICENSE", "NOTICE"] as const;
export const SDK_VERSION_FILE = "src/sdk/contract/manifest.ts";

/** `SDK_VERSION` as written in src/sdk/contract/manifest.ts. */
export function sdkVersionOf(manifestSource: string): string {
  const found = /export const SDK_VERSION = "(\d+\.\d+\.\d+)";/.exec(manifestSource)?.[1];
  if (!found) throw new Error(`${SDK_VERSION_FILE}: no SDK_VERSION = "x.y.z"`);
  return found;
}

/** The changed paths that end up in a package (a build output under dist/ is not tracked). */
export function sdkInputs(paths: readonly string[]): string[] {
  return paths.filter((path) => SDK_INPUTS.some((input) => (input.endsWith("/") ? path.startsWith(input) : path === input)) && !/\/dist\//.test(path));
}

function compare(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

export interface SdkVersionCheck {
  /** Paths changed since the previous tag (any; filtered here). */
  changed: readonly string[];
  previous: string;
  current: string;
  /** The previous tag, for the messages. */
  since: string;
}

export function checkSdkVersion({ changed, previous, current, since }: SdkVersionCheck): string[] {
  const order = compare(current, previous);
  if (order < 0) return [`SDK_VERSION went down from ${previous} (${since}) to ${current}`];
  const inputs = sdkInputs(changed);
  if (inputs.length === 0 || order > 0) return [];
  const shown = inputs.slice(0, 10).map((path) => `  ${path}`);
  if (inputs.length > shown.length) shown.push(`  … and ${inputs.length - shown.length} more`);
  return [
    `the SDK packages changed since ${since} but SDK_VERSION is still ${current}; npm would keep serving the old ${current}:\n${shown.join("\n")}\n` +
      `  Raise SDK_VERSION in ${SDK_VERSION_FILE}, the version of packages/sdk and packages/create-tgseek-plugin, and the templates' "@tgseek/sdk" range (test/sdk-package.test.ts checks they agree).`,
  ];
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const git = (...args: string[]): string => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString().trim()}`);
    return result.stdout.toString();
  };
  const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);
  /** Package files that differ from `base`: in the working tree (untracked ones too), or at `head`. */
  const changedSince = (base: string, head?: string): string[] => [
    ...lines(git("diff", "--name-only", "--no-renames", base, ...(head ? [head] : []), "--", ...SDK_INPUTS)),
    ...(head ? [] : lines(git("ls-files", "--others", "--exclude-standard", "--", ...SDK_INPUTS))),
  ];
  /** The newest release tag reachable from `from`, never a pre-release ("v1.2.3-rc.1"). */
  const releaseBefore = (from: string, exclude?: string) =>
    git("describe", "--tags", "--abbrev=0", "--match", "v*", "--exclude", "*-*", ...(exclude ? ["--exclude", exclude] : []), from).trim();

  const arg = process.argv[2];
  const tag = arg ?? `v${(JSON.parse(readFileSync(root + "package.json", "utf8")) as { version: string }).version}`;
  const tagged = git("tag", "--list", tag).trim() !== "";
  // A named tag, or the release just tagged while the working tree still matches it:
  // that tag against the release before it. Otherwise the working tree against the latest release.
  const checkTag = tagged && (arg !== undefined || changedSince(tag).length === 0);
  const previous = checkTag ? releaseBefore(tag, tag) : releaseBefore("HEAD");
  if (Bun.spawnSync(["git", "cat-file", "-e", `${previous}:${SDK_VERSION_FILE}`], { cwd: root }).exitCode !== 0) {
    console.log(`✓ ${previous} has no SDK packages to compare with`);
    process.exit(0);
  }
  const changed = checkTag ? changedSince(previous, tag) : changedSince(previous);
  const before = sdkVersionOf(git("show", `${previous}:${SDK_VERSION_FILE}`));
  const now = sdkVersionOf(checkTag ? git("show", `${tag}:${SDK_VERSION_FILE}`) : readFileSync(root + SDK_VERSION_FILE, "utf8"));

  console.log(`SDK_VERSION ${before} at ${previous}, ${now} ${checkTag ? `at ${tag}` : "in the working tree"}; ${sdkInputs(changed).length} package file(s) changed`);
  const problems = checkSdkVersion({ changed, previous: before, current: now, since: previous });
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`);
    console.error("\nSee docs/roadmap.md §4.1.");
    process.exit(1);
  }
  console.log(now === before ? `✓ the SDK packages did not change since ${previous}` : `✓ the SDK packages move from ${before} to ${now}`);
}
