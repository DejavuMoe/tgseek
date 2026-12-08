<script lang="ts">
  import Checkbox from "./Checkbox.svelte";
  import Drawer from "./Drawer.svelte";
  import Field from "./Field.svelte";
  import GithubPatGuide from "./GithubPatGuide.svelte";
  import Notice from "./Notice.svelte";
  import Select, { type SelectOption } from "./Select.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { chatKind, CHOICE_LABELS } from "../lib/format";
  import type { Chat, Job, Playbook, SecretConsumers, TemplateField, TemplateSecret } from "../lib/types";
  import { toast } from "../lib/ui.svelte";

  /**
   * One form for a task template, in two modes:
   * - create (no `job`): POST /api/jobs with title, schedule, target and params;
   * - edit (`job` given): PATCH /api/jobs/:id replaces only the params, keeping
   *   the job's id, schedule, target, history and baseline.
   */
  let { template, chats = [], job = null, onclose, onsaved }: {
    template: Playbook; chats?: Chat[]; job?: Job | null; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = job !== null;
  const current: Record<string, unknown> = job?.params ?? {};

  const secretOf = (key: string) => template.secrets.find((s) => s.param === key);
  const isOptional = (f: TemplateField) => {
    const s = f.type === "secret" ? secretOf(f.key) : undefined;
    return s ? s.optional : !f.required;
  };

  /** Form text for a field: the job's saved value when editing, else the template default. */
  function initial(f: TemplateField): string {
    const value = editing ? current[f.key] : f.default;
    if (f.type === "secret" && !editing) {
      const s = secretOf(f.key);
      return s && !s.optional ? (s.candidates[0] ?? "") : "";
    }
    if (value === undefined || value === null) return "";
    return Array.isArray(value) ? value.join("\n") : String(value);
  }
  function initialChoices(f: TemplateField): string[] {
    const value = editing ? current[f.key] : f.default;
    return Array.isArray(value) ? value.map(String) : [];
  }

  const targets = $derived(chats.filter((c) => c.isMember || c.chatType === "private"));
  let title = $state(job?.title ?? template.title);
  let cron = $state(template.defaultCron);
  let targetChatId = $state<number | null>(null);
  let values = $state<Record<string, string>>(Object.fromEntries(template.fields.map((f) => [f.key, initial(f)])));
  let picked = $state<Record<string, string[]>>(
    Object.fromEntries(template.fields.filter((f) => f.choices?.length).map((f) => [f.key, initialChoices(f)])),
  );
  let busy = $state(false);
  let error = $state("");

  const target = $derived(job ? chats.find((c) => c.chatId === job.targetChatId) : undefined);
  const targetOptions = $derived(targets.map((c): SelectOption<number> => ({
    value: c.chatId, label: c.title || String(c.chatId), hint: chatKind(c.chatType) + (c.username ? " · @" + c.username : "") + " · " + c.chatId,
  })));
  const BOOLEAN_OPTIONS = [{ value: "", label: "默认" }, { value: "true", label: "是" }, { value: "false", label: "否" }];

  // Who must be authorized on a secret for this template to read it, plus the GitHub token guide.
  let catalog = $state<SecretConsumers | null>(null);
  if (template.secrets.length) api<SecretConsumers>("secrets/consumers").then((data) => (catalog = data)).catch(() => {});
  const consumerId = $derived(
    !catalog ? "" : catalog.consumers.some((c) => c.id === "template:" + template.id) ? "template:" + template.id : "plugin:" + template.pluginId,
  );

  function toggleChoice(key: string, choice: string, on: boolean) {
    const list = picked[key] ?? [];
    picked[key] = on ? [...list, choice] : list.filter((x) => x !== choice);
  }

  /** Secret choices; keeps the job's current binding listed even if it lost its authorization. */
  function secretOptions(f: TemplateField, s: TemplateSecret): Array<SelectOption<string>> {
    const saved = editing && typeof current[f.key] === "string" ? String(current[f.key]) : "";
    const names = saved && !s.candidates.includes(saved) ? [saved, ...s.candidates] : s.candidates;
    return [
      ...(s.optional ? [{ value: "", label: "留空：不使用凭据" }] : []),
      ...names.map((name) => ({ value: name, label: name, hint: s.candidates.includes(name) ? undefined : "当前绑定，已失去授权" })),
    ];
  }

  function secretHint(s: TemplateSecret): string {
    const scope = "需要类型为 " + s.kind + "、并授权给" + (consumerId ? " " + consumerId + " " : "这个模板或提供它的插件") + "的凭据。";
    if (!s.optional) return scope + s.hint;
    const lead = s.kind === "github_pat" ? "留空仅巡检公开仓库，无需 PAT。" : "留空则只访问公开数据，无需凭据。";
    return lead + s.hint;
  }

  function paramsFromForm(): Record<string, unknown> {
    // Editing starts from the saved params so keys without a form field (API bases, limits) survive the replace.
    const out: Record<string, unknown> = editing ? { ...current } : {};
    for (const f of template.fields) {
      delete out[f.key];
      if (f.choices?.length) {
        const list = picked[f.key] ?? [];
        // Keep the template's own order. An empty pick is sent as an explicit [] so the backend
        // does not silently re-apply the template default (e.g. stars-only patrol).
        out[f.key] = f.choices.filter((c) => list.includes(c));
        continue;
      }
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
    error = "";
    if (!editing && targetChatId === null) { error = "请选择结果发送到哪个会话。"; return; }
    const unbound = template.secrets.find((s) => !s.optional && !String(values[s.param] ?? "").trim());
    if (unbound) { error = "请为“" + unbound.label + "”选择一条凭据。"; return; }
    busy = true;
    try {
      if (job) {
        await api("jobs/" + enc(job.id), "PATCH", { params: paramsFromForm() });
        toast("已更新 " + job.title + " 的参数");
      } else {
        await api("jobs", "POST", { playbookId: template.id, title: title.trim(), cron: cron.trim(), targetChatId, params: paramsFromForm() });
        toast("已创建任务 " + title.trim());
      }
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer
  title={editing ? "编辑任务参数" : "从模板创建任务"}
  subtitle={editing ? (job?.title ?? "") + "：只改参数，计划、发送目标和运行记录保持不变" : template.title}
  {onclose}
>
  <form id="template-form" class="form" onsubmit={save}>
    {#if !template.ready && !editing}
      <Notice tone="warn">
        {#each template.missing as m (m)}<span>{m}</span>{/each}
        <span><a href="#/system">打开凭据保险箱</a></span>
      </Notice>
    {/if}
    {#if job}
      <dl class="kv plain">
        <dt>任务</dt><dd>{job.title}</dd>
        <dt>模板</dt><dd>{template.title}<span class="mono fg-3">{template.id}</span></dd>
        <dt>执行时间</dt><dd class="mono">{job.cronExpr ?? "—"}</dd>
        <dt>结果发到</dt><dd>{target?.title || job.targetChatId}</dd>
      </dl>
    {:else}
      <div class="form-grid">
        <Field label="任务名称">
          <input class="input" bind:value={title} maxlength="40" required />
        </Field>
        <Field label="执行时间" hint={"cron 格式：分 时 日 月 周，按机器人时区。默认 " + template.defaultCron}>
          <input class="input mono" bind:value={cron} required />
        </Field>
        <Field label="结果发到" span>
          <Select options={targetOptions} bind:value={targetChatId} placeholder="选择会话" />
        </Field>
      </div>
    {/if}
    {#if template.fields.length}
      <div class="form-section">
        <span class="form-section-title">模板参数</span>
        <div class="form">
          {#each template.fields as f (f.key)}
            {@const secret = f.type === "secret" ? secretOf(f.key) : undefined}
            {#if f.choices?.length}
              <Field label={f.label} optional={isOptional(f)} group hint={(f.hint ?? "") + (f.hint ? "；" : "") + "都不勾选则保存为空（不会回退到模板默认）。"}>
                <div class="check-list">
                  {#each f.choices as choice (choice)}
                    {@const meta = CHOICE_LABELS[choice]}
                    <Checkbox checked={(picked[f.key] ?? []).includes(choice)} onchange={(on) => toggleChoice(f.key, choice, on)}
                      label={meta?.label ?? choice} description={meta?.meta ?? ""} meta={choice} metaMono />
                  {/each}
                </div>
              </Field>
            {:else}
              <Field label={f.label} optional={isOptional(f)} hint={secret ? secretHint(secret) : (f.hint ?? "")}>
                {#if secret}
                  <Select mono options={secretOptions(f, secret)} bind:value={values[f.key]}
                    placeholder={secret.candidates.length ? "选择凭据" : "没有可用的凭据"} />
                {:else if f.type === "list"}
                  <textarea class="textarea mono" rows="3" bind:value={values[f.key]} placeholder={f.placeholder ?? ""}></textarea>
                {:else if f.type === "boolean"}
                  <Select options={BOOLEAN_OPTIONS} bind:value={values[f.key]} />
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
              {#if secret?.kind === "github_pat"}<GithubPatGuide guidance={catalog?.guidance.github_pat ?? null} collapsed={editing} />{/if}
            {/if}
          {/each}
        </div>
      </div>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    {#if editing}
      <button class="btn primary" type="submit" form="template-form" disabled={busy}>{busy ? "保存中…" : "保存参数"}</button>
    {:else}
      <button class="btn primary" type="submit" form="template-form" disabled={busy || !template.ready}>{busy ? "创建中…" : "创建任务"}</button>
    {/if}
  {/snippet}
</Drawer>
