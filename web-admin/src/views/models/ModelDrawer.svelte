<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { PROTOCOL_OPTIONS } from "../../lib/format";
  import type { Protocol, Provider, ProviderModel } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { provider, model, goUrls, onclose, onsaved }: {
    provider: Provider; model: ProviderModel | null; goUrls: Record<Protocol, string>; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = model !== null;
  const PROTOCOL_CHOICES = [
    { value: "", label: "跟随供应商（" + provider.protocol + "）" },
    ...PROTOCOL_OPTIONS.map((p) => ({ value: p as string, label: p as string })),
  ];
  const VISION_CHOICES = [
    { value: "auto", label: "自动识别" },
    { value: "yes", label: "支持看图" },
    { value: "no", label: "仅文本" },
  ];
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
      toast((editing ? "已保存 " : "已添加 ") + modelId.trim());
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? "编辑模型" : "添加自定义模型"} subtitle={"供应商 " + provider.id + "，默认协议 " + provider.protocol} {onclose}>
  <form id="model-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <Field label="模型 ID">
        <input class="input mono" bind:value={modelId} readonly={editing} placeholder="minimax-m2.5" required />
      </Field>
      <Field label="别名" optional>
        <input class="input" bind:value={displayName} maxlength="128" placeholder="MiniMax M2.5" />
      </Field>
      <Field label="协议" hint="同一网关下的模型可以各走各的协议。">
        <Select options={PROTOCOL_CHOICES} bind:value={protocol} />
      </Field>
      <Field label="看图能力">
        <Select options={VISION_CHOICES} bind:value={vision} />
      </Field>
      <Field label="接口地址" optional span hint={"留空时使用 " + inherited + (goHint ? "（OpenCode Go 按协议自动选择）" : "")}>
        <input class="input mono" type="url" bind:value={baseUrl} placeholder={inherited} />
      </Field>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="model-form" disabled={busy}>{busy ? "保存中…" : editing ? "保存" : "添加模型"}</button>
  {/snippet}
</Drawer>
