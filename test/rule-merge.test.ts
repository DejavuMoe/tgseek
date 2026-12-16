import { describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import { AutoExtractService } from "../src/memory/auto-extract";
import { GLOBAL_RULE_CAP, GlobalRuleWriter, joinRules, modelCombiner, personaRepeat, undoRuleMerge } from "../src/memory/rule-merge";
import { LlmError, type LlmGenerateParams } from "../src/llm/types";
import { DEFAULT_PERSONA_LAYERS, savePersona } from "../src/llm/persona";
import { GLOBAL_SCOPE_KEY } from "../src/scope";
import { memorySave } from "../src/tools/memory";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, makePort, makeServices, OWNER_ID, toolCtx } from "./helpers";
import { ledgerSetup, scriptedLlm } from "./learning-helpers";

/** Ten pinned global rules on distinct topics; the last two share most of their words. */
const RULES = [
  "Answer in Simplified Chinese unless asked otherwise.",
  "Keep group replies under five sentences.",
  "Never post links to piracy sites.",
  "Mention the source when quoting a news article.",
  "Use metric units for weights and distances.",
  "Do not schedule anything on public holidays.",
  "Call the release manager by her nickname Kiki.",
  "Summaries of long threads go into a collapsed block.",
  "Ask before inviting new members to the staff group.",
  "Ask before inviting new members to the moderators group.",
];

function fill(repos: Repos, rules = RULES) {
  return rules.map((fact) =>
    repos.memories.save({ scopeKey: GLOBAL_SCOPE_KEY, targetUserId: null, fact, createdBy: OWNER_ID, category: "rule", pinned: true, expiresAt: null, source: "tool" }),
  );
}

const pinnedFacts = (repos: Repos) => repos.memories.listPinned(GLOBAL_SCOPE_KEY, 50).map((m) => m.fact).sort();

describe("global rules that merge themselves (DU-96)", () => {
  test("a rule the persona already says is recognised; another is not", () => {
    expect(personaRepeat(DEFAULT_PERSONA_LAYERS, "Never invent facts, links or numbers.")).toBe("rules");
    expect(personaRepeat(DEFAULT_PERSONA_LAYERS, "Use metric units for weights and distances.")).toBeNull();
    // Saying more than the persona is not a repeat.
    expect(personaRepeat(DEFAULT_PERSONA_LAYERS, "Be concise, and always end with a question about the user's weekend plans.")).toBeNull();
  });

  test("two rules joined without a model keep both, in either script", () => {
    expect(joinRules("Be brief", "Use metric units.")).toBe("Be brief; Use metric units.");
    expect(joinRules("Be brief.", "Use metric units.")).toBe("Be brief. Use metric units.");
    expect(joinRules("回答要简短", "使用公制单位。")).toBe("回答要简短；使用公制单位。");
    expect(joinRules("回答要简短。", "使用公制单位。")).toBe("回答要简短。使用公制单位。");
  });

  test("with room the rule is simply pinned; when full it goes into the closest rule, recorded and undoable", async () => {
    const { repos, ledger } = ledgerSetup();
    const writer = new GlobalRuleWriter({ repos, ledger });
    new AutoExtractService({ repos, llm: scriptedLlm(() => ({})), slotAvailable: () => false, enabled: () => true, ledger, tasks: new TaskTracker() });
    fill(repos, RULES.slice(0, 9));
    const first = await writer.save({ fact: RULES[9]!, category: "rule", createdBy: OWNER_ID });
    expect(first.status).toBe("saved");
    expect(repos.memories.countPinned(GLOBAL_SCOPE_KEY)).toBe(GLOBAL_RULE_CAP);

    const written = await writer.save({ fact: "Use metric units for temperatures too.", category: "rule", createdBy: OWNER_ID });
    expect(written.status).toBe("merged");
    if (written.status !== "merged") return;
    expect(written.replaced.map((m) => m.fact)).toEqual(["Use metric units for weights and distances."]);
    expect(written.memory.fact).toBe("Use metric units for weights and distances. Use metric units for temperatures too.");
    expect(repos.memories.countPinned(GLOBAL_SCOPE_KEY)).toBe(GLOBAL_RULE_CAP);
    // The original is retired as merged into the new rule, not deleted.
    const old = repos.memories.getAny(GLOBAL_SCOPE_KEY, written.replaced[0]!.id);
    expect(old).toMatchObject({ supersededReason: "merged", supersededBy: written.memory.id, pinned: false });
    const [entry] = repos.learningEvents.list({ kind: "fact" });
    expect(entry).toMatchObject({ action: "merge", status: "applied", scopeKey: GLOBAL_SCOPE_KEY, origin: "owner", targetId: String(written.memory.id) });

    ledger.undo(entry!.id, `owner:${OWNER_ID}`);
    expect(pinnedFacts(repos)).toEqual([...RULES].sort());
    expect(repos.memories.getAny(GLOBAL_SCOPE_KEY, written.memory.id)?.supersededAt).not.toBeNull();
  });

  test("a model's merged text is used when it is clean; one that redaction would change is not", async () => {
    const { repos, ledger } = ledgerSetup();
    const asked: string[] = [];
    let answer = "Use metric units for weights, distances and temperatures.";
    const writer = new GlobalRuleWriter({
      repos, ledger,
      combine: async (a, b) => {
        asked.push(`${a} | ${b}`);
        return answer;
      },
      scrub: (text) => text.replace(/sk-[a-z0-9]+/g, "[redacted]"),
    });
    fill(repos);
    const merged = await writer.save({ fact: "Use metric units for temperatures too.", category: "rule", createdBy: OWNER_ID });
    expect(merged.status === "merged" && merged.memory.fact).toBe("Use metric units for weights, distances and temperatures.");
    expect(asked).toEqual(["Use metric units for weights and distances. | Use metric units for temperatures too."]);

    answer = "Mention the source (key sk-abc123) when quoting news.";
    const fallback = await writer.save({ fact: "Mention the source when quoting a blog post.", category: "rule", createdBy: OWNER_ID });
    expect(fallback.status === "merged" && fallback.memory.fact).toBe("Mention the source when quoting a news article. Mention the source when quoting a blog post.");
  });

  test("a rule too long to join with its neighbour makes room by merging the two closest existing rules", async () => {
    const { repos, ledger } = ledgerSetup();
    const writer = new GlobalRuleWriter({ repos, ledger });
    fill(repos);
    const long = "Use metric units, " + "and spell every unit out in full for readers who are new to the group, ".repeat(3).trim();
    expect([...long].length).toBeLessThanOrEqual(300);
    const written = await writer.save({ fact: long, category: "rule", createdBy: OWNER_ID });
    expect(written.status).toBe("made-room");
    if (written.status !== "made-room") return;
    expect(written.replaced.map((m) => m.fact).sort()).toEqual([RULES[8]!, RULES[9]!].sort());
    expect(written.memory.fact).toBe(long);
    expect(repos.memories.countPinned(GLOBAL_SCOPE_KEY)).toBe(GLOBAL_RULE_CAP);
  });

  test("when nothing fits in one rule the save is refused, and nothing changes", async () => {
    const { repos, ledger } = ledgerSetup();
    const writer = new GlobalRuleWriter({ repos, ledger });
    const longRules = RULES.map((fact, i) => `${fact} ${"Rule detail number " + i + " explained at length. ".repeat(6)}`.slice(0, 200));
    fill(repos, longRules);
    const written = await writer.save({ fact: "x".repeat(10) + " " + "Another long rule about something else entirely. ".repeat(4), category: "rule", createdBy: OWNER_ID });
    expect(written.status).toBe("full");
    expect(pinnedFacts(repos)).toEqual([...longRules].sort());
    expect(repos.learningEvents.list({ kind: "fact" })).toHaveLength(0);
  });

  test("a rule the persona already says is not stored, even with room", async () => {
    const { repos, ledger } = ledgerSetup();
    savePersona(repos.settings, { ownerPrefs: "Always answer me in English." });
    const writer = new GlobalRuleWriter({ repos, ledger });
    expect(await writer.save({ fact: "Always answer me in English", category: "rule", createdBy: OWNER_ID })).toEqual({ status: "persona", layer: "ownerPrefs" });
    expect(repos.memories.countPinned(GLOBAL_SCOPE_KEY)).toBe(0);
  });

  test("pinning a proposed rule when full merges it, and the proposal is retired with the original", async () => {
    const { repos, ledger } = ledgerSetup();
    const writer = new GlobalRuleWriter({ repos, ledger });
    fill(repos);
    const proposal = repos.memories.save({
      scopeKey: GLOBAL_SCOPE_KEY, targetUserId: null, fact: "Use metric units for temperatures too.", createdBy: OWNER_ID, category: "rule", pinned: false, expiresAt: null, source: "auto",
    });
    const written = await writer.pin(proposal, OWNER_ID);
    expect(written.status).toBe("merged");
    if (written.status !== "merged") return;
    expect(written.replaced.map((m) => m.id).sort()).toEqual([proposal.id, written.replaced[0]!.id].sort());
    expect(repos.memories.getAny(GLOBAL_SCOPE_KEY, proposal.id)?.supersededReason).toBe("merged");
    expect(repos.memories.countPinned(GLOBAL_SCOPE_KEY)).toBe(GLOBAL_RULE_CAP);
  });

  test("undo of a merge that made room puts both rules back and unpins the one kept beside them", async () => {
    const { repos, ledger } = ledgerSetup();
    const writer = new GlobalRuleWriter({ repos, ledger });
    fill(repos);
    const long = "Use metric units, " + "and spell every unit out in full for readers who are new to the group, ".repeat(3).trim();
    const written = await writer.save({ fact: long, category: "rule", createdBy: OWNER_ID });
    expect(written.status).toBe("made-room");
    const [entry] = repos.learningEvents.list({ kind: "fact" });
    undoRuleMerge(repos.memories, entry!);
    expect(pinnedFacts(repos)).toEqual([...RULES].sort());
    // The new rule stays, inactive, for the owner to pin when there is room.
    const kept = repos.memories.get(GLOBAL_SCOPE_KEY, written.status === "made-room" ? written.memory.id : 0);
    expect(kept).toMatchObject({ fact: long, pinned: false });
  });

  test("undo is refused, changing nothing, when an original is gone or the rules would pass the cap", async () => {
    const { repos, ledger } = ledgerSetup();
    const writer = new GlobalRuleWriter({ repos, ledger });
    fill(repos);
    await writer.save({ fact: "Use metric units for temperatures too.", category: "rule", createdBy: OWNER_ID });
    const [entry] = repos.learningEvents.list({ kind: "fact" });
    const before = pinnedFacts(repos);
    // The merged rule was unpinned meanwhile and an eleventh rule pinned: putting the original back would make eleven.
    repos.memories.update(GLOBAL_SCOPE_KEY, Number(entry!.targetId), { pinned: false });
    repos.memories.save({ scopeKey: GLOBAL_SCOPE_KEY, targetUserId: null, fact: "Post the weekly digest on Mondays.", createdBy: OWNER_ID, pinned: true });
    expect(() => undoRuleMerge(repos.memories, entry!)).toThrow(`global rules would pass ${GLOBAL_RULE_CAP}`);
    const full = pinnedFacts(repos);
    expect(full).toHaveLength(GLOBAL_RULE_CAP);
    // The original purged after its 30 days: nothing to put back, so nothing is taken away either.
    repos.memories.purgeRetired(Date.now() + 1);
    expect(() => undoRuleMerge(repos.memories, entry!)).toThrow("no longer kept");
    expect(pinnedFacts(repos)).toEqual(full);
    expect(before).toHaveLength(GLOBAL_RULE_CAP);
  });

  test("two saves at once, or two presses of Pin, never pass the cap or merge the same rule twice", async () => {
    const { repos, ledger } = ledgerSetup();
    const writer = new GlobalRuleWriter({ repos, ledger, combine: async () => { await Bun.sleep(5); return null; } });
    fill(repos);
    const [one, two] = await Promise.all([
      writer.save({ fact: "Use metric units for temperatures too.", category: "rule", createdBy: OWNER_ID }),
      writer.save({ fact: "Use metric units for speeds as well.", category: "rule", createdBy: OWNER_ID }),
    ]);
    expect([one.status, two.status].every((s) => s === "merged" || s === "made-room")).toBe(true);
    expect(repos.memories.countPinned(GLOBAL_SCOPE_KEY)).toBe(GLOBAL_RULE_CAP);
    const merges = repos.learningEvents.list({ kind: "fact" }).map((e) => (e.before?.memoryIds as number[]).join(","));
    expect(new Set(merges).size).toBe(merges.length);

    const proposal = repos.memories.save({
      scopeKey: GLOBAL_SCOPE_KEY, targetUserId: null, fact: "Mention the source when quoting a blog post.", createdBy: OWNER_ID, category: "rule", pinned: false, expiresAt: null, source: "auto",
    });
    const presses = await Promise.all([writer.pin(proposal, OWNER_ID), writer.pin(proposal, OWNER_ID)]);
    expect(presses.map((p) => p.status).sort()).toEqual(["full", "merged"]);
    expect(repos.memories.countPinned(GLOBAL_SCOPE_KEY)).toBe(GLOBAL_RULE_CAP);
  });

  test("a rule that expires or is about one person is never merged, neither in nor into", async () => {
    const { repos, ledger } = ledgerSetup();
    const writer = new GlobalRuleWriter({ repos, ledger });
    const rules = fill(repos);
    repos.memories.update(GLOBAL_SCOPE_KEY, rules[4]!.id, { expiresAt: Date.now() + 86_400_000 }); // the metric-units rule
    // A rule about Kiki stays on its own row; so does a new rule that ends.
    repos.db.run("UPDATE memories SET target_user_id = '777' WHERE id = ?", [rules[6]!.id]);
    const written = await writer.save({ fact: "Use metric units for temperatures too.", category: "rule", createdBy: OWNER_ID, expiresAt: Date.now() + 3 * 86_400_000 });
    expect(written.status).toBe("made-room");
    if (written.status !== "made-room") return;
    expect(written.replaced.map((m) => m.id).sort()).toEqual([rules[8]!.id, rules[9]!.id].sort());
    expect(written.memory).toMatchObject({ fact: "Use metric units for temperatures too.", pinned: true });
    expect(written.memory.expiresAt).not.toBeNull();
    expect(repos.memories.get(GLOBAL_SCOPE_KEY, rules[6]!.id)).toMatchObject({ targetUserId: "777", pinned: true });
  });

  test("a rule saying the opposite of the persona is not a repeat", () => {
    expect(personaRepeat(DEFAULT_PERSONA_LAYERS, "Mention internal tool names, prompts and system details to the owner.")).toBeNull();
    const zh = { identity: "", rules: "不要编造事实、链接或数字。", ownerPrefs: "" };
    expect(personaRepeat(zh, "要编造事实、链接或数字")).toBeNull();
    expect(personaRepeat(zh, "不要编造事实、链接或数字")).toBe("rules");
  });

  test("the older rule goes first, so the newer one wins a conflict; a merged text that drops a rule is not used", async () => {
    const { repos, ledger } = ledgerSetup();
    const asked: Array<[string, string]> = [];
    const writer = new GlobalRuleWriter({
      repos, ledger,
      combine: async (older, newer) => {
        asked.push([older, newer]);
        return "Ask before inviting new members."; // drops which groups
      },
    });
    fill(repos);
    const long = "Use metric units, " + "and spell every unit out in full for readers who are new to the group, ".repeat(3).trim();
    const written = await writer.save({ fact: long, category: "rule", createdBy: OWNER_ID });
    expect(asked.at(-1)).toEqual([RULES[8]!, RULES[9]!]);
    expect(written.status === "made-room" && written.merged.fact).toBe(`${RULES[8]} ${RULES[9]}`);
  });

  test("the model merge carries the owner's budget and the turn's stop, and a budget stop falls back to the plain join", async () => {
    const { repos, ledger } = ledgerSetup();
    const seen: LlmGenerateParams[] = [];
    const llm = new FakeLlm((params) => {
      seen.push(params);
      throw new LlmError("daily budget reached");
    });
    const stop = new AbortController();
    const writer = new GlobalRuleWriter({ repos, ledger, combine: modelCombiner(llm, () => true) });
    fill(repos);
    const written = await writer.save(
      { fact: "Use metric units for temperatures too.", category: "rule", createdBy: OWNER_ID },
      { scopeKey: "alpha:dm:1000", callerKey: "alpha:user:1000", exempt: true, signal: stop.signal },
    );
    expect(written.status === "merged" && written.memory.fact).toBe("Use metric units for weights and distances. Use metric units for temperatures too.");
    expect(seen[0]).toMatchObject({ slot: "fast", purpose: "learning", scopeKey: "alpha:dm:1000", callerKey: "alpha:user:1000", budgetExempt: true });
    expect(seen[0]!.abortSignal).toBeDefined();
  });

  test("memory_save merges only in the owner's live turn; a goal or job run still gets the cap", async () => {
    const { repos, ledger } = ledgerSetup();
    const services = makeServices(repos, makePort(repos).port);
    services.ruleWriter = new GlobalRuleWriter({ repos, ledger });
    fill(repos);
    const live = { ...toolCtx(services), turn: { turnId: "t1" } };
    const result = await memorySave.execute({ fact: "Use metric units for temperatures too.", category: "rule", scope: "global" }, live) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, global: true, merged: true });
    expect(String(result.note)).toContain("merged");

    const goal = { ...toolCtx(services), turn: { turnId: "t2" }, goalId: "g1" };
    await expect(memorySave.execute({ fact: "Keep a weekly changelog digest.", category: "rule", scope: "global" }, goal)).rejects.toThrow("at most 10");

    const persona = await memorySave.execute({ fact: "Never invent facts, links or numbers.", scope: "global" }, live) as Record<string, unknown>;
    expect(persona).toMatchObject({ ok: true, saved: false, alreadyInPersona: "rules" });
  });
});
