<script lang="ts" module>
  import type { Capability, McpScope, McpServerInput } from "../../lib/types";

  /** Every capability the service accepts, in the console's usual order. */
  export const MCP_CAPABILITIES: Capability[] = ["chat", "mod", "task", "acl", "code", "system"];
  export const MCP_SCOPES: McpScope[] = ["chat", "channel", "dm", "global"];
</script>

<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Notice from "../../components/Notice.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import SecretBinder from "../../components/SecretBinder.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { untrack } from "svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { dataOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import { editing as editingSave, invalidate, isSaving, runSteps, stepDone, type SaveState, type SaveStep } from "../../lib/save-pipeline";
  import { boundName, commit, fromFields } from "../../lib/secret-binding";
  import { createSecret, draftValid, releaseSecret, type SecretDraft } from "../../lib/secrets";
  import type { McpServerView, McpTransport, ProxyMode, Secret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { capHint, capLabel, PROXY_MODES, proxyModeLabel } from "../labels";

  let { server = null, existingIds = [], onclose, onsaved }: {
    /** The server being edited; null adds a new one. */
    server?: McpServerView | null;
    /** Ids already taken, so a new server never collides with (and grants secrets to) another one. */
    existingIds?: string[];
    onclose: () => void;
    onsaved: (server: McpServerView) => void;
  } = $props();

  const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
  // The same rules the service applies (src/mcp/types.ts), checked here so each field can say what is wrong.
  const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
  const RESERVED_HEADER_RE = /^(?:mcp-|proxy-|sec-|host$|connection$|content-|transfer-encoding$|accept$|origin$|cookie$|expect$|upgrade$|te$|trailer$|keep-alive$)/i;
  const HEADER_VALUE_RE = /^[\x20-\x7e]*$/;
  const SCHEME_RE = /^[A-Za-z0-9._~-]*$/;
  const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
  const RESERVED_ENV_RE = /^(?:PATH|HOME|PWD|LD_[A-Z_]*|DYLD_[A-Z_]*|NODE_OPTIONS|BUN_OPTIONS|PYTHONPATH|PYTHONSTARTUP)$/i;
  const editing = server !== null;
  /** The steps of a save, in order: a retry resumes after the last one that went through. */
  type Step = "create" | "grant" | "enable" | "patch";
  const STEP_ORDER: readonly Step[] = ["create", "grant", "enable", "patch"];
  const DEFAULT_COMMANDS = ["bunx", "npx", "uvx", "bun", "node", "uv", "python3"];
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
  // The secret field's bound values; `binding` is what they stand for (SM-16).
  let secretName = $state(server?.secretName ?? "");
  let secretDraft = $state<SecretDraft | null>(null);
  let secretPrevious = $state("");
  const binding = $derived(fromFields(secretName, secretDraft, secretPrevious));
  let headerName = $state(server?.headerName ?? "Authorization");
  let headerScheme = $state(server?.headerScheme ?? "Bearer");
  let proxyMode = $state<ProxyMode>(server?.proxyMode ?? "inherit");
  let allowPrivateNetwork = $state(server?.allowPrivateNetwork ?? false);
  let timeoutSec = $state(Math.round((server?.timeoutMs ?? 20_000) / 1000));
  let capabilities = $state<Capability[]>([...(server?.capabilities ?? ["system"])]);
  let scopes = $state<McpScope[]>([...(server?.scopes ?? ["dm"])]);
  let ownerDmOnly = $state(server?.ownerDmOnly ?? true);
  let trusted = $state(server?.trusted ?? false);
  let resources = $state(server?.resources ?? false);
  let enabled = $state(server?.enabled ?? false);
  /** SM-41: how far the save got; a failure part-way leaves the steps that went through in `done`. */
  let saveState = $state<SaveState<Step>>(editingSave);
  const busy = $derived(isSaving(saveState));
  /** The answer of a field check (validation), before anything is sent. */
  let error = $state("");
  const shownError = $derived(error || (saveState.s === "partial" ? saveState.message : ""));
  /** Field errors of the last save attempt, by field. */
  let errors = $state<Record<string, string>>({});
  /** The id the server was created with: once that step went through, a retry updates it instead of creating it again. */
  let createdId = $state<string | null>(null);
  const savedId = $derived(server?.id ?? (stepDone(saveState, "create") ? createdId : null));

  const snapshot = () => JSON.stringify([id, name, transport, url, command, args, env, envSecrets, headers, secretName, secretDraft, headerName, headerScheme, proxyMode, allowPrivateNetwork, timeoutSec, capabilities, scopes, ownerDmOnly, trusted, resources, enabled]);
  const initial = snapshot();
  const dirty = $derived(snapshot() !== initial);

  // The vault and the allowed commands keep their last good answer: a failed reload never hides the secret picker
  // or the command list in the middle of an edit.
  let secretsState = $state<AsyncState<{ configured: boolean; secrets: Secret[] }>>(idle);
  const secretsGuard = latest({ abortPrevious: false });
  async function loadSecrets() {
    const ticket = secretsGuard.begin();
    secretsState = loading(secretsState, ticket.gen);
    try {
      const data = await api<{ configured: boolean; secrets: Secret[] }>("secrets");
      secretsState = settle(secretsState, ticket.gen, { configured: data.configured, secrets: data.secrets }, Date.now());
    } catch (err) {
      secretsState = fail(secretsState, ticket.gen, errorText(err));
    }
  }
  void loadSecrets();
  const secrets = $derived(dataOf(secretsState)?.secrets ?? []);
  /** Not ready only when the vault says so, or when it could not be asked at all and nothing was ever read. */
  const vaultReady = $derived(dataOf(secretsState)?.configured ?? secretsState.status !== "error");

  let commandsState = $state<AsyncState<{ commands: string[]; missing: string[] }>>(idle);
  const commandsGuard = latest({ abortPrevious: false });
  async function loadCommands() {
    const ticket = commandsGuard.begin();
    commandsState = loading(commandsState, ticket.gen);
    try {
      const data = await api<{ stdioCommands?: string[]; stdioMissing?: string[] }>("mcp/transports");
      commandsState = settle(commandsState, ticket.gen, { commands: data.stdioCommands?.length ? data.stdioCommands : DEFAULT_COMMANDS, missing: data.stdioMissing ?? [] }, Date.now());
    } catch (err) {
      commandsState = fail(commandsState, ticket.gen, errorText(err));
    }
  }
  void loadCommands();
  const commands = $derived(dataOf(commandsState)?.commands ?? DEFAULT_COMMANDS);
  /** Allowed commands the image cannot start now (no Python until an owner installs one into the toolbox). */
  const missing = $derived(dataOf(commandsState)?.missing ?? []);

  const consumer = $derived("mcp:" + (id.trim() || "<id>"));
  const http = $derived(transport !== "stdio");

  /** What the grant step releases: the field's secret and the environment secrets. An edit of either after the step went through runs it again. */
  const grantKey = $derived(JSON.stringify([http ? boundName(binding) : null, envSecrets.trim()]));
  let seenGrantKey = untrack(() => grantKey);
  $effect(() => {
    const key = grantKey;
    untrack(() => {
      if (key === seenGrantKey) return;
      seenGrantKey = key;
      saveState = invalidate(saveState, "grant", STEP_ORDER);
    });
  });

  function toggle<T>(list: T[], item: T, on: boolean): T[] {
    return on ? [...new Set([...list, item])] : list.filter((entry) => entry !== item);
  }

  /**
   * `NAME<sep>value` lines into a map. `check` returns an error text for a bad pair; the first problem
   * (with its line number) is reported instead of the map.
   */
  function parseLines(text: string, sep: string, check: (key: string, value: string) => string): { map: Record<string, string>; error: string } {
    const map: Record<string, string> = {};
    const rows = text.split("\n");
    for (let index = 0; index < rows.length; index++) {
      const line = rows[index]!.trim();
      if (!line) continue;
      const cut = line.indexOf(sep);
      if (cut <= 0) return { map, error: t("mcpd.badLine", { n: index + 1, line }) };
      const key = line.slice(0, cut).trim();
      const value = line.slice(cut + 1).trim();
      const problem = check(key, value);
      if (problem) return { map, error: t("mcpd.lineError", { n: index + 1, error: problem }) };
      map[key] = value;
    }
    return { map, error: "" };
  }

  const envNameError = (key: string) => (ENV_NAME_RE.test(key) && !RESERVED_ENV_RE.test(key) ? "" : t("mcpd.errEnvName", { name: key }));
  const headerNameError = (key: string) => (HEADER_NAME_RE.test(key) && !RESERVED_HEADER_RE.test(key) ? "" : t("mcpd.errHeaderName", { name: key }));

  function urlError(value: string): string {
    try {
      const target = new URL(value);
      return (target.protocol === "https:" || target.protocol === "http:") && !target.username && !target.password && !target.hash ? "" : t("mcpd.errUrl");
    } catch {
      return t("mcpd.errUrl");
    }
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (isSaving(saveState)) return;
    error = "";
    const stdio = transport === "stdio";
    const found: Record<string, string> = {};
    const serverId = savedId ?? id.trim();
    if (!savedId) {
      if (!ID_RE.test(serverId)) found.id = t("mcpd.idHint");
      else if (existingIds.includes(serverId)) found.id = t("mcpd.errIdTaken", { id: serverId });
    }
    if (http) {
      found.url = urlError(url.trim());
      found.headerName = headerNameError(headerName.trim() || "Authorization");
      if (!SCHEME_RE.test(headerScheme.trim())) found.headerScheme = t("mcpd.errScheme");
    }
    const envParsed = stdio ? parseLines(env, "=", (key) => envNameError(key)) : { map: {}, error: "" };
    const secretParsed = stdio
      ? parseLines(envSecrets, "=", (key, value) => envNameError(key) || (vaultReady && !secrets.some((item) => item.name === value) ? t("mcpd.errSecretMissing", { name: value }) : ""))
      : { map: {}, error: "" };
    const headerParsed = http
      ? parseLines(headers, ":", (key, value) => headerNameError(key) || (HEADER_VALUE_RE.test(value) ? "" : t("mcpd.errHeaderValue", { name: key })))
      : { map: {}, error: "" };
    found.env = envParsed.error;
    found.envSecrets = secretParsed.error;
    found.headers = headerParsed.error;
    const timeout = Number(timeoutSec);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120) found.timeout = t("mcpd.errTimeout");
    if (!capabilities.length) found.caps = t("mcpd.errCaps");
    if (!scopes.length) found.scopes = t("mcpd.errScopes");
    if (http && secretDraft && !draftValid(secretDraft)) found.secret = t("secret.draftIncomplete", { field: t("mcpd.secret") });
    errors = Object.fromEntries(Object.entries(found).filter(([, text]) => text));
    if (Object.keys(errors).length) { error = t("mcpd.errFix"); return; }

    // A vault list that failed to load is read again before anything is released.
    if (secretsState.status !== "ready") await loadSecrets();
    const target = "mcp:" + serverId;
    const bound = http ? boundName(binding) : null;
    const body: McpServerInput = {
      name: name.trim() || serverId, transport,
      url: http ? url.trim() : null,
      command: stdio ? command : null,
      args: stdio ? args.split("\n").map((line) => line.trim()).filter(Boolean) : [],
      env: envParsed.map, envSecrets: secretParsed.map, headers: headerParsed.map,
      secretName: bound,
      headerName: headerName.trim() || "Authorization", headerScheme: headerScheme.trim(),
      proxyMode, allowPrivateNetwork, timeoutMs: timeout * 1000,
      capabilities, scopes, ownerDmOnly, trusted, resources, enabled,
    };
    const needsGrant = bound !== null || Object.keys(secretParsed.map).length > 0;
    let result = null as McpServerView | null;

    /** Releases the chosen secrets to this server; only ever called once the id belongs to it. */
    const grantStep: SaveStep<Step> = {
      id: "grant",
      key: grantKey,
      async run() {
        if (http) {
          // A drafted secret is created once: it ends bound as an existing one, so a retry never creates it again.
          const before = binding;
          const committed = await commit(before, secrets, target, { create: createSecret, release: releaseSecret });
          if (before.mode === "draft" && committed.binding.mode === "existing") {
            secretDraft = null;
            secretPrevious = "";
            secretName = committed.binding.name;
          }
        }
        for (const secretRef of Object.values(secretParsed.map)) {
          const secret = secrets.find((item) => item.name === secretRef);
          if (secret) await releaseSecret(secret, target);
        }
      },
    };
    const steps: SaveStep<Step>[] = [];
    if (savedId === null) {
      // Create first (switched off when secrets follow), so a secret is never released to an id the
      // service refuses or that belongs to another server; then grant, then switch on.
      steps.push({
        id: "create",
        async run() {
          result = (await api<{ server: McpServerView }>("mcp/servers", "POST", { id: serverId, ...body, enabled: needsGrant ? false : enabled })).server;
          createdId = serverId;
        },
      });
      if (needsGrant) {
        steps.push(grantStep);
        if (enabled) steps.push({ id: "enable", async run() { result = (await api<{ server: McpServerView }>("mcp/servers/" + enc(serverId), "PATCH", { enabled: true })).server; } });
      }
    } else {
      // The id already belongs to this server: grant before saving so its next sync can read the secrets.
      steps.push(grantStep);
      steps.push({ id: "patch", async run() { result = (await api<{ server: McpServerView }>("mcp/servers/" + enc(serverId), "PATCH", body)).server; } });
    }

    const outcome = await runSteps(steps, saveState, (next) => { saveState = next; }, errorText);
    const finished: McpServerView | null = result;
    if (outcome.s !== "saved" || finished === null) return;
    if (finished.status === "error") toast(t("mcpd.savedFailed", { name: finished.name, error: finished.lastError ?? t("mcp.unknownError") }), "danger");
    else toast(t("mcpd.saved", { name: finished.name }));
    onsaved(finished);
  }
</script>

<Drawer title={editing ? t("mcpd.editTitle", { name: server!.name }) : t("mcpd.createTitle")} subtitle={t("mcpd.sub")} wide {dirty} {busy} {onclose}>
  <form id="mcp-form" class="form" onsubmit={save} novalidate>
    <div class="form-grid">
      <Field label={t("mcpd.id")} hint={savedId ? "" : t("mcpd.idHint")} error={errors.id}><input class="input mono" bind:value={id} readonly={savedId !== null} required maxlength="32" autocomplete="off" spellcheck="false" placeholder="search" /></Field>
      <Field label={t("mcpd.name")} optional hint={t("mcpd.nameHint")}><input class="input" bind:value={name} maxlength="128" /></Field>
    </div>
    <Field label={t("mcpd.transport")} group>
      <Segmented label={t("mcpd.transport")} value={transport} onchange={(next) => (transport = next)}
        options={TRANSPORTS.map((value) => ({ value, label: t(value === "stdio" ? "mcpd.transport.stdio" : value === "sse" ? "mcpd.transport.sse" : "mcpd.transport.streamable-http") }))} />
    </Field>

    {#if http}
      <Field label={t("mcpd.url")} hint={t("mcpd.urlHint")} error={errors.url}><input class="input mono" type="url" bind:value={url} placeholder="https://mcp.example.com/mcp" required maxlength="2048" /></Field>
      <SecretBinder label={t("mcpd.secret")} hint={t("mcpd.secretHint", { id: id || "…" })} bind:name={secretName} bind:draft={secretDraft} bind:previous={secretPrevious} {secrets} {consumer} configured={vaultReady} />
      {#if errors.secret}<p class="form-error" role="alert">{errors.secret}</p>{/if}
      <div class="form-grid">
        <Field label={t("mcpd.headerName")} error={errors.headerName}><input class="input mono" bind:value={headerName} maxlength="128" spellcheck="false" /></Field>
        <Field label={t("mcpd.headerScheme")} optional error={errors.headerScheme}><input class="input mono" bind:value={headerScheme} maxlength="64" spellcheck="false" /></Field>
      </div>
      <Field label={t("mcpd.headers")} optional hint={t("mcpd.headersHint")} error={errors.headers}><textarea class="textarea mono" rows="3" bind:value={headers} spellcheck="false"></textarea></Field>
      <Field label={t("mcpd.proxy")} hint={t("mcpd.proxyHint")} group>
        <Segmented label={t("mcpd.proxy")} value={proxyMode} onchange={(next) => (proxyMode = next)} options={PROXY_MODES.map((mode) => ({ value: mode, label: proxyModeLabel(mode) }))} />
      </Field>
      <Checkbox bind:checked={allowPrivateNetwork} label={t("mcpd.privNet")} description={t("mcpd.privNetHint")} />
    {:else}
      <div class="form-grid">
        <Field label={t("mcpd.command")} hint={t("mcpd.commandHint")}><Select label={t("mcpd.command")} bind:value={command} mono options={commands.map((value) => ({ value, label: value }))} /></Field>
        <Field label={t("mcpd.args")} hint={t("mcpd.argsHint")}><textarea class="textarea mono" rows="3" bind:value={args} spellcheck="false" placeholder="-y&#10;@modelcontextprotocol/server-fetch"></textarea></Field>
      </div>
      {#if missing.includes(command)}<Notice tone="warn">{t("mcpd.commandMissing", { command })}</Notice>{/if}
      <Field label={t("mcpd.env")} optional hint={t("mcpd.envHint")} error={errors.env}><textarea class="textarea mono" rows="3" bind:value={env} spellcheck="false"></textarea></Field>
      <Field label={t("mcpd.envSecrets")} optional hint={t("mcpd.envSecretsHint", { id: id || "…" })} error={errors.envSecrets}><textarea class="textarea mono" rows="3" bind:value={envSecrets} spellcheck="false" placeholder="API_KEY=my-vault-secret"></textarea></Field>
    {/if}

    <div class="form-section">
      <Field label={t("mcpd.timeout")} hint={t("mcpd.timeoutHint")} error={errors.timeout}><input class="input tnum" type="number" min="1" max="120" step="1" required bind:value={timeoutSec} /></Field>
      <Field label={t("mcpd.caps")} hint={t("mcpd.capsHint")} error={errors.caps} group>
        <div class="check-list">
          {#each MCP_CAPABILITIES as cap (cap)}
            <Checkbox checked={capabilities.includes(cap)} onchange={(on) => (capabilities = toggle(capabilities, cap, on))} label={capLabel(cap)} description={capHint(cap)} />
          {/each}
        </div>
      </Field>
      <Field label={t("mcpd.scopes")} error={errors.scopes} group>
        <div class="check-list">
          {#each MCP_SCOPES as scope (scope)}
            <Checkbox checked={scopes.includes(scope)} onchange={(on) => (scopes = toggle(scopes, scope, on))} label={t(scope === "chat" ? "mcpd.scope.chat" : scope === "channel" ? "mcpd.scope.channel" : scope === "dm" ? "mcpd.scope.dm" : "mcpd.scope.global")} meta={scope} metaMono />
          {/each}
        </div>
      </Field>
      <Checkbox bind:checked={ownerDmOnly} label={t("mcpd.dmOnly")} description={t("mcpd.dmOnlyHint")} />
      <Checkbox bind:checked={trusted} label={t("mcpd.trusted")} description={t("mcpd.trustedHint")} />
      <Checkbox bind:checked={resources} label={t("mcpd.resources")} description={t("mcpd.resourcesHint")} />
      <Checkbox bind:checked={enabled} label={t("mcpd.enabled")} description={t("mcpd.enabledHint")} />
    </div>
    {#if shownError}<p class="form-error" role="alert">{shownError}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="mcp-form" disabled={busy}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
