#!/usr/bin/env bun
/**
 * `tgseek-plugin`: the build tool of `@tgseek/sdk`.
 *
 *   tgseek-plugin build                  bundle the plugin and write plugin.json
 *   tgseek-plugin dev --url <console>    build, upload to a service in development mode, repeat on change
 *
 * The development token is read from the environment (`TGSEEK_DEV_TOKEN`) or a
 * file (`--token-file`), never from the command line, so it does not end up in
 * the shell history.
 */
import { existsSync, readFileSync, realpathSync, watch } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { SDK_VERSION } from "../../../src/sdk/contract/manifest";
import { buildPlugin, PluginBuildError, uploadPlugin, type BuildPluginOptions, type BuildPluginResult } from "./build-plugin";

const HELP = `tgseek-plugin ${SDK_VERSION}

Usage:
  tgseek-plugin build [options]
  tgseek-plugin dev --url <console address> [options]

Options:
  --entry <file>        source entry (default: src/index.ts, or "tgseek.entry" in package.json)
  --outdir <dir>        output directory (default: dist)
  --author <name>       manifest author (default: "author" in package.json)
  --min-core <version>  lowest tgseek version able to run the plugin
  --url <address>       dev: the Web Admin Console, such as http://127.0.0.1:8787
  --token-file <file>   dev: file holding the development token (default: the TGSEEK_DEV_TOKEN variable)
  --once                dev: build and upload once, then exit
  -h, --help            show this text
  -v, --version         show the SDK version

"build" writes <outdir>/<id>.mjs, <outdir>/plugin.json and <outdir>/build.json.
Upload the first two in the console (Extensions → Manual install) or publish them in a marketplace index.

"dev" needs development mode switched on in the console and a plugin that is already installed there:
it replaces the plugin's code while the permissions stay exactly the approved ones.`;

interface Args {
  command: string | undefined;
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set(["entry", "outdir", "author", "min-core", "url", "token-file"]);
const SWITCHES = new Set(["once", "help", "version"]);

function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h") flags.set("help", true);
    else if (arg === "-v") flags.set("version", true);
    else if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2) as [string, string | undefined];
      if (SWITCHES.has(name)) flags.set(name, true);
      else if (VALUE_FLAGS.has(name)) {
        const value = inline ?? argv[++i];
        if (value === undefined || value.startsWith("--")) throw new PluginBuildError(`--${name} needs a value.`);
        flags.set(name, value);
      } else throw new PluginBuildError(`Unknown option --${name}. Run tgseek-plugin --help.`);
    } else if (command === undefined) command = arg;
    else throw new PluginBuildError(`Unexpected argument "${arg}". Run tgseek-plugin --help.`);
  }
  return { command, flags };
}

function buildOptions(flags: Args["flags"]): BuildPluginOptions {
  const text = (name: string) => (typeof flags.get(name) === "string" ? (flags.get(name) as string) : undefined);
  return {
    ...(text("entry") ? { entry: text("entry")! } : {}),
    ...(text("outdir") ? { outdir: text("outdir")! } : {}),
    ...(text("author") ? { author: text("author")! } : {}),
    ...(text("min-core") ? { minCoreVersion: text("min-core")! } : {}),
  };
}

function report(result: BuildPluginResult): void {
  const { manifest } = result;
  const asked = Object.entries(manifest.permissions).filter(([, entries]) => entries.length > 0).map(([domain, entries]) => `${domain}: ${entries.join(", ")}`);
  console.log(`${manifest.id} ${manifest.version} (${manifest.risk}) built: ${relative(process.cwd(), result.bundleFile)}, ${(result.bundleBytes / 1024).toFixed(1)} KiB`);
  console.log(`  bundle sha256    ${result.bundleSha256}`);
  console.log(`  manifest sha256  ${result.manifestSha256}`);
  console.log(`  permissions      ${asked.length ? asked.join("; ") : "none"}`);
  for (const warning of result.warnings) console.warn(`  warning: ${warning}`);
}

function devToken(flags: Args["flags"]): string {
  const file = flags.get("token-file");
  if (typeof file === "string") {
    if (!existsSync(file)) throw new PluginBuildError(`The token file ${file} does not exist.`);
    const token = readFileSync(file, "utf8").trim();
    if (token) return token;
    throw new PluginBuildError(`The token file ${file} is empty.`);
  }
  const token = process.env.TGSEEK_DEV_TOKEN?.trim();
  if (!token) throw new PluginBuildError("Set TGSEEK_DEV_TOKEN to the development token from the console (Extensions → Installed → Development mode), or pass --token-file.");
  return token;
}

async function buildAndUpload(options: BuildPluginOptions, url: string, token: string): Promise<boolean> {
  const result = await buildPlugin(options);
  report(result);
  const upload = await uploadPlugin(result, { url, token });
  if (!upload.ok) {
    console.error(`  upload refused (${upload.status}${upload.code ? ` ${upload.code}` : ""}): ${upload.error ?? "no reason given"}`);
    return false;
  }
  const plugin = upload.plugin;
  console.log(`  uploaded: ${plugin?.enabled ? (plugin.active ? "running" : "enabled, not running") : "installed, disabled"}${plugin?.error ? ` (${plugin.error})` : ""}`);
  return true;
}

async function dev(flags: Args["flags"]): Promise<number> {
  const url = flags.get("url");
  if (typeof url !== "string") throw new PluginBuildError("dev needs --url <console address>, such as http://127.0.0.1:8787.");
  const token = devToken(flags);
  const options = buildOptions(flags);
  const watched = resolve(process.cwd(), "src");
  if (!flags.get("once")) {
    if (!existsSync(watched)) throw new PluginBuildError("dev watches the src directory of the project; it does not exist here.");
    // Follow existing symlinks even when the final output directory is new.
    let parent = resolve(options.outdir ?? "dist");
    while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
    const path = relative(realpathSync(watched), realpathSync(parent));
    if (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)) {
      throw new PluginBuildError("dev watches src. Choose an --outdir outside src or use --once.");
    }
  }
  const attempt = async () => {
    try {
      return await buildAndUpload(options, url, token);
    } catch (err) {
      console.error(err instanceof PluginBuildError ? err.message : err);
      return false;
    }
  };
  const first = await attempt();
  if (flags.get("once")) return first ? 0 : 1;

  console.log(`watching ${relative(process.cwd(), watched) || "."} (Ctrl+C to stop)`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  const run = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    do {
      again = false;
      await attempt();
    } while (again);
    running = false;
  };
  watch(watched, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), 250);
  });
  await new Promise<void>((done) => process.once("SIGINT", () => done()));
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const { command, flags } = parseArgs(argv);
  if (flags.get("version")) {
    console.log(SDK_VERSION);
    return 0;
  }
  if (flags.get("help") || command === undefined || command === "help") {
    console.log(HELP);
    return command === undefined && !flags.get("help") ? 1 : 0;
  }
  if (command === "build") {
    report(await buildPlugin(buildOptions(flags)));
    return 0;
  }
  if (command === "dev") return dev(flags);
  throw new PluginBuildError(`Unknown command "${command}". Run tgseek-plugin --help.`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof PluginBuildError ? `tgseek-plugin: ${err.message}` : err);
      process.exit(1);
    },
  );
}

export { main };
