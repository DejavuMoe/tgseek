<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { api, errorText } from "../../lib/api";
  import type { AuthState } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /** The admin account: password and the optional authenticator (TOTP). */
  let me = $state<AuthState | null>(null);
  let error = $state("");
  let busy = $state(false);

  let currentPassword = $state("");
  let newPassword = $state("");
  let confirm = $state("");

  let pending = $state<{ secret: string; otpauthUri: string } | null>(null);
  let code = $state("");
  let recoveryCodes = $state<string[]>([]);
  let disabling = $state(false);
  let disablePassword = $state("");

  async function load() {
    try {
      me = await api<AuthState>("auth/me");
    } catch (err) {
      error = errorText(err);
    }
  }
  load();

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await action();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  const changePassword = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      await api("auth/password", "POST", { currentPassword, newPassword });
      currentPassword = ""; newPassword = ""; confirm = "";
      toast("密码已修改，其他设备上的登录已退出");
    });
  };

  const startTotp = () => run(async () => {
    pending = await api<{ secret: string; otpauthUri: string }>("auth/totp/init", "POST", {});
    code = "";
  });

  const enableTotp = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      const data = await api<{ recoveryCodes: string[] }>("auth/totp/enable", "POST", { code: code.trim() });
      recoveryCodes = data.recoveryCodes;
      pending = null;
      code = "";
      await load();
    });
  };

  const disableTotp = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      await api("auth/totp/disable", "POST", { password: disablePassword, code: code.trim() });
      disabling = false;
      disablePassword = ""; code = "";
      recoveryCodes = [];
      toast("两步验证已停用");
      await load();
    });
  };
</script>

<Section title="管理员账户" description="登录管理后台用的账户。忘记密码时，在服务器上运行 tgseek --reset-admin 生成新的一次性令牌并重新设置。">
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if recoveryCodes.length}
    <Notice tone="warn">
      <span><strong>请保存这些恢复码。</strong>验证器不可用时，每个恢复码可以代替验证码登录一次。它们只显示这一次。</span>
      <ul class="recovery-codes mono">{#each recoveryCodes as item (item)}<li>{item}</li>{/each}</ul>
    </Notice>
  {/if}
  <div class="card">
    <dl class="kv">
      <dt>用户名</dt><dd class="mono">{me?.username ?? "…"}</dd>
      <dt>两步验证</dt>
      <dd>
        {#if me?.totpEnabled}
          <Badge tone="ok" dot>已启用</Badge><span class="fg-3">剩余 {me.recoveryCodesLeft ?? 0} 个恢复码</span>
          {#if !disabling}<button class="btn sm" type="button" onclick={() => { disabling = true; code = ""; }}>停用</button>{/if}
        {:else}
          <Badge dot>未启用</Badge>
          {#if !pending}<button class="btn sm" type="button" disabled={busy || !me} onclick={startTotp}>启用</button>{/if}
        {/if}
      </dd>
    </dl>
    {#if pending}
      <form class="card-body form" onsubmit={enableTotp}>
        <Notice>在验证器应用中手动添加下面的密钥（或导入 otpauth 链接），然后输入它显示的 6 位数字。</Notice>
        <div class="form-grid">
          <Field label="验证器密钥"><input class="input mono" type="text" readonly value={pending.secret} /></Field>
          <Field label="otpauth 链接"><input class="input mono" type="text" readonly value={pending.otpauthUri} /></Field>
          <Field label="验证码"><input class="input mono" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="7" bind:value={code} required /></Field>
        </div>
        <div class="row">
          <button class="btn primary" type="submit" disabled={busy || !code.trim()}>确认启用</button>
          <button class="btn ghost" type="button" onclick={() => (pending = null)}>取消</button>
        </div>
      </form>
    {/if}
    {#if disabling}
      <form class="card-body form" onsubmit={disableTotp}>
        <div class="form-grid">
          <Field label="当前密码"><input class="input" type="password" autocomplete="current-password" bind:value={disablePassword} required /></Field>
          <Field label="验证码或恢复码"><input class="input mono" type="text" autocomplete="one-time-code" bind:value={code} required /></Field>
        </div>
        <div class="row">
          <button class="btn danger" type="submit" disabled={busy || !disablePassword || !code.trim()}>停用两步验证</button>
          <button class="btn ghost" type="button" onclick={() => (disabling = false)}>取消</button>
        </div>
      </form>
    {/if}
    <form onsubmit={changePassword}>
      <div class="card-body form">
        <div class="form-grid three">
          <Field label="当前密码"><input class="input" type="password" autocomplete="current-password" bind:value={currentPassword} required /></Field>
          <Field label="新密码" hint="至少 10 个字符"><input class="input" type="password" autocomplete="new-password" minlength="10" bind:value={newPassword} required /></Field>
          <Field label="再次输入新密码"><input class="input" type="password" autocomplete="new-password" bind:value={confirm} required /></Field>
        </div>
      </div>
      <div class="card-footer">
        {#if confirm && confirm !== newPassword}<span class="danger-fg">两次输入的新密码不一致。</span>{/if}
        <span class="grow"></span>
        <button class="btn primary" type="submit" disabled={busy || !currentPassword || newPassword.length < 10 || confirm !== newPassword}>修改密码</button>
      </div>
    </form>
  </div>
</Section>
