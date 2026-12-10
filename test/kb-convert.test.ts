import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import {
  KB_IMPORT_MAX_BYTES,
  KB_MARKDOWN_MAX_BYTES,
  KbConvertError,
  convertToMarkdown,
  detectKind,
  importPathFor,
  withSourceFrontmatter,
  type ConvertInput,
} from "../src/kb/convert";

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);

function convert(kind: ConvertInput["kind"], text: string, extra: Partial<ConvertInput> = {}) {
  return convertToMarkdown({ bytes: bytes(text), kind, ...extra });
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(KbConvertError);
    return (e as KbConvertError).code;
  }
  return "no error";
}

describe("detectKind", () => {
  test("extension decides when there is no MIME type", () => {
    expect(detectKind("notes.md", undefined)).toBe("markdown");
    expect(detectKind("NOTES.MARKDOWN", "")).toBe("markdown");
    expect(detectKind("a.txt", undefined)).toBe("text");
    expect(detectKind("a.htm", undefined)).toBe("html");
    expect(detectKind("a.tsv", undefined)).toBe("csv");
    expect(detectKind("a.jsonl", undefined)).toBe("json");
    expect(detectKind("a.ndjson", undefined)).toBe("json");
    expect(detectKind("a.docx", undefined)).toBe("docx");
    expect(detectKind("dir/sub.v2/a.pdf", undefined)).toBe("pdf");
  });

  test("a specific MIME type wins over the extension", () => {
    expect(detectKind("data.txt", "text/csv")).toBe("csv");
    expect(detectKind("page", "text/html; charset=utf-8")).toBe("html");
    expect(detectKind("x.bin", "application/pdf")).toBe("pdf");
    expect(detectKind(undefined, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe("docx");
    expect(detectKind(undefined, "application/json")).toBe("json");
  });

  test("octet-stream and plain text fall back to the extension", () => {
    expect(detectKind("a.md", "application/octet-stream")).toBe("markdown");
    expect(detectKind("a.csv", "text/plain")).toBe("csv");
    expect(detectKind("readme", "text/plain")).toBe("text");
  });

  test("unsupported files are null", () => {
    expect(detectKind("setup.exe", "application/octet-stream")).toBeNull();
    expect(detectKind("archive.zip", undefined)).toBeNull();
    expect(detectKind(undefined, undefined)).toBeNull();
    expect(detectKind("noext", "application/octet-stream")).toBeNull();
  });
});

describe("markdown and text", () => {
  test("keeps content, strips BOM, normalizes line endings, finds the first heading", () => {
    const out = convert("markdown", "\uFEFF前言\r\n\r\n# 中文标题\r\n\r\n正文\r\n", { filename: "a.md" });
    expect(out.markdown).toBe("前言\n\n# 中文标题\n\n正文\n");
    expect(out.title).toBe("中文标题");
  });

  test("a heading inside a fence is not a title; the file name is the fallback", () => {
    const out = convert("markdown", "```\n# not a title\n```\n", { filename: "dir/guide.v1.md" });
    expect(out.title).toBe("guide.v1");
  });

  test("text is not reformatted", () => {
    const out = convert("text", "line one\n  indented\n\n\n\nlast", { filename: "n.txt" });
    expect(out.markdown).toBe("line one\n  indented\n\n\n\nlast\n");
    expect(out.title).toBe("n");
  });

  test("invalid UTF-8 and NUL are malformed", () => {
    expect(code(() => convertToMarkdown({ bytes: new Uint8Array([0xff, 0xfe, 0x41]), kind: "text" }))).toBe("KB_MALFORMED");
    expect(code(() => convert("markdown", "a\0b"))).toBe("KB_MALFORMED");
  });
});

describe("html", () => {
  const page = `<!doctype html><html><head><title>Guide &amp; Notes</title><style>p{color:red}</style></head>
<body><nav><a href="/x">Menu</a></nav>
<script>alert("gone")</script>
<main>
<h1>安装指南</h1>
<p>Read the <a href="/docs/start">start page</a>, <a href="javascript:evil()">bad link</a> and <strong>bold</strong> <em>it</em>.</p>
<h2>Steps</h2>
<ul><li>One<ul><li>Nested</li></ul></li><li>Two</li></ul>
<ol><li>First</li><li>Second</li></ol>
<pre><code class="language-ts">const a = 1 &lt; 2;
let b;</code></pre>
<table><tr><th>Name</th><th>Qty</th></tr><tr><td>Apple</td><td>3</td></tr><tr><td>A|B</td><td>x</td></tr></table>
<p>Line<br>break</p>
</main>
<footer>Copyright</footer>
<!-- hidden comment -->
</body></html>`;

  test("structural conversion", () => {
    const out = convert("html", page, { url: "https://example.com/a/b" });
    const md = out.markdown;
    expect(out.title).toBe("Guide & Notes");
    expect(md).toContain("# 安装指南");
    expect(md).toContain("## Steps");
    expect(md).toContain("[start page](https://example.com/docs/start)");
    expect(md).toContain("bad link");
    expect(md).not.toContain("javascript");
    expect(md).toContain("**bold** *it*");
    expect(md).toContain("- One\n  - Nested\n- Two");
    expect(md).toContain("1. First\n2. Second");
    expect(md).toContain("```ts\nconst a = 1 < 2;\nlet b;\n```");
    expect(md).toContain("| Name | Qty |\n| --- | --- |\n| Apple | 3 |\n| A\\|B | x |");
    expect(md).toContain("Line  \nbreak");
    for (const gone of ["alert", "Menu", "Copyright", "hidden comment", "color:red"]) expect(md).not.toContain(gone);
  });

  test("title falls back to the first h1, then the file name", () => {
    expect(convert("html", "<h1>Heading <b>One</b></h1><p>x</p>").title).toBe("Heading One");
    expect(convert("html", "<p>x</p>", { filename: "page.html" }).title).toBe("page");
  });

  test("malformed HTML degrades instead of throwing", () => {
    const out = convert("html", "<div><p>Open <b>bold <i>x<ul><li>a<li>b</ul><table><tr><td>c<script>unclosed(");
    expect(out.markdown).toContain("Open");
    expect(out.markdown).toContain("- a");
    expect(out.markdown).toContain("- b");
    expect(out.markdown).not.toContain("unclosed");
    expect(convert("html", "1 < 2 and <3 <a href='x").markdown).toContain("1");
  });

  test("a page with only scripts is empty", () => {
    expect(code(() => convert("html", "<html><script>x()</script></html>"))).toBe("KB_EMPTY");
  });
});

describe("csv", () => {
  test("quotes, doubled quotes, newlines in cells, CRLF and pipes", () => {
    const out = convert("csv", 'name,note\r\n"Ann","said ""hi""\nthere"\r\nBob,a|b\r\n', { filename: "people.csv" });
    expect(out.title).toBe("people");
    expect(out.markdown).toBe(
      "# people\n\nRows 1–2\n\n| name | note |\n| --- | --- |\n| Ann | said \"hi\"<br>there |\n| Bob | a\\|b |\n",
    );
  });

  test("semicolon and tab delimiters are detected; CJK is kept", () => {
    expect(convert("csv", "名称;数量\n苹果;3\n", { filename: "x.csv" }).markdown).toContain("| 苹果 | 3 |");
    expect(convert("csv", "a\tb\n1\t2\n", { filename: "x.tsv" }).markdown).toContain("| 1 | 2 |");
  });

  test("more than 50 rows become several tables with a repeated header", () => {
    const lines = ["id,v", ...Array.from({ length: 120 }, (_, i) => `${i + 1},x${i + 1}`)];
    const md = convert("csv", lines.join("\n"), { filename: "big.csv" }).markdown;
    expect(md).toContain("Rows 1–50\n\n| id | v |");
    expect(md).toContain("Rows 51–100\n\n| id | v |");
    expect(md).toContain("Rows 101–120\n\n| id | v |");
    expect(md.match(/\| id \| v \|/g)?.length).toBe(3);
  });

  test("short rows are padded; too many rows are refused", () => {
    expect(convert("csv", "a,b,c\n1\n").markdown).toContain("| 1 |  |  |");
    const huge = `h\n${"x\n".repeat(20_001)}`;
    expect(code(() => convert("csv", huge))).toBe("KB_TOO_LARGE");
  });
});

describe("json", () => {
  test("an array of flat objects becomes a table, missing keys allowed", () => {
    const md = convert("json", JSON.stringify([{ a: 1, b: "x" }, { a: 2, c: true }, { a: null }]), { filename: "rows.json" }).markdown;
    expect(md).toContain("# rows");
    expect(md).toContain("| a | b | c |\n| --- | --- | --- |\n| 1 | x |  |\n| 2 |  | true |\n|  |  |  |");
  });

  test("nested objects use headings down to depth 3, then lists", () => {
    const md = convert("json", JSON.stringify({ name: "demo", 配置: { server: { host: "h", deep: { port: 1, list: [1, "two", { k: "v" }] } } }, tags: ["a", "b"] }), {
      filename: "cfg.json",
    }).markdown;
    expect(md).toContain("- name: demo");
    expect(md).toContain("## 配置\n\n### server\n\n- host: h");
    expect(md).toContain("#### deep\n\n- port: 1\n- list:\n  - 1\n  - two\n  - [2]:\n    - k: v");
    expect(md).toContain("- tags:\n  - a\n  - b");
  });

  test("JSON Lines", () => {
    const md = convert("json", '{"id":1,"t":"a"}\n{"id":2,"t":"b"}\n', { filename: "log.jsonl" }).markdown;
    expect(md).toContain("| id | t |");
    expect(md).toContain("| 2 | b |");
  });

  test("no line exceeds 2000 characters", () => {
    const long = "word ".repeat(2000);
    const md = convert("json", JSON.stringify({ k: long, k2: "字".repeat(5000) })).markdown;
    for (const line of md.split("\n")) expect(line.length).toBeLessThanOrEqual(2000);
    expect(md.replace(/\s/g, "")).toContain("字".repeat(5000));
  });

  test("malformed JSON is refused", () => {
    expect(code(() => convert("json", "{oops"))).toBe("KB_MALFORMED");
    expect(code(() => convert("json", '{"a":1}\n{bad}'))).toBe("KB_MALFORMED");
  });
});

// A tiny ZIP writer: one stored or deflated entry per file, no CRC checks needed by the reader.
function zip(
  files: { name: string; data: string; method?: 0 | 8; flags?: number }[],
  opts: { declaredSize?: number } = {},
): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = Buffer.from(f.data, "utf8");
    const method = f.method ?? 8;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(f.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(f.flags ?? 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(opts.declaredSize ?? raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(f.flags ?? 0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(opts.declaredSize ?? raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, cdBuf, end]));
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const para = (text: string, style?: string, extra = "") =>
  `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${extra}</w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const docXml = (body: string) => `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`;

const DOCX_BODY =
  para("项目 Plan", "Title") +
  para("Overview", "Heading1") +
  `<w:p><w:r><w:t xml:space="preserve">Plain </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve"> slanted</w:t></w:r><w:r><w:t>&amp; end</w:t></w:r><w:r><w:tab/><w:t>x</w:t></w:r></w:p>` +
  para("Item one", "ListParagraph", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>') +
  para("Sub item", "ListParagraph", '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr>') +
  para("Details", "Heading2") +
  "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Name</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Role</w:t></w:r></w:p></w:tc></w:tr>" +
  "<w:tr><w:tc><w:p><w:r><w:t>Li 李</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>a|b</w:t></w:r></w:p></w:tc></w:tr></w:tbl>" +
  `<w:p><w:hyperlink r:id="rId1"><w:r><w:t>link text</w:t></w:r></w:hyperlink></w:p>`;

describe("docx", () => {
  const core = '<cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Core &amp; Title</dc:title></cp:coreProperties>';

  test("headings, runs, list, table, hyperlink text and core title", () => {
    const file = zip([
      { name: "[Content_Types].xml", data: "<Types/>", method: 0 },
      { name: "word/document.xml", data: docXml(DOCX_BODY) },
      { name: "docProps/core.xml", data: core, method: 0 },
    ]);
    const out = convertToMarkdown({ bytes: file, kind: "docx", filename: "plan.docx" });
    expect(out.title).toBe("Core & Title");
    const md = out.markdown;
    expect(md).toContain("# 项目 Plan");
    expect(md).toContain("# Overview");
    expect(md).toContain("Plain **bold** *slanted*& end\tx");
    expect(md).toContain("- Item one\n  - Sub item");
    expect(md).toContain("## Details");
    expect(md).toContain("| Name | Role |\n| --- | --- |\n| Li 李 | a\\|b |");
    expect(md).toContain("link text");
  });

  test("title falls back to the first heading, then the file name", () => {
    const file = zip([{ name: "word/document.xml", data: docXml(para("Only", "Heading1")) }]);
    expect(convertToMarkdown({ bytes: file, kind: "docx", filename: "f.docx" }).title).toBe("Only");
    const plain = zip([{ name: "word/document.xml", data: docXml(para("Body")), method: 0 }]);
    expect(convertToMarkdown({ bytes: plain, kind: "docx", filename: "f.docx" }).title).toBe("f");
  });

  test("encrypted, truncated, missing-part and non-zip files are refused", () => {
    const encrypted = zip([{ name: "word/document.xml", data: docXml(para("x")), flags: 1 }]);
    expect(code(() => convertToMarkdown({ bytes: encrypted, kind: "docx" }))).toBe("KB_MALFORMED");
    const good = zip([{ name: "word/document.xml", data: docXml(para("x")) }]);
    expect(code(() => convertToMarkdown({ bytes: good.slice(0, good.length - 30), kind: "docx" }))).toBe("KB_MALFORMED");
    const noDoc = zip([{ name: "other.xml", data: "<a/>" }]);
    expect(code(() => convertToMarkdown({ bytes: noDoc, kind: "docx" }))).toBe("KB_MALFORMED");
    expect(code(() => convert("docx", "this is not a zip file at all, just text"))).toBe("KB_MALFORMED");
  });

  test("zip bombs are refused by declared size and by real size", () => {
    const declared = zip([{ name: "word/document.xml", data: docXml(para("x")) }], { declaredSize: 33 * 1024 * 1024 });
    expect(code(() => convertToMarkdown({ bytes: declared, kind: "docx" }))).toBe("KB_TOO_LARGE");
    const bomb = zip([{ name: "word/document.xml", data: "a".repeat(33 * 1024 * 1024) }], { declaredSize: 10 });
    expect(code(() => convertToMarkdown({ bytes: bomb, kind: "docx" }))).toBe("KB_TOO_LARGE");
  });

  test("a document without text is empty", () => {
    const file = zip([{ name: "word/document.xml", data: docXml("<w:p/>") }]);
    expect(code(() => convertToMarkdown({ bytes: file, kind: "docx" }))).toBe("KB_EMPTY");
  });
});

describe("limits", () => {
  test("empty inputs are KB_EMPTY", () => {
    expect(code(() => convert("markdown", ""))).toBe("KB_EMPTY");
    expect(code(() => convert("text", "  \n\n "))).toBe("KB_EMPTY");
    expect(code(() => convert("csv", "\n\n"))).toBe("KB_EMPTY");
    expect(code(() => convert("json", "[]"))).toBe("KB_EMPTY");
  });

  test("oversize input and output are KB_TOO_LARGE", () => {
    expect(code(() => convertToMarkdown({ bytes: new Uint8Array(KB_IMPORT_MAX_BYTES + 1), kind: "text" }))).toBe("KB_TOO_LARGE");
    expect(code(() => convertToMarkdown({ bytes: bytes("a".repeat(KB_MARKDOWN_MAX_BYTES + 10)), kind: "text" }))).toBe("KB_TOO_LARGE");
    expect(convertToMarkdown({ bytes: bytes("a".repeat(KB_MARKDOWN_MAX_BYTES - 10)), kind: "text" }).markdown.length).toBeGreaterThan(0);
  });
});

describe("withSourceFrontmatter", () => {
  const at = Date.UTC(2026, 11, 10, 15, 30);

  test("adds a block", () => {
    expect(withSourceFrontmatter("# Hi\n", { title: "Hi", source: "upload", sourceKind: "markdown", importedAt: at })).toBe(
      "---\ntitle: Hi\nsource: upload\nsource_kind: markdown\nimported_at: 2026-12-10\n---\n\n# Hi\n",
    );
  });

  test("quotes values with colon or hash and flattens newlines", () => {
    const out = withSourceFrontmatter("body", { title: "A: B\n# C", source: 'https://x.test/a?b=1#f "q"', sourceKind: "html", importedAt: at });
    expect(out).toContain('title: "A: B # C"');
    expect(out).toContain('source: "https://x.test/a?b=1#f \\"q\\""');
    expect(out).toContain("source_kind: html");
  });

  test("replaces an existing block and omits empty title/source", () => {
    const old = "---\ntitle: Old\nsource: old\nimported_at: 2020-01-01\n---\n\nBody\n";
    const out = withSourceFrontmatter(old, { sourceKind: "text", importedAt: at });
    expect(out).toBe("---\nsource_kind: text\nimported_at: 2026-12-10\n---\n\nBody\n");
    expect(out.match(/---/g)?.length).toBe(2);
  });
});

describe("importPathFor", () => {
  const b = bytes("content");

  test("ASCII is lower-cased and spaces become single dashes", () => {
    expect(importPathFor("My Report  Final.PDF", b)).toBe("imports/my-report-final.md");
  });

  test("CJK letters are kept", () => {
    expect(importPathFor("季度 报告（终稿）.docx", b)).toBe("imports/季度-报告-终稿.md");
  });

  test("path separators and dots are removed", () => {
    expect(importPathFor("../../etc/passwd", b)).toBe("imports/passwd.md");
    expect(importPathFor("C:\\Users\\a\\v1.2.3 notes.txt", b)).toBe("imports/v1-2-3-notes.md");
    expect(importPathFor("..hidden..name..md", b)).toBe("imports/hidden-name.md");
  });

  test("empty or unusable names fall back to the content hash", () => {
    const hash = new Bun.CryptoHasher("sha256").update(b).digest("hex").slice(0, 8);
    expect(importPathFor(undefined, b)).toBe(`imports/document-${hash}.md`);
    expect(importPathFor("", b)).toBe(`imports/document-${hash}.md`);
    expect(importPathFor("***.txt", b)).toBe(`imports/document-${hash}.md`);
    expect(importPathFor("..", b)).toBe(`imports/document-${hash}.md`);
  });

  test("long names are capped at 80 characters before .md without a trailing dash", () => {
    const out = importPathFor(`${"a".repeat(79)} ${"b".repeat(30)}.txt`, b);
    expect(out).toBe(`imports/${"a".repeat(79)}.md`);
    expect(importPathFor("字".repeat(200), b)).toBe(`imports/${"字".repeat(80)}.md`);
  });
});
