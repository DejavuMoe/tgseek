<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, errorText } from "../../lib/api";
  import type { MarketplaceInstallResult, MarketplaceItem } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { hashGroups, KIND_LABELS, RISKS } from "./meta";

  let { item, sourceName, onclose, oninstalled }: {
    item: MarketplaceItem; sourceName: string;
    onclose: () => void; oninstalled: (result: MarketplaceInstallResult) => void;
  } = $props();

  const upgrade = item.installedVersion !== null && item.updateAvailable;
  const risk = RISKS[item.risk];
  let enable = $state(item.kind === "plugin" && item.risk !== "dangerous");
  let busy = $state(false);
  let error = $state("");
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  async function copyHash() {
    try {
      await navigator.clipboard.writeText(item.sha256);
      copied = true;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => (copied = false), 1600);
    } catch {
      toast("无法写入剪贴板，请手动选中指纹复制。", "danger");
    }
  }

  async function install() {
    error = "";
    busy = true;
    try {
      const result = await api<MarketplaceInstallResult>("marketplace/install", "POST", {
        sourceId: item.sourceId, itemId: item.id, ...(item.kind === "plugin" ? { enable } : {}),
      });
      toast((upgrade ? "已升级 " : "已安装 ") + item.name + " v" + result.version);
      oninstalled(result);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer
  title={(upgrade ? "升级 " : "安装 ") + item.name}
  subtitle={upgrade ? "v" + item.installedVersion + " → v" + item.version + "，来自 " + sourceName : KIND_LABELS[item.kind] + " v" + item.version + "，来自 " + sourceName}
  {onclose}
>
  <div class="form">
    <div class="row wrap">
      <Badge mono>{item.id}</Badge>
      <Badge tone="accent">{KIND_LABELS[item.kind]}</Badge>
      <Badge mono outline>v{item.version}</Badge>
      <Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label} <span class="mono">{item.risk}</span></Badge>
      {#if item.author}<span class="fg-3">作者 {item.author}</span>{/if}
    </div>
    {#if item.description}<p class="fg-2">{item.description}</p>{/if}

    {#if item.risk === "dangerous"}
      <Notice tone="danger"><span><strong>危险等级。</strong>它会默认保持停用：需要在 .env 里设置 TGSEEK_ALLOW_DANGEROUS_PLUGINS=true 并重启服务才能启用，启用后它的工具只有主人在私聊里可以使用。</span></Notice>
    {:else if item.risk === "elevated"}
      <Notice tone="warn"><span><strong>高权限。</strong>它会访问外部网络或读取你授权给它的凭据。请确认下面的出站域名与凭据需求符合预期。</span></Notice>
    {/if}

    <Field label="声明的出站域名" group hint="插件只能以只读方式（GET/HEAD、GraphQL query）访问这些域名。">
      {#if item.domains?.length}
        <div class="chips">
          {#each item.domains as domain (domain)}<Badge outline mono><Icon name="globe" size={12} />{domain}</Badge>{/each}
        </div>
      {:else}
        <span class="fg-3">不访问外部网络</span>
      {/if}
    </Field>

    <Field label="需要的凭据" group hint="安装后在“系统 → 凭据保险箱”里添加，并把使用方授权给这个插件或模板。">
      {#if item.requiredSecrets?.length}
        <div class="picker">
          {#each item.requiredSecrets as secret, index (index)}
            <div class="picker-item">
              <Icon name="key" size={14} />
              <span class="grow stack">
                <span>{secret.label}{#if secret.optional}<span class="field-optional"> 可选</span>{/if}</span>
                {#if secret.hint}<span class="field-hint">{secret.hint}</span>{/if}
              </span>
              <span class="mono fg-3">{secret.kind}</span>
            </div>
          {/each}
        </div>
      {:else}
        <span class="fg-3">不需要凭据</span>
      {/if}
    </Field>

    <Field label="SHA-256 指纹" group hint="服务端下载清单后会校验它的哈希，不一致就拒绝安装。">
      <div class="hash-box">
        <span class="hash-full" aria-label={"SHA-256 " + item.sha256}>
          {#each hashGroups(item.sha256) as group, index (index)}<span>{group}</span>{/each}
        </span>
        <button class="btn sm" type="button" onclick={copyHash} aria-live="polite">
          <Icon name={copied ? "check" : "copy"} size={14} />{copied ? "已复制" : "复制"}
        </button>
      </div>
    </Field>

    {#if item.kind === "plugin"}
      <Checkbox bind:checked={enable} disabled={item.risk === "dangerous"} label="安装后立即启用"
        description={item.risk === "dangerous" ? "危险插件不能在这里直接启用。" : upgrade ? "已启用的插件会用新版本热重载。" : "不勾选时插件会保持停用，之后可以在“已安装插件”里打开。"} />
    {/if}

    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="button" disabled={busy || !item.compatible} onclick={install}>
      {busy ? (upgrade ? "升级中…" : "安装中…") : upgrade ? "升级到 v" + item.version : "确认安装"}
    </button>
  {/snippet}
</Drawer>
