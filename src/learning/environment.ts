/**
 * What the service can do right now, as far as a lesson may depend on it (W2-3).
 *
 * A lesson sometimes states that a capability is missing ("web search is not available", "the sandbox is off",
 * "`kb_import` is not available"). That is true when it is learned and wrong after the operator switches the capability
 * on. Nightly care (`LessonStore.care`) compares such a claim with the capabilities the service reports now and retires
 * the lesson as `env-changed` when every capability it names is there.
 *
 * Everything here is lexical and deterministic: no model, no storage. Only a whole clause whose main assertion is that
 * the capability is missing in this environment is a claim ("Web search is not available here"). Advice about using
 * something ("do not use web_search for weather"), a conditional ("if web search is not available, say so"), a statement
 * that something is not needed, and a limit on where or for what it is missing ("the sandbox is off in group chats",
 * "kb_import is not available for files over 10 MB") are not claims: such a rule stays true after the switch is on.
 */
import { createHash } from "node:crypto";

/** The capabilities a lesson's claim is checked against. */
export interface EnvironmentCapabilities {
  /** The assistant sandbox is switched on (any `sandboxMode` but `off`). */
  sandboxEnabled: boolean;
  /** The sandbox preset. A claim about group or direct chats is judged only against `owner_anywhere`. */
  sandboxMode?: "off" | "owner_dm" | "owner_anywhere";
  /** A web search could run right now (a backend that can answer, or the provider's own search). */
  searchAvailable: boolean;
  /** Names of the tools registered in the service now. */
  activeTools: ReadonlySet<string>;
}

/**
 * A short, order-independent fingerprint of the capabilities, so two nightly passes can tell that the environment
 * changed between them without keeping the whole set.
 */
export function environmentFingerprint(caps: EnvironmentCapabilities): string {
  const tools = [...caps.activeTools].sort();
  return createHash("sha256")
    .update(JSON.stringify({ sandbox: caps.sandboxEnabled, mode: caps.sandboxMode ?? null, search: caps.searchAvailable, tools }))
    .digest("hex")
    .slice(0, 16);
}

/** What a lesson says is not there. */
export type CapabilityClaim =
  | { capability: "search" }
  | { capability: "sandbox" }
  | { capability: "tool"; tool: string };

const SEARCH_TOOL = "web_search";
const SANDBOX_TOOL_PREFIX = "sandbox_";
const MAX_CLAIMS = 4;

const TOOL_TOKEN = String.raw`[a-z][a-z0-9]*(?:_[a-z0-9]+)+`;
const BE = String.raw`(?:is|are|was|were)`;
/** What a clause says about a capability when it says it is not there. "not found" is no claim: it names a lookup that failed. */
const STATE_EN = String.raw`(?:(?:${BE}\s+)?(?:unavailable|missing|disabled|off|turned\s+off|switched\s+off|not\s+(?:available|enabled|configured|offered|installed|turned\s+on|switched\s+on|set\s+up|there))|(?:isn'?t|aren'?t)\s+(?:available|enabled|configured|installed|there)|(?:does\s+not|doesn'?t)\s+exist)`;
/** What may follow the claim and still leave it the clause's whole assertion. */
const FILLER_EN = String.raw`(?:\s+(?:here|anymore|either|now|currently|yet|at\s+all|right\s+now|at\s+the\s+moment|for\s+now|in\s+this\s+(?:environment|deployment|setup|bot|instance)|(?:to|for)\s+(?:this\s+bot|the\s+bot|me|you)))*\s*$`;
const THERE_EN = String.raw`(?:there\s+is\s+|there'?s\s+|we\s+have\s+|i\s+have\s+|you\s+have\s+)?`;
const SEARCH_NOUN = String.raw`(?:web|internet|online)\s+(?:search(?:ing)?|access|browsing)`;
const THE = String.raw`(?:(?:the|our|this|your)\s+)?`;

/**
 * A sentence that limits or conditions what it says is not a claim, wherever the claim-like words stand in it: a
 * condition, "not needed", "only", "for <something>", a kind of chat, a kind of member, an internal address.
 */
const GUARD_EN = new RegExp(
  String.raw`\b(?:if|when|whenever|unless|until|once|while|whether|only|except|instead|but|than|needs?|needed|needn'?t|required?|requires?|requirement|necessary|unnecessary|over|under|above|below|larger|bigger|smaller|beyond|inside|within|outside|during|after|before|with|internal|intranet|localhost|` +
  String.raw`for\s+(?!(?:this\s+(?:bot|deployment|environment|setup|instance)|the\s+(?:bot|moment)|now|me|you)\b)\S+|` +
  String.raw`in\s+(?:a\s+|the\s+|any\s+|all\s+|every\s+|this\s+)?(?:groups?|private|direct|dms?|public|channels?|topics?|threads?|chats?|conversations?)|` +
  String.raw`(?:to|from|by)\s+(?:members?|non-?owners?|users?|guests?|everyone|others|regular|normal)|private\s+network)\b`,
  "i",
);
// i18n-exempt-begin: Chinese claims that a capability is missing, matched against stored lesson text
const GUARD_ZH = /如果|假如|倘若|若|当(?!前|下)|一旦|只有|仅|只在|只能|除非|无需|不需要|不必|不用|需要|需|用于|对于|针对|内网|内部|私有|群聊|群组|群里|群内|私聊|私人|私密|超过|大于|小于|以上|以下|但是|但|不过|除了|时候|(?<![暂同此临准按及])时(?=[，,、；。\s]|$)|对(?:成员|用户|非)|的情况|情况下/u;
const LEAD_ZH = String.raw`^(?:当前|目前|现在)?(?:环境|部署|实例|系统|这里|此处)?(?:中|里|下|内)?(?:目前|现在|当前)?`;
const SEARCH_ZH_NOUN = String.raw`(?:联网搜索|联网|上网|网络搜索|网页搜索|网络访问|搜索工具|搜索功能)`;
const SANDBOX_ZH_NOUN = String.raw`(?:代码沙箱|沙箱|沙盒|代码执行)`;
const NOT_THERE_ZH = String.raw`(?:不可用|不存在|未启用|未开启|没开启|没有开启|没开|未配置|已关闭|关闭了|不能用|用不了)`;
const ZH_END = String.raw`(?:功能|能力)?(?:了|的)?$`;
const zhFor = (noun: string): RegExp[] => [
  new RegExp(String.raw`${LEAD_ZH}(?:没有开启|没有启用|没有配置|没有|未开启|未启用|未配置|没开启|没开|无法使用|不能使用|无法|不能|不支持|无)\s*${noun}${ZH_END}`, "u"),
  new RegExp(String.raw`${LEAD_ZH}${noun}(?:功能|能力)?(?:目前|现在|当前)?${NOT_THERE_ZH}(?:了|的)?$`, "u"),
];
const SEARCH_ZH = zhFor(SEARCH_ZH_NOUN);
const SANDBOX_ZH = zhFor(SANDBOX_ZH_NOUN);
const TOOL_ZH: readonly RegExp[] = [
  new RegExp(String.raw`^[\x60]?(${TOOL_TOKEN})[\x60]?\s*(?:工具|功能|函数)?(?:目前|现在|当前)?${NOT_THERE_ZH}(?:了|的)?$`, "iu"),
  new RegExp(String.raw`^(?:没有|缺少|无)\s*(?:这个|该)?(?:工具)?\s*[\x60]?(${TOOL_TOKEN})[\x60]?$`, "iu"),
];
/** "this tool is not available" in a tool lesson names its tool by its subject. */
const OWN_TOOL_ZH = /^(?:该工具|这个工具|此工具)(?:目前|现在|当前)?(?:不可用|不存在|未启用|没开启|没有开启|未开启)(?:了|的)?$/u;
const CHAT_RESTRICTION_ZH = /群聊|群组|群里|群内|私聊/u;
const LEAD_NOTE_ZH = /^(?:注意|请注意|记住)[:：，,]?\s*/u;
const SENTENCE_SPLIT = /[.!?;。！？；\n]+/u;
const CLAUSE_SPLIT = /[,，、]|\s+(?:and|so|or)\s+|并且|而且|所以|因此/iu;
// i18n-exempt-end

const SEARCH_EN: readonly RegExp[] = [
  new RegExp(String.raw`^${THE}${SEARCH_NOUN}(?:\s+tool)?\s+${STATE_EN}${FILLER_EN}`, "i"),
  new RegExp(String.raw`^${THERE_EN}no\s+${SEARCH_NOUN}${FILLER_EN}`, "i"),
  new RegExp(String.raw`^(?:(?:you|i|we|the\s+bot|the\s+assistant)\s+)?(?:cannot|can'?t|can\s+not|(?:am|are|is)\s+unable\s+to|unable\s+to)\s+(?:search\s+the\s+web|browse\s+the\s+(?:web|internet)|access\s+the\s+internet|look\s+things?\s+up\s+online)${FILLER_EN}`, "i"),
];
const SANDBOX_EN: readonly RegExp[] = [
  new RegExp(String.raw`^${THE}(?:assistant\s+|code\s+)?sandbox\s+${STATE_EN}${FILLER_EN}`, "i"),
  new RegExp(String.raw`^${THERE_EN}no\s+(?:code\s+)?sandbox${FILLER_EN}`, "i"),
];
const TOOL_EN = new RegExp(String.raw`^${THE}[\x60]?(${TOOL_TOKEN})[\x60]?(?:\s+(?:tool|function))?\s+${STATE_EN}${FILLER_EN}`, "i");
const OWN_TOOL_EN = new RegExp(String.raw`^(?:this|the)\s+tool\s+${STATE_EN}${FILLER_EN}`, "i");
const LEAD_NOTE_EN = /^(?:(?:please\s+)?note(?:\s+that)?[:,]?\s*|remember(?:\s+that)?[:,]?\s*|currently[:,]?\s*|right\s+now[:,]?\s*|at\s+the\s+moment[:,]?\s*)/i;
const CHAT_RESTRICTION_EN = /\b(?:groups?|group\s+chats?|private\s+chats?|direct\s+(?:chats?|messages?)|dms?)\b/i;

function add(out: CapabilityClaim[], claim: CapabilityClaim): void {
  if (out.length >= MAX_CLAIMS) return;
  const key = claim.capability === "tool" ? `tool:${claim.tool}` : claim.capability;
  if (out.some((c) => (c.capability === "tool" ? `tool:${c.tool}` : c.capability) === key)) return;
  out.push(claim);
}

function toolClaim(out: CapabilityClaim[], raw: string): void {
  const tool = raw.toLowerCase();
  if (tool === SEARCH_TOOL) add(out, { capability: "search" });
  else add(out, { capability: "tool", tool });
}

/**
 * The capabilities a lesson says are not there, at most four. Empty for a lesson that does not claim anything of the
 * kind: advice about using something, a condition, "not needed", or a limit on where or for what it is missing are not
 * claims. A claim is a clause that says, and only says, the capability is missing here. `subject` is the tool of a tool
 * lesson, which a clause like "this tool is not available" refers to.
 */
export function unavailableClaims(text: string, subject = ""): CapabilityClaim[] {
  const out: CapabilityClaim[] = [];
  for (const sentence of text.split(SENTENCE_SPLIT)) {
    if (!sentence.trim() || GUARD_EN.test(sentence) || GUARD_ZH.test(sentence)) continue;
    for (const raw of sentence.split(CLAUSE_SPLIT)) {
      const clause = raw.trim().replace(LEAD_NOTE_EN, "").replace(LEAD_NOTE_ZH, "").trim();
      if (!clause) continue;
      if (SEARCH_EN.some((re) => re.test(clause)) || SEARCH_ZH.some((re) => re.test(clause))) add(out, { capability: "search" });
      if (SANDBOX_EN.some((re) => re.test(clause)) || SANDBOX_ZH.some((re) => re.test(clause))) add(out, { capability: "sandbox" });
      const named = TOOL_EN.exec(clause) ?? TOOL_ZH.map((re) => re.exec(clause)).find((m) => m !== null) ?? null;
      if (named?.[1]) toolClaim(out, named[1]);
      if (subject && (OWN_TOOL_EN.test(clause) || OWN_TOOL_ZH.test(clause))) toolClaim(out, subject);
    }
  }
  return out;
}

/**
 * Whether one claimed-missing capability is there now. A tool that is gated by a switch needs the switch on as well. A
 * claim about the sandbox in a text that also talks about group or direct chats is judged only against the preset that
 * serves every chat (`owner_anywhere`): `owner_dm` leaves the sandbox off in groups, so such a rule may still be true.
 */
function present(claim: CapabilityClaim, caps: EnvironmentCapabilities, chatRestricted: boolean): boolean {
  const sandboxOn = chatRestricted && caps.sandboxMode !== undefined ? caps.sandboxMode === "owner_anywhere" : caps.sandboxEnabled;
  if (claim.capability === "search") return caps.searchAvailable;
  if (claim.capability === "sandbox") return sandboxOn;
  if (claim.tool.startsWith(SANDBOX_TOOL_PREFIX)) return sandboxOn && caps.activeTools.has(claim.tool);
  return caps.activeTools.has(claim.tool);
}

/**
 * Whether a lesson claims something is missing and everything it names is there now. A lesson naming one capability
 * that is still missing stays: it is still partly true.
 */
export function staleCapabilityClaim(text: string, subject: string, caps: EnvironmentCapabilities): boolean {
  const claims = unavailableClaims(text, subject);
  const chatRestricted = CHAT_RESTRICTION_EN.test(text) || CHAT_RESTRICTION_ZH.test(text);
  return claims.length > 0 && claims.every((claim) => present(claim, caps, chatRestricted));
}
