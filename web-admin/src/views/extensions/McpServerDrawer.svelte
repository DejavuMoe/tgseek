<script lang="ts" module>
  import type { Capability, McpScope, McpServerInput } from "../../lib/types";

  export const MCP_CAPABILITIES: Capability[] = ["chat", "mod", "task", "acl", "system"];
  export const MCP_SCOPES: McpScope[] = ["chat", "channel", "dm", "global"];
</script>

<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import SecretBinder from "../../components/SecretBinder.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { createSecret, draftValid, releaseSecret, type SecretDraft } from "../../lib/secrets";
  import type { McpServerView, McpTransport, ProxyMode, Secret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { capHint, capLabel, PROXY_MODES, proxyModeLabel } from "../labels";

  let { server = null, onclose, onsaved }: {
    /** The server being edited; null adds a new one. */
    server?: McpServerView | null;
    onclose: () => void;
    onsaved: (server: McpServerView) => void;
  } = $props();

  const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
  const editing = server !== null;
  const TRANSPORTS: McpTransport[] = ["streamable-http", "sse", "stdio"];

  const lines = (map: Record<string, string>, glue: string) => Object.entries(map).map(([key, value]) => key + glue + value).join("\n");

  let id = $state(server?.id ?? "");
  let name = $state(server?.name ?? "");
  let transport = $state<McpTransport>(server?.transport ?? "streamable-http");
  let url = $state(server?.url ?? "");
  let command = $state(server?.command ?? "bunx");
  let args = $state((server?.args ?? []).join("\n"));
  let env = $state(lines(server?.env ?? {}, "="));
  let envSecrets = $state(lines(server?.envSecrets ?? {}, "="));
  let headers = $state(lines(server?.headers ?? {}, ": "));
  let secretName = $state(server?.secretName ?? "");
  let secretDraft = $state<SecretDraft | null>(null);
  let headerName = $state(server?.headerName ?? "Authorization");
  let headerScheme = $state(server?.headerScheme ?? "Bearer");
  let proxyMode = $state<ProxyMode>(server?.proxyMode ?? "inherit");
  let allowPrivateNetwork = $state(server?.allowPrivateNetwork ?? false);
  let timeoutSec = $state(Math.round((server?.timeoutMs ?? 20_000) / 1000));
  let capabilities = $state<Capability[]>([...(server?.capabilities ?? ["system"])]);
  let scopes = $state<McpScope[]>([...(server?.scopes ?? ["dm"])]);
  let ownerDmOnly = $state(server?.ownerDmOnly ?? true);
  let enabled = $state(server?.enabled ?? false);
  let busy = $state(false);
  let error = $state("");

  let secrets = $state<Secret[]>([]);
  let vaultReady = $state(true);
  let commands = $state<string[]>(["bunx", "npx", "uvx", "bun", "node", "uv", "python3"]);
  api<{ configured: boolean; secrets: Secret[] }>("secrets").then((data) => { secrets = data.secrets; vaultReady = data.configured; }).catch(() => { vaultReady = false; });
  api<{ stdioCommands?: string[] }>("mcp/transports").then((data) => { if (data.stdioCommands?.length) commands = data.stdioCommands; }).catch(() => {});

  const consumer = $derived("mcp:" + (id.trim() || "<id>"));
  const http = $derived(transport !== "stdio");

  function toggle<T>(list: T[], item: T, on: boolean): T[] {
    return on ? [...new Set([...list, item])] : list.filter((entry) => entry !== item);
  }

  /** `NAME<sep>value` lines into a map; reports the first malformed line. */
  function parsePairs(text: string, sep: RegExp): Record<string, string> | { bad: number; line: string } {
    const out: Record<string, string> = {};
    const rows = text.split("\n");
    for (let index = 0; index < rows.length; index++) {
      const line = rows[index]!.trim();
      if (!line) continue;
      const cut = line.search(sep);
      if (cut <= 0) return { bad: index + 1, line };
      out[line.slice(0, cut).trim()] = line.slice(cut + 1).trim();
    }
    return out;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    if (!editing && !ID_RE.test(id)) { error = t("mcpd.idHint"); return; }
    const envMap = transport === "stdio" ? parsePairs(env, /=/) : {};
    const secretMap = transport === "stdio" ? parsePairs(envSecrets, /=/) : {};
    const headerMap = http ? parsePairs(headers, /:/) : {};
    for (const parsed of [envMap, secretMap, headerMap]) {
      if ("bad" in parsed && typeof parsed.bad === "number") { error = t("mcpd.badLine", { n: parsed.bad, line: String(parsed.line) }); return; }
    }
    if (secretDraft && !draftValid(secretDraft)) { error = t("secret.draftIncomplete", { field: t("mcpd.secret") }); return; }
    busy = true;
    const target = "mcp:" + (editing ? server!.id : id);
    try {
      // Secrets are released first so the server's first sync can already read them.
      if (secretDraft && draftValid(secretDraft)) await createSecret(secretDraft, target);
      else if (http && secretName) {
        const secret = secrets.find((item) => item.name === secretName);
        if (secret) await releaseSecret(secret, target);
      }
      for (const name of Object.values(secretMap as Record<string, string>)) {
        const secret = secrets.find((item) => item.name === name);
        if (secret) await releaseSecret(secret, target);
      }
      const body: McpServerInput & { id?: string } = {
        name: name.trim() || (editing ? server!.id : id), transport,
        url: http ? url.trim() : null,
        command: transport === "stdio" ? command : null,
        args: transport === "stdio" ? args.split("\n").map((line) => line.trim()).filter(Boolean) : [],
        env: envMap as Record<string, string>, envSecrets: secretMap as Record<string, string>, headers: headerMap as Record<string, string>,
        secretName: http && (secretDraft?.name || secretName) ? (secretDraft?.name || secretName) : null,
        headerName: headerName.trim() || "Authorization", headerScheme: headerScheme.trim(),
        proxyMode, allowPrivateNetwork, timeoutMs: Math.round(Number(timeoutSec) * 1000),
        capabilities, scopes, ownerDmOnly, enabled,
      };
      const result = editing
        ? await api<{ server: McpServerView }>("mcp/servers/" + server!.id, "PATCH", body)
        : await api<{ server: McpServerView }>("mcp/servers", "POST", { id, ...body });
      toast(t("mcpd.saved", { name: result.server.name }));
      onsaved(result.server);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? t("mcpd.editTitle", { name: server!.name }) : t("mcpd.createTitle")} subtitle={t("mcpd.sub")} wide {onclose}>
  <form id="mcp-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <Field label={t("mcpd.id")} hint={editing ? "" : t("mcpd.idHint")}><input class="input mono" bind:value={id} readonly={editing} autocomplete="off" spellcheck="false" placeholder="search" /></Field>
      <Field label={t("mcpd.name")}><input class="input" bind:value={name} maxlength="128" /></Field>
    </div>
    <Field label={t("mcpd.transport")} group>
      <Segmented label={t("mcpd.transport")} value={transport} onchange={(next) => (transport = next)}
        options={TRANSPORTS.map((value) => ({ value, label: t(value === "stdio" ? "mcpd.transport.stdio" : value === "sse" ? "mcpd.transport.sse" : "mcpd.transport.streamable-http") }))} />
    </Field>

    {#if http}
      <Field label={t("mcpd.url")} hint={t("mcpd.urlHint")}><input class="input mono" type="url" bind:value={url} placeholder="https://mcp.example.com/mcp" required /></Field>
      <SecretBinder label={t("mcpd.secret")} hint={t("mcpd.secretHint", { id: id || "…" })} bind:name={secretName} bind:draft={secretDraft} {secrets} {consumer} configured={vaultReady} />
      <div class="form-grid">
        <Field label={t("mcpd.headerName")}><input class="input mono" bind:value={headerName} /></Field>
        <Field label={t("mcpd.headerScheme")} optional><input class="input mono" bind:value={headerScheme} /></Field>
      </div>
      <Field label={t("mcpd.headers")} optional hint={t("mcpd.headersHint")}><textarea class="textarea mono" rows="3" bind:value={headers} spellcheck="false"></textarea></Field>
      <Field label={t("mcpd.proxy")} hint={t("mcpd.proxyHint")} group>
        <Segmented label={t("mcpd.proxy")} value={proxyMode} onchange={(next) => (proxyMode = next)} options={PROXY_MODES.map((mode) => ({ value: mode, label: proxyModeLabel(mode) }))} />
      </Field>
      <Checkbox bind:checked={allowPrivateNetwork} label={t("mcpd.privNet")} description={t("mcpd.privNetHint")} />
    {:else}
      <div class="form-grid">
        <Field label={t("mcpd.command")} hint={t("mcpd.commandHint")}><Select label={t("mcpd.command")} bind:value={command} mono options={commands.map((value) => ({ value, label: value }))} /></Field>
        <Field label={t("mcpd.args")} hint={t("mcpd.argsHint")}><textarea class="textarea mono" rows="3" bind:value={args} spellcheck="false" placeholder="-y&#10;@modelcontextprotocol/server-fetch"></textarea></Field>
      </div>
      <Field label={t("mcpd.env")} optional hint={t("mcpd.envHint")}><textarea class="textarea mono" rows="3" bind:value={env} spellcheck="false"></textarea></Field>
      <Field label={t("mcpd.envSecrets")} optional hint={t("mcpd.envSecretsHint", { id: id || "…" })}><textarea class="textarea mono" rows="3" bind:value={envSecrets} spellcheck="false" placeholder="API_KEY=my-vault-secret"></textarea></Field>
    {/if}

    <div class="form-section">
      <Field label={t("mcpd.timeout")}><input class="input tnum" type="number" min="1" max="120" step="1" bind:value={timeoutSec} /></Field>
      <Field label={t("mcpd.caps")} hint={t("mcpd.capsHint")} group>
        <div class="check-list">
          {#each MCP_CAPABILITIES as cap (cap)}
            <Checkbox checked={capabilities.includes(cap)} onchange={(on) => (capabilities = toggle(capabilities, cap, on))} label={capLabel(cap)} description={capHint(cap)} />
          {/each}
        </div>
      </Field>
      <Field label={t("mcpd.scopes")} group>
        <div class="check-list">
          {#each MCP_SCOPES as scope (scope)}
            <Checkbox checked={scopes.includes(scope)} onchange={(on) => (scopes = toggle(scopes, scope, on))} label={t(scope === "chat" ? "mcpd.scope.chat" : scope === "channel" ? "mcpd.scope.channel" : scope === "dm" ? "mcpd.scope.dm" : "mcpd.scope.global")} meta={scope} metaMono />
          {/each}
        </div>
      </Field>
      <Checkbox bind:checked={ownerDmOnly} label={t("mcpd.dmOnly")} description={t("mcpd.dmOnlyHint")} />
      <Checkbox bind:checked={enabled} label={t("mcpd.enabled")} description={t("mcpd.enabledHint")} />
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="mcp-form" disabled={busy || (!editing && !id)}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
