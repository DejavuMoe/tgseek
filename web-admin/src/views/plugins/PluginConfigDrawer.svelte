<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import type { PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { plugin, onclose, onsaved }: {
    plugin: PluginView; onclose: () => void; onsaved: (next: PluginView) => void;
  } = $props();

  // Snapshot at open time: the drawer edits this copy, the list keeps the live state.
  const wasEnabled = plugin.enabled;
  let text = $state(JSON.stringify(plugin.config ?? {}, null, 2));
  let busy = $state(false);
  let error = $state("");

  function parse(): Record<string, unknown> | null {
    try {
      const value: unknown = JSON.parse(text.trim() || "{}");
      if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
      error = "配置需要是一个 JSON 对象，例如 {\"maxNotes\": 50}。";
    } catch {
      error = "不是有效的 JSON，请检查引号、逗号和括号。";
    }
    return null;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    const config = parse();
    if (!config) return;
    busy = true;
    try {
      const next = (await api<{ plugin: PluginView }>("plugins/" + enc(plugin.id) + "/config", "PUT", { config })).plugin;
      toast(wasEnabled ? "已保存，" + plugin.name + " 已用新配置热重载" : "已保存 " + plugin.name + " 的配置，插件保持停用");
      onsaved(next);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={"配置 " + plugin.name} subtitle={wasEnabled ? "保存后插件会用新配置热重载，无需重启服务" : "插件已停用：可以先改好配置，保存不会启用它"} {onclose}>
  <form id="plugin-config-form" class="form" onsubmit={save}>
    {#if !wasEnabled}
      <Notice>配置会被保存，插件保持停用。之后打开开关时，插件会直接用这份配置启动。</Notice>
    {/if}
    <Field label="配置" hint="JSON 格式。没写的项使用插件的默认值。不要在这里放 Token，请存进凭据保险箱并授权给这个插件。">
      <textarea class="textarea mono" rows="12" bind:value={text} spellcheck="false" aria-label={"配置 " + plugin.name}></textarea>
    </Field>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="plugin-config-form" disabled={busy}>{busy ? "保存中…" : wasEnabled ? "保存并热重载" : "仅保存配置"}</button>
  {/snippet}
</Drawer>
