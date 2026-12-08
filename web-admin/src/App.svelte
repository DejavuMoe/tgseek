<script lang="ts">
  import Appearance from "./components/Appearance.svelte";
  import Dialog from "./components/Dialog.svelte";
  import Icon from "./components/Icon.svelte";
  import LogTerminal from "./components/LogTerminal.svelte";
  import Mark from "./components/Mark.svelte";
  import Toasts from "./components/Toasts.svelte";
  import { api, errorText, handleUnauthorized, setCsrf } from "./lib/api";
  import { t, type Key } from "./lib/i18n.svelte";
  import type { AuthState } from "./lib/types";
  import { route, toast, type Route } from "./lib/ui.svelte";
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
    if (phase === "app") { loginNote = t("common.sessionExpired"); phase = "login"; }
  });

  async function boot() {
    try {
      const me = await api<AuthState>("auth/me");
      setupRequired = me.setupRequired === true;
      if (me.authenticated && me.csrfToken) { enter(me); return; }
    } catch { /* show login */ }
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
    try { await api("auth/logout", "POST"); } catch (err) { toast(errorText(err), "danger"); }
    setCsrf("");
    phase = "login";
  }

  $effect(() => {
    const item = NAV.find((entry) => entry.id === route.current);
    document.title = phase === "app" && item ? t(item.label) + " - tgseek" : "tgseek " + t("brand.console");
  });

  // Each page starts at the top of the scrolling panel.
  $effect(() => {
    void route.current;
    main?.scrollTo({ top: 0 });
  });

  boot();
</script>

{#if phase === "login"}
  <Login onlogin={enter} note={loginNote} {setupRequired} />
{:else if phase === "setup"}
  <Setup ondone={enter} oncancel={logout} />
{:else if phase === "app"}
  <div class="app">
    <aside class="sidebar">
      <a class="brand" href="#/dashboard" aria-label={"tgseek " + t("brand.console")}>
        <Mark size={32} />
        <span class="brand-text"><span class="brand-name">tgseek</span><span class="brand-sub">{t("brand.tagline")}</span></span>
      </a>
      <nav class="nav" aria-label={t("nav.main")}>
        {#each NAV as item (item.id)}
          <a href="#/{item.id}" aria-current={route.current === item.id ? "page" : undefined}>
            <Icon name={item.icon} />{t(item.label)}
          </a>
        {/each}
      </nav>
      <div class="sidebar-footer">
        <Appearance accents={false} />
        <div class="footer-row">
          <div class="runtime" title={t("app.connected")}>
            <span class="dot ok live"></span><span class="truncate">tgseek {version || "…"}</span>
          </div>
          <button class="btn ghost sm" type="button" onclick={logout}><Icon name="logout" size={14} />{t("app.logout")}</button>
        </div>
      </div>
    </aside>
    <div class="workbench">
      <main class="main" bind:this={main}>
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
