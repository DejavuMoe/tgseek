export type InlineNode =
  | { kind: "text" | "html" | "code"; value: string }
  | { kind: "bold" | "italic" | "strike" | "spoiler"; children: InlineNode[] }
  | { kind: "link"; href: string; children: InlineNode[] };

export interface TableNode {
  kind: "table";
  header: string[];
  rows: string[][];
  source: string;
}

export type MarkdownBlock =
  | { kind: "paragraph"; children: InlineNode[] }
  | { kind: "heading"; level: number; children: InlineNode[] }
  | { kind: "fence"; language: string; code: string }
  | { kind: "quote"; expandable: boolean; title?: InlineNode[]; blocks: MarkdownBlock[] }
  | { kind: "list"; items: { marker: string; children: InlineNode[] }[] }
  | { kind: "rule" }
  | TableNode;

export interface MarkdownDocument {
  blocks: MarkdownBlock[];
  source: string;
}

const MARKERS = { "**": "bold", "*": "italic", _: "italic", "~~": "strike", "||": "spoiler" } as const;
type Marker = keyof typeof MARKERS;

export function parseInline(source: string, depth = 0): InlineNode[] {
  return scanInline(source, depth).nodes;
}

/**
 * What is still open at the end of `source`: the emphasis markers without
 * their closing half, outermost first, and a code span without its closing
 * backticks. With an open code span the markers are those opened before it. A
 * partial text closes them to preview the way the finished text will render.
 */
export function unclosedInline(source: string): { markers: string[]; code?: string } {
  const scan = scanInline(source, 0);
  if (!scan.openCode) return { markers: scan.open };
  return { markers: scanInline(source.slice(0, scan.openCode.index), 0).open, code: scan.openCode.run };
}

function scanInline(source: string, depth: number): { nodes: InlineNode[]; open: string[]; openCode?: { run: string; index: number } } {
  const root: InlineNode[] = [];
  let openCode: { run: string; index: number } | undefined;
  const stack: { marker: Marker; nodes: InlineNode[] }[] = [];
  const current = () => stack.at(-1)?.nodes ?? root;
  const append = (value: string) => {
    const nodes = current();
    const last = nodes.at(-1);
    if (last?.kind === "text") last.value += value;
    else nodes.push({ kind: "text", value });
  };

  const tokens = /\\[!-\/:-@[-\x60{-~]|\x60+|\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+\)|<\/?[a-z][a-z0-9-]*(?:\s[^<>]*?)?\s*\/?>|\*+|_|~~|\|\|/gi;
  let end = 0;
  for (const match of source.matchAll(tokens)) {
    if (match.index < end) continue;
    append(source.slice(end, match.index));
    const raw = match[0];
    end = match.index + raw.length;
    if (raw.startsWith("\\")) {
      append(raw.slice(1));
    } else if (raw.startsWith("\u0060")) {
      const close = new RegExp("(?<!\u0060)" + raw + "(?!\u0060)", "g");
      close.lastIndex = end;
      const closing = close.exec(source);
      if (closing) {
        const value = source.slice(end, closing.index).replace(/\n/g, " ");
        current().push({ kind: "code", value: /^ .* $/.test(value) && /\S/.test(value) ? value.slice(1, -1) : value });
        end = closing.index + raw.length;
      } else {
        // Everything after an unclosed run is literal for this scan, as it will be code once the run closes.
        openCode ??= { run: raw, index: match.index };
        append(raw);
      }
    } else if (raw.startsWith("[") && depth < 8) {
      const close = raw.indexOf("](");
      current().push({ kind: "link", href: raw.slice(close + 2, -1), children: parseInline(raw.slice(1, close), depth + 1) });
    } else if (raw.startsWith("<")) {
      // Keep existing HTML islands opaque, including any Markdown punctuation inside attributes or code.
      const tag = /^<([a-z][a-z0-9-]*)\b/i.exec(raw)?.[1];
      const close = tag && !raw.endsWith("/>") ? new RegExp("</" + tag + "\\s*>", "ig") : undefined;
      if (close) close.lastIndex = end;
      const closing = close?.exec(source);
      if (closing) end = closing.index + closing[0].length;
      current().push({ kind: "html", value: source.slice(match.index, end) });
    } else if (raw.startsWith("*") || Object.hasOwn(MARKERS, raw)) {
      const before = source[match.index - 1] ?? "";
      const after = source[end] ?? "";
      const intraword = raw === "_" && /[\p{L}\p{N}_]/u.test(before) && /[\p{L}\p{N}_]/u.test(after);
      let run = raw;
      while (run && !intraword && /\S/.test(before)) {
        const top = stack.at(-1);
        if (!top || !run.startsWith(top.marker)) break;
        stack.pop();
        current().push({ kind: MARKERS[top.marker], children: top.nodes });
        run = run.slice(top.marker.length);
      }
      while (run && !intraword && /\S/.test(after) && stack.length < 8) {
        const marker = (run.startsWith("*") ? run.slice(0, 2) : run) as Marker;
        stack.push({ marker, nodes: [] });
        run = run.slice(marker.length);
      }
      if (run) append(run);
    } else append(raw);
  }
  append(source.slice(end));
  const open: string[] = stack.map((entry) => entry.marker);
  while (stack.length) {
    const { marker, nodes } = stack.pop()!;
    append(marker);
    current().push(...nodes);
  }
  return { nodes: root, open, openCode };
}

function tableCells(line: string): string[] {
  const fields = [""];
  for (const { 0: token } of line.trim().matchAll(/\\.|[^\\|]+|[\\|]/g)) {
    if (token === "|") fields.push("");
    else fields[fields.length - 1] += token;
  }
  if (fields[0] === "") fields.shift();
  if (fields.at(-1) === "") fields.pop();
  return fields.map((cell) => cell.trim());
}

const FENCE = /^ {0,3}(\x60{3,}|~{3,})[ \t]*([\w+#.-]{0,32})[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const DETAILS = /^ {0,3}:::details(?:\s+(.+))?\s*$/;
const QUOTE = /^ {0,3}(\*\*)?>[ \t]?(.*)$/;
const LIST = /^ {0,3}([-+*]|\d{1,9}[.)])[ \t]+(.*)$/;
const RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

export function parseMarkdown(source: string): MarkdownDocument {
  function parse(lines: string[], depth: number): MarkdownBlock[] {
    const blocks: MarkdownBlock[] = [];
    const tableHeader = (i: number) => {
      const line = lines[i] ?? "";
      const separator = lines[i + 1] ?? "";
      if (!line.includes("|") && !separator.includes("|")) return undefined;
      const header = tableCells(line);
      const cells = tableCells(separator);
      return header.length > 0 && cells.length === header.length && cells.every((cell) => /^:?-{3,}:?$/.test(cell))
        ? header : undefined;
    };
    /**
     * A table written without its delimiter row, as models often do: a header and at least two rows, each of the
     * same three or more cells (two when every line is wrapped in pipes). Returns the header, or nothing.
     */
    const looseTableHeader = (i: number) => {
      const line = lines[i] ?? "";
      if (!line.includes("|") || startsOther(line)) return undefined;
      const header = tableCells(line);
      const wrapped = (text: string) => /^\s*\|.*\|\s*$/.test(text);
      if (header.length < (wrapped(line) ? 2 : 3) || header.some((cell) => !cell)) return undefined;
      for (let row = 1; row <= 2; row++) {
        const next = lines[i + row] ?? "";
        if (!next.includes("|") || startsOther(next) || tableCells(next).length !== header.length || wrapped(next) !== wrapped(line)) return undefined;
      }
      return header;
    };
    const startsOther = (line: string) =>
      FENCE.test(line) || HEADING.test(line) || DETAILS.test(line) || QUOTE.test(line) || LIST.test(line) || RULE.test(line);
    const startsBlock = (line: string, i: number) => startsOther(line) || tableHeader(i) || looseTableHeader(i);

    let i = 0;
    while (i < lines.length) {
      const line = lines[i++]!;
      const fence = FENCE.exec(line);
      const heading = HEADING.exec(line);
      const details = depth < 8 ? DETAILS.exec(line) : null;
      const quote = depth < 8 ? QUOTE.exec(line) : null;
      const list = LIST.exec(line);
      const strict = tableHeader(i - 1);
      const header = strict ?? (fence || heading || details || quote || list ? undefined : looseTableHeader(i - 1));
      if (fence) {
        const marker = fence[1]!;
        const close = new RegExp("^ {0,3}" + marker[0] + "{" + marker.length + ",}[ \\t]*$");
        const start = i;
        while (i < lines.length && !close.test(lines[i]!)) i++;
        blocks.push({ kind: "fence", language: fence[2]!, code: lines.slice(start, i).join("\n") });
        if (i < lines.length) i++;
      } else if (heading) {
        blocks.push({ kind: "heading", level: heading[1]!.length, children: parseInline(heading[2]!.replace(/[ \t]+#+[ \t]*$/, "")) });
      } else if (details) {
        const start = i;
        let nested = 0;
        while (i < lines.length) {
          if (DETAILS.test(lines[i]!)) nested++;
          if (/^\s*:::\s*$/.test(lines[i]!) && nested-- === 0) break;
          i++;
        }
        blocks.push({ kind: "quote", expandable: true, title: details[1] ? parseInline(details[1]) : undefined, blocks: parse(lines.slice(start, i), depth + 1) });
        if (i < lines.length) i++;
      } else if (quote) {
        const body = [quote[2]!];
        let next: RegExpExecArray | null;
        while (i < lines.length && (next = QUOTE.exec(lines[i]!)) && (!next[1] || quote[1])) {
          body.push(next[2]!);
          i++;
        }
        blocks.push({ kind: "quote", expandable: !!quote[1], blocks: parse(body, depth + 1) });
      } else if (RULE.test(line)) {
        blocks.push({ kind: "rule" });
      } else if (list) {
        const ordered = /^\d/.test(list[1]!);
        const items: { marker: string; children: InlineNode[] }[] = [];
        let item: RegExpExecArray | null = list;
        while (item && /^\d/.test(item[1]!) === ordered) {
          items.push({ marker: item[1]!, children: parseInline(item[2]!) });
          if (RULE.test(lines[i] ?? "")) break;
          item = LIST.exec(lines[i] ?? "");
          if (item && /^\d/.test(item[1]!) === ordered) i++;
        }
        blocks.push({ kind: "list", items });
      } else if (header) {
        const start = i - 1;
        if (strict) i++; // delimiter row
        const rows: string[][] = [];
        while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
          const row = tableCells(lines[i++]!);
          rows.push(Array.from({ length: header.length }, (_, column) => row[column] ?? "").concat(row.slice(header.length)));
        }
        blocks.push({ kind: "table", header, rows, source: lines.slice(start, i).join("\n") });
      } else {
        const start = i - 1;
        while (line.trim() && i < lines.length && lines[i]!.trim() && !startsBlock(lines[i]!, i)) i++;
        blocks.push({ kind: "paragraph", children: parseInline(lines.slice(start, i).join("\n")) });
      }
    }
    return blocks;
  }

  // Keep multiline HTML on one logical line, but leave fenced source lines intact.
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (line.trim().startsWith(fence) && /^(\x60+|~+)$/.test(line.trim())) fence = undefined;
    } else if (marker) {
      fence = marker;
    } else {
      const tag = /<(pre|code|blockquote|b|i|u|s|a|tg-spoiler|tg-time|tg-emoji)\b[^<>]*>(?![\s\S]*<\/\1\s*>)/i.exec(line)?.[1];
      if (!tag) continue;
      const close = new RegExp("</" + tag + "\\s*>", "i");
      const end = lines.findIndex((candidate, index) => index > i && close.test(candidate));
      if (end > i) lines.splice(i, end - i + 1, lines.slice(i, end + 1).join("\n"));
    }
  }
  return { blocks: parse(lines, 0), source };
}
