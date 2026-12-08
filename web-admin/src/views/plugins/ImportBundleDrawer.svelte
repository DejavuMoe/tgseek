<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import { api, errorText } from "../../lib/api";
  import type { MarketplaceKind } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { KIND_LABELS } from "./meta";

  type Mode = "file" | "paste" | "url";
  type KindChoice = "auto" | MarketplaceKind;

  let { kind: initialKind = "auto", onclose, onimported }: {
    /** Preselect the bundle type; `auto` reads it from the manifest's `kind`. */
    kind?: KindChoice;
    onclose: () => void;
    onimported: (kind: MarketplaceKind, id: string) => void;
  } = $props();

  const MAX_BYTES = 512 * 1024;

  let mode = $state<Mode>("file");
  let kindChoice = $state<KindChoice>(initialKind);
  let text = $state("");
  let fileName = $state("");
  let url = $state("");
  let enable = $state(true);
  let busy = $state(false);
  let error = $state("");

  /** The parsed manifest of the file or pasted text; a string explains why it is not usable. */
  const parsed = $derived.by((): Record<string, unknown> | string | null => {
    if (mode === "url" || !text.trim()) return null;
    try {
      const value: unknown = JSON.parse(text);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
      return "清单需要是一个 JSON 对象。";
    } catch {
      return "不是有效的 JSON，请检查引号、逗号和括号。";
    }
  });
  const manifest = $derived(parsed && typeof parsed === "object" ? parsed : null);
  const detected = $derived.by((): MarketplaceKind | null => {
    const value = manifest?.kind;
    return value === "plugin" || value === "template" ? value : null;
  });
  /** URL bundles are read by the server, so their type has to be picked here. */
  const kind = $derived<MarketplaceKind | null>(kindChoice === "auto" ? (mode === "url" ? null : detected) : kindChoice);
  const field = (key: string) => (manifest && typeof manifest[key] === "string" ? (manifest[key] as string) : "");

  const kindOptions = $derived<Array<{ value: KindChoice; label: string }>>([
    ...(mode === "url" ? [] : [{ value: "auto" as const, label: "自动识别" }]),
    { value: "plugin", label: "插件" },
    { value: "template", label: "任务模板" },
  ]);

  function setMode(next: Mode) {
    mode = next;
    error = "";
    if (next === "url" && kindChoice === "auto") kindChoice = "plugin";
  }

  async function pickFile(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    error = "";
    if (!file) return;
    if (file.size > MAX_BYTES) { error = "文件太大：清单不应超过 512 KiB。"; input.value = ""; return; }
    fileName = file.name;
    text = await file.text();
  }

  function validUrl(value: string): boolean {
    try {
      const target = new URL(value);
      return target.protocol === "https:" && !target.username && !target.password && !target.hash;
    } catch {
      return false;
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    if (!kind) { error = "无法识别清单类型（缺少 kind 字段），请在上面选择“插件”或“任务模板”。"; return; }
    let body: Record<string, unknown>;
    if (mode === "url") {
      const clean = url.trim();
      if (!validUrl(clean)) { error = "请填写不含凭据或片段的 HTTPS 直链。"; return; }
      body = { url: clean };
    } else {
      if (typeof parsed === "string") { error = parsed; return; }
      if (!manifest) { error = mode === "file" ? "请先选择一个 .json 文件。" : "请先粘贴清单 JSON。"; return; }
      body = { manifest };
    }
    if (kind === "plugin") body.enable = enable;
    // Match the Web Admin server's limit, including the JSON envelope.
    if (new TextEncoder().encode(JSON.stringify(body)).byteLength > 64 * 1024) {
      error = "导入请求超过 64 KiB，请改用 HTTPS 直链。";
      return;
    }
    busy = true;
    try {
      if (kind === "plugin") {
        const { plugin } = await api<{ plugin: { id: string; name?: string } }>("plugins/import", "POST", body);
        toast("已导入插件 " + (plugin.name ?? plugin.id) + (enable ? "，并已启用" : ""));
        onimported("plugin", plugin.id);
      } else {
        const { template } = await api<{ template: { id: string; title?: string } }>("templates/import", "POST", body);
        toast("已导入任务模板 " + (template.title ?? template.id));
        onimported("template", template.id);
      }
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title="导入 JSON" subtitle="把插件或任务模板清单安装到数据卷 /data，无需重新编译或重启容器" {onclose}>
  <form id="import-bundle-form" class="form" onsubmit={submit}>
    <Field label="来源" group>
      <Segmented label="导入来源" value={mode} onchange={setMode} options={[
        { value: "file", label: "上传 .json 文件" },
        { value: "paste", label: "粘贴 JSON" },
        { value: "url", label: "从直链 URL 导入" },
      ]} />
    </Field>

    {#if mode === "file"}
      <Field label="清单文件" hint={fileName ? "已读取 " + fileName : "选择导出的 plugin-*.json 或 template-*.json 文件。文件只在浏览器里读取，然后随请求提交。"}>
        <input class="input file-input" type="file" accept=".json,application/json" onchange={pickFile} aria-label="选择清单文件" />
      </Field>
    {:else if mode === "paste"}
      <Field label="清单 JSON" hint="粘贴完整的清单对象。">
        <textarea class="textarea mono" rows="12" bind:value={text} spellcheck="false" placeholder={'{\n  "kind": "plugin",\n  "id": "…"\n}'} aria-label="清单 JSON"></textarea>
      </Field>
    {:else}
      <Field label="清单直链" hint="服务端会通过只读请求下载这个地址（遵守 WEB_PROXY 与 SSRF 防护）。只接受 https。">
        <input class="input mono" type="url" bind:value={url} placeholder="以 https 开头的 .json 直链" autocomplete="off" spellcheck="false" />
      </Field>
    {/if}

    <Field label="类型" group hint={mode === "url" ? "直链内容由服务端读取，请指定它是插件还是任务模板。" : "自动识别读取清单的 kind 字段。"}>
      <Segmented label="清单类型" value={kindChoice} onchange={(v) => (kindChoice = v)} options={kindOptions} />
    </Field>

    {#if typeof parsed === "string"}
      <p class="form-error" role="alert">{parsed}</p>
    {:else if manifest}
      <div class="picker">
        <div class="picker-item">
          <span class="grow stack">
            <span class="row wrap">
              <strong>{field("name") || field("title") || field("id") || "未命名清单"}</strong>
              {#if field("id")}<Badge mono>{field("id")}</Badge>{/if}
              {#if field("version")}<Badge mono outline>v{field("version")}</Badge>{/if}
              {#if kind}<Badge tone="accent">{KIND_LABELS[kind]}</Badge>{:else}<Badge tone="warn">类型未知</Badge>{/if}
            </span>
            {#if field("description")}<span class="fg-3">{field("description")}</span>{/if}
          </span>
        </div>
      </div>
      {#if kindChoice !== "auto" && detected && detected !== kindChoice}
        <Notice tone="warn">清单声明的类型是“{KIND_LABELS[detected]}”，与你选择的“{KIND_LABELS[kindChoice]}”不一致，服务端可能会拒绝导入。</Notice>
      {/if}
    {/if}

    {#if kind !== "template"}
      <Checkbox bind:checked={enable} label="安装后立即启用" description="危险等级的插件仍需在 .env 里允许后才能启用。" />
    {/if}

    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="import-bundle-form" disabled={busy}>{busy ? "导入中…" : "导入"}</button>
  {/snippet}
</Drawer>
