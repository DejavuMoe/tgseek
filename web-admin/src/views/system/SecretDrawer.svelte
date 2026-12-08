<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import GithubPatGuide from "../../components/GithubPatGuide.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText, listMcpServers } from "../../lib/api";
  import { SECRET_KINDS } from "../../lib/format";
  import type { ConsumerType, Playbook, Secret, SecretConsumer, SecretConsumers } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { secret, playbooks, catalog, onclose, onsaved }: {
    secret: Secret | null; playbooks: Playbook[];
    /** Live consumers and guidance from `GET /api/secrets/consumers`; null when it could not be loaded. */
    catalog: SecretConsumers | null;
    onclose: () => void; onsaved: () => void;
  } = $props();

  const NAME_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
  const CONSUMER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
  const HEADER_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
  const TYPE_LABELS: Record<ConsumerType, string> = { template: "任务模板", plugin: "扩展插件", tool: "插件工具", mcp: "MCP 远程服务" };
  const TYPE_HINTS: Record<ConsumerType, string> = {
    template: "核心注册的模板，按模板授权", plugin: "插件自身和它提供的模板", tool: "只给这一个工具使用",
    mcp: "连接这个 MCP 服务时作为认证请求头发送",
  };
  const TYPES = ["template", "plugin", "tool", "mcp"] as const;

  const editing = secret !== null;
  const known = catalog?.consumers ?? [];
  const knownIds = new Set(known.map((consumer) => consumer.id));
  /** Older rows store a bare template id; it grants exactly what `template:<id>` grants. */
  const normalize = (id: string) => (id === "*" || /^(?:template|plugin|tool|mcp):/.test(id) ? id : "template:" + id);

  // MCP servers are listed by their own API; older servers' catalogs do not include them.
  let mcpConsumers = $state<SecretConsumer[]>([]);
  listMcpServers()
    .then((servers) => { mcpConsumers = servers.map((server) => ({ id: "mcp:" + server.id, type: "mcp" as const, label: server.name })); })
    .catch(() => {});
  const allKnown = $derived([...known, ...mcpConsumers.filter((consumer) => !knownIds.has(consumer.id))]);
  const allKnownIds = $derived(new Set(allKnown.map((consumer) => consumer.id)));
  /** Saved consumers nothing live lists, once the MCP list has had its say. */
  const shownExtras = $derived(extras.filter((id) => !allKnownIds.has(id)));

  const groups = $derived(TYPES
    .map((type) => ({ type, items: allKnown.filter((consumer) => consumer.type === type)
      .sort((a, b) => Number(a.installed === false) - Number(b.installed === false)) }))
    .filter((group) => group.items.length));

  // What each consumer expects, so picking one can fill in the kind. Templates from
  // extension plugins read secrets as their plugin (`plugin:<id>`).
  const needs = new Map<string, { kind: string; label: string; hint: string }>();
  for (const playbook of playbooks) {
    const consumer = knownIds.has("template:" + playbook.id) ? "template:" + playbook.id : "plugin:" + playbook.pluginId;
    const first = playbook.secrets[0];
    if (first && !needs.has(consumer)) needs.set(consumer, first);
  }

  const initial = [...new Set((secret?.allowedPlaybooks ?? []).map(normalize))];
  const isListedKind = (kind: string) => kind !== "custom" && SECRET_KINDS.some((item) => item.value === kind);

  let name = $state(secret?.name ?? "");
  let kindChoice = $state(secret ? (isListedKind(secret.kind) ? secret.kind : "custom") : "api_key");
  let customKind = $state(secret && !isListedKind(secret.kind) && secret.kind !== "custom" ? secret.kind : "");
  let kindTouched = $state(editing);
  let value = $state("");
  let description = $state(secret?.description ?? "");
  let headerHint = $state(secret?.headerHint ?? "");
  let allowed = $state<string[]>(initial);
  /** Saved or hand-added consumers that nothing live answers to right now (plugin switched off, not compiled in yet). */
  let extras = $state<string[]>(initial.filter((id) => !knownIds.has(id)));
  let query = $state("");
  let comboOpen = $state(false);
  let comboActive = $state(0);
  let comboMenu = $state<HTMLElement>();
  let customError = $state("");
  let busy = $state(false);
  let error = $state("");

  const kind = $derived(kindChoice === "custom" ? customKind.trim() || "custom" : kindChoice);
  const need = $derived(allowed.map((id) => needs.get(id)).find(Boolean));
  const customTypes: readonly ConsumerType[] = [...new Set<ConsumerType>([...(catalog?.customConsumerTypes ?? ["template", "plugin", "tool"]), "mcp"])];

  interface Suggestion { id: string; type: ConsumerType; label: string; create: boolean }
  /** Everything the combobox can suggest: live consumers, plus the templates and plugins behind them. */
  const suggestions: Suggestion[] = $derived.by(() => {
    const byId = new Map<string, Suggestion>();
    const add = (id: string, type: ConsumerType, label: string) => { if (!byId.has(id)) byId.set(id, { id, type, label, create: false }); };
    for (const consumer of allKnown) add(consumer.id, consumer.type, consumer.label);
    for (const playbook of playbooks) {
      if (playbook.pluginId) add("plugin:" + playbook.pluginId, "plugin", playbook.plugin || playbook.pluginId);
      if (knownIds.has("template:" + playbook.id)) add("template:" + playbook.id, "template", playbook.title);
    }
    return [...byId.values()];
  });
  const suggestionIds = $derived(new Set(suggestions.map((item) => item.id)));

  /** Filtered suggestions, then "create" rows for a typed id nothing installed answers to yet. */
  const comboOptions = $derived.by((): Suggestion[] => {
    const text = query.trim();
    const needle = text.toLowerCase();
    const matches = suggestions.filter((item) => !allowed.includes(item.id)
      && (!needle || item.id.toLowerCase().includes(needle) || item.label.toLowerCase().includes(needle)));
    const typed = /^([a-z]+):(.*)$/.exec(text);
    const typedType = typed && customTypes.includes(typed[1] as ConsumerType) ? (typed[1] as ConsumerType) : null;
    const bare = typedType ? typed![2]! : text;
    const creates = !CONSUMER_ID_RE.test(bare) ? [] : (typedType ? [typedType] : customTypes)
      .map((type) => ({ id: type + ":" + bare, type, label: bare, create: true }))
      .filter((item) => !suggestionIds.has(item.id) && !allowed.includes(item.id));
    return [...matches.slice(0, 50), ...creates];
  });

  function setKind(next: string) {
    if (isListedKind(next)) { kindChoice = next; return; }
    kindChoice = "custom";
    customKind = next === "custom" ? "" : next;
  }

  function toggle(id: string, on: boolean) {
    allowed = on ? [...new Set([...allowed, id])] : allowed.filter((item) => item !== id);
    const wanted = on ? needs.get(id) : undefined;
    if (wanted && !kindTouched) setKind(wanted.kind);
  }

  function addConsumer(id: string) {
    customError = "";
    query = "";
    comboActive = 0;
    if (!allKnownIds.has(id) && !extras.includes(id)) extras = [...extras, id];
    toggle(id, true);
  }

  function openCombo() {
    comboOpen = true;
    comboActive = 0;
  }

  function onComboKey(event: KeyboardEvent) {
    const { key } = event;
    const count = comboOptions.length;
    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      if (!comboOpen) { openCombo(); return; }
      if (count) comboActive = (comboActive + (key === "ArrowDown" ? 1 : count - 1)) % count;
    } else if (key === "Enter") {
      // Never submit the drawer form from the combobox.
      event.preventDefault();
      const option = comboOpen ? comboOptions[comboActive] : undefined;
      if (option) addConsumer(option.id);
      else if (query.trim()) customError = "标识只能用字母、数字、点、下划线和连字符，并以字母或数字开头；需要时写成 plugin:标识 这样的形式。";
    } else if (key === "Escape" && comboOpen) {
      // Only the list closes; the drawer stays open.
      event.preventDefault();
      event.stopPropagation();
      comboOpen = false;
    } else if (key === "Tab") comboOpen = false;
  }

  $effect(() => {
    if (comboActive >= comboOptions.length) comboActive = Math.max(0, comboOptions.length - 1);
  });
  $effect(() => {
    if (comboOpen) comboMenu?.children[comboActive]?.scrollIntoView({ block: "nearest" });
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    const cleanName = name.trim();
    const header = headerHint.trim();
    if (!NAME_RE.test(cleanName)) { error = "名称需要 2 到 48 位：小写字母、数字、下划线或连字符，并以字母或数字开头。"; return; }
    if (!editing && !value) { error = "新凭据需要填写值。"; return; }
    if (header && !HEADER_RE.test(header)) { error = "请求头名称只能包含字母、数字和连字符等 HTTP 头允许的字符，例如 X-Api-Key。"; return; }
    busy = true;
    try {
      await api("secrets", "POST", {
        name: cleanName, kind, allowedPlaybooks: allowed,
        description: description.trim() || null,
        headerHint: header || null,
        // Leaving the value out keeps the stored ciphertext; only the metadata changes.
        ...(value ? { value } : {}),
      });
      const replaced = value !== "";
      value = "";
      toast(editing ? (replaced ? "已替换 " + cleanName + " 的值" : "已更新 " + cleanName) : "已保存 " + cleanName);
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer
  title={editing ? "编辑凭据" : "添加凭据"}
  subtitle={editing ? (secret?.name ?? "") + "：可以只改说明和授权，值留空就保持不变" : "明文只在保存时传输一次，之后无法再查看"}
  {onclose}
>
  <form id="secret-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <Field label="名称" hint="小写字母、数字、连字符。任务和插件用这个名字引用它。">
        <input class="input mono" bind:value={name} readonly={editing} placeholder="github-ro-pat" autocomplete="off" spellcheck="false" required />
      </Field>
      <Field label="类型" hint="模板和插件按类型挑选凭据。">
        <Select options={SECRET_KINDS} value={kindChoice} onchange={(next) => { kindChoice = next; kindTouched = true; }} />
      </Field>
      {#if kindChoice === "custom"}
        <Field label="自定义类型标识" span optional hint="填模板或插件要求的类型，例如 token。留空保存为 custom。">
          <input class="input mono" bind:value={customKind} maxlength="128" placeholder="custom" autocomplete="off" spellcheck="false" oninput={() => (kindTouched = true)} />
        </Field>
      {/if}
    </div>

    {#if kind === "github_pat"}<GithubPatGuide guidance={catalog?.guidance.github_pat ?? null} />{/if}

    <Field label={need?.label ?? "值"} optional={editing} hint={editing ? "留空保持原密文不变。填写后会替换已保存的值。" : (need?.hint ?? "加密保存后无法再读出，只能替换。")}>
      <input class="input mono" type="password" bind:value={value} autocomplete="off" placeholder={editing ? "留空保持原密文不变" : "粘贴 Token 或密钥"} />
    </Field>

    <div class="form-grid">
      <Field label="说明" span optional hint="给自己看的备注：用途、权限范围、到期时间。不会发给模型。">
        <textarea class="textarea" rows="2" bind:value={description} maxlength="2000" placeholder="例如：只读，2027-06 到期，用于安全巡检"></textarea>
      </Field>
      <Field label="请求头提示" span optional hint="使用方应该把它放进哪个请求头，例如 Authorization 或 X-Api-Key。">
        <input class="input mono" bind:value={headerHint} maxlength="128" placeholder="Authorization" autocomplete="off" spellcheck="false" />
      </Field>
    </div>

    <div class="form-section">
      <span class="form-section-title">谁可以使用它</span>
      <span class="field-hint">只有勾选的模板、插件、工具和 MCP 远程服务能在运行时读取这条凭据。一个都不勾也可以保存，之后再分配。</span>
      {#each groups as group (group.type)}
        <Field label={TYPE_LABELS[group.type]} group>
          <div class="check-list">
            {#each group.items as consumer (consumer.id)}
              {@const suggested = consumer.installed === false}
              <Checkbox checked={allowed.includes(consumer.id)} onchange={(on) => toggle(consumer.id, on)} label={consumer.label}
                title={suggested ? "来自插件商店，还没有安装。可以提前授权，安装后直接生效。" : undefined}
                description={needs.has(consumer.id) ? "需要类型 " + needs.get(consumer.id)?.kind : suggested ? "商店条目，安装后才会读取这条凭据" : ""} meta={consumer.id} metaMono>
                {consumer.label}{#if suggested}<span class="consumer-tag"><Badge outline>{consumer.source === "marketplace" || !consumer.source ? "商店" : consumer.source} · 未安装</Badge></span>{/if}
              </Checkbox>
            {/each}
          </div>
        </Field>
      {/each}
      {#if shownExtras.length}
        <Field label="其他使用方" group hint="当前没有对应的模板、插件、工具或 MCP 服务在运行（已停用、已删除或尚未安装）。授权会保留，启用后继续有效。">
          <div class="check-list">
            {#each shownExtras as id (id)}
              <Checkbox checked={allowed.includes(id)} onchange={(on) => toggle(id, on)}
                label={id === "*" ? "全部模板" : id.slice(id.indexOf(":") + 1)} meta={id === "*" ? "通配 *" : id} metaMono />
            {/each}
          </div>
        </Field>
      {/if}
      {#if !groups.length && !shownExtras.length}
        <Notice>现在没有正在运行的模板、扩展插件、工具或 MCP 远程服务可以授权。可以先保存凭据，或者在下面手动填写使用方。</Notice>
      {/if}
      <div class="field" role="group" aria-label="添加自定义使用方">
        <span class="field-label">添加自定义使用方<span class="field-optional">可选</span></span>
        <div class="combo" class:open={comboOpen && comboOptions.length > 0}>
          <input class="input mono" bind:value={query} placeholder="搜索或输入标识，例如 plugin:github-watch" autocomplete="off" spellcheck="false"
            role="combobox" aria-label="使用方标识" aria-autocomplete="list" aria-controls="consumer-combo"
            aria-expanded={comboOpen && comboOptions.length > 0}
            aria-activedescendant={comboOpen && comboOptions.length ? "consumer-combo-" + comboActive : undefined}
            onfocus={openCombo} onclick={() => (comboOpen = true)} onblur={() => (comboOpen = false)}
            oninput={() => { customError = ""; comboOpen = true; comboActive = 0; }} onkeydown={onComboKey} />
          {#if comboOpen && comboOptions.length}
            <!-- Focus stays in the input (aria-activedescendant); mousedown is cancelled so picking never blurs it. -->
            <div bind:this={comboMenu} class="select-menu" id="consumer-combo" role="listbox" tabindex="-1" aria-label="可选使用方"
              onmousedown={(event) => event.preventDefault()}>
              {#each comboOptions as option, index (option.id + (option.create ? "+" : ""))}
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <div id={"consumer-combo-" + index} class="select-option" class:active={index === comboActive} role="option" tabindex="-1"
                  aria-selected={index === comboActive} onclick={() => addConsumer(option.id)} onpointermove={() => (comboActive = index)}>
                  <span class="select-option-text">
                    <span>{option.create ? "新建 " : ""}<span class="mono">{option.id}</span></span>
                    <span class="select-option-hint">{option.create ? (TYPE_LABELS[option.type] ?? option.type) + "：" + TYPE_HINTS[option.type] : option.label}</span>
                  </span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
        {#if customError}<span class="field-hint danger-fg">{customError}</span>
        {:else}<span class="field-hint">搜索已安装的模板、插件、工具和 MCP 服务，或输入还没启用的标识提前授权（保存为 <span class="mono">plugin:标识</span>、<span class="mono">mcp:服务ID</span> 等形式）。</span>{/if}
      </div>
      {#if !allowed.length}
        <Notice><span><strong>未分配。</strong>凭据会加密保存，但暂时没有任何模板、插件或工具能读取它。</span></Notice>
      {/if}
    </div>

    {#if secret?.bindings?.length}
      <div class="form-section">
        <span class="form-section-title">目的地绑定</span>
        <span class="field-hint">这条凭据只会发往下面的地址。绑定通过 API 管理，在这里保存不会改动它们。</span>
        <div class="picker">
          {#each secret.bindings as binding, index (index)}
            <div class="picker-item">
              <span class="mono truncate">{binding.consumer}</span>
              <span class="mono fg-2 grow truncate">{binding.origin}</span>
              {#if binding.header}<span class="mono fg-3">{binding.header}</span>{/if}
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="secret-form" disabled={busy || (!editing && !value)}>
      {busy ? "保存中…" : editing ? (value ? "保存并替换值" : "保存修改") : "保存凭据"}
    </button>
  {/snippet}
</Drawer>
