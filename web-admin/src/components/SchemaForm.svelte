<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { fieldsOf, type FieldSpec } from "../lib/schema";
  import type { JsonSchema } from "../lib/types";
  import Checkbox from "./Checkbox.svelte";
  import Field from "./Field.svelte";
  import Select from "./Select.svelte";

  /**
   * Renders the fields of a JSON Schema (Zod `toJSONSchema` output) as a form bound to `value`.
   * Unset fields are left out of `value` so the plugin's or driver's defaults apply.
   */
  let { schema, value = $bindable({}), valid = $bindable(true), exclude = [], labelFor }: {
    schema: JsonSchema | null; value?: Record<string, unknown>; valid?: boolean; exclude?: string[];
    /** A name for a field in the console's language; null keeps the schema's title, else the key. */
    labelFor?: (key: string) => string | null;
  } = $props();

  const fields = $derived(fieldsOf(schema).filter((field) => !exclude.includes(field.key))
    .map((field) => ({ ...field, label: labelFor?.(field.key) ?? field.label })));
  /** Text of list and JSON fields while they are being typed. */
  let drafts = $state<Record<string, string>>({});
  /** Fields whose text does not parse; `value` keeps their last good value meanwhile. */
  let problems = $state<Record<string, string>>({});
  $effect(() => { valid = !fields.some((field) => problems[field.key]); });

  function set(key: string, next: unknown): void {
    const copy = { ...value };
    if (next === undefined || next === "") delete copy[key];
    else copy[key] = next;
    value = copy;
  }

  /** What a field is for, then its default in brackets. */
  const hint = (field: FieldSpec) => {
    const fallback = field.default !== undefined ? t("schema.default", { value: JSON.stringify(field.default) }) : "";
    return field.description && fallback ? t("common.paren", { a: field.description, b: fallback }) : field.description || fallback;
  };

  function listText(field: FieldSpec): string {
    return drafts[field.key] ?? (Array.isArray(value[field.key]) ? (value[field.key] as string[]).join("\n") : "");
  }
  function jsonText(field: FieldSpec): string {
    return drafts[field.key] ?? (value[field.key] === undefined ? "" : JSON.stringify(value[field.key], null, 2));
  }

  function onList(field: FieldSpec, text: string) {
    drafts[field.key] = text;
    const items = text.split("\n").map((line) => line.trim()).filter(Boolean);
    set(field.key, items.length ? items : undefined);
  }

  function onJson(field: FieldSpec, text: string) {
    drafts[field.key] = text;
    if (!text.trim()) { problems[field.key] = ""; set(field.key, undefined); return; }
    try {
      set(field.key, JSON.parse(text));
      problems[field.key] = "";
    } catch {
      problems[field.key] = t("common.invalidJson");
    }
  }

  function onNumber(field: FieldSpec, text: string) {
    if (text.trim() === "") { problems[field.key] = ""; return set(field.key, undefined); }
    const n = Number(text);
    if (!Number.isFinite(n) || (field.kind === "integer" && !Number.isInteger(n))) {
      problems[field.key] = t(field.kind === "integer" ? "schema.integerNeeded" : "schema.numberNeeded");
      return;
    }
    if ((field.min !== undefined && n < field.min) || (field.max !== undefined && n > field.max)) {
      problems[field.key] = t("schema.outOfRange", { min: field.min ?? "−∞", max: field.max ?? "∞" });
      return;
    }
    problems[field.key] = "";
    set(field.key, n);
  }
</script>

{#if fields.length === 0}
  <p class="fg-2">{t("schema.noFields")}</p>
{:else}
  <div class="form">
    {#each fields as field (field.key)}
      {#if field.kind === "boolean"}
        <Checkbox checked={typeof value[field.key] === "boolean" ? (value[field.key] as boolean) : field.default === true}
          onchange={(next) => set(field.key, next)} label={field.label} description={hint(field)} />
      {:else}
        <Field label={field.label} hint={hint(field)} error={problems[field.key] ?? ""} optional={!field.required} group={field.kind === "enum"}>
          {#if field.kind === "enum"}
            <Select options={(field.options ?? []).map((option) => ({ value: option, label: option }))}
              value={typeof value[field.key] === "string" ? (value[field.key] as string) : (typeof field.default === "string" ? field.default : undefined)}
              onchange={(next) => set(field.key, next)} label={field.label} />
          {:else if field.kind === "number" || field.kind === "integer"}
            <input class="input" type="number" min={field.min} max={field.max} step={field.kind === "integer" ? 1 : "any"}
              placeholder={field.default === undefined ? "" : String(field.default)}
              value={typeof value[field.key] === "number" ? String(value[field.key]) : ""} oninput={(event) => onNumber(field, event.currentTarget.value)} />
          {:else if field.kind === "stringList"}
            <textarea class="textarea mono" rows="3" spellcheck="false" placeholder={t("schema.listHint")} value={listText(field)}
              oninput={(event) => onList(field, event.currentTarget.value)}></textarea>
          {:else if field.kind === "json"}
            <textarea class="textarea mono" rows="4" spellcheck="false" placeholder={t("schema.jsonHint")} value={jsonText(field)}
              oninput={(event) => onJson(field, event.currentTarget.value)}></textarea>
          {:else}
            <input class="input" type="text" autocomplete="off" spellcheck="false" placeholder={typeof field.default === "string" ? field.default : ""}
              value={typeof value[field.key] === "string" ? (value[field.key] as string) : ""} oninput={(event) => set(field.key, event.currentTarget.value)} />
          {/if}
        </Field>
      {/if}
    {/each}
  </div>
{/if}
