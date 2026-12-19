/**
 * Zero-dependency JSON-lines logger. Every line is passed through a redactor
 * that masks registered secrets (bot token, provider API keys) and anything
 * that looks like a credential.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let minLevel: LogLevel = "info";
const secrets = new Set<string>();
let sink: (line: string) => void = (line) => {
  process.stdout.write(`${line}\n`);
};

/** [pattern, log replacement, keeps capture group 1 as a prefix] */
const CREDENTIAL_PATTERNS: Array<[RegExp, string, boolean]> = [
  // Telegram bot token: <bot id>:<35 char secret>. In a request address it follows "bot" with nothing between
  // (`/bot<id>:<secret>/getMe`), so the id may follow a letter; only another digit before it rules a match out.
  [/(?<![0-9])\d{6,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/g, "<redacted:bot-token>", false],
  // Authorization headers
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1<redacted>", true],
  // Common API key shapes (sk-..., sk-ant-..., oc_sk_..., AIza...)
  [/\b(?:sk|oc_sk|sk-ant|sk-proj)[-_][A-Za-z0-9_-]{12,}\b/g, "<redacted:api-key>", false],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "<redacted:api-key>", false],
];

export function setLogLevel(level: LogLevel): void {
  minLevel = level;
}

/** Registers a secret value that must never appear in log output. */
export function registerSecret(value: string | null | undefined): void {
  if (value && value.length >= 6) secrets.add(value);
}

/** Whether `text` holds a registered secret (a vault value, a token) word for word. */
export function containsRegisteredSecret(text: string): boolean {
  for (const secret of secrets) if (text.includes(secret)) return true;
  return false;
}

/** Test hook: capture log lines instead of writing to stdout. */
export function setLogSink(fn: (line: string) => void): void {
  sink = fn;
}

// ---- recent entries and live subscribers (Web Admin log view) ----------------

/** One log line as the console sees it: already passed through every redactor. */
export interface LogEntry {
  /** Monotonic sequence number, for `?after=` and SSE `id:`. */
  seq: number;
  ts: string;
  level: LogLevel;
  msg: string;
  /** The `mod` binding of the child logger that wrote the line, if any. */
  mod?: string;
  /** Every other field of the line (redacted). */
  fields: Record<string, unknown>;
}

export interface LogFilter {
  /** Minimum level. */
  level?: LogLevel;
  /** Exact `mod` binding (`mcp`, `channel-drivers`, …); a trailing `*` matches a prefix. */
  mod?: string;
  /** Only entries with a larger sequence number. */
  after?: number;
  limit?: number;
}

export const LOG_BUFFER_SIZE = 500;
const ring: LogEntry[] = [];
let nextSeq = 1;
const subscribers = new Set<(entry: LogEntry) => void>();
/** Extra redaction for lines that leave the process through the console (server addresses). */
let viewRedactor: (text: string) => string = (text) => text;

/** Adds a redactor applied to buffered and streamed entries (e.g. `PrivacyGuard.hideServerDetails`). */
export function setLogViewRedactor(fn: (text: string) => string): void {
  viewRedactor = fn;
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && Object.hasOwn(LEVEL_ORDER, value);
}

export function matchesLogFilter(entry: LogEntry, filter: LogFilter): boolean {
  if (filter.level && LEVEL_ORDER[entry.level] < LEVEL_ORDER[filter.level]) return false;
  if (filter.after !== undefined && entry.seq <= filter.after) return false;
  if (filter.mod) {
    const mod = entry.mod ?? "";
    if (filter.mod.endsWith("*") ? !mod.startsWith(filter.mod.slice(0, -1)) : mod !== filter.mod) return false;
  }
  return true;
}

/** The newest buffered entries matching `filter`, oldest first. */
export function recentLogs(filter: LogFilter = {}): LogEntry[] {
  const limit = Math.min(Math.max(filter.limit ?? LOG_BUFFER_SIZE, 1), LOG_BUFFER_SIZE);
  return ring.filter((entry) => matchesLogFilter(entry, filter)).slice(-limit);
}

/** Calls `fn` for every new entry; returns the unsubscribe function. A throwing subscriber is dropped. */
export function subscribeLogs(fn: (entry: LogEntry) => void): () => void {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

function record(level: LogLevel, redactedLine: string): void {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(viewRedactor(redactedLine)) as Record<string, unknown>;
  } catch {
    parsed = { ts: new Date().toISOString(), msg: "unparseable log line" };
  }
  const { ts, level: _level, msg, mod, ...fields } = parsed;
  const entry: LogEntry = {
    seq: nextSeq++,
    ts: typeof ts === "string" ? ts : new Date().toISOString(),
    level,
    msg: typeof msg === "string" ? msg : String(msg),
    ...(typeof mod === "string" ? { mod } : {}),
    fields,
  };
  ring.push(entry);
  if (ring.length > LOG_BUFFER_SIZE) ring.splice(0, ring.length - LOG_BUFFER_SIZE);
  for (const fn of subscribers) {
    try {
      fn(entry);
    } catch {
      subscribers.delete(fn);
    }
  }
}

/**
 * How many characters at the end of `text` are the beginning of `value` without
 * being all of it: what a text that is still being written may yet turn into.
 */
export function prefixOverlap(text: string, value: string): number {
  if (!value) return 0;
  const first = value[0]!;
  for (let i = text.indexOf(first, Math.max(0, text.length - value.length + 1)); i !== -1; i = text.indexOf(first, i + 1)) {
    if (value.startsWith(text.slice(i))) return text.length - i;
  }
  return 0;
}

// Keep whitespace as a token boundary so a complete line can advance a streaming cursor.
const INVISIBLE_CONTROLS = /(?:\p{Cf}|(?!\s)\p{Cc})+/gu;

/** The longest end of `text` that may be the beginning of a registered secret (see `prefixOverlap`). */
export function unfinishedSecretTail(text: string): number {
  let longest = 0;
  for (const s of secrets) longest = Math.max(longest, prefixOverlap(text, s));
  const plain = text.replace(INVISIBLE_CONTROLS, "");
  if (plain !== text) {
    const tail = unfinishedSecretTail(plain);
    if (tail) {
      let start = plain.length - tail;
      for (const m of text.matchAll(INVISIBLE_CONTROLS)) {
        if (m.index <= start) start += m[0].length;
      }
      longest = Math.max(longest, text.length - start);
    }
  }
  return longest;
}

/** The length in characters of the longest registered secret (0 when none is registered). */
export function longestSecret(): number {
  let longest = 0;
  for (const s of secrets) longest = Math.max(longest, s.length);
  return longest;
}

/**
 * The outer bounds of all registered secrets straddling a cut, including overlapping occurrences.
 */
export function secretAround(text: string, index: number): { from: number; to: number } | null {
  let from = index;
  let to = index;
  for (const s of secrets) {
    const start = Math.max(0, index - s.length + 1);
    const window = text.slice(start, index + s.length - 1);
    const first = window.indexOf(s);
    if (first === -1) continue;
    from = Math.min(from, start + first);
    to = Math.max(to, start + window.lastIndexOf(s) + s.length);
  }
  return from < index ? { from, to } : null;
}

/**
 * How many characters at the start of `text` are the end of a registered secret without being all of it: what a
 * text read from the middle of a file may have begun inside.
 */
export function unfinishedSecretHead(text: string, values: Iterable<string> = secrets): number {
  let longest = 0;
  for (const s of values) {
    for (let n = Math.min(text.length, s.length - 1); n > longest; n--) {
      if (s.endsWith(text.slice(0, n))) {
        longest = n;
        break;
      }
    }
  }
  return longest;
}

/** Ignore controls inside credentials only. Joiners in emoji and ordinary text stay intact. */
function joinSplitCredentials(text: string, registeredOnly = false): string {
  // Preserve word boundaries for credential patterns. Only an exact secret may span lines.
  const controls = registeredOnly ? /[\p{Cc}\p{Cf}]+/gu : INVISIBLE_CONTROLS;
  const plain = text.replace(controls, "");
  if (plain === text) return text;
  // Mark the gaps between matching UTF-16 units, using the same offsets as indexOf and replace.
  const inside = new Uint8Array(plain.length);
  for (const secret of secrets) {
    for (let i = plain.indexOf(secret); i >= 0; i = plain.indexOf(secret, i + secret.length)) {
      inside.fill(1, i + 1, i + secret.length);
    }
  }
  for (const [pattern] of registeredOnly ? [] : CREDENTIAL_PATTERNS) {
    for (const m of plain.matchAll(pattern)) inside.fill(1, m.index + 1, m.index + m[0].length);
  }
  let skipped = 0;
  return text.replace(controls, (gapText, offset: number) => {
    const gap = offset - skipped;
    skipped += gapText.length;
    return inside[gap] ? "" : gapText;
  });
}

/**
 * Masks registered secrets and credential-shaped strings. Log lines use
 * `<redacted…>` markers; pass `mask` for text bound for chats (it must be
 * HTML-safe and contain no `$`).
 */
export function redact(text: string, mask?: string): string {
  let out = joinSplitCredentials(text);
  if (/[\t-\r]/.test(out)) out = joinSplitCredentials(out, true);
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join(mask ?? "<redacted>");
  }
  for (const [re, replacement, keepPrefix] of CREDENTIAL_PATTERNS) {
    out = out.replace(re, mask === undefined ? replacement : keepPrefix ? `$1${mask}` : mask);
  }
  return out;
}

function serializeError(err: unknown): unknown {
  if (err instanceof Error) {
    const base: Record<string, unknown> = { name: err.name, message: err.message };
    const extra = err as unknown as Record<string, unknown>;
    for (const key of ["error_code", "description", "status", "code"]) {
      if (extra[key] !== undefined) base[key] = extra[key];
    }
    if (err.stack) base.stack = err.stack.split("\n").slice(0, 8).join("\n");
    if (err.cause !== undefined) base.cause = serializeError(err.cause);
    return base;
  }
  return err;
}

function replacer(_key: string, value: unknown): unknown {
  // JSON would escape these controls before the line redactor can see them.
  if (typeof value === "string" && /\p{Cc}/u.test(value)) return redact(value);
  if (value instanceof Error) return serializeError(value);
  if (typeof value === "bigint") return value.toString();
  return value;
}

export type LogFields = Record<string, unknown>;

export class Logger {
  constructor(private readonly bindings: LogFields = {}) {}

  child(bindings: LogFields): Logger {
    return new Logger({ ...this.bindings, ...bindings });
  }

  debug(msg: string, fields?: LogFields): void {
    this.write("debug", msg, fields);
  }
  info(msg: string, fields?: LogFields): void {
    this.write("info", msg, fields);
  }
  warn(msg: string, fields?: LogFields): void {
    this.write("warn", msg, fields);
  }
  error(msg: string, fields?: LogFields): void {
    this.write("error", msg, fields);
  }

  isLevelEnabled(level: LogLevel): boolean {
    return LEVEL_ORDER[level] >= LEVEL_ORDER[minLevel];
  }

  private write(level: LogLevel, msg: string, fields?: LogFields): void {
    if (!this.isLevelEnabled(level)) return;
    let line: string;
    try {
      line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...this.bindings, ...fields }, replacer);
    } catch {
      line = JSON.stringify({ ts: new Date().toISOString(), level, msg, note: "unserializable fields" }, replacer);
    }
    const redacted = redact(line);
    sink(redacted);
    record(level, redacted);
  }
}

export const log = new Logger();
