/**
 * A plugin author's machine for tests: the npm packages `@tgseek/sdk` and
 * `create-tgseek-plugin` built into a temporary `node_modules`, outside the
 * repository, with nothing of the core in reach.
 *
 *   <root>/node_modules/@tgseek/sdk            the built package
 *   <root>/node_modules/create-tgseek-plugin   the built package
 *   <root>/node_modules/{zod,typescript,@types/bun}   links to the versions this repository pins
 *   <root>/<project>/                          scaffolded plugin projects
 *
 * The packages are built once per test process and shared by the files that
 * need them (the package tests and the v0.6.4 end-to-end test).
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildCreatePackage } from "../packages/create-tgseek-plugin/build";
import { buildSdkPackage } from "../packages/sdk/build";

const REPO = resolve(import.meta.dir, "..");

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Both streams, for an assertion message. */
  output: string;
}

export interface SdkWorkspace {
  root: string;
  sdkDir: string;
  createDir: string;
  /** `tgseek-plugin` of the built SDK package. */
  pluginCli: string;
  /** `create-tgseek-plugin` of the built package. */
  createCli: string;
  /** Runs Bun with the given arguments. */
  bun(args: string[], cwd: string, env?: Record<string, string>): Promise<CommandResult>;
  /** Runs the TypeScript compiler this repository pins. */
  tsc(args: string[], cwd: string): Promise<CommandResult>;
  /** Scaffolds `<root>/<id>` from a template with the built `create-tgseek-plugin`. */
  scaffold(template: string, id: string, name?: string): Promise<string>;
  /** Runs `tgseek-plugin build` in a project and returns what it wrote. */
  build(project: string, args?: string[]): Promise<{ manifest: Record<string, unknown>; bundle: Uint8Array<ArrayBuffer>; id: string }>;
}

function link(root: string, name: string): void {
  const target = realpathSync(join(REPO, "node_modules", name));
  const path = join(root, "node_modules", name);
  mkdirSync(dirname(path), { recursive: true });
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  symlinkSync(target, path, "junction");
}

async function run(cmd: string[], cwd: string, env?: Record<string, string>): Promise<CommandResult> {
  const child = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout, stderr, output: `${stdout}\n${stderr}`.trim() };
}

let shared: Promise<SdkWorkspace> | undefined;

/** The workspace of this test process; built on first use and removed when the process exits. */
export function sdkWorkspace(): Promise<SdkWorkspace> {
  shared ??= (async () => {
    const root = mkdtempSync(join(tmpdir(), "tgseek-sdk-"));
    process.on("exit", () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // A file still open on Windows: the directory is in the system's temporary folder.
      }
    });
    const sdkDir = join(root, "node_modules", "@tgseek", "sdk");
    const createDir = join(root, "node_modules", "create-tgseek-plugin");
    mkdirSync(sdkDir, { recursive: true });
    mkdirSync(createDir, { recursive: true });
    await buildSdkPackage({ outdir: sdkDir });
    await buildCreatePackage({ outdir: createDir });
    for (const name of ["zod", "typescript", "@types/bun"]) link(root, name);

    const pluginCli = join(sdkDir, "dist", "cli.js");
    const createCli = join(createDir, "dist", "cli.js");
    const bun = (args: string[], cwd: string, env?: Record<string, string>) => run([process.execPath, ...args], cwd, env);
    const workspace: SdkWorkspace = {
      root,
      sdkDir,
      createDir,
      pluginCli,
      createCli,
      bun,
      tsc: (args, cwd) => run([process.execPath, join(REPO, "node_modules", "typescript", "bin", "tsc"), ...args], cwd),
      async scaffold(template, id, name) {
        const result = await bun([createCli, id, "--template", template, ...(name ? ["--name", name] : [])], root);
        if (result.exitCode !== 0) throw new Error(`create-tgseek-plugin ${template} failed:\n${result.output}`);
        return join(root, id);
      },
      async build(project, args = []) {
        const result = await bun([pluginCli, "build", ...args], project);
        if (result.exitCode !== 0) throw new Error(`tgseek-plugin build failed in ${project}:\n${result.output}`);
        const manifest = JSON.parse(readFileSync(join(project, "dist", "plugin.json"), "utf8")) as Record<string, unknown>;
        const id = String(manifest.id);
        return { manifest, id, bundle: new Uint8Array(readFileSync(join(project, "dist", `${id}.mjs`))) as Uint8Array<ArrayBuffer> };
      },
    };
    return workspace;
  })();
  return shared;
}
