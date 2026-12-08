/**
 * Task templates (§12.3.4): a registered playbook described as "what a job
 * created from it needs". One description feeds the chat tool
 * (`job_manage action=templates`) and the Web Admin creation form, and one
 * validator guards both creation paths.
 */
import { z } from "zod";
import { isSecretConsumerAllowed, templateConsumer, type SecretsVault } from "../secrets/vault";
import type { AnyPlaybookDefinition, PlaybookSecretRequirement, PlaybookSetupField } from "./types";

export const DEFAULT_TEMPLATE_CRON = "0 9 * * *";

/** Where the owner stores a credential; used in every "missing" hint. */
export const VAULT_LOCATION = "管理后台「系统 → 凭据保险箱」";

export class TemplateError extends Error {
  override name = "TemplateError";
}

export type TemplateVault = Pick<SecretsVault, "configured" | "list">;

export type TemplateFieldType = "text" | "url" | "list" | "number" | "boolean" | "secret";

export interface TemplateFieldView {
  key: string;
  label: string;
  type: TemplateFieldType;
  required: boolean;
  hint?: string;
  placeholder?: string;
  choices?: readonly string[];
  default?: unknown;
  min?: number;
  max?: number;
}

export interface TemplateSecretView extends PlaybookSecretRequirement {
  optional: boolean;
  /** Stored secrets authorized for this template, matching `kind` first. Owner-only information. */
  candidates: string[];
}

export interface TemplateView {
  id: string;
  title: string;
  description: string;
  defaultCron: string;
  fields: TemplateFieldView[];
  secrets: TemplateSecretView[];
  /** Every required credential is available: a job can be created right away. */
  ready: boolean;
  /** Human-readable prerequisites still missing, each with where to fix it. */
  missing: string[];
}

interface JsonProp {
  type?: string | string[];
  format?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  items?: JsonProp;
}

function fieldType(prop: JsonProp | undefined, secret: boolean): TemplateFieldType {
  if (secret) return "secret";
  const type = Array.isArray(prop?.type) ? prop.type[0] : prop?.type;
  if (type === "array") return "list";
  if (type === "integer" || type === "number") return "number";
  if (type === "boolean") return "boolean";
  if (prop?.format === "uri") return "url";
  return "text";
}

function allowed(def: AnyPlaybookDefinition, consumers: string[]): boolean {
  return isSecretConsumerAllowed(consumers, def.secretConsumer ?? templateConsumer(def.id));
}

function authorized(def: AnyPlaybookDefinition, vault: TemplateVault | undefined, kind: string): string[] {
  if (!vault?.configured) return [];
  return vault
    .list()
    .filter((m) => allowed(def, m.allowedPlaybooks))
    .sort((a, b) => Number(b.kind === kind) - Number(a.kind === kind) || a.name.localeCompare(b.name))
    .map((m) => m.name);
}

/** Describes a template for forms and the model; `vault` adds credential readiness. */
export function describeTemplate(def: AnyPlaybookDefinition, vault: TemplateVault | undefined): TemplateView {
  const schema = z.toJSONSchema(def.paramsSchema, { target: "draft-07", io: "input", unrepresentable: "any" }) as {
    properties?: Record<string, JsonProp>;
    required?: string[];
  };
  const props = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const secretReqs: readonly PlaybookSecretRequirement[] =
    def.setup?.secrets ?? (def.secretParams ?? []).map((param) => ({ param, kind: "token", label: "凭据", hint: "" }));
  const secretKeys = new Set(secretReqs.map((s) => s.param));

  const secrets: TemplateSecretView[] = secretReqs.map((req) => ({
    ...req,
    optional: req.optional ?? !required.has(req.param),
    candidates: authorized(def, vault, req.kind),
  }));

  const fieldMeta: Readonly<Record<string, PlaybookSetupField>> = def.setup?.fields ?? Object.fromEntries(Object.keys(props).map((k) => [k, { label: k }]));
  const fields: TemplateFieldView[] = Object.entries(fieldMeta).map(([key, meta]) => {
    const prop = props[key];
    const secret = secretKeys.has(key);
    return {
      key,
      label: meta.label,
      type: fieldType(prop, secret),
      required: required.has(key),
      ...(meta.choices ? { choices: meta.choices } : {}),
      ...(meta.hint ? { hint: meta.hint } : {}),
      ...(meta.placeholder ? { placeholder: meta.placeholder } : {}),
      ...(prop?.default !== undefined ? { default: prop.default } : {}),
      ...(prop?.minimum !== undefined ? { min: prop.minimum } : {}),
      ...(prop?.maximum !== undefined ? { max: prop.maximum } : {}),
    };
  });

  const missing: string[] = [];
  for (const s of secrets) {
    if (s.optional || s.candidates.length) continue;
    missing.push(
      vault?.configured
        ? `还没有授权给「${def.title}」的${s.label}：在${VAULT_LOCATION}添加一条凭据（类型 ${s.kind}，授权模板勾选 ${def.id}）。${s.hint}`
        : `凭据保险箱未启用：需要在 .env 设置 SECRET_ENCRYPTION_KEY 并重启，然后在${VAULT_LOCATION}保存${s.label}。`,
    );
  }

  return {
    id: def.id,
    title: def.title,
    description: def.description,
    defaultCron: def.setup?.defaultCron ?? DEFAULT_TEMPLATE_CRON,
    fields,
    secrets,
    ready: missing.length === 0,
    missing,
  };
}

/**
 * Fills a lone authorized credential into an unset required secret param, so
 * "enable the GitHub patrol" works once one matching token is stored. Only the
 * owner may bind secrets, so callers apply this for the owner only.
 */
export function autofillSecrets(view: TemplateView, raw: Record<string, unknown>): Record<string, unknown> {
  const out = { ...raw };
  for (const s of view.secrets) {
    if (out[s.param] === undefined && !s.optional && s.candidates.length === 1) out[s.param] = s.candidates[0];
  }
  return out;
}

/**
 * Validates a template's params. Binding a vault secret is owner-only, and the
 * secret must exist and be authorized for this template.
 */
export function validateTemplateParams(
  def: AnyPlaybookDefinition,
  raw: Record<string, unknown>,
  opts: { isOwner: boolean; vault: TemplateVault | undefined },
): Record<string, unknown> {
  const view = describeTemplate(def, opts.vault);
  const unboundRequired = view.secrets.filter((s) => !s.optional && raw[s.param] === undefined);
  if (unboundRequired.length) {
    if (view.missing.length) throw new TemplateError(view.missing.join("\n"));
    if (!opts.isOwner) throw new TemplateError(`「${def.title}」需要绑定凭据，只有主人可以创建这类任务。`);
    const names = unboundRequired.map((s) => `${s.param}（可选：${s.candidates.join("、")}）`).join("；");
    throw new TemplateError(`有多条可用凭据，请指定 ${names}。`);
  }

  const parsed = def.paramsSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(参数)"}: ${i.message}`).join("; ");
    throw new TemplateError(`参数无效：${issues}`);
  }
  const params = parsed.data as Record<string, unknown>;
  const bound = (def.secretParams ?? []).filter((k) => params[k] !== undefined);
  if (bound.length) {
    if (!opts.isOwner) throw new TemplateError("只有主人可以为任务绑定凭据（secretName）。");
    const vault = opts.vault;
    if (!vault?.configured) throw new TemplateError("未配置 SECRET_ENCRYPTION_KEY，无法绑定凭据。");
    const secrets = new Map(vault.list().map((m) => [m.name, m]));
    for (const key of bound) {
      const name = String(params[key]);
      const meta = secrets.get(name);
      if (!meta) throw new TemplateError(`凭据「${name}」不存在，请先在${VAULT_LOCATION}保存。`);
      if (!allowed(def, meta.allowedPlaybooks)) {
        throw new TemplateError(`凭据「${name}」没有授权给 ${def.id}：在${VAULT_LOCATION}更新它的授权模板。`);
      }
    }
  }
  return params;
}
