<script lang="ts">
  import Icon from "./Icon.svelte";
  import type { GithubPatGuidance } from "../lib/types";

  /**
   * How to get the right GitHub token for the security patrol.
   * Addresses and permission names come from the server (`guidance.github_pat`);
   * addresses are shown as text to copy, never loaded or linked (zero external URLs).
   */
  let { guidance = null, collapsed = false }: { guidance?: GithubPatGuidance | null; collapsed?: boolean } = $props();

  const FALLBACK_PERMISSIONS = ["Dependabot alerts", "Code scanning alerts", "Secret scanning alerts", "Issues"]
    .map((name) => ({ name, access: "Read-only" }));

  let open = $state(!collapsed);

  const permissions = $derived(guidance?.fineGrained.repositoryPermissions ?? FALLBACK_PERMISSIONS);
  const permissionPath = $derived(guidance?.fineGrained.permissionPath ?? "Permissions → Repository permissions");
  const scopes = $derived(guidance?.classic.scopes ?? ["notifications"]);
</script>

<section class="guide" aria-label="GitHub PAT 获取指引">
  <button class="guide-header" type="button" aria-expanded={open} onclick={() => (open = !open)}>
    <Icon name="book" size={15} />
    <span class="guide-title grow">GitHub PAT 获取指引</span>
    <span class="guide-toggle">{open ? "收起" : "展开"}</span>
    <Icon name="chevron" size={14} />
  </button>
  {#if open}
    <ol class="guide-steps">
      <li class="guide-step">
        <span class="guide-num">1</span>
        <div class="guide-body">
          <span class="guide-step-title">公开动态无需 PAT</span>
          <span>只看公开仓库的 Issues / PR 新动态时不需要任何凭据，凭据一项留空即可。</span>
        </div>
      </li>
      <li class="guide-step">
        <span class="guide-num">2</span>
        <div class="guide-body">
          <span class="guide-step-title">安全告警：用 Fine-grained PAT</span>
          {#if guidance}<span>创建地址：<code class="guide-url">{guidance.fineGrained.createUrl}</code></span>{/if}
          <span>
            必须先在 <strong>Repository access</strong> 里选择要巡检的仓库（All repositories 或 Only select repositories）。
            选好仓库之后，页面才会出现 <strong>Repository permissions</strong>。不要在 Account permissions 里找，那里没有这些权限。
          </span>
          <span>然后在 <strong>{permissionPath}</strong> 里，把下面几项设为 <strong>Read-only</strong>：</span>
          <ul class="guide-perms">
            {#each permissions as permission (permission.name)}
              <li>
                <code>{permission.name}</code>
                <span class="guide-access">{permission.access}</span>
                {#if permission.name === "Issues"}<span class="fg-3">仅私有仓库需要</span>{/if}
              </li>
            {/each}
          </ul>
        </div>
      </li>
      <li class="guide-step">
        <span class="guide-num">3</span>
        <div class="guide-body">
          <span class="guide-step-title">未读通知：用 Classic PAT</span>
          <span>
            Fine-grained PAT 读不到通知。要启用“未读通知”检查项，需要使用 <strong>Classic PAT</strong>（Tokens (classic)），
            并勾选 {#each scopes as scope (scope)}<code>{scope}</code>{/each}。
          </span>
          {#if guidance}<span>创建地址：<code class="guide-url">{guidance.classic.createUrl}</code></span>{/if}
        </div>
      </li>
    </ol>
    <p class="guide-foot">
      Token 只在生成时显示一次，生成后直接粘贴保存。
      {#if guidance}官方文档：<code class="guide-url">{guidance.fineGrained.docsUrl}</code>{/if}
    </p>
  {/if}
</section>
