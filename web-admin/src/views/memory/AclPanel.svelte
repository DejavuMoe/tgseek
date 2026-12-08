<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import { enc } from "../../lib/api";
  import { CAPABILITY_LABELS, datetime, ROLE_LABELS, sortCapabilities } from "../../lib/format";
  import type { AclRule } from "../../lib/types";

  /** Read-only summary of a chat's rules; granting and revoking live on the 权限 page. */
  let { scopeKey, rules }: { scopeKey: string; rules: AclRule[] } = $props();

  const manage = (rule?: AclRule) =>
    "#/permissions?scope=" + enc(scopeKey) + (rule ? "&subject=" + enc(rule.subjectId) : "");
</script>

<div class="toolbar">
  <p class="panel-note grow"><Icon name="shield" size={14} />这里是这个会话的显式规则概览。授权、预设和生效权限预览都在“权限”页。</p>
  <a class="btn primary sm" href={manage()}>在“权限”中管理<Icon name="arrow-right" size={14} /></a>
</div>

<div class="card table-scroll">
  <table class="table">
    <thead><tr><th>对象</th><th>权限</th><th>授权时间</th><th class="right">操作</th></tr></thead>
    <tbody>
      {#each rules as rule (rule.subjectType + rule.subjectId)}
        <tr>
          <td>
            <div class="cell">
              {#if rule.subjectType === "role"}
                <span class="cell-title">{ROLE_LABELS[rule.subjectId] ?? rule.subjectId}</span><span class="cell-sub mono">{rule.subjectId}</span>
              {:else}
                <span class="cell-title mono">{rule.subjectId}</span><span class="cell-sub">指定用户</span>
              {/if}
            </div>
          </td>
          <td><span class="perm-caps">{#each sortCapabilities(rule.capabilities) as cap (cap)}<Badge>{CAPABILITY_LABELS[cap] ?? cap}</Badge>{/each}</span></td>
          <td class="tnum fg-2 nowrap">{datetime(rule.createdAt)}</td>
          <td><div class="row-actions"><a class="btn ghost" href={manage(rule)}>调整</a></div></td>
        </tr>
      {:else}
        <tr>
          <td class="empty-cell" colspan="4">
            <Empty icon="shield" title="没有额外授权" hint="默认只有主人能使用和管理机器人。到“权限”页可以给成员或群管理员授权。">
              {#snippet action()}<a class="btn" href={manage()}>去授权</a>{/snippet}
            </Empty>
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</div>
