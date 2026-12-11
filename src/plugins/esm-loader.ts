/**
 * Dynamic ESM plugin bundles (docs/plugin-sdk.md §2).
 *
 * An installed plugin is one self-contained ES module stored under
 * `<DATA_DIR>/plugins/<id>/<sha256>.mjs` next to its `manifest.json`. The
 * file name is the SHA-256 of its bytes, so every version has its own module
 * identity: a hot upgrade imports a new URL and never meets a stale module
 * cache entry.
 *
 * A bundle may import three packages, `@tgseek/sdk`, `cordis` and `zod`, and
 * the host answers all three with its own module instances. A plugin therefore
 * shares the core's `Context`, `z` and SDK registries instead of bringing
 * duplicates that would fail `instanceof` and schema checks.
 *
 * This is in-process code, not a sandbox: what keeps it honest is the
 * operator's approval of its permissions, the SHA-256 of what was approved,
 * and the SDK facade that refuses everything outside those permissions.
 */
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as cordis from "cordis";
import * as zod from "zod";
import * as sdk from "../sdk";
import type { AnyPlugin } from "../sdk/types";
import { PluginOperationError } from "./errors";
import { isValidPluginId } from "./ids";
import { PLUGIN_ALLOWED_BUILTINS, PLUGIN_BUNDLE_EXTERNALS, PLUGIN_MAX_BUNDLE_BYTES, PLUGIN_MAX_MANIFEST_BYTES } from "../sdk/contract/manifest";
import { normalizePermissions, SHA256_RE, type PluginManifest } from "./permissions";

/** The only packages a bundle may import; each resolves to the host's own module. */
export const HOST_MODULES: Readonly<Record<(typeof PLUGIN_BUNDLE_EXTERNALS)[number], object>> = Object.freeze({ "@tgseek/sdk": sdk, cordis, zod });
export const BUNDLE_EXTERNALS: readonly string[] = PLUGIN_BUNDLE_EXTERNALS;

/**
 * Runtime builtins a bundle may import besides the host modules: pure helpers
 * only. Files, processes, sockets, workers and module loading stay out.
 */
export const ALLOWED_BUILTINS: ReadonlySet<string> = new Set(PLUGIN_ALLOWED_BUILTINS);

export const MAX_BUNDLE_BYTES = PLUGIN_MAX_BUNDLE_BYTES;
export const MAX_MANIFEST_BYTES = PLUGIN_MAX_MANIFEST_BYTES;

let registered = false;

/**
 * Registers the host modules as virtual modules for every later import in this
 * process. Idempotent; must run before the first plugin bundle is imported.
 */
export function registerHostVirtualModules(): void {
  if (registered) return;
  registered = true;
  Bun.plugin({
    name: "tgseek-host-modules",
    setup(build) {
      for (const [specifier, exports] of Object.entries(HOST_MODULES)) {
        build.module(specifier, () => ({ exports: exports as Record<string, unknown>, loader: "object" }));
      }
    },
  });
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/**
 * Checks a bundle before it touches the disk: size, UTF-8, syntax and its
 * imports. Returns the SHA-256 that names it.
 */
export function inspectBundle(bytes: Uint8Array): { sha256: string; imports: string[] } {
  if (bytes.byteLength === 0) throw new PluginOperationError(422, "BUNDLE_INVALID", "The plugin bundle is empty.");
  if (bytes.byteLength > MAX_BUNDLE_BYTES) {
    throw new PluginOperationError(413, "BUNDLE_TOO_LARGE", `The plugin bundle exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MiB.`);
  }
  let code: string;
  let scanned: Array<{ kind: string; path: string }>;
  try {
    code = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    scanned = new Bun.Transpiler({ loader: "js" }).scanImports(code);
  } catch {
    throw new PluginOperationError(422, "BUNDLE_INVALID", "The plugin bundle is not a valid UTF-8 JavaScript module.");
  }
  const imports = [...new Set(scanned.map((entry) => entry.path))].sort();
  for (const { kind, path } of scanned) {
    if (kind !== "import-statement") {
      throw new PluginOperationError(422, "BUNDLE_FORBIDDEN_IMPORT", `The plugin bundle loads "${path}" at runtime (${kind}); only static imports are allowed.`);
    }
    if (Object.hasOwn(HOST_MODULES, path) || ALLOWED_BUILTINS.has(path.replace(/^node:/, ""))) continue;
    throw new PluginOperationError(422, "BUNDLE_FORBIDDEN_IMPORT", `The plugin bundle imports "${path}"; only ${BUNDLE_EXTERNALS.join(", ")} are available to plugins.`);
  }
  return { sha256: sha256Hex(bytes), imports };
}

/** Imports a stored bundle and returns the plugin it exports. */
export async function importPluginBundle(file: string): Promise<AnyPlugin> {
  registerHostVirtualModules();
  let module: { default?: unknown };
  try {
    module = (await import(pathToFileURL(file).href)) as { default?: unknown };
  } catch (err) {
    throw new PluginOperationError(422, "BUNDLE_LOAD_FAILED", "The plugin bundle could not be loaded.", { cause: err });
  }
  if (!sdk.isPlugin(module.default)) {
    throw new PluginOperationError(422, "BUNDLE_NO_PLUGIN", "The default export of the plugin bundle is not a definePlugin() result of @tgseek/sdk.");
  }
  return module.default as AnyPlugin;
}

/** The code must be the plugin the manifest describes: same id and version, and no other risk or permissions. */
export function assertBundleMatchesManifest(plugin: AnyPlugin, manifest: PluginManifest): void {
  const differs = (field: string) =>
    new PluginOperationError(422, "MANIFEST_MISMATCH", `The plugin bundle declares a different ${field} than its manifest.`);
  if (plugin.id !== manifest.id) throw differs("id");
  if (plugin.version !== manifest.version) throw differs("version");
  if (plugin.risk !== undefined && plugin.risk !== manifest.risk) throw differs("risk");
  if (plugin.category !== undefined && plugin.category !== manifest.category) throw differs("category");
  if (plugin.permissions !== undefined) {
    let declared: string;
    try {
      declared = JSON.stringify(normalizePermissions(plugin.permissions));
    } catch {
      throw new PluginOperationError(422, "MANIFEST_MISMATCH", "The plugin bundle declares invalid permissions.");
    }
    if (declared !== JSON.stringify(normalizePermissions(manifest.permissions))) throw differs("set of permissions");
  }
}

function atomicWrite(file: string, data: Uint8Array | string): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** The files of installed plugins: `<DATA_DIR>/plugins/<id>/<sha256>.mjs` and `manifest.json`. */
export class PluginBundleStore {
  readonly root: string;

  constructor(dataDir: string) {
    this.root = join(dataDir, "plugins");
  }

  private dir(id: string): string {
    if (!isValidPluginId(id)) throw new PluginOperationError(400, "INVALID_PLUGIN_ID", "Invalid plugin id.");
    return join(this.root, id);
  }

  /** Absolute path of one bundle. */
  bundleFile(id: string, sha256: string): string {
    if (!SHA256_RE.test(sha256)) throw new PluginOperationError(400, "INVALID_SHA256", "Invalid bundle digest.");
    return join(this.dir(id), `${sha256}.mjs`);
  }

  /** The path stored in `installed_plugins.bundle_path`, relative to `DATA_DIR`. */
  relativeBundlePath(id: string, sha256: string): string {
    this.bundleFile(id, sha256);
    return `plugins/${id}/${sha256}.mjs`;
  }

  manifestFile(id: string): string {
    return join(this.dir(id), "manifest.json");
  }

  private ensureDir(id: string): string {
    const dir = this.dir(id);
    for (const path of [this.root, dir]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      // A symlink here would let a bundle land outside DATA_DIR.
      if (!lstatSync(path).isDirectory()) throw new PluginOperationError(500, "PLUGIN_DIR_INVALID", "The plugin directory is not a directory.");
    }
    return dir;
  }

  /** Stores a bundle under its digest. The bytes are hashed again: the name always tells the truth. */
  saveBundle(id: string, sha256: string, bytes: Uint8Array): string {
    if (sha256Hex(bytes) !== sha256) throw new PluginOperationError(422, "BUNDLE_SHA256_MISMATCH", "The plugin bundle does not match its SHA-256.");
    this.ensureDir(id);
    const file = this.bundleFile(id, sha256);
    atomicWrite(file, bytes);
    return file;
  }

  saveManifest(id: string, manifest: PluginManifest): void {
    this.ensureDir(id);
    atomicWrite(this.manifestFile(id), JSON.stringify(manifest, null, 2) + "\n");
  }

  /** Whether the stored bundle exists, is a regular file and still has the digest it is named after. */
  verify(id: string, sha256: string): boolean {
    let fd: number | undefined;
    try {
      const file = this.bundleFile(id, sha256);
      if (!lstatSync(file).isFile()) return false;
      fd = openSync(file, "r");
      const { size } = fstatSync(fd);
      if (size === 0 || size > MAX_BUNDLE_BYTES) return false;
      const bytes = Buffer.alloc(size);
      return readSync(fd, bytes, 0, size, 0) === size && sha256Hex(bytes) === sha256;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Digests of the bundles on disk for one plugin. */
  bundles(id: string): string[] {
    try {
      return readdirSync(this.dir(id)).flatMap((name) => (name.endsWith(".mjs") && SHA256_RE.test(name.slice(0, -4)) ? [name.slice(0, -4)] : []));
    } catch {
      return [];
    }
  }

  removeBundle(id: string, sha256: string): void {
    rmSync(this.bundleFile(id, sha256), { force: true });
  }

  /** Deletes every bundle of the plugin except `keep` (the old versions after an upgrade). Best effort. */
  prune(id: string, keep: string): void {
    for (const sha256 of this.bundles(id)) {
      if (sha256 === keep) continue;
      try {
        this.removeBundle(id, sha256);
      } catch { /* An old bundle left behind is harmless; nothing refers to it. */ }
    }
  }

  /** Removes the plugin's directory. The directory is moved aside first, so a failed delete never leaves a half-removed plugin in place. */
  remove(id: string): void {
    const dir = this.dir(id);
    const tombstone = join(this.root, `.removed-${randomUUID()}`);
    try {
      renameSync(dir, tombstone);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    rmSync(tombstone, { recursive: true, force: true });
  }
}
