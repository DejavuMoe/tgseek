// v0.6.29: the console's icons are the vendored line set of kubai-icons-static@0.28.2 (MIT), drawn from generated
// data with plain SVG elements. These checks hold the vendored files, the generator, the component and the motion
// rules to what the console promises: no markup strings, no inline style, nothing fetched, masks scoped per icon.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { convert, generate, ICON_FILES, PACKAGE, SOURCE_FILE, SVG_DIR, TARGET_FILE, unsafeReason, VENDOR_DIR } from "../web-admin/scripts/gen-icons";
import { ICON_NAMES, ICONS, type IconNode } from "../web-admin/src/components/icons.generated";
import { scopeAttrs } from "../web-admin/src/components/icon-scope";
import { modelTags } from "../web-admin/src/views/models/capabilities";

const ROOT = join(import.meta.dir, "..");
const UI = join(ROOT, "web-admin", "src");
const read = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const svgFiles = readdirSync(SVG_DIR).filter((file) => file.endsWith(".svg")).sort();

function sources(dir = UI): [string, string][] {
  const out: [string, string][] = [];
  for (const file of new Bun.Glob("**/*.{svelte,ts,html,css}").scanSync({ cwd: dir })) out.push([file.replaceAll("\\", "/"), read(join(dir, file))]);
  return out;
}

function walk(nodes: readonly IconNode[], visit: (node: IconNode) => void) {
  for (const node of nodes) {
    visit(node);
    if (node[2]) walk(node[2], visit);
  }
}

describe("vendored kubai-icons-static line icons", () => {
  test("the generated module and SOURCE.json match the vendored SVGs byte for byte", () => {
    const { source, module } = generate();
    expect(read(TARGET_FILE)).toBe(module);
    expect(read(SOURCE_FILE)).toBe(source);
    const check = Bun.spawnSync([process.execPath, "run", join(ROOT, "web-admin", "scripts", "gen-icons.ts"), "--check"], { cwd: ROOT });
    expect(check.exitCode).toBe(0);
  });

  test("the MIT license ships beside the icons, and SOURCE.json names the package, its version and every file", () => {
    const license = read(join(VENDOR_DIR, "LICENSE"));
    expect(license).toStartWith("MIT License\n");
    expect(license).toContain("Copyright (c) 2026 Kubai087 and the Kubai Icons contributors");
    expect(license).toContain("Permission is hereby granted, free of charge");
    const source = JSON.parse(read(SOURCE_FILE));
    expect(source).toMatchObject({ package: "kubai-icons-static", version: "0.28.2", license: "MIT", variant: "svg-line" });
    expect(source.tarballSha256).toBe(PACKAGE.tarballSha256);
    expect(source.tarballSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(source.icons)).toHaveLength(Object.keys(ICON_FILES).length);
    expect(source.iconCount).toBe(66);
    expect(source.fileCount).toBe(svgFiles.length);
    expect(svgFiles).toHaveLength(65);
    expect(Object.keys(source.files).sort()).toEqual(svgFiles);
    for (const file of svgFiles) expect(source.files[file]).toBe(createHash("sha256").update(read(join(SVG_DIR, file))).digest("hex"));
    // Only the needed subset is vendored: every file is mapped by at least one icon name.
    expect(new Set(Object.values(ICON_FILES).map((name) => name + ".svg"))).toEqual(new Set(svgFiles));
  });

  test("every vendored SVG is clean: no script, handler, foreignObject, style or external URL", () => {
    for (const file of svgFiles) {
      const svg = read(join(SVG_DIR, file));
      expect(unsafeReason(svg)).toBeNull();
      expect(svg).not.toMatch(/<script|\son[a-z]+\s*=|foreignObject|<style|\sstyle\s*=|href\s*=/i);
      expect(svg.replaceAll('xmlns="http://www.w3.org/2000/svg"', "")).not.toMatch(/https?:/i);
      expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24"/);
    }
  });

  test("the generator refuses anything outside its closed lists", () => {
    const wrap = (body: string) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none">' + body + "</svg>";
    const path = '<path d="M1 1L2 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
    expect(convert("ok.svg", wrap(path))).toEqual([["path", { d: "M1 1L2 2" }]]);
    for (const [label, body] of [
      ["script", "<script>alert(1)</script>"],
      ["handler", '<path d="M1 1" onload="x()"/>'],
      ["foreignObject", "<foreignObject></foreignObject>"],
      ["style attribute", '<path d="M1 1" style="fill:red"/>'],
      ["style element", "<style>path{}</style>"],
      ["external URL", '<path d="M1 1" mask="url(https://example.com/m)"/>'],
      ["link", '<use href="#a"/>'],
      ["unknown element", '<image x="1"/>'],
      ["unknown id", '<defs><mask id="evil"><rect x="0" fill="#fff"/></mask></defs>'],
      ["dangling mask reference", '<g mask="url(#l-m3)">' + path + "</g>"],
      ["hex colour on a shape", '<path d="M1 1" fill="#123456"/>'],
      ["unknown attribute", '<path d="M1 1" transform="scale(2)"/>'],
      ["attribute the component would not draw", '<path d="M1 1" rx="2" stroke="currentColor"/>'],
    ] as const) {
      expect(() => convert(label + ".svg", wrap(body)), label).toThrow();
    }
  });

  test("every icon name has shapes, stroke weight comes from CSS, and mask ids are tokens", () => {
    expect(ICON_NAMES).toHaveLength(66);
    const masked: string[] = [];
    for (const name of ICON_NAMES) {
      const nodes = ICONS[name];
      expect(nodes.length, name).toBeGreaterThan(0);
      const ids = new Set<string>();
      const refs: string[] = [];
      let visible = 0;
      walk(nodes, (node) => {
        const [tag, attrs] = node;
        expect(["g", "mask", "path", "rect", "circle"]).toContain(tag);
        if (attrs.id !== undefined) { expect(attrs.id).toMatch(/^m\d+$/); ids.add(attrs.id); }
        if (attrs.mask !== undefined) { expect(attrs.mask).toMatch(/^m\d+$/); refs.push(attrs.mask); }
        for (const paint of [attrs.fill, attrs.stroke]) if (paint !== undefined) expect(["none", "currentColor", "white", "black"]).toContain(paint);
        if (tag === "path" && attrs.d) visible++;
      });
      // Visible shapes never carry a stroke width: `.ki` in the stylesheet sets it (masks keep their own gap width).
      for (const top of nodes) if (top[0] !== "mask") walk([top], (node) => expect(node[1]["stroke-width"], name).toBeUndefined());
      expect(visible, name).toBeGreaterThan(0);
      for (const ref of refs) expect(ids.has(ref), name + " " + ref).toBe(true);
      if (ids.size) masked.push(name);
    }
    expect(masked.sort()).toEqual(["copy", "users"]);
  });

  test("mask ids are scoped per instance, so two icons never share a mask", () => {
    const a = scopeAttrs({ id: "m0" }, "s1");
    const b = scopeAttrs({ id: "m0" }, "s2");
    expect(a.id).toBe("s1-m0");
    expect(b.id).toBe("s2-m0");
    expect(scopeAttrs({ mask: "m1" }, "s1").mask).toBe("url(#s1-m1)");
    const plain = { d: "M0 0" };
    expect(scopeAttrs(plain, "s1")).toBe(plain);
    // Two instances of every masked icon: no id repeats.
    const seen = new Set<string>();
    for (const uid of ["c1", "c2", "c3"]) {
      for (const name of ["copy", "users"] as const) {
        walk(ICONS[name], (node) => {
          const id = scopeAttrs(node[1], uid + name).id;
          if (id === undefined) return;
          expect(seen.has(id)).toBe(false);
          seen.add(id);
        });
      }
    }
    expect(seen.size).toBe(3 * (1 + 3));
  });
});

describe("Icon component", () => {
  const icon = read(join(UI, "components", "Icon.svelte"));

  test("draws with plain SVG elements and scopes masks with $props.id()", () => {
    expect(icon).toContain("$props.id()");
    // Explicit elements, never <svelte:element>: its generic attribute path brings style writes into the bundle.
    expect(icon).not.toContain("svelte:element");
    expect(icon).toMatch(/<path d=\{a\.d\}/);
    expect(icon).toContain('class="ki" data-icon={name}');
    expect(icon).toContain("scopeAttrs(n[1], uid)");
    expect(icon).not.toContain("{@html");
    expect(icon).not.toMatch(/\{\.\.\./);
    expect(icon).toContain('aria-hidden="true"');
    const svelte = JSON.parse(readFileSync(join(ROOT, "node_modules", "svelte", "package.json"), "utf8")).version as string;
    const [major, minor] = svelte.split(".").map(Number);
    expect(major! > 5 || (major === 5 && minor! >= 20)).toBe(true);
  });

  test("no source of the console writes markup strings", () => {
    for (const [file, source] of sources()) {
      expect(source, file).not.toContain("{@html");
      expect(source, file).not.toMatch(/\.(?:innerHTML|outerHTML)\b|insertAdjacentHTML/);
    }
  });

  test("every literal icon name in the console exists", () => {
    const names = new Set<string>(ICON_NAMES);
    let seen = 0;
    for (const [file, source] of sources()) {
      for (const tag of source.matchAll(/<Icon\b[^>]*?\bname=(?:"([^"]+)"|\{([^}]*)\})/g)) {
        // In an expression, only a value the name takes: a literal at the start or a branch of a ternary.
        const literals = tag[1] !== undefined ? [tag[1]] : [...tag[2]!.matchAll(/(?:^|(?<!\?)\?(?!\?)|:)\s*"([a-z-]+)"/g)].map((match) => match[1]!);
        for (const literal of literals) { seen++; expect(names.has(literal), file + ": " + literal).toBe(true); }
      }
      for (const match of source.matchAll(/\bicon(?:=|:\s*)"([a-z-]+)"/g)) { seen++; expect(names.has(match[1]!), file + ": " + match[1]).toBe(true); }
    }
    expect(seen).toBeGreaterThan(150);
  });

  test("the built bundle carries the icons without inline style or external URLs", () => {
    const assets = join(ROOT, "src", "web-admin", "assets.generated.ts");
    expect(existsSync(assets)).toBe(true);
    const text = readFileSync(assets, "utf8");
    const js = JSON.parse(/export const APP_JS: string = (".*");\n/.exec(text)![1]!) as string;
    expect(js).toContain("data-icon");
    expect(js).toContain("ki");
    expect(js).not.toMatch(/style=|\.style\b|cssText|setAttribute\(\s*["'`]style/);
    expect(js).not.toMatch(/insertAdjacentHTML/);
    expect(js).not.toMatch(/(?:src|href)=["'`]?(?:https?:)?\/\/|fetch\(\s*["'`]https?:/);
  });
});

describe("icon motion in the stylesheet", () => {
  const css = read(join(UI, "lib", "styles.css")).replace(/\/\*[\s\S]*?\*\//g, "");
  const block = (query: string) => {
    const start = css.indexOf("@media (" + query + ")");
    expect(start).toBeGreaterThanOrEqual(0);
    let depth = 0;
    for (let i = css.indexOf("{", start); i < css.length; i++) {
      if (css[i] === "{") depth++;
      if (css[i] === "}" && --depth === 0) return css.slice(start, i + 1);
    }
    return "";
  };

  test("stroke weight by size, motion only without the reduced-motion preference, hover gated to pointers", () => {
    expect(css).toMatch(/\.ki \{ stroke-width: 1\.75; \}/);
    expect(css).toMatch(/\.ki\[width="12"\], \.ki\[width="14"\] \{ stroke-width: 2; \}/);
    const moving = block("prefers-reduced-motion: no-preference");
    expect(moving).toContain("@media (hover: hover)");
    expect(moving).toMatch(/:hover \.ki \{ transform: var\(--ki-pose\); \}/);
    expect(moving).toMatch(/:focus-visible \.ki \{ transform: var\(--ki-pose\); \}/);
    expect(moving).toMatch(/:is\(:disabled, \[aria-disabled="true"\], \.spin\) \.ki \{ transform: none !important;/);
    for (const [icon, pose] of [["refresh", "rotate(180deg)"], ["plus", "rotate(90deg)"], ["moon", "rotate(-14deg) scale(1.06)"], ["search", "scale(1.12) translate(-1px, -1px)"]] as const) {
      expect(moving).toContain('[data-icon="' + icon + '"]');
      expect(moving).toContain(pose);
    }
    expect(moving).toContain("animation: ki-wiggle 360ms ease-out");
    expect(css).toMatch(/@keyframes ki-wiggle \{[^}]*rotate\(-8deg\)[^}]*\}[^}]*rotate\(8deg\)/);
    // Hover motion lives nowhere else.
    expect(css.replace(moving, "")).not.toContain("--ki-pose");
    expect(block("prefers-reduced-motion: reduce")).toMatch(/\.ki \{ transition: none; \}/);
  });
});

describe("multi-turn image editing on Gemini image models", () => {
  const image = (modelId: string, capabilities?: { multiTurnImage?: boolean }) => ({
    modelId, effectiveProtocol: "gemini", effective: { kind: "image" as const, vision: true }, capabilities,
  });

  test("shown by default for Gemini image models unless stated off", () => {
    expect(modelTags(image("gemini-3-pro-image"))).toContain("multiTurnImage");
    expect(modelTags(image("gemini-nano-banana-3"))).toContain("multiTurnImage");
    expect(modelTags(image("gemini-3-pro-image", { multiTurnImage: false }))).not.toContain("multiTurnImage");
    expect(modelTags({ ...image("gemini-3-pro-image"), effective: { kind: "image" as const, vision: true, multiTurnImage: false } })).not.toContain("multiTurnImage");
    // Not for a model that only draws, nor on another protocol, nor without a model name.
    expect(modelTags(image("imagen-5"))).not.toContain("multiTurnImage");
    expect(modelTags({ ...image("gemini-3-pro-image"), effectiveProtocol: "openai" })).not.toContain("multiTurnImage");
    expect(modelTags({ effectiveProtocol: "gemini", effective: { kind: "image" as const, vision: true } })).toEqual(["vision"]);
  });
});
