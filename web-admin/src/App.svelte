<script lang="ts">
  import Badge from "./components/Badge.svelte";
  import Dialog from "./components/Dialog.svelte";
  import Icon from "./components/Icon.svelte";
  import Mark from "./components/Mark.svelte";
  import Toasts from "./components/Toasts.svelte";
  import { api, errorText, handleUnauthorized, setCsrf } from "./lib/api";
  import type { AuthState } from "./lib/types";
  import { applyTheme, route, theme, toast, type Route, type ThemePref } from "./lib/ui.svelte";
  import Automation from "./views/Automation.svelte";
  import Login from "./views/Login.svelte";
  import Memory from "./views/Memory.svelte";
  import Models from "./views/Models.svelte";
  import Permissions from "./views/Permissions.svelte";
  import Plugins from "./views/Plugins.svelte";
  import Setup from "./views/Setup.svelte";
  import Status from "./views/Status.svelte";
  import System from "./views/System.svelte";

  /** `setup`: signed in with the one-time token; nothing but the account setup is reachable. */
  let phase = $state<"boot" | "login" | "setup" | "app">("boot");
  /** True until the admin account exists: the login screen then asks for the one-time token. */
  let setupRequired = $state(false);
  let loginNote = $state("");
  let version = $state("");
  let main = $state<HTMLElement>();

  const NAV: Array<{ id: Route; label: string; icon: string }> = [
    { id: "status", label: "状态", icon: "activity" },
    { id: "models", label: "模型", icon: "cpu" },
    { id: "memory", label: "会话与记忆", icon: "message" },
    { id: "permissions", label: "权限", icon: "shield" },
    { id: "automation", label: "自动化", icon: "clock" },
    { id: "plugins", label: "插件与模板", icon: "plug" },
    { id: "system", label: "系统", icon: "settings" },
  ];
  const THEMES: Array<{ id: ThemePref; icon: string; label: string }> = [
    { id: "system", icon: "monitor", label: "跟随系统" },
    { id: "light", icon: "sun", label: "浅色" },
    { id: "dark", icon: "moon", label: "深色" },
  ];

  handleUnauthorized(() => {
    if (phase === "app") { loginNote = "会话已过期，请重新登录。"; phase = "login"; }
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
    const label = NAV.find((item) => item.id === route.current)?.label ?? "";
    document.title = phase === "app" ? label + " - tgseek" : "tgseek 管理后台";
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
      <a class="brand" href="#/status" aria-label="tgseek 管理后台">
        <Mark />
        <span class="brand-name">tgseek</span>
        <Badge outline>管理后台</Badge>
      </a>
      <nav class="nav" aria-label="主导航">
        {#each NAV as item (item.id)}
          <a href="#/{item.id}" aria-current={route.current === item.id ? "page" : undefined}>
            <Icon name={item.icon} />{item.label}
          </a>
        {/each}
      </nav>
      <div class="sidebar-footer">
        <div class="runtime" title="管理后台已连接">
          <span class="dot ok"></span><span class="truncate">tgseek {version || "…"}</span>
        </div>
        <div class="row">
          <div class="segmented icons" role="group" aria-label="主题">
            {#each THEMES as item (item.id)}
              <button type="button" aria-pressed={theme.pref === item.id} title={item.label} aria-label={item.label} onclick={() => applyTheme(item.id)}>
                <Icon name={item.icon} size={14} />
              </button>
            {/each}
          </div>
          <button class="btn ghost sm" type="button" onclick={logout}><Icon name="logout" size={14} />退出</button>
        </div>
      </div>
    </aside>
    <main class="main" bind:this={main}>
      <div class="container">
        {#key route.current}
          {#if route.current === "status"}<Status />
          {:else if route.current === "models"}<Models />
          {:else if route.current === "memory"}<Memory />
          {:else if route.current === "permissions"}<Permissions />
          {:else if route.current === "automation"}<Automation />
          {:else if route.current === "plugins"}<Plugins />
          {:else}<System />{/if}
        {/key}
      </div>
    </main>
  </div>
{/if}
<Dialog />
<Toasts />
