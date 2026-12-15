/** Reads the JSON Schema of a plugin or channel driver (as emitted by Zod) into a flat list of form fields. */
import type { JsonSchema } from "./types";

export type FieldKind = "string" | "number" | "integer" | "boolean" | "enum" | "stringList" | "json";

export interface FieldSpec {
  key: string;
  /** What the field is called on the form: the schema's `title`, else the key. */
  label: string;
  kind: FieldKind;
  description: string;
  required: boolean;
  default?: unknown;
  options?: string[];
  min?: number;
  max?: number;
  /** A string field naming a vault secret (`tokenSecret`, `apiKeySecret`…). */
  secret: boolean;
  /** The vault secret kind named in the description, e.g. `(kind telegram_bot_token)`. */
  secretKind?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Drops `null` variants of a nullable/optional union; returns the single remaining branch, or the schema itself. */
function unwrap(schema: Record<string, unknown>): Record<string, unknown> {
  const variants = (schema.anyOf ?? schema.oneOf) as unknown;
  if (!Array.isArray(variants)) return schema;
  const rest = variants.filter((item) => isRecord(item) && item.type !== "null");
  return rest.length === 1 && isRecord(rest[0]) ? { ...schema, ...rest[0] } : schema;
}

export function fieldsOf(schema: JsonSchema | null | undefined): FieldSpec[] {
  if (!schema || !isRecord(schema.properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  return Object.entries(schema.properties).flatMap(([key, raw]) => {
    if (!isRecord(raw)) return [];
    const node = unwrap(raw);
    const title = typeof node.title === "string" && node.title.trim() ? node.title.trim() : "";
    const description = typeof node.description === "string" ? node.description : "";
    let kind: FieldKind = "json";
    let options: string[] | undefined;
    if (Array.isArray(node.enum) && node.enum.every((item) => typeof item === "string")) {
      kind = "enum";
      options = node.enum as string[];
    } else if (node.type === "string") kind = "string";
    else if (node.type === "integer") kind = "integer";
    else if (node.type === "number") kind = "number";
    else if (node.type === "boolean") kind = "boolean";
    else if (node.type === "array" && isRecord(node.items) && node.items.type === "string") kind = "stringList";
    const secret = kind === "string" && /secret$/i.test(key);
    return [{
      key, label: title || key, kind, description, required: required.has(key), default: node.default, options,
      min: typeof node.minimum === "number" ? node.minimum : undefined,
      max: typeof node.maximum === "number" ? node.maximum : undefined,
      secret,
      secretKind: secret ? /\(kind\s+([a-z0-9_.-]+)\)/i.exec(description)?.[1] : undefined,
    }];
  });
}
