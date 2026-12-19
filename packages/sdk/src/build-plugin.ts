/**
 * `tgseek-plugin build`: one bundle and the manifest that describes it.
 *
 * The manifest is not written by hand. The tool bundles the entry, imports
 * the result and reads what `definePlugin` declared, so `plugin.json` and the
 * code cannot disagree (`MANIFEST_MISMATCH` cannot happen by construction),
 * and it applies the checks the host applies before installing: only static
 * imports of `@tgseek/sdk`, `cordis`, `zod` and a few pure builtins, no native
 * addons, the size limit, the manifest schema.
 *
 * Runs under Bun (it uses `Bun.build`).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  effectiveRisk,
  LOCALIZED_TEXT_MIN_CORE_VERSION,
  minimumRisk,
  normalizePermissions,
  permissionsHash,
  PLUGIN_ALLOWED_BUILTINS,
  PLUGIN_BUNDLE_EXTERNALS,
  PLUGIN_MAX_BUNDLE_BYTES,
  PLUGIN_MAX_MANIFEST_BYTES,
  PLUGIN_SCHEMA_VERSION,
  pluginManifestSchema,
  SDK_API_VERSION,
  SDK_MIN_CORE_VERSION,
  semverSchema,
  type PluginManifest,
} from "../../../src/sdk/contract/manifest";

export class PluginBuildError extends Error {
  override name = "PluginBuildError";
}

export interface BuildPluginOptions {
  /** The plugin project; default: the current directory. */
  cwd?: string;
  /** Source entry, relative to the project; default `tgseek.entry` of `package.json`, else `src/index.ts`. */
  entry?: string;
  /** Where the files go, relative to the project; default `dist`. */
  outdir?: string;
  /** Default `tgseek.author` or `author` of `package.json`. */
  author?: string;
  /** Lowest core version able to run the plugin; default `tgseek.minCoreVersion`, else the core this SDK shipped with. */
  minCoreVersion?: string;
}

export interface BuildPluginResult {
  manifest: PluginManifest;
  /** `<outdir>/plugin.json`. */
  manifestFile: string;
  /** `<outdir>/<id>.mjs`. */
  bundleFile: string;
  bundleSha256: string;
  manifestSha256: string;
  /** What the operator's approval is bound to. */
  permissionsHash: string;
  bundleBytes: number;
  warnings: string[];
}

interface ProjectPackage {
  author?: unknown;
  tgseek?: { entry?: unknown; author?: unknown; minCoreVersion?: unknown };
}

const sha256 = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const posix = (path: string) => path.replaceAll("\\", "/");

function readPackage(cwd: string): ProjectPackage {
  const file = join(cwd, "package.json");
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ProjectPackage;
  } catch {
    throw new PluginBuildError("package.json is not valid JSON.");
  }
}

function authorOf(pkg: ProjectPackage): string | undefined {
  const own = pkg.tgseek?.author ?? pkg.author;
  if (typeof own === "string") return own.replace(/\s*<[^>]*>|\s*\([^)]*\)/g, "").trim() || undefined;
  const name = (own as { name?: unknown } | undefined)?.name;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

/** The same rule the host applies in `inspectBundle`: static imports of the host modules and pure builtins only. */
export function checkBundleImports(code: string): string[] {
  let scanned: Array<{ kind: string; path: string }>;
  try {
    scanned = new Bun.Transpiler({ loader: "js" }).scanImports(code);
  } catch {
    throw new PluginBuildError("The bundle is not a valid JavaScript module.");
  }
  const externals: readonly string[] = PLUGIN_BUNDLE_EXTERNALS;
  const builtins: readonly string[] = PLUGIN_ALLOWED_BUILTINS;
  for (const { kind, path } of scanned) {
    if (kind !== "import-statement") {
      throw new PluginBuildError(`The bundle loads "${path}" at runtime (${kind}); a plugin may only use static imports.`);
    }
    if (externals.includes(path) || builtins.includes(path.replace(/^node:/, ""))) continue;
    throw new PluginBuildError(
      `The bundle imports "${path}". A plugin may import ${externals.join(", ")} and these builtins: ${builtins.join(", ")}. `
      + "Files, processes, sockets and other packages' native code are not available; bundle pure JavaScript dependencies into the plugin.",
    );
  }
  return [...new Set(scanned.map((entry) => entry.path))].sort();
}

export async function buildPlugin(options: BuildPluginOptions = {}): Promise<BuildPluginResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const pkg = readPackage(cwd);
  const entry = posix(options.entry ?? (typeof pkg.tgseek?.entry === "string" ? pkg.tgseek.entry : "src/index.ts"));
  const entryFile = resolve(cwd, entry);
  if (isAbsolute(entry) || relative(cwd, entryFile).startsWith("..")) throw new PluginBuildError(`The entry must be inside the project: ${entry}`);
  if (!existsSync(entryFile)) throw new PluginBuildError(`The entry ${entry} does not exist.`);
  const outdir = resolve(cwd, options.outdir ?? "dist");
  const warnings: string[] = [];

  const built = await Bun.build({
    entrypoints: [entryFile],
    target: "bun",
    format: "esm",
    external: [...PLUGIN_BUNDLE_EXTERNALS],
    minify: false,
    sourcemap: "none",
    throw: false,
  });
  if (!built.success) throw new PluginBuildError(`The build failed:\n${built.logs.map(String).join("\n")}`);
  if (built.outputs.length !== 1 || built.outputs[0]!.kind !== "entry-point") {
    throw new PluginBuildError(`A plugin is one JavaScript file; this build produced ${built.outputs.length} (assets and code splitting are not supported).`);
  }
  const bytes = new Uint8Array(await built.outputs[0]!.arrayBuffer());
  if (bytes.byteLength > PLUGIN_MAX_BUNDLE_BYTES) {
    throw new PluginBuildError(`The bundle is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MiB; the host accepts at most ${PLUGIN_MAX_BUNDLE_BYTES / 1024 / 1024} MiB.`);
  }
  const code = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (/\.node["'`]/.test(code)) throw new PluginBuildError("The bundle references a native .node addon; plugins are pure JavaScript.");
  checkBundleImports(code);
  const bundleSha256 = sha256(bytes);

  // Read what `definePlugin` declared from the very bytes that will be installed.
  mkdirSync(outdir, { recursive: true });
  const staging = join(outdir, `.build-${bundleSha256.slice(0, 16)}.mjs`);
  writeFileSync(staging, bytes);
  let exported: unknown;
  try {
    exported = ((await import(pathToFileURL(staging).href)) as { default?: unknown }).default;
  } catch (err) {
    rmSync(staging, { force: true });
    throw new PluginBuildError(`The bundle does not load: ${err instanceof Error ? err.message : String(err)}`);
  }
  const plugin = exported as {
    id?: unknown; name?: unknown; description?: unknown; version?: unknown; risk?: unknown; category?: unknown; permissions?: unknown;
    configSchema?: unknown; setup?: unknown; schemaVersion?: unknown; sdk?: unknown; names?: unknown; descriptions?: unknown;
  } | null | undefined;
  try {
    if (!plugin || typeof plugin !== "object" || typeof plugin.setup !== "function" || plugin.schemaVersion !== PLUGIN_SCHEMA_VERSION || plugin.sdk !== SDK_API_VERSION) {
      throw new PluginBuildError(`The default export of ${entry} must be the result of definePlugin({...}) from @tgseek/sdk.`);
    }
    let permissions: ReturnType<typeof normalizePermissions>;
    try {
      permissions = normalizePermissions(plugin.permissions as Parameters<typeof normalizePermissions>[0]);
    } catch (err) {
      const issue = err instanceof z.ZodError ? err.issues[0] : undefined;
      throw new PluginBuildError(`Invalid permissions${issue ? ` (${issue.path.join(".")}: ${issue.message})` : ""}.`);
    }
    const minimum = minimumRisk(permissions);
    const risk = (plugin.risk ?? minimum) as PluginManifest["risk"];
    if (plugin.risk !== undefined && effectiveRisk({ risk, permissions }) !== risk) {
      warnings.push(`risk "${String(plugin.risk)}" understates these permissions; the host shows and treats the plugin as "${minimum}".`);
    }
    let configSchema: Record<string, unknown> | undefined;
    if (plugin.configSchema !== undefined) {
      try {
        configSchema = z.toJSONSchema(plugin.configSchema as z.ZodType, { target: "draft-07", io: "input", unrepresentable: "any" }) as Record<string, unknown>;
        delete configSchema.$schema;
      } catch {
        warnings.push("configSchema could not be described as JSON Schema; the console will offer a JSON field for the settings.");
      }
    }
    const author = options.author ?? authorOf(pkg);
    if (!author) throw new PluginBuildError('The manifest needs an author: set "author" in package.json or pass --author.');
    let minCoreVersion = options.minCoreVersion ?? (typeof pkg.tgseek?.minCoreVersion === "string" ? pkg.tgseek.minCoreVersion : SDK_MIN_CORE_VERSION);
    // An older core refuses a manifest with texts in other languages; say so in the manifest, so its marketplace does not offer the plugin.
    const localized = plugin.names !== undefined || plugin.descriptions !== undefined;
    if (localized && semverSchema.safeParse(minCoreVersion).success && Bun.semver.order(minCoreVersion, LOCALIZED_TEXT_MIN_CORE_VERSION) < 0) {
      if (minCoreVersion !== SDK_MIN_CORE_VERSION) {
        warnings.push(`minCoreVersion ${minCoreVersion} was raised to ${LOCALIZED_TEXT_MIN_CORE_VERSION}: an older core refuses a manifest with names or descriptions in other languages.`);
      }
      minCoreVersion = LOCALIZED_TEXT_MIN_CORE_VERSION;
    }
    const parsed = pluginManifestSchema.safeParse({
      schemaVersion: PLUGIN_SCHEMA_VERSION,
      id: plugin.id,
      kind: "plugin",
      version: plugin.version,
      minCoreVersion,
      risk,
      category: plugin.category ?? "general",
      name: plugin.name,
      description: plugin.description,
      // The manifest schema checks them; a wrong language or an empty text stops the build.
      ...(plugin.names !== undefined ? { names: plugin.names } : {}),
      ...(plugin.descriptions !== undefined ? { descriptions: plugin.descriptions } : {}),
      author,
      entry,
      permissions,
      ...(configSchema ? { configSchema } : {}),
    });
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "(plugin)"}: ${issue.message}`).join("; ");
      throw new PluginBuildError(`definePlugin does not describe an installable plugin: ${issues}`);
    }
    const manifest = parsed.data;
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    if (Buffer.byteLength(manifestText) > PLUGIN_MAX_MANIFEST_BYTES) {
      throw new PluginBuildError(`The host accepts a manifest of at most ${PLUGIN_MAX_MANIFEST_BYTES} bytes.`);
    }
    const bundleFile = join(outdir, `${manifest.id}.mjs`);
    rmSync(bundleFile, { force: true });
    renameSync(staging, bundleFile);
    const manifestFile = join(outdir, "plugin.json");
    writeFileSync(manifestFile, manifestText);
    const result: BuildPluginResult = {
      manifest,
      manifestFile,
      bundleFile,
      bundleSha256,
      manifestSha256: sha256(manifestText),
      permissionsHash: permissionsHash({ risk: manifest.risk, permissions: manifest.permissions }),
      bundleBytes: bytes.byteLength,
      warnings,
    };
    // What a marketplace index needs next to the two files.
    writeFileSync(join(outdir, "build.json"), `${JSON.stringify({
      id: manifest.id, version: manifest.version, manifest: "plugin.json", manifestSha256: result.manifestSha256,
      bundle: `${manifest.id}.mjs`, bundleSha256, permissionsHash: result.permissionsHash,
    }, null, 2)}\n`);
    return result;
  } finally {
    rmSync(staging, { force: true });
  }
}

export interface UploadOptions {
  /** Address of the Web Admin Console, such as `http://127.0.0.1:8787`. */
  url: string;
  /** The development token from Extensions → Installed → Development mode. */
  token: string;
  signal?: AbortSignal;
}

export interface UploadResult {
  ok: boolean;
  status: number;
  /** The plugin as the host reports it after the upload. */
  plugin?: { id: string; version: string | null; enabled: boolean; active: boolean; sha256: string | null; error?: string };
  error?: string;
  code?: string;
}

/** Sends a built plugin to a service in development mode (`POST /api/dev/plugins/upload`). */
export async function uploadPlugin(build: Pick<BuildPluginResult, "manifestFile" | "bundleFile">, options: UploadOptions): Promise<UploadResult> {
  const base = URL.parse(options.url);
  if (!base || (base.protocol !== "http:" && base.protocol !== "https:")) throw new PluginBuildError(`Not a console address: ${options.url}`);
  const form = new FormData();
  const manifest = readFileSync(build.manifestFile, "utf8");
  const bundle = readFileSync(build.bundleFile);
  form.set("manifest", manifest);
  form.set("bundle", new Blob([bundle], { type: "text/javascript" }), "plugin.mjs");
  const response = await fetch(new URL("/api/dev/plugins/upload", base), {
    method: "POST",
    headers: { authorization: `Bearer ${options.token}` },
    body: form,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const body: unknown = await response.json().catch(() => null);
  const status = response.status;
  if (!response.ok) {
    const failure = z.object({ error: z.string().optional(), code: z.string().optional() }).safeParse(body);
    return { ok: false, status, ...failure.data };
  }
  const receipt = z.object({
    plugin: z.object({
      id: z.string(), version: z.string().nullable(), enabled: z.boolean(), active: z.boolean(),
      sha256: z.string().nullish().default(null), error: z.string().optional(),
    }),
  }).safeParse(body);
  if (!receipt.success) return { ok: false, status, error: "Invalid upload response. Check the console URL." };
  const { plugin } = receipt.data;
  if (plugin.id !== JSON.parse(manifest).id || (plugin.sha256 !== null && plugin.sha256 !== sha256(bundle))) {
    return { ok: false, status, error: "The uploaded plugin ID or bundle SHA-256 does not match the build." };
  }
  return { ok: true, status, plugin };
}
