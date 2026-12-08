<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { toast } from "../../lib/ui.svelte";

  let { id, name, jobsUsing = 0, onclose, ondone }: {
    id: string; name: string;
    /** Scheduled jobs built from this plugin's templates. */
    jobsUsing?: number;
    onclose: () => void; ondone: () => void;
  } = $props();

  let purgeData = $state(false);
  let busy = $state(false);
  let error = $state("");
  let cancelButton = $state<HTMLButtonElement>();
  $effect(() => { cancelButton?.focus(); });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && !busy) { event.stopPropagation(); onclose(); }
  }

  async function confirm() {
    error = "";
    busy = true;
    try {
      const result = await api<{ removed: true; purgedData: boolean }>("plugins/" + enc(id), "DELETE", { purgeData });
      toast("已卸载 " + name + (result.purgedData ? "，并清空了它的存储数据" : ""));
      ondone();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:window {onkeydown} />
<div class="backdrop top" role="presentation" onclick={() => { if (!busy) onclose(); }}></div>
<div class="dialog" role="alertdialog" aria-modal="true" aria-label={"卸载 " + name}>
  <div class="dialog-body">
    <h2>卸载插件 {name}？</h2>
    <p>
      插件会先停用，然后从数据卷 /data/plugins 删除它的文件。它注册的通道驱动、工具、模板和后台循环都会被卸载。仍有通道实例在使用它时不能卸载。
      {#if jobsUsing}基于它创建的 {jobsUsing} 个任务会显示为“已阻塞”，重新安装后自动恢复。{/if}
    </p>
    <Checkbox bind:checked={purgeData} label="同时删除插件的存储数据（不可恢复）" description="不勾选时保留数据，重新安装同一插件后可以继续使用。" />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  <div class="dialog-footer">
    <button bind:this={cancelButton} class="btn" type="button" disabled={busy} onclick={onclose}>取消</button>
    <button class="btn danger-solid" type="button" disabled={busy} onclick={confirm}>
      {busy ? "处理中…" : purgeData ? "卸载并清空数据" : "卸载删除"}
    </button>
  </div>
</div>
