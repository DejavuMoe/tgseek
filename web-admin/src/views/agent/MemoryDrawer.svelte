<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Memory, MemoryCategory } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { categoryLabel, MEMORY_CATEGORIES } from "../labels";

  import { PINNED_IN_PROMPT } from "./scopes";

  /** `scopeLabel`: the scope as the operator knows it ("Global rules" or the chat's name). */
  let { scope, scopeLabel, memory, onclose, onsaved }: {
    scope: string; scopeLabel: string; memory: Memory | null; onclose: () => void; onsaved: () => void;
  } = $props();

  const pad = (n: number) => String(n).padStart(2, "0");
  const toLocal = (ts: number) => {
    const d = new Date(ts);
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  };
  // The drawer is created for one scope and one memory, so these are read once.
  const isGlobal = scope === "global";
  const initial = {
    fact: memory?.fact ?? "",
    category: memory?.category ?? (isGlobal ? "rule" : "fact") as MemoryCategory,
    pinned: memory?.pinned ?? isGlobal,
    expires: memory?.expiresAt ? toLocal(memory.expiresAt) : "",
  };

  let fact = $state(initial.fact);
  let category = $state<MemoryCategory>(initial.category);
  let pinned = $state(initial.pinned);
  let expires = $state(initial.expires);
  let busy = $state(false);
  let error = $state("");

  const noun = $derived(isGlobal ? t("mem.noun.rule") : t("mem.noun.memory"));
  const dirty = $derived(fact !== initial.fact || category !== initial.category || pinned !== initial.pinned || expires !== initial.expires);
  const expiresAt = $derived(expires ? new Date(expires).getTime() : null);
  /** A changed expiry must lie ahead; an existing past one may stay as it is. */
  const expiresError = $derived(expires !== initial.expires && expiresAt !== null && (Number.isNaN(expiresAt) || expiresAt <= Date.now()) ? t("mem.drawer.expiresPast") : "");

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !fact.trim() || expiresError) return;
    busy = true;
    error = "";
    try {
      if (memory) await api("memories/" + memory.id + "?scope=" + enc(scope), "PATCH", { fact: fact.trim(), category, pinned, expiresAt });
      else await api("memories?scope=" + enc(scope), "POST", { scopeKey: scope, fact: fact.trim(), category, pinned, expiresAt });
      toast(memory ? t("mem.drawer.saved") : t("mem.drawer.added", { noun }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t(memory ? "mem.drawer.edit" : "mem.drawer.add", { noun })} subtitle={t("mem.drawer.sub", { name: scopeLabel })} {dirty} {busy} {onclose}>
  <form id="memory-form" class="form" onsubmit={save}>
    <Field label={t("mem.drawer.content")}>
      <!-- svelte-ignore a11y_autofocus -->
      <textarea class="textarea" rows="6" bind:value={fact} maxlength="16000" required readonly={busy} autofocus></textarea>
    </Field>
    <div class="form-grid">
      <Field label={t("mem.category")}>
        <Select label={t("mem.category")} bind:value={category} disabled={busy} options={MEMORY_CATEGORIES.map((value) => ({ value, label: categoryLabel(value) }))} />
      </Field>
      <Field label={t("mem.drawer.expires")} optional group hint={t("mem.drawer.expiresHint")} error={expiresError}>
        <div class="row">
          <input class="input tnum grow" type="datetime-local" bind:value={expires} min={toLocal(Date.now())} readonly={busy} aria-label={t("mem.drawer.expires")} aria-invalid={expiresError ? "true" : undefined} />
          {#if expires}<button class="btn ghost sm" type="button" disabled={busy} onclick={() => (expires = "")}>{t("mem.drawer.noExpiry")}</button>{/if}
        </div>
      </Field>
    </div>
    <Checkbox bind:checked={pinned} disabled={busy} label={t("mem.drawer.pinned")}
      description={isGlobal ? t("mem.drawer.pinnedHintGlobal", { max: PINNED_IN_PROMPT.global }) : t("mem.drawer.pinnedHint", { max: PINNED_IN_PROMPT.chat })} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="memory-form" disabled={busy || !fact.trim() || !!expiresError || (memory !== null && !dirty)}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
