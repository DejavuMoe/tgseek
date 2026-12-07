import { escapeHtml, escapeTextKeepingEntities, htmlToPlain, sanitizeHtml } from "../bot/format";
import { parseInline, parseMarkdown, type InlineNode, type MarkdownBlock, type MarkdownDocument } from "./markdown-ast";
import { renderTable, type TableOptions, type TableRender } from "./table";

const TAGS = { bold: "b", italic: "i", strike: "s", spoiler: "tg-spoiler" } as const;

function renderInline(nodes: InlineNode[]): string {
  return nodes.map((node) => {
    switch (node.kind) {
      case "html": return node.value;
      case "text": return escapeTextKeepingEntities(node.value);
      case "code": return "<code>" + escapeHtml(node.value) + "</code>";
      case "link": {
        const href = escapeTextKeepingEntities(node.href).replace(/"/g, "&quot;");
        return '<a href="' + href + '">' + renderInline(node.children) + "</a>";
      }
      default: {
        const tag = TAGS[node.kind];
        return "<" + tag + ">" + renderInline(node.children) + "</" + tag + ">";
      }
    }
  }).join("");
}

export function renderTelegramHtml(document: MarkdownDocument, options: TableOptions = {}): TableRender {
  const attachments: string[] = [];
  function renderBlocks(blocks: MarkdownBlock[], inQuote = false): string {
    return blocks.map((block) => {
      switch (block.kind) {
        case "paragraph": return renderInline(block.children);
        case "heading": return "<b>" + renderInline(block.children) + "</b>";
        case "fence": {
          const cls = /^[\w+#.-]{1,32}$/.test(block.language) ? ' class="language-' + block.language + '"' : "";
          return "<pre><code" + cls + ">" + escapeHtml(block.code) + "</code></pre>";
        }
        case "quote": {
          const title = block.title ? "<b>" + renderInline(block.title) + "</b>\n" : "";
          const body = title + renderBlocks(block.blocks, true);
          if (inQuote) return body;
          return (block.expandable ? "<blockquote expandable>" : "<blockquote>") + body + "</blockquote>";
        }
        case "list":
          return block.items.map(({ marker, children }) =>
            (/^\d/.test(marker) ? marker : "•") + " " + renderInline(children),
          ).join("\n");
        case "rule": return "────────";
        case "table": {
          const table = renderTable(block, (cell) => renderInline(parseInline(cell)), options);
          if (table.suggestedMarkdownAttachment) attachments.push(table.suggestedMarkdownAttachment);
          return inQuote ? table.html.replace(/<\/?blockquote(?: expandable)?>/g, "") : table.html;
        }
      }
    }).join("\n");
  }
  const html = sanitizeHtml(renderBlocks(document.blocks), { markdown: false });
  return attachments.length ? { html, suggestedMarkdownAttachment: attachments.join("\n\n") } : { html };
}

export function compileTelegramMarkdown(source: string, options?: TableOptions): TableRender {
  return renderTelegramHtml(parseMarkdown(source), options);
}

export function renderMarkdown(document: MarkdownDocument): string {
  return document.source;
}

export function renderPlainText(document: MarkdownDocument): string {
  return htmlToPlain(renderTelegramHtml(document).html);
}
