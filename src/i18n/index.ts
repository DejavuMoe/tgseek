/**
 * Localized text of the core (roadmap PR-2).
 *
 * Who reads a text decides its language:
 *
 * - a person in a chat: the chat's locale (`chatLocale`), else the default;
 * - an operator in the console: the language of the request (`parseLocale`);
 * - a stored record written without a reader at hand (a job's last error, a
 *   run summary): the installation's default locale;
 * - a model, a log line: English, written in the code and not kept here.
 *
 * An error that may reach a person carries its message as a key with
 * parameters (`LocalizedError`). Its `message` is the English text, which is
 * what a tool result and the log show; `errorText` words it for a reader.
 */
import { EN, ZH, type Key } from "./messages";

export type { Key } from "./messages";

export const LOCALES = ["zh-CN", "en"] as const;
export type Locale = (typeof LOCALES)[number];

/** What an installation that never chose a locale uses (E12: an upgrade keeps Chinese notices). */
export const FALLBACK_LOCALE: Locale = "zh-CN";

/** English names, for telling a model which language to write in. */
export const LOCALE_NAMES: Record<Locale, string> = { "zh-CN": "Simplified Chinese", en: "English" };

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

/** Reads a locale from a language tag such as `zh`, `zh-Hans-CN`, `en-US`; null for any other language. */
export function parseLocale(value: string | null | undefined): Locale | null {
  const tag = value?.trim().toLowerCase() ?? "";
  if (!tag) return null;
  if (tag === "zh" || tag.startsWith("zh-")) return "zh-CN";
  if (tag === "en" || tag.startsWith("en-")) return "en";
  return null;
}

/** A text that is not worded yet: the reader's locale decides how it reads. */
export interface Msg {
  readonly key: Key;
  readonly params?: Params;
}

export type Param = string | number | Msg;
export type Params = Readonly<Record<string, Param>>;

export function msg(key: Key, params?: Params): Msg {
  return params ? { key, params } : { key };
}

export function isMsg(value: unknown): value is Msg {
  return typeof value === "object" && value !== null && typeof (value as { key?: unknown }).key === "string" && (value as Msg).key in ZH;
}

const TABLES: Record<Locale, Record<string, string>> = { "zh-CN": ZH, en: EN };
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const plural = new Intl.PluralRules("en");

/**
 * The text of `key` in `locale`. `{name}` takes `params.name`; a parameter that
 * is itself a `Msg` is worded in the same locale. An English text of the form
 * `one|other` picks by `params.n`. Parameters are inserted as they are: escape
 * them first when the text is sent as HTML.
 */
export function t(locale: Locale, key: Key, params?: Params): string {
  let text = TABLES[locale][key] ?? ZH[key] ?? key;
  if (locale === "en" && text.includes("|")) {
    const [one, other] = text.split("|") as [string, string];
    const n = params?.n;
    text = typeof n === "number" && plural.select(n) === "one" ? one : other;
  }
  if (!params) return text;
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params[name];
    if (value === undefined) return whole;
    return typeof value === "object" ? render(locale, value) : String(value);
  });
}

export function render(locale: Locale, message: Msg): string {
  return t(locale, message.key, message.params);
}

let current: Locale = FALLBACK_LOCALE;

/** The installation's default locale (runtime setting `defaultLocale`). */
export function defaultLocale(): Locale {
  return current;
}

/** Called by the process wiring at start and whenever the setting changes. */
export function setDefaultLocale(locale: Locale): void {
  current = locale;
}

/** `t` in the installation's default locale: for stored records and readers without a chat. */
export function td(key: Key, params?: Params): string {
  return t(current, key, params);
}

/** The locale of a conversation: its own setting, else the installation's default. */
export function chatLocale(chats: { getChat(scopeKey: string): { locale: Locale | null } | null }, scopeKey: string): Locale {
  return chats.getChat(scopeKey)?.locale ?? current;
}

/**
 * Base of the errors a person may read. Built from a key (`new X(msg("a.b", {...}))`)
 * it can be worded in any locale. Built from a plain string, as plugin code
 * does, it reads the same everywhere.
 */
export class LocalizedError extends Error {
  readonly msg?: Msg;

  constructor(message: string | Msg, options?: ErrorOptions) {
    super(typeof message === "string" ? message : render("en", message), options);
    if (typeof message !== "string") this.msg = message;
  }

  /** The message for a reader in `locale`. */
  text(locale: Locale): string {
    return this.msg ? render(locale, this.msg) : this.message;
  }
}

/** The message of any thrown value for a reader in `locale`. */
export function errorText(err: unknown, locale: Locale): string {
  if (err instanceof LocalizedError) return err.text(locale);
  return err instanceof Error ? err.message : String(err);
}

/** The message of a thrown value as a parameter of another text: stays a `Msg` when it has one. */
export function errorParam(err: unknown): Param {
  if (err instanceof LocalizedError && err.msg) return err.msg;
  return err instanceof Error ? err.message : String(err);
}

/** Joins list items the way the locale writes a list ("a, b" / "a、b"). */
export function joinList(locale: Locale, items: readonly string[]): string {
  return items.join(locale === "zh-CN" ? "、" : ", ");
}

const WEEKDAYS: Record<Locale, Record<string, string>> = {
  "zh-CN": { Mon: "星期一", Tue: "星期二", Wed: "星期三", Thu: "星期四", Fri: "星期五", Sat: "星期六", Sun: "星期日" },
  en: { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday", Sat: "Saturday", Sun: "Sunday" },
};

/** The name of a weekday given as the short English name `Intl` reports (`Mon` … `Sun`). */
export function weekdayName(locale: Locale, short: string): string {
  return WEEKDAYS[locale][short] ?? short;
}
