<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import { ApiError, api, errorText } from "../../lib/api";
  import { count, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { ToolboxSnapshot, ToolboxTool } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  /** `reloadKey` changes when the cap is saved, so the bar shows the new limit; `onusage` hands every answer to the workbench's summary. */
  let { reloadKey, onusage }: { reloadKey: string; onusage?: (toolbox: ToolboxSnapshot) => void } = $props();

  let toolbox = $state<ToolboxSnapshot | null>(null);
  const requests = latest();
  // Every answer of the service also reaches the summary above the views.
  $effect(() => { if (toolbox) onusage?.(toolbox); });
  let op = $state<{ s: "scan" } | { s: "remove"; id: string } | null>(null);
  const busy = $derived(op !== null);
  let reloadPending = false;
  let error = $state("");

  const KINDS = ["deb", "npm", "uv", "binary", "browser", "other"] as const;
  const kindLabel = (kind: string) => (KINDS as readonly string[]).includes(kind) ? t(`tbx.kind.${kind}`) : kind;
  /** The kinds every toolbox is filled with; the others are offered once a tool of that kind is installed. */
  const MAIN_KINDS: readonly string[] = ["deb", "uv", "binary"];

  const percent = $derived(toolbox && toolbox.maxBytes > 0 ? Math.min(100, Math.round((toolbox.totalBytes / toolbox.maxBytes) * 100)) : 0);
  const tools = $derived([...(toolbox?.tools ?? [])].sort((a, b) => b.sizeBytes - a.sizeBytes));

  /**
   * IA-01: one browser or ffmpeg brings a few hundred Debian packages with it. The list is searched, leaves the
   * packages that were installed only as dependencies out until asked, and shows a page at a time.
   */
  const PAGE = 30;
  let query = $state("");
  let category = $state("");
  let hideAuto = $state(true);
  let shown = $state(PAGE);
  const categories = $derived([
    { value: "", label: t("tbx.allKinds") },
    ...KINDS.filter((kind) => MAIN_KINDS.includes(kind) || tools.some((tool) => tool.kind === kind)).map((kind) => ({ value: kind as string, label: kindLabel(kind) })),
  ]);
  const found = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    const ofKind = category ? tools.filter((tool) => tool.kind === category) : tools;
    if (!needle) return ofKind;
    return ofKind.filter((tool) => [tool.name, tool.version, tool.installCmd, kindLabel(tool.kind)].some((text) => text?.toLowerCase().includes(needle)));
  });
  /** Dependencies the box keeps out of the list, among what the search found. */
  const hidden = $derived(hideAuto ? found.filter((tool) => tool.auto).length : 0);
  const listed = $derived(hideAuto ? found.filter((tool) => !tool.auto) : found);
  const page = $derived(listed.slice(0, shown));
  // A new search or filter starts at its first page.
  $effect(() => {
    void query;
    void category;
    void hideAuto;
    shown = PAGE;
  });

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
        <div class="tbx-usage"><span class="tnum">{t("tbx.usage", { used: size(toolbox.totalBytes), cap: size(toolbox.maxBytes) })}</span><span class="fg-2 tnum">{percent}%</span></div>
        <progress class="share-bar wide" max="100" value={percent} aria-label={t("tbx.title")}>{percent}%</progress>
        {#if toolbox.over}<Notice tone="warn">{t("tbx.over")}</Notice>{/if}
        {#if toolbox.otherBytes > 0}<span class="field-hint">{t("tbx.other", { size: size(toolbox.otherBytes) })}</span>{/if}
      </div>
      {#if tools.length === 0}
        <Empty title={t("tbx.empty")} hint={t("tbx.emptyHint")} />
      {:else}
        <div class="card-body toolbar tbx-filter">
          <div class="search"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("tbx.search")} aria-label={t("tbx.search")} bind:value={query} /></div>
          <Select label={t("tbx.col.kind")} size="sm" options={categories} bind:value={category} />
          <Checkbox bind:checked={hideAuto} label={t("tbx.hideAuto")} title={t("tbx.autoHint")} />
          {#if hidden > 0}<Badge title={t("tbx.autoHint")}>{t("tbx.hiddenAuto", { n: hidden })}</Badge>{/if}
        </div>
      {/if}
      {#if tools.length > 0 && listed.length === 0}
        <Empty icon="search" title={t("tbx.noMatch")} hint={hidden > 0 ? t("tbx.noMatchHidden", { n: hidden }) : undefined} />
      {:else if tools.length > 0}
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
              {#each page as tool (tool.id)}
                <tr>
                  <td class="cell-title">
                    {tool.name}{#if tool.version}<span class="muted mono"> {tool.version}</span>{/if}
                    {#if tool.auto}<Badge title={t("tbx.autoHint")}>{t("tbx.auto")}</Badge>{/if}
                  </td>
                  <td class="cell-nowrap"><Badge outline>{kindLabel(tool.kind)}</Badge></td>
                  <td class="num tnum cell-nowrap">{size(tool.sizeBytes)}</td>
                  <td class="cell-nowrap">{tool.lastUsedAt ? relative(Date.parse(tool.lastUsedAt)) : t("tbx.neverUsed")}</td>
                  <td><span class="mono cell-text clamp-2" title={tool.installCmd}>{tool.installCmd || "—"}</span></td>
                  <td class="cell-nowrap"><button class="btn sm danger" type="button" disabled={busy} aria-busy={op?.s === "remove" && op.id === tool.id} onclick={() => remove(tool)}>{t("common.remove")}</button></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        {#if listed.length > page.length}
          <div class="card-body tbx-more">
            <button class="btn sm" type="button" onclick={() => (shown += PAGE)}>{t("tbx.more")}</button>
            <span class="fg-2 tnum">{t("tbx.showing", { shown: count(page.length), total: count(listed.length) })}</span>
          </div>
        {/if}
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

<style>
  .tbx-usage { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
  .tbx-filter { gap: 8px 12px; border-top: var(--hairline) solid var(--border); }
  .tbx-filter > .search { flex: 1 1 220px; max-width: 360px; }
  .tbx-more { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
</style>
