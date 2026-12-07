<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import { api, errorText } from "../../lib/api";
  import { PROTOCOL_OPTIONS } from "../../lib/format";
  import type { Preset, Protocol, Provider } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { provider, presets, onclose, onsaved }: {
    provider: Provider | null; presets: Preset[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = provider !== null;
  let preset = $state(editing ? "" : (presets[0]?.id ?? ""));
  let id = $state(provider?.id ?? presets[0]?.id ?? "");
  let protocol = $state<Protocol>(provider?.protocol ?? presets[0]?.protocol ?? "openai");
  let baseUrl = $state(provider?.baseUrl ?? presets[0]?.baseUrl ?? "");
  let apiKey = $state("");
  let headers = $state("");
  let enabled = $state(provider?.enabled ?? true);
  let busy = $state(false);
  let error = $state("");

  const presetInfo = $derived(presets.find((p) => p.id === preset));

  function applyPreset(value: string) {
    preset = value;
    const p = presets.find((item) => item.id === value);
    if (!p) return;
    id = p.id;
    protocol = p.protocol;
    baseUrl = p.baseUrl;
  }

  function parseHeaders(): Record<string, string> | undefined | null {
    const lines = headers.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return undefined;
    const out: Record<string, string> = {};
    for (const line of lines) {
      const index = line.indexOf(":");
      if (index <= 0) return null;
      out[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
    return out;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const extraHeaders = parseHeaders();
    if (extraHeaders === null) { error = "附加请求头格式应为每行一个 Name: value。"; return; }
    if (!editing && !apiKey.trim() && presetInfo?.requiresApiKey !== false) { error = "新增供应商时需要填写 API 密钥。"; return; }
    busy = true;
    error = "";
    try {
      await api("providers", "POST", {
        id: id.trim(), protocol, baseUrl: baseUrl.trim(), enabled,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : !editing ? { apiKey: "none" } : {}),
        ...(extraHeaders ? { extraHeaders } : {}),
      });
      toast((editing ? "已更新 " : "已添加 ") + id.trim());
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? "编辑供应商 " + provider?.id : "添加供应商"} subtitle={editing ? "留空的密钥与请求头会保持原值" : "选择预设会自动填写 ID、协议与接口地址"} {onclose}>
  <form id="provider-form" class="form" onsubmit={save}>
    {#if !editing}
      <label class="field">
        <span class="label">预设</span>
        <select class="select" value={preset} onchange={(e) => applyPreset(e.currentTarget.value)}>
          {#each presets as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
          <option value="">自定义</option>
        </select>
        {#if presetInfo?.note}<span class="hint">{presetInfo.note}</span>{/if}
      </label>
    {/if}
    <div class="form-grid">
      <label class="field">
        <span class="label">供应商 ID</span>
        <input class="input mono" bind:value={id} readonly={editing} required />
        <span class="hint">小写字母、数字和连字符，最多 32 位</span>
      </label>
      <label class="field">
        <span class="label">协议</span>
        <select class="select" bind:value={protocol}>
          {#each PROTOCOL_OPTIONS as p (p)}<option value={p}>{p}</option>{/each}
        </select>
      </label>
      <label class="field span">
        <span class="label">接口地址</span>
        <input class="input mono" type="url" bind:value={baseUrl} placeholder="https://api.example.com/v1" required />
      </label>
      <label class="field span">
        <span class="label">API 密钥</span>
        <input class="input mono" type="password" bind:value={apiKey} autocomplete="off" placeholder={editing ? "当前 " + provider?.apiKey + "，留空保持不变" : presetInfo?.requiresApiKey === false ? "可留空" : "sk-…"} />
        <span class="hint">只写入，不会在页面或接口中回显。</span>
      </label>
      <label class="field span">
        <span class="label">附加请求头 <span class="muted">（可选）</span></span>
        <textarea class="textarea mono" rows="3" bind:value={headers} placeholder={editing && provider?.headerNames.length ? "已设置：" + provider.headerNames.join(", ") + "（填写将整体替换）" : "HTTP-Referer: https://example.com"}></textarea>
      </label>
    </div>
    <label class="check"><input type="checkbox" bind:checked={enabled} />启用此供应商</label>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="provider-form" disabled={busy}>{busy ? "保存中…" : editing ? "保存" : "添加供应商"}</button>
  {/snippet}
</Drawer>
