import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { localDate } from "../src/util/time";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { TurnTranscript } from "../src/agent/transcript";
import { OwnerDirectory } from "../src/auth";
import { OwnerPairing } from "../src/auth/pairing";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelManager } from "../src/channels/manager";
import { ChannelRegistry } from "../src/channels/registry";
import { ActionTokenStore } from "../src/format/action-tokens";
import { createKernel, definePlugin, PluginManager } from "../src/kernel";
import { Logger, registerSecret } from "../src/logger";
import { SandboxRunner } from "../src/sandbox/runner";
import { DEFAULT_PERSONA_LAYERS, personaFor } from "../src/llm/persona";
import { FallbackManager, parseModelList } from "../src/llm/fallback";
import { Playground } from "../src/llm/playground";
import { LlmRegistry } from "../src/llm/registry";
import { McpManager } from "../src/mcp/manager";
import { ConsolidationCoordinator } from "../src/memory/consolidator";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, MarketplaceService, OFFICIAL_SOURCE, PluginEngine, registerHostVirtualModules } from "../src/plugins";
import { JobScheduler } from "../src/scheduler/jobs";
import { JobRepairError } from "../src/scheduler/review";
import { ADMIN_ACTOR, scopeKeyOf } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { msg } from "../src/i18n";
import { ToolboxManager } from "../src/sandbox/toolbox";
import { RuntimeSettings } from "../src/settings";
import { SkillManager } from "../src/skills/manager";
import { ToolExecutor } from "../src/tools/executor";
import { ToolError } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { AdminConfigError, createPlaybookPreview, isLoopbackBind, WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { openLogStreams } from "../src/web-admin/agent-routes";
import { consumerPresence, maskProxyPassword } from "../src/web-admin/routes";
import { createEgressTester } from "../src/web/proxy-check";
import { ProxyRouter, type EgressRoute } from "../src/web/proxy-router";
import { GITHUB_SECURITY_WATCH_ID, githubSecurityWatch } from "./fixtures/plugins/github-watch/template";
import type { MarketplaceResponse, PluginPreview, PluginView } from "../web-admin/src/lib/types";
import { matchesCategory } from "../web-admin/src/views/extensions/category";
import { createToolExecutor } from "../src/tools";
import { FakeLlm, freshRepos, makePort, makeServices, toolCtx, groupScope, INSTANCE, OWNER_ID, PLATFORM, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";
import { ECHO_DRIVER, pluginPackage, sha256Of, VERSION_TOOL, type TestPackage } from "./plugin-bundles";
import { watchManager } from "./watch-fixture";

registerHostVirtualModules();

const sampleTemplate = {
  title: "Test", description: "Test", schemaVersion: 1, paramsSchema: z.object({}), stateSchema: z.object({}),
  collect: async () => ({ collected: {}, coverageGaps: [] }), render: () => ({ outcome: "skipped" as const, summary: "", nextState: {} }),
};

const ADMIN = { username: "admin", password: "correct horse battery" };
// Cheap Argon2id parameters: these tests exercise the console, not the cost of the hash.
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const config = { bind: "127.0.0.1", port: 0, trustProxyBind: false };
const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

/** A database whose admin account already finished the first-run setup. */
function fixture(overrides: Partial<WebAdminDeps> = {}) {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash: PASSWORD_HASH, bootstrapTokenHash: null, mustSetup: false });
  const runs: string[] = [];
  const cleared: string[] = [];
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const deps: WebAdminDeps = {
    repos, owners: new OwnerDirectory(repos.owners), secrets, playbooks,
    runtimeInfo: {
      startedAt: Date.now() - 10_000,
      channels: () => ({ ok: true, running: 1, total: 1, channels: [{ instanceId: INSTANCE, platform: PLATFORM, running: true }] }),
    },
    llm: {
      clearCooldown: (id) => { if (id) cleared.push(id); return 0; },
      cooldowns: () => [{ target: "gateway/chat", until: Date.now() + 10_000 }],
      listModels: async () => ["gpt-4o", "deepseek-chat"],
      probe: async (providerId, modelId) => ({
        providerId, modelId, ok: true,
        steps: [{ name: "basic_inference", ok: true, latencyMs: 12, detail: "private upstream response" }],
      }),
    },
    jobs: {
      update: async (id, patch) => repos.jobs.update(id, patch),
      nextRun: () => null,
      setEnabled: async (id, enabled) => (repos.jobs.setEnabled(id, enabled), repos.jobs.get(id)),
      runNow: (id) => { runs.push(id); return true; },
    },
    ...overrides,
  };
  return { deps, repos, runs, cleared };
}

function serve(deps: WebAdminDeps, settings = config) {
  const { adminAuth, adminSessions, settings: kv } = deps.repos as Repos;
  const server = new WebAdminServer(settings, deps, { adminAuth, adminSessions, settings: kv, keys: TEST_KEYS });
  server.start();
  disposers.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port;
  return { server, base };
}

function client(base: string) {
  let cookie = "";
  let csrf = "";
  async function call(path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) {
    return fetch(base + "/api/" + path, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }
  async function login(credentials: Record<string, string> = ADMIN, extra?: Record<string, string>) {
    const response = await call("auth/login", "POST", credentials, extra);
    if (response.ok) {
      cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      csrf = (await response.clone().json() as { csrfToken: string }).csrfToken;
    }
    return response;
  }
  return { call, login, get cookie() { return cookie; }, get csrf() { return csrf; } };
}

const chatOf = (chatId: string, title: string, chatType: "group" | "channel" | "private" = "group") =>
  ({ instanceId: INSTANCE, platform: PLATFORM, chatId, chatType, title });

describe("web admin startup and assets", () => {
  test("a non-loopback bind needs explicit permission; the listener starts and stops cleanly", async () => {
    const { deps } = fixture();
    for (const host of ["127.0.0.1", "::1", "localhost"]) expect(isLoopbackBind(host)).toBe(true);
    for (const host of ["0.0.0.0", "::", "127.0.0.1.example.org", "192.168.0.2"]) expect(isLoopbackBind(host)).toBe(false);
    const auth = { adminAuth: (deps.repos as Repos).adminAuth, adminSessions: (deps.repos as Repos).adminSessions, settings: (deps.repos as Repos).settings, keys: TEST_KEYS };
    expect(() => new WebAdminServer({ ...config, bind: "0.0.0.0" }, deps, auth).start()).toThrow(AdminConfigError);
    expect(() => new WebAdminServer({ ...config, bind: "0.0.0.0" }, deps, auth).start()).toThrow("ADMIN_WEB_TRUST_PROXY_BIND=true");
    const trusted = new WebAdminServer({ ...config, bind: "0.0.0.0", trustProxyBind: true }, deps, auth);
    trusted.start();
    expect(trusted.running).toBe(true);
    await trusted.stop();
    const { server, base } = serve(deps);
    expect(server.port).toBeGreaterThan(0);
    expect((await fetch(base)).status).toBe(200);
    await server.stop();
    expect(server.running).toBe(false);
    await expect(fetch(base)).rejects.toThrow();
  });

  test("assets are embedded and every response has the admin security headers", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    for (const [suffix, expected] of [["/", 200], ["/app.css", 200], ["/app.js", 200], ["/api/healthz", 200], ["/api/overview", 401], ["/missing", 404]] as const) {
      const response = await fetch(base + suffix);
      expect(response.status).toBe(expected);
      expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(response.headers.get("content-security-policy")).not.toContain("'unsafe-inline'");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      if (suffix === "/") {
        expect(text).toMatch(/<script type="module"[^>]*src="\/app\.js\?v=[0-9a-f]{8}"><\/script>/);
        // A hashed URL still resolves to the asset, so an upgrade busts stale browser and CDN caches.
        const hashed = /src="(\/app\.js\?v=[0-9a-f]{8})"/.exec(text)![1]!;
        expect((await fetch(base + hashed)).status).toBe(200);
        expect(text).toMatch(/<link rel="stylesheet"[^>]*href="\/app\.css\?v=[0-9a-f]{8}">/);
        expect(text).not.toContain("https://");
      }
      if (suffix === "/app.js") {
        // One self-contained bundle: no imports, chunks or eval-style code loading.
        expect(() => new Function(text)).not.toThrow();
        expect(text).not.toMatch(/\bimport\s*\(|\beval\(|new Function\(/);
      }
      if (suffix === "/app.css") expect(text).not.toMatch(/@import|url\(\s*["']?(?:https?:)?\/\//);
    }
  });

  test("the hub favicon is embedded and /favicon.ico never 404s", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const index = await (await fetch(base + "/")).text();
    expect(index).toMatch(/<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg">/);

    const svg = await fetch(base + "/favicon.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toContain("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("script-src 'self'");
    const body = await svg.text();
    expect(body).toStartWith("<svg");
    expect(body).not.toMatch(/<script|<style|style=|\son[a-z]+=|href=/);
    expect(body.replaceAll("http://www.w3.org/2000/svg", "")).not.toMatch(/https?:\/\//);

    const ico = await fetch(base + "/favicon.ico", { redirect: "manual" });
    expect(ico.status).toBe(301);
    expect(ico.headers.get("location")).toBe("/favicon.svg");
    expect(ico.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await fetch(base + "/favicon.ico")).status).toBe(200);
    expect((await fetch(base + "/favicon.ico", { method: "POST" })).status).toBe(404);
  });

  test("assets ship real UTF-8 Chinese text and never literal \\uXXXX escapes", async () => {
    // Regression (v0.2.1): String.raw templates + `bun build --compile` served "登录…" verbatim.
    const { deps } = fixture();
    const { base } = serve(deps);
    const literalEscape = /\\u[0-9a-fA-F]{4}/;
    const bodies: Record<string, string> = {};
    for (const path of ["/", "/index.html", "/app.css", "/app.js"]) {
      const response = await fetch(base + path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("charset=utf-8");
      bodies[path] = new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
      expect(bodies[path]).not.toMatch(literalEscape);
    }
    expect(bodies["/"]).toBe(bodies["/index.html"]!);
    expect(bodies["/"]).toContain("<title>tgseek 管理后台</title>");
    expect(bodies["/app.js"]).toContain("登录管理后台");
    expect(bodies["/app.js"]).toContain("模型分工");
    expect(bodies["/app.js"]).toContain("凭据保险箱");
    // The first-run setup screens ship in the same bundle.
    expect(bodies["/app.js"]).toContain("ADMIN_AUTH_TOKEN");
    // Strict CSP (style-src 'self'): no inline <style>, style attributes, or inline scripts.
    expect(bodies["/"]).not.toMatch(/<style|style=|<script>|<script(?![^>]*\bsrc=)[^>]*>/);
    expect(bodies["/app.js"]).not.toMatch(/style=|\.style\b|cssText|setAttribute\(\s*["'`]style/);
    // Zero external resources: URLs may only appear as plain text (placeholders, docs links), never be loaded.
    expect(bodies["/app.js"]).not.toMatch(/(?:src|href)=["'`]?(?:https?:)?\/\/|fetch\(\s*["'`]https?:/);
    for (const file of ["ui.ts", "assets.generated.ts"]) {
      const source = await Bun.file(new URL("../src/web-admin/" + file, import.meta.url)).text();
      expect(source).not.toMatch(/String\.raw\s*`/);
    }
  });

  test("Svelte sources stay XSS-safe and CSP-clean", async () => {
    const glob = new Bun.Glob("**/*.{svelte,ts,html}");
    const root = new URL("../web-admin/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    let files = 0;
    for await (const file of glob.scan({ cwd: root + "src" })) {
      const source = await Bun.file(root + "src/" + file).text();
      files++;
      expect(source).not.toContain("{@html");
      expect(source).not.toMatch(/\sstyle=|\s(?:style|transition|in|out|animate):[A-Za-z_$]/);
      expect(source).not.toMatch(/(?:src|href)=["']?https?:/);
      // One custom Select, Checkbox and FilePicker for the whole console: no OS-drawn dropdowns, checkboxes, radios or file inputs.
      expect(source).not.toMatch(/<(?:select|option|datalist)[\s/>]|\btype\s*=\s*(?:\{\s*)?["']?(?:checkbox|radio)(?=["'\s/>}])/);
      if (!file.endsWith("FilePicker.svelte")) expect(source).not.toMatch(/type=["']file["']/);
      else expect(source).toMatch(/class="[^"]*\bsr-only\b[^"]*"[^>]*type="file"|type="file"[^>]*class="[^"]*\bsr-only\b[^"]*"/);
    }
    expect(files).toBeGreaterThan(10);
  });

  // The rules of the design system (web-admin/src/lib/styles.css). Each one is a property of the console's sources
  // that a later change could quietly undo, so it is checked on every file under web-admin/src: the stylesheet, the
  // shell, the primitives and every view.
  describe("design system", () => {
    const root = new URL("../web-admin/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    const stylesheet = async () => (await Bun.file(root + "src/lib/styles.css").text()).replace(/\/\*[\s\S]*?\*\//g, "");
    /** Every Svelte, TypeScript and CSS file of the console as written, comments included; paths use `/`. */
    const allSources = async () => {
      const sources: [string, string][] = [];
      for await (const file of new Bun.Glob("**/*.{svelte,ts,css,html}").scan({ cwd: root + "src" })) sources.push([file.replaceAll("\\", "/"), await Bun.file(root + "src/" + file).text()]);
      return sources.sort(([a], [b]) => a.localeCompare(b));
    };
    /** The global stylesheet first, then the scoped `<style>` block of every component and view; comments removed. */
    const styleSources = async () => {
      const sources: [string, string][] = [["lib/styles.css", await stylesheet()]];
      for (const [file, source] of await allSources()) {
        if (file.endsWith(".css") && file !== "lib/styles.css") sources.push([file, source.replace(/\/\*[\s\S]*?\*\//g, "")]);
        if (!/\.(svelte|html)$/.test(file)) continue;
        for (const block of source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) sources.push([file, block[1]!.replace(/\/\*[\s\S]*?\*\//g, "")]);
      }
      return sources;
    };
    /** What a file holds besides CSS: markup and script. The stylesheet has none. */
    const outsideStyles = (file: string, source: string) => file.endsWith(".css") ? "" : source.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");

    test("the checks read every file of the console", async () => {
      const files = (await allSources()).map(([file]) => file);
      expect(files).toContain("lib/styles.css");
      expect(files).toContain("App.svelte");
      expect(files).toContain("views/labels.ts");
      for (const area of ["components", "lib/i18n", "views", "views/agent", "views/automation", "views/channels", "views/extensions", "views/models", "views/system"]) {
        expect(files.filter((file) => file.startsWith(area + "/") && !file.slice(area.length + 1).includes("/")).length).toBeGreaterThan(0);
      }
      expect(files.length).toBeGreaterThan(150);
      // Scoped styles of views are read too, not only those of the primitives.
      expect((await styleSources()).some(([file]) => file.startsWith("views/"))).toBe(true);
    });

    test("type has three sizes", async () => {
      const allowed = new Set(["var(--text-sm)", "var(--text)", "var(--text-lg)", "inherit"]);
      let seen = 0;
      for (const [file, css] of await styleSources()) {
        for (const match of css.matchAll(/(?<![\w-])font-size\s*:\s*([^;}]+)/gi)) {
          seen++;
          if (!allowed.has(match[1]!.trim())) throw new Error(file + ": font-size " + match[1]!.trim() + " is not one of the three type sizes");
        }
        // The shorthand may not smuggle in a fourth size.
        for (const match of css.matchAll(/(?<![\w-])font\s*:\s*([^;}]+)/gi)) {
          if (match[1]!.trim() !== "inherit" && !/^(?:\d+\s+)?var\(--text(?:-sm|-lg)?\)(?=[\s/])/.test(match[1]!)) throw new Error(file + ": font shorthand outside the type scale: " + match[1]!.trim());
        }
      }
      expect(seen).toBeGreaterThan(100);
      // Nor may script or markup set a size of its own (an SVG attribute, a style written from code).
      for (const [file, source] of await allSources()) {
        const stray = outsideStyles(file, source).match(/\bfont-size\s*[:=]|\bfontSize\b/);
        if (stray) throw new Error(file + ": a type size set outside a stylesheet: " + stray[0]);
      }
      const css = await stylesheet();
      expect(css).toMatch(/--text-sm:\s*12px;/);
      expect(css).toMatch(/--text:\s*14px;/);
      expect(css).toMatch(/--text-lg:\s*20px;/);
    });

    test("every edge is a border, never a box-shadow ring", async () => {
      for (const [file, css] of await styleSources()) {
        for (const match of css.matchAll(/(?:box-shadow|--shadow-[\w-]+)\s*:\s*([^;}]+)/gi)) {
          // Any spread, any layer: a ring is `0 0 0 <width>` however wide, alone or inside a stack of shadows.
          if (/(?:^|[\s,])(?:0(?:px)?\s+){3}(?:[\d.]+[a-z]+|(?:var|calc)\()/i.test(match[1]!)) throw new Error(file + ": a ring drawn with box-shadow: " + match[1]!.trim());
        }
      }
      expect(await stylesheet()).toMatch(/--hairline:\s*0\.5px;/);
    });

    test("motion never overshoots and the retired tokens stay gone", async () => {
      // Retired names may not come back anywhere: not in a style, not in a class list, not in a string a script builds.
      for (const [file, text] of await allSources()) {
        for (const token of ["--spring", "--ease", "--fg-3", "--fg-4", "--fg-inverse", "--r-xl", "--r-menu-item", "--r-md"]) {
          if (new RegExp(token + "(?![\\w-])").test(text)) throw new Error(file + ": retired token " + token);
        }
        // The class aliases that went with them: `fg-3` (now `fg-2`) and `danger-fg` on a button (now `danger`).
        if (/(?<![\w-])fg-[34](?![\w-])/.test(text)) throw new Error(file + ": retired class fg-3 / fg-4");
        const button = text.match(/class="[^"]*\bbtn\b[^"]*\bdanger-fg\b[^"]*"|class="[^"]*\bdanger-fg\b[^"]*\bbtn\b[^"]*"|\.btn[.\w-]*\.danger-fg|\.btn\b[^{};]*:is\([^)]*\.danger-fg/);
        if (button) throw new Error(file + ": danger-fg on a button: " + button[0]);
      }
      for (const [file, css] of await styleSources()) {
        // Linear progress and the reduced-motion spinner are the exceptions to ease-out.
        const timed = css.replace(/animation:\s*busy 1\.2s ease-in-out infinite;|(?:tabs-fade|appear 0s|spin 0\.8s|countdown 6s|transform 0\.9s|visibility 0s) linear\b/g, "");
        const stray = timed.match(/(?<![\w-])(?:ease-in(?:-out)?|ease|step-start|step-end|linear)(?![\w-])|steps\(/);
        if (stray) throw new Error(file + ": a timing function other than ease-out: " + stray[0]);
        for (const match of css.matchAll(/cubic-bezier\(([^)]*)\)/g)) {
          const values = match[1]!.split(",").map((value) => Number(value.trim()));
          if (values.length !== 4 || values.some((value) => !Number.isFinite(value) || value > 1 || value < 0)) throw new Error(file + ": an easing that overshoots: " + match[0]);
        }
      }
    });

    test("reduced motion stops travel and replaces the rotating spinner", async () => {
      const css = await stylesheet();
      for (const token of ["fade", "fast", "move", "exit"]) expect(css).toMatch(new RegExp("--t-" + token + ":\\s*\\d+ms ease-out;"));
      const reduced = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] ?? "";
      expect(reduced).toMatch(/\.spin\s*\{\s*animation:\s*busy 1\.2s ease-in-out infinite;\s*\}/);
      expect(css).toMatch(/@keyframes busy\s*\{\s*50%\s*\{\s*opacity:\s*[\d.]+;\s*\}\s*\}/);
      const stopped = new Set<string>();
      for (const [, selectors, prop] of reduced.matchAll(/([^{}]+)\{\s*(animation|transition):\s*none;\s*\}/g)) {
        for (const selector of selectors!.split(",")) stopped.add(prop + " " + selector.trim());
      }
      for (const [file, source] of await styleSources()) {
        for (const [, selectors, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
          for (const [, prop, value] of body!.matchAll(/\b(animation|transition)\s*:\s*([^;}]+)/g)) {
            // Feedback that must stay visible, even with reduced motion.
            if (/^(?:none$|(?:tabs-fade|countdown|appear)\s)/.test(value!)) continue;
            if (selectors!.trim() === ".spin" && /^(?:spin|busy)\s/.test(value!)) continue;
            for (const selector of selectors!.split(",")) {
              if (selector.trim().startsWith(".btn.hold")) continue;
              const rule = prop + " " + selector.trim();
              if (!stopped.has(rule)) throw new Error(file + ": missing reduced-motion override for " + rule);
            }
          }
        }
      }
    });

    test("colours come from the token block", async () => {
      const css = await stylesheet();
      const start = css.indexOf(":root {");
      const end = css.indexOf("\n}", start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      // Outside the token block a literal colour is allowed in one place: the alpha mask of a scrolling tab row.
      const rules = (css.slice(0, start) + css.slice(end + 2)).split("\n").filter((line) => !line.includes("mask-image")).join("\n");
      // Only declaration values are read: an id selector such as `#abc` or an svg reference `url(#add)` is not a colour.
      const values = (source: string) => source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/[^{};]*\{/g, ";")
        .replace(/url\([^)]*\)/g, "url()")
        .split(/[;}]/)
        .map((declaration) => declaration.slice(declaration.indexOf(":") + 1))
        .join("\n");
      const literal = /#[0-9a-fA-F]+(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\(/;
      expect(values(rules).match(literal)?.[0]).toBeUndefined();
      for (const [file, scoped] of (await styleSources()).slice(1)) {
        if (literal.test(values(scoped))) throw new Error(file + ": a literal colour in a scoped style: " + values(scoped).match(literal)![0]);
      }
      // Markup and script carry no colour either: a fill, a stroke or a value handed to a style comes from a token.
      // (Icon.svelte holds path data only; its strokes are `currentColor`.) A hex colour is 3, 4, 6 or 8 digits.
      const written = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|hwb)\(/;
      for (const [file, source] of await allSources()) {
        const stray = outsideStyles(file, source).match(written);
        if (stray) throw new Error(file + ": a literal colour outside the token block: " + stray[0]);
      }
      // The scales are copied in, not loaded: all twelve steps of every scale, each a light-dark() pair.
      const tokens = css.slice(start, end);
      // Every scale line is two real hex colours (3, 6 or 8 digits): no seven-digit typo, no named colour.
      const hex = "#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})";
      const pair = new RegExp("^\\s*--(?:slate-a|slate|blue|jade|violet|amber|crimson|grass|red)-?\\d+: light-dark\\(" + hex + ", " + hex + "\\);$");
      let scaleLines = 0;
      for (const line of tokens.split("\n")) {
        if (!/^\s*--(?:slate-a|slate|blue|jade|violet|amber|crimson|grass|red)-?\d+:/.test(line)) continue;
        scaleLines++;
        if (!pair.test(line)) throw new Error("a scale token that is not a pair of hex colours: " + line.trim());
      }
      expect(scaleLines).toBe(9 * 12);
      for (const scale of ["slate", "slate-a", "blue", "jade", "violet", "amber", "crimson", "grass", "red"]) {
        for (let step = 1; step <= 12; step++) expect(tokens).toMatch(new RegExp("--" + scale + (scale === "slate-a" ? "" : "-") + step + ": light-dark\\(" + hex + ", " + hex + "\\);"));
      }
      for (const accent of ["emerald", "violet", "amber", "rose", "slate"]) expect(css).toContain(':root[data-accent="' + accent + '"]');
    });

    test("facts are parted by space, not by a middle dot", async () => {
      // Everywhere: markup, the texts of both languages, labels built in script, generated content in a style.
      const dot = String.fromCharCode(0xb7);
      let files = 0;
      for (const [file, source] of await allSources()) {
        files++;
        if (source.includes(dot)) throw new Error(file + ": a middle dot between facts");
      }
      expect(files).toBeGreaterThan(150);
    });
  });
});

describe("web admin sessions", () => {
  test("login, signed session, CSRF, and logout revocation", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const browser = client(base);
    expect(await (await browser.call("auth/me")).json()).toEqual({ authenticated: false, setupRequired: false });
    const login = await browser.login(ADMIN, { "x-forwarded-proto": "https" });
    const cookie = login.headers.get("set-cookie")!;
    expect(login.status).toBe(200);
    expect(cookie).toContain("HttpOnly; SameSite=Strict; Path=/; Max-Age=43200; Secure");
    expect(await (await browser.call("auth/me")).json()).toEqual({
      authenticated: true, scope: "admin", csrfToken: browser.csrf, setupRequired: false,
      username: ADMIN.username, totpEnabled: false, recoveryCodesLeft: 0,
    });
    const [payload, signature] = browser.cookie.split(".");
    const tampered = payload + "." + (signature![0] === "A" ? "B" : "A") + signature!.slice(1);
    expect((await browser.call("overview", "GET", undefined, { cookie: tampered })).status).toBe(401);
    const otherSession = client(base);
    await otherSession.login();
    const body = { ownerPrefs: "测试偏好" };
    expect((await browser.call("agent/persona", "PUT", body, { "x-csrf-token": "" })).status).toBe(403);
    expect((await browser.call("agent/persona", "PUT", body, { "x-csrf-token": otherSession.csrf })).status).toBe(403);
    expect((await browser.call("agent/persona", "PUT", body)).status).toBe(200);
    const logout = await browser.call("auth/logout", "POST");
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await browser.call("overview")).status).toBe(401);
    expect((await otherSession.call("overview")).status).toBe(200);
  });

  test("wrong credentials are rejected without saying which part was wrong", async () => {
    const { deps } = fixture();
    const browser = client(serve(deps).base);
    const wrongUser = await browser.login({ username: "root", password: ADMIN.password });
    const wrongPassword = await browser.login({ username: ADMIN.username, password: "not the password" });
    expect(wrongUser.status).toBe(401);
    expect(wrongPassword.status).toBe(401);
    expect(await wrongUser.json()).toEqual(await wrongPassword.json());
    expect((await browser.login({ username: ADMIN.username })).status).toBe(400);
    // The setup token is worthless once the account exists.
    expect((await browser.login({ token: "anything" })).status).toBe(400);
    expect((await browser.login()).status).toBe(200);
  });

  test("the fifth failure locks the client even when forwarding headers vary", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const browser = client(base);
    for (let n = 0; n < 5; n++) {
      const response = await browser.login({ username: ADMIN.username, password: "wrong-" + n }, { "x-forwarded-for": "192.0.2." + n });
      expect(response.status).toBe(n < 4 ? 401 : 429);
    }
    const locked = await browser.login();
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(890);
    expect(await locked.json()).toMatchObject({ retryAfterSec: expect.any(Number), code: "TOO_MANY_ATTEMPTS" });
  });
});

describe("web admin management API", () => {
  test("overview uses real counts, channel health and per-model usage", async () => {
    const { deps, repos } = fixture();
    repos.usage.record({ slot: "chat", providerId: "gateway", modelId: "model", inputTokens: 45, outputTokens: 2, latencyMs: 310 });
    const browser = client(serve(deps).base);
    await browser.login();
    const data = await (await browser.call("overview")).json();
    expect(data).toMatchObject({
      uptimeSec: expect.any(Number), counts: { memories: 0, channels: 0, owners: 1 },
      channels: { ok: true, running: 1, total: 1, channels: [{ instanceId: INSTANCE, running: true }] },
      usage24h: { calls: 1, inputTokens: 45 }, usage7d: { byModel: [{ providerId: "gateway", modelId: "model" }] },
    });
    // One point for each of the last 30 local days, today last (DU-99).
    expect(data.usageTrend).toHaveLength(30);
    expect(data.usageTrend.at(-1)).toMatchObject({ date: localDate(Date.now(), deps.timeZone ?? "UTC"), calls: 1, tokens: 47, latencyMs: 310 });
    expect(data.usageTrend.slice(0, -1).every((p: { calls: number }) => p.calls === 0)).toBe(true);
  });

  test("overview: days in the service's zone, failures by model and purpose with classes, profiles and global named (DU-99)", async () => {
    const { deps, repos } = fixture();
    const zone = "Asia/Kolkata";
    deps.timeZone = zone;
    const now = Date.now();
    const base = { slot: "chat", providerId: "gateway", modelId: "model", purpose: "compaction", createdAt: now - 60_000 };
    repos.usage.record({ ...base, ok: false, errorClass: "timeout" });
    repos.usage.record({ ...base, ok: false, errorClass: "timeout", createdAt: now - 30_000 });
    repos.usage.record({ ...base, ok: false, errorClass: "rate-limit", createdAt: now - 20_000 });
    repos.usage.record({ ...base, inputTokens: 5 });
    repos.usage.record({ ...base, purpose: "chat", scopeKey: "global", inputTokens: 3 });
    repos.usage.record({ ...base, purpose: "chat", scopeKey: `${INSTANCE}:user:42`, inputTokens: 3 });
    const browser = client(serve(deps).base);
    await browser.login();
    const data = await (await browser.call("overview")).json();
    expect(data.timeZone).toBe(zone);
    expect(data.usageTrend.at(-1).date).toBe(localDate(now, zone));
    expect(data.usageFailures24h).toEqual([{
      providerId: "gateway", modelId: "model", purpose: "compaction", calls: 4, failures: 3,
      lastAt: now - 20_000, lastClass: "rate-limit", byClass: { timeout: 2, "rate-limit": 1 },
    }]);
    const kinds = Object.fromEntries(data.usageByChat.map((row: { scopeKey: string; scopeKind: string; title: string }) => [row.scopeKey, [row.scopeKind, row.title]]));
    expect(kinds.global).toEqual(["global", ""]);
    expect(kinds[`${INSTANCE}:user:42`]).toEqual(["profile", "42"]);
  });

  test("the fallback model can be configured, pinned, disabled and refreshed from the console", async () => {
    const { deps, repos } = fixture();
    let probeOk = true;
    const manager = new FallbackManager({
      repos, log: silentLog, notifyOwner: async () => {},
      llm: {
        listModelInfo: async () => [],
        probe: async (providerId, modelId) => ({ providerId, modelId, ok: probeOk, steps: [{ name: "basic_inference", ok: probeOk, latencyMs: 1, detail: probeOk ? "fine" : "boom" }] }),
      },
    });
    const browser = client(serve({ ...deps, fallback: manager }).base);
    await browser.login();
    repos.providers.upsert({ id: "gateway", protocol: "openai", baseUrl: "https://example.test/v1", apiKey: "k", extraHeaders: {}, enabled: true });
    repos.providers.upsert({ id: "dormant", protocol: "openai", baseUrl: "https://example.test/v1", apiKey: "k", extraHeaders: {}, enabled: false });
    const put = (body: unknown) => browser.call("llm/fallback", "PUT", body);

    const manual = await put({ mode: "manual", providerId: "gateway", modelId: "gpt-4o" });
    expect(manual.status).toBe(200);
    expect(await manual.json()).toMatchObject({ fallback: { mode: "manual", providerId: "gateway", modelId: "gpt-4o", backups: [{ providerId: "gateway", modelId: "gpt-4o" }] } });
    expect(manager.status()).toMatchObject({ mode: "manual", modelId: "gpt-4o" });

    expect((await put({ mode: "manual", providerId: "missing", modelId: "gpt-4o" })).status).toBe(404);
    expect((await put({ mode: "manual", providerId: "dormant", modelId: "gpt-4o" })).status).toBe(400);
    expect((await put({ mode: "manual", providerId: "gateway" })).status).toBe(400);
    probeOk = false;
    expect((await put({ mode: "manual", providerId: "gateway", modelId: "other" })).status).toBe(400);
    expect(manager.status().modelId).toBe("gpt-4o");
    probeOk = true;

    // An ordered chain: new models are probed, pinned ones are not; a failing probe names the model.
    const chainOf = (...ids: string[]) => ids.map((modelId) => ({ providerId: "gateway", modelId }));
    const chain = await put({ mode: "manual", chain: chainOf("gpt-4o", "mini", "nano") });
    expect(chain.status).toBe(200);
    expect(await chain.json()).toMatchObject({ fallback: { mode: "manual", modelId: "gpt-4o", backups: chainOf("gpt-4o", "mini", "nano") } });
    probeOk = false;
    expect((await put({ mode: "manual", chain: chainOf("nano", "gpt-4o") })).status).toBe(200);
    expect(manager.status().backups.map((backup) => backup.modelId)).toEqual(["nano", "gpt-4o"]);
    const refused = await put({ mode: "manual", chain: chainOf("nano", "gpt-4o", "turbo") });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain("gateway/turbo");
    expect(manager.status().backups.map((backup) => backup.modelId)).toEqual(["nano", "gpt-4o"]);
    probeOk = true;
    expect((await put({ mode: "manual", chain: chainOf("a", "b", "c", "d", "e", "f") })).status).toBe(400);
    expect((await put({ mode: "manual", chain: chainOf("a", "a") })).status).toBe(400);
    expect((await put({ mode: "manual", chain: [] })).status).toBe(400);
    expect((await put({ mode: "manual", chain: [{ providerId: "dormant", modelId: "a" }] })).status).toBe(400);
    expect((await put({ mode: "manual", chain: [{ providerId: "missing", modelId: "a" }] })).status).toBe(404);
    expect(manager.status().backups.map((backup) => backup.modelId)).toEqual(["nano", "gpt-4o"]);

    const auto = await put({ mode: "auto", allowTraining: false });
    expect(auto.status).toBe(200);
    expect(await auto.json()).toMatchObject({ fallback: { mode: "auto", allowTraining: false } });

    const off = await put({ mode: "off" });
    expect(await off.json()).toMatchObject({ fallback: { mode: "off" } });
    expect(manager.status().mode).toBe("off");

    expect((await put({ mode: "sideways" })).status).toBe(400);
    const refresh = await browser.call("llm/fallback/refresh", "POST", {});
    expect(refresh.status).toBe(200);
    expect(await refresh.json()).toMatchObject({ fallback: { mode: "off", refreshing: true } });
  });

  test("every slot but chat can be cleared, and the providers payload names the slot answering for each text slot", async () => {
    const { deps, repos } = fixture();
    const registry = new LlmRegistry(repos, silentLog);
    deps.llm = { ...deps.llm, servingSlot: (slot) => registry.servingSlot(slot) };
    const browser = client(serve(deps).base);
    await browser.login();
    expect((await browser.call("providers", "POST", { id: "gateway", protocol: "openai", baseUrl: "https://example.test/v1", apiKey: "sk-slot-console-0001" })).status).toBe(200);
    const model = { providerId: "gateway", modelId: "gpt-4o", temperature: 0.5, maxTokens: 2048, timeoutMs: 30_000 };
    const serving = async () => (await (await browser.call("providers")).json() as { serving: Record<string, string | null> }).serving;

    // Nothing assigned: nothing answers.
    expect(await serving()).toEqual({ chat: null, guard: null, digest: null, planner: null, fast: null, agent: null });
    expect((await browser.call("slots/chat", "PUT", model)).status).toBe(200);
    expect((await browser.call("slots/fast", "PUT", { ...model, modelId: "gpt-4o-mini" })).status).toBe(200);
    expect(await serving()).toEqual({ chat: "chat", guard: null, digest: "chat", planner: "chat", fast: "fast", agent: "chat" });

    expect(await (await browser.call("slots/fast", "DELETE")).json()).toEqual({ cleared: true });
    expect(repos.providers.getSlot("fast")).toBeNull();
    expect((await serving()).fast).toBe("chat");
    expect(await (await browser.call("slots/fast", "DELETE")).json()).toEqual({ cleared: false });

    // The chat slot is the one every chain ends in; it can be reassigned, never emptied.
    expect((await browser.call("slots/chat", "DELETE")).status).toBe(400);
    expect(repos.providers.getSlot("chat")).not.toBeNull();
    expect((await browser.call("slots/nonsense", "DELETE")).status).toBe(400);
  });

  test("masked keys round-trip in order and stale masks never replace saved keys", async () => {
    const { deps, repos } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const provider = { id: "rotation", protocol: "openai", baseUrl: "https://example.test/v1" };
    const send = (apiKeys: string[], apiKey?: string) => browser.call("providers", "POST", { ...provider, apiKeys, apiKey });
    const keys = ["same-first-match", "same-other-match", "short-a", "short-b"];
    const saved = await (await send(keys, "main")).json() as { apiKeys: string[]; apiKey: string; apiKeyRefs: string[] };
    expect(saved.apiKeys).toEqual(["same…atch", "same…atch", "••••", "••••"]);
    expect((await send(saved.apiKeys, saved.apiKey)).status).toBe(200);
    for (const bad of [["fake…mask"], [...saved.apiKeys, "••••"]]) {
      const reply = await send(bad);
      expect(reply.status).toBe(400);
      expect(await reply.text()).toContain("INVALID_INPUT");
    }
    expect(repos.providers.get(provider.id)?.apiKeys).toEqual(keys);
    expect((await send([saved.apiKeys[0]!])).status).toBe(400);
    expect((await browser.call("providers", "POST", {
      ...provider, apiKeys: [saved.apiKeys[1], saved.apiKeys[3]], apiKeyRefs: [saved.apiKeyRefs[1], saved.apiKeyRefs[3]],
    })).status).toBe(200);
    expect(repos.providers.get(provider.id)?.apiKeys).toEqual([keys[1]!, keys[3]!]);
    const url = provider.baseUrl + "/" + keys[1];
    expect((await browser.call("providers", "POST", { ...provider, baseUrl: url })).status).toBe(200);
    await browser.call("providers/rotation/models", "POST", { modelId: "one" });
    const model = await browser.call("providers/rotation/models", "POST", { modelId: "two", baseUrl: url });
    expect(model.status).toBe(200);
    for (const res of [model, await browser.call("providers")]) expect((await res.text()).includes(keys[1]!)).toBe(false);
    // The owner tool and the console must reject the same unsafe rotation.
    const executor = createToolExecutor(silentLog);
    const ctx = toolCtx(makeServices(repos, makePort(repos).port));
    const changed = await executor.execute({
      id: "rotate", name: "sys_provider_upsert", argumentsJson: JSON.stringify({ id: provider.id, extraApiKeys: [] }),
    }, ctx);
    expect(changed.isError).toBe(true);
    expect(changed.content).toContain("Remove the old key");
    expect((await (await browser.call("providers")).text()).includes(keys[1]!)).toBe(false);
    // Removing the key must not expose it on an existing model's address.
    expect((await send([])).status).toBe(400);
    expect((await (await browser.call("providers")).text()).includes(keys[1]!)).toBe(false);
    expect((await browser.call("providers/rotation/models", "POST", { modelId: "two", baseUrl: provider.baseUrl })).status).toBe(200);
    const masked = { ...provider, baseUrl: provider.baseUrl + "/…", apiKeys: [] };
    expect((await browser.call("providers", "POST", masked)).status).toBe(400);
    expect((await send([])).status).toBe(200);
  });

  test("a grant accepts limits only for tools of the capability in the directory", async () => {
    const { deps, repos } = fixture({ tools: createToolExecutor(silentLog) });
    const browser = client(serve(deps).base);
    await browser.login();
    const catalog = await (await browser.call("permissions?directory=chats")).json() as { capabilityTools: { mod: string[] }; limitable: string[] };
    expect(catalog.limitable).toEqual(["mod"]);
    expect(catalog.capabilityTools.mod).toContain("mod_restrict");
    const scopeKey = groupScope("-17");
    const put = (only: string[]) => browser.call("permissions/grant", "PUT", {
      scopeKey, subject: "7", capabilities: ["chat", "mod"], limits: { mod: { only, maxMuteSec: 120 } },
    });
    expect((await put(["mod_restrict"])).status).toBe(200);
    expect((await browser.call("acl", "PUT", { scopeKey, subjectType: "user", subject: "everyone", capabilities: ["chat"] })).status).toBe(200);
    expect(repos.acl.getRule(scopeKey, "user", "everyone")?.capabilities).toEqual(["chat"]);
    expect(repos.acl.getRule(scopeKey, "role", "everyone")).toBeNull();
    for (const only of [["unknown_tool"], ["sys_status"], ["mod_pin_message"], []]) expect((await put(only)).status).toBe(400);
    expect(repos.acl.getRule(scopeKey, "user", "7")?.limits).toEqual({ mod: { only: ["mod_restrict"], maxMuteSec: 120 } });
  });

  test("provider changes mask keys, retain omitted credentials, reset cooldown, and assign slots", async () => {
    const { deps, repos, cleared } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const apiKey = "oc_sk_private_value_PHYB";
    const provider = { id: "gateway", protocol: "openai", baseUrl: "https://example.test/v1" };
    const response = await browser.call("providers", "POST", { ...provider, apiKey, extraHeaders: { "x-secret": "private-header" } });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(apiKey);
    expect((await browser.call("providers", "POST", { ...provider, enabled: false })).status).toBe(200);
    expect(repos.providers.get("gateway")).toMatchObject({ apiKey, enabled: false });
    expect(cleared).toEqual(["gateway", "gateway"]);
    const data = await (await browser.call("providers")).text();
    expect(data).toContain("oc_s…PHYB");
    expect(data).not.toContain(apiKey);
    expect(data).not.toContain("private-header");
    // A key inside the address is masked too, and the masked address sent back (a toggle, an edit) keeps the real one.
    const keyed = { id: "keyed", protocol: "gemini", baseUrl: `https://example.test/key/${apiKey}/v1`, apiKey };
    expect((await browser.call("providers", "POST", keyed)).status).toBe(200);
    const listed = (await (await browser.call("providers")).json() as { providers: Array<{ id: string; baseUrl: string }> }).providers.find((p) => p.id === "keyed")!;
    expect(listed.baseUrl).toBe("https://example.test/key/…/v1");
    expect((await browser.call("providers", "POST", { id: "keyed", protocol: "gemini", baseUrl: listed.baseUrl, enabled: false })).status).toBe(200);
    expect(repos.providers.get("keyed")).toMatchObject({ baseUrl: keyed.baseUrl, enabled: false });
    expect((await browser.call("slots/chat", "PUT", { providerId: "gateway", modelId: "gpt-4o", temperature: 0.5, maxTokens: 2048, timeoutMs: 30_000 })).status).toBe(200);
    const probe = await browser.call("providers/gateway/test", "POST", { modelId: "gpt-4o" });
    expect(await probe.json()).toEqual({ ok: true, steps: [{ name: "basic_inference", ok: true, latencyMs: 12 }] });
    // Custom per-model catalog CRUD + vision override + upstream fetch
    const upstream = await (await browser.call("providers/gateway/models")).json() as { upstream: Array<{ id: string }> };
    expect(upstream.upstream.map((m) => m.id)).toEqual(["gpt-4o", "deepseek-chat"]);
    expect((await browser.call("providers/gateway/models", "POST", {
      modelId: "minimax/m2.5", displayName: "MiniMax", protocol: "anthropic", supportsVision: true,
    })).status).toBe(200);
    expect((await browser.call("slots/chat", "PUT", { providerId: "gateway", modelId: "minimax/m2.5", temperature: 0.5, maxTokens: 2048, timeoutMs: 30_000 })).status).toBe(200);
    const providersPayload = await (await browser.call("providers")).json() as {
      providers: Array<{ id: string; models: Array<{ modelId: string; effectiveProtocol: string; effectiveVision: boolean }> }>;
      slots: Array<{ slot: string; supportsVision: boolean; effectiveProtocol: string }>;
    };
    expect(providersPayload.providers[0]!.models[0]).toMatchObject({ modelId: "minimax/m2.5", effectiveProtocol: "anthropic", effectiveVision: true });
    expect(providersPayload.slots[0]).toMatchObject({ slot: "chat", supportsVision: true, effectiveProtocol: "anthropic" });
    expect((await browser.call("providers/gateway", "DELETE")).status).toBe(409);
    expect((await browser.call("providers/gateway/models", "DELETE", { modelId: "minimax/m2.5" })).status).toBe(200);
    expect(await (await browser.call("presets")).json()).toMatchObject({ presets: expect.any(Array), opencodeGoBaseUrls: expect.any(Object) });
  });

  test("persona and memory CRUD, including independent global and chat scopes", async () => {
    const { deps, repos } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const chat = groupScope("-10");
    // The persona has three layers; the old single-text route is gone.
    expect((await browser.call("persona")).status).toBe(404);
    expect(await (await browser.call("agent/persona")).json()).toMatchObject({
      persona: { identity: expect.any(String), rules: expect.any(String), ownerPrefs: "" },
      defaults: { ownerPrefs: "" },
      rendered: expect.stringContaining("## Identity & style"),
    });
    expect((await browser.call("agent/persona", "PUT", { identity: "A punctual assistant." })).status).toBe(200);
    expect(await (await browser.call("agent/persona")).json()).toMatchObject({ persona: { identity: "A punctual assistant.", ownerPrefs: "" } });
    expect((await browser.call("agent/persona", "PUT", { persona: "old shape" })).status).toBe(400);
    expect((await browser.call("agent/persona", "PUT", { rules: "" })).status).toBe(400);
    const create = await browser.call("memories", "POST", { scopeKey: "global", fact: "全局规则", category: "rule", pinned: true });
    expect(create.status).toBe(201);
    const { id, createdBy } = await create.json() as { id: number; createdBy: string };
    expect(createdBy).toBe(ADMIN_ACTOR);
    expect((await browser.call("memories?scope=" + chat, "POST", { fact: "群组偏好" })).status).toBe(201);
    expect(await (await browser.call("memories?scope=" + chat)).json()).toMatchObject({ memories: [{ fact: "群组偏好" }] });
    // DU-96: a global rule the persona already says is pointed out.
    const repeat = await (await browser.call("memories", "POST", { scopeKey: "global", fact: "Never invent facts, links or numbers.", category: "rule", pinned: true })).json() as { id: number };
    const globalList = await (await browser.call("memories?scope=global")).json() as { memories: Array<{ fact: string; repeatsPersona: string | null }> };
    expect(globalList.memories.map((m) => [m.fact, m.repeatsPersona]).sort()).toEqual([["Never invent facts, links or numbers.", "rules"], ["全局规则", null]]);
    expect((await browser.call("memories/" + repeat.id + "?scope=global", "DELETE")).status).toBe(200);
    // A v0.3.x scope key (`chat:-10`) no longer names anything.
    expect((await browser.call("memories?scope=chat:-10")).status).toBe(400);
    expect((await browser.call("memories/" + id + "?scope=" + chat, "DELETE")).status).toBe(404);
    const expiresAt = Date.now() + 100_000;
    expect((await browser.call("memories/" + id + "?scope=global", "PATCH", { pinned: false, expiresAt })).status).toBe(200);
    expect(await (await browser.call("memories?scope=global")).json()).toMatchObject({
      memories: [{ id, fact: "全局规则", category: "rule", pinned: false, expiresAt }],
    });
    expect((await browser.call("memories/" + id, "DELETE")).status).toBe(200);
    expect(repos.memories.get("global", id)).toBeNull();
  });

  test("chat ACL and rolling summaries can be read and edited", async () => {
    const { deps, repos } = fixture();
    const scopeKey = groupScope("-10");
    repos.settings.ensureChat(chatOf("-10", "测试群"));
    const stored = repos.summaries.upsert({ scopeKey, threadId: "3", summary: "旧摘要", lastMsgId: "15", msgCount: 12, updatedAt: 10 });
    const browser = client(serve(deps).base);
    await browser.login();
    const acl = { scopeKey, subject: "chat_admin", capabilities: ["chat"] };
    expect((await browser.call("acl", "PUT", acl)).status).toBe(200);
    expect(await (await browser.call("chats")).json()).toMatchObject({
      chats: [{ title: "测试群", scopeKey, instanceId: INSTANCE, platform: PLATFORM, chatId: "-10", chatType: "group" }],
      acl: [{ capabilities: ["chat"], subjectId: "chat_admin", grantedBy: ADMIN_ACTOR }],
    });
    expect((await browser.call("acl", "DELETE", acl)).status).toBe(200);
    // A user rule in the global scope has to say which channel instance the id belongs to.
    expect((await browser.call("acl", "PUT", { scopeKey: "global", subject: "7", capabilities: ["chat"] })).status).toBe(400);
    expect(await (await browser.call("acl", "PUT", { scopeKey: "global", subject: "7", instanceId: INSTANCE, capabilities: ["chat"] })).json())
      .toMatchObject({ subjectType: "user", subjectId: `${INSTANCE}:7` });

    expect(await (await browser.call("summaries")).json()).toMatchObject({ editable: true, deletable: true, summaries: [stored] });
    // `?scope=` keeps one conversation, so a busy neighbour never pushes its threads out of the page.
    const neighbour = repos.summaries.upsert({ scopeKey: groupScope("-11"), threadId: "", summary: "隔壁", lastMsgId: "1", msgCount: 1 });
    expect((await (await browser.call("summaries?scope=" + encodeURIComponent(scopeKey))).json()).summaries).toEqual([stored]);
    expect((await (await browser.call("summaries")).json()).summaries).toEqual([neighbour, stored]);
    expect((await browser.call("summaries?scope=bad%20scope")).status).toBe(400);
    const edit = { scopeKey, threadId: "3", summary: "新摘要" };
    expect((await browser.call("summaries", "PUT", { ...edit, summary: "过期编辑", updatedAt: 9 })).status).toBe(409);
    expect(await (await browser.call("summaries", "PUT", { ...edit, updatedAt: stored.updatedAt })).json())
      .toMatchObject({ summary: "新摘要", lastMsgId: "15", msgCount: 12 });
    expect((await browser.call("summaries", "DELETE", { scopeKey, threadId: "3" })).status).toBe(200);
    expect((await browser.call("summaries", "DELETE", { scopeKey, threadId: "3" })).status).toBe(404);
  });

  test("jobs show their cost, runs their own, and an agent job's instruction can be edited and a job deleted (DU-94)", async () => {
    const { deps, repos } = fixture();
    const now = Date.now();
    const agent = repos.jobs.create({
      title: "早报", scopeKey: groupScope("-1"), jobKind: "agent", cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "Summarize the news.", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    const digest = repos.jobs.create({
      title: "日报", scopeKey: groupScope("-1"), jobKind: "digest", cronExpr: "0 22 * * *", runAt: null, instructionPrompt: "", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    const call = (createdAt: number, jobId: string | null, tokens: number) =>
      repos.usage.record({ createdAt, slot: "agent", providerId: "p", modelId: "m", inputTokens: tokens, costMicroUsd: tokens, jobId });
    repos.taskStates.recordOutcome({ jobId: agent.id, startedAt: now - 2_000, finishedAt: now - 1_000, status: "success", summary: "" });
    call(now - 1_500, agent.id, 100);
    call(now - 1_200, agent.id, 50);
    call(now - 1_500, null, 999);
    call(now - 8 * 86_400_000, agent.id, 7);
    const removed: string[] = [];
    const browser = client(serve({ ...deps, jobs: { ...deps.jobs, remove: async (id) => (removed.push(id), repos.jobs.delete(id)) } }).base);
    await browser.login();
    const { jobs } = await (await browser.call("jobs")).json() as { jobs: Array<{ id: string; spend7d: { calls: number; tokens: number; costMicroUsd: number } }> };
    expect(jobs.find((j) => j.id === agent.id)?.spend7d).toMatchObject({ calls: 2, tokens: 150, costMicroUsd: 150 });
    expect(jobs.find((j) => j.id === digest.id)?.spend7d).toMatchObject({ calls: 0, tokens: 0 });
    const { runs } = await (await browser.call(`jobs/${agent.id}/runs`)).json() as { runs: Array<{ status: string; spend: { calls: number; tokens: number } }> };
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "success", spend: { calls: 2, tokens: 150 } });
    // The instruction of an agent job, and the title of any job.
    const edited = await browser.call(`jobs/${agent.id}`, "PATCH", { title: "晨报", instruction: "Summarize the morning news." });
    expect(edited.status).toBe(200);
    expect(repos.jobs.get(agent.id)).toMatchObject({ title: "晨报", instructionPrompt: "Summarize the morning news.", createdBy: OWNER_ID });
    expect((await browser.call(`jobs/${digest.id}`, "PATCH", { instruction: "x" })).status).toBe(400);
    expect((await browser.call(`jobs/${agent.id}`, "PATCH", {})).status).toBe(400);
    expect((await browser.call(`jobs/${agent.id}`, "PATCH", { instruction: "x".repeat(2001) })).status).toBe(400);
    expect((await browser.call(`jobs/${agent.id}`, "PATCH", { instruction: "x", allowedTools: ["sys_status"] })).status).toBe(400);
    // Deleting goes through the scheduler.
    expect(await (await browser.call(`jobs/${digest.id}`, "DELETE")).json()).toEqual({ deleted: true });
    expect(removed).toEqual([digest.id]);
    expect((await browser.call(`jobs/${digest.id}`, "DELETE")).status).toBe(404);
  });

  test("an agent job's routing, its run gate and its reviewed fix through the console (DU-108 to DU-111, DU-114)", async () => {
    const { deps, repos, runs } = fixture();
    const now = Date.now();
    const ownerDm = scopeKeyOf(INSTANCE, "dm", OWNER_ID);
    const memberDm = scopeKeyOf(INSTANCE, "dm", "7");
    for (const chat of [chatOf(OWNER_ID, "owner", "private"), chatOf("7", "member", "private"), chatOf("-1", "群"), chatOf("-100", "频道", "channel")]) repos.settings.ensureChat(chat);
    const channel = scopeKeyOf(INSTANCE, "channel", "-100");
    const agent = repos.jobs.create({
      title: "早报", scopeKey: ownerDm, jobKind: "agent", cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "x",
      allowedTools: ["sandbox_read_file", "channel_publish"], params: {}, createdBy: OWNER_ID,
    });
    const memberJob = repos.jobs.create({
      title: "m", scopeKey: groupScope("-1"), jobKind: "agent", cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "x", allowedTools: [], params: {}, createdBy: "7",
    });
    const fixes: string[] = [];
    deps.jobReview = {
      review: async (job) => ({ jobId: job.id } as never),
      repair: async (id, fingerprint, update) => {
        if (fingerprint !== "fp-1") throw new JobRepairError("stale");
        fixes.push(id);
        return { job: (await update(id, { scopeKey: ownerDm }))!, proposal: { fingerprint } as never };
      },
      undo: async () => { throw new JobRepairError("no_repair"); },
    };
    const browser = client(serve(deps).base);
    await browser.login();
    const url = `jobs/${agent.id}`;
    // Where it posts changes; where it runs and its tools do not.
    const moved = await browser.call(url, "PATCH", { deliveryScopeKey: channel });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({ creatorIsOwner: true });
    expect(repos.jobs.get(agent.id)).toMatchObject({ scopeKey: ownerDm, deliveryScopeKey: channel, allowedTools: ["sandbox_read_file", "channel_publish"] });
    expect((await browser.call(url, "PATCH", { deliveryScopeKey: scopeKeyOf("other", "channel", "-100") })).status).toBe(400);
    expect((await browser.call(url, "PATCH", { deliveryScopeKey: scopeKeyOf(INSTANCE, "channel", "-404") })).status).toBe(404);
    // A member's job posts only where it runs.
    expect((await browser.call(`jobs/${memberJob.id}`, "PATCH", { deliveryScopeKey: channel })).status).toBe(400);
    // Failure notices: never a channel, never another person's private chat.
    expect((await browser.call(url, "PATCH", { failureScopeKey: channel })).status).toBe(400);
    expect((await browser.call(url, "PATCH", { failureScopeKey: memberDm })).status).toBe(400);
    expect((await browser.call(url, "PATCH", { failureScopeKey: groupScope("-1") })).status).toBe(200);
    expect((await browser.call(url, "PATCH", { failureScopeKey: "off" })).status).toBe(200);
    expect(repos.jobs.get(agent.id)!.failureScopeKey).toBe("off");
    // A required tool must be one of the job's own; the console grants none.
    expect((await browser.call(url, "PATCH", { requires: [{ tool: "web_search" }] })).status).toBe(400);
    expect((await browser.call(url, "PATCH", { requires: [{ tool: "sandbox_read_file", args: { path: "hn/collected.md" } }] })).status).toBe(200);
    expect(repos.jobs.get(agent.id)!.requires).toEqual([{ tool: "sandbox_read_file", args: { path: "hn/collected.md" } }]);
    // A run that may have posted is started again only with a confirmation.
    repos.taskStates.recordOutcome({ jobId: agent.id, startedAt: now - 2_000, finishedAt: now - 1_000, status: "failed", summary: "", outcome: "model_reported_failure", detail: { delivery: "by_tool" } });
    const refused = await browser.call(url + "/run", "POST", {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "RUN_UNCERTAIN" });
    expect(runs).toEqual([]);
    expect((await browser.call(url + "/run", "POST", { confirm: true })).status).toBe(202);
    expect(runs).toEqual([agent.id]);
    const { jobs } = await (await browser.call("jobs")).json() as { jobs: Array<{ id: string; lastRun: { status: string; outcome: string } | null }> };
    expect(jobs.find((j) => j.id === agent.id)?.lastRun).toMatchObject({ status: "failed", outcome: "model_reported_failure" });
    // A fix applies only the reviewed change; a stale one and a missing undo are refused with their codes.
    expect(await (await browser.call(url + "/review")).json()).toEqual({ jobId: agent.id });
    expect(await (await browser.call(url + "/repair", "POST", { fingerprint: "old" })).json()).toMatchObject({ code: "REPAIR_STALE" });
    expect((await browser.call(url + "/repair", "POST", { fingerprint: "fp-1" })).status).toBe(200);
    expect(fixes).toEqual([agent.id]);
    expect(await (await browser.call(url + "/undo-repair", "POST")).json()).toMatchObject({ code: "REPAIR_UNDO_NONE" });
    expect(await (await browser.call("jobs/review")).json()).toMatchObject({ reviews: expect.arrayContaining([{ jobId: agent.id }, { jobId: memberJob.id }]) });
  });

  test("a one-time job that ran is ended, and archived a week later; a waiting one is not (DU-95)", async () => {
    const { deps, repos } = fixture();
    const now = Date.now();
    const make = (title: string, runAt: number, cronExpr: string | null = null) => repos.jobs.create({
      title, scopeKey: groupScope("-1"), jobKind: "agent", cronExpr, runAt, instructionPrompt: "x", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    const ran = make("ran", now - 3_600_000);
    repos.jobs.recordRun(ran.id, now - 3_500_000, null);
    repos.jobs.setEnabled(ran.id, false);
    const old = make("old", now - 9 * 86_400_000);
    repos.jobs.setEnabled(old.id, false);
    const waiting = make("waiting", now + 3_600_000);
    repos.jobs.setEnabled(waiting.id, false);
    const recurring = make("recurring", 0, "0 9 * * *");
    repos.jobs.setEnabled(recurring.id, false);
    const browser = client(serve(deps).base);
    await browser.login();
    const { jobs } = await (await browser.call("jobs")).json() as { jobs: Array<{ title: string; effectiveStatus: string; endedAt: number | null; archived: boolean }> };
    const byTitle = Object.fromEntries(jobs.map((j) => [j.title, j]));
    expect(byTitle.ran).toMatchObject({ effectiveStatus: "ended", endedAt: now - 3_500_000, archived: false });
    expect(byTitle.old).toMatchObject({ effectiveStatus: "ended", endedAt: now - 9 * 86_400_000, archived: true });
    expect(byTitle.waiting).toMatchObject({ effectiveStatus: "disabled", endedAt: null, archived: false });
    expect(byTitle.recurring).toMatchObject({ effectiveStatus: "disabled", endedAt: null, archived: false });
  });

  test("jobs list, run, toggle, and expose history and reset persisted state", async () => {
    const { deps, repos, runs } = fixture();
    const now = Date.now();
    const job = repos.jobs.create({
      title: "检测变化", scopeKey: groupScope("-1"), jobKind: "playbook", playbookId: "sample", cronExpr: null, runAt: now + 10_000,
      instructionPrompt: "", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    repos.taskStates.commitSuccess({
      jobId: job.id, playbookId: "sample", schemaVersion: 1, nextState: { count: 4 },
      lastSuccessfulRunAt: now, run: { startedAt: now, finishedAt: now, status: "success", summary: "完成", coverageGaps: [{ area: "测试" }] },
    });
    const browser = client(serve(deps).base);
    await browser.login();
    expect(await (await browser.call("jobs")).json()).toMatchObject({ jobs: [{ id: job.id, title: "检测变化", channelInstanceId: INSTANCE }], timeZone: "UTC" });
    const url = "jobs/" + job.id;
    expect(await (await browser.call("jobs")).json()).toMatchObject({ jobs: [{ enabled: true, effectiveStatus: "blocked", blockedReason: "template_unavailable", nextRunAt: null }] });
    for (const body of [{}, { dryRun: true }]) {
      const refused = await browser.call(url + "/run", "POST", body);
      expect(refused.status).toBe(409);
      // The console explains a missing template only for this code.
      expect(await refused.json()).toMatchObject({ code: "TEMPLATE_UNAVAILABLE" });
    }
    const registry = new PlaybookRegistry();
    registry.register({ ...sampleTemplate, id: "sample" }, "sample-plugin");
    deps.playbooks = registry;
    const accepted = await browser.call(url + "/run", "POST");
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ accepted: true });
    expect(runs).toEqual([job.id]);
    expect(await (await browser.call(url + "/state")).json()).toMatchObject({ state: { state: { count: 4 } } });
    expect(await (await browser.call(url + "/runs")).json()).toMatchObject({ runs: [{ coverageGaps: [{ area: "测试" }] }] });
    deps.jobs.isRunning = id => id === job.id;
    const busy = await browser.call(url + "/state", "DELETE");
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "RUN_BUSY" });
    expect(repos.taskStates.getState(job.id)).not.toBeNull();
    deps.jobs.isRunning = () => false;
    expect(await (await browser.call(url + "/state", "DELETE")).json()).toEqual({ deleted: true });
    expect(repos.taskStates.getState(job.id)).toBeNull();
    expect((await browser.call(url + "/toggle", "POST", { enabled: false })).status).toBe(200);
    expect((await browser.call(url + "/run", "POST")).status).toBe(409);
  });

  test("playbook preview renders a report and leaves delivery and stored run history alone", async () => {
    const { deps, repos } = fixture();
    const registry = new PlaybookRegistry();
    registry.register({
      id: "demo", title: "测试", description: "测试", schemaVersion: 1,
      paramsSchema: z.object({}), stateSchema: z.object({ count: z.number() }),
      collect: async () => ({ collected: 1, coverageGaps: [] }),
      render: () => ({ outcome: "deliver", markdown: "报告", summary: "找到一条记录", nextState: { count: 1 } }),
    }, "demo-plugin");
    const job = repos.jobs.create({
      title: "试跑", scopeKey: groupScope("-1"), jobKind: "playbook", playbookId: "demo", cronExpr: null, runAt: Date.now(),
      instructionPrompt: "", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    let delivered = 0;
    deps.playbooks = registry;
    deps.previewJob = createPlaybookPreview({
      registry, taskStates: repos.taskStates,
      port: {
        sendRichMarkdown: async () => { delivered++; return []; },
        sendHtml: async () => { delivered++; return []; },
        sendDocumentBuffer: async () => { delivered++; return ""; },
      },
      llm: new FakeLlm(() => ({ text: "hi" })), http: {} as ReadOnlyHttpClient,
      timeZone: "UTC", owners: deps.owners, log: silentLog,
    });
    const browser = client(serve(deps).base);
    await browser.login();
    const result = await browser.call("jobs/" + job.id + "/run", "POST", { dryRun: true });
    expect(await result.json()).toMatchObject({ status: "success", markdown: "报告" });
    expect(delivered).toBe(0);
    expect(repos.taskStates.getState(job.id)).toBeNull();
    expect(repos.taskStates.listRuns(job.id)).toEqual([]);
  });

  test("templates describe readiness and create playbook jobs with shared validation", async () => {
    const { deps, repos } = fixture();
    const registry = new PlaybookRegistry();
    const manager = watchManager(repos, registry);
    await manager.enable("github-watch");
    disposers.push(() => manager.disposeAll());
    deps.plugins = manager;
    deps.playbooks = registry;
    deps.timeZone = "UTC";
    const created: unknown[] = [];
    deps.jobs = { ...deps.jobs, create: (job) => { created.push(job); return repos.jobs.create(job); } };
    const target = groupScope("-100123");
    repos.settings.ensureChat(chatOf("-100123", "测试群"));
    const browser = client(serve(deps).base);
    await browser.login();

    const before = (await (await browser.call("playbooks")).json()) as { playbooks: Array<Record<string, any>> };
    expect(before.playbooks[0]).toMatchObject({ id: GITHUB_SECURITY_WATCH_ID, pluginId: "github-watch", registered: true, ready: true, defaultCron: "0 9 * * *" });
    expect(before.playbooks[0]!.fields.find((f: { key: string }) => f.key === "checks").choices)
      .toEqual(["issues-prs", "dependabot", "code-scanning", "secret-scanning", "notifications"]);
    const body = { playbookId: GITHUB_SECURITY_WATCH_ID, cron: "0 9 * * *", targetScopeKey: target, params: { owner: "octocat" } };
    expect((await browser.call("jobs", "POST", body)).status).toBe(201);

    deps.secrets.set({ name: "gh-ro", kind: "github_pat", value: "ghp_templateTestToken1234567890", allowedConsumers: ["plugin:github-watch"] });
    const after = (await (await browser.call("playbooks")).json()) as { playbooks: Array<Record<string, any>> };
    expect(after.playbooks[0]).toMatchObject({ ready: true });
    expect(after.playbooks[0]!.secrets[0]).toMatchObject({ param: "secretName", candidates: ["gh-ro"] });

    const withSecret = { owner: "octocat", secretName: "gh-ro" };
    expect((await browser.call("jobs", "POST", { ...body, cron: "* * * * *", params: withSecret })).status).toBe(400);
    expect((await browser.call("jobs", "POST", { ...body, targetScopeKey: groupScope("42"), params: withSecret })).status).toBe(404);
    expect((await browser.call("jobs", "POST", { ...body, targetScopeKey: "global", params: withSecret })).status).toBe(400);
    const ok = await browser.call("jobs", "POST", { ...body, params: withSecret });
    expect(ok.status).toBe(201);
    const job = (await ok.json()) as { id: string };
    // Jobs made in the console belong to the console itself, which counts as an owner everywhere.
    expect(repos.jobs.get(job.id)).toMatchObject({
      jobKind: "playbook", playbookId: GITHUB_SECURITY_WATCH_ID, scopeKey: target, channelInstanceId: INSTANCE,
      createdBy: ADMIN_ACTOR, cronExpr: "0 9 * * *", params: withSecret,
    });
    expect(created).toHaveLength(2);
    const beforePatch = repos.jobs.get(job.id)!;
    repos.taskStates.recordSkipped({ jobId: job.id, summary: "fixture", startedAt: 1, finishedAt: 2 });
    const history = repos.taskStates.listRuns(job.id);
    const patched = await browser.call("jobs/" + job.id, "PATCH", { params: { owner: "octocat", checks: ["issues-prs"] } });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id: job.id, effectiveStatus: "scheduled", blockedReason: null });
    const afterPatch = repos.jobs.get(job.id)!;
    expect(afterPatch.params.secretName).toBeUndefined();
    expect({ ...afterPatch, params: beforePatch.params }).toEqual(beforePatch);
    expect(repos.taskStates.listRuns(job.id)).toEqual(history);
    // A job created by an ordinary member can never be given a vault secret, not even from the console.
    const delegated = repos.jobs.create({ ...beforePatch, createdBy: "7" });
    expect((await browser.call("jobs/" + delegated.id, "PATCH", { params: withSecret })).status).toBe(400);
    expect((await browser.call("jobs/" + job.id, "PATCH", { params: { owner: "octocat", checks: ["other"] } })).status).toBe(400);
  });

  test("vault writes and lists only metadata", async () => {
    const { deps, repos } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const value = "my-private-vault-secret";
    const metadata = { name: "example-key", kind: "bearer", allowedConsumers: ["template:sample"] };
    const created = await browser.call("secrets", "POST", { ...metadata, value });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ ...metadata, updatedAt: expect.any(Number) });
    expect(deps.secrets.configured).toBe(true);
    const ciphertext = repos.secrets.get(metadata.name)!.ciphertext;
    expect(ciphertext).not.toContain(value);
    const listed = await browser.call("secrets");
    // No template `sample` is registered here, so the list marks that grant as gone (DU-100).
    expect(await listed.json()).toEqual({ configured: true, secrets: [{ ...metadata, updatedAt: expect.any(Number), missingConsumers: ["template:sample"] }] });
    const changed = await browser.call("secrets", "POST", {
      name: metadata.name, kind: "header_token", allowedConsumers: ["template:new-watch", "tool:lookup_item"],
      description: "Read-only service key", headerHint: "X-Api-Key",
      bindings: [{ consumer: "template:new-watch", origin: "https://api.example.com", header: "X-Api-Key" }],
    });
    expect(changed.status).toBe(201);
    const newMeta = {
      name: metadata.name, kind: "header_token", allowedConsumers: ["template:new-watch", "tool:lookup_item"],
      description: "Read-only service key", headerHint: "X-Api-Key",
      bindings: [{ consumer: "template:new-watch", origin: "https://api.example.com", header: "X-Api-Key" }],
      updatedAt: expect.any(Number),
    };
    expect(await changed.json()).toEqual(newMeta);
    const unlockedVault = deps.secrets as SecretsVault;
    expect(unlockedVault.resolveForPlaybook(metadata.name, "new-watch", {
      url: "https://api.example.com/items", header: "X-Api-Key",
    }).value).toBe(value);
    // A channel's credential is addressed to one channel instance.
    expect((await browser.call("secrets", "POST", { name: "bot-token", kind: "bot_token", value: "channel-credential-1", allowedConsumers: ["channel:main"] })).status).toBe(201);
    expect(unlockedVault.resolveForChannel("bot-token", "main").value).toBe("channel-credential-1");
    expect(() => unlockedVault.resolveForChannel("bot-token", "other")).toThrow();
    expect(() => unlockedVault.resolveForPlugin("bot-token", "main")).toThrow();
    expect(unlockedVault.delete("bot-token")).toBe(true);
    expect((await browser.call("secrets", "POST", { name: "new-no-value", kind: "api_key" })).status).toBe(400);
    expect((await browser.call("secrets", "POST", { name: metadata.name, allowedConsumers: ["plugin:*"] })).status).toBe(400);
    // The v0.3.x field name is gone.
    expect((await browser.call("secrets", "POST", { name: metadata.name, allowedPlaybooks: ["sample"] })).status).toBe(400);
    expect((await browser.call("secrets", "POST", {
      name: metadata.name, bindings: [{ consumer: "tool:lookup_item", origin: "https://api.example.com/path" }],
    })).status).toBe(400);
    // Without the master key the vault still lists metadata but refuses writes.
    deps.secrets = new SecretsVault(repos.secrets);
    expect(await (await browser.call("secrets")).json()).toEqual({ configured: false, secrets: [{ ...newMeta, missingConsumers: ["template:new-watch"] }] });
    expect((await browser.call("secrets", "POST", { name: metadata.name, description: "locked" })).status).toBe(503);
    const deleted = await browser.call("secrets/example-key", "DELETE");
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });
    expect((await browser.call("secrets/example-key", "DELETE")).status).toBe(404);
    expect(repos.secrets.get(metadata.name)).toBeNull();
  });

  test("secret consumers include GitHub PAT guidance even when the vault is locked", async () => {
    const { deps, repos } = fixture();
    const registry = new PlaybookRegistry();
    const manager = watchManager(repos, registry);
    await manager.enable("github-watch");
    disposers.push(() => manager.disposeAll());
    deps.plugins = manager;
    deps.playbooks = registry;
    deps.secrets = new SecretsVault(repos.secrets);
    const browser = client(serve(deps).base);
    expect((await browser.call("secrets/consumers")).status).toBe(401);
    await browser.login();
    const response = await browser.call("secrets/consumers");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      consumers: [{ id: "plugin:github-watch", type: "plugin", label: githubSecurityWatch.title }, { id: "plugin:http-json-watch", type: "plugin" }],
      customConsumerTypes: ["template", "plugin", "tool", "mcp"],
      guidance: { github_pat: {
        fineGrained: {
          repositoryAccess: expect.stringContaining("Repository access"), permissionPath: "Permissions → Repository permissions",
          notificationsSupported: false,
          repositoryPermissions: ["Dependabot alerts", "Code scanning alerts", "Secret scanning alerts", "Issues"]
            .map((name) => ({ name, access: "Read-only" })),
        },
        classic: { scopes: ["notifications"], notificationsSupported: true },
      } },
    });
  });

  test("the console's host list is checked against the Host header the browser sent (DU-86)", async () => {
    const { deps, repos } = fixture();
    const runtime = deps.runtimeSettings = new RuntimeSettings(repos.settings);
    runtime.update({ adminHosts: ["console.example.com"] });
    const { base } = serve(deps);
    const withHost = (host: string) => fetch(base + "/api/auth/me", { headers: { host } });
    expect((await withHost("rebound.example:8787")).status).toBe(421);
    expect((await withHost("console.example.com")).status).not.toBe(421);
    expect((await fetch(base + "/api/auth/me")).status).not.toBe(421);
  });

  test("runtime settings replace the old environment variables and never return the proxy password", async () => {
    const { deps, repos } = fixture();
    const runtimeSettings = deps.runtimeSettings = new RuntimeSettings(repos.settings);
    const browser = client(serve(deps).base);
    expect((await browser.call("settings")).status).toBe(401);
    await browser.login();
    expect(await (await browser.call("settings")).json()).toEqual({ settings: {
      logLevel: "info", rateLimitChatPerMin: 20, rateLimitUserPerMin: 8, webProxy: null, webDirectAccess: "owner",
      sensitiveValues: [], adminHosts: [], detectPublicIp: true, allowDangerousPlugins: false, ttsVoice: "",
      proxyRouting: { webAndPlugins: "inherit", llm: "direct", channelsDefault: "inherit", sandbox: "inherit", providers: {} },
      sandboxEnabled: false, sandboxTimeoutSec: 120, sandboxMaxOutputBytes: 65536,
      sandboxMode: "off", sandboxMountEnabled: false, sandboxCodeTimeoutSec: 20,
      sandboxCodeMaxOutputBytes: 32768, sandboxCodeAllowNetwork: false, sandboxCodeAllowedHosts: [], sandboxEnv: {},
      sandboxToolboxMaxGiB: 10, sandboxTmpRetentionDays: 7, sandboxMaxProcs: 512, sandboxMaxCpuSec: 1200, sandboxMaxMemMiB: 2048,
      sandboxCodeMaxProcs: 64, sandboxCodeMaxCpuSec: 60, sandboxCodeMaxMemMiB: 512, sandboxCodeDiskMiB: 50, sandboxCodeExecPerMin: 12,
      learningMode: "auto", autoExtractEnabled: true, reflectionEnabled: true,
      factLearningMode: "auto", lessonLearningMode: "auto", preferenceLearningMode: "confirm",
      learningDailyTokens: 200000, learningWeeklySummary: true, autonomousLearningEnabled: true,
      chatMaxIterations: 15, bgMaxIterations: 50, chatTurnTimeoutSec: 180, contextBudget: "balanced",
      budgetDailyUsd: 0, budgetDailyTokens: 0, budgetChatDailyUsd: 0, budgetChatDailyTokens: 0,
      budgetMemberDailyUsd: 0, budgetMemberDailyTokens: 0, budgetOwnersExempt: true,
      episodeMode: "summary", kbAutoRetrieve: true, kbMaxChunks: 50000, defaultLocale: "zh-CN",
      search: { mode: "off", backend: null, baseUrl: null, allowPrivateNetwork: false, secret: null, plugin: null, maxResults: 5, access: "all" },
      nativeSearchProviders: {},
      openaiVideoReadMode: "auto",
      mediaConcurrency: 2, mediaDailyLimitImage: 20, mediaDailyLimitMusic: 2, mediaDailyLimitVideo: 2,
      mediaPlugins: { tts: null, stt: null, image: null },
      pluginDevMode: false,
    } });
    const proxy = "socks5h://relay:proxy-pass-123@10.0.0.2:1080";
    const saved = await browser.call("settings", "PUT", { webProxy: proxy, rateLimitChatPerMin: 0, sensitiveValues: ["vps.example.org"] });
    expect(saved.status).toBe(200);
    const text = await saved.text();
    expect(text).not.toContain("proxy-pass-123");
    expect(JSON.parse(text).settings).toMatchObject({ webProxy: "socks5h://relay:***@10.0.0.2:1080", rateLimitChatPerMin: 0 });
    expect(runtimeSettings.values.webProxy).toBe(proxy);
    // Saving the form again sends the masked URL back: the stored password survives.
    expect((await browser.call("settings", "PUT", { webProxy: "socks5h://relay:***@10.0.0.2:1080", logLevel: "debug" })).status).toBe(200);
    expect(runtimeSettings.values).toMatchObject({ webProxy: proxy, logLevel: "debug", sensitiveValues: ["vps.example.org"] });
    // The fact-learning mode and the switch it replaced move together, whichever one a client sends.
    expect((await browser.call("settings", "PUT", { factLearningMode: "confirm" })).status).toBe(200);
    expect(runtimeSettings.values).toMatchObject({ factLearningMode: "confirm", autoExtractEnabled: true });
    expect((await browser.call("settings", "PUT", { autoExtractEnabled: false })).status).toBe(200);
    expect(runtimeSettings.values).toMatchObject({ factLearningMode: "off", autoExtractEnabled: false });
    expect((await browser.call("settings", "PUT", { autoExtractEnabled: true })).status).toBe(200);
    expect(runtimeSettings.values).toMatchObject({ factLearningMode: "auto", autoExtractEnabled: true });
    expect((await browser.call("settings", "PUT", { learningMode: "off", learningDailyTokens: 0 })).status).toBe(200);
    expect(runtimeSettings.values).toMatchObject({ learningMode: "off", learningDailyTokens: 0 });
    for (const bad of [{ factLearningMode: "always" }, { learningDailyTokens: -5 }]) {
      expect((await browser.call("settings", "PUT", bad)).status).toBe(400);
    }
    // A second instance reads the same document back from the database.
    expect(new RuntimeSettings(repos.settings).values).toEqual(runtimeSettings.values);
    for (const bad of [{ webProxy: "ftp://x" }, { logLevel: "loud" }, { rateLimitUserPerMin: -1 }, { unknown: true }]) {
      expect((await browser.call("settings", "PUT", bad)).status).toBe(400);
    }
    expect((await browser.call("settings", "PUT", { webProxy: null })).status).toBe(200);
    expect(runtimeSettings.values.webProxy).toBeNull();
    expect(maskProxyPassword("http://user@host:8080")).toBe("http://user@host:8080");
    expect(maskProxyPassword(null)).toBeNull();
  });

  test("the sandbox file view is redacted and stays inside the sandbox", async () => {
    const { deps, repos } = fixture();
    const dataDir = mkdtempSync(join(tmpdir(), "tgseek-sbx-files-"));
    try {
      // Off: the view still works, and an empty tree is an empty listing.
      const off = new RuntimeSettings(repos.settings);
      const sandbox = new SandboxRunner({ dataDir, settings: () => off.values });
      deps.sandbox = sandbox;
      const browser = client(serve(deps).base);
      expect((await browser.call("sandbox/files")).status).toBe(401);
      await browser.login();
      expect(await (await browser.call("sandbox/files")).json()).toMatchObject({ path: ".", entries: [], truncated: false, summary: { tmpState: "missing", totalListed: 0 } });

      const secret = "sbx-view-secret-9931";
      registerSecret(secret);
      const root = sandbox.ensureRoot();
      mkdirSync(join(root, "out"));
      writeFileSync(join(root, "out", "report.txt"), `total ${secret}`);
      writeFileSync(join(root, "out", "image.bin"), Buffer.from([0, 1, 2, 3]));
      writeFileSync(join(dataDir, ".secret_key"), "k".repeat(64));
      writeFileSync(join(dataDir, "outside.txt"), "private");

      const listed = await (await browser.call("sandbox/files?path=out")).json();
      expect(listed.path).toBe("out");
      expect(listed.entries.map((e: { name: string; type: string; size: number }) => [e.name, e.type, e.size])).toEqual([["image.bin", "file", 4], ["report.txt", "file", 26]]);
      const preview = await (await browser.call("sandbox/files/preview?path=out/report.txt")).json();
      expect(preview).toMatchObject({ path: "out/report.txt", content: "total <redacted>", binary: false, truncated: false });
      expect(await (await browser.call("sandbox/files/preview?path=out/image.bin")).json()).toMatchObject({ binary: true, content: "" });
      const download = await browser.call("sandbox/files/download?path=out/report.txt");
      expect(download.headers.get("content-disposition")).toContain("attachment");
      expect(download.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await download.text()).toBe("total <redacted>");
      // The whole tree shows the owner workspace as one of its folders.
      const all = await (await browser.call("sandbox/files?area=all")).json();
      expect(all.entries.some((e: { type: string }) => e.type === "dir")).toBe(true);
      // Nothing outside the sandbox, by path or by area.
      for (const bad of ["sandbox/files?path=../..", "sandbox/files/preview?path=../../outside.txt", "sandbox/files/preview?path=../../.secret_key",
        "sandbox/files/download?area=all&path=../.secret_key", "sandbox/files?area=data", "sandbox/files/preview?path=out/missing.txt"]) {
        const res = await browser.call(bad);
        expect([bad, res.status >= 400 && res.status < 500]).toEqual([bad, true]);
        expect(await res.text()).not.toContain("private");
      }
      // Preview is GET only and deletion requires the explicit batch route.
      expect((await browser.call("sandbox/files?path=out", "DELETE")).status).toBeGreaterThanOrEqual(400);
      expect((await browser.call("sandbox/files/preview?path=out/report.txt", "POST", {})).status).toBeGreaterThanOrEqual(400);
      expect(readFileSync(join(root, "out", "report.txt"), "utf8")).toBe(`total ${secret}`);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("sandbox settings are hot-applied and the workspace reset needs a session and CSRF", async () => {
    const { deps, repos } = fixture();
    const runtimeSettings = deps.runtimeSettings = new RuntimeSettings(repos.settings);
    const resets: number[] = [];
    deps.sandbox = { resetWorkspace: () => { resets.push(1); } };
    const browser = client(serve(deps).base);
    expect((await browser.call("sandbox/reset", "POST")).status).toBe(401);
    await browser.login();
    const saved = await browser.call("settings", "PUT", { sandboxEnabled: true, sandboxTimeoutSec: 60 });
    expect(saved.status).toBe(200);
    expect(runtimeSettings.values).toMatchObject({ sandboxEnabled: true, sandboxTimeoutSec: 60, sandboxMaxOutputBytes: 65536 });
    for (const bad of [{ sandboxTimeoutSec: 4 }, { sandboxTimeoutSec: 601 }, { sandboxMaxOutputBytes: 1024 }, { sandboxEnabled: "yes" }]) {
      expect((await browser.call("settings", "PUT", bad)).status).toBe(400);
    }
    expect((await browser.call("sandbox/reset", "POST", undefined, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect(resets).toHaveLength(0);
    const reset = await browser.call("sandbox/reset", "POST");
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({ ok: true });
    expect(resets).toHaveLength(1);
    // Without a launcher report the console learns nothing about the kernel.
    expect(await (await browser.call("sandbox/status")).json()).toEqual({ sandbox: null });
  });

  test("the toolbox listing carries the cap set in the runtime settings at once (TB-4)", async () => {
    const { deps } = fixture();
    const settings = deps.runtimeSettings = new RuntimeSettings((deps.repos as Repos).settings);
    const box = mkdtempSync(join(tmpdir(), "tgseek-toolbox-cap-"));
    try {
      const manager = new ToolboxManager({ toolbox: box, maxBytes: () => Math.floor(settings.values.sandboxToolboxMaxGiB * 1024 ** 3) });
      manager.ensure();
      deps.sandbox = { resetWorkspace: () => undefined, tools: manager };
      const browser = client(serve(deps).base);
      await browser.login();
      const read = async () => (await (await browser.call("sandbox/toolbox")).json() as { toolbox: { maxBytes: number } }).toolbox.maxBytes;
      expect(await read()).toBe(10 * 1024 ** 3);
      expect((await browser.call("settings", "PUT", { sandboxToolboxMaxGiB: 2 })).status).toBe(200);
      expect(await read()).toBe(2 * 1024 ** 3);
      expect((await browser.call("settings", "PUT", { sandboxToolboxMaxGiB: 0.5 })).status).toBe(200);
      expect(await read()).toBe(0.5 * 1024 ** 3);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });

  test("the toolbox is listed, rescanned and a tool removed through the console (TB-4)", async () => {
    const { deps } = fixture();
    const box = mkdtempSync(join(tmpdir(), "tgseek-toolbox-api-"));
    try {
      const manager = new ToolboxManager({ toolbox: box, maxBytes: () => 8 * 1024 * 1024 });
      manager.ensure();
      mkdirSync(join(box, "lib/node_modules/left-pad"), { recursive: true });
      writeFileSync(join(box, "lib/node_modules/left-pad/package.json"), JSON.stringify({ name: "left-pad", version: "1.3.0" }));
      writeFileSync(join(box, "lib/node_modules/left-pad/index.js"), "x".repeat(2048));
      deps.sandbox = { resetWorkspace: () => undefined, tools: manager };
      const browser = client(serve(deps).base);
      expect((await browser.call("sandbox/toolbox")).status).toBe(401);
      await browser.login();
      // The first listing scans, so a tool installed by hand shows up.
      const listed = await (await browser.call("sandbox/toolbox")).json() as { toolbox: { maxBytes: number; over: boolean; tools: Array<{ id: string; name: string; version: string; kind: string; sizeBytes: number; installCmd: string }> } };
      expect(listed.toolbox.maxBytes).toBe(8 * 1024 * 1024);
      expect(listed.toolbox.over).toBe(false);
      expect(listed.toolbox.tools.find((t) => t.id === "npm:left-pad")).toMatchObject({ name: "left-pad", version: "1.3.0", kind: "npm", installCmd: "npm install -g left-pad@1.3.0" });
      expect(listed.toolbox.tools.find((t) => t.id === "npm:left-pad")!.sizeBytes).toBeGreaterThanOrEqual(2048);
      // A rescan needs the session and the CSRF token.
      expect((await browser.call("sandbox/toolbox/scan", "POST", undefined, { "x-csrf-token": "wrong" })).status).toBe(403);
      expect((await browser.call("sandbox/toolbox/scan", "POST")).status).toBe(200);
      expect((await browser.call("sandbox/toolbox/scan", "GET")).status).toBe(404);
      // Removal: CSRF first, then the tool goes, with how to get it back; the same id is then not found.
      expect((await browser.call("sandbox/toolbox/npm%3Aleft-pad", "DELETE", undefined, { "x-csrf-token": "wrong" })).status).toBe(403);
      expect(existsSync(join(box, "lib/node_modules/left-pad"))).toBe(true);
      const removed = await browser.call("sandbox/toolbox/npm%3Aleft-pad", "DELETE");
      expect(removed.status).toBe(200);
      const body = await removed.json() as { removed: { installCmd: string }; toolbox: { tools: Array<{ id: string }>; history: Array<{ id: string }> } };
      expect(body.removed.installCmd).toBe("npm install -g left-pad@1.3.0");
      expect(body.toolbox.tools.some((t) => t.id === "npm:left-pad")).toBe(false);
      expect(body.toolbox.history.at(-1)!.id).toBe("npm:left-pad");
      expect(existsSync(join(box, "lib/node_modules/left-pad"))).toBe(false);
      expect((await browser.call("sandbox/toolbox/npm%3Aleft-pad", "DELETE")).status).toBe(404);
      expect((await browser.call("sandbox/toolbox/%E0%A4%A", "DELETE")).status).toBe(400);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
    // Without a sandbox there is nothing to list.
    const { deps: bare } = fixture();
    const plain = client(serve(bare).base);
    await plain.login();
    expect((await plain.call("sandbox/toolbox")).status).toBe(503);
  });

  test("the sandbox status names what the kernel enforces and needs a session", async () => {
    const { deps } = fixture();
    const environment = { available: true, landlockAbi: 3, procVisible: false, proxyKernelEnforced: false, signalScope: false, network: "proxy" as const };
    deps.sandbox = { resetWorkspace: () => undefined, environment: () => environment };
    const browser = client(serve(deps).base);
    expect((await browser.call("sandbox/status")).status).toBe(401);
    await browser.login();
    const status = await browser.call("sandbox/status");
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ sandbox: environment });
    // With a runner that can wait for a proxy change in flight, the console gets the route in effect after it.
    const settledEnv = { ...environment, network: "blocked" as const };
    deps.sandbox = { resetWorkspace: () => undefined, environment: () => environment, currentEnvironment: async () => settledEnv };
    const after = client(serve(deps).base);
    await after.login();
    expect(await (await after.call("sandbox/status")).json()).toEqual({ sandbox: settledEnv });
  });

  test("sandbox v2 settings: presets, quotas and the workspace mount validate through /api/settings", async () => {
    const { deps, repos } = fixture();
    const runtimeSettings = deps.runtimeSettings = new RuntimeSettings(repos.settings);
    const browser = client(serve(deps).base);
    await browser.login();
    const patch = {
      sandboxMode: "owner_anywhere", sandboxTimeoutSec: 600, sandboxMountEnabled: true,
      sandboxCodeTimeoutSec: 45, sandboxCodeMaxOutputBytes: 16384, sandboxCodeAllowNetwork: true,
    };
    const saved = await browser.call("settings", "PUT", patch);
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { settings: unknown }).settings).toMatchObject({ ...patch, sandboxEnabled: true });
    expect(runtimeSettings.values).toMatchObject(patch);
    expect(new RuntimeSettings(repos.settings).values).toMatchObject(patch);
    expect(((await (await browser.call("settings")).json()) as { settings: unknown }).settings).toMatchObject({ ...patch, sandboxEnabled: true });
    // Switching the preset off keeps the quotas and reports the compatibility flag.
    expect(((await (await browser.call("settings", "PUT", { sandboxMode: "off" })).json()) as { settings: unknown }).settings).toMatchObject({ sandboxMode: "off", sandboxEnabled: false, sandboxCodeTimeoutSec: 45 });
    for (const bad of [
      { sandboxMode: "everywhere" }, { sandboxTimeoutSec: 601 }, { sandboxCodeTimeoutSec: 61 }, { sandboxCodeTimeoutSec: 0 },
      { sandboxCodeMaxOutputBytes: 65537 }, { sandboxCodeAllowNetwork: "yes" }, { sandboxMountEnabled: 1 },
      { sandboxMaxProcs: 15 }, { sandboxMaxCpuSec: 14_401 }, { sandboxMaxMemMiB: 255 }, { sandboxCodeMaxProcs: 513 },
      { sandboxCodeMaxCpuSec: 4 }, { sandboxCodeMaxMemMiB: 4097 }, { sandboxEnv: { PATH: "/x" } }, { sandboxEnv: { "bad-name": "x" } },
      { sandboxEnv: ["A=1"] }, { proxyRouting: { webAndPlugins: "inherit", llm: "direct", channelsDefault: "inherit", sandbox: "sometimes", providers: {} } },
    ]) {
      expect((await browser.call("settings", "PUT", bad)).status).toBe(400);
    }
    expect(runtimeSettings.values).toMatchObject({ sandboxMode: "off", sandboxTimeoutSec: 600 });
    const limits = { sandboxMaxProcs: 256, sandboxMaxCpuSec: 600, sandboxMaxMemMiB: 4096, sandboxCodeMaxProcs: 32, sandboxCodeMaxCpuSec: 30,
      sandboxCodeMaxMemMiB: 384, sandboxEnv: { PIP_INDEX_URL: "https://pypi.example.org/simple" } };
    expect(((await (await browser.call("settings", "PUT", limits)).json()) as { settings: unknown }).settings).toMatchObject(limits);
    const secret = "sbx-console-secret-5512";
    registerSecret(secret);
    const refused = await browser.call("settings", "PUT", { sandboxEnv: { TOKEN: secret } });
    expect(refused.status).toBe(400);
    expect(await refused.text()).not.toContain(secret);
    expect(runtimeSettings.values.sandboxEnv).toEqual(limits.sandboxEnv);
  });

  test("channels, owner identities and pairing codes", async () => {
    const { deps, repos } = fixture();
    const pairing = deps.pairing = new OwnerPairing(repos.pairingCodes, repos.owners);
    repos.channels.create({ id: "main", platform: PLATFORM, pluginId: "channel-fake", name: "Main", enabled: true, config: { mode: "polling" } });
    const browser = client(serve(deps).base);
    expect((await browser.call("channels")).status).toBe(401);
    await browser.login();
    expect(await (await browser.call("channels")).json()).toMatchObject({
      channels: [{ id: "main", platform: PLATFORM, enabled: true, config: { mode: "polling" }, health: { instanceId: "main", running: true } }],
      owners: [{ channelInstanceId: INSTANCE, platformUserId: OWNER_ID }],
    });
    const issued = await browser.call("owners/pairing-code", "POST");
    expect(issued.status).toBe(201);
    const { code, expiresAt } = await issued.json() as { code: string; expiresAt: number };
    expect(expiresAt).toBeGreaterThan(Date.now());
    // The code makes whoever sends it to the bot in a direct chat an owner of that channel instance.
    expect(pairing.redeem({ instanceId: "main", platform: PLATFORM, userId: "4242", displayName: "Second" }, code)).toBe("paired");
    expect(pairing.redeem({ instanceId: "main", platform: PLATFORM, userId: "4343", displayName: "Third" }, code)).toBe("invalid");
    expect(deps.owners.isOwner("main", "4242")).toBe(true);
    expect((await (await browser.call("owners")).json() as { owners: unknown[] }).owners).toHaveLength(2);
    expect((await browser.call("owners/main/4242", "DELETE")).status).toBe(200);
    expect((await browser.call("owners/main/4242", "DELETE")).status).toBe(404);
    expect(deps.owners.isOwner("main", "4242")).toBe(false);

    // Manual binding: the console can name a platform user id directly.
    const bound = await browser.call("owners", "POST", { instanceId: "main", userId: "5151", displayName: "Manual" });
    expect(bound.status).toBe(201);
    expect(await bound.json()).toMatchObject({ owner: { channelInstanceId: "main", platform: PLATFORM, platformUserId: "5151", displayName: "Manual", verifiedVia: "web_admin" } });
    expect(deps.owners.isOwner("main", "5151")).toBe(true);
    expect((await browser.call("owners", "POST", { instanceId: "ghost", userId: "1" })).status).toBe(404);
    expect((await browser.call("owners", "POST", { instanceId: "main", userId: "bad id!" })).status).toBe(400);
    expect((await browser.call("owners/main/5151", "DELETE")).status).toBe(200);
  });
});

test("MCP REST routes manage persisted configuration and expose Vault consumer metadata", async () => {
  const { deps, repos } = fixture();
  const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const executor = new ToolExecutor([], silentLog);
  deps.mcp = new McpManager(repos.mcpServers, executor, { vault, allowDangerousPlugins: false, log: silentLog });
  disposers.push(() => deps.mcp!.close());
  const browser = client(serve(deps).base);
  expect((await browser.call("mcp/servers")).status).toBe(401);
  await browser.login();
  expect(await (await browser.call("mcp/servers")).json()).toEqual({ servers: [] });
  const path = "mcp/servers/sample";
  const server = { id: "sample", url: "http://127.0.0.1:8788/mcp", name: "Example" };
  const created = await browser.call("mcp/servers", "POST", server);
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ server: {
    ...server, transport: "streamable-http", command: null, args: [], env: {}, envSecrets: {}, headers: {},
    enabled: false, allowPrivateNetwork: false, secretName: null, headerName: "Authorization", headerScheme: "Bearer",
    capabilities: ["system"], scopes: ["dm"], ownerDmOnly: true,
    trusted: false, allowedReadTools: [], allowedWriteTools: [], allowedDestructiveTools: [], disabledTools: [], askTools: [], resources: false,
    proxyMode: "inherit", timeoutMs: 20_000,
    status: "disabled", confinement: null, lastSyncAt: null, lastError: null, tools: [],
  } });
  expect((await browser.call("mcp/servers", "POST", server)).status).toBe(409);
  expect(await (await browser.call("secrets/consumers")).json()).toMatchObject({
    consumers: [{ id: "mcp:sample", type: "mcp", label: "Example", installed: true }],
  });
  const secret = await browser.call("secrets", "POST", {
    name: "mcp-token", kind: "bearer_token", value: "mcp-test-secret", allowedConsumers: ["mcp:sample"],
  });
  expect(secret.status).toBe(201);
  expect(await secret.text()).not.toContain("mcp-test-secret");
  const patched = await browser.call(path, "PATCH", { enabled: true, secretName: "mcp-token" });
  expect(await patched.json()).toMatchObject({ server: { status: "error", enabled: true, secretName: "mcp-token" } });
  expect((await browser.call(path, "PATCH", { id: "wrong" })).status).toBe(400);
  expect(await (await browser.call(path + "/sync", "POST")).json()).toMatchObject({ server: { status: "error" } });
  expect(await (await browser.call(path, "DELETE")).json()).toEqual({ removed: true });
  expect(await (await browser.call("mcp/servers")).json()).toEqual({ servers: [] });
  expect((await browser.call(path + "/sync", "POST")).status).toBe(404);
});

function seedChat(repos: Repos, chatId: string, isMember = false) {
  const scope = groupScope(chatId);
  const userId = chatId.replace("-", "") + "0";
  repos.settings.rememberChat({ ...chatOf(chatId, scope), username: null, isMember });
  repos.memories.save({ scopeKey: scope, fact: "purge searchable text", targetUserId: null, createdBy: OWNER_ID });
  repos.acl.grant(scope, "role", "chat_admin", ["chat"], OWNER_ID);
  repos.acl.upsertUser({ platform: PLATFORM, userId, username: null, displayName: "member", isBot: false, lastSeenScope: scope });
  for (const threadId of ["", "3"]) {
    const messageId = threadId === "" ? "1" : "4";
    repos.messages.upsert({
      scopeKey: scope, messageId, senderId: userId, senderName: "member", kind: "text", content: "history",
      replyToId: null, createdAt: 1, threadId,
    });
    repos.summaries.upsert({ scopeKey: scope, threadId, summary: "summary", lastMsgId: messageId, msgCount: 1 });
  }
  repos.verifications.put({
    scopeKey: scope, userId, mode: "member", promptRef: { instanceId: INSTANCE, chatId, messageId: "1" },
    correctIdx: 0, attemptsLeft: 2, expiresAt: Date.now() + 60_000,
  });
  repos.pluginKv.set("ext-demo", scope, "item", "true");
  return { scope, userId };
}

const purgeJob = (scopeKey: string) => ({
  title: "purge job", scopeKey, createdBy: OWNER_ID, jobKind: "digest" as const,
  cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "", allowedTools: [], params: {},
});

describe("join verification API", () => {
  test("lists and updates the verification settings of one conversation", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-20", true);
    const browser = client(serve(deps).base);
    const route = `chats/${encodeURIComponent(scope)}/verification`;
    expect((await browser.call(route, "PUT", { enabled: false })).status).toBe(401);
    await browser.login();
    const listed = (await (await browser.call("chats")).json()) as { chats: Array<{ scopeKey: string; verifyEnabled: boolean; verifyTimeoutSec: number }> };
    expect(listed.chats.find((chat) => chat.scopeKey === scope)).toMatchObject({ verifyEnabled: true, verifyTimeoutSec: 120 });
    const saved = await browser.call(route, "PUT", { enabled: false });
    expect(await saved.json()).toEqual({ scopeKey: scope, verifyEnabled: false, verifyTimeoutSec: 120, profileCheckEnabled: false, spamReview: "off" });
    expect(await (await browser.call(route, "PUT", { timeoutSec: 45 })).json()).toEqual({ scopeKey: scope, verifyEnabled: false, verifyTimeoutSec: 45, profileCheckEnabled: false, spamReview: "off" });
    expect(await (await browser.call(route, "PUT", { profileCheckEnabled: true })).json()).toEqual({ scopeKey: scope, verifyEnabled: false, verifyTimeoutSec: 45, profileCheckEnabled: true, spamReview: "off" });
    expect(await (await browser.call(route)).json()).toEqual({ scopeKey: scope, verifyEnabled: false, verifyTimeoutSec: 45, profileCheckEnabled: true, spamReview: "off" });
    expect((await browser.call(route, "PUT", { timeoutSec: 5 })).status).toBe(400);
    expect((await browser.call(route, "PUT", { spamReview: "auto" })).status).toBe(400);
    expect((await browser.call(route.replace("%3Achat%3A", "%3Adm%3A"), "PUT", { spamReview: "ban" })).status).toBe(400);
    expect((await browser.call("chats/global/verification", "PUT", { enabled: true })).status).toBe(400);
    expect((await browser.call(`chats/${encodeURIComponent(groupScope("-999"))}/verification`, "PUT", { enabled: true })).status).toBe(404);
    expect(repos.settings.getChat(scope)).toMatchObject({ verifyEnabled: false, verifyTimeoutSec: 45, profileCheckEnabled: true, spamReview: "off" });
    for (const spamReview of ["log", "delete", "ban", "off"] as const) {
      expect(await (await browser.call(route, "PUT", { spamReview })).json()).toMatchObject({ spamReview, profileCheckEnabled: true });
      expect(repos.settings.getChat(scope)?.spamReview).toBe(spamReview);
    }
  });
});

describe("question library API (DU-93)", () => {
  test("shows counts and ages, generates and rotates, and refuses without a guard model", async () => {
    const { deps } = fixture();
    const calls: unknown[][] = [];
    const library = { locale: "zh-CN" as const, size: 3, target: 30, modelReady: true, pausedUntil: 0, oldestAt: 1_000, newestAt: 2_000 };
    const verifyPool = {
      status: () => [library],
      generate: (locale: string, count: number, payer?: unknown) => {
        calls.push(["generate", locale, count, payer]);
        library.target = Math.min(200, library.target + count);
        return library;
      },
      rotate: (locale: string, count: number, payer?: unknown) => {
        calls.push(["rotate", locale, count, payer]);
        const removed = Math.min(library.size, count);
        library.size -= removed;
        return { ...library, removed };
      },
    };
    const browser = client(serve({ ...deps, verifyPool }).base);
    expect((await browser.call("verification/pool")).status).toBe(401);
    await browser.login();
    expect(await (await browser.call("verification/pool")).json()).toEqual({ libraries: [library] });
    expect(await (await browser.call("verification/pool", "POST", { action: "generate", count: 5 })).json()).toEqual({
      ok: true, action: "generate", language: "zh-CN", requested: 5, addedTarget: 5, removed: 0, size: 3, target: 35, pausedUntil: 0, libraries: [library],
    });
    expect(await (await browser.call("verification/pool", "POST", { action: "rotate", count: 2, language: "en" })).json()).toEqual({
      ok: true, action: "rotate", language: "en", requested: 2, addedTarget: 0, removed: 2, size: 1, target: 35, pausedUntil: 0, libraries: [library],
    });
    // Written on the installation's account: no conversation or person pays for it.
    expect(calls).toEqual([["generate", "zh-CN", 5, undefined], ["rotate", "en", 2, undefined]]);
    expect((await browser.call("verification/pool", "POST", { action: "generate", count: 0 })).status).toBe(400);
    expect((await browser.call("verification/pool", "POST", { action: "generate", count: 51 })).status).toBe(400);
    expect((await browser.call("verification/pool", "POST", { action: "status", count: 1 })).status).toBe(400);
    library.target = 195;
    for (const addedTarget of [5, 0]) {
      const answer = await browser.call("verification/pool", "POST", { action: "generate", count: 10 });
      expect(await answer.json()).toMatchObject({ requested: 10, addedTarget, size: 1, target: 200 });
    }
    library.modelReady = false;
    expect((await browser.call("verification/pool", "POST", { action: "rotate", count: 2 })).status).toBe(409);
    expect(calls).toHaveLength(4);
    // An installation without a library says so.
    const bare = client(serve(deps).base);
    await bare.login();
    expect((await bare.call("verification/pool")).status).toBe(404);
  });
});

describe("conversation settings and onboarding API (v0.6.3)", () => {
  test("conversation reasoning effort persists and can return to the slot default", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-21", true);
    const browser = client(serve(deps).base);
    const route = `chats/${encodeURIComponent(scope)}/conversation`;
    await browser.login();
    for (const reasoningEffort of ["low", "high", null]) {
      expect(await (await browser.call(route, "PUT", { reasoningEffort })).json()).toMatchObject({ reasoningEffort });
      expect((await browser.call(route, "PUT", { reasoningEffort: "invalid" })).status).toBe(400);
      expect(await (await browser.call(route)).json()).toMatchObject({ reasoningEffort });
    }
  });

  test("engagement, the language of notices and streaming of one conversation", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-21", true);
    const browser = client(serve(deps).base);
    const route = `chats/${encodeURIComponent(scope)}/conversation`;
    expect((await browser.call(route)).status).toBe(401);
    await browser.login();
    const defaults = { scopeKey: scope, chatType: "group", engagement: "followup", followupWindowSec: 180, locale: null, streaming: "auto", whileBusy: "queue", voiceReply: "off", selfMuteMaxSec: 0, selfKick: false, selfDeleteMaxMin: 0, selfRemind: false, allowModRequests: false, allowMemberMusic: false, allowMemberVideo: false, modelOverride: null, reasoningEffort: null, defaultLocale: "zh-CN" };
    expect(await (await browser.call(route)).json()).toEqual(defaults);
    expect(await (await browser.call(route, "PUT", { engagement: "strict", followupWindowSec: 60 })).json()).toEqual({ ...defaults, engagement: "strict", followupWindowSec: 60 });
    expect(await (await browser.call(route, "PUT", { locale: "en", streaming: "off" })).json()).toEqual({ ...defaults, engagement: "strict", followupWindowSec: 60, locale: "en", streaming: "off" });
    // Back to the installation's language; what was not named stays.
    expect(await (await browser.call(route, "PUT", { locale: null })).json()).toMatchObject({ locale: null, streaming: "off", engagement: "strict" });
    // A message while an answer is being written: queued by default, or handed to the running turn.
    expect(await (await browser.call(route, "PUT", { whileBusy: "steer" })).json()).toMatchObject({ whileBusy: "steer", streaming: "off" });
    expect(await (await browser.call(route, "PUT", { whileBusy: "queue" })).json()).toMatchObject({ whileBusy: "queue" });
    // Voice replies: off, for a voice message, or always.
    expect(await (await browser.call(route, "PUT", { voiceReply: "voice" })).json()).toMatchObject({ voiceReply: "voice", whileBusy: "queue" });
    expect(await (await browser.call(route, "PUT", { voiceReply: "always" })).json()).toMatchObject({ voiceReply: "always" });
    expect(await (await browser.call(route, "PUT", { voiceReply: "off" })).json()).toMatchObject({ voiceReply: "off" });
    expect((await browser.call(route, "PUT", { voiceReply: "loud" })).status).toBe(400);
    for (const bad of [{ followupWindowSec: 5 }, { followupWindowSec: 5_000 }, { engagement: "smart" }, { locale: "fr" }, { streaming: "on" }, { whileBusy: "interrupt" }, { verifyEnabled: false }]) {
      expect((await browser.call(route, "PUT", bad)).status).toBe(400);
    }
    // Members muting themselves: a limit in seconds, 0 for off, never above one day.
    expect(await (await browser.call(route, "PUT", { selfMuteMaxSec: 3600 })).json()).toMatchObject({ selfMuteMaxSec: 3600, streaming: "off", engagement: "strict" });
    for (const bad of [{ selfMuteMaxSec: -1 }, { selfMuteMaxSec: 86_401 }, { selfMuteMaxSec: 1.5 }, { selfMuteMaxSec: "600" }]) {
      expect((await browser.call(route, "PUT", bad)).status).toBe(400);
    }
    expect(repos.settings.getChat(scope)!.selfMuteMaxSec).toBe(3600);
    expect(await (await browser.call(route, "PUT", { selfMuteMaxSec: 0 })).json()).toMatchObject({ selfMuteMaxSec: 0 });
    expect((await browser.call("chats/global/conversation")).status).toBe(400);
    expect((await browser.call(`chats/${encodeURIComponent(groupScope("-999"))}/conversation`, "PUT", { streaming: "off" })).status).toBe(404);
    expect(repos.settings.getChat(scope)).toMatchObject({ engagement: "strict", followupWindowSec: 60, locale: null, streaming: "off" });
  });

  test("the onboarding routes need a session and write the access choice", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-22", true);
    // The seed opens the group to its admins; this test starts from a group nobody decided about.
    repos.acl.revoke(scope, "role", "chat_admin");
    const browser = client(serve(deps).base);
    expect((await browser.call("onboarding")).status).toBe(401);
    expect((await browser.call("onboarding/access", "PUT", { scopeKey: scope, access: "everyone" })).status).toBe(401);
    expect((await browser.call("search/status")).status).toBe(401);
    await browser.login();
    const state = (await (await browser.call("onboarding")).json()) as { access: Array<{ scopeKey: string; access: string; decided: boolean }>; hints: Array<{ code: string }>; testMessage: unknown };
    expect(state.access.find((chat) => chat.scopeKey === scope)).toMatchObject({ access: "owner", decided: false });
    expect(state.hints.map((hint) => hint.code)).toContain("access_closed");
    expect(state.testMessage).toEqual({ sentAt: null, owners: 1 });
    // A write without the CSRF token is refused like any other.
    expect((await browser.call("onboarding/access", "PUT", { scopeKey: scope, access: "everyone" }, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect(repos.acl.list(scope)).toEqual([]);
    expect(await (await browser.call("onboarding/access", "PUT", { scopeKey: scope, access: "everyone" })).json()).toEqual({ scopeKey: scope, access: "everyone", decided: true });
    expect(repos.acl.getRule(scope, "role", "everyone")).toMatchObject({ capabilities: ["chat"] });
    // This fixture has no channel to send through and no search service.
    expect((await browser.call("onboarding/test-message", "POST")).status).toBe(503);
    expect((await browser.call("search/status")).status).toBe(503);
  });
});

describe("departed-chat purge API", () => {
  test("requires exact string confirmation and deletes only selected records for the exact scope", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-10");
    const neighbor = seedChat(repos, "-100");
    // Same chat id, another scope type and another channel instance: neither is the purged conversation.
    const sameIdChannel = scopeKeyOf(INSTANCE, "channel", "-10");
    const sameIdElsewhere = groupScope("-10", "second");
    for (const scopeKey of [sameIdChannel, sameIdElsewhere]) {
      repos.memories.save({ scopeKey, fact: "same number different scope", targetUserId: null, createdBy: OWNER_ID });
    }
    const disabled = repos.jobs.create(purgeJob(scope));
    repos.jobs.setEnabled(disabled.id, false);
    const browser = client(serve(deps).base);
    const route = `chats/${encodeURIComponent(scope)}/purge`;
    expect((await browser.call(route, "POST", { confirmChatId: "-10" })).status).toBe(401);
    await browser.login();
    expect((await browser.call(route, "POST", { confirmChatId: -10, memories: true })).status).toBe(400);
    expect((await browser.call(route, "POST", { confirmChatId: "-100", memories: true })).status).toBe(400);
    expect((await browser.call("chats/-10/purge", "POST", { confirmChatId: "-10", memories: true })).status).toBe(400);
    expect((await browser.call("chats/global/purge", "POST", { confirmChatId: "global", memories: true })).status).toBe(400);
    expect((await browser.call(route, "POST", { confirmChatId: "-10", memories: true }, { "x-csrf-token": "wrong" })).status).toBe(403);
    const response = await browser.call(route, "POST", { confirmChatId: "-10", memories: true, summaries: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true, deleted: { memories: 1, summaries: 2, messages: 0, sessionEvents: 0, episodes: 0, acl: 0, jobs: 0, chatRemoved: false },
    });
    expect(repos.memories.search(scope, "searchable")).toHaveLength(0);
    expect(repos.memories.listRecent(neighbor.scope)).toHaveLength(1);
    expect(repos.memories.listRecent(sameIdChannel)).toHaveLength(1);
    expect(repos.memories.listRecent(sameIdElsewhere)).toHaveLength(1);
    expect(repos.summaries.get(scope, "3")).toBeNull();
    expect(repos.summaries.get(neighbor.scope, "3")).not.toBeNull();
    expect(repos.messages.recent(scope, 5)).toHaveLength(2);
    expect(repos.acl.list(scope)).toHaveLength(1);
    expect(repos.jobs.get(disabled.id)).not.toBeNull();
    expect(repos.settings.getChat(scope)).not.toBeNull();
  });

  test("live membership wins and failed probes require a departed stored record", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-10");
    let live: "member" | "left" | undefined = "member";
    const probes: string[][] = [];
    deps.port = {
      identity: (instanceId) => (instanceId === INSTANCE ? { platform: PLATFORM, id: "44", name: "Bot", username: "bot" } : undefined),
      directory: () => ({
        async getMember(chatId, userId) {
          probes.push([chatId, userId]);
          if (!live) throw new Error("offline");
          return { id: userId, name: "Bot", isBot: true, status: live };
        },
      }),
    };
    const browser = client(serve(deps).base);
    await browser.login();
    const purge = () => browser.call(`chats/${encodeURIComponent(scope)}/purge`, "POST", { confirmChatId: "-10", memories: true });
    const liveConflict = await purge();
    expect(liveConflict.status).toBe(409);
    expect(await liveConflict.json()).toMatchObject({ code: "CHAT_STILL_MEMBER" });
    live = undefined;
    repos.settings.setMembership(scope, true);
    const storedConflict = await purge();
    expect(storedConflict.status).toBe(409);
    expect(await storedConflict.json()).toMatchObject({ code: "CHAT_STILL_MEMBER" });
    expect(repos.memories.listRecent(scope)).toHaveLength(1);
    live = "left";
    expect((await purge()).status).toBe(200);
    expect(repos.memories.listRecent(scope)).toHaveLength(0);
    repos.settings.setMembership(scope, false);
    live = undefined;
    expect((await purge()).status).toBe(200);
    expect(probes).toEqual(Array.from({ length: 4 }, () => ["-10", "44"]));
  });

  test("job conflicts leave all selected data intact, including disabled jobs during chat removal", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-10");
    const job = repos.jobs.create(purgeJob(scope));
    const browser = client(serve(deps).base);
    await browser.login();
    for (const removeChat of [false, true]) {
      if (removeChat) repos.jobs.setEnabled(job.id, false);
      const response = await browser.call(`chats/${encodeURIComponent(scope)}/purge`, "POST", {
        confirmChatId: "-10", memories: true, history: true, deleteJobs: false, removeChat,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "CHAT_HAS_JOBS" });
      expect(repos.memories.listRecent(scope)).toHaveLength(1);
      expect(repos.messages.recent(scope, 5)).toHaveLength(2);
      expect(repos.settings.getChat(scope)).not.toBeNull();
    }
  });

  test("full purge rolls back on failure, then cascades and detaches only matching jobs after commit", async () => {
    const { deps, repos } = fixture();
    const { scope, userId } = seedChat(repos, "-10");
    const neighbor = seedChat(repos, "-100");
    const actions = new ActionTokenStore({ repo: repos.actionTokens });
    actions.registerKind("demo", () => {});
    const issue = (scopeKey: string) => actions.issue({ scopeKey, kind: "demo", requiredCaps: "owner", payload: {} });
    const token = issue(scope);
    const cachedOnly = actions.issue({ scopeKey: scope, kind: "inline", requiredCaps: "owner", payload: {}, handler: () => {} });
    const neighborToken = issue(neighbor.scope);
    deps.actions = actions;
    repos.pluginKv.set("ext-demo", "", "item", "true");
    const scopedJob = repos.jobs.create(purgeJob(scope));
    const secondJob = repos.jobs.create(purgeJob(scope));
    const neighborJob = repos.jobs.create(purgeJob(neighbor.scope));
    for (const { id } of [scopedJob, secondJob, neighborJob]) {
      repos.taskStates.commitSuccess({
        jobId: id, playbookId: "watch", schemaVersion: 1, nextState: {}, lastSuccessfulRunAt: 1,
        run: { status: "success", startedAt: 1, finishedAt: 2, summary: "test", coverageGaps: [] },
      });
    }
    const tasks = new TaskTracker();
    const inFlight = Promise.withResolvers<AbortSignal>();
    const scheduler = new JobScheduler({
      repos, runner: { run: async (_job, { signal } = {}) => {
        inFlight.resolve(signal!);
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        return { status: "done", detail: "" };
      } },
      port: { sendHtml: async () => [] },
      tasks, shutdown: new AbortController().signal, timeZone: "UTC", owners: deps.owners as OwnerDirectory, log: silentLog,
    });
    disposers.push(() => scheduler.stop());
    scheduler.start();
    deps.jobs = scheduler;
    const browser = client(serve(deps).base);
    await browser.login();
    const purge = () => browser.call(`chats/${encodeURIComponent(scope)}/purge`, "POST", {
      confirmChatId: "-10", memories: true, summaries: true, history: true, acl: true, deleteJobs: true, removeChat: true,
    });
    expect(scheduler.runNow(secondJob.id)).toBe(true);
    const runningSignal = await inFlight.promise;
    repos.db.run("CREATE TRIGGER test_purge_failure BEFORE DELETE ON chat_configs BEGIN SELECT RAISE(ABORT, 'rollback'); END");
    expect((await purge()).status).toBe(500);
    expect(repos.taskStates.getState(secondJob.id)).not.toBeNull();
    expect(repos.memories.listRecent(scope)).toHaveLength(1);
    expect(actions.get(token)).toBeDefined();
    expect(scheduler.nextRun(secondJob.id)).not.toBeNull();
    expect(runningSignal.aborted).toBe(false);
    repos.db.run("DROP TRIGGER test_purge_failure");

    const response = await purge();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true, deleted: { memories: 1, summaries: 2, messages: 2, sessionEvents: 0, episodes: 0, acl: 1, jobs: 2, chatRemoved: true },
    });
    expect(runningSignal.aborted).toBe(true);
    expect(await tasks.idle(1_000)).toBe(true);
    for (const { id } of [scopedJob, secondJob]) {
      expect(repos.jobs.get(id)).toBeNull();
      expect(repos.taskStates.getState(id)).toBeNull();
      expect(repos.taskStates.listRuns(id)).toEqual([]);
      expect(scheduler.nextRun(id)).toBeNull();
    }
    expect(repos.settings.getChat(scope)).toBeNull();
    expect(repos.verifications.get(scope, userId)).toBeNull();
    expect(repos.acl.list(scope)).toEqual([]);
    expect(repos.messages.recent(scope, 5)).toEqual([]);
    expect(repos.actionTokens.get(token)).toBeNull();
    expect(actions.get(token)).toBeUndefined();
    expect(actions.get(cachedOnly)).toBeUndefined();
    expect(repos.pluginKv.get("ext-demo", scope, "item")).toBeNull();
    expect(repos.acl.getUser(PLATFORM, userId)?.lastSeenScope).toBeNull();
    expect(repos.settings.getChat(neighbor.scope)).not.toBeNull();
    expect(repos.verifications.get(neighbor.scope, neighbor.userId)).not.toBeNull();
    expect(repos.taskStates.listRuns(neighborJob.id)).toHaveLength(1);
    expect(scheduler.nextRun(neighborJob.id)).not.toBeNull();
    expect(repos.acl.getUser(PLATFORM, neighbor.userId)?.lastSeenScope).toBe(neighbor.scope);
    expect(actions.get(neighborToken)).toBeDefined();
    expect(repos.pluginKv.get("ext-demo", neighbor.scope, "item")).toBe("true");
    expect(repos.pluginKv.get("ext-demo", "", "item")).toBe("true");
    expect((await purge()).status).toBe(404);
  });
});

/** A temporary DATA_DIR for installed plugin bundles. */
function pluginDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-admin-plugins-"));
  disposers.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("compiled plugins are switched, configured and reloaded through the engine; the console itself is not a plugin", async () => {
  const registry = new PlaybookRegistry();
  const { deps, repos } = fixture({ playbooks: registry });
  registerSecret("ext-private-token-123");
  const ext = definePlugin({
    id: "ext-demo", name: "扩展示例", description: "示例扩展", kind: "extension", version: "1.2.0", defaultEnabled: false,
    configSchema: z.object({ limit: z.number().int().min(1).default(5), fail: z.boolean().default(false) }),
    contributions: () => ({ tools: ["ext_tool"], playbooks: ["ext-watch"], channels: [], intervals: 0, commands: [], events: [], skills: [], providers: [] }),
    inject: ["playbooks"],
    apply(ctx, cfg) {
      ctx.effect(() => ctx.playbooks.register({ ...sampleTemplate, id: "ext-watch" }, "ext-demo"));
      if (cfg.fail) throw new Error("setup failed with ext-private-token-123");
    },
  });
  const manager = new PluginManager(createKernel({ playbooks: registry }, silentLog), [ext], silentLog);
  disposers.push(() => manager.disposeAll());
  const engine = new PluginEngine({ dataDir: pluginDataDir(), manager, repos, log: silentLog, coreVersion: "0.4.0" });
  deps.plugins = manager;
  deps.pluginEngine = engine;
  const browser = client(serve(deps).base);
  await browser.login();
  const plugin = async (response: Response) => (await response.json() as { plugin: PluginView }).plugin;

  expect(await (await browser.call("plugins")).json()).toEqual({ plugins: [{
    id: "ext-demo", name: "扩展示例", description: "示例扩展", kind: "extension", version: "1.2.0", source: "compiled", removable: false,
    contributes: { tools: [], playbooks: [], channels: [], intervals: 0, commands: [], events: [], skills: [], providers: [] }, enabled: false, active: false, config: {},
    configSchema: expect.objectContaining({ type: "object" }), permissions: null, installed: null,
    risk: "safe", category: "general", state: "registered", templateIds: [],
    generation: 0, stateSince: expect.any(Number), lastMountedAt: null, lastStoppedAt: null, lastError: null,
    // Only an installed copy of a retired official plugin carries a notice.
    retired: null,
    // And only a marketplace item that was replaced by another carries this one.
    deprecated: null,
  }] });
  expect(await (await browser.call("plugins/ext-demo")).json()).toMatchObject({ plugin: { id: "ext-demo", source: "compiled" } });
  expect((await browser.call("plugins/absent")).status).toBe(404);

  // Web Admin is a resident service: there is nothing to switch off.
  const console_ = await browser.call("plugins/web-admin/disable", "POST");
  expect(console_.status).toBe(404);
  expect(await console_.json()).toMatchObject({ code: "PLUGIN_NOT_FOUND" });
  // The old switch endpoint is gone.
  expect((await browser.call("plugins/ext-demo/toggle", "POST", { enabled: true })).status).toBe(404);

  expect(await (await browser.call("playbooks")).json()).toEqual({ playbooks: [] });
  expect((await browser.call("plugins/absent/config", "PUT", { config: {} })).status).toBe(404);
  const disabledReload = await browser.call("plugins/ext-demo/reload", "POST");
  expect(disabledReload.status).toBe(409);
  expect(await disabledReload.json()).toMatchObject({ code: "PLUGIN_DISABLED" });
  const saved = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 7 } });
  expect(await plugin(saved)).toMatchObject({ enabled: false, active: false, config: { limit: 7 }, contributes: { playbooks: [] } });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ enabled: false, config: { limit: 7 } });

  const invalid = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 0 } });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ code: "INVALID_CONFIG", error: expect.stringMatching(/^Invalid settings: limit:/) });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ config: { limit: 7 } });

  const enabled = await browser.call("plugins/ext-demo/enable", "POST");
  expect(await plugin(enabled)).toMatchObject({ enabled: true, active: true, state: "active", generation: 1, config: { limit: 7 } });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ enabled: true });
  const reload = await browser.call("plugins/ext-demo/reload", "POST");
  expect(reload.status).toBe(200);
  expect(await plugin(reload)).toMatchObject({ risk: "safe", state: "active", generation: 2,
    lastMountedAt: expect.any(Number), lastStoppedAt: expect.any(Number), lastError: null, config: { limit: 7 } });

  expect(await (await browser.call("playbooks")).json()).toMatchObject({
    playbooks: [{ id: "ext-watch", plugin: "扩展示例", pluginId: "ext-demo", registered: true }],
  });
  expect(await (await browser.call("secrets/consumers")).json()).toMatchObject({
    consumers: [
      { id: "template:ext-watch", type: "template" },
      { id: "plugin:ext-demo", type: "plugin" },
      { id: "tool:ext_tool", type: "tool" },
    ],
  });

  // Settings the plugin does not start with are refused, and it keeps running with the old ones.
  const failed = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 2, fail: true } });
  expect(failed.status).toBe(409);
  const failure = await failed.json() as { error: string; code: string };
  expect(failure.code).toBe("PLUGIN_START_FAILED");
  expect(failure.error).toStartWith("The plugin did not start: setup failed with");
  expect(failure.error).not.toContain("ext-private-token-123");
  expect(await (await browser.call("plugins")).json()).toMatchObject({
    plugins: [{ enabled: true, active: true, state: "active", lastError: { code: "mount_failed", message: expect.any(String), at: expect.any(Number) }, config: { limit: 7 } }],
  });
  expect(registry.get("ext-watch")?.pluginId).toBe("ext-demo");

  // A change that cannot be saved is undone: what runs is what a restart would run.
  {
    using upsert = spyOn(repos.plugins, "upsert").mockImplementation(() => { throw new Error("disk full"); });
    const unsaved = await browser.call("plugins/ext-demo/disable", "POST");
    expect(unsaved.status).toBe(409);
    expect(await unsaved.json()).toMatchObject({ code: "PLUGIN_NOT_SAVED" });
    expect(upsert).toHaveBeenCalled();
  }
  expect(manager.status()[0]).toMatchObject({ enabled: true, active: true, contributes: { playbooks: ["ext-watch"] } });
  expect(manager.configOf("ext-demo")).toMatchObject({ limit: 7 });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ enabled: true, config: { limit: 7 } });

  // Compiled-in plugins are neither removed nor upgraded here.
  const removal = await browser.call("plugins/ext-demo", "DELETE");
  expect(removal.status).toBe(404);
  expect(await removal.json()).toMatchObject({ code: "PLUGIN_NOT_INSTALLED" });
  expect((await browser.call("marketplace")).status).toBe(503);
  expect(await plugin(await browser.call("plugins/ext-demo/disable", "POST"))).toMatchObject({ enabled: false, active: false });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ enabled: false });
});

test("permissions directory searches literal text, pages results, and reports inherited grants after a preset downgrade", async () => {
  const { deps, repos } = fixture();
  for (const id of ["7", "8"]) repos.acl.upsertUser({ platform: PLATFORM, userId: id, displayName: "Alice" + id, username: "u_" + id, isBot: false });
  const scopeKey = groupScope("-17");
  repos.settings.ensureChat(chatOf("-17", "People"));
  const browser = client(serve(deps).base);
  expect((await browser.call("permissions")).status).toBe(401);
  await browser.login();
  const users = await (await browser.call("permissions?directory=users&q=u_&limit=1&offset=1")).json() as { items: unknown[]; total: number };
  expect(users.total).toBe(2);
  expect(users.items).toHaveLength(1);
  expect(await (await browser.call("permissions?directory=chats&q=People")).json()).toMatchObject({
    directory: "chats", total: 1, items: [{ chatId: "-17", scopeKey, instanceId: INSTANCE }],
    presets: { viewer: ["chat"], moderator: ["chat", "mod"], automation: ["chat", "task"], admin: ["chat", "mod", "task", "acl"] },
    grantableCapabilities: ["chat", "mod", "acl", "task", "code"],
    roles: ["chat_admin", "everyone"],
  });
  // Numeric ids are accepted and stored as strings.
  const target = { scopeKey, subject: 7 };
  const grant = (data: object) => browser.call("permissions/grant", "PUT", data);
  expect(await (await grant({ ...target, preset: "admin" })).json()).toMatchObject({ subjectId: "7", capabilities: ["chat", "mod", "task", "acl"] });
  expect(await (await grant({ ...target, preset: "viewer" })).json()).toMatchObject({ capabilities: ["chat"] });
  for (const patch of [{ capabilities: ["system"] }, { preset: "viewer", capabilities: ["mod"] }, { preset: "system" }]) {
    expect((await grant({ ...target, ...patch })).status).toBe(400);
  }
  // In the global scope a user rule names its channel instance.
  expect((await grant({ scopeKey: "global", subject: "7", capabilities: ["task"] })).status).toBe(400);
  expect(await (await grant({ scopeKey: "global", subject: "7", instanceId: INSTANCE, capabilities: ["task"] })).json())
    .toMatchObject({ scopeKey: "global", subjectId: `${INSTANCE}:7` });
  await grant({ scopeKey, subject: "everyone", capabilities: ["mod"] });
  const inspect = () => browser.call(`permissions?scopeKey=${scopeKey}&subject=7`);
  expect(await (await inspect()).json()).toMatchObject({ explicitRule: { capabilities: ["chat"] }, effective: ["task", "chat", "mod"],
    sources: [{ kind: "rule", rule: { scopeKey: "global" } }, { kind: "rule", rule: { subjectId: "7" } },
      { kind: "rule", rule: { subjectId: "everyone" } }], previewStatus: "partial" });
  // The same user id on another channel instance inherits nothing from this one.
  const elsewhere = groupScope("-17", "second");
  expect(await (await browser.call(`permissions?scopeKey=${elsewhere}&subject=7`)).json()).toMatchObject({ explicitRule: null, effective: [] });
  await grant({ ...target, preset: "moderator" });
  expect(await (await browser.call("permissions/revoke", "DELETE", { ...target, capabilities: ["mod"] })).json()).toMatchObject({
    removed: true, remaining: { capabilities: ["chat"] },
  });
  expect(await (await browser.call("permissions/revoke", "DELETE", target)).json()).toEqual({ removed: true, remaining: null });
  expect(await (await inspect()).json()).toMatchObject({ explicitRule: null, effective: ["task", "mod"] });
  expect(await (await browser.call(`permissions?scopeKey=global&instanceId=${INSTANCE}&subject=${OWNER_ID}`)).json()).toMatchObject({
    explicitRule: null, effective: expect.arrayContaining(["system"]), sources: [{ kind: "owner" }], previewStatus: "complete",
  });
  // Being an owner on one channel instance says nothing about another.
  expect(await (await browser.call(`permissions?scopeKey=global&instanceId=second&subject=${OWNER_ID}`)).json()).toMatchObject({ effective: [], sources: [] });
  expect((await browser.call("permissions?subject=7")).status).toBe(400);
});

test("manual and nightly consolidation share one run, retain protected rows, and expose persisted results", async () => {
  const { deps, repos } = fixture();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const llm = new FakeLlm(async () => { started.resolve(); await resume.promise; return { text: '{"merges":[]}' }; });
  const tasks = new TaskTracker();
  const coordinator = deps.consolidation = new ConsolidationCoordinator(repos, { llm }, tasks);
  const key = groupScope("-21");
  const save = (scopeKey: string, fact: string, pinned = false, expiresAt: number | null = null) =>
    repos.memories.save({ scopeKey, targetUserId: null, createdBy: OWNER_ID, fact, pinned, expiresAt });
  for (let i = 0; i < 15; i++) save(key, "memory " + i);
  // A rule is never reviewed by the nightly pass, so it is not counted as waiting for one (DU-86).
  repos.memories.save({ scopeKey: key, targetUserId: null, createdBy: OWNER_ID, fact: "group rule", category: "rule" });
  save(key, "expired", false, 1);
  const pin = save(key, "pinned", true, 1);
  const global = save("global", "owner rule", false, 1);
  repos.summaries.upsert({ scopeKey: key, threadId: "42", summary: "sum", msgCount: 1, lastMsgId: "42" });
  const browser = client(serve(deps).base);
  await browser.login();
  const byKey = async () => new Map(((await (await browser.call("memories/scopes")).json()) as { scopes: Array<{ scopeKey: string }> })
    .scopes.map((scope) => [scope.scopeKey, scope]));
  const stats = await byKey();
  expect(stats.get(key)).toMatchObject({
    active: 16, expired: 2, pinned: 1, unreviewed: 15, nightlyEligible: true,
    summaryThreads: [{ threadId: "42", msgCount: 1, updatedAt: expect.any(Number) }],
  });
  expect(stats.get("global")).toMatchObject({ expired: 1, nightlyEligible: false, summaryThreads: [] });
  expect((await browser.call("memories/consolidate", "POST", { scopeKey: "global" })).status).toBe(400);
  const response = await browser.call("memories/consolidate", "POST", { scopeKey: key, mode: "full" });
  expect(response.status).toBe(202);
  const run = await response.json() as { runId: string; status: string };
  expect(run.status).toBe("running");
  try {
    await started.promise;
    expect((await browser.call("memories/consolidate", "POST", {})).status).toBe(409);
    expect(coordinator.start("nightly", "full")).toBeNull();
    expect(await (await browser.call("memories/consolidation/" + run.runId)).json()).toMatchObject({ ...run, report: null, finishedAt: null });
  } finally { resume.resolve(); await tasks.idle(2000); }
  expect(await (await browser.call("memories/consolidation/" + run.runId)).json()).toEqual({
    runId: run.runId, status: "success", scopeKey: key, source: "manual", mode: "full", startedAt: expect.any(Number), finishedAt: expect.any(Number),
    report: { scopes: 1, expired: 1, merged: 0, deduplicated: 0 },
  });
  expect((await browser.call("memories/consolidation/missing")).status).toBe(404);
  expect(repos.memories.purgeExpiredInScope(key)).toBe(0);
  expect(repos.memories.get(key, pin.id)).not.toBeNull();
  expect(repos.memories.get("global", global.id)).not.toBeNull();
  for (const scopeKey of [key, groupScope("-22")]) {
    for (let i = 0; i < 8; i++) save(scopeKey, "new memory " + i);
  }
  const { scopes } = await (await browser.call("memories/scopes")).json() as { scopes: Array<{ unreviewed: number; nightlyEligible: boolean }> };
  expect(scopes.reduce((count, scope) => count + scope.unreviewed, 0)).toBe(16);
  expect(scopes.some((scope) => scope.nightlyEligible)).toBe(false);
  const deterministic = await browser.call("memories/consolidate", "POST", {});
  expect(deterministic.status).toBe(202);
  await tasks.idle(2000);
  expect(coordinator.get((await deterministic.json() as { runId: string }).runId)).toMatchObject({ mode: "deterministic", scopeKey: null, status: "success" });
});

test("plugin and marketplace REST contract: review, approval, install, hot upgrade, upload, channels and removal", async () => {
  const { deps, repos } = fixture();
  const root = "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/";
  const served = new Map<string, TestPackage["bundle"] | string>();
  const publish = (packages: TestPackage[]) => {
    const items = packages.map((pkg) => {
      const id = String(pkg.manifest.id);
      const manifestText = JSON.stringify(pkg.manifest);
      const manifestUrl = `${root}plugins/${id}/plugin.json`;
      const bundleUrl = `${root}dist/${id}/${pkg.sha256}.mjs`;
      served.set(manifestUrl, manifestText);
      served.set(bundleUrl, pkg.bundle);
      const { entry: _entry, ...fields } = pkg.manifest;
      return { ...fields, manifestUrl, sha256: sha256Of(manifestText), bundleUrl, bundleSha256: pkg.sha256 };
    });
    served.set(OFFICIAL_SOURCE.url, JSON.stringify({ schemaVersion: 2, id: "official", name: "Official", items: [...items, { schemaVersion: 1, id: "old-declarative" }] }));
    return items;
  };
  const http = new ReadOnlyHttpClient({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: (async (url: URL) => {
      const body = served.get(url.href);
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    }) as unknown as typeof fetch,
  });
  const playbooks = deps.playbooks as PlaybookRegistry;
  const channels = new ChannelRegistry(silentLog);
  const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog);
  const manager = createPluginManager(createKernel({
    repos, playbooks, http, channels, channelDrivers, log: silentLog, tasks: new TaskTracker(), tools: new ToolExecutor([], silentLog),
    secrets: deps.secrets as SecretsVault, appConfig: { timeZone: "UTC" } as AppConfig,
  }, silentLog), silentLog, [definePlugin({
    id: "compiled-test", name: "Compiled", description: "Compiled", defaultEnabled: false, configSchema: z.object({}), apply() {},
  })]);
  disposers.push(async () => { await manager.disposeAll(); await channelDrivers.stopAll(); });
  await channels.startAll(() => undefined);
  const dataDir = pluginDataDir();
  const pluginEngine = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: "0.4.0" });
  const marketplace = new MarketplaceService(repos.settings, http, pluginEngine);
  const channelManager = new ChannelManager({ drivers: channelDrivers, repo: repos.channels, channels });
  const { base, server } = serve({ ...deps, plugins: manager, pluginEngine, marketplace, channelDrivers, channelManager });
  const api = client(base);
  expect((await api.call("marketplace")).status).toBe(401);
  expect((await api.call("plugins/demo/enable", "POST")).status).toBe(401);
  expect((await api.login()).status).toBe(200);
  async function json<T = Record<string, unknown>>(path: string, method = "GET", body?: unknown): Promise<T> {
    const response = await api.call(path, method, body);
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBeLessThan(300);
    return result as T;
  }
  /** Status and stable error code of a refused request. */
  async function refused(path: string, method: string, body?: unknown) {
    const response = await api.call(path, method, body);
    return [response.status, ((await response.json()) as { code?: string }).code];
  }
  function send(path: string, form: FormData) {
    return fetch(base + "/api/" + path, { method: "POST", headers: { cookie: api.cookie, "x-csrf-token": api.csrf }, body: form });
  }
  const formOf = (pkg: TestPackage, fields: Record<string, string> = {}) => {
    const form = new FormData();
    form.set("manifest", new Blob([JSON.stringify(pkg.manifest)], { type: "application/json" }), "manifest.json");
    form.set("bundle", new Blob([pkg.bundle], { type: "text/javascript" }), "plugin.mjs");
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return form;
  };

  const v1 = pluginPackage({ version: "1.0.0", permissions: { tools: ["demo_version"] }, setup: VERSION_TOOL });
  const [entry] = publish([v1]);

  // ---- catalog and review -------------------------------------------------------------
  expect(await json("plugins")).toMatchObject({ plugins: [{ id: "compiled-test", source: "compiled", removable: false, installed: null }] });
  const catalog = await json<MarketplaceResponse>("marketplace?refresh=1");
  expect(catalog).toMatchObject({
    sources: [{ id: "official", enabled: true, builtin: true, legacy: 1, skipped: 0, fetchedAt: expect.any(Number), url: OFFICIAL_SOURCE.url }],
    items: [{
      id: "demo", sourceId: "official", schemaVersion: 2, compatible: true, installable: true, updateAvailable: false, installedVersion: null,
      sha256: entry!.sha256, bundleSha256: v1.sha256, permissions: { tools: ["demo_version"], network: [] },
    }],
  });
  expect(catalog.items.filter((item) => matchesCategory(item, "utility")).map(({ id }) => id)).toEqual(["demo"]);
  expect(catalog.items.filter((item) => matchesCategory(item, "general"))).toEqual([]);
  // A plugin's declared secret kinds come with it (none here), so the console can warn about a kind it will not read.
  expect(await json("secrets/consumers")).toMatchObject({ consumers: [{ id: "plugin:demo", installed: false, kinds: [] }] });

  const { preview } = await json<{ preview: PluginPreview }>("marketplace/preview", "POST", { sourceId: "official", itemId: "demo" });
  expect(preview).toMatchObject({
    action: "install", requiresApproval: true, risk: "safe", sha256: v1.sha256,
    diff: { requiresApproval: true, addedTools: ["demo_version"], addedDomains: ["tools"] },
  });
  expect(preview.permissionsHash).toMatch(/^[a-f0-9]{64}$/);

  // ---- approval gate ------------------------------------------------------------------
  const target = { sourceId: "official", itemId: "demo" };
  expect(await refused("marketplace/install", "POST", target)).toEqual([409, "APPROVAL_REQUIRED"]);
  expect(await refused("marketplace/install", "POST", { ...target, approved: true })).toEqual([400, "APPROVAL_HASH_REQUIRED"]);
  expect(await refused("marketplace/install", "POST", { ...target, approved: true, permissionsHash: "0".repeat(64) })).toEqual([409, "PERMISSIONS_CHANGED"]);
  expect((await api.call("marketplace/install", "POST", { ...target, enable: true })).status).toBe(400);
  expect((await json<{ plugins: unknown[] }>("plugins")).plugins).toHaveLength(1);
  const installed = await json<{ plugin: PluginView }>("marketplace/install", "POST", { ...target, approved: true, permissionsHash: preview.permissionsHash });
  expect(installed.plugin).toMatchObject({
    id: "demo", version: "1.0.0", source: "installed", enabled: false, active: false, removable: true,
    installed: { sourceId: "official", sha256: v1.sha256, permissionsHash: preview.permissionsHash },
  });
  expect(await json("secrets/consumers")).toMatchObject({ consumers: [{ id: "plugin:demo", type: "plugin", installed: true, kinds: [] }] });

  // ---- switches and settings ----------------------------------------------------------
  expect((await json<{ plugin: PluginView }>("plugins/demo/enable", "POST")).plugin).toMatchObject({ enabled: true, active: true, contributes: { tools: ["demo_version"] } });
  // The plugin's tool reads secrets through the plugin's grant: it carries the same declared kinds.
  expect((await json<{ consumers: Array<{ id: string; kinds?: string[] }> }>("secrets/consumers")).consumers.find((consumer) => consumer.id === "tool:demo_version"))
    .toMatchObject({ type: "tool", kinds: [] });
  expect((await json<{ plugin: PluginView }>("plugins/demo/config", "PUT", { config: { label: "console" } })).plugin).toMatchObject({ active: true, config: { label: "console" }, generation: 2 });
  expect(await refused("plugins/demo/config", "PUT", { config: { label: 5 } })).toEqual([400, "INVALID_CONFIG"]);

  // ---- hot upgrade from the source ----------------------------------------------------
  expect(await json("plugins/demo/upgrade")).toEqual({ upgrade: null });
  expect(await refused("plugins/demo/upgrade", "POST")).toEqual([409, "NO_UPGRADE"]);
  const v2 = pluginPackage({ version: "1.1.0", permissions: { tools: ["demo_version"] }, setup: VERSION_TOOL });
  publish([v2]);
  expect(await json<MarketplaceResponse>("marketplace?refresh=1")).toMatchObject({ items: [{ id: "demo", version: "1.1.0", installedVersion: "1.0.0", updateAvailable: true }] });
  expect(await json("plugins/demo/upgrade")).toMatchObject({ upgrade: { sourceId: "official", item: { version: "1.1.0" }, preview: { action: "upgrade", requiresApproval: false } } });
  // Unchanged permissions: no approval, no restart.
  expect((await json<{ plugin: PluginView }>("plugins/demo/upgrade", "POST")).plugin).toMatchObject({
    version: "1.1.0", enabled: true, active: true, config: { label: "console" }, installed: { sha256: v2.sha256 },
  });
  // An upgrade that asks for the network waits for the operator.
  const v3 = pluginPackage({ version: "1.2.0", risk: "standard", permissions: { tools: ["demo_version"], network: ["api.example.com"] }, setup: VERSION_TOOL });
  publish([v3]);
  await json("marketplace?refresh=1");
  const offer = await json<{ upgrade: { preview: PluginPreview } }>("plugins/demo/upgrade");
  expect(offer.upgrade.preview).toMatchObject({ requiresApproval: true, diff: { riskEscalated: true, addedNetworkDomains: ["api.example.com"] } });
  expect(await refused("plugins/demo/upgrade", "POST")).toEqual([409, "APPROVAL_REQUIRED"]);
  expect((await json<{ plugin: PluginView }>("plugins/demo")).plugin).toMatchObject({ version: "1.1.0", active: true });
  expect((await json<{ plugin: PluginView }>("plugins/demo/upgrade", "POST", { approved: true, permissionsHash: offer.upgrade.preview.permissionsHash })).plugin)
    .toMatchObject({ version: "1.2.0", risk: "standard", active: true, permissions: { network: ["api.example.com"] } });

  // ---- direct URLs --------------------------------------------------------------------
  const other = pluginPackage({ id: "from-url" });
  served.set("https://plugins.example.com/from-url/plugin.json", JSON.stringify(other.manifest));
  served.set("https://plugins.example.com/from-url/plugin.mjs", other.bundle);
  const urls = { manifestUrl: "https://plugins.example.com/from-url/plugin.json", bundleUrl: "https://plugins.example.com/from-url/plugin.mjs" };
  const urlPreview = (await json<{ preview: PluginPreview }>("plugins/preview", "POST", urls)).preview;
  expect(urlPreview).toMatchObject({ id: "from-url", action: "install", sha256: other.sha256, requiresApproval: true });
  expect(await refused("plugins/preview", "POST", { ...urls, bundleUrl: "http://plugins.example.com/x.mjs" })).toEqual([400, "INVALID_URL"]);
  expect((await api.call("plugins/install", "POST", urls)).status).toBe(400); // the reviewed digest is mandatory
  expect(await refused("plugins/install", "POST", { ...urls, bundleSha256: v1.sha256, approved: true, permissionsHash: urlPreview.permissionsHash })).toEqual([422, "BUNDLE_SHA256_MISMATCH"]);
  expect((await json<{ plugin: PluginView }>("plugins/install", "POST", { ...urls, bundleSha256: other.sha256, approved: true, permissionsHash: urlPreview.permissionsHash })).plugin)
    .toMatchObject({ id: "from-url", enabled: false, installed: { sourceId: null } });

  // ---- manual upload ------------------------------------------------------------------
  const channel = pluginPackage({
    id: "echo-channel", risk: "elevated", category: "channel",
    permissions: { channel: ["echo"], storage: ["plugin"] }, setup: ECHO_DRIVER,
  });
  expect((await api.call("plugins/upload", "POST", { manifest: channel.manifest })).status).toBe(415);
  const reviewed = await send("plugins/upload?preview=1", formOf(channel));
  expect(reviewed.status).toBe(200);
  const uploadPreview = (await reviewed.json() as { preview: PluginPreview }).preview;
  expect(uploadPreview).toMatchObject({ id: "echo-channel", action: "install", risk: "elevated", sha256: channel.sha256, permissions: { channel: ["echo"] } });
  expect(existsSync(join(dataDir, "plugins", "echo-channel"))).toBe(false);
  const unapproved = await send("plugins/upload", formOf(channel));
  expect([unapproved.status, (await unapproved.json() as { code: string }).code]).toEqual([409, "APPROVAL_REQUIRED"]);
  const approval = { approved: "true", permissionsHash: uploadPreview.permissionsHash };
  const swapped = await send("plugins/upload", formOf(channel, { ...approval, bundleSha256: v1.sha256 }));
  expect([swapped.status, (await swapped.json() as { code: string }).code]).toEqual([422, "BUNDLE_SHA256_MISMATCH"]);
  const incomplete = new FormData();
  incomplete.set("manifest", JSON.stringify(channel.manifest));
  expect((await send("plugins/upload", incomplete)).status).toBe(400);
  const uploaded = await send("plugins/upload", formOf(channel, { ...approval, bundleSha256: channel.sha256 }));
  expect(uploaded.status).toBe(200);
  expect((await uploaded.json() as { plugin: PluginView }).plugin).toMatchObject({ id: "echo-channel", enabled: false, risk: "elevated", category: "channel", installed: { sourceId: null } });
  expect(existsSync(join(dataDir, "plugins", "echo-channel", `${channel.sha256}.mjs`))).toBe(true);

  // ---- channel instances of a driver plugin -------------------------------------------
  expect(await json("channels")).toMatchObject({ channels: [], drivers: [] });
  expect(await refused("channels", "POST", { id: "echo-a", platform: "echo", name: "Echo A" })).toEqual([409, "CHANNEL_DRIVER_MISSING"]);
  await json("plugins/echo-channel/enable", "POST");
  expect(await json("channels")).toMatchObject({ drivers: [{ platform: "echo", pluginId: "echo-channel", name: "Echo", configSchema: { type: "object" } }] });
  expect((await api.call("channels", "POST", { id: "echo-a", platform: "echo", name: "Echo A", config: { greeting: "" } })).status).toBe(400);
  const created = await api.call("channels", "POST", { id: "echo-a", platform: "echo", name: "Echo A", config: { greeting: "yo" }, enabled: true });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ channel: { id: "echo-a", pluginId: "echo-channel", platform: "echo", enabled: true, proxyMode: "inherit", config: { greeting: "yo" }, status: { state: "running" } } });
  expect(await refused("channels", "POST", { id: "echo-a", platform: "echo", name: "Again" })).toEqual([409, "CHANNEL_EXISTS"]);
  expect(channels.has("echo-a")).toBe(true);
  expect(await json("channels/echo-a")).toMatchObject({ channel: { state: "running", running: true, driverAvailable: true, webhookPath: "/webhooks/channel/echo-a", wsPath: "/ws/channel/echo-a" } });
  expect(await json("channels/drivers")).toMatchObject({ drivers: [{ platform: "echo" }] });
  expect(await json("channels/validate", "POST", { platform: "echo", config: {} })).toEqual({ ok: true, config: { greeting: "hello" } });
  expect(await json("channels/validate", "POST", { platform: "echo", config: { greeting: "" } })).toMatchObject({ ok: false, error: expect.stringContaining("greeting") });
  expect(await json("channels/echo-a/stop", "POST")).toMatchObject({ channel: { enabled: false, state: "disabled", running: false } });
  expect(channels.has("echo-a")).toBe(false);
  expect(await refused("channels/echo-a/restart", "POST")).toEqual([409, "CHANNEL_DISABLED"]);
  expect(await json("channels/echo-a/start", "POST")).toMatchObject({ channel: { enabled: true, state: "running" } });
  expect(await json("channels/echo-a/restart", "POST")).toMatchObject({ channel: { state: "running", running: true } });
  expect(await refused("channels/nope/start", "POST")).toEqual([404, "CHANNEL_NOT_FOUND"]);

  // Webhooks and sockets of a channel are outside /api and carry no admin session.
  const hook = await fetch(base + "/webhooks/channel/echo-a", { method: "POST", body: "ping" });
  expect([hook.status, await hook.text()]).toEqual([200, "hook:echo-a:ping"]);
  // Sub-paths reach the same instance (platforms that append their own path segment).
  const sub = await fetch(base + "/webhooks/channel/echo-a/events", { method: "POST", body: "sub" });
  expect([sub.status, await sub.text()]).toEqual([200, "hook:echo-a:sub"]);
  // The legacy /hooks route is no longer served.
  expect((await fetch(base + "/hooks/echo-a", { method: "POST", body: "ping" })).status).toBe(404);
  expect(hook.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await fetch(base + "/webhooks/channel/echo-b", { method: "POST", body: "ping" })).status).toBe(404);
  expect((await fetch(base + "/webhooks/channel/echo-a", { method: "DELETE" })).status).toBe(405);
  expect((await fetch(base + "/webhooks/channel/echo-a", { method: "POST", body: "x".repeat(1024 * 1024 + 1) })).status).toBe(413);
  const socket = new WebSocket(base.replace("http", "ws") + "/ws/channel/echo-a?key=open");
  const messages: string[] = [];
  const closed = Promise.withResolvers<number>();
  socket.onmessage = (event) => {
    messages.push(String(event.data));
    if (messages.length === 1) socket.send("bye");
  };
  socket.onclose = (event) => closed.resolve(event.code);
  socket.onerror = () => closed.resolve(-1);
  expect(await closed.promise).toBe(1000);
  expect(messages).toEqual(["welcome:echo-a", "echo:bye"]);
  // The driver refuses an upgrade it does not recognise; a plain GET of the socket path is not a webhook.
  expect((await fetch(base + "/ws/channel/echo-a", { headers: { upgrade: "websocket", connection: "Upgrade" } })).status).toBe(404);
  expect((await fetch(base + "/ws/channel/echo-a")).status).toBe(404);

  expect(await json("channels/echo-a", "PATCH", { enabled: false, proxyMode: "direct" })).toMatchObject({ channel: { enabled: false, proxyMode: "direct", status: { state: "disabled" } } });
  expect(channels.has("echo-a")).toBe(false);
  expect((await fetch(base + "/webhooks/channel/echo-a", { method: "POST", body: "ping" })).status).toBe(404);
  expect((await api.call("channels/echo-a", "PATCH", { config: { greeting: 1 } })).status).toBe(400);
  expect((await api.call("channels/nope", "PATCH", { enabled: true })).status).toBe(404);

  // ---- removal ------------------------------------------------------------------------
  // A secret granted to what is about to be removed, beside consumers that stay (DU-100);
  // seeded directly via the vault so legacy refused consumers can also be exercised by prune (OPS-03).
  const granted = ["channel:echo-a", "plugin:echo-channel", "plugin:from-url", "plugin:demo", "tool:demo_version", "template:missing-template", "*"];
  (deps.secrets as SecretsVault).set({ name: "shared-key", kind: "api_key", value: "sk-du100-value", allowedConsumers: granted, description: "kept", headerHint: "X-Key" });
  const missingOf = async () => (await json<{ secrets: Array<{ name: string; missingConsumers: string[] }> }>("secrets")).secrets.find((secret) => secret.name === "shared-key")!.missingConsumers;
  expect(await missingOf()).toEqual(["template:missing-template"]);
  expect(await refused("plugins/echo-channel", "DELETE")).toEqual([409, "PLUGIN_HAS_CHANNELS"]);
  expect(await json("channels/echo-a", "DELETE")).toEqual({ deleted: true });
  expect(await json("plugins/echo-channel?purgeData=1", "DELETE")).toEqual({ removed: true, purgedData: true });
  expect(existsSync(join(dataDir, "plugins", "echo-channel"))).toBe(false);
  expect(await json("plugins/from-url", "DELETE", { purgeData: false })).toEqual({ removed: true, purgedData: false });
  // Removing something marks the grant; nothing is removed until the operator asks.
  expect(await missingOf()).toEqual(["channel:echo-a", "plugin:echo-channel", "plugin:from-url", "template:missing-template"]);
  expect((deps.secrets as SecretsVault).list().find((secret) => secret.name === "shared-key")!.allowedConsumers).toEqual(granted);
  const pruned = await api.call("secrets/shared-key/prune", "POST");
  const prunedText = await pruned.text();
  expect(pruned.status).toBe(200);
  expect(prunedText).not.toContain("sk-du100-value");
  expect(JSON.parse(prunedText)).toMatchObject({
    removed: ["channel:echo-a", "plugin:echo-channel", "plugin:from-url", "template:missing-template"],
    secret: { name: "shared-key", kind: "api_key", allowedConsumers: ["plugin:demo", "tool:demo_version", "*"], description: "kept", headerHint: "X-Key", missingConsumers: [] },
  });
  // The value is untouched and still released only to the consumers that stay.
  const vault = deps.secrets as SecretsVault;
  expect(vault.resolveForPlugin("shared-key", "demo").value).toBe("sk-du100-value");
  expect(() => vault.resolveForPlugin("shared-key", "from-url")).toThrow();
  expect(await json("secrets/shared-key/prune", "POST")).toMatchObject({ removed: [] });
  // OPS-03: a consumer that exists but never reads this kind (the demo plugin declares no secret kind) is removed
  // only when the operator names it; a name that is not refused (every template, an unknown one) removes nothing.
  expect(await json("secrets/shared-key/prune", "POST", { refused: ["*", "plugin:ghost"] })).toMatchObject({ removed: [] });
  expect(await json("secrets/shared-key/prune", "POST", { refused: ["plugin:demo", "*"] })).toMatchObject({
    removed: ["plugin:demo"], secret: { allowedConsumers: ["tool:demo_version", "*"], description: "kept", headerHint: "X-Key" },
  });
  expect(() => vault.resolveForPlugin("shared-key", "demo")).toThrow();
  expect((await refused("secrets/shared-key/prune", "POST", { includeRefused: true }))[0]).toBe(400);
  expect((await refused("secrets/nope/prune", "POST"))[0]).toBe(404);
  expect(await refused("plugins/compiled-test", "DELETE")).toEqual([404, "PLUGIN_NOT_INSTALLED"]);
  expect((await json<{ plugins: PluginView[] }>("plugins")).plugins.map((plugin) => plugin.id)).toEqual(["compiled-test", "demo"]);
  // The removed declarative endpoints stay gone.
  for (const [path, method] of [["plugins/import", "POST"], ["templates/import", "POST"], ["plugins/demo/export", "GET"], ["templates/x", "DELETE"]] as const) {
    expect((await api.call(path, method, method === "POST" ? {} : undefined)).status, path).toBe(404);
  }

  // ---- body limits --------------------------------------------------------------------
  const huge = JSON.stringify({ username: "admin", password: "x".repeat(70 * 1024) });
  expect((await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: huge })).status).toBe(413);
  const chunked = new Request(base + "/api/auth/login", { method: "POST", headers: { "transfer-encoding": "chunked", "content-type": "application/json" }, body: "{}" });
  expect((await server.respond(chunked, new URL(chunked.url), "127.0.0.1")).status).toBe(411);

  // ---- sources ------------------------------------------------------------------------
  const added = await json<{ sources: Array<{ id: string }> }>("marketplace/sources", "POST", { name: "Alternate", url: "https://example.com/index.json" });
  const custom = added.sources[1]!.id;
  expect(await json(`marketplace/sources/${custom}`, "PATCH", { enabled: false })).toMatchObject({
    sources: [{ id: "official" }, { id: custom, builtin: false, enabled: false }],
  });
  expect(await refused("marketplace/sources", "POST", { name: "Plain", url: "http://example.com/index.json" })).toEqual([400, "INVALID_SOURCE"]);
  expect(await json(`marketplace/sources/${custom}`, "DELETE")).toEqual({ sources: [OFFICIAL_SOURCE] });
  expect(await refused(`marketplace/sources/${custom}`, "DELETE")).toEqual([404, "SOURCE_NOT_FOUND"]);
  expect(await json("marketplace/sources/official", "DELETE")).toEqual({ sources: [{ ...OFFICIAL_SOURCE, enabled: false }] });
  expect(await json("marketplace")).toMatchObject({ sources: [{ id: "official", enabled: false }], items: [] });
});

describe("agent console API", () => {
  test("persona layers, reset and per-scope overrides", async () => {
    const { deps, repos } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const chat = groupScope("-10");
    repos.settings.ensureChat(chatOf("-10", "测试群"));
    expect((await browser.call("agent/persona", "PUT", { ownerPrefs: "- Prefer bullet lists." })).status).toBe(200);
    expect(await (await browser.call("agent/persona/scopes")).json()).toEqual({ overrides: [] });

    const put = await browser.call(`agent/persona/scopes/${encodeURIComponent(chat)}`, "PUT", { identity: "You are the group's release helper.", rules: "  " });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({
      scopeKey: chat,
      override: { identity: "You are the group's release helper." },
      effective: { identity: "You are the group's release helper.", rules: DEFAULT_PERSONA_LAYERS.rules, ownerPrefs: "- Prefer bullet lists." },
    });
    expect(await (await browser.call("agent/persona/scopes")).json()).toMatchObject({ overrides: [{ scopeKey: chat, title: "测试群" }] });
    // The override reaches that conversation's prompt only.
    expect(personaFor(repos.settings, chat)).toContain("release helper");
    expect(personaFor(repos.settings, chat)).toContain("Prefer bullet lists.");
    expect(personaFor(repos.settings, groupScope("-11"))).not.toContain("release helper");

    expect((await browser.call(`agent/persona/scopes/${encodeURIComponent(groupScope("-99"))}`)).status).toBe(404);
    expect((await browser.call("agent/persona/scopes/global", "PUT", { identity: "x" })).status).toBe(400);
    expect((await browser.call(`agent/persona/scopes/${chat}`, "PUT", { mood: "grumpy" })).status).toBe(400);
    expect(await (await browser.call(`agent/persona/scopes/${chat}`, "DELETE")).json()).toMatchObject({ override: null });
    expect(personaFor(repos.settings, chat)).not.toContain("release helper");

    const reset = await (await browser.call("agent/persona/reset", "POST")).json() as { persona: Record<string, string> };
    expect(reset.persona).toEqual(DEFAULT_PERSONA_LAYERS);
    // No whale role-play is left in the defaults.
    expect(JSON.stringify(reset)).not.toMatch(/鲸|whale/i);
  });

  test("skills CRUD, scopes and switches", async () => {
    const { deps, repos } = fixture({});
    deps.skills = new SkillManager({ repo: repos.skills, log: silentLog });
    const browser = client(serve(deps).base);
    await browser.login();
    const content = ["---", "name: Release Notes", "description: Writes release notes.", "triggers: [release]", "---", "Steps."].join(String.fromCharCode(10));
    const created = await browser.call("skills", "POST", { content });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ skill: { id: "release-notes", enabled: true, scopes: ["global"], triggers: ["release"] } });
    expect((await browser.call("skills", "POST", { content })).status).toBe(409);
    expect(await (await browser.call("skills", "POST", { content: "no frontmatter" })).json()).toMatchObject({ code: "SKILL_FRONTMATTER" });
    expect(await (await browser.call("skills")).json()).toMatchObject({ skills: [{ id: "release-notes" }] });
    expect(await (await browser.call("skills/release-notes")).json()).toMatchObject({ skill: { content } });
    expect(await (await browser.call("skills/release-notes", "PATCH", { scopes: ["dm"] })).json()).toMatchObject({ skill: { scopes: ["dm"] } });
    expect((await browser.call("skills/release-notes", "PATCH", { scopes: ["nowhere"] })).status).toBe(400);
    expect(await (await browser.call("skills/release-notes/disable", "POST")).json()).toMatchObject({ skill: { enabled: false } });
    expect(deps.skills.catalogFor(groupScope("-10"))).toBeNull();
    expect(await (await browser.call("skills/release-notes/enable", "POST")).json()).toMatchObject({ skill: { enabled: true } });
    // Without a downloader (tests) URL import is unavailable; only HTTPS is accepted anyway.
    expect(await (await browser.call("skills/import-url", "POST", { url: "https://example.com/SKILL.md" })).json()).toMatchObject({ code: "SKILL_IMPORT_UNAVAILABLE" });
    expect((await browser.call("skills/Bad_Id")).status).toBe(400);
    expect(await (await browser.call("skills/release-notes", "DELETE")).json()).toEqual({ deleted: true });
    expect((await browser.call("skills/release-notes", "DELETE")).status).toBe(404);
  });

  test("recent logs and the live log stream are filtered and redacted", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const browser = client(base);
    expect((await browser.call("logs/recent")).status).toBe(401);
    await browser.login();
    const secret = "log-stream-secret-9f8e7d6c5b4a";
    registerSecret(secret);
    const logger = new Logger({ mod: "m3-test" });
    logger.warn("before stream", { token: secret });
    const recent = await browser.call("logs/recent?mod=m3-test&level=warn");
    const text = await recent.text();
    expect(text).toContain("before stream");
    expect(text).not.toContain(secret);
    expect((await browser.call("logs/recent?level=loud")).status).toBe(400);

    const abort = new AbortController();
    const response = await fetch(base + "/api/logs/stream?mod=m3-*&backlog=1", { headers: { cookie: browser.cookie }, signal: abort.signal });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(openLogStreams()).toBe(1);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    const readUntil = async (needle: string) => {
      while (!received.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        received += decoder.decode(value, { stream: true });
      }
    };
    await readUntil("before stream");
    new Logger({ mod: "other" }).warn("not for this stream");
    logger.warn("live line", { token: secret });
    await readUntil("live line");
    expect(received).toContain("event: log");
    expect(received).not.toContain(secret);
    expect(received).not.toContain("not for this stream");
    abort.abort();
    await reader.cancel().catch(() => undefined);
    for (let i = 0; i < 50 && openLogStreams() > 0; i++) await Bun.sleep(10);
    expect(openLogStreams()).toBe(0);
  });

  test("the playground runs a model with persona, skills and mock tools without touching chats", async () => {
    const { deps, repos } = fixture();
    const skills = new SkillManager({ repo: repos.skills, log: silentLog });
    skills.create({ id: "short", content: ["---", "name: Short", "description: Short one.", "---", "Do the thing."].join(String.fromCharCode(10)) });
    const calls: { system: string; tools: string[] }[] = [];
    const target = { provider: { id: "gateway", protocol: "openai" }, modelId: "test-model", temperature: 0.2, maxTokens: 100, timeoutMs: 1000 };
    let configured = true;
    deps.playground = new Playground({
      repos,
      skills,
      llm: {
        resolve: () => {
          if (!configured) throw new Error("slot chat is not configured");
          return target as never;
        },
        effectiveProvider: (provider) => provider,
        generateWith: async (_target, params) => {
          calls.push({ system: String(params.messages[0]?.content ?? ""), tools: (params.tools ?? []).map((tool) => tool.name) });
          if (calls.length === 1) {
            return {
              text: "", latencyMs: 5, usage: { inputTokens: 10, outputTokens: 2 },
              toolCalls: [
                { id: "a", name: "lookup", argumentsJson: '{"q":"x"}' },
                { id: "b", name: "skill_read", argumentsJson: '{"id":"short"}' },
                { id: "c", name: "rm_rf", argumentsJson: "{}" },
              ],
            };
          }
          return { text: "all done", toolCalls: [], latencyMs: 7, usage: { inputTokens: 20, outputTokens: 4 }, finishReason: "stop" };
        },
      },
    });
    const browser = client(serve(deps).base);
    await browser.login();
    const run = await browser.call("playground/run", "POST", {
      message: "hello", skills: true, tools: [{ name: "lookup", description: "Looks things up", result: { hits: 3 } }],
    });
    expect(run.status).toBe(200);
    const { result } = await run.json() as { result: Record<string, unknown> };
    expect(result).toMatchObject({
      text: "all done", rounds: 2, finishReason: "stop", callLatencyMs: [5, 7],
      model: { providerId: "gateway", modelId: "test-model", slot: "chat" },
      usage: { inputTokens: 30, outputTokens: 6 },
      toolCalls: [
        { name: "lookup", kind: "mock", isError: false, result: '{"hits":3}' },
        { name: "skill_read", kind: "skill", isError: false, result: expect.stringContaining("Do the thing.") },
        { name: "rm_rf", kind: "unknown", isError: true },
      ],
    });
    expect(result.systemPrompt).toContain("## Identity & style");
    expect(result.systemPrompt).toContain("## Available skills");
    expect(calls[0]!.tools).toEqual(["lookup", "skill_read"]);
    // Nothing was sent to or stored for a chat.
    expect(repos.settings.listChats()).toEqual([]);

    expect((await browser.call("playground/run", "POST", { message: "" })).status).toBe(400);
    expect((await browser.call("playground/run", "POST", { message: "x", providerId: "gateway" })).status).toBe(400);
    configured = false;
    expect(await (await browser.call("playground/run", "POST", { message: "x" })).json()).toMatchObject({ code: "SLOT_NOT_CONFIGURED" });
  });

  test("MCP per-tool switches and transports", async () => {
    const { deps, repos } = fixture();
    const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });
    const executor = new ToolExecutor([], silentLog);
    deps.mcp = new McpManager(repos.mcpServers, executor, { vault, allowDangerousPlugins: false, log: silentLog });
    disposers.push(() => deps.mcp!.close());
    const remote = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const { id, method } = await req.json() as { id?: number; method: string };
        if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } });
        if (method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id, result: { tools: [
            { name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
            { name: "post", inputSchema: { type: "object" } },
          ] } });
        }
        return new Response(null, { status: 202 });
      },
    });
    disposers.push(() => remote.stop(true));
    const browser = client(serve(deps).base);
    await browser.login();
    expect(await (await browser.call("mcp/transports")).json()).toMatchObject({ transports: ["streamable-http", "sse", "stdio"], stdioCommands: expect.arrayContaining(["npx", "uvx"]), stdioMissing: expect.any(Array) });
    const created = await browser.call("mcp/servers", "POST", { id: "remote", name: "Remote", url: remote.url.href, allowPrivateNetwork: true, enabled: true });
    // The server's read-only hint alone enables nothing: the tool waits for the operator's approval.
    expect(await created.json()).toMatchObject({ server: { status: "connected", tools: [{ remoteName: "search", readOnly: true, registered: false }, { remoteName: "post", registered: false }] } });
    const toggle = (tool: string, body: unknown) => browser.call(`mcp/servers/remote/tools/${tool}`, "PUT", body);
    expect(await (await toggle("search", { read: true })).json()).toMatchObject({ server: { allowedReadTools: ["search"], tools: [{ remoteName: "search", writeAllowed: true, registered: true }, {}] } });
    expect(executor.has("mcp_remote_search")).toBe(true);
    expect(await (await toggle("post", { write: true })).json()).toMatchObject({ server: { allowedWriteTools: ["post"], tools: [{ registered: true }, { remoteName: "post", registered: true }] } });
    expect(executor.has("mcp_remote_post")).toBe(true);
    expect(await (await toggle("search", { enabled: false })).json()).toMatchObject({ server: { disabledTools: ["search"], tools: [{ remoteName: "search", enabled: false, registered: false }, {}] } });
    expect(executor.has("mcp_remote_search")).toBe(false);
    expect(await (await toggle("search", { enabled: true })).json()).toMatchObject({ server: { disabledTools: [] } });
    expect((await toggle("post", { delete: true })).status).toBe(400);
    expect((await browser.call("mcp/servers/missing/tools/post", "PUT", { write: true })).status).toBe(404);
    // A stdio server needs an allowed command.
    expect((await browser.call("mcp/servers", "POST", { id: "local", name: "Local", transport: "stdio", command: "bash" })).status).toBe(400);
  });

  test("proxy status never shows the proxy credentials", async () => {
    const { deps, repos } = fixture();
    const settings = deps.runtimeSettings = new RuntimeSettings(repos.settings);
    const router = deps.proxyRouter = new ProxyRouter({
      settings, createBridge: () => ({ fetchProxy: "http://127.0.0.1:1", start: async () => {}, stop: async () => {}, explain: () => undefined }),
    });
    await router.start();
    disposers.push(() => router.stop());
    const browser = client(serve(deps).base);
    await browser.login();
    expect((await browser.call("settings", "PUT", { webProxy: "socks5h://u:proxy-pass-xyz@10.1.1.1:1080", proxyRouting: { llm: "proxy", providers: { local: "direct" } } })).status).toBe(200);
    // No wait here: the status route itself waits for the reload the save started.
    const status = await browser.call("proxy/status");
    const body = await status.text();
    expect(body).not.toContain("proxy-pass-xyz");
    expect(JSON.parse(body)).toMatchObject({ proxy: { kind: "socks5h", endpoint: "10.1.1.1:1080", broken: false, routing: { llm: "proxy", webAndPlugins: "inherit", providers: { local: "direct" } } } });
  });

  test("the egress latency test needs the session and CSRF, takes no target, and never shows the proxy password", async () => {
    const { deps, repos } = fixture();
    const settings = deps.runtimeSettings = new RuntimeSettings(repos.settings);
    const router = deps.proxyRouter = new ProxyRouter({
      settings, createBridge: () => ({ fetchProxy: "http://127.0.0.1:1", start: async () => {}, stop: async () => {}, explain: () => undefined }),
    });
    await router.start();
    disposers.push(() => router.stop());
    const seen: EgressRoute[] = [];
    deps.proxyTest = createEgressTester({
      router,
      fetchTrace: async (route) => {
        seen.push(route);
        if (route.proxy) throw new Error("经代理请求失败：proxy-pass-xyz was rejected");
        return "ip=203.0.113.9\ncolo=AMS\n";
      },
    });
    const { base } = serve(deps);
    expect((await fetch(base + "/api/proxy/test", { method: "POST" })).status).toBe(401);
    const browser = client(base);
    await browser.login();
    expect((await browser.call("proxy/test", "POST", {}, { "x-csrf-token": "forged" })).status).toBe(403);
    expect((await browser.call("proxy/test")).status).toBe(404);
    // A caller cannot point the probe anywhere: any field is refused before a request is made.
    expect((await browser.call("proxy/test", "POST", { url: "http://169.254.169.254/" })).status).toBe(400);
    expect(seen).toEqual([]);

    expect((await browser.call("settings", "PUT", { webProxy: "socks5h://u:proxy-pass-xyz@10.1.1.1:1080" })).status).toBe(200);
    const response = await browser.call("proxy/test", "POST", {});
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("proxy-pass-xyz");
    expect(text).not.toContain("203.0.113.9");
    expect(JSON.parse(text)).toMatchObject({
      test: { proxy: { status: "failed", reason: "error" }, direct: { status: "ok", colo: "AMS" }, directDomains: ["llm"], generation: router.status().generation },
    });
    expect(seen.map((route) => route.proxy ?? "direct").sort()).toEqual(["direct", "http://127.0.0.1:1"]);
  });
});

describe("v0.6.0 context and session APIs", () => {
  test("session transcripts are listed per conversation, paged, read-only and behind the session", async () => {
    const { deps, repos } = fixture();
    const chat = repos.settings.ensureChat(chatOf("-10", "Ops"));
    const other = repos.settings.ensureChat(chatOf("-11", "Other"));
    const record = (scopeKey: string, lane: string, trigger: string) => {
      const t = new TurnTranscript({ repo: repos.sessionEvents, scrub: (text) => text }, { scopeKey, laneKey: lane, callerId: "7" });
      t.user(`question ${trigger}`, trigger);
      t.tool({ id: "c1", name: "web_fetch_clean", argumentsJson: '{"url":"https://example.com"}' }, { content: "page body", isError: false });
      t.assistant("answer");
    };
    record(chat.scopeKey, "lane-a", "1");
    record(chat.scopeKey, "lane-b", "2");
    record(chat.scopeKey, "lane-a", "3");
    record(other.scopeKey, "lane-c", "4");
    const browser = client(serve(deps).base);
    expect((await browser.call("sessions")).status).toBe(401);
    await browser.login();

    const { scopes } = await (await browser.call("sessions")).json() as { scopes: Array<{ scopeKey: string; turns: number; title: string }> };
    expect(scopes.map((s) => [s.scopeKey, s.turns, s.title]).sort()).toEqual([[chat.scopeKey, 3, "Ops"], [other.scopeKey, 1, "Other"]].sort());

    const route = `sessions?scope=${encodeURIComponent(chat.scopeKey)}`;
    const first = await (await browser.call(`${route}&limit=2`)).json() as { turns: Array<{ laneKey: string; callerId: string; callerName: string | null; events: Array<Record<string, unknown>> }>; nextBefore: number | null };
    expect(first.turns.map((turn) => turn.laneKey)).toEqual(["lane-a", "lane-b"]);
    // DEF-08: the caller is named once the people directory knows them on that channel; until then only the id is there.
    expect(first.turns.map((turn) => [turn.callerId, turn.callerName])).toEqual([["7", null], ["7", null]]);
    if (!repos.channels.get(INSTANCE)) repos.channels.create({ id: INSTANCE, platform: PLATFORM, pluginId: "channel-fake", name: "Main", enabled: true, config: {} });
    repos.acl.upsertUser({ platform: PLATFORM, userId: "7", displayName: "Ann", username: "ann", isBot: false });
    expect(((await (await browser.call(`${route}&limit=1`)).json()) as typeof first).turns[0]).toMatchObject({ callerId: "7", callerName: "Ann" });
    expect(first.turns[0]!.events.map((e) => e.kind)).toEqual(["user", "tool_call", "tool_result", "assistant"]);
    expect(first.turns[0]!.events[2]).toMatchObject({ toolName: "web_fetch_clean", content: "page body", isError: false });
    expect(first.nextBefore).toEqual(expect.any(Number));
    const second = await (await browser.call(`${route}&limit=2&before=${first.nextBefore}`)).json() as typeof first;
    expect(second.turns.map((turn) => turn.events[0]!.messageId)).toEqual(["1"]);
    expect(second.nextBefore).toBeNull();

    expect((await browser.call("sessions?scope=not%20a%20scope")).status).toBe(400);
    expect((await browser.call(route, "DELETE")).status).toBe(404);
  });

  test("a group's rules are set in the console only; their records are read back (DU-92)", async () => {
    const { deps, repos } = fixture();
    const chat = repos.settings.ensureChat(chatOf("-10", "Ops"));
    const direct = repos.settings.ensureChat(chatOf("42", "Alice", "private"));
    const browser = client(serve(deps).base);
    await browser.login();
    const route = `chats/${encodeURIComponent(chat.scopeKey)}/rules`;
    const initial = await (await browser.call(route)).json() as { rules: Record<string, any>; channel: unknown };
    expect(initial.rules).toMatchObject({ flood: { enabled: false, messages: 6 }, locks: { links: false }, senderChats: "off", serviceMessages: [] });
    // The whole object, strictly: an unknown field, a value out of range or a service kind nobody reports is refused.
    expect((await browser.call(route, "PUT", { ...initial.rules, extra: true })).status).toBe(400);
    expect((await browser.call(route, "PUT", { ...initial.rules, flood: { ...initial.rules.flood, messages: 1 } })).status).toBe(400);
    expect((await browser.call(route, "PUT", { ...initial.rules, serviceMessages: ["boost"] })).status).toBe(400);
    const saved = await browser.call(route, "PUT", { ...initial.rules, locks: { ...initial.rules.locks, links: true }, blocklist: { enabled: true, words: [" spam ", "spam", "广告"], warn: true } });
    expect(saved.status).toBe(200);
    expect((await saved.json() as { rules: Record<string, any> }).rules).toMatchObject({ locks: { links: true }, blocklist: { words: ["spam", "广告"] } });
    expect(JSON.parse(repos.moderation.rulesJson(chat.scopeKey)!)).toMatchObject({ locks: { links: true } });
    // A direct chat has no group rules; an unknown conversation is not found.
    expect((await browser.call(`chats/${encodeURIComponent(direct.scopeKey)}/rules`)).status).toBe(400);
    expect((await browser.call(`chats/${encodeURIComponent("tg:chat:-999")}/rules`)).status).toBe(404);

    repos.moderation.record({ scopeKey: chat.scopeKey, rule: "lock", action: "delete", targetId: "7", targetName: "Alice", messageId: "5", detail: "links" });
    repos.moderation.record({ scopeKey: direct.scopeKey, rule: "lock", action: "delete", detail: "elsewhere" });
    const records = await (await browser.call(`chats/${encodeURIComponent(chat.scopeKey)}/moderation`)).json() as { items: Array<Record<string, unknown>> };
    expect(records.items).toMatchObject([{ rule: "lock", action: "delete", targetName: "Alice", detail: "links", outcome: "done" }]);
  });

  test("a conversation's context budget can be set and cleared; models carry their window", async () => {
    const { deps, repos } = fixture();
    deps.runtimeSettings = new RuntimeSettings(repos.settings);
    const chat = repos.settings.ensureChat(chatOf("-10", "Ops"));
    const browser = client(serve(deps).base);
    await browser.login();
    const route = `chats/${encodeURIComponent(chat.scopeKey)}/context`;
    expect(await (await browser.call(route)).json()).toEqual({ scopeKey: chat.scopeKey, contextBudget: null, effective: "balanced", budgetTokens: 16_000 });
    expect((await browser.call(route, "PUT", { contextBudget: "huge" })).status).toBe(400);
    expect(await (await browser.call(route, "PUT", { contextBudget: "compact" })).json()).toMatchObject({ contextBudget: "compact", effective: "compact", budgetTokens: 8_000 });
    expect(repos.settings.getChat(chat.scopeKey)!.contextBudget).toBe("compact");
    expect(await (await browser.call(route, "PUT", { contextBudget: null })).json()).toMatchObject({ contextBudget: null, effective: "balanced" });
    expect((await browser.call("chats/global/context")).status).toBe(400);

    repos.providers.upsert({ id: "gateway", protocol: "openai", baseUrl: "https://example.com/v1", apiKey: "k", extraHeaders: {}, enabled: true });
    const saved = await browser.call("providers/gateway/models", "POST", { modelId: "gpt-4o", contextWindow: 128_000, maxOutputTokens: 16_384 });
    expect(await saved.json()).toMatchObject({ modelId: "gpt-4o", contextWindow: 128_000, maxOutputTokens: 16_384, tokenRatio: null });
    // An edit that does not name the limits keeps them; null clears one.
    expect(await (await browser.call("providers/gateway/models", "POST", { modelId: "gpt-4o", displayName: "4o" })).json()).toMatchObject({ contextWindow: 128_000 });
    expect(await (await browser.call("providers/gateway/models", "POST", { modelId: "gpt-4o", contextWindow: null })).json()).toMatchObject({ contextWindow: null, maxOutputTokens: 16_384 });
    expect((await browser.call("providers/gateway/models", "POST", { modelId: "gpt-4o", contextWindow: 12 })).status).toBe(400);
  });

  test("a provider's model listing fills the limits of saved models that have none", async () => {
    const { deps, repos } = fixture();
    deps.llm = {
      ...deps.llm!,
      listModelInfo: async () => parseModelList({ data: [
        { id: "big", context_length: 200_000, top_provider: { max_completion_tokens: 8_192 } },
        { id: "set-by-hand", context_length: 64_000 },
        { id: "gemini-ish", inputTokenLimit: 1_000_000, outputTokenLimit: 65_536 },
      ] }),
    };
    repos.providers.upsert({ id: "gateway", protocol: "openai", baseUrl: "https://example.com/v1", apiKey: "k", extraHeaders: {}, enabled: true });
    const row = { providerId: "gateway", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true };
    repos.providers.upsertModel({ ...row, modelId: "big" });
    repos.providers.upsertModel({ ...row, modelId: "set-by-hand", contextWindow: 32_000 });
    const browser = client(serve(deps).base);
    await browser.login();
    const listing = await (await browser.call("providers/gateway/models")).json() as {
      saved: Array<{ modelId: string; contextWindow: number | null; maxOutputTokens: number | null }>;
      upstream: Array<{ id: string; contextWindow: number | null; maxOutputTokens: number | null }>;
    };
    expect(listing.upstream.find((m) => m.id === "gemini-ish")).toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 65_536 });
    expect(listing.saved.find((m) => m.modelId === "big")).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 8_192 });
    expect(listing.saved.find((m) => m.modelId === "set-by-hand")).toMatchObject({ contextWindow: 32_000, maxOutputTokens: null });
  });
});

describe("errors in the console's language", () => {
  test("X-Tgseek-Locale: en words service errors in English; without it they stay in Chinese", async () => {
    const { deps, repos } = fixture({
      multimodal: { probe: async () => { throw new ToolError(msg("net.request.failed", { reason: "timeout" })); } },
    });
    seedChat(repos, "-77", true);
    const browser = client(serve(deps).base);
    const EN = { "x-tgseek-locale": "en" };
    const both = async (path: string, method = "GET", body?: unknown) => [
      await (await browser.call(path, method, body, EN)).json(),
      await (await browser.call(path, method, body)).json(),
    ];

    // An authentication error.
    const wrong = { username: ADMIN.username, password: "not the password" };
    expect(await (await browser.login(wrong, EN)).json()).toEqual({ error: "The username or password is incorrect.", code: "INVALID_CREDENTIALS" });
    expect(await (await browser.login(wrong)).json()).toEqual({ error: "用户名或密码不正确。", code: "INVALID_CREDENTIALS" });
    expect((await browser.login()).status).toBe(200);

    // An error code the console has no wording of its own for.
    const scope = encodeURIComponent(groupScope("-77"));
    expect(await both(`chats/${scope}/purge`, "POST", { confirmChatId: "-77", memories: true })).toEqual([
      { error: "The bot is still in the conversation, or leaving could not be confirmed.", code: "CHAT_STILL_MEMBER" },
      { error: "机器人仍在会话中，或无法确认已退出。", code: "CHAT_STILL_MEMBER" },
    ]);
    // An error without a code.
    expect(await both("overview/a/b/c")).toEqual([{ error: "This page could not be found." }, { error: "找不到这个页面。" }]);
    // Another module's error, passed through with its own wording.
    expect(await both("slots/stt/test", "POST", {})).toEqual([{ error: "The request failed: timeout" }, { error: "请求失败：timeout" }]);
    // Input that does not validate.
    const [en, zh] = await both("slots/chat", "PUT", {});
    expect(en).toMatchObject({ error: "Check the values you entered and try again.", code: "INVALID_INPUT" });
    expect(zh).toMatchObject({ error: "请检查填写的内容和格式。", code: "INVALID_INPUT" });
    // An unknown language falls back to the installation's default.
    expect(await (await browser.call("overview/a/b/c", "GET", undefined, { "x-tgseek-locale": "fr" })).json()).toEqual({ error: "找不到这个页面。" });
  });
});

test("a vault consumer is gone only when what it names no longer exists (DU-100)", () => {
  const gone = consumerPresence({
    repos: {
      channels: { get: (id: string) => (id === "tg" ? {} : null) },
      // An installed plugin that is switched off, or failed to load, is not running, but it, its approved tools and
      // its templates (its `playbook:` automation entries) still exist.
      plugins: { list: () => [{ id: "off-plugin", permissions: { tools: ["off_tool"], automation: ["playbook:off-template", "schedule"] } }] },
    },
    plugins: { status: () => [{ id: "on-plugin", contributes: { tools: ["on_tool"] }, templateIds: ["plugin-template"] }] },
    playbooks: { get: (id: string) => (id === "core-template" ? {} : undefined) },
    mcp: { list: () => [{ id: "files" }] },
    tools: { bundle: () => [], has: (name: string) => name === "web_search" },
  } as unknown as Parameters<typeof consumerPresence>[0]);
  const present = ["channel:tg", "plugin:on-plugin", "plugin:off-plugin", "tool:web_search", "tool:on_tool", "tool:off_tool",
    "mcp:files", "template:core-template", "template:plugin-template", "template:off-template", "*", "custom-kind:x"];
  expect(present.filter(gone)).toEqual([]);
  // An old bare template id matches nothing in the vault, so it is a dead grant too.
  expect(["channel:old", "plugin:removed", "tool:removed_tool", "mcp:old", "template:old", "template:schedule", "bare-template-id"].filter(gone))
    .toEqual(["channel:old", "plugin:removed", "tool:removed_tool", "mcp:old", "template:old", "template:schedule", "bare-template-id"]);
  // Without a way to ask, a tool or an MCP server is never reported gone.
  const unknown = consumerPresence({
    repos: { channels: { get: () => null }, plugins: { list: () => [] } }, plugins: { status: () => [] },
    playbooks: { get: () => undefined }, tools: { bundle: () => [] },
  } as unknown as Parameters<typeof consumerPresence>[0]);
  expect(["tool:anything", "mcp:anything"].filter(unknown)).toEqual([]);
});
