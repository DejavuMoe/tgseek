<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { ApiError, api, errorText } from "../../lib/api";
  import { relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { ToolboxSnapshot, ToolboxTool } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  /** Changes when the cap is saved, so the bar shows the new limit. */
  let { reloadKey }: { reloadKey: string } = $props();

  let toolbox = $state<ToolboxSnapshot | null>(null);
  const requests = latest();
  let op = $state<{ s: "scan" } | { s: "remove"; id: string } | null>(null);
  const busy = $derived(op !== null);
  let reloadPending = false;
  let error = $state("");

  const KINDS = ["deb", "npm", "uv", "binary", "browser", "other"] as const;
  const kindLabel = (kind: string) => (KINDS as readonly string[]).includes(kind) ? t(`tbx.kind.${kind}`) : kind;

  const percent = $derived(toolbox && toolbox.maxBytes > 0 ? Math.min(100, Math.round((toolbox.totalBytes / toolbox.maxBytes) * 100)) : 0);
  const tools = $derived([...(toolbox?.tools ?? [])].sort((a, b) => b.sizeBytes - a.sizeBytes));

  async function load() {
    reloadPending = false;
    const ticket = requests.begin();
    error = "";
    try {
      const data = await api<{ toolbox: ToolboxSnapshot }>("sandbox/toolbox", "GET", undefined, ticket.signal);
      if (ticket.current()) toolbox = data.toolbox;
    } catch (err) {
      if (ticket.current()) error = errorText(err);
    }
  }

  async function rescan() {
    if (busy) return;
    requests.cancel();
    op = { s: "scan" };
    error = "";
    try {
      toolbox = (await api<{ toolbox: ToolboxSnapshot }>("sandbox/toolbox/scan", "POST")).toolbox;
      toast(t("tbx.scanned"));
    } catch (err) {
      error = errorText(err);
    } finally {
      op = null;
      if (reloadPending) void load();
    }
  }

  async function remove(tool: ToolboxTool) {
    const body = tool.installCmd ? t("tbx.removeBody", { size: size(tool.sizeBytes), cmd: tool.installCmd }) : t("tbx.removeBodyNoCmd", { size: size(tool.sizeBytes) });
    if (!(await confirmAction({ title: t("tbx.removeTitle", { name: tool.name }), body, confirmLabel: t("common.remove"), danger: true }))) return;
    if (busy) return;
    requests.cancel();
    op = { s: "remove", id: tool.id };
    error = "";
    try {
      toolbox = await removeTool(tool, false);
      toast(t("tbx.removed", { name: tool.name }));
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data.code === "TOOLBOX_DEPENDENTS") {
        // Other packages need it: say which, and remove only on a second, explicit confirmation.
        if (await confirmAction({ title: t("tbx.dependentsTitle", { name: tool.name }), body: err.message, confirmLabel: t("tbx.removeAnyway"), danger: true })) {
          try {
            toolbox = await removeTool(tool, true);
            toast(t("tbx.removed", { name: tool.name }));
          } catch (second) {
            error = errorText(second);
          }
        }
      } else {
        error = errorText(err);
      }
    } finally {
      op = null;
      if (reloadPending) void load();
    }
  }

  async function removeTool(tool: ToolboxTool, force: boolean): Promise<ToolboxSnapshot> {
    const path = `sandbox/toolbox/${encodeURIComponent(tool.id)}${force ? "?force=1" : ""}`;
    return (await api<{ toolbox: ToolboxSnapshot }>(path, "DELETE")).toolbox;
  }

  $effect(() => {
    reloadKey;
    if (untrack(() => busy)) reloadPending = true;
    else void load();
    return () => { requests.cancel(); reloadPending = false; };
  });
</script>

{#snippet rescanAction()}
  <button class="btn sm" type="button" disabled={busy} aria-busy={op?.s === "scan"} onclick={rescan}>
    <span class:spin={op?.s === "scan"}><Icon name="refresh" size={14} /></span>{t("tbx.rescan")}
  </button>
{/snippet}

<Section title={t("tbx.title")} description={t("tbx.desc")} actions={toolbox ? rescanAction : undefined}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if toolbox}
    <div class="card">
      <div class="card-body form">
        <span class="tnum">{t("tbx.usage", { used: size(toolbox.totalBytes), cap: size(toolbox.maxBytes) })}</span>
        <progress class="share-bar" max="100" value={percent} aria-label={t("tbx.title")}>{percent}%</progress>
        {#if toolbox.over}<Notice tone="warn">{t("tbx.over")}</Notice>{/if}
        {#if toolbox.otherBytes > 0}<span class="field-hint">{t("tbx.other", { size: size(toolbox.otherBytes) })}</span>{/if}
      </div>
      {#if tools.length === 0}
        <Empty title={t("tbx.empty")} hint={t("tbx.emptyHint")} />
      {:else}
        <div class="table-scroll">
          <table class="table">
            <thead>
              <tr>
                <th>{t("tbx.col.name")}</th>
                <th>{t("tbx.col.kind")}</th>
                <th class="num">{t("tbx.col.size")}</th>
                <th>{t("tbx.col.lastUsed")}</th>
                <th>{t("tbx.col.installCmd")}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {#each tools as tool (tool.id)}
                <tr>
                  <td class="cell-title">
                    {tool.name}{#if tool.version}<span class="muted mono"> {tool.version}</span>{/if}
                    {#if tool.auto}<Badge title={t("tbx.autoHint")}>{t("tbx.auto")}</Badge>{/if}
                  </td>
                  <td class="cell-nowrap"><Badge outline>{kindLabel(tool.kind)}</Badge></td>
                  <td class="num tnum cell-nowrap">{size(tool.sizeBytes)}</td>
                  <td class="cell-nowrap">{tool.lastUsedAt ? relative(Date.parse(tool.lastUsedAt)) : t("tbx.neverUsed")}</td>
                  <td class="mono">{tool.installCmd || "—"}</td>
                  <td class="cell-nowrap"><button class="btn danger" type="button" disabled={busy} aria-busy={op?.s === "remove" && op.id === tool.id} onclick={() => remove(tool)}>{t("common.remove")}</button></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
      {#if toolbox.history.length}
        <div class="card-body">
          <span class="field-hint">{t("tbx.history", { items: toolbox.history.slice(-5).reverse().map((h) => h.installCmd ? `${h.name} (${h.installCmd})` : h.name).join("; ") })}</span>
        </div>
      {/if}
    </div>
  {:else if !error}
    <div class="card card-body"><span class="muted">{t("common.loading")}</span></div>
  {/if}
</Section>
