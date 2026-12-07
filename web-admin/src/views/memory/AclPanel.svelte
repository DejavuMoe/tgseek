<script lang="ts">
  import Empty from "../../components/Empty.svelte";
  import { api, errorText } from "../../lib/api";
  import { CAPABILITY_LABELS, datetime } from "../../lib/format";
  import type { AclRule } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let { scopeKey, rules, onchange }: { scopeKey: string; rules: AclRule[]; onchange: () => void } = $props();

  const CAPS = ["chat", "mod", "acl", "task"];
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
    if (!(await confirmAction({ title: "撤销 " + who + " 的全部权限？", confirmLabel: "撤销", danger: true }))) return;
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

<div class="panel">
  <div class="table-wrap">
    <table class="table">
      <thead><tr><th>对象</th><th>权限</th><th>授权时间</th><th class="right">操作</th></tr></thead>
      <tbody>
        {#each rules as rule (rule.subjectType + rule.subjectId)}
          <tr>
            <td>
              {#if rule.subjectType === "role"}{ROLE_LABELS[rule.subjectId] ?? rule.subjectId} <span class="muted mono">{rule.subjectId}</span>
              {:else}<span class="mono">{rule.subjectId}</span> <span class="muted small">用户</span>{/if}
            </td>
            <td class="secondary">{rule.capabilities.map((c) => CAPABILITY_LABELS[c] ?? c).join(" · ")}</td>
            <td class="num secondary">{datetime(rule.createdAt)}</td>
            <td><div class="actions"><button class="link danger" type="button" onclick={() => revoke(rule)}>撤销</button></div></td>
          </tr>
        {:else}
          <tr><td colspan="4"><Empty title="没有额外授权" hint="默认只有所有者可以管理机器人。" /></td></tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>

<form class="form acl-form" onsubmit={grant}>
  <h3>新增授权</h3>
  <div class="form-grid">
    <label class="field">
      <span class="label">对象类型</span>
      <select class="select" bind:value={subjectType}>
        <option value="role">角色</option>
        <option value="user">指定用户</option>
      </select>
    </label>
    {#if subjectType === "role"}
      <label class="field">
        <span class="label">角色</span>
        <select class="select" bind:value={role}>
          <option value="tg_admin">群管理员（tg_admin）</option>
          <option value="everyone">所有成员（everyone）</option>
        </select>
      </label>
    {:else}
      <label class="field">
        <span class="label">Telegram 用户 ID</span>
        <input class="input mono" inputmode="numeric" bind:value={userId} placeholder="例如 123456789" required />
      </label>
    {/if}
  </div>
  <div class="field">
    <span class="label">权限</span>
    <div class="cap-row">
      {#each CAPS as cap (cap)}
        <label class="check"><input type="checkbox" checked={caps.includes(cap)} onchange={(e) => toggleCap(cap, e.currentTarget.checked)} />{CAPABILITY_LABELS[cap]} <span class="muted mono small">{cap}</span></label>
      {/each}
    </div>
  </div>
  {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  <div><button class="btn primary" type="submit" disabled={busy}>{busy ? "授权中…" : "授权"}</button></div>
</form>
