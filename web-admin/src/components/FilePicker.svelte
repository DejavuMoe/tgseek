<script lang="ts" module>
  import { t } from "../lib/i18n.svelte";
  let seq = 0;

  /** Human-readable size: 812 B, 12.4 KiB, 1.2 MiB. */
  export function formatBytes(bytes: number): string {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace(/\.0$/, "") + " KiB";
    return (bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "") + " MiB";
  }
</script>

<script lang="ts">
  import Icon from "./Icon.svelte";

  /**
   * The one file picker of the console: a drawn dropzone bar, never the OS file button.
   * The real file input is visually hidden and only opened from here. Click, Enter or
   * Space opens the system dialog; a file can also be dropped onto the bar.
   */
  let { file = $bindable(null), accept = "", label, hint = "", disabled = false, onpick, onclear }: {
    file?: File | null;
    /** Same syntax as the input's `accept`, e.g. `.json,application/json`. */
    accept?: string;
    /** Primary line shown while nothing is selected. */
    label?: string;
    /** Secondary line shown while nothing is selected. */
    hint?: string;
    disabled?: boolean;
    onpick?: (file: File) => void;
    onclear?: () => void;
  } = $props();

  const id = "file-" + ++seq;
  let input = $state<HTMLInputElement>();
  let dragging = $state(false);
  /** Why the last dropped file was ignored. */
  let rejected = $state("");

  /** Extensions and MIME types from `accept`; an empty list accepts anything. */
  const accepted = $derived(accept.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean));
  function allowed(candidate: File): boolean {
    if (!accepted.length) return true;
    const name = candidate.name.toLowerCase();
    const type = candidate.type.toLowerCase();
    return accepted.some((rule) => rule.startsWith(".") ? name.endsWith(rule)
      : rule.endsWith("/*") ? type.startsWith(rule.slice(0, -1)) : type === rule);
  }

  /** The system dialog can be switched to "all files", so a picked file is checked like a dropped one. */
  function take(next: File | undefined) {
    if (!next || disabled) return;
    if (!allowed(next)) { rejected = t("file.rejected", { name: next.name }); return; }
    rejected = "";
    file = next;
    onpick?.(next);
  }

  function open() {
    if (!disabled) input?.click();
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  }

  function onchange() {
    take(input?.files?.[0]);
    // Picking the same file again must fire `change` again.
    if (input) input.value = "";
  }

  function ondragover(event: DragEvent) {
    if (disabled) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    dragging = true;
  }

  function ondragleave(event: DragEvent) {
    // Leaving for a child element is not leaving the zone.
    const next = event.relatedTarget as Node | null;
    if (next && (event.currentTarget as HTMLElement).contains(next)) return;
    dragging = false;
  }

  function ondrop(event: DragEvent) {
    event.preventDefault();
    dragging = false;
    const dropped = event.dataTransfer?.files?.[0];
    if (!dropped) return;
    take(dropped);
  }

  function clear(event: MouseEvent) {
    event.stopPropagation();
    file = null;
    rejected = "";
    onclear?.();
  }
</script>

<div class="file-picker" class:dragging class:selected={file !== null} class:disabled>
  <input bind:this={input} class="sr-only" type="file" {id} {accept} {disabled} tabindex="-1" aria-hidden="true" {onchange} />
  <div class="file-drop" role="button" tabindex={disabled ? -1 : 0} aria-disabled={disabled}
    aria-label={file ? t("file.selected", { name: file.name }) : label ?? t("file.label")}
    onclick={open} {onkeydown} {ondragover} {ondragleave} {ondrop}>
    <span class="file-drop-icon"><Icon name={file ? "check" : "upload"} size={16} /></span>
    {#if file}
      <span class="file-drop-text">
        <span class="file-drop-name mono truncate" title={file.name}>{file.name}</span>
        <span class="file-drop-hint">{t("file.replace")}</span>
      </span>
      <span class="badge mono outline">{formatBytes(file.size)}</span>
    {:else}
      <span class="file-drop-text">
        <span class="file-drop-label">{dragging ? t("file.drop") : label ?? t("file.label")}</span>
        {#if rejected}<span class="file-drop-hint danger-fg" role="alert">{rejected}</span>
        {:else if hint}<span class="file-drop-hint">{hint}</span>{/if}
      </span>
    {/if}
  </div>
  {#if file}
    <button class="btn ghost icon sm file-drop-clear" type="button" aria-label={t("file.clear")} title={t("common.clear")} {disabled} onclick={clear}>
      <Icon name="x" size={14} />
    </button>
  {/if}
</div>
