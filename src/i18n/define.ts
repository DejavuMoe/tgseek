/**
 * One area of the dictionary in both languages. The compiler forces the English
 * side to carry exactly the keys of the Chinese side.
 */
export function messages<const Z extends Record<string, string>>(
  zh: Z,
  en: { [K in keyof Z]: string },
): { zh: Z; en: { [K in keyof Z]: string } } {
  return { zh, en };
}
