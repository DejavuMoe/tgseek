<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import CopyButton from "../../components/CopyButton.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { t } from "../../lib/i18n.svelte";
  import type { PluginPreview } from "../../lib/types";
  import { hashGroups, PERMISSION_DOMAINS, permissionMeta, riskMeta } from "./meta";

  /** What the server says installing a plugin would change: the six permission domains, the tier and the digest. */
  let { preview }: { preview: PluginPreview } = $props();

  const actionLabel = (action: PluginPreview["action"]) => t(
    action === "install" ? "review.action.install" : action === "upgrade" ? "review.action.upgrade" : action === "downgrade" ? "review.action.downgrade" : action === "reinstall" ? "review.action.reinstall" : "review.action.current",
  );
  const risk = $derived(riskMeta(preview.risk));
  const changing = $derived(preview.action !== "install");
</script>

<div class="row wrap">
  <Badge mono>{preview.id}</Badge>
  <Badge tone="accent">{actionLabel(preview.action)}</Badge>
  <Badge mono outline>{preview.installedVersion && preview.installedVersion !== preview.version ? "v" + preview.installedVersion + " → " : ""}v{preview.version}</Badge>
  <Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label}</Badge>
</div>

{#if !preview.compatible}
  <Notice tone="danger">{t("review.needsCore", { v: preview.minCoreVersion })}</Notice>
{:else if preview.action === "current"}
  <Notice>{t("review.current")}</Notice>
{:else if preview.diff.riskEscalated}
  <Notice tone="warn">{t("review.riskUp", { from: preview.diff.risk.from ? riskMeta(preview.diff.risk.from).label : "—", to: riskMeta(preview.diff.risk.to).label })}</Notice>
{:else if preview.action === "downgrade"}
  <Notice tone="warn">{t("review.downgrade")}</Notice>
{:else if preview.action === "reinstall"}
  <Notice tone="warn">{t("review.reinstall")}</Notice>
{:else if changing && !preview.requiresApproval}
  <Notice>{t("review.noApproval")}</Notice>
{/if}

<Field label={t("review.permissions")} group hint={t("review.permissionsHint")}>
  <div class="picker">
    {#each PERMISSION_DOMAINS as domain (domain)}
      {@const meta = permissionMeta(domain)}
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
                <Badge outline mono tone={added.includes(entry) ? "warn" : "neutral"} title={added.includes(entry) ? t("review.added") : meta.hint}>{added.includes(entry) ? "+ " : ""}{entry}</Badge>
              {/each}
              {#each removed as entry (entry)}<Badge outline mono title={t("review.removed")}>− {entry}</Badge>{/each}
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
  <Field label={t("review.sha")} group hint={t("review.shaHint")}>
    <div class="hash-box">
      <span class="hash-full" role="img" aria-label={"SHA-256 " + preview.sha256}>
        {#each hashGroups(preview.sha256) as group, index (index)}<span>{group}</span>{/each}
      </span>
      <CopyButton value={preview.sha256} text size="sm" />
    </div>
  </Field>
{/if}
