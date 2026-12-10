<script lang="ts">
  /**
   * A long identifier (model id, scope key, tool or secret name) on one line: it ends in an ellipsis instead of
   * breaking mid-name, the full text is the title, and it shrinks with its column rather than widening it.
   */
  let { text, mono = true }: { text: string; mono?: boolean } = $props();
</script>

<span class="line-clip" class:mono title={text}><span>{text}</span></span>
