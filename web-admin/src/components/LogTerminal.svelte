<script lang="ts">
  import { api, ApiError } from "../lib/api";
  import { clock } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import { foldLog } from "../lib/logfold";
  import {
    alignSeq, forgetHigh, initialLink, initialMark, linkStatus, logReducer, mergeBySeq, RETRY_MS, type LogEvent, type LogLink, type SeqMark,
  } from "../lib/log-stream";
  import type { LogEntry, LogLevel } from "../lib/types";
  import { copyText, downloadText, nextTerminalSize, setTerminal, terminal, type TerminalSize } from "../lib/ui.svelte";
  import { untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import Select from "./Select.svelte";

  /**
   * Bottom log terminal, available on every page: prefilled from `GET /api/logs/recent`, then
   * streamed live over `GET /api/logs/stream` (SSE). The server redacts every line before it leaves.
   */
  const MAX_LINES = 1000;
  const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

  let entries = $state.raw<LogEntry[]>([]);
  let frozen = $state.raw<LogEntry[] | null>(null);
  let level = $state<LogLevel>("info");
  let mod = $state("");
  let query = $state("");
  /** SM-13: the link to the service; `frozen` (the pause) is apart from it and a reconnect never touches it. */
  let logLink = $state.raw<LogLink>(initialLink);
  const link = $derived(linkStatus(logLink));
  /** The open line, by its id (see `LogLine`). */
  let expanded = $state<string | null>(null);
  /** DU-43: recurring warnings and errors as one line each. */
  let fold = $state(true);
  let body = $state<HTMLElement>();
  let stickToEnd = true;
  /** On a narrow screen the filters and actions fold away behind one button, so the lines keep the height. */
  let toolsOpen = $state(false);
  const filtered = $derived(Boolean(query.trim()) || Boolean(mod));

  const paused = $derived(frozen !== null);
  const modules = $derived([...new Set(entries.map((entry) => entry.mod).filter((m): m is string => Boolean(m)))].sort());
  const shown = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    return (frozen ?? entries).filter((entry) => {
      if (mod && entry.mod !== mod) return false;
      if (!needle) return true;
      return (entry.msg + " " + (entry.mod ?? "") + " " + fieldsText(entry)).toLowerCase().includes(needle);
    });
  });
  /** What is drawn: the matching entries, with repeats folded. Copy and download keep every entry. */
  const lines = $derived(foldLog(shown, fold));
  /** Lines that arrived after the pause, counted by sequence number (the buffer may have dropped older ones). */
  const waiting = $derived.by(() => {
    if (!frozen) return 0;
    const last = frozen.length ? frozen[frozen.length - 1]!.seq : 0;
    let count = 0;
    for (let index = entries.length - 1; index >= 0 && entries[index]!.seq > last; index--) count++;
    return count;
  });

  interface FieldToken { key: string; value: string; kind: "bool" | "num" | "err" | "str" }

  function fieldPairs(entry: LogEntry): FieldToken[] {
    return Object.entries(entry.fields).map(([key, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      const lower = key.toLowerCase();
      const kind: FieldToken["kind"] =
        lower === "err" || lower === "error" || (lower === "ok" && value === false) ? "err"
        : typeof value === "boolean" ? "bool"
        : typeof value === "number" ? "num"
        : "str";
      return { key, value: text, kind };
    });
  }

  function fieldsText(entry: LogEntry): string {
    const pairs = fieldPairs(entry);
    if (!pairs.length) return "";
    return pairs.map(({ key, value }) => key + "=" + value).join(" ");
  }

  function lineText(entry: LogEntry): string {
    return [entry.ts, entry.level.toUpperCase().padEnd(5), entry.mod ?? "-", entry.msg, fieldsText(entry)].filter(Boolean).join(" ");
  }

  /** Lines up to this sequence number were cleared by the operator: a back-fill does not bring them back. */
  let clearedUpTo = 0;
  /**
   * The console's numbering against the service's, which starts at 1 again after a restart: the lines of the new
   * run continue above the newest one seen instead of hiding behind old numbers or the cleared range.
   */
  let seqMark: SeqMark = initialMark;

  /**
   * Merges entries by sequence number: duplicates dropped, order kept, the newest `MAX_LINES` kept. `backfill`:
   * the service's recent lines (a newest number below the newest one seen means it restarted).
   */
  function merge(raw: LogEntry[], backfill = false): void {
    const aligned = alignSeq(seqMark, entries, raw, { backfill });
    seqMark = aligned.mark;
    const incoming = aligned.entries;
    const fresh = clearedUpTo ? incoming.filter((entry) => entry.seq > clearedUpTo) : incoming;
    const next = mergeBySeq(entries, fresh, MAX_LINES);
    if (next !== entries) entries = next;
  }

  let pending: LogEntry[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  function enqueue(entry: LogEntry): void {
    pending.push(entry);
    flushTimer ??= setTimeout(() => {
      flushTimer = undefined;
      const batch = pending;
      pending = [];
      merge(batch);
    }, 120);
  }

  /** Whether the session still holds; a 401 here also signs the console out. */
  async function signedIn(): Promise<boolean> {
    try {
      await api("logs/recent?limit=1&level=error");
      return true;
    } catch (err) {
      return !(err instanceof ApiError && err.status === 401);
    }
  }

  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function disconnect(): void {
    clearTimeout(retry);
    retry = undefined;
    source?.close();
    source = undefined;
    clearTimeout(flushTimer);
    flushTimer = undefined;
    // Lines already received are kept; the next back-fill brings anything missed.
    const batch = pending;
    pending = [];
    merge(batch);
  }

  function connect(gen: number, minLevel: LogLevel): void {
    const stream = new EventSource("/api/logs/stream?level=" + minLevel);
    source = stream;
    stream.onopen = () => send({ type: "streamOpen", gen });
    stream.addEventListener("log", (event) => {
      if (source !== stream) return;
      try {
        enqueue(JSON.parse((event as MessageEvent<string>).data) as LogEntry);
      } catch { /* a malformed line is skipped */ }
    });
    // The browser retries dropped connections itself; a refused stream (HTTP error) is closed for good.
    stream.onerror = () => send({ type: "streamError", gen, closed: stream.readyState === EventSource.CLOSED });
  }

  /** Runs one transition of the link and its effects; events of an older connection are ignored by the reducer. */
  function send(event: LogEvent): void {
    const { next, effects } = logReducer(logLink, event);
    logLink = next;
    for (const effect of effects) {
      switch (effect.type) {
        case "clear":
          entries = [];
          clearedUpTo = 0;
          seqMark = forgetHigh(seqMark);
          // Paused lines of another level would mislead too.
          if (frozen) frozen = [];
          expanded = null;
          break;
        case "disconnect": disconnect(); break;
        case "backfill":
          void api<{ entries: LogEntry[] }>("logs/recent?limit=300&level=" + effect.level)
            .then((data) => { if (logLink.gen === effect.gen) merge(data.entries, true); }, () => { /* the stream below reports connectivity */ })
            .finally(() => send({ type: "backfilled", gen: effect.gen }));
          break;
        case "connect": connect(effect.gen, effect.level); break;
        case "checkSession":
          // An expired session is not retried: the console returns to the sign-in page.
          void signedIn().then((ok) => send({ type: "sessionChecked", gen: effect.gen, signedIn: ok, retryAt: Date.now() + RETRY_MS }));
          break;
        case "scheduleRetry":
          clearTimeout(retry);
          retry = setTimeout(() => send({ type: "retry", gen: effect.gen }), Math.max(0, effect.at - Date.now()));
          break;
      }
    }
  }

  // One live stream while the panel is open; a level change reconnects with it (and only then clears the lines).
  $effect(() => {
    if (!terminal.open) return;
    const minLevel = level;
    untrack(() => send({ type: "open", level: minLevel }));
  });
  $effect(() => {
    if (terminal.open) return;
    untrack(() => send({ type: "close" }));
  });
  $effect(() => () => untrack(() => send({ type: "close" })));

  // Follow the newest line unless paused or scrolled away from the end.
  $effect(() => {
    void shown.length;
    if (!terminal.open || paused || !body || !stickToEnd) return;
    queueMicrotask(() => { if (body) body.scrollTop = body.scrollHeight; });
  });

  function onscroll() {
    if (!body) return;
    stickToEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
  }

  function togglePause() {
    if (frozen) {
      frozen = null;
      stickToEnd = true;
    } else {
      frozen = entries;
    }
  }

  function toggle(id: string) {
    expanded = expanded === id ? null : id;
  }

  /** A click on a line opens its details, unless it ended a text selection. */
  function rowClick(id: string) {
    if (window.getSelection()?.toString()) return;
    toggle(id);
  }

  /** Longest filter a clicked field writes: a long value still matches by its beginning. */
  const TOKEN_FILTER_MAX = 120;

  /** A click on a `key=value` field filters the log by it, unless the click ended a text selection. */
  function filterBy(event: MouseEvent, pair: FieldToken) {
    event.stopPropagation();
    if (window.getSelection()?.toString()) return;
    query = (pair.key + "=" + pair.value).slice(0, TOKEN_FILTER_MAX);
    // The filter that now applies is shown, also where the tools are folded away.
    toolsOpen = true;
  }

  function clear() {
    clearedUpTo = Math.max(clearedUpTo, entries.length ? entries[entries.length - 1]!.seq : 0);
    entries = [];
    if (frozen) frozen = [];
    expanded = null;
  }

  const text = () => shown.map(lineText).join("\n");
  const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
  const levelLabel = (value: LogLevel) => t(value === "debug" ? "term.debug" : value === "info" ? "term.info" : value === "warn" ? "term.warn" : "term.error");
  const linkLabel = $derived(paused ? t("term.paused") : link === "live" ? t("term.live") : link === "offline" ? t("term.offline") : t("term.connecting"));
  const sizeName = (size: TerminalSize) => size === "sm" ? t("term.size.compact") : size === "lg" ? t("term.size.tall") : t("term.size.standard");
  /** The size button names the height it gives next. */
  const sizeLabel = $derived(t("term.resize", { size: sizeName(nextTerminalSize(terminal.size)) }));
</script>

<section class="terminal" class:open={terminal.open} class:sm={terminal.open && terminal.size === "sm"} class:lg={terminal.open && terminal.size === "lg"} aria-label={t("term.title")}>
  <header class="term-bar">
    <button class="term-toggle" type="button" aria-expanded={terminal.open} title={terminal.open ? t("term.collapse") : t("term.expand")} onclick={() => setTerminal(!terminal.open)}>
      <Icon name="terminal" />
      <span class="term-title">{t("term.title")}</span>
      {#if terminal.open}
        <span class="dot {paused ? 'warn' : link === 'live' ? 'ok' : link === 'offline' ? 'danger' : 'off'}"></span>
        <span class="term-link">{linkLabel}</span>
      {/if}
      <span class="term-chev" class:flip={terminal.open}><Icon name="chevron-up" size={14} /></span>
    </button>
    {#if terminal.open}
      <button class="btn ghost sm term-more" type="button" aria-expanded={toolsOpen} aria-controls="term-tools" onclick={() => (toolsOpen = !toolsOpen)}>
        <Icon name="more" size={14} />{t("term.tools")}{#if filtered && !toolsOpen}<span class="dot warn"></span>{/if}
      </button>
      <div class="term-tools" class:folded={!toolsOpen} id="term-tools">
        <div class="term-select"><Select size="sm" label={t("term.level")} value={level} onchange={(v) => (level = v)}
          options={LEVELS.map((value) => ({ value, label: levelLabel(value) }))} /></div>
        <div class="term-select"><Select size="sm" label={t("term.module")} value={mod} onchange={(v) => (mod = v)}
          options={[{ value: "", label: t("term.allModules") }, ...modules.map((value) => ({ value, label: value }))]} /></div>
        <div class="search term-search">
          <Icon name="search" size={14} />
          <input class="input sm" type="search" placeholder={t("term.search")} aria-label={t("term.search")} bind:value={query} />
        </div>
        <button class="btn sm" type="button" onclick={togglePause}>
          <Icon name={paused ? "play" : "pause"} size={14} />{paused ? (waiting ? t("term.resumeNew", { n: waiting }) : t("term.resume")) : t("term.pause")}
        </button>
        <button class="btn sm" type="button" aria-pressed={fold} title={t("term.foldHint")} onclick={() => (fold = !fold)}>
          <Icon name="layers" size={14} />{t("term.fold")}
        </button>
        <button class="btn ghost icon sm" type="button" title={t("term.copy")} aria-label={t("term.copy")} onclick={() => copyText(text())}><Icon name="copy" size={14} /></button>
        <button class="btn ghost icon sm" type="button" title={t("term.download")} aria-label={t("term.download")} onclick={() => downloadText("tgseek-" + stamp() + ".log", text() + "\n")}><Icon name="download" size={14} /></button>
        <button class="btn ghost icon sm" type="button" title={t("term.clear")} aria-label={t("term.clear")} onclick={clear}><Icon name="trash" size={14} /></button>
        <button class="btn ghost icon sm term-size" type="button" title={sizeLabel} aria-label={sizeLabel}
          onclick={() => setTerminal(true, nextTerminalSize(terminal.size))}><Icon name={terminal.size === "lg" ? "minimize" : "maximize"} size={14} /></button>
      </div>
    {/if}
  </header>
  {#if terminal.open}
    <div class="term-body" bind:this={body} {onscroll} role="log" aria-live="off">
      {#each lines as line (line.id)}
        {@const entry = line.entry}
        <div class="term-line {entry.level}" class:open={expanded === line.id}>
          <!-- The time is the keyboard control; the rest of the line stays selectable text. -->
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
          <div class="term-row" onclick={() => rowClick(line.id)}>
            <button class="term-time" type="button" aria-expanded={expanded === line.id} title={t("term.details")} onclick={(event) => { event.stopPropagation(); toggle(line.id); }}>{clock(Date.parse(entry.ts) || Date.now())}</button>
            <span class="term-level">{entry.level}</span>
            <span class="term-mod">{entry.mod ?? "—"}</span>
            <span class="term-content">
              <span class="term-msg">{entry.msg}</span>
              {#if line.count > 1}<span class="term-repeat tnum">{t("term.repeat", { n: line.count, first: clock(Date.parse(line.firstTs) || Date.now()) })}</span>{/if}
              {#if Object.keys(entry.fields).length}
                <span class="term-fields">
                  {#each fieldPairs(entry) as pair (pair.key)}
                    <!-- Pointer only: the search field does the same from the keyboard, and a thousand lines stay out of the tab order. -->
                    <button class="term-kv" type="button" tabindex="-1" title={t("term.filterBy")} onclick={(event) => filterBy(event, pair)}><span class="term-k">{pair.key}</span><span class="term-eq">=</span><span class="term-v {pair.kind}">{pair.value}</span></button>
                  {/each}
                </span>
              {/if}
            </span>
          </div>
          {#if expanded === line.id}<pre class="term-json">{JSON.stringify({ ts: entry.ts, level: entry.level, mod: entry.mod, msg: entry.msg, ...entry.fields }, null, 2)}</pre>{/if}
        </div>
      {:else}
        <div class="term-empty">{entries.length ? t("term.noMatch") : t("term.empty")}</div>
      {/each}
    </div>
    <footer class="term-foot"><span class="meta"><span>{t("term.lines", { n: lines.length })}</span>{#if lines.length < shown.length}<span>{t("term.folded", { n: shown.length - lines.length })}</span>{/if}</span><span>{t("term.hint")}</span></footer>
  {/if}
</section>
