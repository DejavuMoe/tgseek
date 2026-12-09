<script lang="ts">
  import Appearance from "./components/Appearance.svelte";
  import Dialog from "./components/Dialog.svelte";
  import Icon from "./components/Icon.svelte";
  import LogTerminal from "./components/LogTerminal.svelte";
  import Mark from "./components/Mark.svelte";
  import Toasts from "./components/Toasts.svelte";
  import { api, ApiError, errorText, handleUnauthorized, setCsrf } from "./lib/api";
  import { t, type Key } from "./lib/i18n.svelte";
  import type { AuthState } from "./lib/types";
  import { clearUnsaved, confirmDiscard, connection, route, toast, type Route } from "./lib/ui.svelte";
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
  }

  async function logout() {
    if (!(await confirmDiscard())) return;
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
    if (route.current === id) { menuOpen = false; return; }
    if (!(await confirmDiscard())) return;
    menuOpen = false;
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

  // Each page starts at the top of the scrolling panel, with the navigation drawer closed.
  $effect(() => {
    void route.current;
    main?.scrollTo({ top: 0 });
    menuOpen = false;
  });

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

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && menuOpen && !event.defaultPrevented) { event.preventDefault(); closeMenu(); }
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
      <nav class="nav" aria-label={t("nav.main")}>
        {#each NAV as item (item.id)}
          <a href="#/{item.id}" aria-current={route.current === item.id ? "page" : undefined} onclick={(event) => go(event, item.id)}>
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
      <main class="main" id="main" tabindex="-1" bind:this={main}>
        <div class="container">
          {#key route.current}
            {#if route.current === "dashboard"}<Dashboard />
            {:else if route.current === "channels"}<Channels />
            {:else if route.current === "models"}<Models />
            {:else if route.current === "agent"}<Agent />
            {:else if route.current === "extensions"}<Extensions />
            {:else if route.current === "automation"}<Automation />
            {:else}<System />{/if}
          {/key}
        </div>
      </main>
      <LogTerminal />
    </div>
  </div>
{/if}
<Dialog />
<Toasts />
