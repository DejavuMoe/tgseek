<script lang="ts">
  import { LANGS, setLang, i18n, t } from "../lib/i18n.svelte";
  import { ACCENTS, applyAccent, applyTheme, theme, type Accent, type ThemePref } from "../lib/ui.svelte";
  import Icon from "./Icon.svelte";
  import type { IconName } from "./icons.generated";

  /** Language, light/dark/system and accent colour controls (sidebar footer, login, System settings). */
  let { accents = true, labels = false }: { accents?: boolean; labels?: boolean } = $props();

  const THEMES: Array<{ id: ThemePref; icon: IconName }> = [
    { id: "system", icon: "monitor" },
    { id: "light", icon: "sun" },
    { id: "dark", icon: "moon" },
  ];
  const themeLabel = (id: ThemePref) => t(id === "system" ? "theme.system" : id === "light" ? "theme.light" : "theme.dark");
  const accentLabel = (id: Accent) => t(`accent.${id}` as "accent.blue");
</script>

<div class="appearance" class:labelled={labels}>
  <div class="footer-row">
    {#if labels}<span class="footer-label">{t("lang.label")}</span>{/if}
    <div class="segmented" role="group" aria-label={t("lang.label")}>
      {#each LANGS as item (item.id)}
        <button type="button" aria-pressed={i18n.lang === item.id} title={item.label} onclick={() => setLang(item.id)}>{labels ? item.label : item.short}</button>
      {/each}
    </div>
    {#if !labels}
      <div class="segmented icons" role="group" aria-label={t("theme.label")}>
        {#each THEMES as item (item.id)}
          <button type="button" aria-pressed={theme.pref === item.id} title={themeLabel(item.id)} aria-label={themeLabel(item.id)} onclick={() => applyTheme(item.id)}>
            <Icon name={item.icon} size={14} />
          </button>
        {/each}
      </div>
    {/if}
  </div>
  {#if labels}
    <div class="footer-row">
      <span class="footer-label">{t("theme.label")}</span>
      <div class="segmented" role="group" aria-label={t("theme.label")}>
        {#each THEMES as item (item.id)}
          <button type="button" aria-pressed={theme.pref === item.id} onclick={() => applyTheme(item.id)}>
            <Icon name={item.icon} size={14} /> {themeLabel(item.id)}
          </button>
        {/each}
      </div>
    </div>
  {/if}
  {#if accents}
    <div class="footer-row">
      {#if labels}<span class="footer-label">{t("accent.label")}</span>{/if}
      <div class="swatches" role="group" aria-label={t("accent.label")}>
        {#each ACCENTS as accent (accent)}
          <button class="swatch {accent}" type="button" aria-pressed={theme.accent === accent} title={accentLabel(accent)} aria-label={accentLabel(accent)} onclick={() => applyAccent(accent)}></button>
        {/each}
      </div>
    </div>
  {/if}
</div>
