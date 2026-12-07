<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  let { tone = "info", children }: { tone?: "info" | "warn" | "danger"; children: Snippet } = $props();
</script>

<div class="notice {tone === 'info' ? '' : tone}" role={tone === "danger" ? "alert" : "status"}>
  <Icon name={tone === "info" ? "info" : "alert"} />
  <div class="notice-body">{@render children()}</div>
</div>
