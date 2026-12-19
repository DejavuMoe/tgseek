<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { count, datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { toast } from "../../lib/ui.svelte";

  /** One language of the join-verification question library: counts and ages, never a question. */
  interface Library {
    locale: "zh-CN" | "en";
    size: number;
    target: number;
    modelReady: boolean;
    pausedUntil: number;
    oldestAt?: number;
    newestAt?: number;
  }

  const COUNT = { min: 1, max: 50, fallback: 10 };
  let libraries = $state<Library[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let busy = $state(false);
  let language = $state<Library["locale"]>("zh-CN");
  let amount = $state(String(COUNT.fallback));

  const modelReady = $derived(libraries[0]?.modelReady !== false);
  const amountValue = $derived(Number(amount.trim()));
  const amountError = $derived(
    amount.trim() !== "" && Number.isInteger(amountValue) && amountValue >= COUNT.min && amountValue <= COUNT.max
      ? ""
      : t("vpool.countRange", { min: COUNT.min, max: COUNT.max }),
  );
  const languageOptions = [
    { value: "zh-CN", label: t("lang.zh") },
    { value: "en", label: t("lang.en") },
  ];
  const languageName = (locale: string) => (locale === "en" ? t("lang.en") : t("lang.zh"));

  async function load() {
    error = "";
    try {
      libraries = (await api<{ libraries: Library[] }>("verification/pool")).libraries;
      if (libraries[0]) language = libraries[0].locale;
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }

  async function act(action: "generate" | "rotate") {
    if (busy || amountError) return;
    busy = true;
    try {
      libraries = (await api<{ libraries: Library[] }>("verification/pool", "POST", { action, count: amountValue, language })).libraries;
      toast(t(action === "generate" ? "vpool.generated" : "vpool.rotated", { count: amountValue }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  void load();
</script>

<div class="card">
  <div class="card-header">
    <div class="cell grow">
      <h3>{t("vpool.title")}</h3>
      <span class="cell-sub">{t("vpool.desc")}</span>
    </div>
    <button class="btn ghost sm" type="button" disabled={busy} onclick={load}>{t("common.refresh")}</button>
  </div>
  {#if error}
    <div class="card-body"><Notice tone="danger">{t("common.loadFailedWith", { error })}</Notice></div>
  {:else if !loaded}
    <p class="card-body fg-2" role="status">{t("common.loading")}</p>
  {:else}
    {#if !modelReady}
      <div class="card-body"><Notice tone="warn">{t("vpool.noModel")}</Notice></div>
    {/if}
    <div class="table-scroll">
      <table class="table">
        <thead>
          <tr>
            <th>{t("vpool.col.language")}</th>
            <th class="cell-nowrap num">{t("vpool.col.size")}</th>
            <th class="cell-nowrap">{t("vpool.col.written")}</th>
            <th class="cell-nowrap">{t("vpool.col.state")}</th>
          </tr>
        </thead>
        <tbody>
          {#each libraries as library (library.locale)}
            <tr>
              <td class="cell-primary"><span class="cell-title">{languageName(library.locale)}</span></td>
              <td class="num tnum">{t("vpool.sizeOf", { size: count(library.size), target: count(library.target) })}</td>
              <td class="cell-nowrap">
                {#if library.oldestAt && library.newestAt}
                  {t("vpool.writtenRange", { oldest: datetime(library.oldestAt), newest: datetime(library.newestAt) })}
                {:else}
                  <span class="fg-2">—</span>
                {/if}
              </td>
              <td class="cell-nowrap">
                {#if library.pausedUntil > Date.now()}
                  <Badge tone="warn">{t("vpool.pausedUntil", { time: datetime(library.pausedUntil) })}</Badge>
                {:else if !library.modelReady}
                  <Badge tone="warn" title={t("vpool.builtInTip")}>{t("vpool.builtIn")}</Badge>
                {:else if library.size < library.target}
                  <Badge tone="accent">{t("vpool.filling")}</Badge>
                {:else}
                  <Badge tone="ok">{t("vpool.ready")}</Badge>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <div class="card-body form">
      <div class="form-grid three">
        <div class="field">
          <span class="field-label">{t("vpool.language")}</span>
          <Select label={t("vpool.language")} value={language} disabled={busy} onchange={(next) => (language = next as Library["locale"])} options={languageOptions} />
        </div>
        <label class="field">
          <span class="field-label">{t("vpool.count")}</span>
          <input class="input tnum" type="number" min={COUNT.min} max={COUNT.max} step="1" inputmode="numeric" readonly={busy}
            aria-invalid={amountError ? "true" : undefined} bind:value={amount} />
          {#if amountError}<span class="field-error" role="alert">{amountError}</span>{/if}
        </label>
        <div class="field end">
          <div class="row-actions">
            <button class="btn" type="button" disabled={busy || !modelReady || !!amountError} onclick={() => act("generate")}>{t("vpool.generate")}</button>
            <button class="btn" type="button" disabled={busy || !modelReady || !!amountError} onclick={() => act("rotate")}>{t("vpool.rotate")}</button>
          </div>
        </div>
      </div>
      <p class="field-hint">{t("vpool.hint")}</p>
    </div>
  {/if}
</div>
