<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { count, datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { toast } from "../../lib/ui.svelte";
  import { POOL_COUNT, POOL_POLL, poolCount, poolFeedback, poolFilling, type PoolAction, type PoolAnswer, type PoolLibrary } from "./verify-pool";

  type Library = PoolLibrary;

  let libraries = $state<Library[]>([]);
  let loaded = $state(false);
  let error = $state("");
  /** The request on its way, so its button says what it is doing; null when none is. */
  let pending = $state<PoolAction | null>(null);
  const busy = $derived(pending !== null);
  let language = $state<Library["locale"]>("zh-CN");
  /** What the number field holds: a number, null when cleared (Svelte binds a number input so), never trimmed as text. */
  let amount = $state<number | string | null | undefined>(POOL_COUNT.fallback);

  const modelReady = $derived(libraries[0]?.modelReady !== false);
  const amountValue = $derived(poolCount(amount));
  const amountError = $derived(amountValue === null ? t("vpool.countRange", { min: POOL_COUNT.min, max: POOL_COUNT.max }) : "");
  const languageOptions = [
    { value: "zh-CN", label: t("lang.zh") },
    { value: "en", label: t("lang.en") },
  ];
  const languageName = (locale: string) => (locale === "en" ? t("lang.en") : t("lang.zh"));

  /** Every answer carries the next number: an older one (a slow look while a request ran) never replaces a newer. */
  let counter = 0;
  let shown = 0;
  function apply(mine: number, next: Library[]): boolean {
    if (mine < shown) return false;
    shown = mine;
    libraries = next;
    return true;
  }

  let alive = true;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollUntil = 0;
  /** Whether the card should still look again: mounted, inside the minute, and some library still filling up. */
  const keepPolling = () => alive && Date.now() < pollUntil && poolFilling(libraries, Date.now());
  /** While a library fills up after a request, the card looks again every few seconds, for a minute at most. */
  function poll() {
    clearTimeout(pollTimer);
    pollTimer = undefined;
    if (!keepPolling()) return;
    pollTimer = setTimeout(async () => {
      pollTimer = undefined;
      // Asked again when the timer fires: the minute may be over, or a request or a refresh may have filled it meanwhile.
      if (!keepPolling()) return;
      if (pending) { poll(); return; }
      const mine = ++counter;
      try {
        apply(mine, (await api<{ libraries: Library[] }>("verification/pool")).libraries);
      } catch {
        // A failed look is not shown: the table keeps the last answer, and the refresh button is there.
        return;
      }
      poll();
    }, POOL_POLL.everyMs);
  }
  $effect(() => () => {
    alive = false;
    clearTimeout(pollTimer);
  });

  async function load() {
    error = "";
    const mine = ++counter;
    try {
      const next = (await api<{ libraries: Library[] }>("verification/pool")).libraries;
      if (apply(mine, next) && !loaded && next[0]) language = next[0].locale;
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }

  async function act(action: PoolAction) {
    const count = amountValue;
    if (pending || count === null || !modelReady) return;
    pending = action;
    const before = libraries;
    const locale = language;
    const mine = ++counter;
    try {
      const answer = await api<PoolAnswer>("verification/pool", "POST", { action, count, language: locale });
      apply(mine, answer.libraries);
      const feedback = poolFeedback(action, locale, before, answer);
      toast(t(feedback.key, feedback.values), feedback.tone === "warn" ? "info" : "ok");
      pollUntil = Date.now() + POOL_POLL.forMs;
      poll();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      pending = null;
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
        <!-- The error stays outside the label: it describes the field, it is not part of its name. -->
        <div class="field">
          <label class="field-label" for="vpool-count">{t("vpool.count")}</label>
          <input id="vpool-count" class="input tnum" type="number" min={POOL_COUNT.min} max={POOL_COUNT.max} step="1" inputmode="numeric" readonly={busy}
            aria-invalid={amountError ? "true" : undefined} aria-describedby={amountError ? "vpool-count-error" : undefined} bind:value={amount} />
          {#if amountError}<span class="field-error" id="vpool-count-error" role="alert">{amountError}</span>{/if}
        </div>
        <div class="field end">
          <div class="row-actions">
            <button class="btn" type="button" disabled={busy || !modelReady || !!amountError} aria-busy={pending === "generate" ? "true" : undefined} onclick={() => act("generate")}>
              {#if pending === "generate"}<span class="spin"><Icon name="loader" size={14} /></span>{t("vpool.generating")}{:else}{t("vpool.generate")}{/if}
            </button>
            <button class="btn" type="button" disabled={busy || !modelReady || !!amountError} aria-busy={pending === "rotate" ? "true" : undefined} onclick={() => act("rotate")}>
              {#if pending === "rotate"}<span class="spin"><Icon name="loader" size={14} /></span>{t("vpool.rotating")}{:else}{t("vpool.rotate")}{/if}
            </button>
          </div>
        </div>
      </div>
      <p class="field-hint">{t("vpool.hint")}</p>
    </div>
  {/if}
</div>
