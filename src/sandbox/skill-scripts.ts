/**
 * The scripts of skills inside the sandbox (SK-2, D11).
 *
 * Every conversation gets its own directory `<DATA_DIR>/sandbox/skills/<scope hash>`
 * holding the scripts of the skills that are enabled for it right now, as
 * `<skill id>/<path>`. The runner refreshes it before each command and hands it
 * to the launcher with `--skills-dir`, which grants read and execute only: it is
 * never one of the command's writable directories, so no command (an owner's or
 * a member's) can change, chmod or delete what is there, and a conversation never
 * sees the scripts of a skill that is off for it, or the directory of another
 * conversation.
 *
 * Every entry is a plain file (mode 0555) or directory (0555) written by the
 * service; nothing is linked. A refresh builds a new tree next to the old one and
 * swaps it in with renames.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isSkillFilePath, type SkillFiles } from "../skills/files";
import { swapDirectory } from "../util/swap";

/** `<DATA_DIR>/sandbox/skills`. */
export const SANDBOX_SKILLS_DIR = "skills";
/** The environment variable a command finds its conversation's skill scripts under. */
export const SKILLS_DIR_ENV = "TGSEEK_SKILLS_DIR";

const SKILL_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const READ_ONLY_FILE = 0o555;
const READ_ONLY_DIR = 0o555;

/** One enabled skill's scripts. */
export interface ScriptSet {
  id: string;
  files: SkillFiles;
}

/** The directory name of a conversation: a hash, so a scope key never becomes a path. */
export function scopeDirName(scopeKey: string): string {
  return createHash("sha256").update(`skills:${scopeKey}`).digest("hex").slice(0, 24);
}

function digestOf(sets: readonly ScriptSet[]): string {
  const hash = createHash("sha256");
  for (const set of [...sets].sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(`${set.id}\0`);
    for (const file of Object.keys(set.files).sort()) hash.update(`${file}\0${set.files[file]}\0`);
    hash.update("\x01");
  }
  return hash.digest("hex");
}

/** Removes a tree this module wrote; its read-only directories are opened for removal first. Never follows a link. */
export function removeTree(dir: string): void {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isSymbolicLink()) {
    try {
      // A directory needs write access to lose its entries; a read-only file cannot be removed on Windows.
      chmodSync(dir, info.isDirectory() ? 0o700 : 0o600);
    } catch {
      // removal below says what went wrong
    }
  }
  if (info.isDirectory()) for (const name of readdirSync(dir)) removeTree(path.join(dir, name));
  rmSync(dir, { recursive: true, force: true });
}

export class SkillScriptMirror {
  /** `<DATA_DIR>/sandbox/skills`. */
  readonly root: string;
  /** What each conversation's directory holds now (by digest); rebuilt once after a restart. */
  private readonly current = new Map<string, string>();
  private swept = false;
  private readonly revisions = new Map<string, string>();
  private readonly refs = new Map<string, number>();

  pin(scope: string): () => void {
    const dir = this.dirFor(scope);
    this.refs.set(dir, (this.refs.get(dir) ?? 0) + 1);
    return () => {
      const left = this.refs.get(dir)! - 1;
      if (left) this.refs.set(dir, left);
      else {
        this.refs.delete(dir);
        if (dir !== this.dirFor(scope) || !this.current.has(scope)) removeTree(dir);
      }
    };
  }

  constructor(sandboxBase: string) {
    this.root = path.join(sandboxBase, SANDBOX_SKILLS_DIR);
  }

  /** The directory of a conversation (it may not exist yet). */
  dirFor(scopeKey: string): string {
    return this.revisions.get(scopeKey) ?? path.join(this.root, scopeDirName(scopeKey));
  }

  /**
   * Makes the conversation's directory hold exactly `sets` and returns it; null (and nothing on disk) when no
   * enabled skill there has a script.
   */
  sync(scopeKey: string, sets: readonly ScriptSet[]): string | null {
    let dir = this.dirFor(scopeKey);
    const usable = sets.filter((set) => SKILL_ID_RE.test(set.id) && Object.keys(set.files).some(isSkillFilePath));
    this.ensureRoot();
    if (usable.length === 0) {
      this.current.delete(scopeKey);
      this.revisions.delete(scopeKey);
      if (!this.refs.has(dir)) removeTree(dir);
      return null;
    }
    const digest = digestOf(usable);
    if (this.current.get(scopeKey) === digest && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
    const tag = randomUUID();
    if (this.refs.has(dir)) dir = path.join(this.root, `.revision-${scopeDirName(scopeKey)}-${tag}`);
    const stage = path.join(this.root, `.stage-${tag}`);
    const old = path.join(this.root, `.old-${tag}`);
    try {
      this.build(stage, usable);
      // The previous tree waits at `old` and is dropped only once the new one is in place; a failed swap puts it back.
      const swap = swapDirectory(dir, stage, old, removeTree);
      this.revisions.set(scopeKey, dir);
      this.current.set(scopeKey, digest);
      swap.commit();
    } finally {
      removeTree(stage);
    }
    return dir;
  }

  private ensureRoot(): void {
    const existing = lstatSync(this.root, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw new Error("Invalid sandbox skills directory.");
    // Nobody lists it: a command is only ever given its own conversation's directory.
    if (!existing) mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (this.swept) return;
    this.swept = true;
    // A refresh that a stop interrupted left its staging tree behind.
    for (const name of readdirSync(this.root)) {
      if (name.startsWith(".stage-") || name.startsWith(".old-") || name.startsWith(".revision-")) removeTree(path.join(this.root, name));
    }
  }

  private build(stage: string, sets: readonly ScriptSet[]): void {
    const dirs: string[] = [stage];
    mkdirSync(stage, { mode: 0o700 });
    for (const set of sets) {
      const base = path.join(stage, set.id);
      mkdirSync(base, { mode: 0o700 });
      dirs.push(base);
      for (const [rel, content] of Object.entries(set.files)) {
        // Checked again here: only plain relative paths become files.
        if (!isSkillFilePath(rel)) continue;
        const segments = rel.split("/");
        let parent = base;
        for (const segment of segments.slice(0, -1)) {
          parent = path.join(parent, segment);
          if (!existsSync(parent)) {
            mkdirSync(parent, { mode: 0o700 });
            dirs.push(parent);
          }
        }
        writeFileSync(path.join(parent, segments.at(-1)!), content, { flag: "wx", mode: READ_ONLY_FILE });
        chmodSync(path.join(parent, segments.at(-1)!), READ_ONLY_FILE);
      }
    }
    // Deepest first, so a parent is closed after its children were written.
    for (const dir of dirs.reverse()) chmodSync(dir, READ_ONLY_DIR);
  }
}
