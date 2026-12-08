<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime, relative } from "../../lib/format";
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
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    const cleanName = name.trim();
    const cleanUrl = url.trim();
    if (!cleanName) { error = "请填写市场源名称。"; return; }
    if (!validUrl(cleanUrl)) { error = "请填写以 https 开头的市场索引 JSON 直链。"; return; }
    adding = true;
    try {
      apply((await api<{ sources: MarketplaceSource[] }>("marketplace/sources", "POST", { name: cleanName, url: cleanUrl })).sources);
      name = "";
      url = "";
      toast("已添加市场源 " + cleanName);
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
    const ok = await confirmAction({
      title: "删除市场源 " + source.name + "？",
      body: "只会从列表里移除这个源，已经安装的插件和模板不受影响。",
      confirmLabel: "删除", danger: true,
    });
    if (!ok) return;
    busy[source.id] = true;
    try {
      apply((await api<{ sources: MarketplaceSource[] }>("marketplace/sources/" + enc(source.id), "DELETE")).sources);
      toast("已删除市场源 " + source.name);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy[source.id] = false;
    }
  }
</script>

<Drawer title="管理市场源" subtitle="市场源是一个列出插件和模板的 JSON 索引。官方源默认启用，也可以添加自己的源。" {onclose}>
  <div class="form">
    <div class="picker">
      {#each sources as source (source.id)}
        <div class="picker-item source-item">
          <span class="grow stack">
            <span class="row wrap">
              <strong>{source.name}</strong>
              {#if source.builtin}<Badge tone="accent">官方</Badge>{:else}<Badge outline>自定义</Badge>{/if}
              {#if source.error}<Badge tone="danger" dot>获取失败</Badge>{:else if source.fetchedAt}<Badge tone="ok" dot title={datetime(source.fetchedAt)}>{relative(source.fetchedAt)}更新</Badge>{/if}
            </span>
            <span class="mono fg-3 truncate" title={source.url}>{source.url}</span>
            {#if source.error}<span class="field-hint danger-fg">{source.error}</span>{/if}
          </span>
          {#if !source.builtin}
            <button class="btn ghost danger icon sm" type="button" disabled={busy[source.id]} onclick={() => remove(source)} title="删除这个市场源" aria-label={"删除 " + source.name}><Icon name="trash" size={14} /></button>
          {/if}
          <Switch checked={source.enabled} disabled={busy[source.id]} label={(source.enabled ? "停用 " : "启用 ") + source.name} onchange={(v) => toggle(source, v)} />
        </div>
      {:else}
        <div class="picker-item fg-3">还没有任何市场源。</div>
      {/each}
    </div>

    <form id="source-form" class="form-section" onsubmit={add}>
      <span class="form-section-title">添加自定义市场源</span>
      <span class="field-hint">服务端会以只读方式拉取索引，遵守 WEB_PROXY 与 SSRF 防护。只添加你信任的来源。</span>
      <div class="form-grid">
        <Field label="名称">
          <input class="input" bind:value={name} maxlength="64" placeholder="例如：团队内部插件" autocomplete="off" />
        </Field>
        <Field label="索引直链">
          <input class="input mono" type="url" bind:value={url} placeholder="以 https 开头的 index.json" autocomplete="off" spellcheck="false" />
        </Field>
      </div>
      {#if error}<p class="form-error" role="alert">{error}</p>{/if}
      <div class="row">
        <button class="btn" type="submit" disabled={adding || !name.trim() || !url.trim()}><Icon name="plus" size={14} />{adding ? "添加中…" : "添加市场源"}</button>
      </div>
    </form>
  </div>
  {#snippet footer()}
    <button class="btn primary" type="button" onclick={onclose}>完成</button>
  {/snippet}
</Drawer>
