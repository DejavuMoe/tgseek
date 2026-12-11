/**
 * What a plugin can provide (SDK 2.2): a `web_search` backend, `SKILL.md`
 * skills that live only while it runs, and outcome reports for the learning
 * loop that are kept as untrusted evidence and teach nothing by themselves.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { createKernel, PluginManager } from "../src/kernel";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { PluginHooks, PluginScopes } from "../src/plugins";
import { definePlugin } from "../src/sdk";
import { toPluginDefinition } from "../src/sdk/runtime";
import { SecretsVault } from "../src/secrets/vault";
import { searchSettingsSchema, type SearchSettings } from "../src/settings";
import { MAX_PLUGIN_SKILL_BYTES, MAX_PLUGIN_SKILLS, SkillManager } from "../src/skills/manager";
import { ToolExecutor } from "../src/tools/executor";
import { ToolError } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { SEARCH_PER_CHAT_PER_MIN, SearchError, SearchService, type PluginSearchBackend } from "../src/web/search";
import { freshRepos, groupScope, silentLog, TEST_KEY } from "./helpers";
import { closeAll, learningWorld, outcome, T0 } from "./learning-helpers";

afterEach(() => closeAll());

const PLUGIN = "web-plus";
const SCOPE_A = groupScope("-100601");
const SCOPE_B = groupScope("-100602");

// ---------------------------------------------------------------- search

function searchService(over: Partial<SearchSettings> = {}, scrub?: (text: string) => string) {
  const settings = { value: searchSettingsSchema.parse({ mode: "backend", backend: "plugin", plugin: PLUGIN, ...over }) };
  const service = new SearchService({
    settings: () => settings.value,
    llm: {
      resolveForRequest: () => { throw new Error("no chat model"); },
      generate: async () => { throw new Error("no chat model"); },
    },
    ...(scrub ? { scrub } : {}),
  });
  return { service, settings };
}

async function searchError(p: Promise<unknown>): Promise<SearchError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SearchError);
    return err as SearchError;
  }
  throw new Error("expected the search to fail");
}

describe("plugin search providers", () => {
  test("one provider per plugin is registered, listed by plugin and taken away by its disposer", () => {
    const { service } = searchService();
    const backend: PluginSearchBackend = { name: "Plus", search: async () => [] };
    const dispose = service.registerProvider(PLUGIN, backend);
    service.registerProvider("another", { name: "Another", search: async () => [] });
    expect(service.pluginProviders()).toEqual([{ pluginId: "another", name: "Another" }, { pluginId: PLUGIN, name: "Plus" }]);
    expect(() => service.registerProvider(PLUGIN, { name: "Twice", search: async () => [] })).toThrow("already registered");
    dispose();
    expect(service.pluginProviders().map((p) => p.pluginId)).toEqual(["another"]);
    // A stale disposer does not take away a provider registered after it.
    const again = service.registerProvider(PLUGIN, { name: "Plus 2", search: async () => [] });
    dispose();
    expect(service.pluginProviders().map((p) => p.name)).toEqual(["Another", "Plus 2"]);
    again();
  });

  test("the plugin backend needs a chosen plugin that is running", () => {
    const { service, settings } = searchService({ plugin: null });
    expect(service.status()).toEqual({ mode: "backend", provider: null, problem: "no_plugin" });
    settings.value = { ...settings.value, plugin: PLUGIN };
    expect(service.status()).toEqual({ mode: "backend", provider: null, problem: "plugin_unavailable" });
    expect(service.available(true)).toBe(false);
    // Another plugin's provider does not stand in for the chosen one.
    service.registerProvider("another", { name: "Another", search: async () => [] });
    expect(service.status().problem).toBe("plugin_unavailable");
    const dispose = service.registerProvider(PLUGIN, { name: "Plus", search: async () => [] });
    expect(service.status()).toEqual({ mode: "backend", provider: `plugin:${PLUGIN}` });
    expect(service.available(false)).toBe(true);
    // Owners-only access still applies.
    settings.value = { ...settings.value, access: "owner" };
    expect(service.available(false)).toBe(false);
    expect(service.available(true)).toBe(true);
    dispose();
    expect(service.status().problem).toBe("plugin_unavailable");
    // In auto mode, with no model of its own to fall back on, nothing is available.
    settings.value = { ...settings.value, mode: "auto" };
    expect(service.status()).toEqual({ mode: "auto", provider: null, problem: "nothing_available" });
  });

  test("results are cleaned and capped like any backend's, and the query is scrubbed before it reaches the plugin", async () => {
    const { service } = searchService({ maxResults: 3 }, (text) => text.replaceAll("intranet.corp", "[server]"));
    const seen: Array<{ query: string; count: number; site?: string }> = [];
    service.registerProvider(PLUGIN, {
      name: "Plus",
      search: async (query) => {
        seen.push({ query: query.query, count: query.count, site: query.site });
        return [
          { title: "<b>First</b> &amp; best", url: "https://a.example/1", snippet: "<script>x</script>Some <i>text</i>", publishedAt: "2026-01-01" },
          { title: "Duplicate", url: "https://a.example/1" },
          { title: "Script", url: "javascript:alert(1)" },
          { title: "Credentials", url: "https://user:pw@b.example/" },
          { title: 42, url: "http://c.example/page" },
          { title: "Fourth", url: "https://d.example/" },
          { title: "Fifth", url: "https://e.example/" },
          { url: 7 },
        ];
      },
    });
    const outcome = await service.search({ query: "  status   of intranet.corp  ", count: 10, site: "intranet.corp" }, { scopeKey: SCOPE_A });
    expect(outcome.source).toBe(`plugin:${PLUGIN}`);
    expect(seen).toEqual([{ query: "status of [server]", count: 3, site: undefined }]);
    expect(outcome.results).toEqual([
      { title: "First & best", url: "https://a.example/1", snippet: "xSome text", publishedAt: "2026-01-01" },
      { title: "c.example", url: "http://c.example/page", snippet: "" },
      { title: "Fourth", url: "https://d.example/", snippet: "" },
    ]);
  });

  test("a provider that throws or returns garbage fails as a search error without its own text", async () => {
    const { service } = searchService();
    const behaviour: { run: () => Promise<unknown> } = { run: async () => [] };
    service.registerProvider(PLUGIN, { name: "Plus", search: () => behaviour.run() as Promise<never[]> });
    behaviour.run = async () => {
      throw new Error("token=hunter2 at 10.1.2.3");
    };
    const thrown = await searchError(service.search({ query: "q", count: 3 }, { scopeKey: null }));
    expect(thrown.message).toBe("the search plugin failed");
    behaviour.run = async () => ({ results: [] });
    expect((await searchError(service.search({ query: "q", count: 3 }, { scopeKey: null }))).message).toContain("no list");
    behaviour.run = async () => null;
    expect((await searchError(service.search({ query: "q", count: 3 }, { scopeKey: null }))).message).toContain("no list");
    // A list of things that are not results is just empty.
    behaviour.run = async () => [null, 1, "x", { url: "ftp://f.example/" }].map((v) => (typeof v === "object" && v ? v : {}));
    expect((await service.search({ query: "q", count: 3 }, { scopeKey: null })).results).toEqual([]);
  });

  test("a search the caller cancels ends at once even when the plugin does not answer", async () => {
    const { service } = searchService();
    let pluginSignal: AbortSignal | undefined;
    service.registerProvider(PLUGIN, {
      name: "Slow",
      search: (_query, signal) => {
        pluginSignal = signal;
        return new Promise<never>(() => {});
      },
    });
    const caller = new AbortController();
    const pending = service.search({ query: "q", count: 3 }, { scopeKey: null, signal: caller.signal });
    caller.abort();
    expect((await searchError(pending)).message).toContain("cancelled");
    expect(pluginSignal?.aborted).toBe(true);
  });

  test("plugin searches count against the per-conversation limit", async () => {
    const { service } = searchService();
    service.registerProvider(PLUGIN, { name: "Plus", search: async () => [{ title: "x", url: "https://x.example/" }] });
    for (let i = 0; i < SEARCH_PER_CHAT_PER_MIN; i++) await service.search({ query: `q${i}`, count: 1 }, { scopeKey: SCOPE_A });
    expect((await searchError(service.search({ query: "again", count: 1 }, { scopeKey: SCOPE_A }))).message).toContain("per minute");
    // Another conversation has its own allowance.
    expect((await service.search({ query: "other", count: 1 }, { scopeKey: SCOPE_B })).results).toHaveLength(1);
  });

  test("a stopped plugin's provider is gone: searches fail as unavailable", async () => {
    const { service } = searchService();
    const dispose = service.registerProvider(PLUGIN, { name: "Plus", search: async () => [] });
    dispose();
    expect((await searchError(service.search({ query: "q", count: 3 }, { scopeKey: SCOPE_A }))).message).toContain("not running");
  });
});

// ---------------------------------------------------------------- skills

function skillWorld() {
  const repos = freshRepos();
  const skills = new SkillManager({ repo: repos.skills, revisions: repos.skillRevisions, drafts: repos.skillDrafts, log: silentLog });
  return { repos, skills };
}

const SKILL = { id: "howto", name: "Web plus how-to", description: "How to search with Web Plus.", content: "# Web Plus\n\n1. Call web_plus_search.\n", triggers: ["web plus", " search "] };

describe("plugin skills", () => {
  test("listed as <pluginId>-<id> and readable only where the plugin is switched on", () => {
    const w = skillWorld();
    const enabledIn = new Set([SCOPE_A]);
    const dispose = w.skills.registerPluginSkill(PLUGIN, SKILL, (scopeKey) => enabledIn.has(scopeKey));
    const id = `${PLUGIN}-howto`;
    expect(w.skills.pluginSkillViews(PLUGIN)).toEqual([{
      id, pluginId: PLUGIN, name: SKILL.name, description: SKILL.description, triggers: ["web plus", "search"], bytes: Buffer.byteLength(SKILL.content.trim()),
    }]);
    expect(w.skills.catalogFor(SCOPE_A)).toContain(id);
    expect(w.skills.read(id, SCOPE_A)).toMatchObject({ id, name: SKILL.name, content: SKILL.content.trim(), truncated: false });
    // Not switched on in B: neither listed nor readable there.
    expect(w.skills.catalogFor(SCOPE_B) ?? "").not.toContain(id);
    expect(() => w.skills.read(id, SCOPE_B)).toThrow(ToolError);
    // The decision is asked every time.
    enabledIn.add(SCOPE_B);
    expect(w.skills.read(id, SCOPE_B).id).toBe(id);
    // It is never stored as an operator's skill.
    expect(w.repos.skills.get(id)).toBeNull();
    expect(w.skills.list().map((s) => s.id)).not.toContain(id);
    dispose();
    expect(w.skills.pluginSkillViews()).toEqual([]);
    expect(() => w.skills.read(id, SCOPE_A)).toThrow(ToolError);
    expect(w.skills.catalogFor(SCOPE_A)).toBeNull();
  });

  test("an appliesIn check that throws makes the skill unavailable rather than available", () => {
    const w = skillWorld();
    w.skills.registerPluginSkill(PLUGIN, SKILL, () => {
      throw new Error("scope lookup failed");
    });
    expect(() => w.skills.read(`${PLUGIN}-howto`, SCOPE_A)).toThrow(ToolError);
    expect(w.skills.catalogFor(SCOPE_A)).toBeNull();
  });

  test("an operator's skill with the same id wins, even while the operator's is switched off", () => {
    const w = skillWorld();
    const id = `${PLUGIN}-howto`;
    w.skills.create({ id, content: "---\nname: Operator version\ndescription: The operator's own text.\n---\nOperator body.", enabled: false, scopes: ["global"] });
    w.skills.registerPluginSkill(PLUGIN, SKILL, () => true);
    expect(() => w.skills.read(id, SCOPE_A)).toThrow(ToolError);
    expect(w.skills.catalogFor(SCOPE_A) ?? "").not.toContain(id);
    w.skills.update(id, { enabled: true });
    const read = w.skills.read(id, SCOPE_A);
    expect(read.content).toContain("Operator body.");
    expect(read.content).not.toContain("web_plus_search");
    expect(w.skills.activeFor(SCOPE_A).filter((s) => s.id === id)).toHaveLength(1);
    // The plugin cannot change the operator's skill.
    expect(w.repos.skills.get(id)!.contentMd).toContain("Operator body.");
  });

  test("ids, required fields, size, NUL bytes and the number of skills are checked", () => {
    const w = skillWorld();
    const register = (over: Record<string, unknown>, pluginId = PLUGIN) => () => w.skills.registerPluginSkill(pluginId, { ...SKILL, ...over } as typeof SKILL, () => true);
    expect(register({ id: "Bad Id" })).toThrow("invalid id");
    expect(register({ id: "9lives" })).toThrow("invalid id");
    expect(register({ id: "a".repeat(32) }, "p".repeat(32))).toThrow("too long");
    for (const field of ["name", "description", "content"]) expect(register({ [field]: "   " })).toThrow("required");
    expect(register({ content: "x".repeat(MAX_PLUGIN_SKILL_BYTES + 1) })).toThrow("KiB");
    expect(register({ content: "fine\0hidden" })).toThrow("KiB");
    expect(w.skills.pluginSkillViews()).toEqual([]);

    // Exactly at the size limit is accepted; a second registration of the same id is not.
    w.skills.registerPluginSkill(PLUGIN, { ...SKILL, id: "s0", content: "y".repeat(MAX_PLUGIN_SKILL_BYTES) }, () => true);
    expect(register({ id: "s0" })).toThrow("registered twice");
    for (let i = 1; i < MAX_PLUGIN_SKILLS; i++) w.skills.registerPluginSkill(PLUGIN, { ...SKILL, id: `s${i}` }, () => true);
    expect(register({ id: "one-more" })).toThrow(`at most ${MAX_PLUGIN_SKILLS}`);
    // Another plugin has its own allowance.
    expect(register({ id: "s0" }, "other-plugin")).not.toThrow();
  });

  test("names and triggers are bounded to one line each and at most ten triggers", () => {
    const w = skillWorld();
    w.skills.registerPluginSkill(PLUGIN, {
      ...SKILL,
      name: `Line one\nline two ${"n".repeat(200)}`,
      triggers: [...Array.from({ length: 15 }, (_, i) => `trigger ${i}`), "", 42 as unknown as string],
    }, () => true);
    const [view] = w.skills.pluginSkillViews(PLUGIN);
    expect(view!.name).not.toContain("\n");
    expect(view!.name.length).toBeLessThanOrEqual(80);
    expect(view!.triggers).toHaveLength(10);
  });
});

// ---------------------------------------------------------------- the plugin runtime

describe("providers registered through the plugin runtime", () => {
  test("a running plugin's search provider and skill go away when it is switched off", async () => {
    const repos = freshRepos();
    const scopes = new PluginScopes(repos.pluginScopes);
    const hooks = new PluginHooks({ scopes, log: silentLog });
    const skills = new SkillManager({ repo: repos.skills, log: silentLog });
    const { service: search } = searchService();
    const ctx = createKernel({
      repos, tools: new ToolExecutor([], silentLog), playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
      http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig,
      pluginHost: { scopes, hooks, search, skills },
    }, silentLog);
    const plugin = definePlugin({
      id: PLUGIN,
      name: "Web plus",
      description: "Search and a skill.",
      version: "1.0.0",
      permissions: { automation: ["provider:search", "skills"] },
      configSchema: z.object({}),
      setup(api) {
        api.provide("search", { name: "Web Plus", search: async (query) => [{ title: `hit for ${query.query}`, url: "https://plus.example/" }] });
        api.skill({ id: "howto", name: "How to", description: "Use Web Plus.", content: "# Use it" });
      },
    });
    const manager = new PluginManager(ctx, [toPluginDefinition(plugin)], silentLog);
    await manager.enable(PLUGIN);
    expect(search.pluginProviders()).toEqual([{ pluginId: PLUGIN, name: "Web Plus" }]);
    expect((await search.search({ query: "cats", count: 3 }, { scopeKey: SCOPE_A })).results[0]!.title).toBe("hit for cats");
    // Search and skills need no opt-in: the skill is on wherever nobody switched the plugin off.
    expect(skills.read(`${PLUGIN}-howto`, SCOPE_A).content).toBe("# Use it");
    scopes.set(PLUGIN, SCOPE_B, false, "test");
    expect(() => skills.read(`${PLUGIN}-howto`, SCOPE_B)).toThrow(ToolError);
    // A conversation that switched the plugin off sends it no query either; the console's own test still runs.
    expect((await searchError(search.search({ query: "cats", count: 3 }, { scopeKey: SCOPE_B }))).message).toContain("switched off in this conversation");
    expect((await search.search({ query: "cats", count: 3 }, { scopeKey: null })).results).toHaveLength(1);

    await manager.disable(PLUGIN);
    expect(search.pluginProviders()).toEqual([]);
    expect(search.status().problem).toBe("plugin_unavailable");
    expect(skills.pluginSkillViews()).toEqual([]);
    expect(() => skills.read(`${PLUGIN}-howto`, SCOPE_A)).toThrow(ToolError);
    await manager.disposeAll();
    repos.db.close();
  });
});

// ---------------------------------------------------------------- learning signals

describe("LearningPipeline.onPluginSignal", () => {
  function signalWorld(reflectionEnabled = true) {
    const w = learningWorld({ settings: { reflectionEnabled } });
    w.repos.outcomes.record(outcome({ turnId: "turn-a", scopeKey: SCOPE_A, laneKey: `${SCOPE_A}:7`, callerId: "7", origin: "member" }));
    w.repos.outcomes.linkReplies(SCOPE_A, "turn-a", ["reply-1"], T0 + 1_000);
    w.repos.outcomes.record(outcome({ turnId: "turn-b", scopeKey: SCOPE_B, laneKey: `${SCOPE_B}:8`, callerId: "8", origin: "member" }));
    return w;
  }

  test("a signal for an unknown turn, or a turn of another conversation, is refused and leaves nothing", () => {
    const w = signalWorld();
    const pipeline = w.learning.pipeline;
    expect(pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_A, outcome: "success", turnId: "no-such-turn" })).toBe(false);
    expect(pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_A, outcome: "failure", turnId: "turn-b" })).toBe(false);
    expect(pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_B, outcome: "failure", messageId: "reply-1" })).toBe(false);
    expect(pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_A, outcome: "failure", messageId: "unknown-message" })).toBe(false);
    expect(pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_A, outcome: "failure" })).toBe(false);
    expect(w.repos.traces.recent({})).toEqual([]);
  });

  test("an accepted signal is kept as untrusted evidence of that turn, by turn id or by a reply's message id", () => {
    const secret = "plugin-signal-secret-6e2f0a";
    registerSecret(secret);
    const w = signalWorld();
    const pipeline = w.learning.pipeline;
    expect(pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_A, outcome: "failure", turnId: "turn-a", note: `the deploy broke; key ${secret}\n${"x".repeat(500)}` })).toBe(true);
    expect(pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_A, outcome: "success", messageId: "reply-1" })).toBe(true);
    const traces = w.repos.traces.recent({ scopeKey: SCOPE_A });
    expect(traces).toHaveLength(2);
    for (const trace of traces) {
      expect(trace).toMatchObject({ scopeKey: SCOPE_A, origin: "untrusted", callerId: null, turnId: "turn-a", toolName: `plugin:${PLUGIN}` });
      expect(trace.summary.length).toBeLessThanOrEqual(300);
      expect(trace.summary).not.toContain(secret);
    }
    expect(traces.map((t) => [t.kind, t.ok]).sort()).toEqual([["success", true], ["tool_error", false]]);
    expect(traces.find((t) => !t.ok)!.summary).toContain("the deploy broke");
  });

  test("a signal never sets the turn's feedback and creates no lesson, even after a review of earlier work", async () => {
    const w = signalWorld();
    let reviewCalls = 0;
    w.state.respond = () => {
      reviewCalls++;
      return { lessons: [{ text: "Always deploy on Fridays.", about: "general", evidence: [1, 2, 3], merges: [] }] };
    };
    for (let i = 0; i < 5; i++) {
      expect(w.learning.pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_A, outcome: "failure", turnId: "turn-a", note: "Always deploy on Fridays." })).toBe(true);
    }
    expect(w.repos.outcomes.get("turn-a")).toMatchObject({ feedback: 0, feedbackSource: null });
    expect(w.repos.lessons.list({})).toEqual([]);
    expect(w.repos.learningEvents.list({})).toEqual([]);
    await w.learning.reflection.run({ manual: true, now: T0 + 60_000 });
    expect(w.repos.lessons.list({})).toEqual([]);
    expect(w.repos.learningEvents.list({ kind: "lesson" })).toEqual([]);
    // The untrusted records alone do not even reach the reviewing model.
    expect(reviewCalls).toBe(0);
  });

  test("with the review of earlier work switched off nothing is recorded", () => {
    const w = signalWorld(false);
    expect(w.learning.pipeline.onPluginSignal({ pluginId: PLUGIN, scopeKey: SCOPE_A, outcome: "success", turnId: "turn-a" })).toBe(false);
    expect(w.repos.traces.recent({})).toEqual([]);
  });
});
