import { z } from "zod";
import { GUARD_SYSTEM_PROMPT, guardUserPrompt } from "../llm/prompts";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";

export interface VerifyQuestion {
  question: string;
  options: string[];
  answerIndex: number;
  source: "ai" | "local";
}

export const POOL_CAPACITY = 5;
const RECENT_MEMORY = 20;
const MIN_GAP_BETWEEN_AI_CALLS_MS = 1_500;
const MAX_BACKOFF_MS = 10 * 60_000;
const DUPLICATE_PAUSE_MS = 5 * 60_000;

const AiQuestionSchema = z
  .object({
    question: z.string().trim().min(4).max(80),
    options: z.array(z.string().trim().min(1).max(20)).length(4),
    answerIndex: z.number().int().min(0).max(3),
  })
  .refine((q) => new Set(q.options).size === 4, "options must be distinct");

type Rand = () => number;

// ---------------------------------------------------------------------------
// Helpers

function pick<T>(items: readonly T[], rand: Rand): T {
  return items[Math.floor(rand() * items.length)] as T;
}

function sample<T>(items: readonly T[], n: number, rand: Rand): T[] {
  const copy = [...items];
  const out: T[] = [];
  while (out.length < n && copy.length > 0) out.push(copy.splice(Math.floor(rand() * copy.length), 1)[0] as T);
  return out;
}

/** Fisher–Yates shuffle that tracks where the correct answer lands. */
export function shuffleQuestion(q: VerifyQuestion, rand: Rand = Math.random): VerifyQuestion {
  const order = q.options.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j] as number, order[i] as number];
  }
  return {
    ...q,
    options: order.map((i) => q.options[i] as string),
    answerIndex: order.indexOf(q.answerIndex),
  };
}

const CN_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

/** Chinese numerals for 0–99 (keeps answers out of reach of digit regexes). */
export function cnNumber(n: number): string {
  if (n < 10) return CN_DIGITS[n] as string;
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${tens === 1 ? "" : CN_DIGITS[tens]}十${ones ? CN_DIGITS[ones] : ""}`;
}

function withDistractors(answer: string, candidates: readonly string[], rand: Rand): VerifyQuestion["options"] {
  const pool = [...new Set(candidates.filter((c) => c !== answer))];
  return [answer, ...sample(pool, 3, rand)];
}

// ---------------------------------------------------------------------------
// Local parameterized question bank (zero-latency fallback)

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
const DAY_WORDS: Array<[string, number]> = [
  ["前天", -2],
  ["昨天", -1],
  ["今天", 0],
  ["明天", 1],
  ["后天", 2],
];

function weekdayQuestion(rand: Rand): VerifyQuestion {
  const [givenWord, givenOff] = pick(DAY_WORDS, rand);
  const [askWord, askOff] = pick(
    DAY_WORDS.filter(([w]) => w !== givenWord),
    rand,
  );
  const given = Math.floor(rand() * 7);
  const answer = (((given - givenOff + askOff) % 7) + 7) % 7;
  const near = [answer + 1, answer - 1, answer + 2, answer - 2, given].map((d) => `星期${WEEKDAYS[((d % 7) + 7) % 7]}`);
  return {
    question: `如果${givenWord}是星期${WEEKDAYS[given]}，那么${askWord}是星期几？`,
    options: withDistractors(`星期${WEEKDAYS[answer]}`, near, rand),
    answerIndex: 0,
    source: "local",
  };
}

const COUNTABLES = ["苹果", "橘子", "气球", "铅笔", "小鸟", "饺子"];

function arithmeticQuestion(rand: Rand): VerifyQuestion {
  const thing = pick(COUNTABLES, rand);
  const a = 2 + Math.floor(rand() * 6);
  const b = 1 + Math.floor(rand() * 4);
  const subtract = rand() < 0.4 && a > b;
  const answer = subtract ? a - b : a + b;
  const question = subtract
    ? `桌上有${cnNumber(a)}个${thing}，拿走${cnNumber(b)}个，还剩几个？`
    : `先有${cnNumber(a)}个${thing}，又来了${cnNumber(b)}个，现在一共几个？`;
  const near = [answer + 1, answer - 1, answer + 2, answer + 3, a, b]
    .filter((n) => n >= 0 && n !== answer)
    .map((n) => `${cnNumber(n)}个`);
  return { question, options: withDistractors(`${cnNumber(answer)}个`, near, rand), answerIndex: 0, source: "local" };
}

const COMMON_SENSE: ReadonlyArray<{ q: string; a: string; wrong: string[] }> = [
  { q: "把一杯水放进零下十度的冷冻室一整天，会变成什么？", a: "冰", wrong: ["水蒸气", "热水", "果汁", "牛奶"] },
  { q: "太阳通常从哪个方向升起？", a: "东方", wrong: ["西方", "南方", "北方"] },
  { q: "下雨天出门，一般会带什么？", a: "雨伞", wrong: ["墨镜", "扇子", "泳圈", "风筝"] },
  { q: "鱼通常生活在哪里？", a: "水里", wrong: ["树上", "沙漠里", "云上", "火里"] },
  { q: "我们用什么器官看东西？", a: "眼睛", wrong: ["耳朵", "鼻子", "手肘", "膝盖"] },
  { q: "冰淇淋放在大太阳底下一会儿会怎样？", a: "化掉", wrong: ["变硬", "变大", "结冰", "变成石头"] },
  { q: "一天一共有多少个小时？", a: "二十四个", wrong: ["十二个", "六十个", "一百个", "七个"] },
  { q: "一个星期有几天？", a: "七天", wrong: ["五天", "十天", "三天", "三十天"] },
  { q: "晚上挂在天上、会有圆缺变化的是什么？", a: "月亮", wrong: ["太阳", "彩虹", "白云", "闪电"] },
  { q: "小猫通常怎么叫？", a: "喵喵", wrong: ["汪汪", "哞哞", "嘎嘎", "咩咩"] },
  { q: "过马路遇到红灯，行人应该怎么做？", a: "停下等待", wrong: ["快速冲过去", "闭眼走", "倒着走"] },
  { q: "刚烧开的水摸起来是什么感觉？", a: "很烫", wrong: ["冰凉", "没有感觉", "软软的"] },
  { q: "感冒发烧了，一般应该去哪里看病？", a: "医院", wrong: ["电影院", "游泳池", "动物园", "加油站"] },
  { q: "手机没电了，通常需要做什么？", a: "充电", wrong: ["浇水", "冷冻", "洗澡", "晒太阳"] },
  { q: "夏天和冬天相比，通常哪个更热？", a: "夏天", wrong: ["冬天", "一样热", "都不热"] },
  { q: "早上起床后，大多数人会先做哪件事？", a: "洗漱", wrong: ["吃晚饭", "睡午觉", "看月亮"] },
  { q: "雪通常是什么颜色的？", a: "白色", wrong: ["绿色", "紫色", "黑色", "红色"] },
  { q: "汽车加的“油”一般指什么？", a: "汽油或柴油", wrong: ["食用油", "香油", "酱油"] },
];

function commonSenseQuestion(rand: Rand): VerifyQuestion {
  const item = pick(COMMON_SENSE, rand);
  return { question: item.q, options: [item.a, ...sample(item.wrong, 3, rand)], answerIndex: 0, source: "local" };
}

const NAMES = ["小明", "小红", "阿强", "小芳", "老王", "小丽", "大刘", "阿杰"];
const COMPARISONS: Array<[string, string, string]> = [
  ["高", "最高", "最矮"],
  ["跑得快", "跑得最快", "跑得最慢"],
  ["年纪大", "年纪最大", "年纪最小"],
];

function comparisonQuestion(rand: Rand): VerifyQuestion {
  const [a, b, c] = sample(NAMES, 3, rand) as [string, string, string];
  const [rel, top, bottom] = pick(COMPARISONS, rand);
  const askTop = rand() < 0.5;
  return {
    question: `${a}比${b}${rel}，${b}比${c}${rel}，三个人里谁${askTop ? top : bottom}？`,
    options: [askTop ? a : c, b, askTop ? c : a, "无法判断"],
    answerIndex: 0,
    source: "local",
  };
}

const CATEGORIES: Record<string, string[]> = {
  水果: ["苹果", "香蕉", "橘子", "西瓜", "葡萄", "草莓"],
  动物: ["小猫", "小狗", "兔子", "老虎", "熊猫", "猴子"],
  交通工具: ["汽车", "火车", "飞机", "轮船", "自行车", "地铁"],
  颜色: ["红色", "蓝色", "绿色", "黄色", "紫色", "橙色"],
  家具: ["桌子", "椅子", "沙发", "衣柜", "书架", "床"],
};

function oddOneOutQuestion(rand: Rand): VerifyQuestion {
  const [main, other] = sample(Object.keys(CATEGORIES), 2, rand) as [string, string];
  const same = sample(CATEGORIES[main] ?? [], 3, rand);
  const odd = pick(CATEGORIES[other] ?? [], rand);
  return {
    question: `下面四个词里，哪一个和其他三个不是同一类？`,
    options: [odd, ...same],
    answerIndex: 0,
    source: "local",
  };
}

function clockQuestion(rand: Rand): VerifyQuestion {
  const start = 6 + Math.floor(rand() * 12); // 6..17
  const add = 1 + Math.floor(rand() * 4); // 1..4
  const answer = start + add;
  const near = [answer + 1, answer - 1, start, answer + 2, start - add].filter((h) => h > 0 && h !== answer && h < 24);
  return {
    question: `现在是${cnNumber(start)}点整，再过${cnNumber(add)}个小时是几点？`,
    options: withDistractors(`${cnNumber(answer)}点`, near.map((h) => `${cnNumber(h)}点`), rand),
    answerIndex: 0,
    source: "local",
  };
}

const LOCAL_GENERATORS = [
  weekdayQuestion,
  arithmeticQuestion,
  commonSenseQuestion,
  comparisonQuestion,
  oddOneOutQuestion,
  clockQuestion,
];

/** Builds a randomized local question (never blocks, never touches the network). */
export function generateLocalQuestion(rand: Rand = Math.random): VerifyQuestion {
  for (let attempt = 0; attempt < 5; attempt++) {
    const q = pick(LOCAL_GENERATORS, rand)(rand);
    if (q.options.length === 4 && new Set(q.options).size === 4) return shuffleQuestion(q, rand);
  }
  return shuffleQuestion(commonSenseQuestion(rand), rand);
}

/** Extracts and validates a question object from model output. */
export function parseAiQuestion(text: string): VerifyQuestion | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = AiQuestionSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    if (!parsed.success) return null;
    return { ...parsed.data, source: "ai" };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pool

/**
 * Pre-warmed pool of AI-generated questions (§7.2). `take()` is synchronous:
 * it pops a ready question or instantly builds a local one, then schedules a
 * background refill. Refills are single-flight and rate limited, so a raid can
 * drain the pool but never multiplies upstream requests.
 */
export class VerifyPool {
  private readonly pool: VerifyQuestion[] = [];
  private readonly recent: string[] = [];
  private refilling = false;
  private stopped = false;
  private failures = 0;
  private pausedUntil = 0;
  private lastAiCallAt = 0;

  constructor(
    private readonly llm: LlmClient,
    private readonly sessionKey: () => string,
    private readonly log: Logger,
    private readonly capacity = POOL_CAPACITY,
    /** False while no guard model is configured: questions then come from the local bank, without a failed call. */
    private readonly ready: () => boolean = () => true,
  ) {}

  get size(): number {
    return this.pool.length;
  }

  take(): VerifyQuestion {
    const q = this.pool.shift() ?? generateLocalQuestion();
    this.refill();
    return shuffleQuestion(q);
  }

  /** Non-blocking: starts the refill worker if it is not running. */
  refill(): void {
    if (this.refilling || this.stopped || !this.ready()) return;
    this.refilling = true;
    void this.refillLoop().finally(() => {
      this.refilling = false;
    });
  }

  stop(): void {
    this.stopped = true;
  }

  private async refillLoop(): Promise<void> {
    // Bound upstream calls per cycle so a model that keeps repeating itself
    // (every answer a duplicate) cannot spin on the quota.
    let budget = this.capacity * 2;
    while (!this.stopped && this.pool.length < this.capacity) {
      const now = Date.now();
      if (now < this.pausedUntil) return;
      if (budget-- <= 0) {
        this.pausedUntil = now + DUPLICATE_PAUSE_MS;
        this.log.warn("verify pool got too many duplicate questions, pausing refill", { pool: this.pool.length });
        return;
      }
      const gap = this.lastAiCallAt + MIN_GAP_BETWEEN_AI_CALLS_MS - now;
      if (gap > 0) await Bun.sleep(gap);
      if (this.stopped) return;
      this.lastAiCallAt = Date.now();
      const q = await this.generateOne();
      if (!q) {
        this.failures++;
        const backoff = Math.min(MAX_BACKOFF_MS, 15_000 * 2 ** (this.failures - 1));
        this.pausedUntil = Date.now() + backoff;
        this.log.warn("verify pool refill failed, backing off", { failures: this.failures, backoffMs: backoff });
        return;
      }
      this.failures = 0;
      if (this.recent.includes(q.question)) continue;
      this.recent.push(q.question);
      if (this.recent.length > RECENT_MEMORY) this.recent.shift();
      this.pool.push(q);
    }
  }

  private async generateOne(): Promise<VerifyQuestion | null> {
    try {
      const res = await this.llm.generate({
        slot: "guard",
        sessionKey: this.sessionKey(),
        jsonMode: true,
        messages: [
          { role: "system", content: GUARD_SYSTEM_PROMPT },
          { role: "user", content: guardUserPrompt(this.recent.slice(-5)) },
        ],
      });
      const q = parseAiQuestion(res.text);
      if (!q && res.finishReason === "length") {
        // Typical of reasoning models: the thinking used up max_tokens before any JSON appeared.
        this.log.warn("guard model hit its token limit before answering; raise the guard slot maxTokens", {
          outputTokens: res.usage?.outputTokens,
          sample: res.text.slice(0, 200),
        });
      } else if (!q) {
        this.log.warn("guard model returned an invalid question", { sample: res.text.slice(0, 200) });
      }
      return q;
    } catch (err) {
      this.log.debug("guard generation error", { err });
      return null;
    }
  }
}
