<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { copyText } from "../lib/ui.svelte";
  import Icon from "./Icon.svelte";

  let { value, label, size = "sm", text = false }: { value: string; label?: string; size?: "sm" | "md"; text?: boolean } = $props();
  let done = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function copy() {
    if (!(await copyText(value))) return;
    done = true;
    clearTimeout(timer);
    timer = setTimeout(() => (done = false), 1600);
  }
</script>

<button class="btn ghost {size === 'sm' ? 'sm' : ''} {text ? '' : 'icon'}" type="button" title={label ?? t("common.copy")} aria-label={label ?? t("common.copy")} onclick={copy}>
  <Icon name={done ? "check" : "copy"} size={14} />{#if text}{done ? t("common.copied") : (label ?? t("common.copy"))}{/if}
</button>
