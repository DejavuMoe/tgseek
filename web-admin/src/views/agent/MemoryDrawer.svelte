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

  let { scope, memory, onclose, onsaved }: { scope: string; memory: Memory | null; onclose: () => void; onsaved: () => void } = $props();

  const pad = (n: number) => String(n).padStart(2, "0");
  const toLocal = (ts: number) => {
    const d = new Date(ts);
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  };
  const noun = scope === "global" ? t("mem.noun.rule") : t("mem.noun.memory");

  let fact = $state(memory?.fact ?? "");
  let category = $state<MemoryCategory>(memory?.category ?? (scope === "global" ? "rule" : "fact"));
  let pinned = $state(memory?.pinned ?? scope === "global");
  let expires = $state(memory?.expiresAt ? toLocal(memory.expiresAt) : "");
  let busy = $state(false);
  let error = $state("");

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = "";
    const expiresAt = expires ? new Date(expires).getTime() : null;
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

<Drawer title={t(memory ? "mem.drawer.edit" : "mem.drawer.add", { noun })} subtitle={t("mem.drawer.sub", { scope })} {onclose}>
  <form id="memory-form" class="form" onsubmit={save}>
    <Field label={t("mem.drawer.content")}><textarea class="textarea" rows="6" bind:value={fact} maxlength="16000" required></textarea></Field>
    <div class="form-grid">
      <Field label={t("mem.category")}>
        <Select label={t("mem.category")} bind:value={category} options={MEMORY_CATEGORIES.map((value) => ({ value, label: categoryLabel(value) }))} />
      </Field>
      <Field label={t("mem.drawer.expires")} optional hint={t("mem.drawer.expiresHint")}><input class="input tnum" type="datetime-local" bind:value={expires} /></Field>
    </div>
    <Checkbox bind:checked={pinned} label={t("mem.drawer.pinned")} description={t("mem.drawer.pinnedHint")} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="memory-form" disabled={busy || !fact.trim()}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
