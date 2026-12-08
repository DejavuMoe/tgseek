<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { PROTOCOL_OPTIONS } from "../../lib/format";
  import type { Preset, Protocol, Provider } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { provider, presets, onclose, onsaved }: {
    provider: Provider | null; presets: Preset[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = provider !== null;
  const PRESET_CHOICES = [...presets.map((p) => ({ value: p.id, label: p.name })), { value: "", label: "自定义" }];
  const PROTOCOL_CHOICES = PROTOCOL_OPTIONS.map((p) => ({ value: p as Protocol, label: p as string }));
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
    if (extraHeaders === null) { error = "附加请求头的格式是每行一个 Name: value。"; return; }
    if (!editing && !apiKey.trim() && presetInfo?.requiresApiKey !== false) { error = "添加供应商时需要填写 API 密钥。"; return; }
    busy = true;
    error = "";
    try {
      await api("providers", "POST", {
        id: id.trim(), protocol, baseUrl: baseUrl.trim(), enabled,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : !editing ? { apiKey: "none" } : {}),
        ...(extraHeaders ? { extraHeaders } : {}),
      });
      toast((editing ? "已保存 " : "已添加 ") + id.trim());
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? "编辑供应商" : "添加供应商"} subtitle={editing ? provider?.id + "：留空的密钥与请求头保持不变" : "选择预设会自动填好 ID、协议与接口地址"} {onclose}>
  <form id="provider-form" class="form" onsubmit={save}>
    {#if !editing}
      <Field label="预设" hint={presetInfo?.note ?? ""}>
        <Select options={PRESET_CHOICES} value={preset} onchange={applyPreset} />
      </Field>
    {/if}
    <div class="form-grid">
      <Field label="供应商 ID" hint="小写字母、数字和连字符，最多 32 位">
        <input class="input mono" bind:value={id} readonly={editing} required />
      </Field>
      <Field label="协议">
        <Select options={PROTOCOL_CHOICES} bind:value={protocol} />
      </Field>
      <Field label="接口地址" span>
        <input class="input mono" type="url" bind:value={baseUrl} placeholder="https://api.example.com/v1" required />
      </Field>
      <Field label="API 密钥" span hint="只写入，不会在页面或接口里显示。">
        <input class="input mono" type="password" bind:value={apiKey} autocomplete="off" placeholder={editing ? "当前 " + provider?.apiKey + "，留空保持不变" : presetInfo?.requiresApiKey === false ? "可以留空" : "sk-…"} />
      </Field>
      <Field label="附加请求头" optional span hint="每行一个 Name: value。">
        <textarea class="textarea mono" rows="3" bind:value={headers} placeholder={editing && provider?.headerNames.length ? "已设置 " + provider.headerNames.join(", ") + "，填写后整体替换" : "HTTP-Referer: https://example.com"}></textarea>
      </Field>
    </div>
    <Checkbox bind:checked={enabled} label="启用这个供应商" description="停用后它的模型不会被调用，配置保留" />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="provider-form" disabled={busy}>{busy ? "保存中…" : editing ? "保存" : "添加供应商"}</button>
  {/snippet}
</Drawer>
