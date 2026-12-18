<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import { ms } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Key } from "../../lib/i18n.svelte";
  import type { ToolAudit } from "../../lib/types";
  import { outcomeLabel } from "./jobLabels";

  /** The tool record of one turn or run: a conclusion line first, the details under it. Names, codes and counts only. */
  let { audit }: { audit: ToolAudit } = $props();

  const offered = $derived(audit.availability?.offered?.length ?? 0);
  const calls = $derived(Array.isArray(audit.calls) ? audit.calls.filter(Boolean) : []);
  const requests = $derived(Array.isArray(audit.requests) ? audit.requests.filter(Boolean) : []);
  const deferred = $derived(audit.availability?.deferred);
  const called = $derived(calls.length + (audit.moreCalls ?? 0));
  const errors = $derived(calls.filter((c) => c.status === "error").length);
  const KINDS: Record<ToolAudit["runKind"], Key> = { live: "aud.kind.live", job: "aud.kind.job", goal: "aud.kind.goal", bg: "aud.kind.bg" };
  const ROLES: Record<ToolAudit["identity"]["role"], Key> = { owner: "aud.role.owner", moderator: "aud.role.moderator", member: "aud.role.member", none: "aud.role.none" };
  const EXCLUDED: Record<string, Key> = {
    scope: "aud.ex.scope", owner_dm_only: "aud.ex.owner_dm_only", permission: "aud.ex.permission", unavailable: "aud.ex.unavailable", not_in_job: "aud.ex.not_in_job",
  };
  const INITIATORS: Record<string, Key> = {
    schedule: "aud.init.schedule", manual: "aud.init.manual", rerun: "aud.init.rerun", dm: "aud.init.dm", mention: "aud.init.mention",
    reply: "aud.init.reply", keyword: "aud.init.keyword", self: "aud.init.self", followup: "aud.init.followup", random: "aud.init.random",
  };
  /** An initiator the console does not know yet is shown as it was stored. */
  const initiatorLabel = (value: string) => (Object.hasOwn(INITIATORS, value) ? t(INITIATORS[value]!) : value);
  const CALL: Record<string, Key> = { ok: "aud.call.ok", error: "aud.call.error", refused: "aud.call.refused", skipped: "aud.call.skipped" };
  /** `unavailable:<code>` is worded like `unavailable`; the code stays beside it. */
  const excludedLabel = (reason: string) => {
    const base = reason.split(":")[0]!;
    const key = Object.hasOwn(EXCLUDED, reason) ? EXCLUDED[reason] : Object.hasOwn(EXCLUDED, base) ? EXCLUDED[base] : undefined;
    return key ? t(key) + (reason.includes(":") ? ` (${reason.split(":").slice(1).join(":")})` : "") : reason;
  };
  const excluded = $derived(Object.entries(audit.availability?.excluded ?? {}).filter(([, names]) => Array.isArray(names) && names.length));
</script>

<details class="disclosure audit">
  <summary>
    {#if audit.verdict}
      <span class="meta break-anywhere">
        <strong><span class="sr-only">{t("aud.verdict")}</span>{outcomeLabel(audit.verdict.outcome)}</strong>
        {#if Array.isArray(audit.verdict.basis) && audit.verdict.basis.length}<span class="fg-2">{t("aud.verdictBasis", { basis: audit.verdict.basis.join(t("common.sep")) })}</span>{/if}
      </span>
    {/if}
    <span>{t("aud.title")}</span>
    <span class="fg-2">{t("aud.summary", { offered, called, errors })}{audit.correction ? t("aud.corrected") : ""}</span>
    {#if errors}<Badge tone="danger">{t("aud.call.error")} {errors}</Badge>{/if}
  </summary>
  <div class="audit-body">
    <p class="fg-2">{t("aud.run", { kind: t(KINDS[audit.runKind] ?? "aud.kind.live"), initiator: initiatorLabel(audit.initiator), role: t(ROLES[audit.identity?.role] ?? "aud.role.none") })}</p>
    <dl class="kv compact">
      <dt>{t("aud.offered")}</dt>
      <dd>{#if offered}<span class="chips">{#each audit.availability?.offered as name (name)}<Badge mono>{name}</Badge>{/each}</span>{:else}<span class="fg-2">{t("aud.none")}</span>{/if}</dd>
      {#each excluded as [reason, names] (reason)}
        <dt>{t("aud.excluded")}</dt>
        <dd><span class="stack"><span class="fg-2">{excludedLabel(reason)}</span><span class="chips">{#each names as name (name)}<Badge mono outline>{name}</Badge>{/each}</span></span></dd>
      {/each}
      {#if audit.availability?.missing?.length}
        <dt>{t("aud.missing")}</dt>
        <dd><span class="chips">{#each audit.availability?.missing as name (name)}<Badge mono tone="warn">{name}</Badge>{/each}</span></dd>
      {/if}
      {#if Array.isArray(deferred) && deferred.length}
        <dt>{t("aud.deferred")}</dt>
        <dd><span class="stack">{#each deferred.filter(g => Array.isArray(g?.tools)) as g (g.group)}<span><span class="mono">{g.group}</span> <span class="fg-2">({g.tools.join(", ")})</span></span>{/each}</span></dd>
      {/if}
      {#if audit.warmed?.length}<dt>{t("aud.warmed")}</dt><dd><span class="chips">{#each audit.warmed as g (g)}<Badge mono>{g}</Badge>{/each}</span></dd>{/if}
      {#if audit.loaded?.length}<dt>{t("aud.loaded")}</dt><dd><span class="chips">{#each audit.loaded as g (g)}<Badge mono>{g}</Badge>{/each}</span></dd>{/if}
      {#if requests.length}
        <dt>{t("aud.requests")}</dt>
        <dd>
          <span class="stack">
            {#each requests as r, i (i)}
              <span class="row wrap">
                <span>{t("aud.request", { n: i + 1, model: r.model ?? "?", tools: audit.offeredSets?.[r.set]?.length ?? 0, calls: r.toolCalls })}</span>
                {#if r.fallback}<Badge tone="warn">{t("aud.fallback")}</Badge>{/if}
                {#if r.toolsDropped}<Badge tone="warn">{t("aud.toolsDropped")}</Badge>{/if}
                {#if !r.ok}<Badge tone="danger">{t("aud.failed")}</Badge>{/if}
              </span>
            {/each}
            {#if audit.moreRequests}<span class="fg-2">{t("aud.more", { n: audit.moreRequests })}</span>{/if}
          </span>
        </dd>
      {/if}
      {#if calls.length}
        <dt>{t("aud.calls")}</dt>
        <dd>
          <span class="stack">
            {#each calls as c, i (i)}
              <span class="row wrap">
                <span class="mono break-anywhere">{c.name}</span>
                <Badge tone={c.status === "ok" ? "ok" : c.status === "error" ? "danger" : "neutral"}>{t(CALL[c.status] ?? "aud.call.ok")}</Badge>
                {#if c.ms !== undefined}<span class="fg-2 tnum">{ms(c.ms)}</span>{/if}
              </span>
            {/each}
            {#if audit.moreCalls}<span class="fg-2">{t("aud.more", { n: audit.moreCalls })}</span>{/if}
          </span>
        </dd>
      {/if}
    </dl>
  </div>
</details>

<style>
  .audit-body { padding: 10px 12px 12px; display: grid; gap: 8px; min-width: 0; }
  .audit-body p { margin: 0; }
  .audit summary { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
</style>
