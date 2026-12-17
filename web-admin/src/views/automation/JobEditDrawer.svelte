<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Icon from "../../components/Icon.svelte";
  import Field from "../../components/Field.svelte";
  import Select, { type SelectOption } from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, Job, JobRequirement } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /**
   * The name and, for an agent job, the instruction (DU-94), where its result is posted, where failures are told and
   * which tools every run must use (DU-108, DU-109, DU-114). Its schedule, the conversation it runs in and its tool
   * list stay as they are: those change only through a reviewed fix.
   */
  let { job, chats = [], onclose, onsaved }: { job: Job; chats?: Chat[]; onclose: () => void; onsaved: () => void } = $props();

  const agent = job.jobKind === "agent";
  let title = $state(job.title);
  let instruction = $state(job.instructionPrompt);
  /** "" is the default of each choice: where the job runs for delivery, the creator's private chat for failure notices. */
  const SAME = "";
  const OFF = "off";
  let delivery = $state(job.deliveryScopeKey ?? SAME);
  let failure = $state(job.failureScopeKey ?? SAME);
  type ReqRow = { id: number; tool: string; args: string };
  let rowSeq = 0;
  const argsText = (req: JobRequirement) => (req.args ? Object.entries(req.args).map(([k, v]) => `${k}=${v}`).join(", ") : "");
  let rows = $state<ReqRow[]>(job.requires.map((req) => ({ id: ++rowSeq, tool: req.tool, args: argsText(req) })));
  const startRows = JSON.stringify(rows.map((r) => [r.tool, r.args]));
  let busy = $state(false);
  let error = $state("");
  const sameInstance = $derived(chats.filter((c) => c.instanceId === job.channelInstanceId));
  const chatOption = (c: Chat): SelectOption<string> => ({ value: c.scopeKey, label: c.title || c.scopeKey });
  /** The current value stays choosable even when the chat list does not know it (a chat the bot left). */
  const withCurrent = (list: Chat[], current: string): SelectOption<string>[] => {
    const options = list.map(chatOption);
    return current && current !== OFF && !options.some((o) => o.value === current) ? [...options, { value: current, label: current }] : options;
  };
  const deliveryOptions = $derived<SelectOption<string>[]>([
    { value: SAME, label: t("job.edit.deliverySame") },
    ...withCurrent(sameInstance.filter((c) => c.scopeKey !== job.scopeKey), delivery),
  ]);
  const failureOptions = $derived<SelectOption<string>[]>([
    { value: SAME, label: t("job.edit.failureCreator") },
    { value: OFF, label: t("job.edit.failureOff") },
    // A group of the same channel; a private chat other than the creator's own is never offered (the server refuses
    // any but an owner's own, and the creator's is the default).
    ...(job.creatorIsOwner || job.createdBy === "system:web-admin" ? withCurrent(sameInstance.filter((c) => c.chatType !== "channel" && c.chatType !== "private"), failure) : []),
  ]);
  const toolOptions = $derived<SelectOption<string>[]>(job.allowedTools.map((tool) => ({ value: tool, label: tool })));

  /** `key=value, key=value`; a comma only splits where another `key=` follows, so paths and addresses keep theirs. */
  function parseArgs(text: string): Record<string, string> | null | "invalid" {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const out: Record<string, string> = {};
    for (const part of trimmed.split(/,\s*(?=[\w.-]+=)/)) {
      const at = part.indexOf("=");
      const key = part.slice(0, at).trim();
      if (at < 1 || !/^[\w.-]+$/.test(key)) return "invalid";
      const raw = part.slice(at + 1).trim();
      // Kept as written: the server compares a number or a switch by its text, so `path=2024` stays a path.
      out[key] = raw;
    }
    return out;
  }
  const parsedRows = $derived(rows.map((r) => ({ tool: r.tool, args: parseArgs(r.args) })));
  const argsInvalid = $derived(parsedRows.some((r) => r.args === "invalid"));
  const rowsChanged = $derived(JSON.stringify(rows.map((r) => [r.tool, r.args])) !== startRows);
  const routingChanged = $derived(agent && (delivery !== (job.deliveryScopeKey ?? SAME) || failure !== (job.failureScopeKey ?? SAME) || rowsChanged));
  const metaChanged = $derived(title.trim() !== job.title || (agent && instruction.trim() !== job.instructionPrompt));
  const dirty = $derived(metaChanged || routingChanged);
  const invalid = $derived(!title.trim() || (agent && !instruction.trim()) || argsInvalid || rows.some((r) => !r.tool));

  function addRow() {
    const first = job.allowedTools.find((tool) => !rows.some((r) => r.tool === tool)) ?? job.allowedTools[0];
    if (first) rows.push({ id: ++rowSeq, tool: first, args: "" });
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || invalid || !dirty) return;
    busy = true;
    error = "";
    try {
      if (metaChanged) {
        await api("jobs/" + enc(job.id), "PATCH", {
          ...(title.trim() !== job.title ? { title: title.trim() } : {}),
          ...(agent && instruction.trim() !== job.instructionPrompt ? { instruction: instruction.trim() } : {}),
        });
      }
      // A separate request: the server takes a name and instruction, or the routing, never both in one body.
      if (routingChanged) {
        const requires: JobRequirement[] = parsedRows.map((r) => ({ tool: r.tool, ...(r.args && r.args !== "invalid" ? { args: r.args } : {}) }));
        await api("jobs/" + enc(job.id), "PATCH", {
          ...(delivery !== (job.deliveryScopeKey ?? SAME) ? { deliveryScopeKey: delivery === SAME ? null : delivery } : {}),
          ...(failure !== (job.failureScopeKey ?? SAME) ? { failureScopeKey: failure === SAME ? null : failure } : {}),
          ...(rowsChanged ? { requires } : {}),
        });
      }
      toast(t("job.edit.saved", { title: title.trim() }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("job.edit.title")} subtitle={job.id} wide {dirty} {busy} {onclose}>
  <form id="job-edit-form" class="form" onsubmit={save} novalidate>
    {#if error}<p class="form-error">{error}</p>{/if}
    <div class="form-grid">
      <Field label={t("job.edit.name")} span error={title.trim() ? "" : t("job.edit.required")}>
        <input class="input" bind:value={title} maxlength="40" required />
      </Field>
      {#if agent}
        <Field label={t("job.edit.instruction")} hint={t("job.edit.instructionHint")} span error={instruction.trim() ? "" : t("job.edit.required")}>
          <textarea class="textarea" rows="8" bind:value={instruction} maxlength="2000" required></textarea>
        </Field>
        <Field label={t("job.edit.delivery")} hint={job.creatorIsOwner ? t("job.edit.deliveryHint") : t("job.edit.deliveryOwnerOnly")} span>
          <Select options={deliveryOptions} bind:value={delivery} label={t("job.edit.delivery")} disabled={!job.creatorIsOwner} />
        </Field>
        <Field label={t("job.edit.failure")} hint={t("job.edit.failureHint")} span>
          <Select options={failureOptions} bind:value={failure} label={t("job.edit.failure")} />
        </Field>
        <Field label={t("job.edit.requires")} hint={toolOptions.length ? t("job.edit.requiresHint") : t("job.edit.requiresNone")} error={argsInvalid ? t("job.edit.argsInvalid") : ""} span group>
          <div class="stack">
            {#each rows as row (row.id)}
              <div class="req-row">
                <Select options={toolOptions} bind:value={row.tool} label={t("job.edit.requires")} mono />
                <input class="input req-args" bind:value={row.args} placeholder={t("job.edit.requireArgs")} aria-label={t("job.edit.requireArgs")} />
                <button class="btn ghost icon" type="button" aria-label={t("common.delete")} title={t("common.delete")} onclick={() => (rows = rows.filter((r) => r.id !== row.id))}><Icon name="x" size={14} /></button>
              </div>
            {/each}
            <div><button class="btn sm" type="button" disabled={!toolOptions.length} onclick={addRow}><Icon name="plus" size={14} />{t("common.add")}</button></div>
          </div>
        </Field>
      {/if}
    </div>
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="job-edit-form" disabled={busy || invalid || !dirty}>{t("common.save")}</button>
  {/snippet}
</Drawer>

<style>
  /* A tool, its arguments and the remove button on one line, at every width. */
  .req-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: 8px; align-items: center; }
  .req-args { min-width: 0; }
</style>
