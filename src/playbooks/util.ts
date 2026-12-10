import { z } from "zod";
import { msg, render, type Key, type Locale, type Param } from "../i18n";
import type { ToolRunner } from "../llm/agent-loop";
import type { JsonSchemaTool } from "../llm/types";

/** Escapes untrusted text (issue titles, advisory summaries) for the Markdown renderer; newlines collapse to spaces. */
export function mdText(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const clipped = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  return clipped.replace(/[\\`*_~|[\]()<>#!]/g, (c) => `\\${c}`);
}

/**
 * A list as one text parameter that each reader's locale joins its own way.
 * `key` is a dictionary text `{a}<separator>{b}` such as `jobs.list.comma`;
 * a single item stays as it is.
 */
export function listMsg(key: Key, items: readonly Param[]): Param {
  let joined: Param | null = null;
  for (let i = items.length - 1; i >= 0; i--) joined = joined === null ? items[i]! : msg(key, { a: items[i]!, b: joined });
  return joined ?? "";
}

/** A text parameter worded for a reader in `locale`. */
export function paramText(locale: Locale, value: Param): string {
  return typeof value === "object" ? render(locale, value) : String(value);
}

/** Zod issues as one text parameter (`path: message; …`), at most `max` of them. */
export function issuesParam(issues: readonly { path: readonly PropertyKey[]; message: string }[], max: number): Param {
  return listMsg("jobs.list.issues", issues.slice(0, max).map((issue) => {
    const path = issue.path.map(String).join(".");
    return path ? `${path}: ${issue.message}` : msg("jobs.params.rootIssue", { message: issue.message });
  }));
}

/** A Markdown link when `url` is a plain http(s) URL, else just the label. */
export function mdLink(label: string, url: string | null | undefined): string {
  if (!url || !/^https?:\/\/[^\s()<>]+$/.test(url)) return label;
  return `[${label}](${url})`;
}

export interface PlaybookTool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run(args: z.output<S>): Promise<unknown>;
}

const MAX_TOOL_RESULT_CHARS = 24_000;

/**
 * A closed, read-only toolset for a playbook's analysis loop: only the tools
 * given here exist, arguments are zod-validated, and failures come back as
 * error results instead of exceptions.
 */
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous tool list
export function playbookToolRunner(tools: ReadonlyArray<PlaybookTool<any>>, onRun?: (name: string, ok: boolean) => void): ToolRunner {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const definitions: JsonSchemaTool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: z.toJSONSchema(t.schema, { target: "draft-07", io: "input", unrepresentable: "any" }) as Record<string, unknown>,
  }));
  return {
    definitions: () => definitions,
    async run(call) {
      const tool = byName.get(call.name);
      if (!tool) return { content: `The tool ${call.name} does not exist.`, isError: true };
      let raw: unknown;
      try {
        raw = call.argumentsJson.trim() ? JSON.parse(call.argumentsJson) : {};
      } catch {
        return { content: "The arguments are not valid JSON.", isError: true };
      }
      const parsed = tool.schema.safeParse(raw);
      if (!parsed.success) {
        onRun?.(call.name, false);
        return { content: `Invalid arguments: ${parsed.error.issues.map((i: z.core.$ZodIssue) => `${i.path.join(".") || "(arguments)"}: ${i.message}`).join("; ")}`, isError: true };
      }
      try {
        const result = await tool.run(parsed.data);
        const text = typeof result === "string" ? result : JSON.stringify(result);
        onRun?.(call.name, true);
        return { content: text.length > MAX_TOOL_RESULT_CHARS ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}…(truncated)` : text, isError: false };
      } catch (err) {
        onRun?.(call.name, false);
        return { content: `The tool failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    },
  };
}

/** Pulls the first JSON object out of model text (a ```json fence, or the outermost braces). */
export function extractJsonObject(text: string): unknown {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fence?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const c of candidates) {
    if (!c?.trim()) continue;
    try {
      return JSON.parse(c);
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
