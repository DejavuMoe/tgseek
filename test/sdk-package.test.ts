/**
 * The npm packages as a plugin author meets them: `@tgseek/sdk`
 * and `create-tgseek-plugin` are built into an empty directory outside the
 * repository, every template is scaffolded there, and each project is
 * type-checked, tested against the mock host and built with `tgseek-plugin`.
 * What the build writes must be what the host accepts.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listTemplates, scaffold, ScaffoldError } from "../packages/create-tgseek-plugin/src/scaffold";
import { checkBundleImports, PluginBuildError } from "../packages/sdk/src/build-plugin";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { createKernel } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, PluginEngine } from "../src/plugins";
import { HOST_MODULES, inspectBundle, registerHostVirtualModules } from "../src/plugins/esm-loader";
import { effectiveRisk, permissionsHash, pluginManifestSchema, type PermissionGrant } from "../src/plugins/permissions";
import * as hostSdk from "../src/sdk";
import * as contract from "../src/sdk/contract";
import { SDK_MIN_CORE_VERSION, SDK_VERSION } from "../src/sdk/contract/manifest";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_ID, groupScope, makePort, makeServices, silentLog, TEST_KEY, toolCtx } from "./helpers";
import { sdkWorkspace, type SdkWorkspace } from "./sdk-workspace";

const REPO = resolve(import.meta.dir, "..");
const TEMPLATES = ["channel-driver", "command-event", "kb-importer", "observer-llm", "tool", "tool-memory-skill"];
const displayName = (template: string) => `My "${template}" \\ $& */`;

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

describe("the SDK contract", () => {
  test("the host module exports everything the npm package does", () => {
    // A bundle built against the package runs against the host's module: a name missing there would be `undefined` at runtime.
    const missing = Object.keys(contract).filter((name) => !(name in hostSdk));
    expect(missing).toEqual([]);
  });

  test("both packages carry the SDK version, and the templates ask for it", () => {
    const sdk = JSON.parse(readFileSync(join(REPO, "packages", "sdk", "package.json"), "utf8")) as { version: string; peerDependencies: Record<string, string> };
    const create = JSON.parse(readFileSync(join(REPO, "packages", "create-tgseek-plugin", "package.json"), "utf8")) as { version: string };
    const root = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    expect(sdk.version).toBe(SDK_VERSION);
    expect(create.version).toBe(SDK_VERSION);
    expect(sdk.peerDependencies.zod).toBe(root.dependencies.zod!);
    for (const { template } of listTemplates()) {
      const pkg = JSON.parse(readFileSync(join(REPO, "packages", "create-tgseek-plugin", "templates", template, "package.json"), "utf8")) as { devDependencies: Record<string, string> };
      expect(pkg.devDependencies).toEqual({
        "@tgseek/sdk": `^${SDK_VERSION}`,
        "@types/bun": root.devDependencies["@types/bun"]!,
        typescript: root.devDependencies.typescript!,
        zod: root.dependencies.zod!,
      });
    }
  });

  test("the build tool applies the host's import rule", () => {
    expect(checkBundleImports(`import { definePlugin } from "@tgseek/sdk";\nimport { z } from "zod";\nimport { createHash } from "node:crypto";`)).toEqual(["@tgseek/sdk", "node:crypto", "zod"]);
    expect(() => checkBundleImports(`import { readFileSync } from "node:fs";`)).toThrow(PluginBuildError);
    expect(() => checkBundleImports(`import x from "left-pad";`)).toThrow(PluginBuildError);
    expect(() => checkBundleImports(`const m = await import("./other.mjs");`)).toThrow(PluginBuildError);
    // The host refuses exactly the same modules.
    for (const source of [`import { readFileSync } from "node:fs";`, `import x from "left-pad";`, `const m = await import("./other.mjs");`]) {
      expect(() => inspectBundle(new TextEncoder().encode(source))).toThrow();
    }
  });
});

describe("create-tgseek-plugin", () => {
  test("every template is listed with an id, a name and a summary", () => {
    const templates = listTemplates();
    expect(templates.map((entry) => entry.template)).toEqual(TEMPLATES);
    for (const entry of templates) {
      expect(entry.id).toMatch(/^[a-z][a-z0-9-]{1,31}$/);
      expect(entry.name.length).toBeGreaterThan(2);
      expect(entry.summary.length).toBeGreaterThan(20);
      const dir = join(REPO, "packages", "create-tgseek-plugin", "templates", entry.template);
      for (const file of ["README.md", "gitignore", "package.json", "tsconfig.json", "src/index.ts", "test/plugin.test.ts"]) expect(existsSync(join(dir, file))).toBe(true);
      // The id and the name of a template are what the scaffolder replaces.
      const source = readFileSync(join(dir, "src", "index.ts"), "utf8");
      expect(source).toContain(`id: "${entry.id}"`);
      expect(source).toContain(`name: "${entry.name}"`);
    }
  });

  test("a project gets its own id and name, and bad targets are refused", () => {
    const root = mkdtempSync(join(tmpdir(), "tgseek-scaffold-"));
    disposers.push(() => rmSync(root, { recursive: true, force: true }));
    const made = scaffold({ dir: join(root, "team-notes"), template: "tool" });
    expect(made).toMatchObject({ id: "team-notes", name: "Team Notes", template: "tool" });
    expect(made.files).toEqual([".gitignore", "README.md", "package.json", "src/index.ts", "test/plugin.test.ts", "tsconfig.json"]);
    const source = readFileSync(join(root, "team-notes", "src", "index.ts"), "utf8");
    expect(source).toContain('id: "team-notes"');
    expect(source).toContain('name: "Team Notes"');
    expect(source).not.toContain("quick-notes");
    expect(JSON.parse(readFileSync(join(root, "team-notes", "package.json"), "utf8"))).toMatchObject({ name: "team-notes", scripts: { build: "tgseek-plugin build", test: "bun test" } });
    expect(readFileSync(join(root, "team-notes", ".gitignore"), "utf8")).toContain("node_modules");

    const named = scaffold({ dir: join(root, "somewhere"), template: "command-event", id: "greeter", name: "Door Greeter" });
    expect(readFileSync(join(named.dir, "src", "index.ts"), "utf8")).toContain('name: "Door Greeter"');

    expect(() => scaffold({ dir: join(root, "team-notes"), template: "tool" })).toThrow("not empty");
    expect(() => scaffold({ dir: join(root, "Bad_Name"), template: "tool" })).toThrow(ScaffoldError);
    expect(() => scaffold({ dir: join(root, "x"), template: "tool" })).toThrow("cannot be a plugin id");
    expect(() => scaffold({ dir: join(root, "fine"), template: "nope" })).toThrow("Unknown template");
    mkdirSync(join(root, "empty"));
    expect(scaffold({ dir: join(root, "empty"), template: "tool", id: "into-empty" }).id).toBe("into-empty");
  });

  test("a display name with quotes, backslashes, `$` patterns or `*/` is written as itself in every template (BUG-22)", () => {
    const root = mkdtempSync(join(tmpdir(), "tgseek-scaffold-names-"));
    disposers.push(() => rmSync(root, { recursive: true, force: true }));
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const names = ['Office "A"', "Back\\slash", "Team $&", "a */ b", "Dollar $' $` $$ $1", `All "of" \\ $& */ it`];
    let n = 0;
    for (const { template, name: original } of listTemplates()) {
      // The template's own name inside the new one is written once, not replaced again (review of BUG-22).
      for (const name of [...names, `${original} "Pro"`, `${original} \\ $& */ ${original}`]) {
        const id = `name-check-${n++}`;
        const made = scaffold({ dir: join(root, id), template, id, name });
        expect(made.name).toBe(name);
        const source = readFileSync(join(made.dir, "src", "index.ts"), "utf8");
        // The source still parses: nothing in the name ended a string or the header comment.
        expect(() => transpiler.transformSync(source), `${template} / ${name}`).not.toThrow();
        // Every `name:` literal that held the template's name now holds exactly the new one.
        const literals = [...source.matchAll(/\bname: ("(?:[^"\\\n]|\\.)*")/g)].map((match) => JSON.parse(match[1]!) as string);
        expect(literals[0], `${template} / ${name}`).toBe(name);
        expect(literals).not.toContain(original);
        if (!name.includes(original)) expect(source).not.toContain(original);
        // The header comment is still one comment, and still names the plugin.
        const header = source.slice(0, source.indexOf("*/") + 2);
        expect(header.startsWith("/**")).toBe(true);
        expect(header.split("\n")[1]).toContain(name.replaceAll("*/", "* /"));
        // The README's heading is the name as typed.
        expect(readFileSync(join(made.dir, "README.md"), "utf8").split("\n")[0]).toBe(`# ${name}`);
      }
    }
    // A name that would break a line (or carries other control characters) is refused before anything is written.
    for (const bad of ["two\nlines", "carriage\rreturn", "nul\u0000byte", "tab\there", "sep\u2028arator"]) {
      expect(() => scaffold({ dir: join(root, "bad-name"), template: "tool", id: "bad-name", name: bad })).toThrow(ScaffoldError);
      expect(existsSync(join(root, "bad-name"))).toBe(false);
    }
  });
});

describe("the npm packages in an empty project", () => {
  let ws: SdkWorkspace;
  beforeAll(async () => {
    ws = await sdkWorkspace();
  }, 180_000);

  test("the SDK package holds only its own files and needs nothing but zod", () => {
    const pkg = JSON.parse(readFileSync(join(ws.sdkDir, "package.json"), "utf8")) as { name: string; files: string[]; bin: Record<string, string>; exports: Record<string, { types: string; default: string } | string> };
    expect(pkg.name).toBe("@tgseek/sdk");
    for (const entry of [pkg.bin["tgseek-plugin"]!, ...Object.values(pkg.exports).flatMap((target) => (typeof target === "string" ? [target] : [target.types, target.default]))]) {
      expect(existsSync(join(ws.sdkDir, entry))).toBe(true);
    }
    expect(readFileSync(join(ws.sdkDir, "dist", "cli.js"), "utf8").startsWith("#!/usr/bin/env bun")).toBe(true);
    expect(existsSync(join(ws.sdkDir, "LICENSE"))).toBe(true);
    // Every JavaScript file imports only zod, Bun's and Node's built-ins, and its own chunks.
    const scripts = readdirSync(join(ws.sdkDir, "dist")).filter((name) => name.endsWith(".js"));
    expect(scripts).toContain("index.js");
    expect(scripts).toContain("testing.js");
    for (const name of scripts) {
      const imports = new Bun.Transpiler({ loader: "js" }).scanImports(readFileSync(join(ws.sdkDir, "dist", name), "utf8").replace(/^#![^\n]*\n/, "")).map((entry) => entry.path);
      expect(imports.filter((path) => path !== "zod" && !isBuiltin(path) && !path.startsWith("./"))).toEqual([]);
    }
    // The declarations describe the contract alone: nothing of the core is referenced.
    const declarations = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? declarations(join(dir, entry.name)) : [join(dir, entry.name)]));
    const files = declarations(join(ws.sdkDir, "dist", "types"));
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const specifiers = [...readFileSync(file, "utf8").matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]!);
      expect(specifiers.filter((spec) => spec !== "zod" && !spec.startsWith("./") && !(spec.startsWith("../") && !spec.startsWith("../../")))).toEqual([]);
    }
  });

  test("the package's entry and the host module agree on what they export", async () => {
    const probe = join(ws.root, "probe.ts");
    writeFileSync(probe, `import * as sdk from "@tgseek/sdk";\nimport * as testing from "@tgseek/sdk/testing";\nconsole.log(JSON.stringify({ sdk: Object.keys(sdk).sort(), testing: Object.keys(testing).sort(), version: sdk.SDK_VERSION }));\n`);
    const result = await ws.bun([probe], ws.root);
    expect(result.exitCode, result.output).toBe(0);
    const seen = JSON.parse(result.stdout) as { sdk: string[]; testing: string[]; version: string };
    expect(seen.version).toBe(SDK_VERSION);
    expect(seen.sdk).toEqual(Object.keys(contract).sort());
    expect(seen.testing).toEqual(expect.arrayContaining(["TEST_CHAT", "TEST_DM", "TEST_USER", "createTestHost", "createTestChannelPort"]));
  });

  test("the scaffolder's command line lists the templates and refuses a bad id", async () => {
    const list = await ws.bun([ws.createCli, "--list"], ws.root);
    expect(list.exitCode).toBe(0);
    for (const template of TEMPLATES) expect(list.stdout).toContain(template);
    const bad = await ws.bun([ws.createCli, "Bad_Name", "--template", "tool"], ws.root);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain("cannot be a plugin id");
    expect(existsSync(join(ws.root, "Bad_Name"))).toBe(false);
  });

  test("every template type-checks, passes its tests and builds a plugin the host accepts", async () => {
    const results = await Promise.all(TEMPLATES.map(async (template) => {
      const id = `my-${template}`.slice(0, 32);
      // A name a plugin author may well type: quotes, a backslash, a `$` pattern and `*/` survive into the manifest (BUG-22).
      const project = await ws.scaffold(template, id, displayName(template));
      const typecheck = await ws.tsc(["--noEmit", "-p", project], project);
      const tests = await ws.bun(["test"], project);
      const built = typecheck.exitCode === 0 && tests.exitCode === 0 ? await ws.build(project) : null;
      return { template, id, project, typecheck, tests, built };
    }));
    for (const { template, id, project, typecheck, tests, built } of results) {
      expect(typecheck.exitCode, `${template}: tsc\n${typecheck.output}`).toBe(0);
      expect(tests.exitCode, `${template}: bun test\n${tests.output}`).toBe(0);
      expect(tests.output).toMatch(/\b0 fail\b/);
      expect(built).not.toBeNull();
      const { manifest, bundle } = built!;
      // What the host checks before it stores a bundle.
      const parsed = pluginManifestSchema.parse(manifest);
      expect(parsed).toMatchObject({ id, name: displayName(template), kind: "plugin", version: "1.0.0", minCoreVersion: SDK_MIN_CORE_VERSION, author: "Your Name", entry: "src/index.ts" });
      expect(effectiveRisk(parsed)).toBe(parsed.risk);
      const inspected = inspectBundle(bundle);
      expect(inspected.imports.every((name) => Object.hasOwn(HOST_MODULES, name))).toBe(true);
      expect(inspected.imports).toContain("@tgseek/sdk");
      expect(readdirSync(join(project, "dist")).sort()).toEqual(["build.json", "plugin.json", `${id}.mjs`].sort());
      expect(JSON.parse(readFileSync(join(project, "dist", "build.json"), "utf8"))).toMatchObject({
        id, version: "1.0.0", bundle: `${id}.mjs`, bundleSha256: inspected.sha256, permissionsHash: permissionsHash(parsed as PermissionGrant),
      });
    }
    const permissions = Object.fromEntries(results.map(({ template, built }) => [template, pluginManifestSchema.parse(built!.manifest)]).map(([template, manifest]) => [template, { risk: (manifest as PermissionGrant).risk, ...Object.fromEntries(Object.entries((manifest as PermissionGrant).permissions).filter(([, entries]) => entries.length > 0)) }]));
    expect(permissions).toEqual({
      "channel-driver": { risk: "elevated", channel: ["my-channel-driver"], network: ["bridge.example.com"], secrets: ["bridge_token"] },
      "command-event": { risk: "standard", storage: ["chat"], automation: ["command:welcome", "event:member", "notify"] },
      "kb-importer": { risk: "standard", network: ["docs.example.com"], storage: ["plugin"], automation: ["provider:kb-import"] },
      "observer-llm": { risk: "elevated", storage: ["chat", "chat-history"], automation: ["command:recap", "llm", "observe:message"] },
      tool: { risk: "safe", tools: ["notes_add", "notes_clear", "notes_list"], storage: ["chat"] },
      "tool-memory-skill": { risk: "standard", tools: ["decision_find", "decision_record"], storage: ["memory"], automation: ["skills"] },
    });
  }, 300_000);

  test("a plugin built with the package installs and runs in the host", async () => {
    registerHostVirtualModules();
    const project = await ws.scaffold("tool", "pkg-notes", "Package Notes");
    const { manifest, bundle } = await ws.build(project);

    const dataDir = mkdtempSync(join(tmpdir(), "tgseek-sdkpkg-"));
    const repos = freshRepos();
    const tools = new ToolExecutor([], silentLog);
    const channels = new ChannelRegistry(silentLog);
    const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, { proxy: undefined, proxyUnavailable: false }, silentLog);
    const ctx = createKernel({
      repos, tools, playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), channels, channelDrivers,
      http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig,
    }, silentLog);
    const manager = createPluginManager(ctx, silentLog);
    const engine = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: SDK_MIN_CORE_VERSION });
    disposers.push(async () => {
      await manager.disposeAll();
      repos.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const installed = await engine.install({ manifest, bundle }, { approval: { approved: true, permissionsHash: permissionsHash(manifest as unknown as PermissionGrant) } });
    expect(installed).toMatchObject({ id: "pkg-notes", version: "1.0.0", enabled: false });
    await engine.enable("pkg-notes");
    const services = makeServices(repos, makePort(repos).port);
    const call = async (name: string, args: unknown, caps: Array<"chat" | "mod">) => {
      const result = await tools.execute({ id: "t", name, argumentsJson: JSON.stringify(args) }, toolCtx(services, { callerId: "7", caps, scopeKey: groupScope(GROUP_ID) }));
      return { isError: result.isError, content: result.content };
    };
    expect(JSON.parse((await call("notes_add", { text: "from the npm package" }, ["chat"])).content)).toEqual({ saved: true, total: 1 });
    expect(JSON.parse((await call("notes_list", {}, ["chat"])).content)).toMatchObject({ total: 1, notes: [{ text: "from the npm package" }] });
    // The capability rule of the tool is enforced by the host's executor, not by plugin code.
    expect((await call("notes_clear", { confirm: true }, ["chat"])).isError).toBe(true);
    expect(JSON.parse((await call("notes_clear", { confirm: true }, ["chat", "mod"])).content)).toEqual({ cleared: true });
    // An older core refuses a plugin that asks for this SDK.
    const older = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: "0.6.3" });
    await expect(older.install({ manifest: { ...manifest, id: "pkg-notes-two" }, bundle }, { approval: { approved: true, permissionsHash: permissionsHash(manifest as unknown as PermissionGrant) } })).rejects.toThrow();
  }, 120_000);
});
