<script lang="ts">
  import { untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import { t } from "../lib/i18n.svelte";
  import type { GithubPatGuidance } from "../lib/types";

  /**
   * How to get the right GitHub token for the security patrol.
   * Addresses and permission names come from the server (`guidance.github_pat`);
   * addresses are shown as text to copy, never loaded or linked (zero external URLs).
   */
  let { guidance = null, collapsed = false }: { guidance?: GithubPatGuidance | null; collapsed?: boolean } = $props();

  const FALLBACK_PERMISSIONS = ["Dependabot alerts", "Code scanning alerts", "Secret scanning alerts", "Issues"]
    .map((name) => ({ name, access: "Read-only" }));

  // `collapsed` only says how the guide starts; the reader opens and closes it from there.
  let open = $state(untrack(() => !collapsed));

  const permissions = $derived(guidance?.fineGrained.repositoryPermissions ?? FALLBACK_PERMISSIONS);
  const permissionPath = $derived(guidance?.fineGrained.permissionPath ?? "Permissions → Repository permissions");
  const scopes = $derived(guidance?.classic.scopes ?? ["notifications"]);
</script>

<section class="guide" aria-label={t("gh.title")}>
  <button class="guide-header" type="button" aria-expanded={open} onclick={() => (open = !open)}>
    <Icon name="book" />
    <span class="guide-title grow">{t("gh.title")}</span>
    <span class="guide-toggle">{open ? t("gh.collapse") : t("gh.expand")}</span>
    <Icon name="chevron" size={14} />
  </button>
  {#if open}
    <ol class="guide-steps">
      <li class="guide-step">
        <span class="guide-num">1</span>
        <div class="guide-body">
          <span class="guide-step-title">{t("gh.s1.title")}</span>
          <span>{t("gh.s1.body")}</span>
        </div>
      </li>
      <li class="guide-step">
        <span class="guide-num">2</span>
        <div class="guide-body">
          <span class="guide-step-title">{t("gh.s2.title")}</span>
          {#if guidance}<span>{t("gh.createAt")}<code class="guide-url">{guidance.fineGrained.createUrl}</code></span>{/if}
          <span>{t("gh.s2.access")}</span>
          <span>{t("gh.s2.perms", { path: permissionPath })}</span>
          <ul class="guide-perms">
            {#each permissions as permission (permission.name)}
              <li>
                <code>{permission.name}</code>
                <span class="guide-access">{permission.access}</span>
                {#if permission.name === "Issues"}<span class="fg-2">{t("gh.s2.privateOnly")}</span>{/if}
              </li>
            {/each}
          </ul>
        </div>
      </li>
      <li class="guide-step">
        <span class="guide-num">3</span>
        <div class="guide-body">
          <span class="guide-step-title">{t("gh.s3.title")}</span>
          <span>{t("gh.s3.body")} {#each scopes as scope (scope)}<code>{scope}</code>{/each}</span>
          {#if guidance}<span>{t("gh.createAt")}<code class="guide-url">{guidance.classic.createUrl}</code></span>{/if}
        </div>
      </li>
    </ol>
    <p class="guide-foot">
      {t("gh.foot")}
      {#if guidance}{t("gh.docs")}<code class="guide-url">{guidance.fineGrained.docsUrl}</code>{/if}
    </p>
  {/if}
</section>
