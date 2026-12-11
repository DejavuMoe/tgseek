/**
 * Copies a template into a new project directory and gives the plugin its own
 * id and name. A template is a complete, tested project; its `template.json`
 * names the id and display name that are replaced.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export class ScaffoldError extends Error {
  override name = "ScaffoldError";
}

/** The templates live next to `dist/` in the published package and next to `src/` in the repository. */
export const TEMPLATES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "templates");

/** Same rule as the host (`PLUGIN_ID_RE`, reserved ids aside). */
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const TEXT_FILE_RE = /\.(ts|json|md)$|^gitignore$/;

export interface TemplateInfo {
  template: string;
  /** The plugin id the template uses; replaced by the new one. */
  id: string;
  name: string;
  summary: string;
}

export function listTemplates(templatesDir = TEMPLATES_DIR): TemplateInfo[] {
  return readdirSync(templatesDir)
    .filter((entry) => existsSync(join(templatesDir, entry, "template.json")))
    .sort()
    .map((template) => ({ template, ...(JSON.parse(readFileSync(join(templatesDir, template, "template.json"), "utf8")) as Omit<TemplateInfo, "template">) }));
}

export interface ScaffoldOptions {
  /** The directory to create; must not exist or must be empty. */
  dir: string;
  template: string;
  /** Default: the directory name. */
  id?: string;
  /** Display name; default: the id in title case. */
  name?: string;
  templatesDir?: string;
}

export interface ScaffoldResult {
  dir: string;
  id: string;
  name: string;
  template: string;
  files: string[];
}

const titleCase = (id: string) => id.split("-").filter(Boolean).map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");

function walk(dir: string, prefix = ""): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    const relative = prefix ? `${prefix}/${entry}` : entry;
    return statSync(path).isDirectory() ? (entry === "node_modules" || entry === "dist" ? [] : walk(path, relative)) : [relative];
  });
}

export function scaffold(options: ScaffoldOptions): ScaffoldResult {
  const templatesDir = options.templatesDir ?? TEMPLATES_DIR;
  const info = listTemplates(templatesDir).find((entry) => entry.template === options.template);
  if (!info) throw new ScaffoldError(`Unknown template "${options.template}". Templates: ${listTemplates(templatesDir).map((entry) => entry.template).join(", ")}.`);
  const dir = resolve(options.dir);
  const id = options.id ?? basename(dir);
  if (!PLUGIN_ID_RE.test(id)) {
    throw new ScaffoldError(`"${id}" cannot be a plugin id: use 2 to 32 lower-case letters, digits and dashes, starting with a letter (pass --id to choose one).`);
  }
  const name = (options.name ?? titleCase(id)).trim();
  if (!name || name.length > 80) throw new ScaffoldError("The display name is 1 to 80 characters.");
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new ScaffoldError(`${dir} exists and is not empty.`);

  const source = join(templatesDir, info.template);
  const files: string[] = [];
  for (const file of walk(source)) {
    if (file === "template.json") continue;
    // npm leaves `.gitignore` files out of a package, so the template carries it without the dot.
    const target = join(dir, file === "gitignore" ? ".gitignore" : file);
    mkdirSync(dirname(target), { recursive: true });
    const bytes = readFileSync(join(source, file));
    if (TEXT_FILE_RE.test(basename(file))) {
      writeFileSync(target, bytes.toString("utf8").replaceAll(info.id, id).replaceAll(info.name, name));
    } else {
      writeFileSync(target, bytes);
    }
    files.push(file === "gitignore" ? ".gitignore" : file);
  }
  return { dir, id, name, template: info.template, files: files.sort() };
}
