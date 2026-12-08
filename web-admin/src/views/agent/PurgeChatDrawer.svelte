<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { chatKind } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { AclRule, Chat, Job, PurgeResult, ScopeStats } from "../../lib/types";

  /** Cleans up what a conversation left behind after the bot was removed; the server re-checks membership. */
  let { chat, rules = [], onclose, onpurged }: {
    chat: Chat; rules?: AclRule[]; onclose: () => void; onpurged: (result: PurgeResult) => void;
  } = $props();

  type Key = "memories" | "summaries" | "history" | "acl" | "deleteJobs" | "removeChat";
  const expected = chat.chatId;

  let picked = $state<Record<Key, boolean>>({ memories: true, summaries: true, history: true, acl: false, deleteJobs: false, removeChat: false });
  let confirmText = $state("");
  let busy = $state(false);
  let error = $state<{ text: string; code: string } | null>(null);
  let result = $state<PurgeResult | null>(null);
  let stats = $state<ScopeStats | null>(null);
  let jobs = $state<Job[] | null>(null);

  api<{ scopes: ScopeStats[] }>("memories/scopes")
    .then((data) => { stats = data.scopes.find((item) => item.scopeKey === chat.scopeKey) ?? { scopeKey: chat.scopeKey, nightlyEligible: false, active: 0, expired: 0, pinned: 0, unreviewed: 0, summaryThreads: [] }; })
    .catch(() => {});
  api<{ jobs: Job[] }>("jobs")
    .then((data) => { jobs = data.jobs.filter((job) => job.scopeKey === chat.scopeKey || job.params?.sourceScopeKey === chat.scopeKey); })
    .catch(() => {});

  const enabledJobs = $derived(jobs?.filter((job) => job.enabled).length ?? 0);
  const blockingJobs = $derived(picked.deleteJobs ? 0 : picked.removeChat ? (jobs?.length ?? 0) : enabledJobs);
  const num = (n: number | undefined) => (n === undefined ? "" : String(n));

  const OPTIONS = $derived<Array<{ key: Key; label: string; description: string; meta: string }>>([
    { key: "memories", label: t("purge.memories"), description: t("purge.memories.d"), meta: num(stats ? stats.active + stats.expired : undefined) },
    { key: "summaries", label: t("purge.summaries"), description: t("purge.summaries.d"), meta: num(stats?.summaryThreads.length) },
    { key: "history", label: t("purge.history"), description: t("purge.history.d"), meta: "" },
    { key: "acl", label: t("purge.acl"), description: t("purge.acl.d"), meta: num(rules.length) },
    { key: "deleteJobs", label: t("purge.jobs"), description: t("purge.jobs.d"), meta: num(jobs?.length) },
    { key: "removeChat", label: t("purge.removeChat"), description: t("purge.removeChat.d"), meta: "" },
  ]);

  const anyPicked = $derived(Object.values(picked).some(Boolean));
  const confirmed = $derived(confirmText.trim() === expected);

  async function purge(event: SubmitEvent) {
    event.preventDefault();
    if (!confirmed || !anyPicked) return;
    busy = true;
    error = null;
    try {
      result = await api<PurgeResult>("chats/" + enc(chat.scopeKey) + "/purge", "POST", { confirmChatId: expected, ...picked });
    } catch (err) {
      error = { text: errorText(err), code: err instanceof ApiError && typeof err.data.code === "string" ? err.data.code : "" };
    } finally {
      busy = false;
    }
  }

  function close() {
    if (result) onpurged(result);
    else onclose();
  }
</script>

<Drawer title={t("purge.title")} subtitle={t("purge.sub", { name: chat.title || expected, kind: chatKind(chat.chatType) })} onclose={close}>
  {#if result}
    {@const d = result.deleted}
    <div class="form">
      <Notice><span>{t("purge.doneTitle")}</span></Notice>
      <dl class="kv plain">
        <dt>{t("purge.memories")}</dt><dd class="tnum">{d.memories}</dd>
        <dt>{t("purge.summaries")}</dt><dd class="tnum">{d.summaries}</dd>
        <dt>{t("purge.history")}</dt><dd class="tnum">{d.messages}</dd>
        <dt>{t("purge.acl")}</dt><dd class="tnum">{d.acl}</dd>
        <dt>{t("purge.jobs")}</dt><dd class="tnum">{d.jobs}</dd>
        <dt>{t("purge.chat")}</dt><dd>{d.chatRemoved ? t("purge.chatRemoved") : t("purge.chatKept")}</dd>
      </dl>
    </div>
  {:else}
    <form id="purge-form" class="form" onsubmit={purge}>
      <Notice tone="warn"><span>{t("purge.warn")}</span></Notice>
      <Field label={t("purge.what")} group hint={t("purge.whatHint")}>
        <div class="check-list">
          {#each OPTIONS as option (option.key)}
            <Checkbox bind:checked={picked[option.key]} disabled={busy} label={option.label} description={option.description} meta={option.meta} />
          {/each}
        </div>
      </Field>
      {#if blockingJobs > 0}<Notice tone="warn"><span>{t("purge.blocking", { n: blockingJobs })}</span></Notice>{/if}
      <Field label={t("purge.confirmId")} hint={t("purge.confirmHint", { id: expected })}>
        <input class="input mono" bind:value={confirmText} placeholder={expected} autocomplete="off" spellcheck="false" required />
      </Field>
      {#if error}
        <div class="form-error" role="alert">
          <span class="stack">
            <span>{error.text}</span>
            {#if error.code === "CHAT_STILL_MEMBER"}<span>{t("purge.stillMember")}</span>
            {:else if error.code === "CHAT_HAS_JOBS"}<span>{t("purge.hasJobs")}</span>{/if}
          </span>
        </div>
      {/if}
    </form>
  {/if}
  {#snippet footer()}
    {#if result}
      <button class="btn primary" type="button" onclick={close}>{t("common.done")}</button>
    {:else}
      <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
      <button class="btn danger-solid" type="submit" form="purge-form" disabled={busy || !confirmed || !anyPicked}>{busy ? t("purge.running") : t("purge.run")}</button>
    {/if}
  {/snippet}
</Drawer>
