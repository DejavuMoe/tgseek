/** DU-51: what a sandbox command created or changed in its workspace (`src/sandbox/changes.ts`). */
import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CHANGES_SKIPPED_DIRS, listWorkspace, workspaceChanges } from "../src/sandbox/changes";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tgseek-du51-"));
  dirs.push(dir);
  return dir;
}

describe("workspace changes (DU-51)", () => {
  test("lists regular files with forward slashes; dependency and cache directories and links are left out", () => {
    const root = workspace();
    mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    writeFileSync(path.join(root, "a.txt"), "12345");
    writeFileSync(path.join(root, "src", "deep", "b.py"), "x");
    for (const skipped of CHANGES_SKIPPED_DIRS) {
      mkdirSync(path.join(root, skipped), { recursive: true });
      writeFileSync(path.join(root, skipped, "inside"), "x");
    }
    try {
      symlinkSync(path.join(root, "a.txt"), path.join(root, "link.txt"));
    } catch {
      // No right to make links on this host: the rule is covered where links exist.
    }
    const listing = listWorkspace(root)!;
    expect([...listing.keys()].sort()).toEqual(["a.txt", "src/deep/b.py"]);
    expect(listing.get("a.txt")?.bytes).toBe(5);
  });

  test("a new file is created, one with another size or time is changed, an untouched or removed one is not named", () => {
    const root = workspace();
    for (const name of ["same.txt", "grown.txt", "touched.txt", "gone.txt"]) writeFileSync(path.join(root, name), "one");
    const before = listWorkspace(root);
    writeFileSync(path.join(root, "grown.txt"), "one and more");
    utimesSync(path.join(root, "touched.txt"), new Date(), new Date(Date.now() + 60_000));
    rmSync(path.join(root, "gone.txt"));
    mkdirSync(path.join(root, "out"));
    writeFileSync(path.join(root, "out", "new.csv"), "a,b\n");
    expect(workspaceChanges(before, listWorkspace(root))).toEqual({
      files: [
        { path: "grown.txt", bytes: 12, change: "changed" },
        { path: "out/new.csv", bytes: 4, change: "created" },
        { path: "touched.txt", bytes: 3, change: "changed" },
      ],
      more: 0,
    });
    // Nothing changed: an empty list, not "unknown".
    expect(workspaceChanges(listWorkspace(root), listWorkspace(root))).toEqual({ files: [], more: 0 });
  });

  test("the list is bounded and the rest counted; a workspace over the cap is not compared at all", () => {
    const root = workspace();
    const before = listWorkspace(root);
    for (let i = 0; i < 7; i++) writeFileSync(path.join(root, `f${i}.txt`), "x");
    const changes = workspaceChanges(before, listWorkspace(root), 5);
    expect(changes.files.map((f) => f.path)).toEqual(["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt"]);
    expect(changes.more).toBe(2);
    expect(listWorkspace(root, 6)).toBeNull();
    expect(listWorkspace(root, 7)?.size).toBe(7);
    // Directories count against the same budget: a tree of empty ones is not walked to its end either.
    for (let i = 0; i < 4; i++) mkdirSync(path.join(root, "empty", String(i)), { recursive: true });
    expect(listWorkspace(root, 11)).toBeNull();
    expect(listWorkspace(root, 12)?.size).toBe(7);
    expect(workspaceChanges(before, listWorkspace(root, 6))).toEqual({ files: [], more: 0, unknown: true });
    expect(workspaceChanges(null, listWorkspace(root))).toEqual({ files: [], more: 0, unknown: true });
    // A directory whose own size says it holds very many entries is not opened (where the filesystem keeps such a size).
    const big = path.join(root, "big");
    mkdirSync(big);
    const emptySize = lstatSync(big).size;
    for (let i = 0; i < 400; i++) writeFileSync(path.join(big, `a-rather-long-file-name-to-fill-the-directory-${i}.txt`), "");
    if (lstatSync(big).size > emptySize) {
      expect(listWorkspace(root, 10_000, emptySize)).toBeNull();
      expect(listWorkspace(big, 10_000, emptySize)).toBeNull();
    }
    expect(listWorkspace(root, 10_000)?.size).toBe(407);
    // A root that is not there reads as empty, not as a failure.
    expect(listWorkspace(path.join(root, "missing"))?.size).toBe(0);
  });
});
