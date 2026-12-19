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
  import { tick, untrack } from "svelte";
  import { anchorShows, canFloat, clearFloatGeometry, placeFloating, setFloatGeometry, visibleViewport } from "../lib/float";
  import Icon from "./Icon.svelte";

  /**
   * The one dropdown of the console (the console has no native select element).
   * Button trigger + listbox panel; focus stays on the trigger and the active
   * option is announced through aria-activedescendant. The open panel floats above every card, drawer and table
   * (top layer or <body>), placed in the visible viewport where it fits (lib/float.ts).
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

  /** SM-11: the menu is closed, or open with the active option. */
  type Listbox = { open: false } | { open: true; active: number };
  let listbox = $state<Listbox>({ open: false });
  const open = $derived(listbox.open);
  const active = $derived(listbox.open ? listbox.active : -1);
  function setActive(index: number) {
    if (listbox.open) listbox = { ...listbox, active: index };
  }
  let root = $state<HTMLElement>();
  let trigger = $state<HTMLButtonElement>();
  let menu = $state<HTMLElement>();
  /** The side of the trigger the menu opened to, for the tests and the stylesheet. */
  let side = $state<"below" | "above">("below");

  const selectedIndex = $derived(options.findIndex((option) => option.value === value));
  const selected = $derived(selectedIndex >= 0 ? options[selectedIndex] : undefined);

  /**
   * How the open menu escapes every card, drawer body and table that clips (overflow) or moves (transform) it:
   * `top`: the browser's top layer (`popover="manual"`), the element stays where it is in the page;
   * `portal`: no popover support, the element is moved under <body> while open and put back on close;
   * `inline`: no constructable stylesheet to place it with, it opens in the page flow under its trigger.
   */
  type Mode = "top" | "portal" | "inline";
  const mode: Mode = typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function"
    ? (canFloat() ? "top" : "inline")
    : canFloat() ? "portal" : "inline";

  /** Next enabled option from `from` in direction `step`; stays put at either end. */
  function step(from: number, direction: 1 | -1): number {
    for (let index = from + direction; index >= 0 && index < options.length; index += direction) {
      if (!options[index]!.disabled) return index;
    }
    return from;
  }

  function show() {
    if (disabled || open) return;
    listbox = { open: true, active: selectedIndex >= 0 ? selectedIndex : step(-1, 1) };
  }

  function hide(refocus = false) {
    if (listbox.open) listbox = { open: false };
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

  /** Measures the trigger and the menu's whole content, then puts the menu where it fits; closes when the trigger left the screen. */
  function place() {
    if (!menu || !trigger || mode === "inline") return;
    const box = trigger.getBoundingClientRect();
    if (!anchorShows(trigger, box)) { hide(); return; }
    const placement = placeFloating(box, menu.scrollHeight, visibleViewport());
    side = placement.side;
    setFloatGeometry(id, placement);
  }

  // While open: in the top layer (or under <body>), placed after the options are in, and placed again on every
  // scroll of any ancestor, a resize of the window or the visible viewport, or a change of the trigger's or the
  // menu's size, at most once a frame. Everything is taken away when it closes or the control goes.
  $effect(() => {
    if (!open || !menu || !root) return;
    const panel = menu;
    const home = root;
    if (mode === "portal") document.body.append(panel);
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); });
    };
    const onScroll = (event: Event) => {
      // Scrolling the list itself moves nothing.
      if (event.target instanceof Node && panel.contains(event.target)) return;
      schedule();
    };
    let shown = false;
    void tick().then(() => {
      if (!listbox.open || menu !== panel) return;
      // A popover measures nothing until it is shown; both happen before the next paint.
      if (mode === "top" && !panel.matches(":popover-open")) {
        try { panel.showPopover(); shown = true; } catch { /* already shown or detached */ }
      }
      place();
      reveal();
    });
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    if (trigger) observer?.observe(trigger);
    observer?.observe(panel);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      observer?.disconnect();
      if (shown || (mode === "top" && panel.matches(":popover-open"))) {
        try { panel.hidePopover(); } catch { /* already hidden */ }
      }
      if (mode === "portal" && panel.parentNode !== home) home.append(panel);
      clearFloatGeometry(id);
    };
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

  /** A press anywhere but the trigger and the menu closes it; the menu may sit outside the control (top layer, portal). */
  function outside(event: PointerEvent) {
    if (!open) return;
    const path = event.composedPath();
    if ((root && path.includes(root)) || (menu && path.includes(menu))) return;
    hide();
  }

  /** The option under a pointer event, from its index; the menu's own listeners work wherever the menu sits. */
  function optionIndex(event: Event): number {
    const node = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-index]") : null;
    return node && menu?.contains(node) ? Number(node.dataset.index) : -1;
  }

  /**
   * Pointer handling of the menu. Svelte delegates click events to the app's root, which a menu moved under <body>
   * would leave, so the menu listens itself. A press keeps focus on the trigger and stops a wrapping <label> from
   * re-clicking it.
   */
  function menuEvents(node: HTMLElement) {
    const keep = (event: Event) => event.preventDefault();
    const onclick = (event: MouseEvent) => {
      event.preventDefault();
      const index = optionIndex(event);
      if (index >= 0) pick(index);
    };
    const onmove = (event: PointerEvent) => {
      const index = optionIndex(event);
      if (index >= 0 && !options[index]?.disabled && index !== active) setActive(index);
    };
    node.addEventListener("mousedown", keep);
    node.addEventListener("click", onclick);
    node.addEventListener("pointermove", onmove);
    return {
      destroy() {
        node.removeEventListener("mousedown", keep);
        node.removeEventListener("click", onclick);
        node.removeEventListener("pointermove", onmove);
      },
    };
  }

  /** Keeps the active option in view by scrolling the list alone, never a card or drawer around it. */
  function reveal() {
    if (!menu || active < 0) return;
    const option = menu.querySelector<HTMLElement>("[data-index=\"" + active + "\"]");
    if (!option) return;
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < menu.scrollTop) menu.scrollTop = top - 4;
    else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight + 4;
  }

  $effect(() => {
    if (open && active >= 0) untrack(reveal);
  });
</script>

<svelte:window onpointerdown={outside} />
<div class="select {size === 'sm' ? 'sm' : ''} {extra}" class:open bind:this={root}>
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
  <!-- Keys are handled on the trigger, which keeps focus (combobox with aria-activedescendant); pointer events by menuEvents. -->
  <div bind:this={menu} class="select-menu {mode}" class:shown={open} data-side={side} {id} role="listbox" tabindex="-1"
    aria-label={label || undefined} popover={mode === "top" ? "manual" : undefined} use:menuEvents>
    {#if open}
      {#each options as option, index (index)}
        <div
          id={id + "-" + index}
          class="select-option"
          class:active={index === active}
          role="option"
          tabindex="-1"
          data-index={index}
          aria-selected={option.value === value}
          aria-disabled={option.disabled ? "true" : undefined}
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
    {/if}
  </div>
</div>
