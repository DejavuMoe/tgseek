<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import type { PluginPreview } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { hashGroups, PERMISSION_DOMAINS, PERMISSIONS, RISKS } from "./meta";

  /** What the server says installing a plugin would change: the six permission domains, the tier and the digest. */
  let { preview }: { preview: PluginPreview } = $props();

  const ACTIONS: Record<PluginPreview["action"], string> = {
    install: "首次安装", upgrade: "升级", downgrade: "降级", reinstall: "重新安装（内容不同）", current: "已是这个版本",
  };
  const risk = $derived(RISKS[preview.risk]);
  const changing = $derived(preview.action !== "install");
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  async function copyHash() {
    if (!preview.sha256) return;
    try {
      await navigator.clipboard.writeText(preview.sha256);
      copied = true;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => (copied = false), 1600);
    } catch {
      toast("无法写入剪贴板，请手动选中指纹复制。", "danger");
    }
  }
</script>

<div class="row wrap">
  <Badge mono>{preview.id}</Badge>
  <Badge tone="accent">{ACTIONS[preview.action]}</Badge>
  <Badge mono outline>{preview.installedVersion && preview.installedVersion !== preview.version ? "v" + preview.installedVersion + " → " : ""}v{preview.version}</Badge>
  <Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label} <span class="mono">{preview.risk}</span></Badge>
</div>

{#if !preview.compatible}
  <Notice tone="danger">这个版本需要 tgseek ≥ v{preview.minCoreVersion}，请先升级 tgseek 镜像。</Notice>
{:else if preview.diff.riskEscalated}
  <Notice tone="warn"><span><strong>风险等级提高。</strong>从 {preview.diff.risk.from} 升到 {preview.diff.risk.to}，需要你重新确认。</span></Notice>
{:else if preview.action === "downgrade"}
  <Notice tone="warn">这是比已安装版本更旧的版本，降级需要你确认。</Notice>
{:else if preview.action === "reinstall"}
  <Notice tone="warn">版本号与已安装的相同，但文件内容不同，需要你确认。</Notice>
{:else if changing && !preview.requiresApproval}
  <Notice>权限没有增加，升级不需要再次审批。已启用的插件会在运行中直接换成新版本。</Notice>
{/if}

<Field label="权限" group hint="插件只能使用这里列出的内容，其余调用会被拒绝。">
  <div class="picker">
    {#each PERMISSION_DOMAINS as domain (domain)}
      {@const meta = PERMISSIONS[domain]}
      {@const entries = preview.permissions[domain]}
      {@const added = changing ? preview.diff.added[domain] : []}
      {@const removed = changing ? preview.diff.removed[domain] : []}
      <div class="picker-item">
        <Icon name={meta.icon} size={14} />
        <span class="grow stack">
          <span title={meta.hint}>{meta.label} <span class="mono fg-3">{domain}</span></span>
          {#if entries.length || removed.length}
            <span class="chips">
              {#each entries as entry (entry)}
                <Badge outline mono tone={added.includes(entry) ? "warn" : "neutral"} title={added.includes(entry) ? "新增的权限" : meta.hint}>{added.includes(entry) ? "+ " : ""}{entry}</Badge>
              {/each}
              {#each removed as entry (entry)}<Badge outline mono title="新版本不再使用">− {entry}</Badge>{/each}
            </span>
          {:else}
            <span class="field-hint">{meta.none}</span>
          {/if}
        </span>
      </div>
    {/each}
  </div>
</Field>

{#if preview.sha256}
  <Field label="文件 SHA-256" group hint="安装时服务端会再次校验文件的哈希，不一致就拒绝安装。">
    <div class="hash-box">
      <span class="hash-full" aria-label={"SHA-256 " + preview.sha256}>
        {#each hashGroups(preview.sha256) as group, index (index)}<span>{group}</span>{/each}
      </span>
      <button class="btn sm" type="button" onclick={copyHash} aria-live="polite">
        <Icon name={copied ? "check" : "copy"} size={14} />{copied ? "已复制" : "复制"}
      </button>
    </div>
  </Field>
{/if}
