/**
 * Static rules for extension plugins (docs/plugin-sdk.md §4): plugin code
 * only talks to the bot through `@tgseek/sdk`. This keeps a plugin from
 * reaching into core modules, the host process, or the network directly.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SOURCE_EXT = /\.(ts|tsx|mts|js|mjs)$/;

/** Patterns that would let a plugin escape the SDK surface. */
const FORBIDDEN: Array<[RegExp, string]> = [
  [/\bimport\s*\(/, "dynamic import()"],
  [/\brequire\s*\(/, "require()"],
  [/\beval\s*\(/, "eval()"],
  [/\bnew\s+Function\b/, "new Function"],
  [/\bFunction\s*\(/, "Function()"],
  [/\bBun\s*\./, "Bun APIs"],
  [/\bprocess\s*\./, "process"],
  [/\bDeno\b/, "Deno"],
  [/\bglobalThis\b/, "globalThis"],
  [/\bfetch\s*\(/, "fetch() (use api.http / ctx.http)"],
  [/\bWebSocket\b/, "WebSocket"],
  [/\bXMLHttpRequest\b/, "XMLHttpRequest"],
  [/\bEventSource\b/, "EventSource"],
  [/\bWorker\s*\(/, "Worker"],
];

const IMPORT_RE = /(?:\bimport|\bexport)\s+(?:type\s+)?(?:[\w*${}\s,]+\s+from\s+)?["']([^"']+)["']/g;

/**
 * Removes comments. With `blankStrings`, the inside of '…' and "…" literals
 * becomes spaces too, so a URL such as "https://x/process" is not a hit.
 * Template literals are kept whole: `${…}` may hold code.
 */
function stripComments(source: string, blankStrings = false): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      const start = i++;
      while (i < source.length && source[i] !== c) i += source[i] === "\\" ? 2 : 1;
      const literal = source.slice(start, ++i);
      out += blankStrings && c !== "`" ? c + " ".repeat(Math.max(literal.length - 2, 0)) + c : literal;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Lists the rule violations of one plugin source file; `root` is the plugin's own directory. */
function lintPluginSource(source: string, file: string, root: string): string[] {
  const code = stripComments(source);
  const problems: string[] = [];
  for (const match of code.matchAll(IMPORT_RE)) {
    const spec = match[1]!;
    if (spec === "@tgseek/sdk") continue;
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const target = resolve(dirname(file), spec);
      if (target === root || target.startsWith(root + sep)) continue;
      problems.push(`imports ${spec} from outside its plugin directory`);
      continue;
    }
    problems.push(`imports ${spec} (only @tgseek/sdk is allowed)`);
  }
  const bare = stripComments(source, true);
  for (const [re, label] of FORBIDDEN) if (re.test(bare)) problems.push(`uses ${label}`);
  return problems;
}

function sourceFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return SOURCE_EXT.test(name) ? [path] : [];
  });
}

/** Each plugin's root: `plugins/<id>/` for its files, `plugins/` for the manifest itself. */
function pluginRoot(file: string, base: string): string {
  const [first] = relative(base, file).split(sep);
  return first && first !== relative(base, file) ? join(base, first) : base;
}

describe("extension plugin source rules", () => {
  const extensions = join(ROOT, "src", "plugins", "extensions");
  const bases = [extensions, join(ROOT, "examples", "plugins")];

  test("compiled plugin manifest and examples obey SDK source rules", () => {
    const files = bases.flatMap(sourceFiles);
    expect(files.length).toBeGreaterThan(1);
    const problems = bases.flatMap((base) =>
      sourceFiles(base).flatMap((file) =>
        lintPluginSource(readFileSync(file, "utf8"), file, pluginRoot(file, base)).map((p) => `${relative(ROOT, file)}: ${p}`),
      ),
    );
    const manifest = join(ROOT, "src", "plugins", "extensions.ts");
    expect([...problems, ...lintPluginSource(readFileSync(manifest, "utf8"), manifest, extensions)]).toEqual([]);
  });

  test("the checker catches escapes and ignores comments and strings", () => {
    const root = join(ROOT, "plugins", "demo");
    const file = join(root, "index.ts");
    const lint = (src: string) => lintPluginSource(src, file, root);

    expect(lint(`import { definePlugin } from "@tgseek/sdk";\nimport { helper } from "./lib/helper";`)).toEqual([]);
    expect(lint(`// fetch("x") and Bun.file are fine in comments\nconst url = "https://example.com/process.env";`)).toEqual([]);

    expect(lint(`import { openDatabase } from "../../src/db";`)).toEqual(["imports ../../src/db from outside its plugin directory"]);
    expect(lint(`import { readFileSync } from "node:fs";`)).toEqual(["imports node:fs (only @tgseek/sdk is allowed)"]);
    expect(lint(`import type { Context } from "cordis";`)).toEqual(["imports cordis (only @tgseek/sdk is allowed)"]);
    expect(lint(`export * from "zod";`)).toEqual(["imports zod (only @tgseek/sdk is allowed)"]);
    expect(lint(`import "../other/side-effect";`)).toEqual(["imports ../other/side-effect from outside its plugin directory"]);
    expect(lint(`const m = await import("./x");`)).toEqual(["uses dynamic import()"]);
    expect(lint(`await fetch("https://example.com");`)).toEqual(["uses fetch() (use api.http / ctx.http)"]);
    expect(lint(`const token = process.env.TOKEN;`)).toEqual(["uses process"]);
    expect(lint(`Bun.spawn(["sh"]);`)).toEqual(["uses Bun APIs"]);
    expect(lint(`const f = new Function("return 1");`)).toContain("uses new Function");
    expect(lint(`globalThis["fe" + "tch"]("x");`)).toEqual(["uses globalThis"]);
    expect(lint("const s = `${fetch(\"x\")}`;")).toContain("uses fetch() (use api.http / ctx.http)");
  });
});
