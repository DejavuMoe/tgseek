<script lang="ts" module>
  /** Ctrl K on Windows and Linux, ⌘K on Apple systems: the hint shows the key the operator actually presses. */
  export const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
</script>

<script lang="ts">
  import { i18n, LANGS, setLang, t, type Key } from "../lib/i18n.svelte";
  import { EN, ZH } from "../lib/i18n/index";
  import { applyTheme, dialog, navigateSafely, route, setTerminal, terminal, type Route } from "../lib/ui.svelte";
  import Icon from "./Icon.svelte";
  import type { IconName } from "./icons.generated";

  /**
   * Command palette: one search box that reaches every page, tab and console action. It matches the label in
   * both console languages and the route ("agent/memory"), ignores case, spaces and punctuation, and accepts
   * letters typed in order ("lgset" finds "Logs settings"). With an empty box it lists the recent commands.
   */
  let { onclose, onlogout }: { onclose: () => void; onlogout: () => void } = $props();

  interface Command {
    id: string;
    /** Label key and, for a tab, the key of the page it belongs to. */
    label: Key;
    params?: Record<string, string>;
    parent?: Key;
    icon: IconName;
    group: "page" | "action";
    run: () => void;
    /** Extra words that should find it (an action's state, a route). */
    keywords?: string;
  }

  const PAGES: Array<{ route: Route; label: Key; icon: IconName; tabs?: Array<[string, Key]> }> = [
    { route: "dashboard", label: "nav.dashboard", icon: "grid" },
    { route: "channels", label: "nav.channels", icon: "hub" },
    { route: "models", label: "nav.models", icon: "cpu" },
    { route: "agent", label: "nav.agent", icon: "bot", tabs: [
      ["persona", "agent.tab.persona"], ["skills", "agent.tab.skills"], ["memory", "agent.tab.memory"], ["learning", "agent.tab.learning"], ["rbac", "agent.tab.rbac"],
    ] },
    { route: "extensions", label: "nav.extensions", icon: "puzzle", tabs: [["market", "ext.tab.market"], ["installed", "ext.tab.installed"], ["mcp", "ext.tab.mcp"]] },
    { route: "automation", label: "nav.automation", icon: "clock", tabs: [["jobs", "auto.section.jobs"], ["goals", "auto.section.goals"], ["tasks", "auto.section.tasks"], ["approvals", "auto.section.approvals"]] },
    { route: "system", label: "nav.system", icon: "shield", tabs: [
      ["general", "sys.tab.general"], ["sandbox", "sys.tab.sandbox"], ["account", "sys.tab.account"], ["vault", "sys.tab.vault"], ["network", "sys.tab.network"], ["search", "sys.tab.search"],
    ] },
  ];

  /** Keyboard and screen-reader users land on the new page, as after a click in the navigation. */
  const go = (to: Route, sub = "") => () => {
    void navigateSafely(to, sub).then(() => document.getElementById("main")?.focus({ preventScroll: true }));
  };

  const commands = $derived.by<Command[]>(() => {
    const list: Command[] = [];
    for (const page of PAGES) {
      list.push({ id: page.route, label: page.label, icon: page.icon, group: "page", run: go(page.route), keywords: page.route });
      for (const [sub, label] of page.tabs ?? []) {
        list.push({ id: page.route + "/" + sub, label, parent: page.label, icon: page.icon, group: "page", run: go(page.route, sub), keywords: page.route + "/" + sub });
      }
    }
    const other = LANGS.find((lang) => lang.id !== i18n.lang)!;
    list.push(
      { id: "theme:light", label: "palette.themeLight", icon: "sun", group: "action", run: () => applyTheme("light") },
      { id: "theme:dark", label: "palette.themeDark", icon: "moon", group: "action", run: () => applyTheme("dark") },
      { id: "theme:system", label: "palette.themeSystem", icon: "monitor", group: "action", run: () => applyTheme("system") },
      { id: "lang", label: "palette.language", params: { name: other.label }, icon: "languages", group: "action", run: () => setLang(other.id), keywords: "language 语言" },
      {
        id: "logs", label: terminal.open ? "palette.logsClose" : "palette.logsOpen", icon: "terminal", group: "action",
        run: () => setTerminal(!terminal.open), keywords: "logs terminal 日志 " + MOD_KEY + "+`",
      },
      { id: "logout", label: "app.logout", icon: "logout", group: "action", run: onlogout, keywords: "logout sign out 退出 登出" },
    );
    return list;
  });

  // ---- Matching -------------------------------------------------------------------

  /** Lower case, no spaces, punctuation or separators: "Agent & RBAC" and "agent/rbac" both give "agentrbac". */
  const fold = (text: string) => text.toLowerCase().replace(/[\s&/\xb7:：,，.。\-_>›()（）]+/g, "");

  const otherTable = $derived((i18n.lang === "en" ? ZH : EN) as Record<string, string>);

  const labelOf = (command: Command) => t(command.label, command.params);

  function haystacks(command: Command): string[] {
    const own = (command.parent ? t(command.parent) + " " : "") + labelOf(command);
    const foreign = (command.parent ? otherTable[command.parent] + " " : "") + (otherTable[command.label] ?? "").replace(/\{\w+\}/g, "");
    return [labelOf(command), own, foreign, (command.keywords ?? "") + " " + Object.values(command.params ?? {}).join(" ")].map(fold);
  }

  /** Higher is better; 0 means no match. Whole prefix > word inside > letters in order (closer together scores higher). */
  function score(command: Command, needle: string): number {
    let best = 0;
    for (const hay of haystacks(command)) {
      if (!hay) continue;
      if (hay.startsWith(needle)) best = Math.max(best, 100 - hay.length / 10);
      else if (hay.includes(needle)) best = Math.max(best, 70 - hay.indexOf(needle));
      else {
        let at = -1;
        let gaps = 0;
        for (const ch of needle) {
          const next = hay.indexOf(ch, at + 1);
          if (next < 0) { at = -2; break; }
          if (at >= 0) gaps += next - at - 1;
          at = next;
        }
        if (at !== -2) best = Math.max(best, 40 - Math.min(gaps, 39));
      }
    }
    return best;
  }

  // ---- Recent commands (kept between visits) ----------------------------------------

  const RECENT_KEY = "tgseek-admin-recent";
  function readRecent(): string[] {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
      return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string").slice(0, 5) : [];
    } catch {
      return [];
    }
  }
  function remember(id: string) {
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...readRecent().filter((other) => other !== id)].slice(0, 5)));
    } catch { /* storage unavailable */ }
  }
  const recent = readRecent();

  // ---- State ---------------------------------------------------------------------

  let query = $state("");
  let active = $state(0);
  let input = $state<HTMLInputElement>();
  let listbox = $state<HTMLElement>();

  /** The current page sorts first among equals: the place the operator is at needs no command. */
  const here = $derived(route.current + (route.sub ? "/" + route.sub : ""));

  const results = $derived.by<Array<{ command: Command; section: "recent" | "page" | "action" }>>(() => {
    const needle = fold(query);
    if (!needle) {
      const byId = new Map(commands.map((command) => [command.id, command]));
      const recents = recent.map((id) => byId.get(id)).filter((command): command is Command => Boolean(command));
      const seen = new Set(recents.map((command) => command.id));
      return [
        ...recents.map((command) => ({ command, section: "recent" as const })),
        ...commands.filter((command) => !seen.has(command.id) && (command.group === "action" || !command.parent))
          .map((command) => ({ command, section: command.group })),
      ];
    }
    return commands
      .map((command) => ({ command, value: score(command, needle) - (command.id === here ? 5 : 0) }))
      .filter((entry) => entry.value > 0)
      .sort((a, b) => b.value - a.value)
      .map(({ command }) => ({ command, section: command.group }));
  });

  // A new query starts at the best match.
  $effect(() => {
    void query;
    active = 0;
  });

  // The active option stays in view while the arrow keys move through a long list.
  $effect(() => {
    void active;
    listbox?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  });

  // Never over the confirm dialog: a command behind an open question would act before it is answered.
  $effect(() => {
    if (dialog.current) onclose();
  });

  // Focus goes into the box on open and back where it was on close (unless a command moved it on purpose).
  $effect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input?.focus();
    return () => { if (before?.isConnected && document.activeElement === document.body) before.focus({ preventScroll: true }); };
  });

  function run(index: number) {
    const entry = results[index];
    if (!entry) return;
    remember(entry.command.id);
    onclose();
    entry.command.run();
  }

  function onkeydown(event: KeyboardEvent) {
    const last = results.length - 1;
    if (event.key === "ArrowDown") { event.preventDefault(); active = active >= last ? 0 : active + 1; }
    else if (event.key === "ArrowUp") { event.preventDefault(); active = active <= 0 ? last : active - 1; }
    else if (event.key === "Home" && results.length) { event.preventDefault(); active = 0; }
    else if (event.key === "End" && results.length) { event.preventDefault(); active = last; }
    else if (event.key === "Enter") { event.preventDefault(); run(active); }
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onclose(); }
    // Only the box takes focus inside the palette: Tab stays here instead of reaching the page behind it.
    else if (event.key === "Tab") event.preventDefault();
  }

  const sectionLabel = (section: "recent" | "page" | "action") =>
    t(section === "recent" ? "palette.recent" : section === "page" ? "palette.pages" : "palette.actions");

  const SUGGESTIONS: Array<[Route, string, Key]> = [["models", "", "nav.models"], ["agent", "memory", "agent.tab.memory"], ["system", "vault", "sys.tab.vault"]];
</script>

<div class="backdrop palette-backdrop" role="presentation" onclick={onclose}></div>
<div class="palette" role="dialog" aria-modal="true" aria-label={t("palette.title")}>
  <div class="palette-search">
    <Icon name="search" size={16} />
    <input bind:this={input} bind:value={query} class="palette-input" type="text" role="combobox" autocomplete="off" spellcheck="false"
      aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list" aria-label={t("palette.title")}
      aria-activedescendant={results.length ? "palette-opt-" + active : undefined} placeholder={t("palette.placeholder")} {onkeydown} />
    <kbd class="kbd">Esc</kbd>
  </div>
  <div class="palette-list" id="palette-list" role="listbox" aria-label={t("palette.title")} bind:this={listbox}>
    {#each results as entry, index (entry.command.id)}
      {#if index === 0 || results[index - 1]!.section !== entry.section}
        <div class="palette-section" role="presentation">{sectionLabel(entry.section)}</div>
      {/if}
      <!-- Pointer movement (not the list scrolling under a still pointer) moves the highlight; keys stay in the box. -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div class="palette-option" class:active={index === active} id="palette-opt-{index}" data-index={index} role="option" aria-selected={index === active}
        tabindex="-1" onpointermove={() => (active = index)} onclick={() => run(index)}>
        <span class="palette-icon"><Icon name={entry.command.icon} /></span>
        <span class="palette-label truncate">
          {#if entry.command.parent}<span class="palette-parent">{t(entry.command.parent)}</span><Icon name="chevron-right" size={12} />{/if}
          {labelOf(entry.command)}
        </span>
        {#if entry.command.id === here}<span class="palette-here">{t("palette.here")}</span>{/if}
        {#if entry.command.id === "logs"}<kbd class="kbd">{MOD_KEY} `</kbd>{/if}
        {#if index === active}<Icon name="arrow-right" size={14} />{/if}
      </div>
    {:else}
      <!-- Zero results: say so and offer places most searches are after. -->
      <div class="palette-empty" role="presentation">
        <span class="empty-title">{t("palette.noMatch", { query: query.trim() })}</span>
        <span class="empty-hint">{t("palette.noMatchHint")}</span>
        <div class="row wrap palette-suggest">
          {#each SUGGESTIONS as [to, sub, label] (to + sub)}
            <button class="btn sm" type="button" onclick={() => { onclose(); go(to, sub)(); }}>{t(label)}</button>
          {/each}
        </div>
      </div>
    {/each}
  </div>
  <div class="palette-foot" aria-hidden="true">
    <span><kbd class="kbd">↑</kbd><kbd class="kbd">↓</kbd>{t("palette.move")}</span>
    <span><kbd class="kbd">↵</kbd>{t("palette.open")}</span>
    <span class="palette-foot-end"><kbd class="kbd">{MOD_KEY} K</kbd>{t("palette.toggle")}</span>
  </div>
</div>
