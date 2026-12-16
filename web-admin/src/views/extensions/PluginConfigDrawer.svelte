<script lang="ts">
  import ConfigEditor from "../../components/ConfigEditor.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { pluginName } from "../labels";

  let { plugin, onclose, onsaved }: { plugin: PluginView; onclose: () => void; onsaved: (next: PluginView) => void } = $props();

  // Snapshot at open time: the drawer edits this copy, the list keeps the live state.
  const wasEnabled = plugin.enabled;
  let config = $state<Record<string, unknown>>({ ...(plugin.config ?? {}) });
  const initial = JSON.stringify(plugin.config ?? {});
  // False while the JSON text or a form field does not parse: `config` then still holds the last good settings.
  let valid = $state(true);
  let busy = $state(false);
  let error = $state("");
  const dirty = $derived(!valid || JSON.stringify(config) !== initial);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!valid) return;
    error = "";
    busy = true;
    try {
      const next = (await api<{ plugin: PluginView }>("plugins/" + enc(plugin.id) + "/config", "PUT", { config })).plugin;
      toast(t(wasEnabled ? "pcfg.savedOn" : "pcfg.savedOff", { name: pluginName(plugin) }));
      onsaved(next);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("pcfg.title", { name: pluginName(plugin) })} subtitle={wasEnabled ? t("pcfg.subOn") : t("pcfg.subOff")} wide {dirty} {busy} {onclose}>
  <form id="plugin-config-form" class="form" onsubmit={save}>
    {#if !wasEnabled}<Notice>{t("pcfg.noteOff")}</Notice>{/if}
    <ConfigEditor schema={plugin.configSchema ?? null} bind:value={config} bind:valid label={t("pcfg.label", { name: pluginName(plugin) })} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="plugin-config-form" disabled={busy || !valid} title={valid ? undefined : t("pcfg.invalid")}>{busy ? t("common.saving") : wasEnabled ? t("pcfg.saveReload") : t("pcfg.saveOnly")}</button>
  {/snippet}
</Drawer>
