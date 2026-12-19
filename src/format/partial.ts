import { unclosedInline } from "./markdown-ast";

const FENCE_OPEN = /^ {0,3}(\x60{3,}|~{3,})[ \t]*[\w+#.-]{0,32}[ \t]*$/;

/** What the parser would open and close as two-character markers; one character of them at the very end is half a marker. */
const HALF_MARKERS: Record<string, string> = { "**": "*", "~~": "~", "||": "|" };

const PARTIAL_TAG = /(?:(?<![\p{L}\p{N}_\\])<|<\/)(?:b|i|s|u|br|strong|em|ins|del|strike|pre|code|a|span|blockquote|tg-spoiler|tg-time|tg-emoji)(?:[ \t]+[\w-]*(?:[ \t]*=[ \t]*[^<>`\n]*)?)?$/iu;

/**
 * Makes a partial answer render the way the finished one will: an open code
 * fence, code span or emphasis is closed, and a construct that is only half
 * written at the very end (a link without its address, a tag without its `>`,
 * a lone marker) is held back until the next frame. The text is not otherwise
 * changed, so the last frame equals the final text.
 */
export function completeMarkdown(partial: string): string {
  const text = partial.replace(/\r\n?/g, "\n");
  const lines = text.split("\n");

  // Inside a fence nothing is markup: only the fence itself needs closing.
  let fence: string | undefined;
  let start = 0;
  for (const [i, line] of lines.entries()) {
    if (fence) {
      if (line.trim().startsWith(fence) && /^(\x60+|~+)$/.test(line.trim())) {
        fence = undefined;
        start = i + 1;
      }
    } else {
      const marker = FENCE_OPEN.exec(line)?.[1];
      if (marker) fence = marker;
      else if (!line.trim()) start = i + 1;
    }
  }
  if (fence) {
    // The closing fence may be arriving: a last line of fence characters only is not code.
    const last = lines.at(-1) ?? "";
    if (lines.length > 1 && last.trim() && fence.startsWith(last.trim())) lines.pop();
    return `${lines.join("\n")}\n${fence}`;
  }

  // Inline marks never cross a blank line, so only the last paragraph can be open.
  const head = lines.slice(0, start).join("\n");
  let tail = lines.slice(start).join("\n");
  // A fence that is still being opened ("``") would show as stray backticks.
  tail = tail.replace(/(^|\n) {0,3}(\x60{1,2}|~{1,2})$/, "$1");
  let open = unclosedInline(tail);
  if (open.code === undefined) {
    tail = tail
      .replace(/\\$/, "")
      .replace(PARTIAL_TAG, "")
      .replace(/\[([^\]\n]*)\]\([^)\n]*$/, "$1")
      .replace(/\[([^\]\n]*)\]$/, "$1");
    open = unclosedInline(tail);
  }
  if (open.code !== undefined && tail.endsWith(open.code)) {
    // A code span that has only just opened.
    tail = tail.slice(0, -open.code.length);
    open = unclosedInline(tail);
  }
  if (open.code === undefined) {
    // Half of a closing marker ("**bold*"), then markers nothing follows yet ("so **").
    const top = open.markers.at(-1);
    const half = top ? HALF_MARKERS[top] : undefined;
    // The bar that ends a table row is not half a spoiler marker.
    const lastLine = tail.slice(tail.lastIndexOf("\n") + 1);
    const tableRow = /^\s*\|/.test(lastLine) || (lastLine.match(/\|/g)?.length ?? 0) > 2;
    if (half && tail.endsWith(half) && !tail.endsWith(top!) && !(half === "|" && tableRow)) tail = tail.slice(0, -1);
    tail = tail.replace(tableRow ? /(^|\s)(?:\*+|_|~{1,2})$/ : /(^|\s)(?:\*+|_|~{1,2}|\|{1,2})$/, "$1");
    open = unclosedInline(tail);
  }
  let closers = "";
  if (open.code !== undefined) closers += open.code;
  if (open.markers.length) {
    // A marker closes only right after a character that is not a space.
    if (open.code === undefined) tail = tail.replace(/\s+$/, "");
    closers += [...open.markers].reverse().join("");
  }
  const body = tail + closers;
  return head && body ? `${head}\n${body}` : head || body;
}
