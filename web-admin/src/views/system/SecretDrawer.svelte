<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import GithubPatGuide from "../../components/GithubPatGuide.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { SECRET_KINDS } from "../../lib/format";
  import type { ConsumerType, Playbook, Secret, SecretConsumers } from "../../lib/types";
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
  const TYPE_LABELS: Record<ConsumerType, string> = { template: "任务模板", plugin: "扩展插件", tool: "插件工具" };
  const TYPE_HINTS: Record<ConsumerType, string> = {
    template: "核心注册的模板，按模板授权", plugin: "插件自身和它提供的模板", tool: "只给这一个工具使用",
  };

  const editing = secret !== null;
  const known = catalog?.consumers ?? [];
  const knownIds = new Set(known.map((consumer) => consumer.id));
  /** Older rows store a bare template id; it grants exactly what `template:<id>` grants. */
  const normalize = (id: string) => (id === "*" || /^(?:template|plugin|tool):/.test(id) ? id : "template:" + id);

  const groups = (["template", "plugin", "tool"] as const)
    .map((type) => ({ type, items: known.filter((consumer) => consumer.type === type)
      .sort((a, b) => Number(a.installed === false) - Number(b.installed === false)) }))
    .filter((group) => group.items.length);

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
  let customType = $state<ConsumerType>(catalog?.customConsumerTypes[0] ?? "template");
  let customId = $state("");
  let customError = $state("");
  let busy = $state(false);
  let error = $state("");

  const kind = $derived(kindChoice === "custom" ? customKind.trim() || "custom" : kindChoice);
  const need = $derived(allowed.map((id) => needs.get(id)).find(Boolean));
  const typeOptions = (catalog?.customConsumerTypes ?? (["template", "plugin", "tool"] as const))
    .map((type) => ({ value: type, label: TYPE_LABELS[type] ?? type, hint: TYPE_HINTS[type] }));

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

  function addCustom() {
    const raw = customId.trim();
    if (!CONSUMER_ID_RE.test(raw)) { customError = "标识只能用字母、数字、点、下划线和连字符，并以字母或数字开头。"; return; }
    const id = customType + ":" + raw;
    customError = "";
    customId = "";
    if (!knownIds.has(id) && !extras.includes(id)) extras = [...extras, id];
    toggle(id, true);
  }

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
      <span class="field-hint">只有勾选的模板、插件和工具能在运行时读取这条凭据。一个都不勾也可以保存，之后再分配。</span>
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
      {#if extras.length}
        <Field label="其他使用方" group hint="当前没有对应的模板、插件或工具在运行（插件已停用或尚未编译进来）。授权会保留，启用后继续有效。">
          <div class="check-list">
            {#each extras as id (id)}
              <Checkbox checked={allowed.includes(id)} onchange={(on) => toggle(id, on)}
                label={id === "*" ? "全部模板" : id.slice(id.indexOf(":") + 1)} meta={id === "*" ? "通配 *" : id} metaMono />
            {/each}
          </div>
        </Field>
      {/if}
      {#if !groups.length && !extras.length}
        <Notice>现在没有正在运行的模板、扩展插件或工具可以授权。可以先保存凭据，或者在下面手动填写使用方。</Notice>
      {/if}
      <div class="field" role="group" aria-label="添加自定义使用方">
        <span class="field-label">添加自定义使用方<span class="field-optional">可选</span></span>
        <div class="consumer-add">
          <Select label="使用方类型" options={typeOptions} bind:value={customType} />
          <input class="input mono" bind:value={customId} placeholder="标识，例如 github-watch" aria-label="使用方标识" autocomplete="off" spellcheck="false"
            onkeydown={(event) => { if (event.key === "Enter") { event.preventDefault(); addCustom(); } }} />
          <button class="btn" type="button" disabled={!customId.trim()} onclick={addCustom}>添加</button>
        </div>
        {#if customError}<span class="field-hint danger-fg">{customError}</span>
        {:else}<span class="field-hint">提前给还没启用的插件授权时使用，保存为 <span class="mono">{customType}:标识</span>。</span>{/if}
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
