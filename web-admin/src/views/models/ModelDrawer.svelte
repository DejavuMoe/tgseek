<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { PROTOCOL_OPTIONS } from "../../lib/format";
  import type { Protocol, Provider, ProviderModel } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { provider, model, goUrls, onclose, onsaved }: {
    provider: Provider; model: ProviderModel | null; goUrls: Record<Protocol, string>; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = model !== null;
  let modelId = $state(model?.modelId ?? "");
  let displayName = $state(model?.displayName ?? "");
  let protocol = $state<string>(model?.protocol ?? "");
  let baseUrl = $state(model?.baseUrl ?? "");
  let vision = $state(model?.supportsVision === true ? "yes" : model?.supportsVision === false ? "no" : "auto");
  let busy = $state(false);
  let error = $state("");

  const goHint = $derived(provider.id === "opencode-go" && protocol ? goUrls[protocol as Protocol] : "");
  const inherited = $derived(goHint || provider.baseUrl);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = "";
    try {
      await api("providers/" + enc(provider.id) + "/models", "POST", {
        modelId: modelId.trim(),
        displayName: displayName.trim(),
        protocol: protocol || null,
        baseUrl: baseUrl.trim() || null,
        supportsVision: vision === "auto" ? null : vision === "yes",
      });
      toast((editing ? "已更新 " : "已添加 ") + modelId.trim());
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? "编辑模型" : "添加自定义模型"} subtitle={"供应商 " + provider.id + " · 默认协议 " + provider.protocol} {onclose}>
  <form id="model-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <label class="field">
        <span class="label">模型 ID</span>
        <input class="input mono" bind:value={modelId} readonly={editing} placeholder="例如 minimax-m2.5" required />
      </label>
      <label class="field">
        <span class="label">别名 <span class="muted">（可选）</span></span>
        <input class="input" bind:value={displayName} maxlength="128" placeholder="例如 MiniMax M2.5" />
      </label>
      <label class="field">
        <span class="label">协议</span>
        <select class="select" bind:value={protocol}>
          <option value="">继承默认（{provider.protocol}）</option>
          {#each PROTOCOL_OPTIONS as p (p)}<option value={p}>{p}</option>{/each}
        </select>
        <span class="hint">同一网关下不同模型可走不同协议</span>
      </label>
      <label class="field">
        <span class="label">看图能力</span>
        <select class="select" bind:value={vision}>
          <option value="auto">自动识别</option>
          <option value="yes">支持看图</option>
          <option value="no">仅文本</option>
        </select>
      </label>
      <label class="field span">
        <span class="label">接口地址 <span class="muted">（可选）</span></span>
        <input class="input mono" type="url" bind:value={baseUrl} placeholder={inherited} />
        <span class="hint mono">留空使用 {inherited}{goHint ? "（OpenCode Go 按协议自动选择）" : ""}</span>
      </label>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="model-form" disabled={busy}>{busy ? "保存中…" : "保存"}</button>
  {/snippet}
</Drawer>
