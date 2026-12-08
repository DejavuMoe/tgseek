<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import FilePicker from "../../components/FilePicker.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import { api, errorText, upload } from "../../lib/api";
  import type { PluginPreview, PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import PermissionReview from "./PermissionReview.svelte";

  type Mode = "file" | "url";

  /** Installs a plugin the operator brings along: two uploaded files, or two HTTPS URLs. Always reviewed first. */
  let { onclose, oninstalled }: { onclose: () => void; oninstalled: (plugin: PluginView) => void } = $props();

  const MAX_MANIFEST_BYTES = 256 * 1024;
  const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;

  let mode = $state<Mode>("file");
  let manifestFile = $state<File | null>(null);
  let bundleFile = $state<File | null>(null);
  let manifestUrl = $state("");
  let bundleUrl = $state("");
  let preview = $state<PluginPreview | null>(null);
  let approved = $state(false);
  let busy = $state(false);
  let error = $state("");

  const ready = $derived(Boolean(preview && preview.compatible && preview.action !== "current" && (!preview.requiresApproval || approved)));

  /** Any change to the inputs makes the last review stale. */
  function reset() {
    preview = null;
    approved = false;
    error = "";
  }

  function validUrl(value: string): boolean {
    try {
      const target = new URL(value);
      return target.protocol === "https:" && !target.username && !target.password && !target.hash;
    } catch {
      return false;
    }
  }

  function form(): FormData | null {
    if (!manifestFile || !bundleFile) { error = "请同时选择 manifest.json 和 .mjs 文件。"; return null; }
    if (manifestFile.size > MAX_MANIFEST_BYTES) { error = "manifest.json 不应超过 256 KiB。"; return null; }
    if (bundleFile.size > MAX_BUNDLE_BYTES) { error = "插件文件不应超过 8 MiB。"; return null; }
    const data = new FormData();
    data.set("manifest", manifestFile, "manifest.json");
    data.set("bundle", bundleFile, "plugin.mjs");
    return data;
  }

  function urls(): { manifestUrl: string; bundleUrl: string } | null {
    const pair = { manifestUrl: manifestUrl.trim(), bundleUrl: bundleUrl.trim() };
    if (!validUrl(pair.manifestUrl) || !validUrl(pair.bundleUrl)) { error = "请填写两个不含凭据或片段的 HTTPS 直链。"; return null; }
    return pair;
  }

  async function review() {
    reset();
    busy = true;
    try {
      if (mode === "file") {
        const data = form();
        if (data) preview = (await upload<{ preview: PluginPreview }>("plugins/upload?preview=1", data)).preview;
      } else {
        const pair = urls();
        if (pair) preview = (await api<{ preview: PluginPreview }>("plugins/preview", "POST", pair)).preview;
      }
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function install() {
    if (!preview) return;
    error = "";
    busy = true;
    // The reviewed digest travels with the request: other bytes than the reviewed ones are refused.
    const approval = preview.requiresApproval ? { approved: true, permissionsHash: preview.permissionsHash } : {};
    try {
      let plugin: PluginView;
      if (mode === "file") {
        const data = form();
        if (!data) return;
        if (preview.sha256) data.set("bundleSha256", preview.sha256);
        if (preview.requiresApproval) {
          data.set("approved", "true");
          data.set("permissionsHash", preview.permissionsHash);
        }
        plugin = (await upload<{ plugin: PluginView }>("plugins/upload", data)).plugin;
      } else {
        const pair = urls();
        if (!pair) return;
        plugin = (await api<{ plugin: PluginView }>("plugins/install", "POST", { ...pair, bundleSha256: preview.sha256, ...approval })).plugin;
      }
      toast("已安装 " + plugin.name + " v" + (plugin.version ?? preview.version) + (preview.action === "install" ? "，默认保持停用" : ""));
      oninstalled(plugin);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title="手动安装插件" subtitle="上传 manifest.json 和 .mjs 文件，或填写两个 HTTPS 直链。安装前先审阅权限。" {onclose}>
  <div class="form">
    <Field label="来源" group>
      <Segmented label="安装来源" value={mode} onchange={(next) => { mode = next; reset(); }} options={[
        { value: "file", label: "上传文件" },
        { value: "url", label: "HTTPS 直链" },
      ]} />
    </Field>

    {#if mode === "file"}
      <Field label="清单 manifest.json" group hint="声明插件的版本、风险等级和六类权限。">
        <FilePicker bind:file={manifestFile} accept=".json,application/json" label="点击选择或拖入 manifest.json" hint="最大 256 KiB" onpick={reset} onclear={reset} />
      </Field>
      <Field label="插件文件 .mjs" group hint="构建好的 ES 模块。它只能导入 @tgseek/sdk、cordis 和 zod。">
        <FilePicker bind:file={bundleFile} accept=".mjs,.js,text/javascript" label="点击选择或拖入 .mjs 文件" hint="最大 8 MiB" onpick={reset} onclear={reset} />
      </Field>
    {:else}
      <Field label="清单直链" hint="服务端通过只读请求下载（遵守网页代理与 SSRF 防护），只接受 https。">
        <input class="input mono" type="url" bind:value={manifestUrl} oninput={reset} placeholder="以 https 开头的 plugin.json 直链" autocomplete="off" spellcheck="false" />
      </Field>
      <Field label="插件文件直链" hint="文件名是 SHA-256 时，服务端会校验内容与文件名一致。">
        <input class="input mono" type="url" bind:value={bundleUrl} oninput={reset} placeholder="以 https 开头的 .mjs 直链" autocomplete="off" spellcheck="false" />
      </Field>
    {/if}

    {#if preview}
      <PermissionReview {preview} />
      {#if preview.requiresApproval && preview.compatible}
        <Checkbox bind:checked={approved} label="我已审阅并批准这些权限" description="新安装的插件默认停用；升级时已启用的插件会在运行中换成新版本。" />
      {/if}
    {/if}

    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    {#if preview}
      <button class="btn primary" type="button" disabled={busy || !ready} onclick={install}>{busy ? "安装中…" : "确认安装"}</button>
    {:else}
      <button class="btn primary" type="button" disabled={busy} onclick={review}>{busy ? "读取中…" : "审阅权限"}</button>
    {/if}
  {/snippet}
</Drawer>
