/**
 * The local question bank of join verification, one set per locale. It is
 * the zero-latency fallback when no guard model is configured or the AI pool
 * is empty: every generator builds a question whose correct answer is the
 * first option (the pool shuffles them). Numbers are written as words, which
 * keeps the answers out of reach of simple digit regexes.
 */
import type { Locale } from "./index";

export type Rand = () => number;

/** A question before shuffling: `options[0]` is the correct answer. */
export interface LocalQuestion {
  question: string;
  options: string[];
}

export type QuestionGenerator = (rand: Rand) => LocalQuestion;

export function pick<T>(items: readonly T[], rand: Rand): T {
  return items[Math.floor(rand() * items.length)] as T;
}

export function sample<T>(items: readonly T[], n: number, rand: Rand): T[] {
  const copy = [...items];
  const out: T[] = [];
  while (out.length < n && copy.length > 0) out.push(copy.splice(Math.floor(rand() * copy.length), 1)[0] as T);
  return out;
}

function withDistractors(answer: string, candidates: readonly string[], rand: Rand): string[] {
  const pool = [...new Set(candidates.filter((c) => c !== answer))];
  return [answer, ...sample(pool, 3, rand)];
}

// ---------------------------------------------------------------------------
// Simplified Chinese

const CN_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

/** Chinese numerals for 0–99. */
export function cnNumber(n: number): string {
  if (n < 10) return CN_DIGITS[n] as string;
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${tens === 1 ? "" : CN_DIGITS[tens]}十${ones ? CN_DIGITS[ones] : ""}`;
}

const ZH_WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
const ZH_DAY_WORDS: Array<[string, number]> = [
  ["前天", -2],
  ["昨天", -1],
  ["今天", 0],
  ["明天", 1],
  ["后天", 2],
];

function zhWeekday(rand: Rand): LocalQuestion {
  const [givenWord, givenOff] = pick(ZH_DAY_WORDS, rand);
  const [askWord, askOff] = pick(
    ZH_DAY_WORDS.filter(([w]) => w !== givenWord),
    rand,
  );
  const given = Math.floor(rand() * 7);
  const answer = (((given - givenOff + askOff) % 7) + 7) % 7;
  const near = [answer + 1, answer - 1, answer + 2, answer - 2, given].map((d) => `星期${ZH_WEEKDAYS[((d % 7) + 7) % 7]}`);
  return {
    question: `如果${givenWord}是星期${ZH_WEEKDAYS[given]}，那么${askWord}是星期几？`,
    options: withDistractors(`星期${ZH_WEEKDAYS[answer]}`, near, rand),
  };
}

const ZH_COUNTABLES = ["苹果", "橘子", "气球", "铅笔", "小鸟", "饺子"];

function zhArithmetic(rand: Rand): LocalQuestion {
  const thing = pick(ZH_COUNTABLES, rand);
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
  return { question, options: withDistractors(`${cnNumber(answer)}个`, near, rand) };
}

const ZH_COMMON_SENSE: ReadonlyArray<{ q: string; a: string; wrong: string[] }> = [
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

const ZH_NAMES = ["小明", "小红", "阿强", "小芳", "老王", "小丽", "大刘", "阿杰"];
const ZH_COMPARISONS: Array<[string, string, string]> = [
  ["高", "最高", "最矮"],
  ["跑得快", "跑得最快", "跑得最慢"],
  ["年纪大", "年纪最大", "年纪最小"],
];

function zhComparison(rand: Rand): LocalQuestion {
  const [a, b, c] = sample(ZH_NAMES, 3, rand) as [string, string, string];
  const [rel, top, bottom] = pick(ZH_COMPARISONS, rand);
  const askTop = rand() < 0.5;
  return {
    question: `${a}比${b}${rel}，${b}比${c}${rel}，三个人里谁${askTop ? top : bottom}？`,
    options: [askTop ? a : c, b, askTop ? c : a, "无法判断"],
  };
}

const ZH_CATEGORIES: Record<string, string[]> = {
  水果: ["苹果", "香蕉", "橘子", "西瓜", "葡萄", "草莓"],
  动物: ["小猫", "小狗", "兔子", "老虎", "熊猫", "猴子"],
  交通工具: ["汽车", "火车", "飞机", "轮船", "自行车", "地铁"],
  颜色: ["红色", "蓝色", "绿色", "黄色", "紫色", "橙色"],
  家具: ["桌子", "椅子", "沙发", "衣柜", "书架", "床"],
};

function zhClock(rand: Rand): LocalQuestion {
  const start = 6 + Math.floor(rand() * 12); // 6..17
  const add = 1 + Math.floor(rand() * 4); // 1..4
  const answer = start + add;
  const near = [answer + 1, answer - 1, start, answer + 2, start - add].filter((h) => h > 0 && h !== answer && h < 24);
  return {
    question: `现在是${cnNumber(start)}点整，再过${cnNumber(add)}个小时是几点？`,
    options: withDistractors(`${cnNumber(answer)}点`, near.map((h) => `${cnNumber(h)}点`), rand),
  };
}

// ---------------------------------------------------------------------------
// English

const EN_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** English number words for 0–99. */
export function enNumber(n: number): string {
  if (n < 20) return EN_ONES[n] as string;
  const tens = EN_TENS[Math.floor(n / 10)] as string;
  return n % 10 ? `${tens}-${EN_ONES[n % 10]}` : tens;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const EN_WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const EN_DAY_WORDS: Array<[string, number]> = [
  ["the day before yesterday", -2],
  ["yesterday", -1],
  ["today", 0],
  ["tomorrow", 1],
  ["the day after tomorrow", 2],
];

function enWeekday(rand: Rand): LocalQuestion {
  const [givenWord, givenOff] = pick(EN_DAY_WORDS, rand);
  const [askWord, askOff] = pick(
    EN_DAY_WORDS.filter(([w]) => w !== givenWord),
    rand,
  );
  const given = Math.floor(rand() * 7);
  const answer = (((given - givenOff + askOff) % 7) + 7) % 7;
  const near = [answer + 1, answer - 1, answer + 2, answer - 2, given].map((d) => EN_WEEKDAYS[((d % 7) + 7) % 7] as string);
  const was = givenOff < 0 ? "was" : "is";
  const ask = askOff < 0 ? `what day was ${askWord}` : askOff === 0 ? "what day is it today" : `what day will ${askWord} be`;
  return {
    question: `If ${givenWord} ${was} ${EN_WEEKDAYS[given]}, ${ask}?`,
    options: withDistractors(EN_WEEKDAYS[answer] as string, near, rand),
  };
}

const EN_COUNTABLES = ["apples", "oranges", "balloons", "pencils", "birds", "cookies"];

function enArithmetic(rand: Rand): LocalQuestion {
  const thing = pick(EN_COUNTABLES, rand);
  const a = 2 + Math.floor(rand() * 6);
  const b = 1 + Math.floor(rand() * 4);
  const subtract = rand() < 0.4 && a > b;
  const answer = subtract ? a - b : a + b;
  const question = subtract
    ? `There are ${enNumber(a)} ${thing} on the table. You take ${enNumber(b)} away. How many are left?`
    : `You have ${enNumber(a)} ${thing} and get ${enNumber(b)} more. How many do you have now?`;
  const near = [answer + 1, answer - 1, answer + 2, answer + 3, a, b]
    .filter((n) => n >= 0 && n !== answer)
    .map((n) => capitalize(enNumber(n)));
  return { question, options: withDistractors(capitalize(enNumber(answer)), near, rand) };
}

const EN_COMMON_SENSE: ReadonlyArray<{ q: string; a: string; wrong: string[] }> = [
  { q: "A glass of water spends a whole day in a freezer at minus ten degrees. What does it turn into?", a: "Ice", wrong: ["Steam", "Hot water", "Juice", "Milk"] },
  { q: "In which direction does the sun usually rise?", a: "East", wrong: ["West", "South", "North"] },
  { q: "What do people usually take with them when it rains?", a: "An umbrella", wrong: ["Sunglasses", "A hand fan", "A swim ring", "A kite"] },
  { q: "Where do fish usually live?", a: "In water", wrong: ["In trees", "In the desert", "On clouds", "In fire"] },
  { q: "Which part of the body do we see with?", a: "Eyes", wrong: ["Ears", "Nose", "Elbows", "Knees"] },
  { q: "What happens to ice cream left in the hot sun for a while?", a: "It melts", wrong: ["It gets harder", "It grows", "It freezes", "It turns to stone"] },
  { q: "How many hours are there in one day?", a: "Twenty-four", wrong: ["Twelve", "Sixty", "One hundred", "Seven"] },
  { q: "How many days are there in a week?", a: "Seven", wrong: ["Five", "Ten", "Three", "Thirty"] },
  { q: "What shines in the night sky and changes from full to a thin crescent?", a: "The moon", wrong: ["The sun", "A rainbow", "A cloud", "Lightning"] },
  { q: "What sound does a cat usually make?", a: "Meow", wrong: ["Woof", "Moo", "Quack", "Baa"] },
  { q: "What should a pedestrian do at a red light?", a: "Stop and wait", wrong: ["Run across", "Walk with eyes shut", "Walk backwards"] },
  { q: "How does water that has just boiled feel to the touch?", a: "Very hot", wrong: ["Ice cold", "Like nothing", "Soft"] },
  { q: "Where do you usually go when you have a fever and feel ill?", a: "To a doctor", wrong: ["To a cinema", "To a swimming pool", "To a zoo", "To a gas station"] },
  { q: "What do you usually do when your phone's battery is empty?", a: "Charge it", wrong: ["Water it", "Freeze it", "Wash it", "Put it in the sun"] },
  { q: "Which is usually hotter, summer or winter?", a: "Summer", wrong: ["Winter", "Both the same", "Neither"] },
  { q: "What do most people do first after getting up in the morning?", a: "Wash up", wrong: ["Eat dinner", "Take a nap", "Watch the moon"] },
  { q: "What color is fresh snow usually?", a: "White", wrong: ["Green", "Purple", "Black", "Red"] },
  { q: "What does a car usually fill up with at a gas station?", a: "Gasoline or diesel", wrong: ["Cooking oil", "Orange juice", "Soy sauce"] },
];

const EN_NAMES = ["Tom", "Amy", "Jack", "Lily", "Ben", "Emma", "Sam", "Mia"];
const EN_COMPARISONS: Array<[string, string, string]> = [
  ["taller than", "the tallest", "the shortest"],
  ["faster than", "the fastest", "the slowest"],
  ["older than", "the oldest", "the youngest"],
];

function enComparison(rand: Rand): LocalQuestion {
  const [a, b, c] = sample(EN_NAMES, 3, rand) as [string, string, string];
  const [rel, top, bottom] = pick(EN_COMPARISONS, rand);
  const askTop = rand() < 0.5;
  return {
    question: `${a} is ${rel} ${b}, and ${b} is ${rel} ${c}. Who is ${askTop ? top : bottom} of the three?`,
    options: [askTop ? a : c, b, askTop ? c : a, "Cannot tell"],
  };
}

const EN_CATEGORIES: Record<string, string[]> = {
  fruit: ["Apple", "Banana", "Orange", "Watermelon", "Grape", "Strawberry"],
  animals: ["Cat", "Dog", "Rabbit", "Tiger", "Panda", "Monkey"],
  vehicles: ["Car", "Train", "Plane", "Ship", "Bicycle", "Subway"],
  colors: ["Red", "Blue", "Green", "Yellow", "Purple", "Pink"],
  furniture: ["Table", "Chair", "Sofa", "Wardrobe", "Bookshelf", "Bed"],
};

/** A clock-face hour (1–12) in words: "seven o'clock". */
function enHour(h: number): string {
  return `${capitalize(enNumber(((h - 1) % 12) + 1))} o'clock`;
}

function enClock(rand: Rand): LocalQuestion {
  const start = 6 + Math.floor(rand() * 12); // 6..17
  const add = 1 + Math.floor(rand() * 4); // 1..4
  const answer = start + add;
  const near = [answer + 1, answer - 1, start, answer + 2, start - add].filter((h) => h > 0 && h !== answer && h < 24);
  const hours = add === 1 ? "one hour" : `${enNumber(add)} hours`;
  return {
    question: `It is exactly ${enHour(start).toLowerCase()} now. What time will it be in ${hours}?`,
    options: withDistractors(enHour(answer), near.map(enHour), rand),
  };
}

// ---------------------------------------------------------------------------

function commonSense(bank: ReadonlyArray<{ q: string; a: string; wrong: string[] }>): QuestionGenerator {
  return (rand) => {
    const item = pick(bank, rand);
    return { question: item.q, options: [item.a, ...sample(item.wrong, 3, rand)] };
  };
}

function oddOneOut(categories: Record<string, string[]>, question: string): QuestionGenerator {
  return (rand) => {
    const [main, other] = sample(Object.keys(categories), 2, rand) as [string, string];
    const same = sample(categories[main] ?? [], 3, rand);
    const odd = pick(categories[other] ?? [], rand);
    return { question, options: [odd, ...same] };
  };
}

/** The generators of each locale, and the one used when none of them produced four distinct options. */
export const LOCAL_QUESTION_BANKS: Record<Locale, { generators: readonly QuestionGenerator[]; fallback: QuestionGenerator }> = {
  "zh-CN": {
    generators: [zhWeekday, zhArithmetic, commonSense(ZH_COMMON_SENSE), zhComparison, oddOneOut(ZH_CATEGORIES, "下面四个词里，哪一个和其他三个不是同一类？"), zhClock],
    fallback: commonSense(ZH_COMMON_SENSE),
  },
  en: {
    generators: [enWeekday, enArithmetic, commonSense(EN_COMMON_SENSE), enComparison, oddOneOut(EN_CATEGORIES, "Which of these four words does not belong with the other three?"), enClock],
    fallback: commonSense(EN_COMMON_SENSE),
  },
};
