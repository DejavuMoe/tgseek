<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import { api, errorText } from "../../lib/api";
  import { CAPABILITY_LABELS, datetime } from "../../lib/format";
  import type { AclRule } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let { scopeKey, rules, onchange }: { scopeKey: string; rules: AclRule[]; onchange: () => void } = $props();

  const CAPS = ["chat", "mod", "acl", "task"];
  const CAP_HINTS: Record<string, string> = { chat: "和机器人对话", mod: "禁言、踢人等管理", acl: "给别人授权", task: "创建定时任务" };
  const ROLE_LABELS: Record<string, string> = { tg_admin: "群管理员", everyone: "所有成员" };

  let subjectType = $state<"role" | "user">("role");
  let role = $state("tg_admin");
  let userId = $state("");
  let caps = $state<string[]>(["chat"]);
  let busy = $state(false);
  let error = $state("");

  function toggleCap(cap: string, on: boolean) {
    caps = on ? [...caps, cap] : caps.filter((c) => c !== cap);
  }

  async function grant(event: SubmitEvent) {
    event.preventDefault();
    const subject = subjectType === "role" ? role : Number(userId);
    if (subjectType === "user" && !(Number.isInteger(subject) && (subject as number) > 0)) { error = "请填写正确的 Telegram 用户 ID。"; return; }
    if (!caps.length) { error = "至少选择一项权限。"; return; }
    busy = true;
    error = "";
    try {
      await api("acl", "PUT", { scopeKey, subject, capabilities: caps });
      toast("已授权");
      userId = "";
      onchange();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function revoke(rule: AclRule) {
    const who = rule.subjectType === "role" ? ROLE_LABELS[rule.subjectId] ?? rule.subjectId : rule.subjectId;
    if (!(await confirmAction({ title: "撤销 " + who + " 的全部权限？", confirmLabel: "撤销权限", danger: true }))) return;
    try {
      const subject = rule.subjectType === "user" ? Number(rule.subjectId) : rule.subjectId;
      await api("acl", "DELETE", { scopeKey, subject });
      toast("已撤销");
      onchange();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

<div class="card table-scroll">
  <table class="table">
    <thead><tr><th>对象</th><th>权限</th><th>授权时间</th><th class="right">操作</th></tr></thead>
    <tbody>
      {#each rules as rule (rule.subjectType + rule.subjectId)}
        <tr>
          <td>
            <div class="cell">
              {#if rule.subjectType === "role"}
                <span class="cell-title">{ROLE_LABELS[rule.subjectId] ?? rule.subjectId}</span><span class="cell-sub mono">{rule.subjectId}</span>
              {:else}
                <span class="cell-title mono">{rule.subjectId}</span><span class="cell-sub">指定用户</span>
              {/if}
            </div>
          </td>
          <td><span class="row">{#each rule.capabilities as cap (cap)}<Badge>{CAPABILITY_LABELS[cap] ?? cap}</Badge>{/each}</span></td>
          <td class="tnum fg-2 nowrap">{datetime(rule.createdAt)}</td>
          <td><div class="row-actions"><button class="btn ghost danger" type="button" onclick={() => revoke(rule)}>撤销</button></div></td>
        </tr>
      {:else}
        <tr><td class="empty-cell" colspan="4"><Empty icon="shield" title="没有额外授权" hint="默认只有主人能管理机器人。" /></td></tr>
      {/each}
    </tbody>
  </table>
</div>

<form class="card" onsubmit={grant}>
  <div class="card-header"><span class="card-title">添加授权</span></div>
  <div class="card-body form">
    <div class="form-grid">
      <Field label="授权给">
        <select class="select" bind:value={subjectType}>
          <option value="role">一类成员</option>
          <option value="user">指定用户</option>
        </select>
      </Field>
      {#if subjectType === "role"}
        <Field label="成员">
          <select class="select" bind:value={role}>
            <option value="tg_admin">群管理员</option>
            <option value="everyone">所有成员</option>
          </select>
        </Field>
      {:else}
        <Field label="Telegram 用户 ID">
          <input class="input mono" inputmode="numeric" bind:value={userId} placeholder="123456789" required />
        </Field>
      {/if}
    </div>
    <Field label="权限" group>
      <div class="check-list">
        {#each CAPS as cap (cap)}
          <label class="check"><input type="checkbox" checked={caps.includes(cap)} onchange={(e) => toggleCap(cap, e.currentTarget.checked)} />{CAPABILITY_LABELS[cap]}<span class="check-meta">{CAP_HINTS[cap]}</span></label>
        {/each}
      </div>
    </Field>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  <div class="card-footer">
    <span class="grow">授权立即生效，可以随时撤销。</span>
    <button class="btn primary" type="submit" disabled={busy}>{busy ? "授权中…" : "授权"}</button>
  </div>
</form>
