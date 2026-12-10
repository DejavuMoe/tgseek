<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import ModelName from "../../components/ModelName.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, errorText } from "../../lib/api";
  import { compact, ms } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Provider, SlotName } from "../../lib/types";
  import { SLOT_ORDER, slotLabel } from "../labels";

  interface MockTool { name: string; description: string; result: string }
  interface ToolCall { round: number; name: string; arguments: unknown; kind: "skill" | "mock" | "unknown"; isError: boolean; result: string }
  interface Result {
    text: string; model: { providerId: string; modelId: string; protocol: string; slot: string | null };
    toolCalls: ToolCall[]; usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
    rounds: number; latencyMs: number; finishReason?: string; systemPrompt: string;
  }

  const TOOL_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

  let providers = $state<Provider[]>([]);
  let mode = $state<"slot" | "model">("slot");
  let slot = $state<SlotName>("chat");
  let providerId = $state("");
  let modelId = $state("");
  let message = $state("");
  let system = $state("");
  let persona = $state(true);
  let skills = $state(false);
  let tools = $state<MockTool[]>([]);
  let busy = $state(false);
  let error = $state("");
  let result = $state<Result | null>(null);
  let abort: AbortController | null = null;

  // Leaving the tab cancels a run: nobody would see the result, and the model call would keep costing tokens.
  $effect(() => () => abort?.abort());

  api<{ providers: Provider[] }>("providers").then((data) => { providers = data.providers.filter((p) => p.enabled); }).catch((err) => { error = errorText(err); });

  const providerOptions = $derived(providers.map((p) => ({ value: p.id, label: p.id, hint: p.protocol })));
  const modelOptions = $derived((providers.find((p) => p.id === providerId)?.models ?? []).filter((m) => m.enabled).map((m) => ({ value: m.modelId, label: m.displayName || m.modelId, hint: m.modelId })));
  const slotOptions = $derived(SLOT_ORDER.map((value) => ({ value, label: slotLabel(value) })));

  function addTool() {
    tools = [...tools, { name: "", description: "", result: "{}" }];
  }

  async function run(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    error = "";
    if (!message.trim()) { error = t("pg.errMessage"); return; }
    if (mode === "model" && (!providerId || !modelId)) { error = t("pg.errModel"); return; }
    const mock: Array<{ name: string; description: string; result: unknown }> = [];
    for (const tool of tools) {
      if (!TOOL_RE.test(tool.name.trim())) { error = t("pg.errToolName"); return; }
      let parsed: unknown = tool.result.trim();
      try { parsed = tool.result.trim() ? JSON.parse(tool.result) : null; } catch { error = t("pg.errToolJson", { name: tool.name }); return; }
      mock.push({ name: tool.name.trim(), description: tool.description.trim(), result: parsed });
    }
    busy = true;
    abort = new AbortController();
    try {
      const body: Record<string, unknown> = {
        message: message.trim(), persona, skills, tools: mock,
        ...(system.trim() ? { system } : {}),
        ...(mode === "slot" ? { slot } : { providerId, modelId }),
      };
      result = (await api<{ result: Result }>("playground/run", "POST", body, abort.signal)).result;
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) error = errorText(err);
    } finally {
      busy = false;
      abort = null;
    }
  }

  const kindLabel = (kind: ToolCall["kind"]) => t(kind === "skill" ? "pg.kind.skill" : kind === "mock" ? "pg.kind.mock" : "pg.kind.unknown");
  const pretty = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));
</script>

<Section title={t("pg.title")} description={t("pg.desc")}>
  <form class="card" onsubmit={run}>
    <div class="card-body form">
      <Field label={t("pg.target")} group>
        <Segmented label={t("pg.target")} value={mode} onchange={(v) => (mode = v)}
          options={[{ value: "slot", label: t("pg.byslot") }, { value: "model", label: t("pg.bymodel") }]} />
      </Field>
      <div class="form-grid">
        {#if mode === "slot"}
          <Field label={t("pg.slot")}><Select label={t("pg.slot")} options={slotOptions} value={slot} onchange={(v) => (slot = v)} /></Field>
        {:else}
          <Field label={t("pg.provider")}>
            <Select label={t("pg.provider")} options={providerOptions} value={providerId} placeholder={t("pg.pickProvider")} onchange={(v) => { providerId = v; modelId = ""; }} />
          </Field>
          <Field label={t("pg.model")}>
            <Select label={t("pg.model")} options={modelOptions} value={modelId} placeholder={t("pg.pickModel")} onchange={(v) => (modelId = v)} />
          </Field>
        {/if}
      </div>
      <Field label={t("pg.message")}>
        <textarea class="textarea" rows="4" maxlength="16000" placeholder={t("pg.messagePlaceholder")} bind:value={message}></textarea>
      </Field>
      <Field label={t("pg.system")} optional hint={t("pg.systemHint")}>
        <textarea class="textarea" rows="2" maxlength="16000" bind:value={system}></textarea>
      </Field>
    </div>
    <div class="settings">
      <Setting title={t("pg.persona")} description={t("pg.personaDesc")}><Switch checked={persona} label={t("pg.persona")} onchange={(v) => (persona = v)} /></Setting>
      <Setting title={t("pg.skills")} description={t("pg.skillsDesc")}><Switch checked={skills} label={t("pg.skills")} onchange={(v) => (skills = v)} /></Setting>
    </div>
    <div class="card-body form">
      <span class="form-section-title">{t("pg.tools")}</span>
      <span class="field-hint">{t("pg.toolsDesc")}</span>
      {#each tools as tool, index (index)}
        <div class="mock-tool">
          <div class="form-grid">
            <Field label={t("pg.toolName")}><input class="input mono" bind:value={tool.name} maxlength="64" placeholder="get_weather" autocomplete="off" spellcheck="false" /></Field>
            <Field label={t("pg.toolDesc")} optional><input class="input" bind:value={tool.description} maxlength="2000" /></Field>
            <Field label={t("pg.toolResult")} span><textarea class="textarea mono" rows="2" spellcheck="false" bind:value={tool.result}></textarea></Field>
          </div>
          <button class="btn sm ghost danger-fg" type="button" onclick={() => (tools = tools.filter((_, i) => i !== index))}><Icon name="trash" size={14} />{t("pg.toolRemove")}</button>
        </div>
      {/each}
      <div><button class="btn sm" type="button" disabled={tools.length >= 16} onclick={addTool}><Icon name="plus" size={14} />{t("pg.toolAdd")}</button></div>
      {#if error}<p class="form-error" role="alert">{error}</p>{/if}
    </div>
    <div class="card-footer">
      <span class="grow"></span>
      {#if busy}<button class="btn" type="button" onclick={() => abort?.abort()}>{t("pg.cancel")}</button>{/if}
      <button class="btn primary" type="submit" disabled={busy}>{#if busy}<span class="spin"><Icon name="loader" size={14} /></span>{t("pg.running")}{:else}<Icon name="play" size={14} />{t("pg.run")}{/if}</button>
    </div>
  </form>

  {#if result}
    <div class="card">
      <div class="card-body stack">
        <div class="row wrap">
          <ModelName provider={result.model.providerId} model={result.model.modelId} />
          <Badge outline>{result.model.protocol}</Badge>
          {#if result.model.slot}<Badge outline>{slotLabel(result.model.slot as SlotName)}</Badge>{/if}
          <Badge outline title={t("pg.latency")}>{ms(result.latencyMs)}</Badge>
          <Badge outline>{t("pg.rounds", { n: result.rounds })}</Badge>
          {#if result.finishReason}<Badge outline title={t("pg.finish")}>{result.finishReason}</Badge>{/if}
        </div>
        <div class="row wrap fg-3" title={t("pg.usage")}>
          <span class="tnum">{t("pg.tokensIn", { n: compact(result.usage.inputTokens) })}</span>
          <span class="tnum">{t("pg.tokensOut", { n: compact(result.usage.outputTokens) })}</span>
          {#if result.usage.cachedTokens}<span class="tnum">{t("pg.tokensCached", { n: compact(result.usage.cachedTokens) })}</span>{/if}
        </div>
        <div class="block-title">{t("pg.reply")}</div>
        <pre class="pre wrap">{result.text || t("pg.empty")}</pre>
        <div class="block-title">{t("pg.trace")}</div>
        {#if result.toolCalls.length}
          <div class="timeline">
            {#each result.toolCalls as call, index (index)}
              <div class="timeline-item">
                <span class="dot {call.isError ? 'danger' : call.kind === 'unknown' ? 'warn' : 'ok'}"></span>
                <div class="stack">
                  <div class="list-meta"><span class="mono">{call.name}</span><Badge outline>{kindLabel(call.kind)}</Badge><span class="fg-3">{t("pg.round", { n: call.round })}</span></div>
                  <pre class="pre">{pretty(call.arguments)}</pre>
                  <pre class="pre {call.isError ? 'danger-fg' : ''}">{call.result}</pre>
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <p class="fg-3">{t("pg.noTools")}</p>
        {/if}
        <details class="disclosure">
          <summary>{t("pg.prompt")}</summary>
          <pre class="pre wrap">{result.systemPrompt}</pre>
        </details>
      </div>
    </div>
  {/if}
</Section>
