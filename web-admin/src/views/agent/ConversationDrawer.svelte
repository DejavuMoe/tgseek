<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { LANGS, t } from "../../lib/i18n.svelte";
  import type { ConversationView, Engagement, Locale, ModelRef, ProvidersResponse, StreamingMode } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /**
   * How the bot behaves in one conversation: when it joins in (groups only), the language of its own notices,
   * whether answers show while they are written, and whether members of a group may ask to be muted themselves.
   * Only the fields that changed are sent.
   */
  let { scopeKey, onclose, onsaved }: { scopeKey: string; onclose: () => void; onsaved: () => void } = $props();

  /** Same bounds as `FOLLOWUP_WINDOW_MIN_SEC` / `FOLLOWUP_WINDOW_MAX_SEC` in src/db/repo/settings.ts. */
  const WINDOW = { min: 30, max: 900 } as const;
  /** The locale select's value for "follow the default" (null in the service). */
  const FOLLOW = "default";
  /** The model select's value for "the chat slot's model" (null in the service). */
  const FOLLOW_SLOT = "";
  /** Limits offered for a member's own mute, in seconds; at most `SELF_MUTE_LIMIT_SEC` in src/db/repo/settings.ts. */
  const SELF_MUTE_PRESETS = [600, 3600, 86_400] as const;
  /** Limits offered for a member's own message deletion, in minutes; at most `SELF_DELETE_LIMIT_MIN` in src/db/repo/settings.ts. */
  const SELF_DELETE_PRESETS = [10, 60, 1440, 2880] as const;

  let view = $state<ConversationView | null>(null);
  let engagement = $state<Engagement>("followup");
  /** A cleared number input binds null; the field then shows its error and Save stays off. */
  let windowSec = $state<number | null>(180);
  let locale = $state<Locale | typeof FOLLOW>(FOLLOW);
  let streaming = $state<StreamingMode>("auto");
  let selfMuteMaxSec = $state(0);
  let selfKick = $state(false);
  let selfDeleteMaxMin = $state(0);
  let selfRemind = $state(false);
  /** The model this conversation answers with: `provider/model` (the provider id never holds a slash), or FOLLOW_SLOT. */
  let modelChoice = $state<string>(FOLLOW_SLOT);
  /** Models of the enabled providers, for the model choice. */
  let catalog = $state<ModelRef[]>([]);
  let loadError = $state("");
  let busy = $state(false);
  let error = $state("");

  const isGroup = $derived(view?.chatType === "group");
  const langName = (id: Locale) => LANGS.find((lang) => lang.id === id)?.label ?? id;

  function apply(next: ConversationView) {
    view = next;
    engagement = next.engagement;
    windowSec = next.followupWindowSec;
    locale = next.locale ?? FOLLOW;
    streaming = next.streaming;
    selfMuteMaxSec = next.selfMuteMaxSec;
    selfKick = next.selfKick;
    selfDeleteMaxMin = next.selfDeleteMaxMin;
    selfRemind = next.selfRemind;
    modelChoice = next.modelOverride ? refValue(next.modelOverride) : FOLLOW_SLOT;
  }
  const refValue = (ref: ModelRef) => ref.providerId + "/" + ref.modelId;
  function refOf(value: string): ModelRef | null {
    const index = value.indexOf("/");
    return value && index > 0 ? { providerId: value.slice(0, index), modelId: value.slice(index + 1) } : null;
  }
  /** The configured models, plus the stored override when its provider or model was removed since (so it stays visible and can be cleared). */
  const modelOptions = $derived.by(() => {
    const refs = [...catalog];
    if (view?.modelOverride && !refs.some((ref) => refValue(ref) === refValue(view!.modelOverride!))) refs.push(view.modelOverride);
    return [
      { value: FOLLOW_SLOT, label: t("conv.model.follow"), hint: t("conv.model.followHint") },
      ...refs.map((ref) => ({ value: refValue(ref), label: ref.modelId, hint: ref.providerId })),
    ];
  });
  const selfDeleteLabel = (min: number) =>
    min === 10 ? t("conv.selfDelete.10m") : min === 60 ? t("conv.selfDelete.1h") : min === 1440 ? t("conv.selfDelete.1d") : min === 2880 ? t("conv.selfDelete.2d") : t("conv.selfDelete.custom", { min });
  const selfDeleteOptions = $derived([
    { value: 0, label: t("conv.selfDelete.off"), hint: t("conv.selfDelete.offHint") },
    ...[...new Set([...SELF_DELETE_PRESETS, ...(view && view.selfDeleteMaxMin > 0 ? [view.selfDeleteMaxMin] : [])])]
      .sort((a, b) => a - b)
      .map((min) => ({ value: min, label: selfDeleteLabel(min) })),
  ]);

  const selfMuteLabel = (sec: number) =>
    sec === 600 ? t("conv.selfMute.10m") : sec === 3600 ? t("conv.selfMute.1h") : sec === 86_400 ? t("conv.selfMute.1d") : t("conv.selfMute.custom", { sec });
  /** The presets, plus the stored limit when a moderator set another one in the chat. */
  const selfMuteOptions = $derived([
    { value: 0, label: t("conv.selfMute.off"), hint: t("conv.selfMute.offHint") },
    ...[...new Set([...SELF_MUTE_PRESETS, ...(view && view.selfMuteMaxSec > 0 ? [view.selfMuteMaxSec] : [])])]
      .sort((a, b) => a - b)
      .map((sec) => ({ value: sec, label: selfMuteLabel(sec) })),
  ]);

  const windowError = $derived(
    typeof windowSec === "number" && Number.isInteger(windowSec) && windowSec >= WINDOW.min && windowSec <= WINDOW.max ? "" : t("conv.windowInvalid"),
  );
  /** Only what the operator changed; engagement fields only for a group. */
  const patch = $derived.by(() => {
    const out: Partial<Pick<ConversationView, "engagement" | "followupWindowSec" | "locale" | "streaming" | "selfMuteMaxSec" | "selfKick" | "selfDeleteMaxMin" | "selfRemind" | "modelOverride">> = {};
    if (!view) return out;
    if (isGroup && engagement !== view.engagement) out.engagement = engagement;
    if (isGroup && windowSec !== view.followupWindowSec && !windowError) out.followupWindowSec = windowSec!;
    const nextLocale = locale === FOLLOW ? null : locale;
    if (nextLocale !== view.locale) out.locale = nextLocale;
    if (streaming !== view.streaming) out.streaming = streaming;
    if (isGroup && selfMuteMaxSec !== view.selfMuteMaxSec) out.selfMuteMaxSec = selfMuteMaxSec;
    if (isGroup && selfKick !== view.selfKick) out.selfKick = selfKick;
    if (isGroup && selfDeleteMaxMin !== view.selfDeleteMaxMin) out.selfDeleteMaxMin = selfDeleteMaxMin;
    if (isGroup && selfRemind !== view.selfRemind) out.selfRemind = selfRemind;
    if (modelChoice !== (view.modelOverride ? refValue(view.modelOverride) : FOLLOW_SLOT)) out.modelOverride = refOf(modelChoice);
    return out;
  });
  /** An invalid window counts as an edit, so the drawer still asks before dropping it. */
  const invalid = $derived(isGroup && engagement === "followup" && Boolean(windowError));
  const dirty = $derived(Object.keys(patch).length > 0 || (isGroup && windowSec !== view?.followupWindowSec));

  async function load() {
    loadError = "";
    try {
      apply(await api<ConversationView>("chats/" + enc(scopeKey) + "/conversation"));
    } catch (err) {
      loadError = errorText(err);
    }
  }
  void load();
  // The model choice is optional: without the list the override can still be kept or cleared.
  void api<ProvidersResponse>("providers").then(
    (data) => { catalog = data.providers.filter((p) => p.enabled).flatMap((p) => p.models.filter((m) => m.enabled).map((m) => ({ providerId: p.id, modelId: m.modelId }))); },
    () => {},
  );

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !view || !dirty || invalid) return;
    busy = true;
    error = "";
    try {
      apply(await api<ConversationView>("chats/" + enc(scopeKey) + "/conversation", "PUT", patch));
      toast(t("conv.saved"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("conv.title")} subtitle={t("conv.sub")} {dirty} {busy} {onclose}>
  <form id="conv-form" class="form" onsubmit={save} novalidate>
    {#if loadError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {:else if !view}
      <p class="fg-3" role="status">{t("common.loading")}</p>
    {:else}
      {#if isGroup}
        <Field label={t("conv.engagement")}>
          <Select label={t("conv.engagement")} bind:value={engagement} disabled={busy}
            options={[
              { value: "followup", label: t("conv.engagement.followup"), hint: t("conv.engagement.followupHint") },
              { value: "strict", label: t("conv.engagement.strict"), hint: t("conv.engagement.strictHint") },
            ]} />
        </Field>
        {#if engagement === "followup"}
          <Field label={t("conv.window")} hint={t("conv.windowHint")} error={windowError}>
            <input class="input tnum" type="number" min={WINDOW.min} max={WINDOW.max} step="1" inputmode="numeric" readonly={busy}
              bind:value={windowSec} aria-invalid={Boolean(windowError)} required />
          </Field>
        {/if}
      {:else}
        <p class="fg-3">{t("conv.groupsOnly")}</p>
      {/if}
      <Field label={t("conv.locale")} hint={t("conv.localeHint")}>
        <Select label={t("conv.locale")} bind:value={locale} disabled={busy}
          options={[
            { value: FOLLOW, label: t("conv.localeDefault", { lang: langName(view.defaultLocale) }) },
            ...LANGS.map((lang) => ({ value: lang.id, label: lang.label })),
          ]} />
      </Field>
      <Field label={t("conv.streaming")}>
        <Select label={t("conv.streaming")} bind:value={streaming} disabled={busy}
          options={[
            { value: "auto", label: t("conv.streaming.auto"), hint: t("conv.streaming.autoHint") },
            { value: "off", label: t("conv.streaming.off"), hint: t("conv.streaming.offHint") },
          ]} />
      </Field>
      <Field label={t("conv.model")} hint={t("conv.modelHint")}>
        <Select label={t("conv.model")} bind:value={modelChoice} disabled={busy} options={modelOptions} />
      </Field>
      {#if isGroup}
        <div class="form-section">
          <h3 class="form-section-title">{t("conv.self.title")}</h3>
          <p class="field-hint">{t("conv.self.desc")}</p>
          <div class="settings">
            <Setting title={t("conv.selfMute")} description={t("conv.selfMuteHint")}>
              <Select label={t("conv.selfMute")} bind:value={selfMuteMaxSec} disabled={busy} options={selfMuteOptions} />
            </Setting>
            <Setting title={t("conv.selfKick")} description={t("conv.selfKickHint")}>
              <Switch checked={selfKick} disabled={busy} label={t("conv.selfKick")} onchange={(v) => (selfKick = v)} />
            </Setting>
            <Setting title={t("conv.selfDelete")} description={t("conv.selfDeleteHint")}>
              <Select label={t("conv.selfDelete")} bind:value={selfDeleteMaxMin} disabled={busy} options={selfDeleteOptions} />
            </Setting>
            <Setting title={t("conv.selfRemind")} description={t("conv.selfRemindHint")}>
              <Switch checked={selfRemind} disabled={busy} label={t("conv.selfRemind")} onchange={(v) => (selfRemind = v)} />
            </Setting>
          </div>
        </div>
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="conv-form" disabled={busy || !view || !dirty || invalid}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
