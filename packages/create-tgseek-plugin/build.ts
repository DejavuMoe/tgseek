/**
 * Builds the npm package `create-tgseek-plugin`:
 *
 *   bun run packages/create-tgseek-plugin/build.ts [--outdir <dir>]
 *
 * `dist/cli.js` plus the `templates/` directory as it is. With `--outdir` a
 * complete package directory is written there.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SDK_VERSION } from "../../src/sdk/contract/manifest";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");

export async function buildCreatePackage(options: { outdir?: string } = {}): Promise<string> {
  const pkgDir = resolve(options.outdir ?? here);
  const dist = join(pkgDir, "dist");
  const manifest = JSON.parse(readFileSync(join(here, "package.json"), "utf8")) as { version: string };
  // Released together with the SDK its templates ask for.
  if (manifest.version !== SDK_VERSION) throw new Error(`packages/create-tgseek-plugin/package.json is ${manifest.version}, SDK_VERSION is ${SDK_VERSION}`);
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  const built = await Bun.build({ entrypoints: [join(here, "src", "cli.ts")], outdir: dist, target: "bun", format: "esm", minify: false, sourcemap: "none", throw: false });
  if (!built.success) throw new Error(`building create-tgseek-plugin failed:\n${built.logs.map(String).join("\n")}`);
  for (const file of ["LICENSE", "NOTICE"]) if (existsSync(join(repo, file))) cpSync(join(repo, file), join(pkgDir, file));
  if (pkgDir !== here) {
    writeFileSync(join(pkgDir, "package.json"), readFileSync(join(here, "package.json")));
    cpSync(join(here, "README.md"), join(pkgDir, "README.md"));
    rmSync(join(pkgDir, "templates"), { recursive: true, force: true });
    cpSync(join(here, "templates"), join(pkgDir, "templates"), { recursive: true, filter: (source) => !/[\\/](node_modules|dist)$/.test(source) });
  }
  return pkgDir;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--outdir");
  console.log(`create-tgseek-plugin built in ${await buildCreatePackage(at >= 0 && args[at + 1] ? { outdir: args[at + 1]! } : {})}`);
}
