import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { KbCitations } from "../src/kb/citations";
import { KbImporter, KbImportError } from "../src/kb/import";
import { KbIndex } from "../src/kb/index";
import { UNTRUSTED_DATA_RULE } from "../src/llm/prompts";
import { registerSecret } from "../src/logger";
import { KB_NOTE_MAX_BYTES, KnowledgeBase } from "../src/memory/kb";
import { createToolExecutor } from "../src/tools";
import type { ToolContext, ToolServices } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { INSTANCE, OWNER_ID, dmScope, freshRepos, GROUP_SCOPE, groupScope, makePort, makeServices, OWNER_DM, silentLog, toolCtx } from "./helpers";

const GROUP_B = groupScope("-100999");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Rig {
  repos: ReturnType<typeof freshRepos>;
  kb: KnowledgeBase;
  index: KbIndex;
  services: ToolServices;
  executor: ReturnType<typeof createToolExecutor>;
  dir: string;
  /** Run a tool through the executor with the model's arguments. */
  talk: (ctx: ToolContext, name: string, args?: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>;
  json: (ctx: ToolContext, name: string, args?: Record<string, unknown>) => Promise<any>;
  fakeWeb: { fetchDocument: (url: string) => Promise<unknown> };
}

/** The production wiring of the knowledge base (src/index.ts): files, index, write hook, importer. */
function rig(opts: { withIndex?: boolean; withImport?: boolean } = {}): Rig {
  const repos = freshRepos();
  const dir = mkdtempSync(join(tmpdir(), "tgseek-kbtools-"));
  dirs.push(dir);
  const kb = new KnowledgeBase(dir);
  const index = new KbIndex({
    repos, files: kb, embedder: () => null, scrub: (text) => text, tasks: new TaskTracker(), signal: new AbortController().signal,
  });
  if (opts.withIndex !== false) {
    // Wired the way src/index.ts does it.
    kb.onChange = (scopeKey, path, content, charge) => {
      if (content === null) index.remove(scopeKey, path);
      else index.indexContent(scopeKey, path, content, charge ? { charge } : {});
    };
  }
  const fakeWeb = {
    fetchDocument: async (_url: string): Promise<unknown> => ({
      url: "https://docs.example.com/guide/refunds", contentType: "text/markdown", body: "# Refund policy\n\nRefunds are paid within fourteen days.", truncated: false,
    }),
  };
  const importer = new KbImporter({
    repos, files: kb, index,
    web: { fetchDocument: (url: string) => fakeWeb.fetchDocument(url) } as never,
    llm: { generate: async () => { throw new Error("no model"); } },
    documentSlot: () => null,
    carriesSecret: () => false,
  });
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, makePort(repos).port, {
    kb,
    ...(opts.withIndex === false ? {} : { kbIndex: index }),
    ...(opts.withImport === false ? {} : { kbImport: importer }),
  });
  const talk: Rig["talk"] = (ctx, name, args = {}) => executor.execute({ id: "call", name, argumentsJson: JSON.stringify(args) }, ctx) as never;
  const json: Rig["json"] = async (ctx, name, args) => JSON.parse((await talk(ctx, name, args)).content);
  return { repos, kb, index, services, executor, dir, talk, json, fakeWeb };
}

const member = (r: Rig, scopeKey = GROUP_SCOPE, id = "23") => toolCtx(r.services, { scopeKey, callerId: id, caps: ["chat"] });
const mod = (r: Rig, scopeKey = GROUP_SCOPE) => toolCtx(r.services, { scopeKey, callerId: "24", caps: ["chat", "mod"] });
const ownerDm = (r: Rig) => toolCtx(r.services, { scopeKey: OWNER_DM });
const ownerGroup = (r: Rig) => toolCtx(r.services, { scopeKey: GROUP_SCOPE });

describe("kb_search", () => {
  test("finds a passage of the conversation's own document and numbers passages [K1], [K2]", async () => {
    const r = rig();
    r.kb.write(GROUP_SCOPE, "faq.md", "# Zebrafish\n\nZebrafish migration protocol needs saline.");
    r.kb.write(GROUP_SCOPE, "other.md", "# Zebrafish tanks\n\nZebrafish tanks are cleaned weekly.");
    const out = await r.json(member(r), "kb_search", { query: "zebrafish" });
    expect(out.count).toBeGreaterThanOrEqual(2);
    expect(out.passages.map((p: { ref: string }) => p.ref).slice(0, 2)).toEqual(["K1", "K2"]);
    expect(out.passages.map((p: { path: string }) => p.path)).toContain("faq.md");
    expect(out.passages[0].scope).toBe("current");
    expect(out.note).toContain(UNTRUSTED_DATA_RULE);
  });

  test("registers the passages in the turn's citations", async () => {
    const r = rig();
    r.kb.write(GROUP_SCOPE, "faq.md", "# Zebrafish\n\nZebrafish migration protocol needs saline.");
    const citations = new KbCitations();
    const ctx: ToolContext = { ...member(r), turn: { citations } };
    const out = await r.json(ctx, "kb_search", { query: "zebrafish" });
    expect(citations.size).toBe(out.count);
    expect(citations.footer("see [K1]")).toContain("[K1]");
    // A second search continues the same numbering: the same passage keeps its mark.
    const again = await r.json(ctx, "kb_search", { query: "saline" });
    expect(again.passages[0].ref).toBe("K1");
    expect(citations.size).toBe(out.count);
  });

  test("a document written to disk without the hook is found (the tool syncs first)", async () => {
    const r = rig({ withIndex: true });
    r.kb.write(GROUP_SCOPE, "seed.md", "# Seed\n\nunrelated filler text");
    // Write behind the knowledge base's back: no onChange call.
    const { createHash } = await import("node:crypto");
    const namespace = join(r.dir, "memory", "scopes", createHash("sha256").update(GROUP_SCOPE).digest("hex").slice(0, 24));
    writeFileSync(join(namespace, "manual.md"), "# Manual\n\nThe quokka feeding schedule is posted daily.");
    expect(r.repos.kb.getDocument(GROUP_SCOPE, "manual.md")).toBeNull();
    const out = await r.json(member(r), "kb_search", { query: "quokka feeding" });
    expect(out.passages.map((p: { path: string }) => p.path)).toContain("manual.md");
  });

  test("works without an index by scanning files", async () => {
    const r = rig({ withIndex: false });
    r.kb.write(GROUP_SCOPE, "faq.md", "# FAQ\n\nThe okapi enclosure opens at nine.");
    const out = await r.json(member(r), "kb_search", { query: "okapi" });
    expect(out.count).toBe(1);
    expect(out.passages[0]).toMatchObject({ ref: "K1", path: "faq.md", scope: "current" });
  });

  test("reports an empty result with a hint instead of failing", async () => {
    const r = rig();
    r.kb.write(GROUP_SCOPE, "faq.md", "# FAQ\n\nsomething");
    const out = await r.json(member(r), "kb_search", { query: "xylophone" });
    expect(out.count).toBe(0);
    expect(out.hint).toContain("does not cover");
  });

  test("tool results never contain a registered secret", async () => {
    const r = rig();
    const secret = "kb-tools-secret-8f3a1c2d9e";
    r.kb.write(GROUP_SCOPE, "creds.md", `# Creds\n\nThe gateway token is ${secret} for the marmoset service.`);
    registerSecret(secret);
    for (const call of [
      () => r.talk(member(r), "kb_search", { query: "marmoset" }),
      () => r.talk(member(r), "kb_read", { path: "creds.md" }),
      () => r.talk(member(r), "kb_list"),
    ]) {
      expect((await call()).content).not.toContain(secret);
    }
  });
});

describe("privacy between conversations", () => {
  test("a member of group A never reaches group B's document, whatever the arguments say", async () => {
    const r = rig();
    r.kb.write(GROUP_B, "secret-plan.md", "# Plan\n\nThe walrus launch happens on Friday.");
    r.kb.write(GROUP_SCOPE, "mine.md", "# Mine\n\nnothing about the animal");
    const a = member(r);
    for (const extra of [{}, { scope_key: GROUP_B }, { chat_id: "-100999" }, { scopeKey: GROUP_B, scope: "current" }]) {
      expect((await r.talk(a, "kb_search", { query: "walrus", ...extra })).content).not.toContain("walrus");
      expect((await r.talk(a, "kb_list", extra)).content).not.toContain("secret-plan");
      const read = await r.talk(a, "kb_read", { path: "secret-plan.md", ...extra });
      expect(read.isError).toBe(true);
      expect(read.content).not.toContain("walrus");
    }
    // The same through group B itself works, so the document is really there.
    expect((await r.talk(member(r, GROUP_B), "kb_search", { query: "walrus" })).content).toContain("walrus");
  });

  test("an unbound global document is invisible to a group; binding its path opens it", async () => {
    const r = rig();
    r.kb.write("global", "handbook/faq.md", "# FAQ\n\nThe pangolin rule applies to everyone.");
    r.kb.write("global", "handbook/hr.md", "# HR\n\nThe pangolin salary table is private.");
    r.kb.write("global", "other/x.md", "# X\n\nThe pangolin sibling outside the binding.");
    const a = member(r);
    expect((await r.talk(a, "kb_search", { query: "pangolin" })).content).not.toContain("pangolin rule");
    expect((await r.talk(a, "kb_list")).content).not.toContain("faq.md");
    expect((await r.talk(a, "kb_list", { scope: "global" })).isError).toBe(true);
    expect((await r.talk(a, "kb_read", { scope: "global", path: "handbook/faq.md" })).isError).toBe(true);

    r.repos.kb.bind("handbook/faq.md", GROUP_SCOPE, "test");
    const listed = await r.json(a, "kb_list", { scope: "global" });
    expect(listed[0].documents.map((d: { path: string }) => d.path)).toEqual(["handbook/faq.md"]);
    const found = await r.json(a, "kb_search", { query: "pangolin" });
    expect(found.passages.map((p: { path: string }) => p.path)).toEqual(["handbook/faq.md"]);
    expect(found.passages[0].scope).toBe("global");
    expect((await r.json(a, "kb_read", { scope: "global", path: "handbook/faq.md" })).content).toContain("pangolin rule");
    // A sibling path outside the binding stays refused, and looks like a missing file.
    const refused = await r.talk(a, "kb_read", { scope: "global", path: "handbook/hr.md" });
    expect(refused.isError).toBe(true);
    const missing = await r.talk(a, "kb_read", { scope: "global", path: "handbook/none.md" });
    expect(refused.content).toBe(missing.content);
    // The group's own scope never serves a global path.
    expect((await r.talk(a, "kb_read", { scope: "current", path: "handbook/faq.md" })).isError).toBe(true);
  });

  test("a folder binding covers the documents below it and nothing else", async () => {
    const r = rig();
    r.kb.write("global", "handbook/faq.md", "# FAQ\n\nThe pangolin rule applies.");
    r.kb.write("global", "handbook/deep/hr.md", "# HR\n\nThe pangolin deep file.");
    r.kb.write("global", "handbookish.md", "# Near miss\n\nThe pangolin lookalike folder name.");
    r.repos.kb.bind("handbook/", GROUP_SCOPE, "test");
    const a = member(r);
    const found = await r.json(a, "kb_search", { query: "pangolin" });
    expect(found.passages.map((p: { path: string }) => p.path).sort()).toEqual(["handbook/deep/hr.md", "handbook/faq.md"]);
    expect((await r.talk(a, "kb_read", { scope: "global", path: "handbook/deep/hr.md" })).isError).toBe(false);
    expect((await r.talk(a, "kb_read", { scope: "global", path: "handbookish.md" })).isError).toBe(true);
  });

  test("the owner in their own direct chat reads all of global, but not in a group", async () => {
    const r = rig();
    r.kb.write("global", "private/notes.md", "# Notes\n\nThe axolotl budget is confidential.");
    const dm = ownerDm(r);
    expect((await r.json(dm, "kb_search", { query: "axolotl" })).count).toBe(1);
    expect((await r.json(dm, "kb_read", { scope: "global", path: "private/notes.md" })).content).toContain("axolotl");
    expect((await r.talk(dm, "kb_list", { scope: "global" })).content).toContain("private/notes.md");

    const group = ownerGroup(r);
    expect((await r.talk(group, "kb_search", { query: "axolotl" })).content).not.toContain("axolotl budget");
    expect((await r.talk(group, "kb_read", { scope: "global", path: "private/notes.md" })).isError).toBe(true);
    expect((await r.talk(group, "kb_list")).content).not.toContain("private/notes.md");
  });

  test("global reserved notes are not readable in a group even after other bindings", async () => {
    const r = rig();
    r.kb.write("global", "MEMORY.md", "# Memory\n\nthe ocelot password hint");
    r.repos.kb.bind("handbook/", GROUP_SCOPE, "test");
    expect((await r.talk(member(r), "kb_read", { scope: "global", path: "MEMORY.md" })).isError).toBe(true);
    expect((await r.talk(member(r), "kb_list", { scope: "global" })).content).not.toContain("MEMORY.md");
  });
});

describe("kb_read and kb_list", () => {
  test("pages a long file with offset", async () => {
    const r = rig();
    const text = "# Long\n\n" + "中文段落内容。".repeat(8_000);
    r.kb.write(GROUP_SCOPE, "long.md", text);
    const a = member(r);
    const first = await r.json(a, "kb_read", { path: "long.md" });
    expect(first.truncated).toBe(true);
    expect(first.nextOffset).toBeGreaterThan(0);
    expect(first.note).toContain(UNTRUSTED_DATA_RULE);
    let content = first.content as string;
    let next = first.nextOffset as number | undefined;
    while (next !== undefined) {
      const page = await r.json(a, "kb_read", { path: "long.md", offset: next });
      content += page.content;
      next = page.nextOffset;
    }
    expect(content).toBe(r.kb.read(GROUP_SCOPE, "long.md"));
    const past = await r.talk(a, "kb_read", { path: "long.md", offset: first.bytes });
    expect(past.isError).toBe(true);
  });

  test("kb_list pages the documents and hides reserved notes", async () => {
    const r = rig();
    for (let i = 0; i < 5; i++) r.kb.write(GROUP_SCOPE, `n${i}.md`, `# Note ${i}\n\nbody ${i}`);
    r.kb.write(GROUP_SCOPE, "MEMORY.md", "# curated");
    const a = member(r);
    const page = await r.json(a, "kb_list", { scope: "current", limit: 2, offset: 2 });
    expect(page[0].total).toBe(5);
    expect(page[0].documents).toHaveLength(2);
    const all = await r.json(a, "kb_list", { scope: "current", limit: 50 });
    expect(all[0].documents.map((d: { path: string }) => d.path)).not.toContain("MEMORY.md");
  });

  test("kb_read of the conversation's own reserved note", async () => {
    // The code has no reserved-note check on kb_read of the conversation's OWN scope (only kb_list/kb_search hide it):
    // a conversation may read its own curated note. Reading another scope's or global's note stays impossible.
    const r = rig();
    r.kb.write(GROUP_SCOPE, "MEMORY.md", "# curated\n\nown note");
    expect((await r.talk(member(r), "kb_read", { path: "MEMORY.md" })).isError).toBe(false);
    expect((await r.talk(member(r, GROUP_B), "kb_read", { path: "MEMORY.md" })).isError).toBe(true);
  });
});

describe("kb_write", () => {
  test("a plain member in a group neither sees nor can use it; a moderator and a DM owner-of-their-own-chat can", async () => {
    const r = rig();
    const plain = member(r);
    expect(r.executor.visibleNames(plain)).toContain("kb_read");
    expect(r.executor.visibleNames(plain)).not.toContain("kb_write");
    const refused = await r.talk(plain, "kb_write", { path: "a.md", content: "# a" });
    expect(refused.isError).toBe(true);
    expect(r.kb.list(GROUP_SCOPE)).toEqual([]);

    expect(r.executor.visibleNames(mod(r))).toContain("kb_write");
    expect((await r.talk(mod(r), "kb_write", { path: "a.md", content: "# a" })).isError).toBe(false);
    expect(r.kb.list(GROUP_SCOPE).map((f) => f.path)).toEqual(["a.md"]);

    const own = toolCtx(r.services, { scopeKey: dmScope("23"), callerId: "23", caps: ["chat"] });
    expect(r.executor.visibleNames(own)).toContain("kb_write");
    expect((await r.talk(own, "kb_write", { path: "mine.md", content: "# mine" })).isError).toBe(false);
    // Another person's direct chat is not theirs.
    const foreign = toolCtx(r.services, { scopeKey: dmScope("99"), callerId: "23", caps: ["chat"] });
    expect(r.executor.visibleNames(foreign)).not.toContain("kb_write");
  });

  test("global is the owner's alone", async () => {
    const r = rig();
    const args = { path: "g.md", content: "# global", scope: "global" };
    expect((await r.talk(mod(r), "kb_write", args)).isError).toBe(true);
    expect((await r.talk(member(r, dmScope("23"), "23"), "kb_write", args)).isError).toBe(true);
    expect(r.kb.list("global")).toEqual([]);
    expect((await r.talk(ownerDm(r), "kb_write", args)).isError).toBe(false);
    expect(r.kb.list("global").map((f) => f.path)).toEqual(["g.md"]);
  });

  test("a note over the size limit is refused", async () => {
    const r = rig();
    const big = "x".repeat(KB_NOTE_MAX_BYTES + 1);
    const out = await r.talk(mod(r), "kb_write", { path: "big.md", content: big });
    expect(out.isError).toBe(true);
    expect(r.kb.list(GROUP_SCOPE)).toEqual([]);
    expect((await r.talk(mod(r), "kb_write", { path: "ok.md", content: "x".repeat(KB_NOTE_MAX_BYTES) })).isError).toBe(false);
  });

  test("only the owner may write the reserved notes", async () => {
    const r = rig();
    expect((await r.talk(mod(r), "kb_write", { path: "MEMORY.md", content: "# x" })).isError).toBe(true);
    expect((await r.talk(ownerGroup(r), "kb_write", { path: "MEMORY.md", content: "# x" })).isError).toBe(false);
  });

  test("what is written is searchable at once and reports it", async () => {
    const r = rig();
    const out = await r.json(mod(r), "kb_write", { path: "tips.md", content: "# Tips\n\nFeed the capybara at dawn." });
    expect(out).toMatchObject({ ok: true, path: "tips.md", searchable: true });
    expect((await r.json(member(r), "kb_search", { query: "capybara" })).count).toBe(1);
  });

  test("a write says whose request it was, and whether it is an owner's live turn", async () => {
    const r = rig();
    const charged: Array<[string, string | undefined, boolean | undefined]> = [];
    const hook = r.kb.onChange!;
    r.kb.onChange = (scopeKey, path, content, charge) => { charged.push([path, charge?.callerKey, charge?.exempt]); hook(scopeKey, path, content, charge); };
    await r.talk(mod(r), "kb_write", { path: "tips.md", content: "# Tips\n\nFeed the capybara at dawn." });
    // The exemption is for an owner's live turn only: the same owner's scheduled or background work counts.
    await r.talk({ ...ownerGroup(r), turn: {} } as ReturnType<typeof ownerGroup>, "kb_write", { path: "owner.md", content: "# Owner\n\nOwner text." });
    await r.talk(ownerGroup(r), "kb_write", { path: "later.md", content: "# Later\n\nOwner text, not live." });
    expect(charged).toEqual([["tips.md", `${INSTANCE}:user:24`, false], ["owner.md", `${INSTANCE}:user:${OWNER_ID}`, true], ["later.md", `${INSTANCE}:user:${OWNER_ID}`, false]]);
  });

  test("model-supplied scope keys cannot redirect a write", async () => {
    const r = rig();
    await r.talk(mod(r), "kb_write", { path: "a.md", content: "# a", scope_key: GROUP_B, chat_id: "-100999" });
    expect(r.kb.list(GROUP_B)).toEqual([]);
    expect(r.kb.list(GROUP_SCOPE).map((f) => f.path)).toEqual(["a.md"]);
  });
});

describe("kb_import", () => {
  test("is visible only to managers and only when the importer exists", () => {
    const r = rig();
    expect(r.executor.visibleNames(member(r))).not.toContain("kb_import");
    expect(r.executor.visibleNames(mod(r))).toContain("kb_import");
    expect(r.executor.visibleNames(ownerDm(r))).toContain("kb_import");
    const bare = rig({ withImport: false });
    expect(bare.executor.visibleNames(mod(bare))).not.toContain("kb_import");
    expect(bare.executor.visibleNames(ownerDm(bare))).not.toContain("kb_import");
  });

  test("imports the attached file as a document", async () => {
    const r = rig();
    const bytes = new TextEncoder().encode("# Pricing\n\nThe pelican plan costs five coins.");
    const ctx: ToolContext = {
      ...mod(r),
      turn: { documents: [{ mime: "text/markdown", filename: "pricing.md", size: bytes.length, load: async () => bytes }] },
    };
    const out = await r.json(ctx, "kb_import", {});
    expect(out).toMatchObject({ ok: true, kind: "markdown" });
    expect(r.repos.kb.getDocument(GROUP_SCOPE, out.path)?.sourceKind).toBe("upload");
    expect((await r.json(member(r), "kb_search", { query: "pelican" })).count).toBe(1);
  });

  test("tells the model when no file (or no such file index) is attached", async () => {
    const r = rig();
    const none = await r.talk(mod(r), "kb_import", {});
    expect(none.isError).toBe(true);
    expect(none.content).toContain("No file is attached");
    const bytes = new TextEncoder().encode("# x\n\ny");
    const ctx: ToolContext = { ...mod(r), turn: { documents: [{ filename: "a.md", size: 3, load: async () => bytes }] } };
    const wrong = await r.talk(ctx, "kb_import", { fileIndex: 3 });
    expect(wrong.isError).toBe(true);
    expect(wrong.content).toContain("fileIndex 3");
  });

  test("imports a URL through the fake web fetcher and records its source", async () => {
    const r = rig();
    const out = await r.json(mod(r), "kb_import", { url: "https://docs.example.com/guide/refunds" });
    expect(out.ok).toBe(true);
    const doc = r.repos.kb.getDocument(GROUP_SCOPE, out.path)!;
    expect(doc).toMatchObject({ sourceKind: "url", sourceRef: "https://docs.example.com/guide/refunds" });
    expect((await r.json(member(r), "kb_search", { query: "refunds fourteen" })).passages[0].link).toBe("https://docs.example.com/guide/refunds");
  });

  test("a non-https address is rejected by the schema", async () => {
    const r = rig();
    expect((await r.talk(mod(r), "kb_import", { url: "http://insecure.example.com/a" })).isError).toBe(true);
  });

  test("an importer error surfaces as a tool error with its message", async () => {
    const r = rig();
    r.fakeWeb.fetchDocument = async () => { throw new Error("connection refused"); };
    const out = await r.talk(mod(r), "kb_import", { url: "https://docs.example.com/x" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("could not be fetched");

    const bytes = new Uint8Array([1, 2, 3]);
    const ctx: ToolContext = { ...mod(r), turn: { documents: [{ filename: "blob.exe", mime: "application/x-msdownload", size: 3, load: async () => bytes }] } };
    const bad = await r.talk(ctx, "kb_import", {});
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("cannot be imported");
    expect(new KbImportError("X", "m").status).toBe(400);
  });

  test("global import is the owner's alone", async () => {
    const r = rig();
    expect((await r.talk(mod(r), "kb_import", { url: "https://docs.example.com/x", scope: "global" })).isError).toBe(true);
    const ok = await r.talk(ownerDm(r), "kb_import", { url: "https://docs.example.com/x", scope: "global" });
    expect(ok.isError).toBe(false);
    expect(r.repos.kb.listDocuments("global")).toHaveLength(1);
  });
});

describe("kb_share", () => {
  test("is invisible to and refused for non-owners, moderators included", async () => {
    const r = rig();
    r.kb.write("global", "handbook/faq.md", "# FAQ\n\nbody");
    for (const ctx of [member(r), mod(r), toolCtx(r.services, { scopeKey: GROUP_SCOPE, callerId: "25", caps: ["chat", "mod", "acl"] })]) {
      expect(r.executor.visibleNames(ctx)).not.toContain("kb_share");
      expect((await r.talk(ctx, "kb_share", { action: "share", path: "handbook/faq.md" })).isError).toBe(true);
    }
    expect(r.repos.kb.boundPaths(GROUP_SCOPE)).toEqual([]);
    expect(r.executor.visibleNames(ownerGroup(r))).toContain("kb_share");
  });

  test("share binds a file or a folder to the current conversation only; unshare removes it", async () => {
    const r = rig();
    r.kb.write("global", "handbook/faq.md", "# FAQ\n\nThe lemur rule applies.");
    r.kb.write("global", "handbook/more.md", "# More\n\nlemur extras");
    const owner = ownerGroup(r);
    const shared = await r.json(owner, "kb_share", { action: "share", path: "handbook/faq.md" });
    expect(shared).toMatchObject({ ok: true, shared: "handbook/faq.md", documents: 1, alreadyShared: false });
    expect(r.repos.kb.boundPaths(GROUP_SCOPE)).toEqual(["handbook/faq.md"]);
    expect(r.repos.kb.boundPaths(GROUP_B)).toEqual([]);
    expect((await r.json(owner, "kb_share", { action: "share", path: "handbook/faq.md" })).alreadyShared).toBe(true);

    const folder = await r.json(owner, "kb_share", { action: "share", path: "handbook/" });
    expect(folder.documents).toBe(2);
    expect((await r.json(owner, "kb_share", { action: "list" })).sharedHere.sort()).toEqual(["handbook/", "handbook/faq.md"]);
    // Share from the owner's DM is bound to the DM, not to the group.
    await r.talk(ownerDm(r), "kb_share", { action: "share", path: "handbook/more.md", scope_key: GROUP_SCOPE });
    expect(r.repos.kb.boundPaths(GROUP_SCOPE).sort()).toEqual(["handbook/", "handbook/faq.md"]);
    expect(r.repos.kb.boundPaths(OWNER_DM)).toEqual(["handbook/more.md"]);

    expect((await r.json(member(r), "kb_search", { query: "lemur" })).count).toBeGreaterThan(0);
    await r.talk(owner, "kb_share", { action: "unshare", path: "handbook/" });
    await r.talk(owner, "kb_share", { action: "unshare", path: "handbook/faq.md" });
    expect((await r.json(owner, "kb_share", { action: "list" })).sharedHere).toEqual([]);
    expect((await r.json(member(r), "kb_search", { query: "lemur" })).count).toBe(0);
    expect((await r.talk(member(r), "kb_read", { scope: "global", path: "handbook/faq.md" })).isError).toBe(true);
    // Unsharing what is not shared is an error.
    expect((await r.talk(owner, "kb_share", { action: "unshare", path: "handbook/faq.md" })).isError).toBe(true);
  });

  test("refuses a missing path, a reserved note and malformed paths", async () => {
    const r = rig();
    r.kb.write("global", "handbook/faq.md", "# FAQ\n\nbody");
    r.kb.write("global", "MEMORY.md", "# curated");
    const owner = ownerGroup(r);
    const share = (path?: string) => r.talk(owner, "kb_share", { action: "share", ...(path === undefined ? {} : { path }) });
    expect((await share("handbook/missing.md")).isError).toBe(true);
    expect((await share("nofolder/")).isError).toBe(true);
    const reserved = await share("MEMORY.md");
    expect(reserved.isError).toBe(true);
    expect(reserved.content).toContain("cannot be shared");
    for (const bad of ["../x.md", "/abs.md", "a\\b.md", "notes.txt", "handbook", "a//b.md", "a/./b.md"]) {
      const out = await share(bad);
      expect(out.isError).toBe(true);
      expect(out.content).toContain("Markdown file path");
    }
    expect((await share()).isError).toBe(true);
    expect(r.repos.kb.boundPaths(GROUP_SCOPE)).toEqual([]);
  });
});
