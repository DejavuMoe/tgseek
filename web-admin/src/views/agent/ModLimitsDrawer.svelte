<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import { t } from "../../lib/i18n.svelte";
  import type { ModLimits } from "../../lib/types";

  let { subject, tools, initial, busy, onclose, onsave }: {
    subject: string; tools: string[]; initial?: ModLimits; busy: boolean;
    onclose: () => void; onsave: (limits: ModLimits) => void;
  } = $props();

  let selectedOnly = $state(initial?.only !== undefined);
  let selection = $state((initial?.only ?? []).filter((name) => tools.includes(name)));
  const unknown = (initial?.only ?? []).filter((name) => !tools.includes(name));
  let mute = $state(initial?.maxMuteSec?.toString() ?? "");
  let deletion = $state(initial?.deleteWindowMin?.toString() ?? "");
  const can = (tool: string) => !selectedOnly || selection.includes(tool);
  const canMute = $derived(can("mod_restrict"));
  const canDelete = $derived(can("mod_delete_batch") || can("mod_kick_ban"));
  const valid = (value: string, min: number, max: number) => value === "" || (/^\d+$/.test(value) && Number(value) >= min && Number(value) <= max);
  const invalid = $derived((selectedOnly && (!selection.length || selection.length > 24)) ||
    (canMute && !valid(mute, 30, 31_622_400)) || (canDelete && !valid(deletion, 1, 2880)));
  const snapshot = () => JSON.stringify([selectedOnly, selection, mute, deletion]);
  const baseline = snapshot();

  function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || invalid) return;
    onsave({
      ...(selectedOnly ? { only: selection } : {}),
      ...(canMute && mute ? { maxMuteSec: Number(mute) } : {}),
      ...(canDelete && deletion ? { deleteWindowMin: Number(deletion) } : {}),
    });
  }
</script>

<Drawer title={t("rbac.modTitle")} subtitle={subject} {busy} dirty={snapshot() !== baseline} {onclose}>
  <form class="form" id="mod-limits" onsubmit={save}>
    <Checkbox bind:checked={selectedOnly} label={t("rbac.choose")} description={t("rbac.chooseHint")} disabled={busy} />
    {#if selectedOnly}
      {#if unknown.length}<Notice tone="warn">{t("rbac.unknown", { tools: unknown.join(", ") })}</Notice>{/if}
      <div class="check-list">
        {#each tools as name (name)}
          <Checkbox checked={selection.includes(name)} label={name} disabled={busy || (selection.length >= 24 && !selection.includes(name))}
            onchange={(on) => (selection = on ? [...selection, name] : selection.filter((item) => item !== name))} />
        {/each}
      </div>
      {#if !selection.length}<p class="field-hint">{t("rbac.noTools")}</p>{/if}
    {:else}
      <Notice tone="warn">{t("rbac.allHint")}</Notice>
    {/if}
    {#if canMute}
      <Field label={t("rbac.muteLimit")} optional hint={t("rbac.muteHint")}>
        <input class="input tnum" inputmode="numeric" bind:value={mute} aria-invalid={!valid(mute, 30, 31_622_400)} />
      </Field>
    {/if}
    {#if canDelete}
      <Field label={t("rbac.deleteLimit")} optional hint={t("rbac.deleteHint")}>
        <input class="input tnum" inputmode="numeric" bind:value={deletion} aria-invalid={!valid(deletion, 1, 2880)} />
      </Field>
    {/if}
  </form>
  {#snippet footer()}
    <button type="button" class="btn" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button type="submit" class="btn primary" form="mod-limits" disabled={invalid || busy}>{t("common.save")}</button>
  {/snippet}
</Drawer>
