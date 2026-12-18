<script lang="ts" module>
  import { t } from "../lib/i18n.svelte";
  export interface SelectOption<T> {
    value: T;
    label: string;
    /** Secondary line under the label. */
    hint?: string;
    disabled?: boolean;
  }

  let seq = 0;
</script>

<script lang="ts" generics="T extends string | number | boolean | null">
  import { untrack } from "svelte";
  import Icon from "./Icon.svelte";

  /**
   * The one dropdown of the console (the console has no native select element).
   * Button trigger + listbox panel; focus stays on the trigger and the active
   * option is announced through aria-activedescendant.
   * Keys: Up/Down/Home/End move, Enter/Space pick, Escape/Tab close, letters jump.
   * `controlled`: an `onchange` that returns `false` refuses the pick and the old value stays (no version counter
   * needed to revert); without it the return value is ignored, so `(v) => (flag = v)` keeps working.
   */
  let {
    options, value = $bindable(), onchange, controlled = false, placeholder, label = "", disabled = false,
    size = "md", mono = false, class: extra = "",
  }: {
    options: Array<SelectOption<T>>;
    value?: T;
    onchange?: (value: T) => unknown;
    controlled?: boolean;
    placeholder?: string;
    /** Accessible name when no visible label wraps the control. */
    label?: string;
    disabled?: boolean;
    size?: "md" | "sm";
    mono?: boolean;
    class?: string;
  } = $props();

  const id = "select-" + ++seq;
  const ROW = 32;
  /** A touch screen grows an option to the large control height (styles.css, pointer: coarse). */
  const ROW_COARSE = 44;
  const MAX_HEIGHT = 288;

  /** SM-11: the menu is closed, or open with the active option and the side it opens to. */
  type Listbox = { open: false } | { open: true; active: number; up: boolean };
  let listbox = $state<Listbox>({ open: false });
  const open = $derived(listbox.open);
  const up = $derived(listbox.open && listbox.up);
  const active = $derived(listbox.open ? listbox.active : -1);
  function setActive(index: number) {
    if (listbox.open) listbox = { ...listbox, active: index };
  }
  let root = $state<HTMLElement>();
  let trigger = $state<HTMLButtonElement>();
  let menu = $state<HTMLElement>();

  const selectedIndex = $derived(options.findIndex((option) => option.value === value));
  const selected = $derived(selectedIndex >= 0 ? options[selectedIndex] : undefined);

  /** Vertical room inside the nearest clipping ancestor (drawer body, scrolling panel, card). */
  function room(): { above: number; below: number } {
    const rect = trigger!.getBoundingClientRect();
    let top = 0;
    let bottom = window.innerHeight;
    for (let node = root?.parentElement ?? null; node; node = node.parentElement) {
      if (getComputedStyle(node).overflowY === "visible") continue;
      const box = node.getBoundingClientRect();
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
      break;
    }
    return { above: rect.top - top, below: bottom - rect.bottom };
  }

  /** Next enabled option from `from` in direction `step`; stays put at either end. */
  function step(from: number, direction: 1 | -1): number {
    for (let index = from + direction; index >= 0 && index < options.length; index += direction) {
      if (!options[index]!.disabled) return index;
    }
    return from;
  }

  function show() {
    if (disabled || open) return;
    const { above, below } = room();
    const row = window.matchMedia?.("(pointer: coarse)").matches ? ROW_COARSE : ROW;
    const needed = Math.min(Math.max(options.length, 1) * row + 8, MAX_HEIGHT) + 12;
    listbox = { open: true, up: below < needed && above > below, active: selectedIndex >= 0 ? selectedIndex : step(-1, 1) };
  }

  function hide(refocus = false) {
    listbox = { open: false };
    if (refocus) trigger?.focus();
  }

  function pick(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    hide(true);
    if (option.value === value) return;
    const before = value;
    value = option.value;
    const answer = onchange?.(option.value);
    if (controlled && answer === false) value = before;
  }

  // A control that turns disabled closes its menu; a list that shrank keeps the active option inside it.
  $effect(() => {
    if (!listbox.open) return;
    if (disabled) { untrack(() => hide()); return; }
    const last = options.length - 1;
    if (listbox.active <= last) return;
    // The last enabled option; none left: no active option.
    const clamped = step(last + 1, -1);
    untrack(() => setActive(clamped > last ? -1 : clamped));
  });

  /** Typed characters within a short pause form one search string ("ope" finds "openai"). */
  let typed = "";
  let typedAt = 0;

  function jumpTo(letter: string) {
    const now = Date.now();
    typed = now - typedAt > 700 ? letter.toLowerCase() : typed + letter.toLowerCase();
    typedAt = now;
    // A repeated single letter cycles through matches; a longer string searches from the current option.
    const cycling = typed.length > 1 && [...typed].every((char) => char === typed[0]);
    const wanted = cycling ? typed[0]! : typed;
    const order = [...options.keys()];
    const from = Math.max(wanted.length > 1 ? active : active + 1, 0);
    const rotated = [...order.slice(from), ...order.slice(0, from)];
    const hit = rotated.find((index) => !options[index]!.disabled && options[index]!.label.toLowerCase().startsWith(wanted));
    if (hit !== undefined) setActive(hit);
  }

  function onkeydown(event: KeyboardEvent) {
    if (disabled) return;
    const { key } = event;
    if (!open) {
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " ") { event.preventDefault(); show(); }
      return;
    }
    if (key === "Tab") { hide(); return; }
    if (key === "Escape") {
      // Only the menu closes; a drawer around it stays open.
      event.preventDefault();
      event.stopPropagation();
      hide();
    } else if (key === "ArrowDown") { event.preventDefault(); setActive(step(active, 1)); }
    else if (key === "ArrowUp") { event.preventDefault(); setActive(step(active, -1)); }
    else if (key === "Home") { event.preventDefault(); setActive(step(-1, 1)); }
    else if (key === "End") { event.preventDefault(); setActive(step(options.length, -1)); }
    else if (key === "Enter" || key === " ") { event.preventDefault(); pick(active); }
    else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) jumpTo(key);
  }

  // Firefox clicks a button on Space keyup even when keydown was handled.
  function onkeyup(event: KeyboardEvent) {
    if (event.key === " ") event.preventDefault();
  }

  function outside(event: PointerEvent) {
    if (open && root && !root.contains(event.target as Node)) hide();
  }

  /** Keeps focus on the trigger, and stops a wrapping <label> from re-clicking it. */
  function keep(event: Event) {
    event.preventDefault();
  }

  $effect(() => {
    if (open && active >= 0) menu?.children[active]?.scrollIntoView({ block: "nearest" });
  });
</script>

<svelte:window onpointerdown={outside} />
<div class="select {size === 'sm' ? 'sm' : ''} {extra}" class:open class:up bind:this={root}>
  <button
    bind:this={trigger}
    class="select-trigger"
    class:mono
    type="button"
    role="combobox"
    aria-haspopup="listbox"
    aria-expanded={open}
    aria-controls={open ? id : undefined}
    aria-label={label || undefined}
    aria-activedescendant={open && active >= 0 ? id + "-" + active : undefined}
    {disabled}
    onclick={() => (open ? hide() : show())}
    {onkeydown}
    {onkeyup}
    onblur={() => hide()}
  >
    <span class="select-value truncate" class:placeholder={!selected}>{selected?.label ?? placeholder ?? t("select.placeholder")}</span>
    <Icon name="chevron" size={14} />
  </button>
  {#if open}
    <!-- Keys are handled on the trigger, which keeps focus (combobox with aria-activedescendant). -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div bind:this={menu} class="select-menu" {id} role="listbox" tabindex="-1" aria-label={label || undefined} onmousedown={keep} onclick={keep}>
      {#each options as option, index (index)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          id={id + "-" + index}
          class="select-option"
          class:active={index === active}
          role="option"
          tabindex="-1"
          aria-selected={option.value === value}
          aria-disabled={option.disabled ? "true" : undefined}
          onclick={() => pick(index)}
          onpointermove={() => { if (!option.disabled && index !== active) setActive(index); }}
        >
          <span class="select-option-text">
            <span class:mono>{option.label}</span>
            {#if option.hint}<span class="select-option-hint">{option.hint}</span>{/if}
          </span>
          {#if option.value === value}<Icon name="check" size={14} />{/if}
        </div>
      {:else}
        <div class="select-empty">{t("select.empty")}</div>
      {/each}
    </div>
  {/if}
</div>
