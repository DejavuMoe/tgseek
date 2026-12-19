<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import SelfServiceSettings from "./SelfServiceSettings.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { sentences } from "../../lib/format";
  import { LANGS, t } from "../../lib/i18n.svelte";
  import type { BusyMode, ConversationView, Engagement, Locale, ModelRef, ProvidersResponse, ReasoningEffort, StreamingMode, VoiceReplyMode } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { fitsSlot } from "../labels";

  /**
   * How the bot behaves in one conversation: when it joins in (groups only), the language of its own notices,
   * whether answers show while they are written, what members of a group may ask for themselves, and whether they
   * may generate music or video there.
   * Only the fields that changed are sent.
   */
  /** `scopeLabel`: the conversation as the operator knows it, named under the title (DEF-13). */
  let { scopeKey, scopeLabel = "", onclose, onsaved }: { scopeKey: string; scopeLabel?: string; onclose: () => void; onsaved: () => void } = $props();

  /** Same bounds as `FOLLOWUP_WINDOW_MIN_SEC` / `FOLLOWUP_WINDOW_MAX_SEC` in src/db/repo/settings.ts. */
  const WINDOW = { min: 30, max: 900 } as const;
  /** The locale select's value for "follow the default" (null in the service). */
  const FOLLOW = "default";
  /** The model select's value for "the chat slot's model" (null in the service). */
  const FOLLOW_SLOT = "";
  let view = $state<ConversationView | null>(null);
  let engagement = $state<Engagement>("followup");
  /** A cleared number input binds null; the field then shows its error and Save stays off. */
  let windowSec = $state<number | null>(180);
  let locale = $state<Locale | typeof FOLLOW>(FOLLOW);
  let streaming = $state<StreamingMode>("auto");
  let whileBusy = $state<BusyMode>("queue");
  let voiceReply = $state<VoiceReplyMode>("off");
  let selfMuteMaxSec = $state(0);
  let selfKick = $state(false);
  let selfDeleteMaxMin = $state(0);
  let selfRemind = $state(false);
  let allowModRequests = $state(false);
  let allowMemberMusic = $state(false);
  let allowMemberVideo = $state(false);
  /** The model this conversation answers with: `provider/model` (the provider id never holds a slash), or FOLLOW_SLOT. */
  let modelChoice = $state<string>(FOLLOW_SLOT);
  let effort = $state<ReasoningEffort | "">("");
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
    whileBusy = next.whileBusy;
    voiceReply = next.voiceReply;
    selfMuteMaxSec = next.selfMuteMaxSec;
    selfKick = next.selfKick;
    selfDeleteMaxMin = next.selfDeleteMaxMin;
    selfRemind = next.selfRemind;
    allowModRequests = next.allowModRequests === true;
    allowMemberMusic = next.allowMemberMusic === true;
    allowMemberVideo = next.allowMemberVideo === true;
    effort = next.reasoningEffort ?? "";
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
  const windowError = $derived(
    typeof windowSec === "number" && Number.isInteger(windowSec) && windowSec >= WINDOW.min && windowSec <= WINDOW.max ? "" : t("conv.windowInvalid"),
  );
  /** Only what the operator changed; engagement fields only for a group. */
  const patch = $derived.by(() => {
    const out: Partial<Pick<ConversationView, "engagement" | "followupWindowSec" | "locale" | "streaming" | "whileBusy" | "voiceReply" | "selfMuteMaxSec" | "selfKick" | "selfDeleteMaxMin" | "selfRemind" | "allowModRequests" | "allowMemberMusic" | "allowMemberVideo" | "modelOverride" | "reasoningEffort">> = {};
    if (!view) return out;
    if (isGroup && engagement !== view.engagement) out.engagement = engagement;
    if (isGroup && windowSec !== view.followupWindowSec && !windowError) out.followupWindowSec = windowSec!;
    const nextLocale = locale === FOLLOW ? null : locale;
    if (nextLocale !== view.locale) out.locale = nextLocale;
    if (streaming !== view.streaming) out.streaming = streaming;
    if (whileBusy !== view.whileBusy) out.whileBusy = whileBusy;
    if (voiceReply !== view.voiceReply) out.voiceReply = voiceReply;
    if (isGroup && selfMuteMaxSec !== view.selfMuteMaxSec) out.selfMuteMaxSec = selfMuteMaxSec;
    if (isGroup && selfKick !== view.selfKick) out.selfKick = selfKick;
    if (isGroup && selfDeleteMaxMin !== view.selfDeleteMaxMin) out.selfDeleteMaxMin = selfDeleteMaxMin;
    if (isGroup && selfRemind !== view.selfRemind) out.selfRemind = selfRemind;
    if (isGroup && allowModRequests !== (view.allowModRequests === true)) out.allowModRequests = allowModRequests;
    if (isGroup && allowMemberMusic !== (view.allowMemberMusic === true)) out.allowMemberMusic = allowMemberMusic;
    if (isGroup && allowMemberVideo !== (view.allowMemberVideo === true)) out.allowMemberVideo = allowMemberVideo;
    if (view.reasoningEffort !== undefined && (effort || null) !== view.reasoningEffort) out.reasoningEffort = effort || null;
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
    (data) => { catalog = data.providers.filter((p) => p.enabled).flatMap((p) => p.models.filter((m) => m.enabled && fitsSlot(m, "chat")).map((m) => ({ providerId: p.id, modelId: m.modelId }))); },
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

<Drawer title={t("conv.title")} subtitle={sentences(scopeLabel ? t("chat.subject", { name: scopeLabel }) : "", t("conv.sub"))} {dirty} {busy} {onclose}>
  <form id="conv-form" class="form" onsubmit={save} novalidate>
    {#if loadError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {:else if !view}
      <p class="fg-2" role="status">{t("common.loading")}</p>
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
        <p class="fg-2">{t("conv.groupsOnly")}</p>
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
      <Field label={t("conv.busy")} hint={t("conv.busyHint")}>
        <Select label={t("conv.busy")} bind:value={whileBusy} disabled={busy}
          options={[
            { value: "queue", label: t("conv.busy.queue"), hint: t("conv.busy.queueHint") },
            { value: "steer", label: t("conv.busy.steer"), hint: t("conv.busy.steerHint") },
          ]} />
      </Field>
      <Field label={t("conv.voice")} hint={t("conv.voiceHint")}>
        <Select label={t("conv.voice")} bind:value={voiceReply} disabled={busy}
          options={[
            { value: "off", label: t("conv.voice.off"), hint: t("conv.voice.offHint") },
            { value: "voice", label: t("conv.voice.voice"), hint: t("conv.voice.voiceHint") },
            { value: "always", label: t("conv.voice.always"), hint: t("conv.voice.alwaysHint") },
          ]} />
      </Field>
      <Field label={t("conv.model")} hint={t("conv.modelHint")}>
        <Select label={t("conv.model")} bind:value={modelChoice} disabled={busy} options={modelOptions} />
      </Field>
      {#if view.reasoningEffort !== undefined}
        <Field label={t("conv.effort")} hint={t("conv.effortHint")}>
          <Select label={t("conv.effort")} bind:value={effort} disabled={busy} options={[
            { value: "", label: t("conv.effort.default") },
            { value: "off", label: t("sdrawer.effort.off") },
            { value: "low", label: t("sdrawer.effort.low") },
            { value: "medium", label: t("sdrawer.effort.medium") },
            { value: "high", label: t("sdrawer.effort.high") },
          ]} />
        </Field>
      {/if}
      {#if isGroup}
        <SelfServiceSettings {view} {busy} bind:selfMuteMaxSec bind:selfKick bind:selfDeleteMaxMin bind:selfRemind bind:allowModRequests bind:allowMemberMusic bind:allowMemberVideo />
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="conv-form" disabled={busy || !view || !dirty || invalid}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
