import { msg, render, type Key, type Locale, type Param } from "../i18n";

// Pure helpers shared with plugins live in the plugin contract.
export { extractJsonObject, isValidTimeZone, mdLink, mdText } from "../sdk/contract/helpers";
export { playbookToolRunner, type PlaybookTool } from "../sdk/contract/playbook";

/**
 * A list as one text parameter that each reader's locale joins its own way.
 * `key` is a dictionary text `{a}<separator>{b}` such as `jobs.list.comma`;
 * a single item stays as it is.
 */
export function listMsg(key: Key, items: readonly Param[]): Param {
  let joined: Param | null = null;
  for (let i = items.length - 1; i >= 0; i--) joined = joined === null ? items[i]! : msg(key, { a: items[i]!, b: joined });
  return joined ?? "";
}

/** A text parameter worded for a reader in `locale`. */
export function paramText(locale: Locale, value: Param): string {
  return typeof value === "object" ? render(locale, value) : String(value);
}

/** Zod issues as one text parameter (`path: message; …`), at most `max` of them. */
export function issuesParam(issues: readonly { path: readonly PropertyKey[]; message: string }[], max: number): Param {
  return listMsg("jobs.list.issues", issues.slice(0, max).map((issue) => {
    const path = issue.path.map(String).join(".");
    return path ? `${path}: ${issue.message}` : msg("jobs.params.rootIssue", { message: issue.message });
  }));
}
