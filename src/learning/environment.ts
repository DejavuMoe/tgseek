/**
 * What the service can do right now, as far as a lesson may depend on it (W2-3).
 *
 * A lesson sometimes states that a capability is missing ("web search is not available", "the sandbox is off",
 * "`kb_import` is not available"). That is true when it is learned and wrong after the operator switches the capability
 * on. Nightly care (`LessonStore.care`) compares such a claim with the capabilities the service reports now and retires
 * the lesson as `env-changed` when every capability it names is there.
 *
 * Everything here is lexical and deterministic: no model, no storage. The claims are recognised by fixed patterns, and
 * a text that only advises against using something ("do not use web_search for weather") is not a claim.
 */
import { createHash } from "node:crypto";

/** The capabilities a lesson's claim is checked against. */
export interface EnvironmentCapabilities {
  /** The assistant sandbox is switched on (any `sandboxMode` but `off`). */
  sandboxEnabled: boolean;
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
    .update(JSON.stringify({ sandbox: caps.sandboxEnabled, search: caps.searchAvailable, tools }))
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
const MISSING_EN = String.raw`(?:not\s+available|unavailable|missing|disabled|not\s+enabled|not\s+offered|not\s+installed|not\s+found|does\s+not\s+exist|doesn'?t\s+exist|is\s+off|are\s+off|turned\s+off|switched\s+off)`;

// i18n-exempt-begin: Chinese claims that a capability is missing, matched against stored lesson text
const NOT_THERE_ZH = String.raw`(?:不可用|不存在|没有|没开|没有开启|未启用|未开启|未配置|不能用|用不了|已关闭|关闭了)`;
const SEARCH_ZH: readonly RegExp[] = [
  /(?:没有|没有开启|未开启|未启用|没开|无法|不能|不支持)\s*(?:联网搜索|联网|上网|网络搜索|网页搜索|网络访问|搜索工具|搜索功能)/u,
  /(?:联网搜索|联网|网络搜索|网页搜索|搜索功能|搜索工具)\s*(?:未开启|未启用|没有开启|没开|不可用|已关闭|关闭了|未配置)/u,
];
const SANDBOX_ZH: readonly RegExp[] = [
  /(?:没有|没有开启|未开启|未启用|没开|无法使用|不能使用)\s*(?:沙箱|沙盒|代码执行)/u,
  /(?:沙箱|沙盒|代码执行)\s*(?:未开启|未启用|没有开启|没开|不可用|已关闭|关闭了|未配置)/u,
];
const TOOL_ZH: readonly RegExp[] = [
  new RegExp(String.raw`(${TOOL_TOKEN})[^。；\n]{0,12}${NOT_THERE_ZH}`, "giu"),
  new RegExp(String.raw`(?:没有|缺少|无)\s*(?:这个|该)?(?:工具)?\s*[\x60]?(${TOOL_TOKEN})`, "giu"),
];
/** "this tool is not available" in a tool lesson names its tool by its subject. */
const OWN_TOOL_ZH = /该工具(?:不可用|不存在|未启用|没开启|没有开启)|这个工具(?:不可用|不存在|未启用|没开启|没有开启)/u;
// i18n-exempt-end

const SEARCH_EN: readonly RegExp[] = [
  /\bno\s+(?:web|internet|online)\s+(?:search|access|browsing)\b/i,
  new RegExp(String.raw`\b(?:web|internet|online)\s+(?:search|access|browsing)\s+(?:is\s+|are\s+|was\s+|isn'?t\s+)?${MISSING_EN}`, "i"),
  /\b(?:cannot|can'?t|can\s+not|unable\s+to)\s+(?:search\s+the\s+web|browse\s+the\s+(?:web|internet)|access\s+the\s+internet|look\s+things?\s+up\s+online)\b/i,
];
const SANDBOX_EN: readonly RegExp[] = [
  /\bno\s+sandbox\b/i,
  new RegExp(String.raw`\bsandbox\s+(?:is\s+|are\s+|was\s+|isn'?t\s+)?${MISSING_EN}`, "i"),
  /\bsandbox\s+(?:is\s+)?not\s+(?:turned|switched)\s+on\b/i,
];
const TOOL_EN: readonly RegExp[] = [
  new RegExp(String.raw`\b(${TOOL_TOKEN})\b[^.;\n]{0,40}?\b(?:is\s+|are\s+)?${MISSING_EN}`, "gi"),
  new RegExp(String.raw`\b(?:no|without|missing)\s+(?:the\s+)?(?:tool\s+)?[\x60]?(${TOOL_TOKEN})\b`, "gi"),
];
const OWN_TOOL_EN = new RegExp(String.raw`\b(?:this\s+tool|the\s+tool|it)\s+(?:is\s+)?${MISSING_EN}`, "i");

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
 * kind, including one that only advises against using something. `subject` is the tool of a tool lesson, which a
 * sentence like "this tool is not available" refers to.
 */
export function unavailableClaims(text: string, subject = ""): CapabilityClaim[] {
  const out: CapabilityClaim[] = [];
  if (SEARCH_EN.some((re) => re.test(text)) || SEARCH_ZH.some((re) => re.test(text))) add(out, { capability: "search" });
  if (SANDBOX_EN.some((re) => re.test(text)) || SANDBOX_ZH.some((re) => re.test(text))) add(out, { capability: "sandbox" });
  for (const re of [...TOOL_EN, ...TOOL_ZH]) {
    for (const match of text.matchAll(re)) if (match[1]) toolClaim(out, match[1]);
  }
  if (subject && (OWN_TOOL_EN.test(text) || OWN_TOOL_ZH.test(text))) toolClaim(out, subject);
  return out;
}

/** Whether one claimed-missing capability is there now. A tool that is gated by a switch needs the switch on as well. */
function present(claim: CapabilityClaim, caps: EnvironmentCapabilities): boolean {
  if (claim.capability === "search") return caps.searchAvailable;
  if (claim.capability === "sandbox") return caps.sandboxEnabled;
  if (claim.tool.startsWith(SANDBOX_TOOL_PREFIX)) return caps.sandboxEnabled && caps.activeTools.has(claim.tool);
  return caps.activeTools.has(claim.tool);
}

/**
 * Whether a lesson claims something is missing and everything it names is there now. A lesson naming one capability
 * that is still missing stays: it is still partly true.
 */
export function staleCapabilityClaim(text: string, subject: string, caps: EnvironmentCapabilities): boolean {
  const claims = unavailableClaims(text, subject);
  return claims.length > 0 && claims.every((claim) => present(claim, caps));
}
