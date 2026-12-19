/**
 * The Linux sandbox launcher (`exec-linux.c`, installed by the image as `/usr/local/bin/tgseek-sandbox-exec`):
 * where it is, whether it may be used on this host and what it reports about the kernel. One place for the
 * sandbox runner (`runner.ts`) and the stdio MCP transport (`src/mcp/stdio-client.ts`, DU-82).
 */
import { existsSync } from "node:fs";
import path from "node:path";

/** Where the hardened image installs the launcher. */
export const DEFAULT_LAUNCHER = "/usr/local/bin/tgseek-sandbox-exec";

/** The launcher's C source, for development hosts and tests that build their own copy (`compileLauncher`). */
export const LAUNCHER_SOURCE = path.join(import.meta.dir, "exec-linux.c");

/** What the installed launcher reports about this kernel (`--probe`). */
export interface SandboxCapabilities {
  /** The launcher answered; false off Linux, without a launcher, or with one that predates the probe. */
  available: boolean;
  landlockAbi: number;
  /** An owner's command may read /proc (the service and PID 1 are not dumpable). */
  procVisible: boolean;
  /** Landlock limits TCP connections to the forwarder's port (ABI 4 and later). */
  proxyKernelEnforced: boolean;
  /** Signals and abstract Unix sockets are scoped to the command (ABI 6 and later). */
  signalScope: boolean;
}

/** Nothing confirmed: no launcher, not Linux, or a launcher that could not answer. */
export const NO_SANDBOX: Readonly<SandboxCapabilities> = Object.freeze({
  available: false, landlockAbi: 0, procVisible: false, proxyKernelEnforced: false, signalScope: false,
});

/** The launcher path to use: the one given, else the image's. */
export function launcherPath(launcher?: string): string {
  return launcher ?? DEFAULT_LAUNCHER;
}

/** True on Linux when the launcher file exists (it is not asked anything). */
export function launcherInstalled(launcher: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" && existsSync(launcher);
}

/** Asks the launcher what this kernel allows (`--probe`). Never throws: anything unexpected is "nothing confirmed". */
export function probeLauncher(launcher: string, platform: NodeJS.Platform = process.platform): SandboxCapabilities {
  if (!launcherInstalled(launcher, platform)) return { ...NO_SANDBOX };
  try {
    const probe = Bun.spawnSync([launcher, "--probe"], { env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 });
    const report = probe.exitCode === 0 ? JSON.parse(probe.stdout.toString()) as Partial<Record<keyof SandboxCapabilities, unknown>> : null;
    if (report && typeof report.landlockAbi === "number") {
      return {
        available: report.landlockAbi > 0,
        landlockAbi: report.landlockAbi,
        procVisible: report.procVisible === true,
        proxyKernelEnforced: report.proxyKernelEnforced === true,
        signalScope: report.signalScope === true,
      };
    }
  } catch {
    // an older or broken launcher: keep "nothing confirmed"
  }
  return { ...NO_SANDBOX };
}

const probes = new Map<string, SandboxCapabilities>();

/** `probeLauncher`, asked once per launcher path and platform for the life of the process. */
export function launcherCapabilities(launcher: string, platform: NodeJS.Platform = process.platform): SandboxCapabilities {
  const key = `${platform}\0${launcher}`;
  let caps = probes.get(key);
  if (!caps) {
    caps = probeLauncher(launcher, platform);
    probes.set(key, caps);
  }
  return caps;
}

/** True when the launcher is installed on Linux and confirms Landlock (ABI 1 or later). */
export function launcherAvailable(launcher: string, platform: NodeJS.Platform = process.platform): boolean {
  return launcherInstalled(launcher, platform) && launcherCapabilities(launcher, platform).available;
}

/**
 * Builds the launcher from its source with the image's warning flags. For development hosts and tests only: the
 * service never compiles anything, it uses the launcher the image installed. Returns the compiler's diagnostics on
 * failure.
 */
export function compileLauncher(output: string, source: string = LAUNCHER_SOURCE): { ok: boolean; stderr: string } {
  try {
    const built = Bun.spawnSync(["cc", "-Wall", "-Wextra", "-Werror", "-O2", "-o", output, source], { stdout: "ignore", stderr: "pipe" });
    return { ok: built.exitCode === 0, stderr: built.stderr.toString() };
  } catch (err) {
    return { ok: false, stderr: err instanceof Error ? err.message : String(err) };
  }
}
