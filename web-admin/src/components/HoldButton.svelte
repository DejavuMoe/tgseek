<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { errorText } from "../lib/api";
  import Icon from "./Icon.svelte";

  /**
   * DU-41: a destructive action without a confirmation dialog or a toast. The button fills while it is held
   * (pointer, Space or Enter) and acts when it is full; letting go earlier does nothing and says how it works.
   * What happened is shown in place: the button reads done before `ondone` runs, a failure is written beside it.
   */
  let {
    label, name, action, ondone, hint, doneLabel, icon, iconOnly = false, disabled = false, class: klass = "btn ghost danger",
  }: {
    /** The button's text (its tooltip when `iconOnly`). */
    label: string;
    /** The accessible name when the text alone does not say what is removed. */
    name?: string;
    action: () => Promise<unknown>;
    /** Runs once the button has shown that the action went through (refresh the list). */
    ondone?: () => void;
    /** What the action means, as the tooltip. */
    hint?: string;
    doneLabel?: string;
    icon?: string;
    iconOnly?: boolean;
    disabled?: boolean;
    class?: string;
  } = $props();

  const HOLD_MS = 900;
  const DONE_MS = 650;
  let phase = $state<"idle" | "holding" | "hint" | "busy" | "done">("idle");
  let error = $state("");
  let timer: ReturnType<typeof setTimeout> | undefined;

  function start() {
    if (disabled || phase === "busy" || phase === "done" || phase === "holding") return;
    clearTimeout(timer);
    error = "";
    phase = "holding";
    timer = setTimeout(() => void fire(), HOLD_MS);
  }

  /** Let go before it was full: nothing happens, and the button says what it wants. */
  function release() {
    if (phase !== "holding") return;
    clearTimeout(timer);
    phase = "hint";
    timer = setTimeout(() => { if (phase === "hint") phase = "idle"; }, 1800);
  }

  async function fire() {
    phase = "busy";
    try {
      await action();
      phase = "done";
      timer = setTimeout(() => { phase = "idle"; ondone?.(); }, DONE_MS);
    } catch (err) {
      phase = "idle";
      error = errorText(err);
    }
  }

  function keydown(event: KeyboardEvent) {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) start();
  }
  function keyup(event: KeyboardEvent) {
    if (event.key === " " || event.key === "Enter") release();
  }

  $effect(() => () => clearTimeout(timer));

  const done = $derived(doneLabel ?? t("hold.done"));
  const text = $derived(phase === "hint" ? t("hold.hint") : phase === "done" ? done : label);
</script>

<span class="hold-wrap">
  <button class="{klass} hold" class:holding={phase === "holding"} class:held={phase === "busy"} class:ok-fg={phase === "done"} type="button"
    disabled={disabled || phase === "busy"} aria-label={name ?? (iconOnly ? label : undefined)}
    title={hint ?? (iconOnly ? t("common.paren", { a: label, b: t("hold.hint") }) : t("hold.hint"))}
    onpointerdown={(event) => { if (event.isPrimary && event.button === 0) start(); }} onpointerup={release} onpointerleave={release} onpointercancel={release}
    onkeydown={keydown} onkeyup={keyup} onblur={release} oncontextmenu={(event) => { if (phase === "holding") event.preventDefault(); }}>
    {#if iconOnly}
      <Icon name={phase === "done" ? "check" : (icon ?? "check")} size={14} />
    {:else}
      <span class="hold-label row" class:away={phase === "hint" || phase === "done"}>{#if icon}<Icon name={icon} size={14} />{/if}{label}</span>
      {#if phase === "hint"}<span class="hold-over">{t("hold.short")}</span>{:else if phase === "done"}<span class="hold-over" title={done}><Icon name="check" size={14} /></span>{/if}
    {/if}
  </button>
  {#if iconOnly && (phase === "hint" || phase === "done")}<span class="hold-note" class:ok-fg={phase === "done"}>{text}</span>{/if}
  {#if error}<span class="hold-note danger-fg" role="alert">{error}</span>{/if}
  <!-- Announced once; the label change alone is not read out. -->
  <span class="sr-only" role="status">{phase === "done" ? done : phase === "hint" ? t("hold.hint") : ""}</span>
</span>
