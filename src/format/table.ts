import { escapeHtml, htmlToPlain, htmlToPlainWithLinks, sanitizeHtml } from "./html";
import type { TableNode } from "./markdown-ast";

const WIDE = /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
const ZERO = /[\p{Mark}\p{Default_Ignorable_Code_Point}\p{Cc}]/u;
const EMOJI = /\p{Emoji_Presentation}|\p{Regional_Indicator}|\u20e3/u;
const graphemes = new Intl.Segmenter();

export function displayWidth(text: string): number {
  let width = 0;
  for (const { segment } of graphemes.segment(text)) {
    if (EMOJI.test(segment) || (segment.includes("\ufe0f") && /\p{Emoji}/u.test(segment))) {
      width += 2;
      continue;
    }
    for (const ch of segment) {
      if (!ZERO.test(ch)) width += WIDE.test(ch) ? 2 : 1;
    }
  }
  return width;
}

export interface TableOptions {
  collapseAfterRows?: number;
  summaryRow?: readonly string[];
}

export interface TableRender {
  html: string;
  suggestedMarkdownAttachment?: string;
}

export function renderTable(table: TableNode, renderCell: (cell: string) => string, options: TableOptions = {}): TableRender {
  const { header, rows, source } = table;
  // i18n-exempt: summary-row labels as people write them
  const summaryInBody = options.summaryRow === undefined && /^(?:total|grand total|summary|合[计計]|总[计計]|總[計結]|汇总|總和)(?=\s|[:：]|$)/iu.test(
    htmlToPlain(sanitizeHtml(renderCell(rows.at(-1)?.[0] ?? ""), { markdown: false })).trim(),
  );
  const summary = options.summaryRow ?? (summaryInBody ? rows.at(-1) : undefined);
  const details = summaryInBody ? rows.slice(0, -1) : rows;
  // Three or more columns with long cells do not read as one line: each value goes on its own line under its column's name.
  const labelled = header.length >= 3 && rows.some((row) => row.slice(1).reduce((sum, cell) => sum + displayWidth(cell), 0) + (row.length - 2) * 3 > 40);
  const labels = header.map((cell) => {
    const label = renderCell(cell).trim();
    // i18n-exempt: the colon follows the script of the label
    return label ? label + (WIDE.test(htmlToPlain(label).at(-1) ?? "") ? "：" : ": ") : "";
  });
  const card = (row: readonly string[]) => {
    const [name, ...values] = row.map(renderCell);
    if (labelled) {
      const lines = values.map((value, i) => (value.trim() ? (labels[i + 1] ?? "") + value : "")).filter(Boolean);
      return ["• <b>" + (name ?? "") + "</b>", ...lines].join("\n");
    }
    return "• <b>" + (name ?? "") + "</b>" + (values.length ? "  " + values.join(" | ") : "");
  };
  const headers = "<b>" + header.map(renderCell).join(" | ") + "</b>";
  const stack = (cards: string[]) => (labelled ? cards.join("\n\n") : [headers, ...cards].join("\n"));
  const allRows = options.summaryRow ? [...rows, options.summaryRow] : rows;
  if (rows.length > (options.collapseAfterRows ?? 20)) {
    const visible = summary ? card(summary) + "\n" : "";
    const attachment = options.summaryRow
      ? source + "\n| " + options.summaryRow.map((cell) => cell.replace(/(?<!\\)\|/g, "\\|").replace(/\r?\n/g, " ")).join(" | ") + " |"
      : source;
    return {
      html: visible + "<blockquote expandable>" + stack(details.map(card)) + "</blockquote>",
      suggestedMarkdownAttachment: attachment,
    };
  }

  const plain = [header, ...allRows].map((row) => row.map((cell) =>
    htmlToPlainWithLinks(sanitizeHtml(renderCell(cell), { markdown: false })).replace(/\s+/g, " "),
  ));
  const widths: number[] = [];
  for (const row of plain) {
    for (const [i, cell] of row.entries()) widths[i] = Math.max(widths[i] ?? 0, displayWidth(cell));
  }
  if (widths.reduce((sum, width) => sum + width, 0) + (widths.length - 1) * 3 <= 52) {
    const lines = plain.map((row) => widths.map((width, i) => {
      const cell = row[i] ?? "";
      return cell + " ".repeat(width - displayWidth(cell));
    }).join(" | ").trimEnd());
    lines.splice(1, 0, widths.map((width) => "-".repeat(width)).join("-+-"));
    return { html: "<pre>" + escapeHtml(lines.join("\n")) + "</pre>" };
  }
  return { html: stack(allRows.map(card)) };
}
