<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { LANGS, t } from "../../lib/i18n.svelte";
  import type { ConversationView, Engagement, Locale, StreamingMode } from "../../lib/types";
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
  /** Limits offered for a member's own mute, in seconds; at most `SELF_MUTE_LIMIT_SEC` in src/db/repo/settings.ts. */
  const SELF_MUTE_PRESETS = [600, 3600, 86_400] as const;

  let view = $state<ConversationView | null>(null);
  let engagement = $state<Engagement>("followup");
  /** A cleared number input binds null; the field then shows its error and Save stays off. */
  let windowSec = $state<number | null>(180);
  let locale = $state<Locale | typeof FOLLOW>(FOLLOW);
  let streaming = $state<StreamingMode>("auto");
  let selfMuteMaxSec = $state(0);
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
  }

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
    const out: Partial<Pick<ConversationView, "engagement" | "followupWindowSec" | "locale" | "streaming" | "selfMuteMaxSec">> = {};
    if (!view) return out;
    if (isGroup && engagement !== view.engagement) out.engagement = engagement;
    if (isGroup && windowSec !== view.followupWindowSec && !windowError) out.followupWindowSec = windowSec!;
    const nextLocale = locale === FOLLOW ? null : locale;
    if (nextLocale !== view.locale) out.locale = nextLocale;
    if (streaming !== view.streaming) out.streaming = streaming;
    if (isGroup && selfMuteMaxSec !== view.selfMuteMaxSec) out.selfMuteMaxSec = selfMuteMaxSec;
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
      {#if isGroup}
        <Field label={t("conv.selfMute")} hint={t("conv.selfMuteHint")}>
          <Select label={t("conv.selfMute")} bind:value={selfMuteMaxSec} disabled={busy} options={selfMuteOptions} />
        </Field>
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="conv-form" disabled={busy || !view || !dirty || invalid}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
