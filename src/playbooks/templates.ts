/**
 * Task templates (§12.3.4): a registered playbook described as "what a job
 * created from it needs". One description feeds the chat tool
 * (`job_manage action=templates`) and the Web Admin creation form, and one
 * validator guards both creation paths.
 */
import { z } from "zod";
import { defaultLocale, LocalizedError, msg, render, type Key, type Locale, type Msg, type Param } from "../i18n";
import { isSecretConsumerAllowed, templateConsumer, type SecretsVault } from "../secrets/vault";
import type { AnyPlaybookDefinition, PlaybookSecretRequirement, PlaybookSetupField } from "./types";
import { issuesParam, listMsg } from "./util";

export const DEFAULT_TEMPLATE_CRON = "0 9 * * *";

/** Dictionary key of where the owner stores a credential; used in every "missing" hint. */
export const VAULT_LOCATION: Key = "jobs.template.vaultLocation";

/** A template that cannot be used as asked; worded for whoever reads it (tool result, console). */
export class TemplateError extends LocalizedError {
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
    .filter((m) => allowed(def, m.allowedConsumers))
    .sort((a, b) => Number(b.kind === kind) - Number(a.kind === kind) || a.name.localeCompare(b.name))
    .map((m) => m.name);
}

/** What is still missing before a job can be created from the template, each worded for any reader. */
function missingFor(def: AnyPlaybookDefinition, secrets: readonly TemplateSecretView[], vault: TemplateVault | undefined): Msg[] {
  const where = msg(VAULT_LOCATION);
  return secrets
    .filter((s) => !s.optional && !s.candidates.length)
    .map((s) => {
      // A template that declares no credential metadata gets the generic label, worded per reader.
      const label: Param = def.setup?.secrets ? s.label : msg("jobs.template.secretLabel");
      if (!vault?.configured) return msg("jobs.template.vaultUnavailable", { vault: where, label });
      const params = { title: def.title, label, vault: where, kind: s.kind, id: def.id };
      return s.hint ? msg("jobs.template.missingSecretHint", { ...params, hint: s.hint }) : msg("jobs.template.missingSecret", params);
    });
}

/**
 * Describes a template for forms and the model; `vault` adds credential
 * readiness. `locale` words the default credential label and what is missing:
 * the console passes the operator's, a tool result `"en"`.
 */
export function describeTemplate(def: AnyPlaybookDefinition, vault: TemplateVault | undefined, locale: Locale = defaultLocale()): TemplateView {
  const schema = z.toJSONSchema(def.paramsSchema, { target: "draft-07", io: "input", unrepresentable: "any" }) as {
    properties?: Record<string, JsonProp>;
    required?: string[];
  };
  const props = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const secretReqs: readonly PlaybookSecretRequirement[] =
    def.setup?.secrets ?? (def.secretParams ?? []).map((param) => ({ param, kind: "token", label: render(locale, msg("jobs.template.secretLabel")), hint: "" }));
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

  const missing = missingFor(def, secrets, vault).map((m) => render(locale, m));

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

function stripUnknownRawParams(schema: z.ZodType, raw: Record<string, unknown>): Record<string, unknown> {
  let inner: unknown = schema;
  while (inner instanceof z.ZodPipe) inner = inner.def.in;
  if (!(inner instanceof z.ZodObject) || inner.def.catchall) return { ...raw };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(inner.shape)) {
    if (Object.hasOwn(raw, key)) {
      Object.defineProperty(out, key, { value: raw[key], enumerable: true, writable: true, configurable: true });
    }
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
    const missing = missingFor(def, view.secrets, opts.vault);
    if (missing.length) {
      const joined = listMsg("jobs.list.lines", missing);
      throw new TemplateError(typeof joined === "object" ? joined : String(joined));
    }
    if (!opts.isOwner) throw new TemplateError(msg("jobs.template.ownerOnly", { title: def.title }));
    const names = unboundRequired.map((s) => msg("jobs.template.secretChoice", { param: s.param, choices: listMsg("jobs.list.comma", s.candidates) }));
    throw new TemplateError(msg("jobs.template.pickSecret", { names: listMsg("jobs.list.semicolon", names) }));
  }

  const parsed = def.paramsSchema.safeParse(raw);
  if (!parsed.success) throw new TemplateError(msg("jobs.template.invalidParams", { issues: issuesParam(parsed.error.issues, 5) }));
  const params = parsed.data as Record<string, unknown>;
  const bound = (def.secretParams ?? []).filter((k) => params[k] !== undefined);
  if (bound.length) {
    if (!opts.isOwner) throw new TemplateError(msg("jobs.template.ownerOnlyBind"));
    const vault = opts.vault;
    if (!vault?.configured) throw new TemplateError(msg("jobs.template.vaultMissing"));
    const secrets = new Map(vault.list().map((m) => [m.name, m]));
    for (const key of bound) {
      const name = String(params[key]);
      const meta = secrets.get(name);
      if (!meta) throw new TemplateError(msg("jobs.template.secretNotFound", { name, vault: msg(VAULT_LOCATION) }));
      if (!allowed(def, meta.allowedConsumers)) {
        throw new TemplateError(msg("jobs.template.secretNotAllowed", { name, id: def.id, vault: msg(VAULT_LOCATION) }));
      }
    }
  }
  // The runner parses the stored input on every run, including defaults and transforms.
  return stripUnknownRawParams(def.paramsSchema, raw);
}
