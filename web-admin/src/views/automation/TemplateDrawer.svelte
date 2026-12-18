<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import GithubPatGuide from "../../components/GithubPatGuide.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select, { type SelectOption } from "../../components/Select.svelte";
  import { dataOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { api, enc, errorText } from "../../lib/api";
  import { joinList, chatKind, cronText } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, Job, Playbook, SecretConsumers, TemplateField, TemplateSecret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { choiceLabel, choiceMeta } from "../labels";

  /**
   * One form for a task template, in two modes:
   * - create (no `job`): POST /api/jobs with title, schedule, target and params;
   * - edit (`job` given): PATCH /api/jobs/:id replaces only the params, keeping
   *   the job's id, schedule, target, history and baseline.
   */
  let { template, chats = [], job = null, timeZone = null, onclose, onsaved }: {
    template: Playbook; chats?: Chat[]; job?: Job | null;
    /** The zone the schedule runs in, when the service reports it. */
    timeZone?: string | null;
    onclose: () => void; onsaved: () => void;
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
  let targetScopeKey = $state<string | null>(null);
  let values = $state<Record<string, string>>(Object.fromEntries(template.fields.map((f) => [f.key, initial(f)])));
  let picked = $state<Record<string, string[]>>(
    Object.fromEntries(template.fields.filter((f) => f.choices?.length).map((f) => [f.key, initialChoices(f)])),
  );
  let busy = $state(false);
  let error = $state("");

  const snapshot = () => JSON.stringify([title, cron, targetScopeKey, values, picked]);
  const initialForm = snapshot();
  const dirty = $derived(snapshot() !== initialForm);
  /** The schedule in words plus its zone, for the cron field's hint. */
  const cronHint = $derived.by(() => {
    const human = cronText(cron);
    const rule = timeZone ? t("tpl.cronHintZone", { zone: timeZone, cron: template.defaultCron }) : t("tpl.cronHint", { cron: template.defaultCron });
    return human ? t("common.paren", { a: human, b: rule }) : rule;
  });

  const target = $derived(job ? chats.find((c) => c.scopeKey === job.scopeKey) : undefined);
  const targetOptions = $derived(targets.map((c): SelectOption<string> => ({
    value: c.scopeKey, label: c.title || c.chatId, hint: joinList([chatKind(c.chatType), c.username ? "@" + c.username : false, c.scopeKey]),
  })));
  const booleanOptions = () => [{ value: "", label: t("tpl.boolDefault") }, { value: "true", label: t("tpl.boolYes") }, { value: "false", label: t("tpl.boolNo") }];

  // Who must be authorized on a secret for this template to read it, plus the GitHub token guide.
  let consumers = $state<AsyncState<SecretConsumers>>(idle);
  const catalog = $derived(dataOf(consumers));
  if (template.secrets.length) {
    consumers = loading(consumers, 1);
    api<SecretConsumers>("secrets/consumers").then(
      (data) => (consumers = settle(consumers, 1, data, Date.now())),
      (err) => (consumers = fail(consumers, 1, errorText(err))),
    );
  }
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
      ...(s.optional ? [{ value: "", label: t("tpl.secretNone") }] : []),
      ...names.map((name) => ({ value: name, label: name, hint: s.candidates.includes(name) ? undefined : t("tpl.secretLost") })),
    ];
  }

  function secretHint(s: TemplateSecret): string {
    const scope = t("tpl.secretNeed", { kind: s.kind, who: consumerId || t("tpl.secretWhoFallback") }) + " ";
    if (!s.optional) return scope + s.hint;
    const lead = (s.kind === "github_pat" ? t("tpl.secretLeadGithub") : t("tpl.secretLead")) + " ";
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
    if (!editing && targetScopeKey === null) { error = t("tpl.errTarget"); return; }
    const unbound = template.secrets.find((s) => !s.optional && !String(values[s.param] ?? "").trim());
    if (unbound) { error = t("tpl.errSecret", { label: unbound.label }); return; }
    busy = true;
    try {
      if (job) {
        await api("jobs/" + enc(job.id), "PATCH", { params: paramsFromForm() });
        toast(t("tpl.updated", { title: job.title }));
      } else {
        await api("jobs", "POST", { playbookId: template.id, title: title.trim(), cron: cron.trim(), targetScopeKey, params: paramsFromForm() });
        toast(t("tpl.created", { title: title.trim() }));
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
  title={editing ? t("tpl.editTitle") : t("tpl.createTitle")}
  subtitle={editing ? t("tpl.editSub", { title: job?.title ?? "" }) : template.title}
  {dirty}
  {busy}
  {onclose}
>
  <form id="template-form" class="form" onsubmit={save}>
    {#if consumers.status === "error"}
      <Notice tone="warn">{t("tpl.consumersFailed", { error: consumers.message })}</Notice>
    {/if}
    {#if !template.ready && !editing}
      <Notice tone="warn">
        {#each template.missing as m (m)}<span>{m}</span>{/each}
        <span><a href="#/system/vault">{t("tpl.openVault")}</a></span>
      </Notice>
    {/if}
    {#if job}
      <dl class="kv plain">
        <dt>{t("tpl.job")}</dt><dd>{job.title}</dd>
        <dt>{t("tpl.template")}</dt><dd>{template.title}<span class="mono fg-2">{template.id}</span></dd>
        <dt>{t("tpl.schedule")}</dt>
        <dd>
          {#if job.cronExpr}
            {@const human = cronText(job.cronExpr)}
            {#if human}<span>{human}</span>{/if}
            <span class="mono" class:fg-2={Boolean(human)}>{job.cronExpr}</span>
            {#if timeZone}<span class="fg-2">{timeZone}</span>{/if}
          {:else}—{/if}
        </dd>
        <dt>{t("tpl.sendTo")}</dt><dd>{target?.title || job.scopeKey}</dd>
      </dl>
    {:else}
      <div class="form-grid">
        <Field label={t("tpl.name")}>
          <input class="input" bind:value={title} maxlength="40" required />
        </Field>
        <Field label={t("tpl.cron")} hint={cronHint}>
          <input class="input mono" bind:value={cron} required maxlength="100" spellcheck="false" />
        </Field>
        <Field label={t("tpl.target")} span>
          <Select options={targetOptions} bind:value={targetScopeKey} placeholder={t("tpl.pickChat")} />
        </Field>
      </div>
    {/if}
    {#if template.fields.length}
      <div class="form-section">
        <span class="form-section-title">{t("tpl.params")}</span>
        <div class="form">
          {#each template.fields as f (f.key)}
            {@const secret = f.type === "secret" ? secretOf(f.key) : undefined}
            {#if f.choices?.length}
              <Field label={f.label} optional={isOptional(f)} group hint={joinList([f.hint, t("tpl.choicesEmpty")])}>
                <div class="check-list">
                  {#each f.choices as choice (choice)}
                    <Checkbox checked={(picked[f.key] ?? []).includes(choice)} onchange={(on) => toggleChoice(f.key, choice, on)}
                      label={choiceLabel(choice)} description={choiceMeta(choice)} meta={choice} metaMono />
                  {/each}
                </div>
              </Field>
            {:else}
              <Field label={f.label} optional={isOptional(f)} hint={secret ? secretHint(secret) : (f.hint ?? "")}>
                {#if secret}
                  <Select mono options={secretOptions(f, secret)} bind:value={values[f.key]}
                    placeholder={secret.candidates.length ? t("tpl.secretPick") : t("tpl.secretNoCandidates")} />
                {:else if f.type === "list"}
                  <textarea class="textarea mono" rows="3" bind:value={values[f.key]} placeholder={f.placeholder ?? ""}></textarea>
                {:else if f.type === "boolean"}
                  <Select options={booleanOptions()} bind:value={values[f.key]} />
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
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    {#if editing}
      <button class="btn primary" type="submit" form="template-form" disabled={busy}>{busy ? t("common.saving") : t("tpl.saveParams")}</button>
    {:else}
      <button class="btn primary" type="submit" form="template-form" disabled={busy || !template.ready}>{busy ? t("tpl.creating") : t("tpl.createAction")}</button>
    {/if}
  {/snippet}
</Drawer>
