<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { fieldsOf } from "../lib/schema";
  import type { JsonSchema } from "../lib/types";
  import Field from "./Field.svelte";
  import SchemaForm from "./SchemaForm.svelte";
  import Segmented from "./Segmented.svelte";

  /** A settings editor: a generated form when the schema has fields, always a raw JSON view. */
  let { schema, value = $bindable({}), exclude = [], label }: {
    schema: JsonSchema | null; value?: Record<string, unknown>; exclude?: string[]; label: string;
  } = $props();

  const formable = $derived(fieldsOf(schema).length > 0);
  let mode = $state<"form" | "json">(fieldsOf(schema).length > 0 ? "form" : "json");
  let text = $state(JSON.stringify(value, null, 2));
  let error = $state("");

  function show(next: "form" | "json") {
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
    <SchemaForm {schema} bind:value {exclude} />
  {:else}
    <Field label="JSON" hint={error || t("schema.jsonObjectHint")}>
      <textarea class="textarea mono" rows="10" spellcheck="false" value={text} aria-label={label} oninput={(event) => onInput(event.currentTarget.value)}></textarea>
    </Field>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  {/if}
</div>
