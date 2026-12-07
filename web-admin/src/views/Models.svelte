<script lang="ts">
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Switch from "../components/Switch.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { ms, SLOT_LABELS } from "../lib/format";
  import type { Preset, Protocol, Provider, ProviderModel, Slot } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import ModelDrawer from "./models/ModelDrawer.svelte";
  import ProviderDrawer from "./models/ProviderDrawer.svelte";
  import SlotDrawer from "./models/SlotDrawer.svelte";
  import UpstreamPicker from "./models/UpstreamPicker.svelte";

  const SLOT_ORDER = ["chat", "guard", "digest", "planner"] as const;

  let providers = $state<Provider[]>([]);
  let slots = $state<Slot[]>([]);
  let presets = $state<Preset[]>([]);
  let goUrls = $state<Record<Protocol, string>>({} as Record<Protocol, string>);
  let loaded = $state(false);
  let error = $state("");

  type TestState = { busy: boolean; ok?: boolean; latency?: number; detail?: string };
  let tests = $state<Record<string, TestState>>({});

  let slotEdit = $state<string | null>(null);
  let providerEdit = $state<{ provider: Provider | null } | null>(null);
  let modelEdit = $state<{ provider: Provider; model: ProviderModel | null } | null>(null);
  let picker = $state<Provider | null>(null);

  async function load() {
    try {
      const [p, pre] = await Promise.all([
        api<{ providers: Provider[]; slots: Slot[] }>("providers"),
        presets.length ? Promise.resolve(null) : api<{ presets: Preset[]; opencodeGoBaseUrls: Record<Protocol, string> }>("presets"),
      ]);
      providers = p.providers;
      slots = p.slots;
      if (pre) { presets = pre.presets; goUrls = pre.opencodeGoBaseUrls; }
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  const slotRows = $derived(SLOT_ORDER.map((name) => ({ name, slot: slots.find((s) => s.slot === name) ?? null })));

  async function runTest(key: string, providerId: string, modelId: string) {
    tests[key] = { busy: true };
    try {
      const report = await api<{ ok: boolean; steps: Array<{ name: string; ok: boolean; latencyMs: number; detail?: string }> }>(
        "providers/" + enc(providerId) + "/test", "POST", { modelId },
      );
      const failed = report.steps.find((s) => !s.ok);
      tests[key] = {
        busy: false, ok: report.ok,
        latency: report.steps.reduce((sum, s) => sum + (s.latencyMs || 0), 0),
        detail: failed ? (failed.detail ?? failed.name) : undefined,
      };
    } catch (err) {
      tests[key] = { busy: false, ok: false, detail: errorText(err) };
    }
  }

  async function toggleProvider(provider: Provider, enabled: boolean) {
    try {
      await api("providers", "POST", { id: provider.id, protocol: provider.protocol, baseUrl: provider.baseUrl, enabled });
      provider.enabled = enabled;
      toast(enabled ? "已启用 " + provider.id : "已停用 " + provider.id);
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function deleteProvider(provider: Provider) {
    const ok = await confirmAction({
      title: "删除供应商 " + provider.id + "？",
      body: "该供应商下保存的 " + provider.models.length + " 个模型也会一并删除。正在被模型分工使用的供应商无法删除。",
      confirmLabel: "删除", danger: true,
    });
    if (!ok) return;
    try {
      await api("providers/" + enc(provider.id), "DELETE");
      toast("已删除 " + provider.id);
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function deleteModel(provider: Provider, model: ProviderModel) {
    const ok = await confirmAction({ title: "从目录移除 " + model.modelId + "？", body: "不会影响上游，只删除本地保存的模型配置。", confirmLabel: "移除", danger: true });
    if (!ok) return;
    try {
      await api("providers/" + enc(provider.id) + "/models", "DELETE", { modelId: model.modelId });
      toast("已移除 " + model.modelId);
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  function closeAndReload(close: () => void) {
    return () => { close(); load(); };
  }
</script>

{#snippet testCell(key: string, providerId: string, modelId: string)}
  {@const t = tests[key]}
  {#if t?.busy}
    <span class="test-result muted"><span class="spin"><Icon name="loader" size={12} /></span>测试中</span>
  {:else if t && t.ok}
    <span class="test-result"><span class="dot ok"></span>通过 <span class="num muted">{ms(t.latency)}</span></span>
  {:else if t}
    <span class="test-result danger-text" title={t.detail}><span class="dot danger"></span>失败</span>
  {/if}
  <button class="link" type="button" disabled={t?.busy} onclick={() => runTest(key, providerId, modelId)}>测试</button>
{/snippet}

<header class="page-head">
  <div>
    <h1>模型</h1>
    <p>为每种用途分配模型，并管理供应商与模型目录。</p>
  </div>
</header>

{#if error}<div class="notice danger"><Icon name="alert" /><span>{error}</span></div>{/if}

{#if !loaded}
  <div class="loading">正在加载…</div>
{:else}
  <section class="section">
    <div class="section-head">
      <div><h2>模型分工</h2><p class="desc">每种用途使用的模型与参数。测试会发起一次真实请求。</p></div>
    </div>
    <div class="panel table-wrap">
      <table class="table">
        <thead>
          <tr><th>用途</th><th>当前模型</th><th>协议</th><th>视觉</th><th>参数</th><th class="right">操作</th></tr>
        </thead>
        <tbody>
          {#each slotRows as row (row.name)}
            {@const s = row.slot}
            {@const t = tests["slot:" + row.name]}
            <tr>
              <td class="nowrap"><div class="cell-main"><span>{SLOT_LABELS[row.name]}</span><span class="cell-sub mono">{row.name}</span></div></td>
              {#if s}
                <td><span class="mono"><span class="muted">{s.providerId} /</span> {s.modelId}</span>
                  {#if t && !t.busy && !t.ok && t.detail}<span class="test-detail">{t.detail}</span>{/if}
                </td>
                <td class="mono secondary nowrap">{s.effectiveProtocol || "—"}</td>
                <td class="secondary nowrap">{s.supportsVision ? "看图" : "纯文本"}</td>
                <td class="num secondary">{s.temperature} / {s.maxTokens} / {ms(s.timeoutMs)}</td>
                <td>
                  <div class="actions">
                    {@render testCell("slot:" + row.name, s.providerId, s.modelId)}
                    <button class="link" type="button" onclick={() => (slotEdit = row.name)}>修改</button>
                  </div>
                </td>
              {:else}
                <td colspan="4" class="muted">未配置</td>
                <td><div class="actions"><button class="link" type="button" onclick={() => (slotEdit = row.name)}>配置</button></div></td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <section class="section">
    <div class="section-head">
      <div><h2>供应商与模型目录</h2><p class="desc">密钥只写不读，列表中仅显示掩码。</p></div>
      <button class="btn primary sm" type="button" onclick={() => (providerEdit = { provider: null })}><Icon name="plus" size={14} />添加供应商</button>
    </div>

    {#each providers as provider (provider.id)}
      <div class="panel">
        <div class="provider-head">
          <div class="provider-title">
            <span class="dot {provider.enabled ? 'ok' : 'off'}"></span>
            <strong>{provider.id}</strong>
            <span class="tag">{provider.protocol}</span>
          </div>
          <div class="provider-meta">
            <span class="mono truncate" title={provider.baseUrl}>{provider.baseUrl}</span>
            <span class="mono nowrap"><Icon name="key" size={12} /> {provider.apiKey}</span>
            {#if provider.headerNames.length}<span class="small nowrap">+{provider.headerNames.length} 请求头</span>{/if}
          </div>
          <div class="actions">
            <Switch checked={provider.enabled} label={"启用 " + provider.id} onchange={(v) => toggleProvider(provider, v)} />
            <button class="link" type="button" onclick={() => (providerEdit = { provider })}>编辑</button>
            <button class="link danger" type="button" onclick={() => deleteProvider(provider)}>删除</button>
          </div>
        </div>
        <div class="subhead">
          <span>模型目录 · {provider.models.length}</span>
          <div class="actions">
            <button class="link" type="button" onclick={() => (picker = provider)}><Icon name="download" size={13} />拉取上游模型</button>
            <button class="link" type="button" onclick={() => (modelEdit = { provider, model: null })}><Icon name="plus" size={13} />自定义模型</button>
          </div>
        </div>
        {#if provider.models.length}
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>模型 ID</th><th>别名</th><th>协议</th><th>视觉</th><th class="right">操作</th></tr></thead>
              <tbody>
                {#each provider.models as model (model.modelId)}
                  {@const key = "m:" + provider.id + "/" + model.modelId}
                  {@const t = tests[key]}
                  <tr>
                    <td><span class="mono">{model.modelId}</span>
                      {#if t && !t.busy && !t.ok && t.detail}<span class="test-detail">{t.detail}</span>{/if}
                    </td>
                    <td class="secondary">{model.displayName || "—"}</td>
                    <td class="mono secondary nowrap">{model.effectiveProtocol}{#if model.protocol}<span class="muted"> *</span>{/if}</td>
                    <td class="secondary nowrap">{model.effectiveVision ? "看图" : "纯文本"}</td>
                    <td>
                      <div class="actions">
                        {@render testCell(key, provider.id, model.modelId)}
                        <button class="link" type="button" onclick={() => (modelEdit = { provider, model })}>编辑</button>
                        <button class="link danger" type="button" onclick={() => deleteModel(provider, model)}>删除</button>
                      </div>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <Empty title="目录为空" hint="从上游拉取，或手动添加自定义模型。" />
        {/if}
      </div>
    {:else}
      <div class="panel"><Empty title="还没有供应商" hint="点击右上角“添加供应商”，可从预设快速填写。" /></div>
    {/each}
  </section>
{/if}

{#if slotEdit}
  <SlotDrawer slot={slotEdit} current={slots.find((s) => s.slot === slotEdit) ?? null} {providers}
    onclose={() => (slotEdit = null)} onsaved={closeAndReload(() => (slotEdit = null))} />
{/if}
{#if providerEdit}
  <ProviderDrawer provider={providerEdit.provider} {presets}
    onclose={() => (providerEdit = null)} onsaved={closeAndReload(() => (providerEdit = null))} />
{/if}
{#if modelEdit}
  <ModelDrawer provider={modelEdit.provider} model={modelEdit.model} {goUrls}
    onclose={() => (modelEdit = null)} onsaved={closeAndReload(() => (modelEdit = null))} />
{/if}
{#if picker}
  <UpstreamPicker provider={picker} onclose={() => { picker = null; load(); }} />
{/if}
