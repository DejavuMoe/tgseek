<script lang="ts">
  import Dialog from "./components/Dialog.svelte";
  import Icon from "./components/Icon.svelte";
  import Mark from "./components/Mark.svelte";
  import Toasts from "./components/Toasts.svelte";
  import { api, errorText, handleUnauthorized, setCsrf } from "./lib/api";
  import { applyTheme, route, theme, toast, type Route, type ThemePref } from "./lib/ui.svelte";
  import Automation from "./views/Automation.svelte";
  import Login from "./views/Login.svelte";
  import Memory from "./views/Memory.svelte";
  import Models from "./views/Models.svelte";
  import Status from "./views/Status.svelte";
  import System from "./views/System.svelte";

  let phase = $state<"boot" | "login" | "app">("boot");
  let loginNote = $state("");
  let version = $state("");

  const NAV: Array<{ id: Route; label: string; icon: string }> = [
    { id: "status", label: "状态", icon: "activity" },
    { id: "models", label: "模型", icon: "cpu" },
    { id: "memory", label: "会话与记忆", icon: "message" },
    { id: "automation", label: "自动化", icon: "clock" },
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
      const me = await api<{ authenticated: boolean; csrfToken?: string }>("auth/me");
      if (me.authenticated && me.csrfToken) { enter(me.csrfToken); return; }
    } catch { /* show login */ }
    phase = "login";
  }

  function enter(csrf: string) {
    setCsrf(csrf);
    loginNote = "";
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
    document.title = phase === "app" ? label + " · tgseek 管理后台" : "tgseek 管理后台";
  });

  boot();
</script>

{#if phase === "login"}
  <Login onlogin={enter} note={loginNote} />
{:else if phase === "app"}
  <div class="shell">
    <aside class="sidebar">
      <a class="brand" href="#/status" aria-label="tgseek 管理后台">
        <Mark />
        <span><span class="brand-name">tgseek</span><span class="brand-sub">管理后台</span></span>
      </a>
      <nav class="nav" aria-label="主导航">
        {#each NAV as item (item.id)}
          <a href="#/{item.id}" aria-current={route.current === item.id ? "page" : undefined}>
            <Icon name={item.icon} />{item.label}
          </a>
        {/each}
      </nav>
      <div class="sidebar-foot">
        <div class="foot-row">
          <div class="seg theme-seg" role="group" aria-label="主题">
            {#each THEMES as item (item.id)}
              <button type="button" aria-pressed={theme.pref === item.id} title={item.label} aria-label={item.label} onclick={() => applyTheme(item.id)}>
                <Icon name={item.icon} size={14} />
              </button>
            {/each}
          </div>
          <button class="btn ghost sm" type="button" onclick={logout}><Icon name="logout" size={14} />退出登录</button>
        </div>
        <div class="foot-meta"><span class="dot ok"></span><span class="truncate">tgseek {version || "…"}</span></div>
      </div>
    </aside>
    <div class="main">
      <div class="page">
        {#key route.current}
          {#if route.current === "status"}<Status />
          {:else if route.current === "models"}<Models />
          {:else if route.current === "memory"}<Memory />
          {:else if route.current === "automation"}<Automation />
          {:else}<System />{/if}
        {/key}
      </div>
    </div>
  </div>
{/if}
<Dialog />
<Toasts />
