<script lang="ts">
  import Appearance from "./components/Appearance.svelte";
  import CommandPalette, { MOD_KEY } from "./components/CommandPalette.svelte";
  import Dialog from "./components/Dialog.svelte";
  import Icon from "./components/Icon.svelte";
  import LogTerminal from "./components/LogTerminal.svelte";
  import Mark from "./components/Mark.svelte";
  import Toasts from "./components/Toasts.svelte";
  import { api, ApiError, errorText, handleUnauthorized, prefetch, setCsrf } from "./lib/api";
  import { t, type Key } from "./lib/i18n.svelte";
  import type { AuthState, RuntimeSettingsValues } from "./lib/types";
  import {
    clearUnsaved, confirmDiscard, connection, devMode, flushRemovals, navigate, navIntent, route, setTerminal, terminal, toast, type Route,
  } from "./lib/ui.svelte";
  import { tick } from "svelte";
  import Agent from "./views/Agent.svelte";
  import Automation from "./views/Automation.svelte";
  import Channels from "./views/Channels.svelte";
  import Dashboard from "./views/Dashboard.svelte";
  import Extensions from "./views/Extensions.svelte";
  import Login from "./views/Login.svelte";
  import Models from "./views/Models.svelte";
  import Setup from "./views/Setup.svelte";
  import System from "./views/System.svelte";

  /** `setup`: signed in with the one-time token; nothing but the account setup is reachable. */
  let phase = $state<"boot" | "login" | "setup" | "app">("boot");
  /** True until the admin account exists: the login screen then asks for the one-time token. */
  let setupRequired = $state(false);
  let loginNote = $state("");
  let version = $state("");
  let main = $state<HTMLElement>();
  /** Narrow screens: the sidebar is a slide-over drawer opened from the top bar. */
  let menuOpen = $state(false);
  let menuButton = $state<HTMLButtonElement>();
  let menuClose = $state<HTMLButtonElement>();
  /** The command palette (Ctrl K / ⌘K, or "/" outside a text field). */
  let paletteOpen = $state(false);

  const NAV: Array<{ id: Route; label: Key; icon: string }> = [
    { id: "dashboard", label: "nav.dashboard", icon: "grid" },
    { id: "channels", label: "nav.channels", icon: "hub" },
    { id: "models", label: "nav.models", icon: "cpu" },
    { id: "agent", label: "nav.agent", icon: "bot" },
    { id: "extensions", label: "nav.extensions", icon: "puzzle" },
    { id: "automation", label: "nav.automation", icon: "clock" },
    { id: "system", label: "nav.system", icon: "shield" },
  ];

  handleUnauthorized(() => {
    if (phase === "app" || phase === "setup") {
      loginNote = t("common.sessionExpired");
      // Nothing is left to save once the session is gone.
      clearUnsaved();
      phase = "login";
    }
  });

  async function boot() {
    try {
      const me = await api<AuthState>("auth/me");
      setupRequired = me.setupRequired === true;
      if (me.authenticated && me.csrfToken) { enter(me); return; }
    } catch (err) {
      // The service is down or unreachable: say so instead of showing a login form that cannot work.
      if (err instanceof ApiError && err.status === 0) loginNote = errorText(err);
    }
    phase = "login";
  }

  /** Called with the answer of `auth/me`, `auth/login` or `auth/complete-setup`. */
  function enter(state: AuthState) {
    setCsrf(state.csrfToken ?? "");
    loginNote = "";
    if (state.scope === "setup_only") { setupRequired = true; phase = "setup"; return; }
    setupRequired = false;
    phase = "app";
    api<{ version: string }>("overview").then((data) => { version = data.version; }).catch(() => {});
    // Development mode is shown on every page while it is on.
    api<{ settings: RuntimeSettingsValues }>("settings").then((data) => { devMode.on = data.settings.pluginDevMode === true; }).catch(() => {});
  }

  async function logout() {
    if (!(await confirmDiscard())) return;
    // Removals still inside their Undo window go out while the session is valid.
    await flushRemovals();
    try {
      await api("auth/logout", "POST");
    } catch (err) {
      // The session may still be valid on the service: stay signed in and say why.
      toast(errorText(err), "danger");
      return;
    }
    setCsrf("");
    phase = "login";
  }

  /** Section links ask before unsaved edits on the current screen are dropped. */
  async function go(event: MouseEvent, id: Route) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (route.current === id && !route.sub) { menuOpen = false; return; }
    if (!(await confirmDiscard())) return;
    menuOpen = false;
    navIntent.forward = true;
    location.hash = "#/" + id;
    // Keyboard and screen-reader users land on the new page, not on a link that is now hidden.
    queueMicrotask(() => main?.focus({ preventScroll: true }));
  }

  // Widening the window past the drawer breakpoint closes the drawer (its Escape handling would linger).
  $effect(() => {
    const wide = window.matchMedia("(min-width: 861px)");
    const onchange = () => { if (wide.matches) menuOpen = false; };
    wide.addEventListener("change", onchange);
    return () => wide.removeEventListener("change", onchange);
  });

  $effect(() => {
    const item = NAV.find((entry) => entry.id === route.current);
    document.title = phase === "app" && item ? t(item.label) + " - tgseek" : "tgseek " + t("brand.console");
  });

  // ---- Where the operator is: page direction and scroll positions ------------------------

  /** Pages enter from the side of the navigation they are on: further down the list slides up, and back. */
  let enterFrom = $state<"below" | "above" | "">("");
  let lastIndex = NAV.findIndex((entry) => entry.id === route.current);
  $effect.pre(() => {
    const index = NAV.findIndex((entry) => entry.id === route.current);
    enterFrom = index === lastIndex ? "" : index > lastIndex ? "below" : "above";
    lastIndex = index;
  });

  /**
   * Scroll position of every screen visited in this session (by its hash). A link or a command opens a screen at
   * the top; Back and Forward return to where the operator was, also once a slow list has grown tall enough.
   */
  const positions = new Map<string, number>();
  let restoring: (() => void) | null = null;
  const screenKey = () => location.hash.split("?")[0] || "#/dashboard";
  let shown = screenKey();

  function onscroll() {
    if (main && !restoring) positions.set(shown, main.scrollTop);
  }

  // A click on an in-console link goes forward too.
  $effect(() => {
    const mark = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("a[href^='#/']")) navIntent.forward = true;
    };
    document.addEventListener("click", mark, true);
    return () => document.removeEventListener("click", mark, true);
  });

  /** Scrolls to `top` as soon as the page is tall enough; gives up after 1.5 s or when the operator scrolls. */
  function restore(top: number) {
    restoring?.();
    const panel = main;
    if (!panel) return;
    const content = panel.firstElementChild;
    const attempt = () => {
      panel.scrollTo({ top });
      return panel.scrollHeight - panel.clientHeight >= top - 1;
    };
    if (attempt() || !content) return;
    const observer = new ResizeObserver(() => { if (attempt()) stop(); });
    const timer = setTimeout(() => stop(), 1500);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const type of ["wheel", "touchstart", "keydown"] as const) panel.removeEventListener(type, stop);
      restoring = null;
    };
    observer.observe(content);
    for (const type of ["wheel", "touchstart", "keydown"] as const) panel.addEventListener(type, stop, { passive: true });
    restoring = stop;
  }

  // A new screen opens at the top (or where Back left it), with the navigation drawer closed.
  $effect(() => {
    void route.current;
    void route.sub;
    const key = screenKey();
    if (key === shown) return;
    shown = key;
    const back = !navIntent.forward;
    navIntent.forward = false;
    menuOpen = false;
    void tick().then(() => {
      if (back && positions.has(key)) restore(positions.get(key)!);
      else { restoring?.(); main?.scrollTo({ top: 0 }); }
    });
  });

  // ---- Prefetch on hover intent ---------------------------------------------------------

  /** What each page asks for first; resting on its link fetches it, so the page opens with its data. */
  const PREFETCH: Partial<Record<Route, readonly string[]>> = {
    dashboard: ["overview", "providers", "channels", "jobs", "onboarding"],
    channels: ["channels", "secrets"],
    models: ["providers", "presets", "settings", "overview"],
  };
  let intent: ReturnType<typeof setTimeout> | undefined;
  /** A pointer passing over the list is not interest: only resting on a link for 80 ms (or focusing it) is. */
  function hoverIntent(id: Route, now = false) {
    clearTimeout(intent);
    const paths = PREFETCH[id];
    if (!paths || id === route.current) return;
    if (now) prefetch(paths);
    else intent = setTimeout(() => prefetch(paths), 80);
  }

  // While the service is unreachable, check every 10 s so the status dot recovers without another click.
  $effect(() => {
    if (phase !== "app" || connection.online) return;
    const timer = setInterval(() => { api("healthz").catch(() => {}); }, 10_000);
    return () => clearInterval(timer);
  });

  const currentLabel = $derived(t(NAV.find((entry) => entry.id === route.current)?.label ?? "nav.dashboard"));

  function openMenu() {
    menuOpen = true;
    queueMicrotask(() => menuClose?.focus());
  }

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    menuButton?.focus();
  }

  /** True when typing goes into a field (where "/" is a character, not a shortcut). */
  const typing = (target: EventTarget | null) =>
    target instanceof HTMLElement && (target.isContentEditable || /^(?:INPUT|TEXTAREA)$/.test(target.tagName));

  function onkeydown(event: KeyboardEvent) {
    if (phase !== "app") return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      paletteOpen = !paletteOpen;
      return;
    }
    if (event.key === "/" && !mod && !event.altKey && !paletteOpen && !typing(event.target) && !document.querySelector("[aria-modal='true']")) {
      event.preventDefault();
      paletteOpen = true;
      return;
    }
    if (mod && event.code === "Backquote") {
      event.preventDefault();
      setTerminal(!terminal.open);
      return;
    }
    if (event.key === "Escape" && menuOpen && !event.defaultPrevented) { event.preventDefault(); closeMenu(); }
  }

  function openPalette() {
    menuOpen = false;
    paletteOpen = true;
  }

  boot();
</script>

<svelte:window {onkeydown} />
{#if phase === "login"}
  <Login onlogin={enter} note={loginNote} {setupRequired} />
{:else if phase === "setup"}
  <Setup ondone={enter} oncancel={logout} />
{:else if phase === "app"}
  <div class="app" class:menu-open={menuOpen}>
    <a class="skip-link" href="#main" onclick={(event) => { event.preventDefault(); main?.focus(); }}>{t("app.skipToContent")}</a>
    <header class="mobile-bar">
      <a class="mobile-brand" href="#/dashboard" aria-label={"tgseek " + t("brand.console")}>
        <Mark size={26} /><span class="brand-name">tgseek</span>
      </a>
      <span class="mobile-title truncate" aria-hidden="true">{currentLabel}</span>
      <button class="btn ghost icon sm" type="button" aria-label={t("palette.title")} aria-haspopup="dialog" onclick={openPalette}><Icon name="search" size={17} /></button>
      <button class="btn ghost sm mobile-menu" type="button" bind:this={menuButton} aria-controls="app-sidebar"
        aria-expanded={menuOpen} aria-label={t("app.openMenu")} onclick={openMenu}>
        <Icon name="menu" size={18} /><span>{t("app.menu")}</span>
      </button>
    </header>
    {#if menuOpen}<div class="backdrop nav-backdrop" role="presentation" onclick={closeMenu}></div>{/if}
    <aside class="sidebar" id="app-sidebar">
      <div class="sidebar-head">
        <a class="brand" href="#/dashboard" aria-label={"tgseek " + t("brand.console")}>
          <Mark size={32} />
          <span class="brand-text"><span class="brand-name">tgseek</span><span class="brand-sub">{t("brand.tagline")}</span></span>
        </a>
        <button class="btn ghost icon sm sidebar-close" type="button" bind:this={menuClose} aria-label={t("app.closeMenu")} onclick={closeMenu}>
          <Icon name="x" />
        </button>
      </div>
      <button class="palette-trigger" type="button" aria-haspopup="dialog" aria-keyshortcuts={MOD_KEY === "⌘" ? "Meta+K" : "Control+K"} onclick={openPalette}>
        <Icon name="search" size={15} /><span class="grow truncate">{t("palette.trigger")}</span><kbd class="kbd">{MOD_KEY} K</kbd>
      </button>
      <nav class="nav" aria-label={t("nav.main")}>
        {#each NAV as item (item.id)}
          <a href="#/{item.id}" aria-current={route.current === item.id ? "page" : undefined} onclick={(event) => go(event, item.id)}
            onpointerenter={() => hoverIntent(item.id)} onpointerleave={() => clearTimeout(intent)} onfocus={() => hoverIntent(item.id, true)}>
            <Icon name={item.icon} />{t(item.label)}
          </a>
        {/each}
      </nav>
      <div class="sidebar-footer">
        <Appearance accents={false} />
        <div class="footer-row">
          <div class="runtime" title={connection.online ? t("app.connected") : t("app.disconnected")}>
            <span class="dot {connection.online ? 'ok live' : 'danger'}"></span><span class="truncate">tgseek {version || "…"}</span>
            <span class="sr-only">{connection.online ? t("app.connected") : t("app.disconnected")}</span>
          </div>
          <button class="btn ghost sm" type="button" onclick={logout}><Icon name="logout" size={14} />{t("app.logout")}</button>
        </div>
      </div>
    </aside>
    <div class="workbench">
      {#if devMode.on}
        <div class="dev-banner" role="status">
          <Icon name="alert" size={15} />
          <span class="grow"><strong>{t("pdev.banner")}</strong> {t("pdev.bannerBody")}</span>
          {#if route.current !== "extensions" || route.sub !== "installed"}
            <button class="btn sm" type="button" onclick={() => navigate("extensions", "installed")}>{t("pdev.bannerLink")}</button>
          {/if}
        </div>
      {/if}
      <main class="main" id="main" tabindex="-1" bind:this={main} {onscroll}>
        <div class="container">
          {#key route.current}
            <div class="page" class:from-below={enterFrom === "below"} class:from-above={enterFrom === "above"}>
              {#if route.current === "dashboard"}<Dashboard />
              {:else if route.current === "channels"}<Channels />
              {:else if route.current === "models"}<Models />
              {:else if route.current === "agent"}<Agent />
              {:else if route.current === "extensions"}<Extensions />
              {:else if route.current === "automation"}<Automation />
              {:else}<System />{/if}
            </div>
          {/key}
        </div>
      </main>
      <LogTerminal />
    </div>
  </div>
{/if}
{#if phase === "app" && paletteOpen}<CommandPalette onclose={() => (paletteOpen = false)} onlogout={logout} />{/if}
<Dialog />
<Toasts />

<style>
  /* While plugin development mode is on: a strip above every page, in the warning color. */
  .dev-banner {
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 8px 14px; flex-shrink: 0;
    border-radius: var(--r-lg); background: var(--warn-soft); color: var(--fg); font-size: 13px; line-height: 20px; overflow-wrap: anywhere;
  }
  .dev-banner > :global(svg) { flex-shrink: 0; color: var(--warn-fg); }
  .dev-banner > .grow { flex: 1 1 240px; }
  .dev-banner strong { font-weight: 600; }
</style>
