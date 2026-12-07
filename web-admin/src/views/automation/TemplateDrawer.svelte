<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, errorText } from "../../lib/api";
  import type { Chat, Playbook, TemplateField } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { template, chats, onclose, oncreated }: {
    template: Playbook; chats: Chat[]; onclose: () => void; oncreated: () => void;
  } = $props();

  const secretOf = (key: string) => template.secrets.find((s) => s.param === key);
  const initial = (f: TemplateField): string => {
    if (f.type === "secret") {
      const s = secretOf(f.key);
      return s && !s.optional ? (s.candidates[0] ?? "") : "";
    }
    if (f.default === undefined) return "";
    return Array.isArray(f.default) ? f.default.join("\n") : String(f.default);
  };
  const isOptional = (f: TemplateField) => {
    const s = f.type === "secret" ? secretOf(f.key) : undefined;
    return s ? s.optional : !f.required;
  };

  const targets = $derived(chats.filter((c) => c.isMember || c.chatType === "private"));
  let title = $state(template.title);
  let cron = $state(template.defaultCron);
  let targetChatId = $state<number | null>(null);
  let values = $state<Record<string, string>>(Object.fromEntries(template.fields.map((f) => [f.key, initial(f)])));
  let busy = $state(false);
  let error = $state("");

  function paramsFromForm(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const f of template.fields) {
      const raw = String(values[f.key] ?? "").trim();
      if (!raw) continue;
      if (f.type === "list") out[f.key] = raw.split("\n").map((x) => x.trim()).filter(Boolean);
      else if (f.type === "number") out[f.key] = Number(raw);
      else if (f.type === "boolean") out[f.key] = raw === "true";
      else out[f.key] = raw;
    }
    return out;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (targetChatId === null) { error = "请选择结果发送到哪个会话。"; return; }
    busy = true;
    error = "";
    try {
      await api("jobs", "POST", { playbookId: template.id, title: title.trim(), cron: cron.trim(), targetChatId, params: paramsFromForm() });
      toast("已创建任务 " + title.trim());
      oncreated();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title="从模板创建任务" subtitle={template.title} {onclose}>
  <form id="template-form" class="form" onsubmit={save}>
    {#if !template.ready}
      <Notice tone="warn">
        {#each template.missing as m (m)}<span>{m}</span>{/each}
        <span><a href="#/system">打开凭据保险箱</a></span>
      </Notice>
    {/if}
    <div class="form-grid">
      <Field label="任务名称">
        <input class="input" bind:value={title} maxlength="40" required />
      </Field>
      <Field label="执行时间" hint={"cron 格式：分 时 日 月 周，按机器人时区。默认 " + template.defaultCron}>
        <input class="input mono" bind:value={cron} required />
      </Field>
      <Field label="结果发到" span>
        <select class="select" bind:value={targetChatId} required>
          <option value={null} disabled>选择会话</option>
          {#each targets as c (c.chatId)}
            <option value={c.chatId}>{c.title || c.chatId}{c.username ? "（@" + c.username + "）" : ""}</option>
          {/each}
        </select>
      </Field>
    </div>
    {#if template.fields.length}
      <div class="form-section">
        <span class="form-section-title">模板参数</span>
        <div class="form">
          {#each template.fields as f (f.key)}
            {@const secret = f.type === "secret" ? secretOf(f.key) : undefined}
            <Field label={f.label} optional={isOptional(f)}
              hint={secret ? "需要类型为 " + secret.kind + " 且授权给这个模板的凭据。" + secret.hint : (f.hint ?? "")}>
              {#if secret}
                <select class="select mono" bind:value={values[f.key]} required={!secret.optional}>
                  {#if secret.optional}<option value="">不使用凭据</option>{/if}
                  {#if !secret.candidates.length && !secret.optional}<option value="" disabled>没有可用的凭据</option>{/if}
                  {#each secret.candidates as name (name)}<option value={name}>{name}</option>{/each}
                </select>
              {:else if f.type === "list"}
                <textarea class="textarea mono" rows="3" bind:value={values[f.key]} placeholder={f.placeholder ?? ""}></textarea>
              {:else if f.type === "boolean"}
                <select class="select" bind:value={values[f.key]}>
                  <option value="">默认</option><option value="true">是</option><option value="false">否</option>
                </select>
              {:else}
                <input
                  class="input"
                  class:mono={f.type === "url"}
                  type={f.type === "number" ? "number" : f.type === "url" ? "url" : "text"}
                  min={f.min}
                  max={f.max}
                  bind:value={values[f.key]}
                  placeholder={f.placeholder ?? ""}
                  required={f.required}
                />
              {/if}
            </Field>
          {/each}
        </div>
      </div>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="template-form" disabled={busy || !template.ready}>{busy ? "创建中…" : "创建任务"}</button>
  {/snippet}
</Drawer>
