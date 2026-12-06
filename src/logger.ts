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
  // Telegram bot token: <bot id>:<35 char secret>
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, "<redacted:bot-token>", false],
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

/** Test hook: capture log lines instead of writing to stdout. */
export function setLogSink(fn: (line: string) => void): void {
  sink = fn;
}

/**
 * Masks registered secrets and credential-shaped strings. Log lines use
 * `<redacted…>` markers; pass `mask` for text bound for chats (it must be
 * HTML-safe and contain no `$`).
 */
export function redact(text: string, mask?: string): string {
  let out = text;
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
      line = JSON.stringify({ ts: new Date().toISOString(), level, msg, note: "unserializable fields" });
    }
    sink(redact(line));
  }
}

export const log = new Logger();
