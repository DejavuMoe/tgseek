/**
 * Writes `web-admin/src/components/icons.generated.ts` and `web-admin/src/lib/icons/kubai/SOURCE.json` from the
 * vendored line icons of `kubai-icons-static@0.28.2` (MIT, `web-admin/src/lib/icons/kubai/`).
 *
 * The console renders icons from data, never from markup: every vendored SVG is parsed, checked against a closed
 * list of elements, attributes and values, and turned into a tree of `[tag, attributes, children]` nodes that
 * `Icon.svelte` draws with plain elements (no `{@html}`, no inline style). The stroke attributes that every shape
 * repeats are hoisted onto the one `<svg>` of the component, and per-shape `stroke-width` is dropped so the
 * stylesheet sets the weight (`.ki` in `lib/styles.css`). Mask ids are emitted as short tokens (`m0`) that the
 * component scopes per instance, so two icons on one page never share a mask.
 *
 *   bun run web-admin/scripts/gen-icons.ts          # rewrite both files
 *   bun run web-admin/scripts/gen-icons.ts --check  # exit 1 when either file is stale or a vendored SVG changed
 *
 * To add an icon: copy `package/svg-line/<file>.svg` of the same package version into `svg-line/`, add a row to
 * `ICON_FILES`, run the generator and commit the three files.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const VENDOR_DIR = path.join(uiRoot, "src", "lib", "icons", "kubai");
export const SVG_DIR = path.join(VENDOR_DIR, "svg-line");
export const SOURCE_FILE = path.join(VENDOR_DIR, "SOURCE.json");
export const TARGET_FILE = path.join(uiRoot, "src", "components", "icons.generated.ts");

export const PACKAGE = {
  package: "kubai-icons-static",
  version: "0.28.2",
  license: "MIT",
  variant: "svg-line",
  tarballSha256: "765b9352bda3c637f0e8523156270494ee8ea3fdec9838dc9b46357807abe1d7",
  tarballShasum: "13d91fc39c738f2445b4c26d950e8b66f7342992",
} as const;

/** The console's icon names and the vendored `svg-line/<file>.svg` each one is drawn from. */
export const ICON_FILES: Readonly<Record<string, string>> = {
  activity: "activity",
  alert: "triangle-alert",
  "arrow-down": "arrow-down",
  "arrow-right": "arrow-right",
  book: "book",
  bot: "bot",
  box: "package",
  chart: "chart-bar",
  check: "check",
  chevron: "chevron-down",
  "chevron-down": "chevron-down",
  "chevron-right": "chevron-right",
  "chevron-up": "chevron-up",
  clock: "clock",
  copy: "copy",
  cpu: "cpu",
  download: "download",
  edit: "pencil",
  eye: "eye",
  file: "file",
  globe: "globe",
  grid: "grid",
  history: "history",
  hub: "network",
  inbox: "inbox",
  info: "info",
  key: "key",
  languages: "languages",
  layers: "layers",
  link: "link",
  loader: "loader-circle",
  lock: "lock",
  logout: "log-out",
  maximize: "maximize",
  menu: "menu",
  message: "message-square",
  minimize: "minimize",
  monitor: "monitor",
  moon: "moon",
  more: "more-horizontal",
  palette: "palette",
  pause: "pause",
  pin: "pin",
  play: "play",
  plug: "plug",
  plus: "plus",
  puzzle: "puzzle",
  qr: "qr-code",
  radio: "radio-tower",
  refresh: "rotate-cw",
  search: "search",
  send: "send",
  server: "server",
  settings: "settings",
  shield: "shield",
  sparkles: "sparkles",
  stop: "stop",
  store: "store",
  sun: "sun",
  terminal: "terminal",
  trash: "trash",
  upload: "upload",
  user: "user",
  users: "users",
  x: "x",
  zap: "zap",
};

export type Tag = "g" | "mask" | "path" | "rect" | "circle";
export type Attrs = Record<string, string>;
export type Node = [Tag, Attrs] | [Tag, Attrs, Node[]];

const TAGS = new Set<string>(["svg", "defs", "g", "mask", "path", "rect", "circle"]);
const ATTRS = new Set(["d", "x", "y", "width", "height", "rx", "cx", "cy", "r", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "id", "mask", "maskUnits"]);
/** What `Icon.svelte` writes for each element, after hoisting: an attribute outside this list would be lost, so it is refused. */
const RENDERED: Record<string, readonly string[]> = {
  path: ["d", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin"],
  rect: ["x", "y", "width", "height", "rx", "fill", "stroke", "stroke-width"],
  circle: ["cx", "cy", "r", "fill", "stroke", "stroke-width"],
  g: ["mask"],
  mask: ["id", "maskUnits", "x", "y", "width", "height"],
};
const NUMERIC = new Set(["d", "x", "y", "width", "height", "rx", "cx", "cy", "r", "stroke-width"]);
/** Paint values: `currentColor` follows the text colour; the black and white of a mask are named, never hex. */
const PAINT: Record<string, string> = { none: "none", currentColor: "currentColor", "#fff": "white", "#ffffff": "white", "#000": "black", "#000000": "black" };
/** What the component's `<svg>` sets once for every visible shape. */
const HOISTED: Attrs = { fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" };

/** Refuses anything an icon has no business carrying, before any parsing. */
export function unsafeReason(svg: string): string | null {
  if (/<script/i.test(svg)) return "a <script> element";
  if (/\son[a-z]+\s*=/i.test(svg)) return "an event handler attribute";
  if (/foreignObject/i.test(svg)) return "a <foreignObject> element";
  if (/<style|\sstyle\s*=/i.test(svg)) return "an inline style";
  if (/href\s*=|<!|<\?/i.test(svg)) return "a link, a doctype or a processing instruction";
  if (/https?:\/\/(?!www\.w3\.org\/2000\/svg")/i.test(svg)) return "an external URL";
  return null;
}

const round = (value: string) => value.replace(/-?\d*\.\d+(?:e-?\d+)?/gi, (n) => {
  const fixed = Number(Number(n).toFixed(3));
  return Object.is(fixed, -0) ? "0" : String(fixed);
});

/** Parses one vendored SVG into the nodes the component draws; throws on anything outside the closed lists. */
export function convert(file: string, svg: string): Node[] {
  const reason = unsafeReason(svg);
  if (reason) throw new Error(file + ": " + reason);
  const token = /<(\/?)([a-zA-Z]+)((?:\s+[a-zA-Z:-]+="[^"<>]*")*)\s*(\/?)>/g;
  type Open = { tag: string; attrs: Attrs; children: Node[] };
  const stack: Open[] = [];
  const ids = new Set<string>();
  const refs: string[] = [];
  let root: Open | null = null;
  let last = 0;
  for (const match of svg.trim().matchAll(token)) {
    if (svg.trim().slice(last, match.index).trim() !== "") throw new Error(file + ": text outside an element");
    last = match.index + match[0].length;
    const [, closing, tag, rawAttrs, selfClosing] = match as unknown as [string, string, string, string, string];
    if (!TAGS.has(tag)) throw new Error(file + ": element <" + tag + "> is not allowed");
    if (closing) {
      const open = stack.pop();
      if (!open || open.tag !== tag) throw new Error(file + ": unbalanced </" + tag + ">");
      finish(open);
      continue;
    }
    const attrs: Attrs = {};
    for (const [, key, value] of rawAttrs.matchAll(/([a-zA-Z:-]+)="([^"]*)"/g) as IterableIterator<[string, string, string]>) {
      if (key in attrs) throw new Error(file + ": repeated attribute " + key);
      attrs[key] = value;
    }
    const open: Open = { tag, attrs, children: [] };
    if (selfClosing) finish(open);
    else stack.push(open);
  }
  if (stack.length || !root || svg.trim().slice(last).trim() !== "") throw new Error(file + ": not one well-formed <svg>");

  function finish(open: Open) {
    const parent = stack.at(-1);
    if (open.tag === "svg") {
      if (parent || root) throw new Error(file + ": nested <svg>");
      const { viewBox, xmlns, width, height, fill, ...rest } = open.attrs;
      if (viewBox !== "0 0 24 24" || xmlns !== "http://www.w3.org/2000/svg" || width !== "24" || height !== "24" || fill !== "none" || Object.keys(rest).length) {
        throw new Error(file + ": unexpected root attributes");
      }
      root = open;
      return;
    }
    if (!parent) throw new Error(file + ": <" + open.tag + "> outside the root");
    if (open.tag === "defs") {
      if (parent.tag !== "svg" || Object.keys(open.attrs).length) throw new Error(file + ": unexpected <defs>");
      parent.children.push(...open.children);
      return;
    }
    const inMask = open.tag === "mask" || stack.some((item) => item.tag === "mask");
    const attrs: Attrs = {};
    for (const [key, raw] of Object.entries(open.attrs)) {
      if (!ATTRS.has(key)) throw new Error(file + ": attribute " + key + " is not allowed");
      let value = NUMERIC.has(key) ? round(raw) : raw;
      if (NUMERIC.has(key) && !/^[-\d.,\sMmLlHhVvCcSsQqTtAaZz]+$/.test(value)) throw new Error(file + ": bad value for " + key);
      if (key === "fill" || key === "stroke") {
        const paint = PAINT[raw];
        if (!paint) throw new Error(file + ": paint " + raw + " is not allowed");
        value = paint;
      }
      if (key === "stroke-linecap" || key === "stroke-linejoin") {
        const allowed = key === "stroke-linecap" ? ["round", "butt", "square"] : ["round", "miter", "bevel"];
        if (!allowed.includes(value)) {
          throw new Error(file + ": " + key + " " + value);
        }
      }
      if (key === "maskUnits" && value !== "userSpaceOnUse") throw new Error(file + ": maskUnits " + value);
      if (key === "id") {
        const id = /^l-(m\d+)$/.exec(value)?.[1];
        if (open.tag !== "mask" || !id || ids.has(id)) throw new Error(file + ": unrecognised id " + value);
        ids.add(id);
        value = id;
      }
      if (key === "mask") {
        const ref = /^url\(#l-(m\d+)\)$/.exec(value)?.[1];
        if (!ref) throw new Error(file + ": unrecognised mask reference " + value);
        refs.push(ref);
        value = ref;
      }
      attrs[key] = value;
    }
    if (open.tag === "mask" && !attrs.id) throw new Error(file + ": a <mask> without an id");
    if (!inMask) {
      // A visible shape: the hoisted values go, anything else stays (a dot filled with currentColor).
      for (const [key, value] of Object.entries(HOISTED)) {
        // A cap or join of its own (a flat bar end) stays; so does a filled dot.
        const own = (key === "fill" && attrs[key] === "currentColor") || key === "stroke-linecap" || key === "stroke-linejoin";
        if (key in attrs && attrs[key] !== value && !own) {
          throw new Error(file + ": " + key + "=" + attrs[key] + " on a visible shape");
        }
        if (attrs[key] === value) delete attrs[key];
      }
      if (open.tag !== "g" && !("stroke" in open.attrs)) attrs.stroke = "none";
    } else if (open.tag !== "g" && open.tag !== "mask" && !("stroke" in attrs)) {
      attrs.stroke = "none";
    }
    const lost = Object.keys(attrs).filter((key) => !RENDERED[open.tag]!.includes(key));
    if (lost.length) throw new Error(file + ": <" + open.tag + "> " + lost.join(", ") + " would not be drawn");
    if (open.children.length && open.tag !== "g" && open.tag !== "mask") throw new Error(file + ": <" + open.tag + "> with children");
    parent.children.push(open.children.length ? [open.tag as Tag, attrs, open.children] : [open.tag as Tag, attrs]);
  }

  for (const ref of refs) if (!ids.has(ref)) throw new Error(file + ": mask reference to a missing id " + ref);
  const nodes = (root as Open | null)?.children ?? [];
  if (!nodes.length) throw new Error(file + ": no shapes");
  return nodes;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const readSvg = (file: string) => readFileSync(path.join(SVG_DIR, file + ".svg"), "utf8").replace(/\r\n/g, "\n");

/** Both generated files, from the vendored SVGs and the table above. */
export function generate(): { source: string; module: string; icons: Record<string, Node[]> } {
  const files = [...new Set(Object.values(ICON_FILES))].sort();
  const vendored = readdirSync(SVG_DIR).filter((name) => name.endsWith(".svg")).map((name) => name.slice(0, -4)).sort();
  if (JSON.stringify(vendored) !== JSON.stringify(files)) {
    throw new Error("svg-line/ must hold exactly the mapped files: unmapped " + vendored.filter((f) => !files.includes(f)).join(", ") + "; missing " + files.filter((f) => !vendored.includes(f)).join(", "));
  }
  const converted = new Map(files.map((file) => [file, convert(file + ".svg", readSvg(file))]));
  const names = Object.keys(ICON_FILES).sort();
  const icons: Record<string, Node[]> = {};
  for (const name of names) icons[name] = converted.get(ICON_FILES[name]!)!;

  const source = JSON.stringify({
    ...PACKAGE,
    iconCount: names.length,
    fileCount: files.length,
    icons: Object.fromEntries(names.map((name) => [name, ICON_FILES[name]])),
    files: Object.fromEntries(files.map((file) => [file + ".svg", sha256(readSvg(file))])),
  }, null, 2) + "\n";

  const lines = [
    "// Generated by web-admin/scripts/gen-icons.ts from the vendored kubai-icons-static@" + PACKAGE.version + " line icons",
    "// (MIT, web-admin/src/lib/icons/kubai/LICENSE). Do not edit; run `bun run web-admin/scripts/gen-icons.ts`.",
    "// Each icon is a list of [tag, attributes, children?] nodes drawn by Icon.svelte. The <svg> of the component sets",
    "// fill none, stroke currentColor and round caps and joins; the stylesheet sets the stroke width (`.ki`).",
    "// `id` and `mask` hold mask tokens that the component scopes per instance.",
    "",
    "export type IconTag = " + ["g", "mask", "path", "rect", "circle"].map((tag) => JSON.stringify(tag)).join(" | ") + ";",
    "export type IconAttrs = Readonly<Partial<Record<" + [...ATTRS].map((attr) => JSON.stringify(attr)).join(" | ") + ", string>>>;",
    "export type IconNode = readonly [tag: IconTag, attrs: IconAttrs, children?: readonly IconNode[]];",
    "",
    "const DATA = {",
    ...names.map((name) => "  " + JSON.stringify(name) + ": " + JSON.stringify(icons[name]) + ","),
    "} satisfies Record<string, readonly IconNode[]>;",
    "",
    "export type IconName = keyof typeof DATA;",
    "export const ICONS: Readonly<Record<IconName, readonly IconNode[]>> = DATA;",
    "export const ICON_NAMES = Object.keys(DATA) as IconName[];",
    "",
  ];
  return { source, module: lines.join("\n"), icons };
}

if (import.meta.main) {
  const { source, module } = generate();
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").replace(/\r\n/g, "\n") : "");
  const stale = [[SOURCE_FILE, source], [TARGET_FILE, module]].filter(([file, next]) => read(file!) !== next);
  if (process.argv.includes("--check")) {
    if (stale.length) {
      console.error("stale: " + stale.map(([file]) => path.relative(uiRoot, file!)).join(", ") + ": run `bun run web-admin/scripts/gen-icons.ts`.");
      process.exit(1);
    }
    console.log("icons: up to date (" + Object.keys(ICON_FILES).length + " names)");
  } else {
    for (const [file, next] of stale) writeFileSync(file!, next!);
    console.log("icons: " + (stale.length ? stale.map(([file]) => path.relative(uiRoot, file!)).join(", ") + " updated" : "up to date"));
  }
}
