<script lang="ts">
  import { untrack } from "svelte";
  import { t } from "../lib/i18n.svelte";
  import { fieldsOf } from "../lib/schema";
  import type { JsonSchema } from "../lib/types";
  import Field from "./Field.svelte";
  import SchemaForm from "./SchemaForm.svelte";
  import Segmented from "./Segmented.svelte";

  /**
   * A settings editor: a generated form when the schema has fields, always a raw JSON view.
   * `valid` is false while the text or a form field does not parse: `value` then still holds the last
   * good settings, so the caller must not save.
   */
  let { schema, value = $bindable({}), valid = $bindable(true), exclude = [], label, labelFor }: {
    schema: JsonSchema | null; value?: Record<string, unknown>; valid?: boolean; exclude?: string[]; label: string;
    /** A name for a form field in the console's language (see `SchemaForm`). */
    labelFor?: (key: string) => string | null;
  } = $props();

  const formable = $derived(fieldsOf(schema).length > 0);
  let mode = $state<"form" | "json">(untrack(() => fieldsOf(schema).length > 0) ? "form" : "json");
  let text = $state(JSON.stringify(value, null, 2));
  let error = $state("");
  let formValid = $state(true);
  // A schema that arrives later still gets its form.
  let chosen = false;
  $effect(() => { if (formable && !chosen) mode = "form"; });
  $effect(() => { valid = mode === "json" || !formable ? !error : formValid; });

  function show(next: "form" | "json") {
    chosen = true;
    if (next === "form" && error) return; // fix the JSON first: the form would show the last good settings
    if (next === "json") {
      text = JSON.stringify(value, null, 2);
      error = "";
    }
    mode = next;
  }

  function onInput(next: string) {
    text = next;
    try {
      const parsed: unknown = JSON.parse(next.trim() || "{}");
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        value = parsed as Record<string, unknown>;
        error = "";
      } else {
        error = t("common.jsonObjectNeeded");
      }
    } catch {
      error = t("common.invalidJson");
    }
  }
</script>

<div class="form">
  {#if formable}
    <Segmented label={label} value={mode} onchange={show} options={[{ value: "form", label: t("schema.modeForm") }, { value: "json", label: "JSON" }]} />
  {/if}
  {#if mode === "form" && formable}
    <SchemaForm {schema} bind:value bind:valid={formValid} {exclude} {labelFor} />
  {:else}
    <Field label="JSON" hint={t("schema.jsonObjectHint")} {error}>
      <textarea class="textarea mono" rows="10" spellcheck="false" value={text} aria-label={label} aria-invalid={error ? "true" : undefined}
        oninput={(event) => onInput(event.currentTarget.value)}></textarea>
    </Field>
  {/if}
</div>
