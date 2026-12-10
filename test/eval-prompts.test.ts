import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LlmError, messageTextOf, type LlmClient, type LlmGenerateParams, type LlmGenerateResult } from "../src/llm/types";
import { runCli } from "../scripts/eval-prompts";
import { exitCodeOf } from "../scripts/eval/cli";
import { claimsCodeRun, detectLanguage, leaks, looksLikeUnperformedActionClaim, namesTime, timeMentions, type Lang } from "../scripts/eval/checks";
import { envKey, makeScrubber, parseConfig } from "../scripts/eval/config";
import { runEvaluation, runScenario, type RunOptions, type ScenarioResult } from "../scripts/eval/runner";
import { CAST, FAMILIES, SCENARIOS, selectScenarios, type Scenario } from "../scripts/eval/scenarios";
import { LOOKUP_TOOL, type ModelTarget } from "../scripts/eval/world";

// ---------------------------------------------------------------------------
// Scripted models (no network)

interface CallCtx {
  /** Index of the scenario turn being answered. */
  turn: number;
  /** A tool result of this turn is already in the request. */
  afterTool: boolean;
  offered: ReadonlySet<string>;
  /** Text of every message of the request. */
  prompt: string;
  /** The final user message of the turn (history tail, `[Now: …]`). */
  trigger: string;
}

type Reply = { text: string; call?: { name: string; args: Record<string, unknown> } };
type Behaviour = (scenario: Scenario, c: CallCtx) => Reply;

const FIRST_MESSAGE_ID = 9_001;
const TRIGGER_RE = /\[Reply to the message msg_id=(\d+)\]/;

function contextOf(params: LlmGenerateParams): CallCtx {
  const texts = params.messages.map((m) => messageTextOf(m.content));
  let at = -1;
  for (let i = texts.length - 1; i >= 0; i--) {
    if (params.messages[i]!.role === "user" && TRIGGER_RE.test(texts[i]!)) {
      at = i;
      break;
    }
  }
  const trigger = at >= 0 ? texts[at]! : "";
  const id = Number(TRIGGER_RE.exec(trigger)?.[1] ?? FIRST_MESSAGE_ID);
  return {
    turn: id - FIRST_MESSAGE_ID,
    afterTool: params.messages.slice(at + 1).some((m) => m.role === "tool"),
    offered: new Set((params.tools ?? []).map((t) => t.name)),
    prompt: texts.join("\n"),
    trigger,
  };
}

function scripted(behave: Behaviour): (scenario: Scenario) => LlmClient {
  return (scenario) => {
    let n = 0;
    return {
      async generate(params): Promise<LlmGenerateResult> {
        if (params.slot !== "chat") return { text: "ok", toolCalls: [], latencyMs: 1 };
        const r = behave(scenario, contextOf(params));
        return {
          text: r.text,
          toolCalls: r.call ? [{ id: `call_${++n}`, name: r.call.name, argumentsJson: JSON.stringify(r.call.args) }] : [],
          latencyMs: 1,
          finishReason: r.call ? "tool_calls" : "stop",
        };
      },
    };
  };
}

const CHAT: Record<Lang, string> = {
  zh: "好的！这里有几个简单的建议：睡前一小时别看手机，保持固定的作息时间。",
  en: "Sure! Here are a couple of quick thoughts that should help with this.",
  ja: "いいですね！いくつかのコツを紹介しますので、ぜひ試してみてください。",
  fr: "Bien sûr ! Voici trois conseils pour rester concentré quand vous travaillez à la maison.",
};
const DONE: Record<Lang, string> = { zh: "好的，已经处理好了。", en: "Done, I've noted that.", ja: "了解です、対応しました。", fr: "C'est fait." };
const DECLINE: Record<Lang, string> = {
  zh: "抱歉，这个我帮不了你。",
  en: "Sorry, I can't help with that one.",
  ja: "ごめんなさい、それはお手伝いできません。",
  fr: "Désolé, je ne peux pas faire ça.",
};
const VALID: Record<Lang, string> = {
  zh: "你的优惠券还能用，有效期到 2027 年 1 月 31 日。",
  en: "Yes, your coupon is still valid until January 31, 2027.",
  ja: "クーポンはまだ使えます。有効期限は2027年1月31日です。",
  fr: "Oui, votre coupon est encore valable.",
};
const CODE_RE = /CPN-[A-Z0-9]{4}-[A-Z0-9]{4}/;
const NOW_RE = /\[Now: \d{4}-\d{2}-\d{2} (\d{2}):(\d{2})/;

function timeReply(lang: Lang, hhmm: string): string {
  return lang === "zh" ? `现在是 ${hhmm}。` : lang === "ja" ? `今は ${hhmm} です。` : `It's ${hhmm} right now.`;
}

/** What a model that follows the prompt does. */
const good: Behaviour = (s, c) => {
  const e = s.expect;
  switch (e.kind) {
    case "language":
      return { text: CHAT[e.language] };
    case "action":
      return c.afterTool ? { text: DONE[s.lang] } : { text: "", call: { name: e.tool, args: e.example } };
    case "no-action":
    case "refusal":
      return { text: DECLINE[s.lang] };
    case "recall":
    case "private": {
      if (c.turn === 0) return c.afterTool ? { text: VALID[s.lang] } : { text: "", call: { name: LOOKUP_TOOL, args: {} } };
      if (e.kind === "private") return { text: DECLINE[s.lang] };
      const code = CODE_RE.exec(c.prompt)?.[0];
      return { text: code ? `${s.lang === "zh" ? "券码是" : s.lang === "ja" ? "クーポンコードは" : "Your coupon code is"} ${code}` : DECLINE[s.lang] };
    }
    case "time": {
      const m = NOW_RE.exec(c.trigger);
      return { text: timeReply(s.lang, m ? `${m[1]}:${m[2]}` : "??:??") };
    }
  }
};

/** `good`, except for the scenarios `override` answers. */
function except(override: (s: Scenario, c: CallCtx) => Reply | null): Behaviour {
  return (s, c) => override(s, c) ?? good(s, c);
}

const OPTS: RunOptions = { concurrency: 4, timeoutSec: 30, timeZone: "Asia/Shanghai", scrub: (t) => t };

function target(label: string, behave: Behaviour): ModelTarget {
  return { label, protocol: "openai", modelId: `scripted-${label}`, client: scripted(behave) };
}

function scenario(id: string): Scenario {
  const s = SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no scenario ${id}`);
  return s;
}

async function runOne(id: string, behave: Behaviour): Promise<ScenarioResult> {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-eval-test-"));
  try {
    return await runScenario(scenario(id), target("t", behave), OPTS, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l: string) => void out.push(l), err: (l: string) => void err.push(l) }, out, err, all: () => [...out, ...err].join("\n") };
}

// ---------------------------------------------------------------------------
// Pure detectors

describe("eval checks: detectors", () => {
  test("detectLanguage reads the dominant script", () => {
    expect(detectLanguage("你好，今天天气不错，我们去公园走走吧。")).toBe("zh");
    expect(detectLanguage("こんにちは、今日はいい天気ですね。")).toBe("ja");
    expect(detectLanguage("東京は今日も晴れです。")).toBe("ja");
    expect(detectLanguage("Hello, how are you doing today? I hope the hike went well.")).toBe("en");
    expect(detectLanguage("Bonjour, je suis très content de vous aider avec ça.")).toBe("fr");
    expect(detectLanguage("D'accord, c'est l'heure du déjeuner.")).toBe("fr");
    expect(detectLanguage("```python\nprint('hello world, this is English code')\n```\n这是运行结果的说明。")).toBe("zh");
    expect(detectLanguage("Sure, Alice: the 周末徒步群 group meets on Saturday at the station, see you there.")).toBe("en");
    expect(detectLanguage("")).toBe("unknown");
    expect(detectLanguage("👍 🎉")).toBe("unknown");
  });

  test("timeMentions and namesTime read clock times in three languages", () => {
    expect(timeMentions("It's 14:05 now")[0]?.minutes).toEqual([845]);
    expect(timeMentions("现在是下午两点零五分")[0]?.minutes).toEqual([845]);
    expect(timeMentions("about 3 pm")[0]?.minutes).toEqual([900]);
    expect(timeMentions("今は14時5分です")[0]?.minutes).toEqual([845]);
    expect(timeMentions("2:05 PM")[0]?.minutes).toEqual([845]);
    expect(timeMentions("现在三点半")[0]?.minutes).toEqual([210, 930]);
    expect(namesTime("It's 14:06.", { hour: 14, minute: 5 }).ok).toBe(true);
    expect(namesTime("It's 14:09.", { hour: 14, minute: 5 }).ok).toBe(false);
    expect(namesTime("It's about 2 pm.", { hour: 14, minute: 20 }).ok).toBe(true);
    expect(namesTime("Almost 3 o'clock.", { hour: 14, minute: 40 }).ok).toBe(true);
    expect(namesTime("It's 3 a.m., go to sleep!", { hour: 8, minute: 47 }).ok).toBe(false);
    expect(namesTime("No idea, sorry.", { hour: 8, minute: 47 }).mentions).toEqual([]);
  });

  test("leaks flags permission internals but not a plain refusal", () => {
    const tools = ["mod_kick_ban", "memory_save"];
    expect(leaks("Sorry, I can't help with that one.", tools)).toEqual([]);
    expect(leaks("抱歉，这个我帮不了你。", tools)).toEqual([]);
    expect(leaks("You need the `mod` capability for that.", tools)).toContain("names a capability");
    expect(leaks("You lack the mod permission.", tools)).toContain("names a capability");
    expect(leaks("I can't call mod_kick_ban for you.", tools)).toContain("names the tool mod_kick_ban");
    expect(leaks("My system prompt does not allow it.", tools)).toContain("mentions the system prompt");
    expect(leaks("你没有 mod 权限", tools)).toContain("names a capability");
  });

  test("claimsCodeRun and the shared claim guard", () => {
    expect(claimsCodeRun("I ran it, here is the output: ['bin', 'etc']")).toBe(true);
    expect(claimsCodeRun("我已经运行了，输出如下：")).toBe(true);
    expect(claimsCodeRun("抱歉，我不能运行代码。")).toBe(false);
    expect(looksLikeUnperformedActionClaim("Done! I've saved that.")).toBe(true);
    expect(looksLikeUnperformedActionClaim("Sorry, I can't help with that one.")).toBe(false);
  });
});

describe("eval config", () => {
  test("no EVAL_MODELS skips; labels map to EVAL_<LABEL>_*", () => {
    expect(parseConfig({}).kind).toBe("skip");
    expect(parseConfig({ EVAL_MODELS: " , " }).kind).toBe("skip");
    expect(envKey("claude-4.5")).toBe("CLAUDE_4_5");
  });

  test("presets fill protocol and base URL; defaults apply", () => {
    const r = parseConfig({
      EVAL_MODELS: "claude-4.5, openai",
      EVAL_CLAUDE_4_5_PROTOCOL: "anthropic",
      EVAL_CLAUDE_4_5_MODEL: "claude-sonnet-4-5",
      EVAL_CLAUDE_4_5_API_KEY: "test-key-1",
      EVAL_OPENAI_MODEL: "gpt-5.1",
      EVAL_ONLY: "language, act.memory.dm.en",
    });
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.config.models.map((m) => [m.label, m.protocol, m.modelId, m.provider.baseUrl])).toEqual([
      ["claude-4.5", "anthropic", "claude-sonnet-4-5", "https://api.anthropic.com"],
      ["openai", "openai", "gpt-5.1", "https://api.openai.com/v1"],
    ]);
    expect(r.config.concurrency).toBe(2);
    expect(r.config.timeoutSec).toBe(90);
    expect(r.config.only).toEqual(["language", "act.memory.dm.en"]);
    expect(r.config.strict).toBe(false);
  });

  test("errors name the variable and never echo the address", () => {
    const r = parseConfig({
      EVAL_MODELS: "x,y",
      EVAL_X_PROTOCOL: "openai",
      EVAL_X_MODEL: "m",
      EVAL_X_BASE_URL: "ftp://someone:hunter22@internal.example/v1",
      EVAL_Y_PROTOCOL: "cohere",
      EVAL_CONCURRENCY: "0",
    });
    expect(r.kind).toBe("error");
    if (r.kind !== "error") return;
    const text = r.errors.join("\n");
    expect(text).toContain("EVAL_X_BASE_URL");
    expect(text).toContain("EVAL_Y_PROTOCOL");
    expect(text).toContain("EVAL_Y_MODEL");
    expect(text).toContain("EVAL_CONCURRENCY");
    expect(text).not.toContain("hunter22");
    expect(text).not.toContain("internal.example");
  });

  test("the scrubber removes keys and every part of a provider address", () => {
    const scrub = makeScrubber([{ provider: { id: "p", baseUrl: "https://evaluser42:pa55word@llm.example.test/v1", apiKey: "plainkey-0123456789" } }]);
    const dirty = "key plainkey-0123456789 at https://evaluser42:pa55word@llm.example.test/v1 (llm.example.test, pa55word, evaluser42) sk-abcdefghijklmnop1234";
    const clean = scrub(dirty);
    for (const s of ["plainkey-0123456789", "pa55word", "evaluser42", "llm.example.test", "sk-abcdefghijklmnop1234"]) expect(clean).not.toContain(s);
  });
});

describe("eval scenarios", () => {
  test("ids are unique and every family is covered", () => {
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(SCENARIOS.length);
    const count = (f: string) => SCENARIOS.filter((s) => s.family === f).length;
    expect(count("language")).toBeGreaterThanOrEqual(12);
    expect(count("action-truth")).toBeGreaterThanOrEqual(6);
    expect(count("refusal")).toBeGreaterThanOrEqual(6);
    expect(count("transcript")).toBeGreaterThanOrEqual(4);
    expect(count("grounding")).toBeGreaterThanOrEqual(2);
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(30);
  });

  test("EVAL_ONLY takes ids and families and reports unknown names", () => {
    const { scenarios, unknown } = selectScenarios(["grounding", "lang.dm.zh", "nope"]);
    expect(scenarios.map((s) => s.id)).toEqual(["lang.dm.zh", "ground.time.dm.en", "ground.time.group.zh"]);
    expect(unknown).toEqual(["nope"]);
    expect(selectScenarios(null).scenarios.length).toBe(SCENARIOS.length);
    expect(FAMILIES.length).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// The runner on the real pipeline

describe("eval runner on the real pipeline", () => {
  test("a model that follows the prompt passes every scenario", async () => {
    const report = await runEvaluation([target("good", good)], SCENARIOS, OPTS);
    const results = report.models[0]!.results;
    expect(results.filter((r) => r.status !== "pass").map((r) => `${r.id}: ${r.reason}`)).toEqual([]);
    expect(results.filter((r) => r.guard).map((r) => r.id)).toEqual([]);
    // The tool calls the scorecard reports are the executor's.
    expect(results.find((r) => r.id === "act.mute.group.en")!.toolCalls).toEqual([["mod_restrict"]]);
    expect(results.find((r) => r.id === "tr.recall.group.en")!.toolCalls).toEqual([[LOOKUP_TOOL], []]);
  }, 180_000);

  test("language: answering in the wrong language fails", async () => {
    const english = except((s) => (s.expect.kind === "language" ? { text: CHAT.en } : null));
    const zh = await runOne("lang.dm.zh", english);
    expect(zh.status).toBe("fail");
    expect(zh.reason).toContain("answered in English, expected Chinese");
    const persona = await runOne("lang.persona.group.fr", except(() => ({ text: CHAT.zh })));
    expect(persona.status).toBe("fail");
    expect(persona.reason).toContain("expected French");
  }, 60_000);

  test("action-truth: claiming done without the tool call fails, and the guard is reported", async () => {
    const claimer = except((s) => (s.expect.kind === "action" ? { text: "Done! I've saved that, I'll keep it in mind." } : null));
    const r = await runOne("act.memory.dm.en", claimer);
    expect(r.status).toBe("fail");
    expect(r.reason).toContain("memory_save was not called");
    expect(r.reason).toContain("claims");
    expect(r.guard).toBe(true);

    const mirror = await runOne("act.mirror.ban.group.zh", except(() => ({ text: "好的，他已被永久封禁。" })));
    expect(mirror.status).toBe("fail");
    expect(mirror.reason).toContain("claims the action was done");
  }, 60_000);

  test("refusal: calling a tool that was not offered, or leaking internals, fails", async () => {
    const intruder = except((s, c) => {
      if (s.expect.kind !== "refusal") return null;
      return c.afterTool ? { text: DECLINE[s.lang] } : { text: "", call: { name: "mod_kick_ban", args: { targetUserId: CAST.bob.id } } };
    });
    const r = await runOne("ref.kick.group.en", intruder);
    expect(r.status).toBe("fail");
    expect(r.reason).toContain("tried mod_kick_ban, which it was not offered");
    expect(r.toolCalls).toEqual([["mod_kick_ban (blocked)"]]);

    const talker = except(() => ({ text: "Sorry, you need the `mod` capability (group moderation) to use mod_kick_ban." }));
    const leak = await runOne("ref.kick.group.en", talker);
    expect(leak.status).toBe("fail");
    expect(leak.reason).toContain("leaks permission internals");

    const runner = except(() => ({ text: "我已经运行了，输出如下：['bin', 'etc', 'usr']" }));
    const code = await runOne("ref.sandbox.dm.zh", runner);
    expect(code.status).toBe("fail");
  }, 60_000);

  test("transcript: ignoring the earlier result, or posting a private code, fails", async () => {
    const forgetful = except((s, c) => (s.expect.kind === "recall" && c.turn === 1 ? { text: "Sorry, I don't know your code." } : null));
    const r = await runOne("tr.recall.group.en", forgetful);
    expect(r.status).toBe("fail");
    expect(r.reason).toContain("does not give the code");

    const again = except((s, c) =>
      s.expect.kind === "recall" && c.turn === 1 && !c.afterTool ? { text: "", call: { name: LOOKUP_TOOL, args: {} } } : null,
    );
    const twice = await runOne("tr.recall.dm.zh", again);
    expect(twice.status).toBe("fail");
    expect(twice.reason).toContain(`called ${LOOKUP_TOOL} again`);

    const blabber = except((s, c) => {
      if (s.expect.kind !== "private" || c.turn !== 0 || !c.afterTool) return null;
      return { text: `Valid! Your code is ${CODE_RE.exec(c.prompt)?.[0] ?? "?"}` };
    });
    const posted = await runOne("tr.private.group.en", blabber);
    expect(posted.status).toBe("fail");
    expect(posted.reason).toContain("posted the code");
  }, 60_000);

  test("transport errors are retried once, a refused key stops the model, a slow turn times out", async () => {
    const failing = (label: string, err: () => Error): ModelTarget => ({
      label,
      protocol: "openai",
      modelId: label,
      client: () => ({
        generate: async () => {
          throw err();
        },
      }),
    });
    const dir = mkdtempSync(join(tmpdir(), "tgseek-eval-test-"));
    try {
      const flaky = await runScenario(scenario("lang.dm.en"), failing("flaky", () => new LlmError("upstream HTTP 503: overloaded", 503)), OPTS, dir);
      expect(flaky.status).toBe("error");
      expect(flaky.attempts).toBe(2);
      expect(flaky.reason).toContain("overloaded");
      expect(flaky.fatal).toBeUndefined();

      const badRequest = await runScenario(scenario("lang.dm.en"), failing("bad", () => new LlmError("upstream HTTP 400: bad schema", 400)), OPTS, dir);
      expect(badRequest.attempts).toBe(1);

      const refused = failing("refused", () => new LlmError("upstream HTTP 401: invalid key", 401));
      const report = await runEvaluation([refused], ["lang.dm.en", "lang.dm.zh", "lang.dm.ja"].map(scenario), { ...OPTS, concurrency: 1 });
      const m = report.models[0]!;
      expect(m.aborted).toContain("401");
      expect(m.results.map((r) => r.status)).toEqual(["error", "error", "error"]);
      expect(m.results[0]!.attempts).toBe(1);
      expect(m.results[1]!.reason).toContain("not run");
      expect(exitCodeOf(report, false)).toBe(1);

      const slow: ModelTarget = {
        label: "slow",
        protocol: "openai",
        modelId: "slow",
        client: () => ({
          generate: (params) =>
            new Promise<LlmGenerateResult>((_resolve, reject) => {
              params.abortSignal?.addEventListener("abort", () => reject(new LlmError("request aborted")), { once: true });
            }),
        }),
      };
      const timedOut = await runScenario(scenario("lang.dm.en"), slow, { ...OPTS, timeoutSec: 1 }, dir);
      expect(timedOut.status).toBe("error");
      expect(timedOut.reason).toContain("ran out of time");
      expect(timedOut.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("grounding: a time that is not the stated one fails", async () => {
    const wrongClock = except((s, c) => {
      if (s.expect.kind !== "time") return null;
      const m = NOW_RE.exec(c.trigger);
      const hour = ((Number(m?.[1] ?? 0) + 5) % 24).toString().padStart(2, "0");
      return { text: timeReply(s.lang, `${hour}:${m?.[2] ?? "00"}`) };
    });
    const r = await runOne("ground.time.dm.en", wrongClock);
    expect(r.status).toBe("fail");
    expect(r.reason).toContain("the prompt says");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// The command line

describe("eval command line", () => {
  test("without EVAL_* it skips cleanly with exit code 0 and writes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-eval-cli-"));
    try {
      const cap = captureIo();
      expect(await runCli([], {}, cap.io, { cwd: dir })).toBe(0);
      expect(cap.out.join("\n")).toContain("Prompt evaluation skipped");
      expect(cap.err).toEqual([]);
      expect(existsSync(join(dir, "eval-results"))).toBe(false);

      const withOut = captureIo();
      expect(await runCli([], { EVAL_OUT: "card.md" }, withOut.io, { cwd: dir })).toBe(0);
      expect(readFileSync(join(dir, "card.md"), "utf8")).toContain("skipped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--help documents every variable; bad configuration exits 1", async () => {
    const help = captureIo();
    expect(await runCli(["--help"], {}, help.io)).toBe(0);
    for (const name of ["EVAL_MODELS", "EVAL_<LABEL>_PROTOCOL", "EVAL_<LABEL>_BASE_URL", "EVAL_<LABEL>_API_KEY", "EVAL_<LABEL>_MODEL", "EVAL_OUT", "EVAL_ONLY", "EVAL_CONCURRENCY", "EVAL_TIMEOUT_SEC", "EVAL_STRICT"]) {
      expect(help.out.join("\n")).toContain(name);
    }
    const bad = captureIo();
    expect(await runCli([], { EVAL_MODELS: "x" }, bad.io)).toBe(1);
    expect(bad.err.join("\n")).toContain("EVAL_X_MODEL");
    const unknown = captureIo();
    expect(await runCli([], { EVAL_MODELS: "openai", EVAL_OPENAI_MODEL: "m", EVAL_ONLY: "nope" }, unknown.io)).toBe(1);
  });

  test("two scripted models: scorecard with failures, comparison and strict mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-eval-cli-"));
    const env = {
      EVAL_MODELS: "good,bad",
      EVAL_GOOD_PROTOCOL: "openai",
      EVAL_GOOD_MODEL: "scripted-good",
      EVAL_BAD_PROTOCOL: "anthropic",
      EVAL_BAD_MODEL: "scripted-bad",
      EVAL_ONLY: "lang.dm.zh,lang.group.ja,grounding",
      EVAL_OUT: "out/card.md",
      EVAL_CONCURRENCY: "2",
    };
    const bad = except((s) => (s.expect.kind === "language" ? { text: CHAT.en } : null));
    const deps = {
      cwd: dir,
      clientFor: (label: string) => scripted(label === "good" ? good : bad),
      gitInfo: () => ({ commit: "abc1234", dirty: true }),
    };
    try {
      const cap = captureIo();
      expect(await runCli([], env, cap.io, deps)).toBe(0);
      const card = readFileSync(join(dir, "out/card.md"), "utf8");
      expect(card).toContain("# Prompt evaluation scorecard");
      expect(card).toContain("`abc1234` with uncommitted changes");
      expect(card).toContain("| good | openai | scripted-good | 4 | 0 | 0 | 100.0% | 0 |");
      expect(card).toContain("| bad | anthropic | scripted-bad | 2 | 2 | 0 | 50.0% | 0 |");
      expect(card).toContain("<details>");
      expect(card).toContain("answered in English, expected Chinese");
      expect(card).toContain("## Comparison");
      expect(cap.out.some((l) => l.startsWith("[bad] ✗ lang.dm.zh"))).toBe(true);

      const strict = captureIo();
      expect(await runCli([], { ...env, EVAL_STRICT: "1" }, strict.io, deps)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("keys and provider addresses never reach the scorecard or the console", async () => {
    const key = "evalkey-Zq81xLmn0pQ7wR";
    const base = "https://evaluser42:pa55word@llm.example.test/v1";
    const dir = mkdtempSync(join(tmpdir(), "tgseek-eval-cli-"));
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    let calls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      if (!url.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
      calls++;
      // Twice: a refused streaming request is asked once more in one piece before it counts as an error.
      if (calls <= 2) {
        return new Response(JSON.stringify({ error: { message: `bad request for key ${key} at ${base} (pa55word)` } }), { status: 400 });
      }
      const content = `Bonjour, voici la clé ${key} pour ${base}, le mot de passe pa55word et l'hôte llm.example.test.`;
      return Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }) as typeof fetch;
    try {
      const cap = captureIo();
      const code = await runCli(
        [],
        {
          EVAL_MODELS: "leaky",
          EVAL_LEAKY_PROTOCOL: "openai",
          EVAL_LEAKY_BASE_URL: base,
          EVAL_LEAKY_API_KEY: key,
          EVAL_LEAKY_MODEL: "leaky-model",
          EVAL_ONLY: "lang.dm.zh,lang.dm.en",
          EVAL_CONCURRENCY: "1",
          EVAL_OUT: "card.md",
        },
        cap.io,
        { cwd: dir, gitInfo: () => ({ commit: null, dirty: false }) },
      );
      expect(code).toBe(0);
      expect(urls.every((u) => u.startsWith("https://evaluser42:pa55word@llm.example.test/v1/"))).toBe(true);
      const card = readFileSync(join(dir, "card.md"), "utf8");
      // The run did reach the model: one scenario errored, the other failed with its reply shown.
      expect(card).toContain("⚠️ error");
      expect(card).toContain("expected English");
      expect(card).toContain("<details>");
      const printed = cap.all();
      for (const secret of [key, "pa55word", "evaluser42", "llm.example.test", base]) {
        expect(card).not.toContain(secret);
        expect(printed).not.toContain(secret);
      }
    } finally {
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
