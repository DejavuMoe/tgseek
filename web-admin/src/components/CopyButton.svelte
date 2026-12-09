<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { copyText } from "../lib/ui.svelte";
  import Icon from "./Icon.svelte";

  let { value, label, size = "sm", text = false }: { value: string; label?: string; size?: "sm" | "md"; text?: boolean } = $props();
  let done = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function copy() {
    // The button itself confirms the copy; only a failure becomes a toast.
    if (!(await copyText(value, true))) return;
    done = true;
    clearTimeout(timer);
    timer = setTimeout(() => (done = false), 1600);
  }
</script>

<button class="btn ghost {size === 'sm' ? 'sm' : ''} {text ? '' : 'icon'}" class:ok-fg={done} type="button" title={label ?? t("common.copy")} aria-label={done ? t("common.copied") : (label ?? t("common.copy"))} onclick={copy}>
  <Icon name={done ? "check" : "copy"} size={14} />{#if text}{done ? t("common.copied") : (label ?? t("common.copy"))}{/if}
</button>
<!-- Announced once per copy; the label change alone is not read out. -->
<span class="sr-only" role="status">{done ? t("common.copied") : ""}</span>
