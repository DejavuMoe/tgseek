<script lang="ts">
  /**
   * `provider / model` on one line, the same in every table, card and list. A long id ends in an ellipsis
   * instead of wrapping after the slash, and the full name is the title. The line shrinks with its column
   * (it never widens a table by itself); `strong` sets the model id in the weight of a table's primary text.
   */
  let { provider, model, strong = false }: { provider: string; model: string; strong?: boolean } = $props();
</script>

<span class="model-name line-clip" class:strong title={provider + "/" + model}><span><span class="provider">{provider}</span><span class="sep">/</span><span class="model-id">{model}</span></span></span>
