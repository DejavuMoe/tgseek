/**
 * The persona as the service assembles it, and the size of a text in tokens as the service estimates it: mirrors
 * of `renderPersona` (src/llm/persona.ts) and `estimateTokens` (src/llm/tokens.ts), so the editor can show both
 * while the text is typed. `test/v22-3-console-workbench.test.ts` keeps the two sides equal.
 */
import type { PersonaLayers } from "./types";

/** The three layers as one system-prompt section; a layer left empty is left out. Empty when all three are. */
export function assemblePersona(layers: PersonaLayers): string {
  const sections: string[] = [];
  if (layers.identity.trim()) sections.push(`## Identity & style\n${layers.identity.trim()}`);
  if (layers.rules.trim()) sections.push(`## Operating rules\n${layers.rules.trim()}`);
  if (layers.ownerPrefs.trim()) sections.push(`## Owner preferences\n${layers.ownerPrefs.trim()}`);
  return sections.join("\n\n");
}

/**
 * Han, kana, hangul and full-width forms: scripts that tokenize at about one token per character. The same ranges as
 * the service's `CJK_RE`, built from code points: the console bundle carries no escaped character (`test/web-admin.test.ts`).
 */
const CJK_RANGES = [[0x2e80, 0x9fff], [0xa960, 0xa97f], [0xac00, 0xd7ff], [0xf900, 0xfaff], [0xff00, 0xffef], [0x20000, 0x3ffff]] as const;
const CJK_RE = new RegExp("[" + CJK_RANGES.map(([from, to]) => String.fromCodePoint(from) + "-" + String.fromCodePoint(to)).join("") + "]", "gu");

/** One token per CJK character and one per four other characters, before any per-model correction. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(CJK_RE)?.length ?? 0;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}
