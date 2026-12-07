<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import Switch from "../components/Switch.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { compact, ms, SLOT_LABELS } from "../lib/format";
  import type { Preset, Protocol, Provider, ProviderModel, Slot } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import ModelDrawer from "./models/ModelDrawer.svelte";
  import ProviderDrawer from "./models/ProviderDrawer.svelte";
  import SlotDrawer from "./models/SlotDrawer.svelte";
  import UpstreamPicker from "./models/UpstreamPicker.svelte";

  const SLOT_ORDER = ["chat", "guard", "digest", "planner"] as const;
  const SLOT_HINTS: Record<string, string> = {
    chat: "日常对话与工具调用",
    guard: "新成员入群验证题",
    digest: "群聊摘要与滚动摘要",
    planner: "结构化推理与巡检研判",
  };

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
      body: "它目录里的 " + provider.models.length + " 个模型会一起删除。正在被模型分工使用的供应商不能删除。",
      confirmLabel: "删除供应商", danger: true,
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
    const ok = await confirmAction({ title: "从目录移除 " + model.modelId + "？", body: "只删除本地保存的模型配置，不影响上游。", confirmLabel: "移除模型", danger: true });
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

{#snippet testResult(key: string)}
  {@const t = tests[key]}
  {#if t?.busy}
    <Badge><span class="spin"><Icon name="loader" size={12} /></span>测试中</Badge>
  {:else if t?.ok}
    <Badge tone="ok" dot>通过 {ms(t.latency)}</Badge>
  {:else if t}
    <Badge tone="danger" dot title={t.detail}>失败</Badge>
  {/if}
{/snippet}

{#snippet testError(key: string)}
  {@const t = tests[key]}
  {#if t && !t.busy && !t.ok && t.detail}<span class="cell-error">{t.detail}</span>{/if}
{/snippet}

<PageHeader title="模型" description="为每种用途分配模型，并管理供应商与模型目录。">
  {#snippet actions()}
    <button class="btn primary" type="button" onclick={() => (providerEdit = { provider: null })}><Icon name="plus" size={15} />添加供应商</button>
  {/snippet}
</PageHeader>

{#if error}<Notice tone="danger">{error}</Notice>{/if}

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  <Section title="模型分工" description="每种用途使用的模型与生成参数。点“测试”会向上游发一次真实请求。">
    <div class="card table-scroll">
      <table class="table">
        <thead>
          <tr><th>用途</th><th>模型</th><th>参数</th><th class="right">操作</th></tr>
        </thead>
        <tbody>
          {#each slotRows as row (row.name)}
            {@const s = row.slot}
            <tr>
              <td class="nowrap">
                <div class="cell">
                  <span class="cell-title">{SLOT_LABELS[row.name]}</span>
                  <span class="cell-sub">{SLOT_HINTS[row.name]}</span>
                </div>
              </td>
              {#if s}
                <td>
                  <div class="cell">
                    <span class="model-name"><span class="provider">{s.providerId}</span><span class="cell-title">{s.modelId}</span></span>
                    <span class="cell-sub"><span class="mono">{s.effectiveProtocol || "—"}</span>{s.supportsVision ? "支持看图" : "仅文本"}</span>
                    {@render testError("slot:" + row.name)}
                  </div>
                </td>
                <td class="nowrap">
                  <div class="cell">
                    <span class="tnum">温度 {s.temperature}</span>
                    <span class="cell-sub tnum">最多 {compact(s.maxTokens)} tokens，超时 {ms(s.timeoutMs)}</span>
                  </div>
                </td>
                <td>
                  <div class="row-actions">
                    {@render testResult("slot:" + row.name)}
                    <button class="btn ghost" type="button" disabled={tests["slot:" + row.name]?.busy} onclick={() => runTest("slot:" + row.name, s.providerId, s.modelId)}>测试</button>
                    <button class="btn ghost" type="button" onclick={() => (slotEdit = row.name)}>修改</button>
                  </div>
                </td>
              {:else}
                <td colspan="2"><span class="fg-3">还没有分配模型</span></td>
                <td><div class="row-actions"><button class="btn sm" type="button" onclick={() => (slotEdit = row.name)}>分配模型</button></div></td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </Section>

  <Section title="供应商与模型目录" description="API 密钥只写不读，列表里只显示掩码。">
    {#each providers as provider (provider.id)}
      <div class="card">
        <div class="card-header">
          <div class="cell grow">
            <span class="cell-title">
              <span class="dot {provider.enabled ? 'ok' : 'off'}"></span>
              <span class="card-title">{provider.id}</span>
              <Badge mono>{provider.protocol}</Badge>
              {#if !provider.enabled}<Badge>已停用</Badge>{/if}
            </span>
            <span class="cell-sub">
              <span class="mono truncate" title={provider.baseUrl}>{provider.baseUrl}</span>
              <span class="nowrap">密钥 <span class="mono">{provider.apiKey}</span></span>
              {#if provider.headerNames.length}<span class="nowrap">另有 {provider.headerNames.length} 个请求头</span>{/if}
            </span>
          </div>
          <div class="row-actions">
            <Switch checked={provider.enabled} label={"启用 " + provider.id} onchange={(v) => toggleProvider(provider, v)} />
            <button class="btn ghost" type="button" onclick={() => (providerEdit = { provider })}>编辑</button>
            <button class="btn ghost danger" type="button" onclick={() => deleteProvider(provider)}>删除</button>
          </div>
        </div>
        <div class="card-band">
          <span>模型目录 <span class="tnum">{provider.models.length}</span></span>
          <div class="row-actions">
            <button class="btn ghost" type="button" onclick={() => (picker = provider)}><Icon name="download" size={14} />从上游拉取</button>
            <button class="btn ghost" type="button" onclick={() => (modelEdit = { provider, model: null })}><Icon name="plus" size={14} />自定义模型</button>
          </div>
        </div>
        {#if provider.models.length}
          <div class="table-scroll">
            <table class="table catalog">
              <colgroup><col /><col class="c-proto" /><col class="c-cap" /><col class="c-act" /></colgroup>
              <thead><tr><th>模型</th><th>协议</th><th>能力</th><th class="right">操作</th></tr></thead>
              <tbody>
                {#each provider.models as model (model.modelId)}
                  {@const key = "m:" + provider.id + "/" + model.modelId}
                  <tr>
                    <td>
                      <div class="cell">
                        <span class="cell-title">{model.modelId}</span>
                        {#if model.displayName}<span class="cell-sub">{model.displayName}</span>{/if}
                        {@render testError(key)}
                      </div>
                    </td>
                    <td class="nowrap"><span class="mono fg-2">{model.effectiveProtocol}</span>{#if model.protocol}<span class="fg-3">（单独设置）</span>{/if}</td>
                    <td class="nowrap fg-2">{model.effectiveVision ? "支持看图" : "仅文本"}</td>
                    <td>
                      <div class="row-actions">
                        {@render testResult(key)}
                        <button class="btn ghost" type="button" disabled={tests[key]?.busy} onclick={() => runTest(key, provider.id, model.modelId)}>测试</button>
                        <button class="btn ghost" type="button" onclick={() => (modelEdit = { provider, model })}>编辑</button>
                        <button class="btn ghost danger" type="button" onclick={() => deleteModel(provider, model)}>删除</button>
                      </div>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <Empty title="目录还是空的" hint="从上游拉取模型列表，或手动添加自定义模型。" />
        {/if}
      </div>
    {:else}
      <div class="card">
        <Empty icon="cpu" title="还没有模型供应商" hint="添加一个供应商后，就可以为对话、审核、摘要等用途分配模型。">
          {#snippet action()}
            <button class="btn primary" type="button" onclick={() => (providerEdit = { provider: null })}><Icon name="plus" size={15} />添加供应商</button>
          {/snippet}
        </Empty>
      </div>
    {/each}
  </Section>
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
