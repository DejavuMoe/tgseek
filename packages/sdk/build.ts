/**
 * Builds the npm package `@tgseek/sdk` into `packages/sdk/dist`:
 *
 *   bun run packages/sdk/build.ts [--no-types] [--outdir <dir>]
 *
 * - `index.js`, `testing.js`, `cli.js` (and the chunk they share) from the
 *   contract in `src/sdk/contract`, the mock host in `src/sdk/testing` and the
 *   build tool next to this file; `zod` stays a peer dependency.
 * - `types/`: declarations emitted by `tsc` from the same sources.
 *
 * With `--outdir` a complete package directory (with `package.json`) is
 * written there instead, which is what the tests install from.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SDK_VERSION } from "../../src/sdk/contract/manifest";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");

export interface BuildSdkOptions {
  /** A package directory to fill; default `packages/sdk` itself (only `dist` and the licence files are written). */
  outdir?: string;
  /** Emit `.d.ts` files (takes a few seconds); default true. */
  types?: boolean;
}

export async function buildSdkPackage(options: BuildSdkOptions = {}): Promise<string> {
  const pkgDir = resolve(options.outdir ?? here);
  const dist = join(pkgDir, "dist");
  const manifest = JSON.parse(readFileSync(join(here, "package.json"), "utf8")) as { version: string };
  if (manifest.version !== SDK_VERSION) throw new Error(`packages/sdk/package.json is ${manifest.version}, SDK_VERSION is ${SDK_VERSION}`);

  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  const built = await Bun.build({
    entrypoints: [join(here, "src", "index.ts"), join(here, "src", "testing.ts"), join(here, "src", "cli.ts")],
    outdir: dist,
    target: "bun",
    format: "esm",
    // One shared chunk: `definePlugin` and `isPlugin` are the same functions from every entry.
    splitting: true,
    external: ["zod"],
    minify: false,
    sourcemap: "none",
    throw: false,
  });
  if (!built.success) throw new Error(`building @tgseek/sdk failed:\n${built.logs.map(String).join("\n")}`);

  if (options.types !== false) {
    const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");
    const run = Bun.spawnSync([process.execPath, tsc, "-p", join(here, "tsconfig.types.json"), "--outDir", join(dist, "types")], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (run.exitCode !== 0) throw new Error(`emitting the declarations of @tgseek/sdk failed:\n${run.stdout.toString()}${run.stderr.toString()}`);
  }

  for (const file of ["LICENSE", "NOTICE"]) if (existsSync(join(repo, file))) cpSync(join(repo, file), join(pkgDir, file));
  if (pkgDir !== here) {
    writeFileSync(join(pkgDir, "package.json"), readFileSync(join(here, "package.json")));
    cpSync(join(here, "README.md"), join(pkgDir, "README.md"));
  }
  return pkgDir;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--outdir");
  const dir = await buildSdkPackage({ types: !args.includes("--no-types"), ...(at >= 0 && args[at + 1] ? { outdir: args[at + 1]! } : {}) });
  console.log(`@tgseek/sdk ${SDK_VERSION} built in ${dir}`);
}
