<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { chatKind, count } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { AclRule, Chat, Job, PurgeResult, ScopeStats } from "../../lib/types";
  import { chatName } from "./scopes";

  /** Cleans up what a conversation left behind after the bot was removed; the server re-checks membership. */
  let { chat, rules = [], onclose, onpurged }: {
    chat: Chat; rules?: AclRule[]; onclose: () => void; onpurged: (result: PurgeResult) => void;
  } = $props();

  type Key = "memories" | "summaries" | "history" | "acl" | "deleteJobs" | "removeChat";
  const DATA_KEYS: Key[] = ["memories", "summaries", "history", "acl", "deleteJobs"];
  const expected = chat.chatId;

  let picked = $state<Record<Key, boolean>>({ memories: true, summaries: true, history: true, acl: false, deleteJobs: false, removeChat: false });
  let confirmText = $state("");
  /** SM-60: choosing what goes, sending it, refused (with why), or done (with what went). */
  type Phase =
    | { s: "choosing" }
    | { s: "purging" }
    | { s: "blocked"; code: string; text: string }
    | { s: "done"; result: PurgeResult };
  let phase = $state<Phase>({ s: "choosing" });
  const busy = $derived(phase.s === "purging");
  const result = $derived(phase.s === "done" ? phase.result : null);
  const error = $derived(phase.s === "blocked" ? phase : null);
  let stats = $state<ScopeStats | null>(null);
  /** Jobs the server deletes or that block it: those whose own chat is this one. */
  let jobs = $state<Job[] | null>(null);
  /** Jobs in other chats that read this chat (a digest of it, say); the cleanup leaves them alone. */
  let sourceJobs = $state(0);
  let countsFailed = $state(false);

  api<{ scopes: ScopeStats[] }>("memories/scopes")
    .then((data) => { stats = data.scopes.find((item) => item.scopeKey === chat.scopeKey) ?? { scopeKey: chat.scopeKey, nightlyEligible: false, active: 0, expired: 0, pinned: 0, unreviewed: 0, summaryThreads: [] }; })
    .catch(() => { countsFailed = true; });
  api<{ jobs: Job[] }>("jobs")
    .then((data) => {
      jobs = data.jobs.filter((job) => job.scopeKey === chat.scopeKey);
      sourceJobs = data.jobs.filter((job) => job.scopeKey !== chat.scopeKey && job.params?.sourceScopeKey === chat.scopeKey).length;
    })
    .catch(() => { countsFailed = true; });

  // Same rule as the server: without "related jobs", enabled jobs block, and every job blocks removing the chat.
  const blockingJobs = $derived(!jobs || picked.deleteJobs ? 0 : picked.removeChat ? jobs.length : jobs.filter((job) => job.enabled).length);
  /** Counts as of opening the drawer; the server deletes whatever is there when it runs. */
  const num = (n: number | undefined) => (n === undefined ? "" : count(n));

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
  /** Removing the chat while keeping some of its data leaves rows nothing in the console lists any more. */
  const orphaned = $derived(picked.removeChat && DATA_KEYS.some((key) => !picked[key]));

  async function purge(event: SubmitEvent) {
    event.preventDefault();
    if (busy || result || !confirmed || !anyPicked) return;
    phase = { s: "purging" };
    try {
      phase = { s: "done", result: await api<PurgeResult>("chats/" + enc(chat.scopeKey) + "/purge", "POST", { confirmChatId: expected, ...picked }) };
    } catch (err) {
      phase = { s: "blocked", text: errorText(err), code: err instanceof ApiError && typeof err.data.code === "string" ? err.data.code : "" };
    }
  }

  /** The two refusals have their own explanation; anything else shows the service's message. */
  function errorMessage(e: { text: string; code: string }): string {
    if (e.code === "CHAT_STILL_MEMBER") return t("purge.stillMember");
    if (e.code === "CHAT_HAS_JOBS") return t("purge.hasJobs");
    return e.text;
  }

  function close() {
    if (result) onpurged(result);
    else onclose();
  }
</script>

<Drawer title={t("purge.title")} subtitle={t("purge.sub", { name: chatName(chat), kind: chatKind(chat.chatType) })} {busy} onclose={close}>
  {#if result}
    {@const d = result.deleted}
    <div class="form">
      <Notice><span>{t("purge.doneTitle")}</span></Notice>
      <dl class="kv plain">
        <dt>{t("purge.memories")}</dt><dd class="tnum">{count(d.memories)}</dd>
        <dt>{t("purge.summaries")}</dt><dd class="tnum">{count(d.summaries)}</dd>
        <dt>{t("purge.history")}</dt><dd class="tnum">{count(d.messages)}</dd>
        <dt>{t("purge.sessions")}</dt><dd class="tnum">{count(d.sessionEvents)}</dd>
        <dt>{t("purge.acl")}</dt><dd class="tnum">{count(d.acl)}</dd>
        <dt>{t("purge.jobs")}</dt><dd class="tnum">{count(d.jobs)}</dd>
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
      {#if countsFailed}<p class="fg-2">{t("purge.countsUnknown")}</p>{/if}
      {#if blockingJobs > 0}<Notice tone="warn"><span>{t("purge.blocking", { n: count(blockingJobs) })}</span></Notice>{/if}
      {#if sourceJobs > 0}<Notice><span>{t("purge.sourceJobs", { n: count(sourceJobs) })}</span></Notice>{/if}
      {#if orphaned}<Notice tone="warn"><span>{t("purge.orphan")}</span></Notice>{/if}
      <Field label={t("purge.confirmId")} hint={t("purge.confirmHint", { id: expected })}>
        <input class="input mono" bind:value={confirmText} placeholder={expected} autocomplete="off" spellcheck="false" required readonly={busy} />
      </Field>
      {#if error}<p class="form-error" role="alert">{errorMessage(error)}</p>{/if}
    </form>
  {/if}
  {#snippet footer()}
    {#if result}
      <button class="btn primary" type="button" onclick={close}>{t("common.done")}</button>
    {:else}
      <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
      <button class="btn danger-solid" type="submit" form="purge-form" disabled={busy || !confirmed || !anyPicked}>{busy ? t("purge.running") : t("purge.run")}</button>
    {/if}
  {/snippet}
</Drawer>
