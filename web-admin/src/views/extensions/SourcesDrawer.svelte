<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { MarketplaceSource } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let { sources: initial, onclose, onchange }: {
    sources: MarketplaceSource[]; onclose: () => void; onchange: (sources: MarketplaceSource[]) => void;
  } = $props();

  let sources = $state<MarketplaceSource[]>(initial);
  let name = $state("");
  let url = $state("");
  let busy = $state<Record<string, boolean>>({});
  let adding = $state(false);
  let error = $state("");

  function apply(next: MarketplaceSource[]) {
    sources = next;
    onchange(next);
  }

  function validUrl(value: string): boolean {
    try { return new URL(value).protocol === "https:"; } catch { return false; }
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    const cleanName = name.trim();
    const cleanUrl = url.trim();
    if (!cleanName) { error = t("src.needName"); return; }
    if (!validUrl(cleanUrl)) { error = t("src.needUrl"); return; }
    adding = true;
    try {
      apply((await api<{ sources: MarketplaceSource[] }>("marketplace/sources", "POST", { name: cleanName, url: cleanUrl })).sources);
      name = ""; url = "";
      toast(t("src.added", { name: cleanName }));
    } catch (err) {
      error = errorText(err);
    } finally {
      adding = false;
    }
  }

  async function toggle(source: MarketplaceSource, enabled: boolean) {
    busy[source.id] = true;
    try {
      apply((await api<{ sources: MarketplaceSource[] }>("marketplace/sources/" + enc(source.id), "PATCH", { enabled })).sources);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy[source.id] = false;
    }
  }

  async function remove(source: MarketplaceSource) {
    if (!(await confirmAction({ title: t("src.removeTitle", { name: source.name }), body: t("src.removeBody"), confirmLabel: t("common.delete"), danger: true }))) return;
    busy[source.id] = true;
    try {
      apply((await api<{ sources: MarketplaceSource[] }>("marketplace/sources/" + enc(source.id), "DELETE")).sources);
      toast(t("src.removed", { name: source.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy[source.id] = false;
    }
  }
</script>

<Drawer title={t("src.title")} subtitle={t("src.sub")} {onclose}>
  <div class="form">
    <div class="picker">
      {#each sources as source (source.id)}
        <div class="picker-item source-item">
          <span class="grow stack">
            <span class="row wrap">
              <strong>{source.name}</strong>
              {#if source.builtin}<Badge tone="accent">{t("src.official")}</Badge>{:else}<Badge outline>{t("src.custom")}</Badge>{/if}
              {#if source.error}<Badge tone="danger" dot>{t("src.failed")}</Badge>{:else if source.fetchedAt}<Badge tone="ok" dot>{t("src.updated", { when: relative(source.fetchedAt) })}</Badge>{/if}
            </span>
            <span class="mono fg-3 truncate" title={source.url}>{source.url}</span>
            {#if source.error}<span class="field-hint danger-fg">{source.error}</span>{/if}
          </span>
          {#if !source.builtin}
            <button class="btn ghost danger-fg icon sm" type="button" disabled={busy[source.id]} onclick={() => remove(source)} title={t("src.removeTip")} aria-label={t("src.removeLabel", { name: source.name })}><Icon name="trash" size={14} /></button>
          {/if}
          <Switch checked={source.enabled} disabled={busy[source.id]} label={t(source.enabled ? "src.disableLabel" : "src.enableLabel", { name: source.name })} onchange={(v) => toggle(source, v)} />
        </div>
      {:else}
        <div class="picker-item fg-3">{t("src.none")}</div>
      {/each}
    </div>

    <form id="source-form" class="form-section" onsubmit={add}>
      <span class="form-section-title">{t("src.addTitle")}</span>
      <span class="field-hint">{t("src.addNote")}</span>
      <div class="form-grid">
        <Field label={t("src.name")}><input class="input" bind:value={name} maxlength="64" placeholder={t("src.namePh")} autocomplete="off" /></Field>
        <Field label={t("src.url")}><input class="input mono" type="url" bind:value={url} placeholder={t("src.urlPh")} autocomplete="off" spellcheck="false" /></Field>
      </div>
      {#if error}<p class="form-error" role="alert">{error}</p>{/if}
      <div class="row"><button class="btn" type="submit" disabled={adding || !name.trim() || !url.trim()}><Icon name="plus" size={14} />{adding ? t("src.adding") : t("src.add")}</button></div>
    </form>
  </div>
  {#snippet footer()}<button class="btn primary" type="button" onclick={onclose}>{t("common.done")}</button>{/snippet}
</Drawer>
