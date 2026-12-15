<script lang="ts">
  import CopyButton from "../../components/CopyButton.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, ApiError, errorText, pluginRuntimeApi } from "../../lib/api";
  import { datetimeFull, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { PluginDevStatus, RuntimeSettingsValues } from "../../lib/types";
  import { confirmAction, devMode, toast } from "../../lib/ui.svelte";

  /**
   * Plugin development mode: while it is on, `tgseek-plugin dev` may upload another build of an installed plugin with
   * the development token, without a new approval, as long as it asks for exactly the approved permissions.
   * The token is shown once, right after it is made; the service keeps only its hash.
   */
  let status = $state<PluginDevStatus | null>(null);
  /** The service has no development mode (an older build). */
  let unavailable = $state(false);
  let loadError = $state("");
  let busy = $state(false);
  /** The token just made: shown until the panel goes away. */
  let token = $state("");

  async function load() {
    loadError = "";
    try {
      status = await pluginRuntimeApi.dev();
      devMode.on = status.enabled;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 503)) unavailable = true;
      else loadError = errorText(err);
    }
  }
  void load();

  const uploadUrl = $derived(status ? location.origin + status.uploadPath : "");

  async function toggle(next: boolean) {
    if (busy || !status) return;
    if (next && !(await confirmAction({ title: t("pdev.confirmTitle"), body: t("pdev.confirmBody"), confirmLabel: t("pdev.confirmOn"), danger: true }))) return;
    busy = true;
    try {
      const saved = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", { pluginDevMode: next });
      devMode.on = saved.settings.pluginDevMode === true;
      toast(t(devMode.on ? "pdev.onDone" : "pdev.offDone"));
      await load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  async function createToken() {
    if (busy || !status) return;
    if (status.tokenSet && !(await confirmAction({ title: t("pdev.replaceTitle"), body: t("pdev.replaceBody"), confirmLabel: t("pdev.replace") }))) return;
    busy = true;
    try {
      const created = await pluginRuntimeApi.createToken();
      token = created.token;
      status = { enabled: created.enabled, tokenSet: created.tokenSet, tokenCreatedAt: created.tokenCreatedAt, uploadPath: created.uploadPath };
      toast(t("pdev.tokenDone"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  async function revokeToken() {
    if (busy || !status) return;
    if (!(await confirmAction({ title: t("pdev.revokeTitle"), body: t("pdev.revokeBody"), confirmLabel: t("pdev.revoke"), danger: true }))) return;
    busy = true;
    try {
      status = await pluginRuntimeApi.revokeToken();
      token = "";
      toast(t("pdev.revokeDone"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }
</script>

{#if !unavailable}
  <Section title={t("pdev.title")} description={t("pdev.desc")}>
    {#if loadError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {:else if !status}
      <div class="card card-body"><div class="skeleton"><span></span></div></div>
    {:else}
      <div class="card dev-mode">
        <div class="settings">
          <Setting title={t("pdev.switch")} description={t("pdev.switchDesc")}>
            <Switch checked={status.enabled} disabled={busy} label={t("pdev.switch")} onchange={toggle} />
          </Setting>
        </div>
        {#if status.enabled || status.tokenSet}
          <div class="card-body form dev-body">
            {#if !status.enabled}<Notice><span>{t("pdev.offNote")}</span></Notice>{/if}
            <div class="hash-box">
              <span class="field-label">{t("pdev.uploadPath")}</span>
              <span class="row"><code class="mono truncate grow" title={uploadUrl}>{uploadUrl}</code><CopyButton value={uploadUrl} text label={t("common.copy")} /></span>
            </div>
            {#if token}
              <div class="hash-box dev-token" role="status">
                <span class="field-label">{t("pdev.token")}</span>
                <span class="row"><code class="mono break-anywhere grow">{token}</code><CopyButton value={token} text label={t("common.copy")} /></span>
                <span class="field-hint warn-fg">{t("pdev.tokenOnce")}</span>
              </div>
            {/if}
            <div class="dev-token-row">
              <span class="grow">
                {#if status.tokenSet && status.tokenCreatedAt}
                  <span title={datetimeFull(status.tokenCreatedAt)}>{t("pdev.tokenCreated", { when: relative(status.tokenCreatedAt) })}</span>
                {:else}
                  {t("pdev.noToken")}
                {/if}
              </span>
              {#if status.tokenSet}
                <button class="btn sm danger-fg" type="button" disabled={busy} onclick={revokeToken}><Icon name="trash" size={14} />{t("pdev.revoke")}</button>
              {/if}
              <button class="btn sm primary" type="button" disabled={busy || !status.enabled} onclick={createToken} title={status.enabled ? undefined : t("pdev.needsOn")}>
                <Icon name="key" size={14} />{status.tokenSet ? t("pdev.replace") : t("pdev.create")}
              </button>
            </div>
            <p class="field-hint">{t("pdev.howTo")}</p>
          </div>
        {/if}
      </div>
    {/if}
  </Section>
{/if}

<style>
  .dev-body { border-top: 1px solid var(--border); gap: 14px; }
  .dev-body .hash-box { flex-wrap: wrap; align-items: center; }
  .dev-body .hash-box > .row { flex: 1 1 220px; min-width: 0; }
  .dev-token > .field-hint { flex-basis: 100%; }
  .dev-token-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; font-size: 13px; color: var(--fg-2); }
  .dev-token-row > .grow { flex: 1 1 200px; overflow-wrap: anywhere; }
  .dev-token-row > .btn { flex-shrink: 0; }
</style>
