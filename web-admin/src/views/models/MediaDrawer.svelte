<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { RuntimeSettingsValues, VideoReadMode } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { MEDIA_BOUNDS, MEDIA_DAILY_LIMITS, mediaNumberOk, mediaPatch, VIDEO_READ_MODES, type MediaNumberKey, type MediaSettings } from "./media";

  let { current, ownersExempt, onclose, onsaved }: {
    current: MediaSettings;
    /** `budgetOwnersExempt`: owners are not held to the daily limits either. */
    ownersExempt: boolean;
    onclose: () => void; onsaved: (values: Partial<RuntimeSettingsValues>) => void;
  } = $props();

  let mode = $state<VideoReadMode>(current.openaiVideoReadMode);
  /** A cleared number input binds null: the field then shows its error. */
  let numbers = $state<Record<MediaNumberKey, number | null>>({
    mediaConcurrency: current.mediaConcurrency,
    mediaDailyLimitImage: current.mediaDailyLimitImage, mediaDailyLimitMusic: current.mediaDailyLimitMusic, mediaDailyLimitVideo: current.mediaDailyLimitVideo,
  });
  let busy = $state(false);
  let error = $state("");

  const modes = $derived(VIDEO_READ_MODES.map((item) => ({ value: item.value as VideoReadMode, label: t(item.label), hint: t(item.hint) })));
  const problem = (key: MediaNumberKey) => (mediaNumberOk(key, numbers[key]) ? "" : t("media.intInvalid", MEDIA_BOUNDS[key]));
  const invalid = $derived((Object.keys(MEDIA_BOUNDS) as MediaNumberKey[]).some((key) => problem(key)));
  const patch = $derived(mediaPatch(current, mode, numbers));
  /** A cleared field is an edit too, so the drawer asks before it drops one. */
  const dirty = $derived(mode !== current.openaiVideoReadMode || (Object.keys(MEDIA_BOUNDS) as MediaNumberKey[]).some((key) => numbers[key] !== current[key]));

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || invalid) return;
    if (!dirty) { onclose(); return; }
    busy = true;
    error = "";
    try {
      const saved = await api<{ settings: Partial<RuntimeSettingsValues> }>("settings", "PUT", patch);
      toast(t("media.saved"));
      onsaved(saved.settings);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("media.title")} subtitle={t("media.sub")} {dirty} {busy} {onclose}>
  <form id="media-form" class="form" onsubmit={save} novalidate>
    <Field label={t("media.video")} hint={t("media.videoHint")}>
      <Select label={t("media.video")} options={modes} bind:value={mode} />
    </Field>
    <div class="form-section">
      <h3 class="form-section-title">{t("media.limits")}</h3>
      <p class="field-hint">{t("media.limitsHint")} {ownersExempt ? t("media.ownersExempt") : t("media.ownersLimited")}</p>
      <div class="form-grid three">
        {#each MEDIA_DAILY_LIMITS as limit (limit.key)}
          <Field label={t(limit.label)} error={problem(limit.key)}>
            <input class="input tnum" type="number" min={MEDIA_BOUNDS[limit.key].min} max={MEDIA_BOUNDS[limit.key].max} step="1" inputmode="numeric" bind:value={numbers[limit.key]} aria-invalid={Boolean(problem(limit.key))} required />
          </Field>
        {/each}
      </div>
      <div class="form-grid">
        <Field label={t("media.concurrency")} hint={t("media.concurrencyHint", MEDIA_BOUNDS.mediaConcurrency)} error={problem("mediaConcurrency")}>
          <input class="input tnum" type="number" min={MEDIA_BOUNDS.mediaConcurrency.min} max={MEDIA_BOUNDS.mediaConcurrency.max} step="1" inputmode="numeric" bind:value={numbers.mediaConcurrency} aria-invalid={Boolean(problem("mediaConcurrency"))} required />
        </Field>
      </div>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="media-form" disabled={busy || invalid}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
