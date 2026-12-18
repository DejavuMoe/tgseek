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
  type DevOp = "idle" | "toggling" | "creating" | "revoking";
  type View =
    | { s: "loading" }
    /** The service has no development mode (an older build). */
    | { s: "unavailable" }
    | { s: "error"; message: string }
    /** `token`: the one just made, shown until the panel goes away. */
    | { s: "ready"; status: PluginDevStatus; token: string | null; op: DevOp };

  let view = $state<View>({ s: "loading" });
  /** Only the newest status request may apply its answer. */
  let counter = 0;

  async function load() {
    const mine = ++counter;
    try {
      const status = await pluginRuntimeApi.dev();
      if (mine !== counter) return;
      devMode.on = status.enabled;
      // The token and the operation on the way belong to the panel, not to the answer.
      view = { s: "ready", status, token: view.s === "ready" ? view.token : null, op: view.s === "ready" ? view.op : "idle" };
    } catch (err) {
      if (mine !== counter) return;
      // A refresh that failed leaves the panel as it was.
      if (view.s === "ready") toast(errorText(err), "danger");
      else if (err instanceof ApiError && (err.status === 404 || err.status === 503)) view = { s: "unavailable" };
      else view = { s: "error", message: errorText(err) };
    }
  }
  void load();

  const uploadUrl = $derived(view.s === "ready" ? location.origin + view.status.uploadPath : "");
  const setOp = (op: DevOp) => { if (view.s === "ready") view = { ...view, op }; };

  async function toggle(next: boolean) {
    if (view.s !== "ready" || view.op !== "idle") return;
    if (next && !(await confirmAction({ title: t("pdev.confirmTitle"), body: t("pdev.confirmBody"), confirmLabel: t("pdev.confirmOn"), danger: true }))) return;
    setOp("toggling");
    try {
      const saved = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", { pluginDevMode: next });
      devMode.on = saved.settings.pluginDevMode === true;
      toast(t(devMode.on ? "pdev.onDone" : "pdev.offDone"));
      await load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      setOp("idle");
    }
  }

  async function createToken() {
    if (view.s !== "ready" || view.op !== "idle") return;
    if (view.status.tokenSet && !(await confirmAction({ title: t("pdev.replaceTitle"), body: t("pdev.replaceBody"), confirmLabel: t("pdev.replace") }))) return;
    setOp("creating");
    try {
      const created = await pluginRuntimeApi.createToken();
      if (view.s === "ready") {
        view = { ...view, token: created.token, status: { enabled: created.enabled, tokenSet: created.tokenSet, tokenCreatedAt: created.tokenCreatedAt, uploadPath: created.uploadPath } };
      }
      toast(t("pdev.tokenDone"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      setOp("idle");
    }
  }

  async function revokeToken() {
    if (view.s !== "ready" || view.op !== "idle") return;
    if (!(await confirmAction({ title: t("pdev.revokeTitle"), body: t("pdev.revokeBody"), confirmLabel: t("pdev.revoke"), danger: true }))) return;
    setOp("revoking");
    try {
      const status = await pluginRuntimeApi.revokeToken();
      if (view.s === "ready") view = { ...view, status, token: null };
      toast(t("pdev.revokeDone"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      setOp("idle");
    }
  }
</script>

{#if view.s !== "unavailable"}
  <Section title={t("pdev.title")} description={t("pdev.desc")}>
    {#if view.s === "error"}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: view.message })}</span>
          <button class="btn sm" type="button" onclick={() => { view = { s: "loading" }; void load(); }}>{t("common.retry")}</button>
        </div>
      </Notice>
    {:else if view.s === "loading"}
      <div class="card card-body"><div class="skeleton"><span></span></div></div>
    {:else if view.s === "ready"}
      {@const status = view.status}
      {@const busy = view.op !== "idle"}
      {@const token = view.token}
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
                <button class="btn sm danger" type="button" disabled={busy} onclick={revokeToken}><Icon name="trash" size={14} />{t("pdev.revoke")}</button>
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
  .dev-body { border-top: var(--hairline) solid var(--border); gap: 14px; }
  .dev-body .hash-box { flex-wrap: wrap; align-items: center; }
  .dev-body .hash-box > .row { flex: 1 1 220px; min-width: 0; }
  .dev-token > .field-hint { flex-basis: 100%; }
  .dev-token-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; font-size: var(--text-sm); color: var(--fg-2); }
  .dev-token-row > .grow { flex: 1 1 200px; overflow-wrap: anywhere; }
  .dev-token-row > .btn { flex-shrink: 0; }
</style>
