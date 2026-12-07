import { z } from "zod";
import type { ToolRunner } from "../llm/agent-loop";
import type { JsonSchemaTool } from "../llm/types";

/** Escapes untrusted text (issue titles, advisory summaries) for the Markdown renderer; newlines collapse to spaces. */
export function mdText(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const clipped = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  return clipped.replace(/[\\`*_~|[\]()<>#!]/g, (c) => `\\${c}`);
}

/** A Markdown link when `url` is a plain http(s) URL, else just the label. */
export function mdLink(label: string, url: string | null | undefined): string {
  if (!url || !/^https?:\/\/[^\s()<>]+$/.test(url)) return label;
  return `[${label}](${url})`;
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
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
      if (!tool) return { content: `工具 ${call.name} 不存在。`, isError: true };
      let raw: unknown;
      try {
        raw = call.argumentsJson.trim() ? JSON.parse(call.argumentsJson) : {};
      } catch {
        return { content: "参数不是合法的 JSON。", isError: true };
      }
      const parsed = tool.schema.safeParse(raw);
      if (!parsed.success) {
        onRun?.(call.name, false);
        return { content: `参数校验失败：${parsed.error.issues.map((i: z.core.$ZodIssue) => `${i.path.join(".") || "(参数)"}: ${i.message}`).join("; ")}`, isError: true };
      }
      try {
        const result = await tool.run(parsed.data);
        const text = typeof result === "string" ? result : JSON.stringify(result);
        onRun?.(call.name, true);
        return { content: text.length > MAX_TOOL_RESULT_CHARS ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}…(已截断)` : text, isError: false };
      } catch (err) {
        onRun?.(call.name, false);
        return { content: `执行失败：${err instanceof Error ? err.message : String(err)}`, isError: true };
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
