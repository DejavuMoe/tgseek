/**
 * One dictionary chunk per area, with both languages side by side. The English
 * table must carry exactly the keys of the Chinese one (the type enforces it,
 * `test/web-admin-i18n.test.ts` checks every `t("…")` call in the sources).
 */
export function messages<const Z extends Record<string, string>>(zh: Z, en: { [K in keyof Z]: string }): { zh: Z; en: { [K in keyof Z]: string } } {
  return { zh, en };
}
