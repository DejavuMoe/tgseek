<script lang="ts" module>
  import type { Capability, McpServerInput } from "../../lib/types";

  /** Values the "isolated sandbox" preset button fills in. */
  export const SANDBOX_PRESET: McpServerInput = {
    id: "sandbox",
    name: "代码隔离沙箱",
    url: "http://tgseek-sandbox:8788/mcp",
    allowPrivateNetwork: true,
    ownerDmOnly: true,
    capabilities: ["system"],
    timeoutMs: 60_000,
  };

  export const MCP_CAPABILITIES: Capability[] = ["chat", "mod", "task", "acl", "system"];
</script>

<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select, { type SelectOption } from "../../components/Select.svelte";
  import { api, createMcpServer, errorText, updateMcpServer } from "../../lib/api";
  import { CAPABILITY_HINTS, CAPABILITY_LABELS } from "../../lib/format";
  import type { McpServerView, Secret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { server = null, preset = null, onclose, onsaved }: {
    /** The server being edited; null adds a new one. */
    server?: McpServerView | null;
    /** Initial values for a new server, e.g. the sandbox preset. */
    preset?: McpServerInput | null;
    onclose: () => void;
    onsaved: (server: McpServerView) => void;
  } = $props();

  const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
  const HEADER_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
  const editing = server !== null;
  const sandbox = !editing && preset?.id === SANDBOX_PRESET.id && preset?.url === SANDBOX_PRESET.url;
  const start: McpServerInput = server ?? preset ?? {};

  let id = $state(start.id ?? "");
  let name = $state(start.name ?? "");
  let url = $state(start.url ?? "");
  let allowPrivateNetwork = $state(start.allowPrivateNetwork ?? false);
  let secretName = $state(start.secretName ?? "");
  let headerName = $state(start.headerName ?? "");
  let headerScheme = $state(start.headerScheme ?? "");
  let capabilities = $state<Capability[]>([...(start.capabilities ?? ["chat"])]);
  let ownerDmOnly = $state(start.ownerDmOnly ?? false);
  let timeoutSec = $state(Math.round((start.timeoutMs ?? 30_000) / 1000));
  let busy = $state(false);
  let error = $state("");

  let secrets = $state<Secret[]>([]);
  let vaultReady = $state(true);
  api<{ configured: boolean; secrets: Secret[] }>("secrets")
    .then((data) => { secrets = data.secrets; vaultReady = data.configured; })
    .catch(() => { vaultReady = false; });

  const secretOptions = $derived.by((): Array<SelectOption<string>> => {
    const options: Array<SelectOption<string>> = [{ value: "", label: "不使用凭据", hint: "匿名连接远程服务" }];
    for (const secret of secrets) {
      const granted = secret.allowedPlaybooks.includes("mcp:" + (id.trim() || "…"));
      options.push({ value: secret.name, label: secret.name, hint: granted ? "已授权给这个服务" : "需要在保险箱里授权给 mcp:" + (id.trim() || "<ID>") });
    }
    // A saved secret that the list no longer shows (deleted, or the vault is locked) stays selectable.
    if (secretName && !secrets.some((secret) => secret.name === secretName)) options.push({ value: secretName, label: secretName, hint: "保险箱里找不到这条凭据" });
    return options;
  });
  const chosenSecret = $derived(secrets.find((secret) => secret.name === secretName));
  const notGranted = $derived(!!chosenSecret && !!id.trim() && !chosenSecret.allowedPlaybooks.includes("mcp:" + id.trim()));

  function toggleCapability(cap: Capability, on: boolean) {
    capabilities = on ? [...new Set([...capabilities, cap])] : capabilities.filter((item) => item !== cap);
  }

  function validUrl(value: string): boolean {
    try {
      const target = new URL(value);
      return (target.protocol === "https:" || target.protocol === "http:") && !target.username && !target.password && !target.hash;
    } catch {
      return false;
    }
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    const cleanId = id.trim();
    const cleanUrl = url.trim();
    const header = headerName.trim();
    if (!editing && !ID_RE.test(cleanId)) { error = "ID 需要 1 到 48 位：小写字母、数字、下划线或连字符，并以字母或数字开头。"; return; }
    if (!name.trim()) { error = "请填写名称。"; return; }
    if (!validUrl(cleanUrl)) { error = "请填写 http 或 https 开头、不含账号密码和 # 片段的地址。"; return; }
    if (cleanUrl.startsWith("http:") && !allowPrivateNetwork) { error = "公网服务必须使用 https。只有勾选“允许连接 Docker 内网地址”时才能用 http。"; return; }
    if (header && !HEADER_RE.test(header)) { error = "请求头名称只能包含 HTTP 头允许的字符，例如 Authorization 或 X-Api-Key。"; return; }
    if (!capabilities.length) { error = "至少选择一项调用者需要的权限。"; return; }
    if (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) { error = "超时时间需要在 1 到 600 秒之间。"; return; }
    const body: McpServerInput = {
      name: name.trim(), url: cleanUrl, allowPrivateNetwork,
      secretName: secretName || null,
      headerName: secretName ? header || null : null,
      headerScheme: secretName ? headerScheme.trim() || null : null,
      capabilities, ownerDmOnly, timeoutMs: Math.round(timeoutSec * 1000),
    };
    busy = true;
    try {
      const saved = editing
        ? await updateMcpServer(server!.id, body)
        : await createMcpServer({ ...body, id: cleanId, enabled: true });
      toast(editing ? "已保存 " + saved.name : "已添加 " + saved.name + "，正在同步工具");
      onsaved(saved);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer
  title={editing ? "配置 MCP 服务" : sandbox ? "添加隔离沙箱" : "添加 MCP 服务"}
  subtitle={editing ? server!.name + "（" + server!.id + "）：保存后会重新同步工具" : "通过 MCP Streamable HTTP 连接远程工具服务"}
  {onclose}
>
  <form id="mcp-server-form" class="form" onsubmit={save}>
    {#if sandbox}
      <Notice>
        <div class="preset-hint">
          <strong>隔离沙箱（tgseek-sandbox）在独立容器里执行 Python / Bash，主容器保持 Distroless 无 shell。</strong>
          <ol>
            <li>在 <span class="mono">compose.yaml</span> 里取消 <span class="mono">tgseek-sandbox</span> 服务的注释，然后执行 <span class="mono">docker compose up -d</span>。</li>
            <li>在“系统 → 凭据保险箱”添加一条凭据，值与沙箱容器的访问令牌一致，并把使用方授权给 <span class="mono">mcp:sandbox</span>。</li>
            <li>回到这里选择那条凭据并保存。沙箱工具只有主人在私聊里可以调用。</li>
          </ol>
        </div>
      </Notice>
    {/if}

    <div class="form-grid">
      <Field label="ID" hint={editing ? "ID 创建后不能修改。" : "小写字母、数字、连字符。工具会注册为 mcp_<ID>_<工具名>。"}>
        <input class="input mono" bind:value={id} readonly={editing} maxlength="48" placeholder="sandbox" autocomplete="off" spellcheck="false" required />
      </Field>
      <Field label="名称" hint="显示在后台和工具说明里。">
        <input class="input" bind:value={name} maxlength="80" placeholder="代码隔离沙箱" autocomplete="off" required />
      </Field>
      <Field label="服务地址" span hint="MCP Streamable HTTP 端点。公网地址必须是 https；按 WEB_PROXY 与 SSRF 规则出站。">
        <input class="input mono" type="url" bind:value={url} placeholder="https://mcp.example.com/mcp" autocomplete="off" spellcheck="false" required />
      </Field>
    </div>

    <Checkbox bind:checked={allowPrivateNetwork} label="允许连接 Docker 内网地址（如 tgseek-sandbox）"
      description="只对这一个服务放开内网和 http 地址，用于同一 compose 网络里的 sidecar 容器。公网服务不要勾选。" />

    <div class="form-section">
      <span class="form-section-title">认证</span>
      {#if !vaultReady}
        <Notice tone="warn">凭据保险箱未配置或无法读取。需要认证的服务请先在 .env 里设置 SECRET_ENCRYPTION_KEY 并添加凭据。</Notice>
      {/if}
      <div class="form-grid">
        <Field label="保险箱凭据" span optional hint="凭据只在服务端发往这个地址，模型和后台都看不到明文。">
          <Select options={secretOptions} bind:value={secretName} label="保险箱凭据" mono />
        </Field>
        {#if secretName}
          <Field label="请求头名称" optional hint="默认 Authorization。">
            <input class="input mono" bind:value={headerName} maxlength="128" placeholder="Authorization" autocomplete="off" spellcheck="false" />
          </Field>
          <Field label="前缀" optional hint="默认 Bearer；X-Api-Key 这类请求头通常留空。">
            <input class="input mono" bind:value={headerScheme} maxlength="32" placeholder="Bearer" autocomplete="off" spellcheck="false" />
          </Field>
        {/if}
      </div>
      {#if notGranted}
        <Notice tone="warn"><span>凭据 <span class="mono">{secretName}</span> 还没有授权给 <span class="mono">mcp:{id.trim()}</span>。去“系统 → 凭据保险箱”编辑它，在使用方里加上这个服务，否则连接时不会带上凭据。</span></Notice>
      {/if}
    </div>

    <div class="form-section">
      <span class="form-section-title">谁可以调用</span>
      <Field label="调用者需要的权限" group hint="模型只会把这些工具交给拥有全部所选权限的调用者。代码执行类服务请只选“系统”。">
        <div class="check-list">
          {#each MCP_CAPABILITIES as cap (cap)}
            <Checkbox checked={capabilities.includes(cap)} onchange={(on) => toggleCapability(cap, on)}
              label={CAPABILITY_LABELS[cap] ?? cap} description={cap === "system" ? "只有主人拥有" : (CAPABILITY_HINTS[cap] ?? "")} meta={cap} metaMono />
          {/each}
        </div>
      </Field>
      <Checkbox bind:checked={ownerDmOnly} label="仅主人私聊可用" description="即使在群里有权限，也只有主人在和机器人的私聊里能调用这些工具。" />
    </div>

    <div class="form-grid">
      <Field label="超时（秒）" hint="单次工具调用的最长等待时间，1 到 600 秒。">
        <input class="input" type="number" min="1" max="600" step="1" bind:value={timeoutSec} />
      </Field>
    </div>

    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="mcp-server-form" disabled={busy}>
      {busy ? "保存中…" : editing ? "保存并同步" : "添加并同步"}
    </button>
  {/snippet}
</Drawer>
