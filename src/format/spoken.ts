/**
 * The words of an answer that can be said aloud (voice replies). What a reader would not see at a glance is not
 * spoken: a spoiler and a collapsed block stay hidden in the text message, so they are left out here; a code block
 * and a table are left out because reading them out helps nobody.
 */
import { parseMarkdown, type InlineNode, type MarkdownBlock } from "./markdown-ast";
import { htmlToPlain } from "./html";
import { renderRichHtml } from "./renderer";

function inlineSpoken(nodes: InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const node of nodes) {
    if (node.kind === "spoiler") continue;
    if ("children" in node) out.push({ ...node, children: inlineSpoken(node.children) });
    else out.push(node);
  }
  return out;
}

function blocksSpoken(blocks: MarkdownBlock[]): MarkdownBlock[] {
  const out: MarkdownBlock[] = [];
  for (const block of blocks) {
    if (block.kind === "fence" || block.kind === "table" || block.kind === "rule") continue;
    if (block.kind === "quote") {
      if (!block.expandable) out.push({ ...block, ...(block.title ? { title: inlineSpoken(block.title) } : {}), blocks: blocksSpoken(block.blocks) });
    } else if (block.kind === "list") {
      out.push({ ...block, items: block.items.map((item) => ({ ...item, children: inlineSpoken(item.children) })) });
    } else {
      out.push({ ...block, children: inlineSpoken(block.children) });
    }
  }
  return out;
}

/** Plain words of a Markdown answer for speech; empty when nothing of it should be spoken. */
export function spokenText(markdown: string): string {
  // A spoiler or a collapsed block written as raw HTML is not a node of its own (the parser keeps tags as opaque
  // text and the sender still hides what is between them): such an answer is not spoken at all.
  if (/<\s*(?:tg-spoiler\b|span\b[^>]*tg-spoiler|blockquote\b[^>]*expandable)/i.test(markdown)) return "";
  const document = parseMarkdown(markdown);
  // Only normalized pre elements remain here. Literal tags inside inline code are escaped.
  const { html } = renderRichHtml({ ...document, blocks: blocksSpoken(document.blocks) });
  const withoutPre = html.replace(/(?:[ \t]*<pre>[\s\S]*?<\/pre>)+[ \t]*/g, (match, offset: number, src: string) => {
    const before = offset > 0 ? src[offset - 1] : "\n";
    const after = src[offset + match.length] ?? "\n";
    return before === "\n" || after === "\n" ? "" : " ";
  });
  return htmlToPlain(withoutPre).replace(/\n{3,}/g, "\n\n").trim();
}
