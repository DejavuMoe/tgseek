import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  MAX_SKILL_BYTES, parseSkillMarkdown, SKILL_TRUNCATION_MARKER, skillAppliesTo, SkillError, skillIdFromName, SkillManager, type SkillDownloader,
} from "../src/skills/manager";
import { createToolExecutor } from "../src/tools";
import { dmScope, freshRepos, GROUP_SCOPE, groupScope, makePort, makeServices, silentLog, toolCtx } from "./helpers";

const RELEASE = `---
name: Release Notes
description: Writes release notes from merged pull requests.
triggers: [release, changelog, "发版"]
scopes:
  - chat
  # comments are ignored
  - dm
---
# Release notes

1. List the merged pull requests.
2. Group them by area.
`;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-skills-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function manager(opts: { dataDir?: string; http?: SkillDownloader } = {}) {
  const repos = freshRepos();
  cleanups.push(() => repos.db.close());
  return { repos, skills: new SkillManager({ repo: repos.skills, log: silentLog, ...opts }) };
}

describe("SKILL.md frontmatter", () => {
  test("scalars, quoted values, inline and block lists", () => {
    const { meta, body } = parseSkillMarkdown(RELEASE);
    expect(meta).toEqual({ name: "Release Notes", description: "Writes release notes from merged pull requests.", triggers: ["release", "changelog", "发版"], scopes: ["chat", "dm"] });
    expect(body).toStartWith("# Release notes");
    // BOM and CRLF line endings are accepted; single quotes escape by doubling.
    const crlf = String.fromCharCode(0xfeff) + "---\r\nname: 'It''s'\r\ndescription: \"Quoted: yes\"\r\ntriggers: a, b\r\n---\r\nBody";
    expect(parseSkillMarkdown(crlf)).toEqual({ meta: { name: "It's", description: "Quoted: yes", triggers: ["a", "b"], scopes: [] }, body: "Body" });
  });

  test("missing frontmatter, name or description is refused with a stable code", () => {
    const codeOf = (text: string) => {
      try {
        parseSkillMarkdown(text);
        return null;
      } catch (err) {
        return err instanceof SkillError ? err.code : "other";
      }
    };
    expect(codeOf("# no frontmatter")).toBe("SKILL_FRONTMATTER");
    expect(codeOf("---\ndescription: x\n---\n")).toBe("SKILL_NAME_REQUIRED");
    expect(codeOf("---\nname: x\n---\n")).toBe("SKILL_DESCRIPTION_REQUIRED");
  });

  test("ids and scope matching", () => {
    expect(skillIdFromName("Release Notes!")).toBe("release-notes");
    expect(skillIdFromName("发版助手")).toMatch(/^skill-[0-9a-f]+$/);
    expect(skillAppliesTo(["global"], GROUP_SCOPE)).toBe(true);
    expect(skillAppliesTo(["chat"], GROUP_SCOPE)).toBe(true);
    expect(skillAppliesTo(["dm"], GROUP_SCOPE)).toBe(false);
    expect(skillAppliesTo([GROUP_SCOPE], GROUP_SCOPE)).toBe(true);
    expect(skillAppliesTo([GROUP_SCOPE], groupScope("-5"))).toBe(false);
  });
});

describe("SkillManager", () => {
  test("CRUD mirrors SKILL.md files in the data directory and adopts files found there", () => {
    const dataDir = tempDir();
    const { repos, skills } = manager({ dataDir });
    const created = skills.create({ content: RELEASE });
    expect(created).toMatchObject({ id: "release-notes", name: "Release Notes", enabled: true, scopes: ["chat", "dm"], triggers: ["release", "changelog", "发版"], sourceUrl: null });
    const file = join(dataDir, "skills", "release-notes", "SKILL.md");
    expect(readFileSync(file, "utf8")).toBe(RELEASE);
    expect(() => skills.create({ content: RELEASE })).toThrow(expect.objectContaining({ code: "SKILL_EXISTS" }));
    expect(() => skills.create({ id: "Bad Id", content: RELEASE })).toThrow(expect.objectContaining({ code: "SKILL_ID_INVALID" }));
    expect(() => skills.create({ id: "big", content: RELEASE + "x".repeat(MAX_SKILL_BYTES) })).toThrow(expect.objectContaining({ code: "SKILL_TOO_LARGE" }));
    expect(() => skills.update("release-notes", { scopes: ["everywhere"] })).toThrow(expect.objectContaining({ code: "SKILL_SCOPES_INVALID" }));

    const updated = skills.update("release-notes", { content: RELEASE.replace("Release Notes", "Release Helper"), enabled: false, scopes: ["global"] });
    expect(updated).toMatchObject({ name: "Release Helper", enabled: false, scopes: ["global"] });
    expect(readFileSync(file, "utf8")).toContain("Release Helper");
    expect(() => skills.update("nope", { enabled: true })).toThrow(expect.objectContaining({ status: 404 }));

    // A file dropped into the data directory by the operator is adopted, disabled.
    mkdirSync(join(dataDir, "skills", "triage"), { recursive: true });
    writeFileSync(join(dataDir, "skills", "triage", "SKILL.md"), "---\nname: Triage\ndescription: Sorts issues.\n---\nSteps");
    mkdirSync(join(dataDir, "skills", "broken"), { recursive: true });
    writeFileSync(join(dataDir, "skills", "broken", "SKILL.md"), "no frontmatter");
    expect(skills.syncFromDisk()).toEqual({ imported: ["triage"] });
    expect(skills.get("triage")).toMatchObject({ enabled: false, scopes: ["global"], content: "---\nname: Triage\ndescription: Sorts issues.\n---\nSteps" });
    expect(skills.syncFromDisk()).toEqual({ imported: [] });

    expect(skills.delete("release-notes")).toBe(true);
    expect(existsSync(join(dataDir, "skills", "release-notes"))).toBe(false);
    expect(repos.skills.get("release-notes")).toBeNull();
    expect(skills.delete("release-notes")).toBe(false);
  });

  test("HTTPS import goes through the downloader and starts disabled", async () => {
    const requests: Record<string, unknown>[] = [];
    const files = new Map([
      ["https://skills.example/release/SKILL.md", new TextEncoder().encode(RELEASE)],
      ["https://skills.example/binary", new Uint8Array([0xff, 0xfe, 0xfd])],
    ]);
    const http: SkillDownloader = {
      async getBytes(input) {
        requests.push(input);
        const bytes = files.get(input.url);
        return { status: bytes ? 200 : 404, ok: bytes !== undefined, url: input.url, bytes: bytes ?? new Uint8Array() };
      },
    };
    const { skills } = manager({ http });
    const imported = await skills.importUrl("https://skills.example/release/SKILL.md");
    expect(imported).toMatchObject({ id: "release-notes", enabled: false, sourceUrl: "https://skills.example/release/SKILL.md" });
    expect(requests[0]).toMatchObject({ byOwner: true, httpsOnly: true, maxBytes: MAX_SKILL_BYTES + 1 });
    const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (err: SkillError) => [err.status, err.code]);
    expect(await codeOf(skills.importUrl("http://skills.example/release/SKILL.md"))).toEqual([400, "INVALID_URL"]);
    expect(await codeOf(skills.importUrl("https://user:pw@skills.example/x"))).toEqual([400, "INVALID_URL"]);
    expect(await codeOf(skills.importUrl("https://skills.example/missing"))).toEqual([502, "SKILL_DOWNLOAD_FAILED"]);
    expect(await codeOf(skills.importUrl("https://skills.example/binary", { id: "bin" }))).toEqual([400, "SKILL_NOT_TEXT"]);
    expect(await codeOf(manager().skills.importUrl("https://skills.example/x"))).toEqual([503, "SKILL_IMPORT_UNAVAILABLE"]);
  });

  test("the prompt catalog lists active skills of the scope within its budget", () => {
    const { skills } = manager();
    expect(skills.catalogFor(GROUP_SCOPE)).toBeNull();
    skills.create({ content: RELEASE });
    skills.create({ id: "dm-only", content: "---\nname: Private\ndescription: Only in private chats.\n---\n", scopes: ["dm"] });
    skills.create({ id: "off", content: "---\nname: Off\ndescription: Disabled.\n---\n", enabled: false });
    const catalog = skills.catalogFor(GROUP_SCOPE)!;
    expect(catalog).toContain("## Available skills");
    expect(catalog).toContain("- release-notes: Release Notes — Writes release notes from merged pull requests. (triggers: release, changelog, 发版)");
    expect(catalog).not.toContain("dm-only");
    expect(catalog).not.toContain("Disabled.");
    // The body is never in the catalog: the model reads it with skill_read.
    expect(catalog).not.toContain("Group them by area");
    expect(skills.catalogFor(dmScope("7"))).toContain("dm-only");

    for (let i = 0; i < 30; i++) skills.create({ id: `bulk-${i}`, content: `---\nname: Bulk ${i}\ndescription: ${"A long description. ".repeat(4)}\n---\n` });
    const bounded = skills.catalogFor(GROUP_SCOPE)!;
    expect(bounded.length).toBeLessThanOrEqual(1_500 + 40);
    expect(bounded).toMatch(/\(\d+ more skills left out for length\)/);
  });

  test("skill_read returns bounded content and is gated by scope and switch", async () => {
    const { repos, skills } = manager();
    skills.create({ id: "long", content: `---\nname: Long\ndescription: Long one.\nscopes: chat\n---\n${"step ".repeat(5_000)}` });
    skills.create({ id: "off", content: "---\nname: Off\ndescription: Disabled.\n---\n", enabled: false });
    const read = skills.read("long", GROUP_SCOPE, 100);
    expect(read.truncated).toBe(true);
    expect(read.content).toEndWith(SKILL_TRUNCATION_MARKER);
    expect(() => skills.read("long", dmScope("7"))).toThrow("not enabled here");
    expect(() => skills.read("off", GROUP_SCOPE)).toThrow("not enabled here");

    // Through the executor: a normal chat member may read, the trusted scope decides.
    const { port } = makePort(repos);
    const executor = createToolExecutor(silentLog);
    executor.register(skills.tool());
    const services = makeServices(repos, port);
    skills.create({ id: "short", content: ["---", "name: Short", "description: Short one.", "scopes: chat", "---", "Do the thing."].join(String.fromCharCode(10)) });
    const run = (scopeKey: string) =>
      executor.execute({ id: "c1", name: "skill_read", argumentsJson: JSON.stringify({ id: "short" }) }, toolCtx(services, { callerId: "7", caps: ["chat"], scopeKey, chatTitle: "T" }));
    const ok = await run(GROUP_SCOPE);
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.content)).toMatchObject({ id: "short", name: "Short", truncated: false, content: expect.stringContaining("Do the thing.") });
    const denied = await run(dmScope("7"));
    expect(denied.isError).toBe(true);
  });
});
