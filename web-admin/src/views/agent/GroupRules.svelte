<script lang="ts">
  import { untrack } from "svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Key } from "../../lib/i18n/index";
  import type { GroupRules, GroupRulesView, ModerationRecord } from "../../lib/types";
  import { markUnsaved, toast } from "../../lib/ui.svelte";

  /** A group's rules that need no model (DU-92) and what they did there. */
  let { scopeKey, locked = $bindable(false) }: { scopeKey: string; locked: boolean } = $props();
  // Mounted anew for each group (`{#key scopeKey}` in RbacTab), so the path never changes.
  const path = "chats/" + enc(untrack(() => scopeKey)) + "/rules";

  const LOCKS = ["links", "forwards", "stickers", "media", "botCommands"] as const;
  const SERVICE_KINDS = ["joined", "left", "pinned", "chat_changed", "video_chat", "topic", "other"] as const;
  /** Bounds of `groupRulesSchema` in src/features/group-rules.ts. */
  const FLOOD = { messages: [3, 50], seconds: [2, 120], muteMin: [1, 1440] } as const;
  const RAID = { joins: [3, 200], seconds: [5, 600], muteMin: [1, 1440] } as const;

  let view = $state<GroupRulesView>();
  let draft = $state<GroupRules>();
  let words = $state("");
  let records = $state<ModerationRecord[]>([]);
  let error = $state("");
  let logError = $state("");
  let busy = $state(false);

  const wordList = (text: string) => [...new Set(text.split("\n").map((w) => w.trim()).filter(Boolean))];
  const current = $derived(draft ? { ...draft, blocklist: { ...draft.blocklist, words: wordList(words) } } : undefined);
  const dirty = $derived(!!view && !!current && JSON.stringify(current) !== JSON.stringify(view.rules));
  // The group picker waits while the rules load or save and while they hold edits; only typed edits are unsaved (SM-03).
  $effect(() => {
    locked = busy || dirty;
    return () => { locked = false; };
  });
  $effect(() => {
    markUnsaved("rbac-rules", dirty);
    return () => markUnsaved("rbac-rules", false);
  });

  const within = (value: number, [min, max]: readonly [number, number]) => Number.isInteger(value) && value >= min && value <= max;
  const valid = $derived(!!current
    && within(current.flood.messages, FLOOD.messages) && within(current.flood.seconds, FLOOD.seconds) && within(current.flood.muteMin, FLOOD.muteMin)
    && within(current.raid.joins, RAID.joins) && within(current.raid.seconds, RAID.seconds) && within(current.raid.muteMin, RAID.muteMin)
    && current.blocklist.words.length <= 200 && current.blocklist.words.every((w) => w.length <= 64) && current.welcome.text.length <= 1000);

  const afterLabel = (sec: number) => sec === 0 ? t("rules.keep") : sec < 60 ? t("rules.sec", { n: sec }) : sec < 3600 ? t("rules.min", { n: sec / 60 }) : t("rules.hour", { n: sec / 3600 });
  const noticeOptions = $derived([0, 30, 60, 300, 3600].map((sec) => ({ value: sec, label: afterLabel(sec) })));
  const welcomeOptions = $derived([0, 1, 5, 10, 60].map((min) => ({ value: min, label: afterLabel(min * 60) })));
  const senderOptions = $derived((["off", "delete", "ban"] as const).map((mode) => ({ value: mode, label: t(`rules.senderChats.${mode}` as Key) })));

  function take(next: GroupRulesView) {
    view = next;
    draft = structuredClone($state.snapshot(next.rules)) as GroupRules;
    words = next.rules.blocklist.words.join("\n");
  }

  async function sync(save = false) {
    busy = true;
    error = "";
    try {
      const next = save ? await api<GroupRulesView>(path, "PUT", current) : await api<GroupRulesView>(path);
      // Only GET probes the bot's membership.
      if (save && view?.channel.botStatus) next.channel.botStatus ??= view.channel.botStatus;
      take(next);
      if (save) {
        toast(t("rules.saved"));
        void loadLog();
      }
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function loadLog() {
    logError = "";
    try {
      records = (await api<{ items: ModerationRecord[] }>("chats/" + enc(scopeKey) + "/moderation?limit=50")).items;
    } catch (err) {
      logError = errorText(err);
    }
  }

  function toggleService(kind: string, on: boolean) {
    if (!draft) return;
    draft.serviceMessages = on ? [...new Set([...draft.serviceMessages, kind])] : draft.serviceMessages.filter((k) => k !== kind);
  }

  const label = (prefix: string, value: string) => {
    const key = `${prefix}.${value}`;
    const text = t(key as Key);
    return text === key ? value : text;
  };

  /** The log sits below the rules: the failure notice scrolls to it. */
  let logCard = $state<HTMLElement>();
  function showLog() {
    logCard?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  void sync();
  void loadLog();
</script>

<div class="card">
  <div class="card-header">
    <div class="cell grow">
      <h3>{t("rules.title")}</h3>
      <span class="cell-sub">{t("rules.desc")}</span>
    </div>
  </div>
  {#if error}
    <div class="card-body">
      <Notice tone="danger">
        <div class="notice-row"><span class="grow">{error}</span><button class="btn sm" type="button" onclick={() => sync()}>{t("common.retry")}</button></div>
      </Notice>
    </div>
  {/if}
  {#if view && draft}
    {#if !view.channel.moderation}
      <div class="card-body"><Notice tone="warn">{t("rules.noModeration")}</Notice></div>
    {:else}
      {@const needsAdmin = view.channel.botStatus === "member" || view.channel.botStatus === "not_member"}
      {@const failures = view.channel.recentFailures ?? 0}
      {#if needsAdmin || failures > 0}
        <div class="card-body">
          {#if needsAdmin}<Notice tone="warn">{t("rules.needsAdmin")}</Notice>{/if}
          {#if failures > 0}
            <Notice tone="warn">
              <div class="notice-row"><span class="grow">{t("rules.failures", { n: failures })}</span><button class="btn sm" type="button" onclick={showLog}>{t("rules.failuresLog")}</button></div>
            </Notice>
          {/if}
        </div>
      {/if}
    {/if}
    <div class="settings">
      <Setting title={t("rules.flood")} description={t("rules.floodHint")}>
        <Switch checked={draft.flood.enabled} disabled={busy} label={t("rules.flood")} onchange={(v) => (draft!.flood.enabled = v)} />
      </Setting>
      {#if draft.flood.enabled}
        <div class="setting nested rule-body">
          <div class="form-grid three">
            <Field label={t("rules.flood.messages")}>
              <input class="input tnum" type="number" min={FLOOD.messages[0]} max={FLOOD.messages[1]} step="1" inputmode="numeric" readonly={busy} bind:value={draft.flood.messages} />
            </Field>
            <Field label={t("rules.flood.seconds")}>
              <input class="input tnum" type="number" min={FLOOD.seconds[0]} max={FLOOD.seconds[1]} step="1" inputmode="numeric" readonly={busy} bind:value={draft.flood.seconds} />
            </Field>
            <Field label={t("rules.flood.muteMin")}>
              <input class="input tnum" type="number" min={FLOOD.muteMin[0]} max={FLOOD.muteMin[1]} step="1" inputmode="numeric" readonly={busy} bind:value={draft.flood.muteMin} />
            </Field>
          </div>
          <Checkbox bind:checked={draft.flood.deleteMessages} disabled={busy} label={t("rules.flood.delete")} />
        </div>
      {/if}

      <Setting title={t("rules.locks")} description={t("rules.locksHint")} />
      <div class="setting nested rule-body">
        <div class="form-grid three checks">
          {#each LOCKS as kind (kind)}
            <Checkbox bind:checked={draft.locks[kind]} disabled={busy} label={t(`rules.lock.${kind}` as Key)} />
          {/each}
        </div>
        <Checkbox bind:checked={draft.locks.warn} disabled={busy} label={t("rules.warn")} />
      </div>

      <Setting title={t("rules.blocklist")} description={t("rules.blocklistHint")}>
        <Switch checked={draft.blocklist.enabled} disabled={busy} label={t("rules.blocklist")} onchange={(v) => (draft!.blocklist.enabled = v)} />
      </Setting>
      {#if draft.blocklist.enabled}
        <div class="setting nested rule-body">
          <Field label={t("rules.blocklist.words")} hint={t("rules.blocklist.wordsHint")}>
            <textarea class="textarea" rows="5" bind:value={words} spellcheck="false" readonly={busy}></textarea>
          </Field>
          <Checkbox bind:checked={draft.blocklist.warn} disabled={busy} label={t("rules.warn")} />
        </div>
      {/if}

      <Setting title={t("rules.welcome")} description={t("rules.welcomeHint")}>
        <Switch checked={draft.welcome.enabled} disabled={busy} label={t("rules.welcome")} onchange={(v) => (draft!.welcome.enabled = v)} />
      </Setting>
      {#if draft.welcome.enabled}
        <div class="setting nested rule-body">
          <Field label={t("rules.welcome.text")}>
            <textarea class="textarea" rows="3" maxlength="1000" bind:value={draft.welcome.text} readonly={busy}></textarea>
          </Field>
          <Field label={t("rules.welcome.after")} group>
            <Select label={t("rules.welcome.after")} bind:value={draft.welcome.deleteAfterMin} disabled={busy} options={welcomeOptions} />
          </Field>
        </div>
      {/if}

      <Setting title={t("rules.notices")} description={t("rules.noticesHint")}>
        <Select label={t("rules.notices")} bind:value={draft.noticeDeleteAfterSec} disabled={busy} options={noticeOptions} />
      </Setting>
      <Setting title={t("rules.callAdmins")} description={t("rules.callAdminsHint")}>
        <Switch checked={draft.callAdmins} disabled={busy} label={t("rules.callAdmins")} onchange={(v) => (draft!.callAdmins = v)} />
      </Setting>

      <Setting title={t("rules.raid")} description={t("rules.raidHint")}>
        <Switch checked={draft.raid.enabled} disabled={busy} label={t("rules.raid")} onchange={(v) => (draft!.raid.enabled = v)} />
      </Setting>
      {#if draft.raid.enabled}
        <div class="setting nested rule-body">
          <div class="form-grid three">
            <Field label={t("rules.raid.joins")}>
              <input class="input tnum" type="number" min={RAID.joins[0]} max={RAID.joins[1]} step="1" inputmode="numeric" readonly={busy} bind:value={draft.raid.joins} />
            </Field>
            <Field label={t("rules.raid.seconds")}>
              <input class="input tnum" type="number" min={RAID.seconds[0]} max={RAID.seconds[1]} step="1" inputmode="numeric" readonly={busy} bind:value={draft.raid.seconds} />
            </Field>
            <Field label={t("rules.raid.muteMin")}>
              <input class="input tnum" type="number" min={RAID.muteMin[0]} max={RAID.muteMin[1]} step="1" inputmode="numeric" readonly={busy} bind:value={draft.raid.muteMin} />
            </Field>
          </div>
        </div>
      {/if}

      <Setting title={t("rules.platform")} description={t("rules.platformHint")} />
      <div class="setting nested rule-body">
        <Field label={t("rules.service")} hint={t("rules.serviceHint")} group>
          <div class="form-grid three checks">
            {#each SERVICE_KINDS as kind (kind)}
              <Checkbox checked={draft.serviceMessages.includes(kind)} disabled={busy} label={t(`rules.service.${kind}` as Key)} onchange={(on) => toggleService(kind, on)} />
            {/each}
          </div>
        </Field>
      </div>
      <Setting title={t("rules.senderChats")} description={t("rules.senderChatsHint")}>
        <Select label={t("rules.senderChats")} bind:value={draft.senderChats} disabled={busy} options={senderOptions} />
      </Setting>
      <Setting title={t("rules.unpin")} description={t("rules.unpinHint")}>
        <Switch checked={draft.unpinChannelPosts} disabled={busy} label={t("rules.unpin")} onchange={(v) => (draft!.unpinChannelPosts = v)} />
      </Setting>
    </div>
    <div class="card-footer">
      <span class="grow"></span>
      <button class="btn" type="button" disabled={busy || !dirty} onclick={() => take(view!)}>{t("common.revert")}</button>
      <button class="btn primary" type="button" disabled={busy || !dirty || !valid} onclick={() => sync(true)}>{t("common.save")}</button>
    </div>
  {/if}
</div>

<div class="card anchor-target" bind:this={logCard}>
  <div class="card-header">
    <div class="cell grow">
      <h3>{t("rules.log")}</h3>
      <span class="cell-sub">{t("rules.logDesc")}</span>
    </div>
    <button class="btn ghost sm" type="button" onclick={loadLog}><Icon name="refresh" size={14} />{t("common.refresh")}</button>
  </div>
  {#if logError}<div class="card-body"><Notice tone="danger">{logError}</Notice></div>{/if}
  {#if records.length === 0}
    <Empty icon="shield" title={t("rules.log.empty")} />
  {:else}
    <div class="table-scroll">
      <table class="table">
        <thead>
          <tr>
            <th>{t("rules.log.time")}</th><th>{t("rules.log.rule")}</th><th>{t("rules.log.action")}</th><th>{t("rules.log.target")}</th><th>{t("rules.log.result")}</th>
          </tr>
        </thead>
        <tbody>
          {#each records as record (record.id)}
            <tr>
              <td class="tnum nowrap">{datetime(record.createdAt)}</td>
              <td><span class="cell-title">{label("rules.rule", record.rule)}</span>{#if record.detail}<span class="cell-sub break-anywhere">{record.rule === "service" ? label("rules.service", record.detail) : record.rule === "lock" ? label("rules.lock", record.detail) : record.detail}</span>{/if}</td>
              <td>{label("rules.action", record.action)}</td>
              <td>{#if record.targetId}<span class="cell-title">{record.targetName || record.targetId}</span><span class="cell-sub mono">{record.targetId}</span>{:else}—{/if}</td>
              <td><span class={record.outcome === "done" ? "ok-fg" : record.outcome === "failed" ? "danger-fg" : "fg-2"}>{label("rules.outcome", record.outcome)}</span>{#if record.error}<span class="cell-sub break-anywhere">{record.error}</span>{/if}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>

<style>
  /* The controls of a rule that is on, in the nested row under it. */
  .rule-body { display: grid; align-items: start; gap: 12px; }
  .rule-body :global(.form-grid) { width: 100%; }
  .checks { gap: 10px 16px; }
</style>
