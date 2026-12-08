<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, ApiError, errorText } from "../../lib/api";
  import { chatKind } from "../../lib/format";
  import type { AclRule, Chat, Job, PurgeResult, ScopeStats } from "../../lib/types";

  /**
   * Cleans up what a conversation left behind after the bot was removed from it.
   * The server re-checks membership with Telegram and refuses (409) while the bot is still inside.
   */
  let { chat, rules = [], onclose, onpurged }: {
    chat: Chat; rules?: AclRule[]; onclose: () => void;
    /** Called once after a successful purge, when the drawer is dismissed. */
    onpurged: (result: PurgeResult) => void;
  } = $props();

  type Key = "memories" | "summaries" | "history" | "acl" | "deleteJobs" | "removeChat";
  const expected = String(chat.chatId);

  let picked = $state<Record<Key, boolean>>({ memories: true, summaries: true, history: true, acl: false, deleteJobs: false, removeChat: false });
  let confirmText = $state("");
  let busy = $state(false);
  let error = $state<{ text: string; code: string } | null>(null);
  let result = $state<PurgeResult | null>(null);

  // What is there to delete, shown next to each choice. Counts are a convenience; the purge works without them.
  let stats = $state<ScopeStats | null>(null);
  let jobs = $state<Job[] | null>(null);
  api<{ scopes: ScopeStats[] }>("memories/scopes")
    .then((data) => { stats = data.scopes.find((item) => item.scopeKey === chat.scopeKey) ?? { scopeKey: chat.scopeKey ?? "", active: 0, expired: 0, pinned: 0, unreviewed: 0, summaryThreads: [] }; })
    .catch(() => {});
  api<{ jobs: Job[] }>("jobs")
    .then((data) => { jobs = data.jobs.filter((job) => job.scopeKey === chat.scopeKey || job.targetChatId === chat.chatId); })
    .catch(() => {});

  const count = (n: number | undefined, unit: string) => (n === undefined ? "" : n + " " + unit);
  const enabledJobs = $derived(jobs?.filter((job) => job.enabled).length ?? 0);
  /** Jobs that would make the server refuse: enabled ones, or any job once the chat itself is removed. */
  const blockingJobs = $derived(picked.deleteJobs ? 0 : picked.removeChat ? (jobs?.length ?? 0) : enabledJobs);

  const OPTIONS = $derived<Array<{ key: Key; label: string; description: string; meta: string }>>([
    { key: "memories", label: "长期记忆", description: "机器人在这个会话里记住的全部内容，包括置顶的", meta: count(stats ? stats.active + stats.expired : undefined, "条") },
    { key: "summaries", label: "滚动摘要", description: "各话题的对话脉络摘要", meta: count(stats?.summaryThreads.length, "份") },
    { key: "history", label: "聊天记录", description: "保存在本地数据库里的历史消息", meta: "" },
    { key: "acl", label: "权限规则", description: "只属于这个会话的显式授权", meta: count(rules.length, "条") },
    { key: "deleteJobs", label: "关联定时任务", description: "在这个会话里创建或把结果发到这里的任务，连同运行基线", meta: count(jobs?.length, "个") },
    { key: "removeChat", label: "移除会话", description: "从会话列表里彻底删除，同时清掉待验证记录、按钮令牌和插件存储", meta: "" },
  ]);

  const anyPicked = $derived(Object.values(picked).some(Boolean));
  const confirmed = $derived(confirmText.trim() === expected);

  async function purge(event: SubmitEvent) {
    event.preventDefault();
    if (!confirmed || !anyPicked) return;
    busy = true;
    error = null;
    try {
      result = await api<PurgeResult>("chats/" + expected + "/purge", "POST", { confirmChatId: expected, ...picked });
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

<Drawer title="清理历史与记忆" subtitle={(chat.title || expected) + "（" + chatKind(chat.chatType) + "）：机器人已不在这个会话"} onclose={close}>
  {#if result}
    {@const d = result.deleted}
    <div class="form">
      <Notice><span><strong>清理完成。</strong>以下数据已从数据库里永久删除。</span></Notice>
      <dl class="kv plain">
        <dt>长期记忆</dt><dd class="tnum">{d.memories} 条</dd>
        <dt>滚动摘要</dt><dd class="tnum">{d.summaries} 份</dd>
        <dt>聊天记录</dt><dd class="tnum">{d.messages} 条消息</dd>
        <dt>权限规则</dt><dd class="tnum">{d.acl} 条</dd>
        <dt>定时任务</dt><dd class="tnum">{d.jobs} 个</dd>
        <dt>会话</dt><dd>{d.chatRemoved ? "已从会话列表移除" : "仍保留在会话列表里"}</dd>
      </dl>
    </div>
  {:else}
    <form id="purge-form" class="form" onsubmit={purge}>
      <Notice tone="warn">
        <span><strong>删除后无法恢复。</strong>只有机器人确实已经离开这个会话时才能清理，服务器会向 Telegram 再确认一次。</span>
      </Notice>
      <Field label="要清理的内容" group hint="没勾选的内容原样保留。">
        <div class="check-list">
          {#each OPTIONS as option (option.key)}
            <Checkbox bind:checked={picked[option.key]} disabled={busy} label={option.label} description={option.description} meta={option.meta} />
          {/each}
        </div>
      </Field>
      {#if blockingJobs > 0}
        <Notice tone="warn">
          <span>这个会话还有 {blockingJobs} 个{picked.removeChat ? "" : "启用中的"}定时任务。不勾选“关联定时任务”的话，清理会被拒绝。</span>
        </Notice>
      {/if}
      <Field label="确认会话 ID" hint={"输入 " + expected + " 以确认。"}>
        <input class="input mono" bind:value={confirmText} placeholder={expected} autocomplete="off" spellcheck="false" inputmode="text" required />
      </Field>
      {#if error}
        <div class="form-error" role="alert">
          <span class="stack">
            <span>{error.text}</span>
            {#if error.code === "CHAT_STILL_MEMBER"}
              <span>先把机器人移出这个会话。如果它已经离开，可能是 Telegram 暂时无法确认，稍后再试。</span>
            {:else if error.code === "CHAT_HAS_JOBS"}
              <span>勾选“关联定时任务”一并删除，或者先到“自动化”里暂停或处理这些任务。</span>
            {/if}
          </span>
        </div>
      {/if}
    </form>
  {/if}
  {#snippet footer()}
    {#if result}
      <button class="btn primary" type="button" onclick={close}>完成</button>
    {:else}
      <button class="btn" type="button" onclick={onclose}>取消</button>
      <button class="btn danger-solid" type="submit" form="purge-form" disabled={busy || !confirmed || !anyPicked}>{busy ? "清理中…" : "永久清理"}</button>
    {/if}
  {/snippet}
</Drawer>
