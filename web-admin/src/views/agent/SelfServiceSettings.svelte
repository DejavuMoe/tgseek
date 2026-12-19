<script lang="ts">
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { t } from "../../lib/i18n.svelte";
  import type { ConversationView } from "../../lib/types";

  let {
    view, busy, selfMuteMaxSec = $bindable(), selfKick = $bindable(), selfDeleteMaxMin = $bindable(), selfRemind = $bindable(), allowModRequests = $bindable(),
    allowMemberMusic = $bindable(), allowMemberVideo = $bindable(),
  }: {
    view: ConversationView; busy: boolean; selfMuteMaxSec: number; selfKick: boolean; selfDeleteMaxMin: number; selfRemind: boolean;
    /** AD-6: members may ask the group's moderators for a moderation action. */
    allowModRequests: boolean;
    /** v0.6.26 (decision 4A): members who may talk to the bot here may generate music or video; off leaves it to owners. */
    allowMemberMusic: boolean; allowMemberVideo: boolean;
  } = $props();

  /** Limits offered for a member's own mute, in seconds; at most `SELF_MUTE_LIMIT_SEC` in src/db/repo/settings.ts. */
  const SELF_MUTE_PRESETS = [600, 3600, 86_400] as const;
  /** Limits offered for a member's own message deletion, in minutes; at most `SELF_DELETE_LIMIT_MIN` in src/db/repo/settings.ts. */
  const SELF_DELETE_PRESETS = [10, 60, 1440, 2880] as const;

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
</script>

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
    <!-- Not something a member does to themselves: a request to the moderators, who decide by button. -->
    <Setting title={t("conv.modRequests")} description={t("conv.modRequestsHint")}>
      <Switch checked={allowModRequests} disabled={busy} label={t("conv.modRequests")} onchange={(v) => (allowModRequests = v)} />
    </Setting>
  </div>
</div>
<!-- Not self-service either: what members may have the bot generate. Both are for owners only until switched on here. -->
<div class="form-section">
  <h3 class="form-section-title">{t("conv.media.title")}</h3>
  <p class="field-hint">{t("conv.media.desc")}</p>
  <div class="settings">
    <Setting title={t("conv.memberMusic")} description={t("conv.memberMusicHint")}>
      <Switch checked={allowMemberMusic} disabled={busy} label={t("conv.memberMusic")} onchange={(v) => (allowMemberMusic = v)} />
    </Setting>
    <Setting title={t("conv.memberVideo")} description={t("conv.memberVideoHint")}>
      <Switch checked={allowMemberVideo} disabled={busy} label={t("conv.memberVideo")} onchange={(v) => (allowMemberVideo = v)} />
    </Setting>
  </div>
</div>
