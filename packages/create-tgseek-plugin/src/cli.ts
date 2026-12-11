#!/usr/bin/env bun
/**
 * `create-tgseek-plugin <directory> [--template <name>] [--id <id>] [--name <display name>]`
 *
 * Run as `bun create tgseek-plugin my-plugin`.
 */
import { relative } from "node:path";
import { listTemplates, scaffold, ScaffoldError } from "./scaffold";

const HELP = `create-tgseek-plugin

Usage:
  bun create tgseek-plugin <directory> [options]

Options:
  --template <name>   the template to start from (asked for when left out)
  --id <plugin id>    default: the directory name
  --name <name>       display name; default: the id in title case
  --list              list the templates
  -h, --help          show this text`;

function templateList(): string {
  const templates = listTemplates();
  const width = Math.max(...templates.map((entry) => entry.template.length));
  return templates.map((entry, i) => `  ${i + 1}. ${entry.template.padEnd(width)}  ${entry.summary}`).join("\n");
}

function main(argv: string[]): number {
  const values = new Map<string, string>();
  let dir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      console.log(HELP);
      return 0;
    }
    if (arg === "--list") {
      console.log(templateList());
      return 0;
    }
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2) as [string, string | undefined];
      if (name !== "template" && name !== "id" && name !== "name") throw new ScaffoldError(`Unknown option --${name}.`);
      const value = inline ?? argv[++i];
      if (value === undefined) throw new ScaffoldError(`--${name} needs a value.`);
      values.set(name, value);
    } else if (dir === undefined) dir = arg;
    else throw new ScaffoldError(`Unexpected argument "${arg}".`);
  }
  if (!dir) {
    console.log(HELP);
    return 1;
  }
  let template = values.get("template");
  if (!template) {
    const templates = listTemplates();
    if (process.stdin.isTTY) {
      console.log(`Templates:\n${templateList()}`);
      const answer = (prompt("Template (number or name):", "1") ?? "1").trim();
      template = templates[Number(answer) - 1]?.template ?? answer;
    } else {
      template = "tool";
    }
  }
  const result = scaffold({ dir, template, ...(values.has("id") ? { id: values.get("id")! } : {}), ...(values.has("name") ? { name: values.get("name")! } : {}) });
  const where = relative(process.cwd(), result.dir) || ".";
  console.log(`Created ${result.name} (${result.id}) from the "${result.template}" template in ${where}

Next:
  cd ${where}
  bun install
  bun test          # runs the plugin against the mock host
  bun run build     # dist/${result.id}.mjs and dist/plugin.json, ready to upload in the console`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(err instanceof ScaffoldError ? `create-tgseek-plugin: ${err.message}` : err);
    process.exit(1);
  }
}

export { main };
