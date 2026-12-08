<script lang="ts">
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, errorText } from "../../lib/api";
  import type { RuntimeSettingsValues } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /** Settings that used to live in `.env`; they are stored in the database and edited here. */
  let saved = $state<RuntimeSettingsValues | null>(null);
  let draft = $state<RuntimeSettingsValues | null>(null);
  let sensitive = $state("");
  let error = $state("");
  let busy = $state(false);

  const LOG_LEVELS = [
    { value: "debug" as const, label: "debug", hint: "最详细，排查问题时使用" },
    { value: "info" as const, label: "info", hint: "默认" },
    { value: "warn" as const, label: "warn" },
    { value: "error" as const, label: "error" },
  ];
  const DIRECT_ACCESS = [
    { value: "owner" as const, label: "仅主人", hint: "只有主人可以让机器人直连抓取网页" },
    { value: "all" as const, label: "所有人", hint: "有对话权限的成员都可以" },
    { value: "none" as const, label: "禁止", hint: "没有代理时不抓取网页" },
  ];

  function apply(values: RuntimeSettingsValues) {
    saved = values;
    draft = { ...values };
    sensitive = values.sensitiveValues.join("\n");
  }

  api<{ settings: RuntimeSettingsValues }>("settings")
    .then((data) => apply(data.settings))
    .catch((err) => { error = errorText(err); });

  const sensitiveList = $derived([...new Set(sensitive.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))]);
  const dirty = $derived(
    !!saved && !!draft && JSON.stringify({ ...draft, sensitiveValues: sensitiveList }) !== JSON.stringify(saved),
  );
  /** These are read when the process starts. */
  const needsRestart = $derived(
    !!saved && !!draft && (draft.webProxy !== saved.webProxy || draft.webDirectAccess !== saved.webDirectAccess ||
      draft.detectPublicIp !== saved.detectPublicIp || draft.allowDangerousPlugins !== saved.allowDangerousPlugins),
  );

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || busy) return;
    busy = true;
    error = "";
    const restart = needsRestart;
    try {
      const proxy = draft.webProxy?.trim() || null;
      const data = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", {
        ...draft, webProxy: proxy, sensitiveValues: sensitiveList,
      });
      apply(data.settings);
      toast(restart ? "已保存，代理、直连范围、公网地址检测和危险插件开关在重启服务后生效" : "已保存");
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Section title="运行设置" description="保存在数据库里，不再从环境变量读取。日志级别和限流立即生效；代理、直连范围、公网地址检测和危险插件开关在重启服务后生效。">
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if draft}
    <form class="card" onsubmit={save}>
      <div class="card-body form">
        <div class="form-grid three">
          <Field label="日志级别">
            <Select label="日志级别" options={LOG_LEVELS} bind:value={draft.logLevel} />
          </Field>
          <Field label="每个会话每分钟" hint="0 表示不限">
            <input class="input" type="number" min="0" max="10000" step="1" bind:value={draft.rateLimitChatPerMin} required />
          </Field>
          <Field label="每位用户每分钟" hint="0 表示不限">
            <input class="input" type="number" min="0" max="10000" step="1" bind:value={draft.rateLimitUserPerMin} required />
          </Field>
        </div>
        <div class="form-grid">
          <Field label="网页抓取代理" optional hint="socks5://、socks5h:// 或 http://。只用于机器人自己抓取网页和只读连接器；聊天通道和模型请求不走它。密码保存后只显示为 ***。">
            <input class="input mono" type="text" autocomplete="off" spellcheck="false" placeholder="socks5h://user:pass@host:1080" bind:value={draft.webProxy} />
          </Field>
          <Field label="没有代理时谁可以直连抓取">
            <Select label="直连范围" options={DIRECT_ACCESS} bind:value={draft.webDirectAccess} />
          </Field>
          <Field label="额外的敏感值" optional span hint="每行一个 IP、域名或主机名。它们只会出现在主人的私聊里，其他地方一律打码。">
            <textarea class="textarea mono" rows="3" spellcheck="false" bind:value={sensitive}></textarea>
          </Field>
        </div>
      </div>
      <div class="settings">
        <Setting title="自动检测服务器公网地址" description="启动时向 Cloudflare 查询本机的公网 IP，用来在回复和日志里打码。">
          <Switch checked={draft.detectPublicIp} label="自动检测服务器公网地址" onchange={(v) => { if (draft) draft.detectPublicIp = v; }} />
        </Setting>
        <Setting title="允许高危 MCP 工具" description="允许注册远程 MCP 服务标记为破坏性的工具。它们只有主人在私聊里可以使用。">
          <Switch checked={draft.allowDangerousPlugins} label="允许高危 MCP 工具" onchange={(v) => { if (draft) draft.allowDangerousPlugins = v; }} />
        </Setting>
      </div>
      <div class="card-footer">
        {#if dirty && needsRestart}<span>部分改动需要重启服务后生效。</span>{/if}
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy || !dirty} onclick={() => saved && apply(saved)}>还原</button>
        <button class="btn primary" type="submit" disabled={busy || !dirty}>{busy ? "保存中…" : "保存设置"}</button>
      </div>
    </form>
  {:else if !error}
    <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
  {/if}
</Section>
