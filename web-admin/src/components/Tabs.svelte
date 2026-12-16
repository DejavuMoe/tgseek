<script lang="ts" generics="T extends string">
  /**
   * Tab strip with a roving tab index: Tab reaches the selected tab only, Left/Right (and Home/End) move between
   * tabs and select them, as in every desktop tab control.
   *
   * The one control that switches what a page shows: a page's sections as a line (default), and a filter or a view
   * inside a section as pills (`pills`), so the two levels never look alike. Choosing a value (a setting, a chart's
   * metric) is `Segmented`, never this.
   */
  let { options, value, onchange, label, pills = false }: {
    options: Array<{ value: T; label: string; count?: number; title?: string }>; value: T; onchange: (value: T) => void; label: string; pills?: boolean;
  } = $props();

  let list = $state<HTMLElement>();

  // On a narrow screen the row scrolls: the selected tab is always in view.
  $effect(() => {
    const index = options.findIndex((option) => option.value === value);
    const tab = list?.querySelectorAll<HTMLElement>("[role='tab']")[index];
    if (!list || !tab) return;
    // Only the row moves, never the page.
    const edge = 32;
    if (tab.offsetLeft - edge < list.scrollLeft) list.scrollLeft = Math.max(0, tab.offsetLeft - edge);
    else if (tab.offsetLeft + tab.offsetWidth + edge > list.scrollLeft + list.clientWidth) list.scrollLeft = tab.offsetLeft + tab.offsetWidth + edge - list.clientWidth;
  });

  function onkeydown(event: KeyboardEvent) {
    const index = options.findIndex((option) => option.value === value);
    const last = options.length - 1;
    const next = event.key === "ArrowRight" ? (index >= last ? 0 : index + 1)
      : event.key === "ArrowLeft" ? (index <= 0 ? last : index - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? last : -1;
    if (next < 0 || next === index) return;
    event.preventDefault();
    onchange(options[next]!.value);
    // The selection may wait for an unsaved-changes question: focus follows the tab that was asked for.
    list?.querySelectorAll<HTMLElement>("[role='tab']")[next]?.focus();
  }
</script>

<div class="tabs" class:pills role="tablist" aria-label={label} tabindex="-1" bind:this={list} {onkeydown}>
  {#each options as option (option.value)}
    <button class="tab" type="button" role="tab" aria-selected={option.value === value} title={option.title} tabindex={option.value === value ? 0 : -1}
      onclick={() => onchange(option.value)}>
      {option.label}{#if option.count !== undefined}<span class="count">{option.count}</span>{/if}
    </button>
  {/each}
</div>
