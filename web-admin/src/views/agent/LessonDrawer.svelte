<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { errorText, learningApi } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Lesson, LessonKind } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { lessonKindHint, lessonKindLabel } from "../labels";

  /**
   * Adds a lesson to one scope, or edits the text of one. In `global` a lesson is general advice or belongs to a tool or
   * a skill; in a conversation it covers the whole conversation, one member, a tool or a skill there. Only the text of an
   * existing lesson can change.
   */
  let { scopeKey, scopeLabel, lesson, caps, onclose, onsaved }: {
    scopeKey: string; scopeLabel: string; lesson: Lesson | null; caps: Partial<Record<LessonKind, number>>;
    onclose: () => void; onsaved: () => void;
  } = $props();

  /** `MAX_LESSON_CHARS` and the lower bound of the route's text schema (src/web-admin/learning-routes.ts). */
  const MAX_CHARS = 300;
  const MIN_CHARS = 4;
  // The drawer is created for one scope and one lesson, so these are read once.
  const isGlobal = scopeKey === "global";
  const kinds: LessonKind[] = isGlobal ? ["global", "tool", "skill"] : ["chat", "member", "tool", "skill"];
  const initialText = lesson?.text ?? "";

  let kind = $state<LessonKind>(lesson?.kind ?? kinds[0]!);
  let subject = $state("");
  let text = $state(initialText);
  let busy = $state(false);
  let error = $state("");

  const needsSubject = $derived(kind === "member" || kind === "tool" || kind === "skill");
  const length = $derived(text.trim().length);
  const textError = $derived(text.trim() && length < MIN_CHARS ? t("lsn.f.tooShort", { n: MIN_CHARS }) : "");
  const dirty = $derived(lesson ? text !== initialText : text.trim() !== "" || subject.trim() !== "" || kind !== kinds[0]);
  const ready = $derived(length >= MIN_CHARS && length <= MAX_CHARS && (lesson !== null || !needsSubject || subject.trim() !== ""));
  const subjectLabel = $derived(kind === "member" ? t("lsn.f.member") : kind === "tool" ? t("lsn.f.tool") : t("lsn.f.skill"));
  const subjectHint = $derived(kind === "member" ? t("lsn.f.memberHint") : kind === "tool" ? t("lsn.f.toolHint") : t("lsn.f.skillHint"));
  const cap = $derived(caps[kind]);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !ready || (lesson && !dirty)) return;
    busy = true;
    error = "";
    try {
      if (lesson) await learningApi.editLesson(lesson.id, text.trim());
      else await learningApi.addLesson({ scopeKey, kind, ...(needsSubject ? { subject: subject.trim() } : {}), text: text.trim() });
      toast(lesson ? t("lsn.saved") : t("lsn.added"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={lesson ? t("lsn.drawer.edit") : t("lsn.drawer.add")} subtitle={scopeLabel} {dirty} {busy} {onclose}>
  <form id="lesson-form" class="form" onsubmit={save}>
    {#if lesson}
      <p class="meta fg-2 break-anywhere">
        <span>{t("lsn.f.reachIs", { reach: lessonKindLabel(lesson.kind) })}</span>{#if lesson.subject}<span class="mono">{lesson.subjectName || lesson.subject}</span>{/if}
      </p>
    {:else}
      <div class="form-grid" class:one={!needsSubject}>
        <Field label={t("lsn.f.kind")} hint={cap ? t("lsn.capNote", { max: cap }) : ""}>
          <Select label={t("lsn.f.kind")} bind:value={kind} disabled={busy} options={kinds.map((value) => ({ value, label: lessonKindLabel(value), hint: lessonKindHint(value, isGlobal) }))} />
        </Field>
        {#if needsSubject}
          <Field label={subjectLabel} hint={subjectHint}>
            <input class="input mono" bind:value={subject} maxlength="64" spellcheck="false" autocomplete="off" required readonly={busy} />
          </Field>
        {/if}
      </div>
    {/if}
    <Field label={t("lsn.f.text")} hint={textError ? "" : t("lsn.f.textHint", { n: length, max: MAX_CHARS })} error={textError}>
      <!-- svelte-ignore a11y_autofocus -->
      <textarea class="textarea" rows="4" bind:value={text} maxlength={MAX_CHARS} required readonly={busy} autofocus
        aria-invalid={textError ? "true" : undefined}></textarea>
    </Field>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="lesson-form" disabled={busy || !ready || (lesson !== null && !dirty)}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
