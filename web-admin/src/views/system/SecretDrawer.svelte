<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import { api, errorText } from "../../lib/api";
  import type { Playbook, Secret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { secret, playbooks, onclose, onsaved }: {
    secret: Secret | null; playbooks: Playbook[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const KINDS = ["github_pat", "bearer", "api_key", "basic"];
  let name = $state(secret?.name ?? "");
  let kind = $state(secret?.kind ?? "github_pat");
  let value = $state("");
  let allowed = $state<string[]>(secret?.allowedPlaybooks ?? (playbooks[0] ? [playbooks[0].id] : []));
  let busy = $state(false);
  let error = $state("");

  function toggle(id: string, on: boolean) {
    allowed = on ? [...allowed, id] : allowed.filter((x) => x !== id);
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!allowed.length) { error = "至少授权一个任务模板。"; return; }
    busy = true;
    error = "";
    try {
      await api("secrets", "POST", { name: name.trim(), kind: kind.trim(), value, allowedPlaybooks: allowed });
      value = "";
      toast((secret ? "已更新 " : "已保存 ") + name.trim());
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={secret ? "更新凭据 " + secret.name : "添加凭据"} subtitle="明文只在提交时传输一次，保存后无法再查看" {onclose}>
  <form id="secret-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <label class="field">
        <span class="label">凭据名称</span>
        <input class="input mono" bind:value={name} readonly={secret !== null} placeholder="github-ro-pat" required />
        <span class="hint">小写字母、数字、连字符</span>
      </label>
      <label class="field">
        <span class="label">类型</span>
        <input class="input mono" bind:value={kind} list="secret-kinds" required />
        <datalist id="secret-kinds">{#each KINDS as k (k)}<option value={k}></option>{/each}</datalist>
      </label>
      <label class="field span">
        <span class="label">值</span>
        <input class="input mono" type="password" bind:value={value} autocomplete="off" placeholder={secret ? "输入新值以替换" : ""} required />
      </label>
    </div>
    <div class="field">
      <span class="label">授权模板</span>
      <div class="checks">
        {#each playbooks as pb (pb.id)}
          <label class="check"><input type="checkbox" checked={allowed.includes(pb.id)} onchange={(e) => toggle(pb.id, e.currentTarget.checked)} />{pb.title} <span class="muted mono small">{pb.id}</span></label>
        {:else}
          <span class="muted small">没有已注册的任务模板。</span>
        {/each}
      </div>
      <span class="hint">只有勾选的模板在运行时能读取这条凭据。</span>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="secret-form" disabled={busy || !value}>{busy ? "保存中…" : "保存凭据"}</button>
  {/snippet}
</Drawer>
