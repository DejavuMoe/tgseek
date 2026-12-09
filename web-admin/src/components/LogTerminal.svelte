<script lang="ts">
  import { api } from "../lib/api";
  import { clock } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type { LogEntry, LogLevel } from "../lib/types";
  import { copyText, downloadText, setTerminal, terminal } from "../lib/ui.svelte";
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
  let link = $state<"connecting" | "live" | "offline">("connecting");
  let expanded = $state<number | null>(null);
  let body = $state<HTMLElement>();
  let stickToEnd = true;
  /** Bumped to reopen the stream after the browser gave up on it. */
  let attempt = $state(0);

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
  const waiting = $derived(frozen ? entries.length - frozen.length : 0);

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

  /** Merges entries by sequence number: newer ones are appended, duplicates dropped. */
  function merge(incoming: LogEntry[]): void {
    if (!incoming.length) return;
    const last = entries.length ? entries[entries.length - 1]!.seq : 0;
    const fresh = incoming.filter((entry) => entry.seq > last);
    if (!fresh.length) return;
    const next = entries.concat(fresh);
    entries = next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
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

  async function backfill(minLevel: LogLevel): Promise<void> {
    try {
      const data = await api<{ entries: LogEntry[] }>("logs/recent?limit=300&level=" + minLevel);
      merge(data.entries);
    } catch { /* the stream below reports connectivity */ }
  }

  // One live stream while the panel is open; reconnects with the level that is selected now.
  $effect(() => {
    if (!terminal.open) return;
    const minLevel = level;
    void attempt;
    entries = [];
    frozen = null;
    link = "connecting";
    let source: EventSource | undefined;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    void backfill(minLevel).then(() => {
      if (closed) return;
      source = new EventSource("/api/logs/stream?level=" + minLevel);
      source.onopen = () => { link = "live"; };
      source.addEventListener("log", (event) => {
        try {
          enqueue(JSON.parse((event as MessageEvent<string>).data) as LogEntry);
        } catch { /* a malformed line is skipped */ }
      });
      source.onerror = () => {
        link = "offline";
        // The browser retries dropped connections itself; a refused stream (HTTP error) is closed for good, so reopen it later.
        if (source?.readyState === EventSource.CLOSED && !closed) retry = setTimeout(() => { attempt++; }, 5000);
      };
    });
    return () => {
      closed = true;
      clearTimeout(retry);
      source?.close();
      clearTimeout(flushTimer);
      flushTimer = undefined;
      pending = [];
    };
  });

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

  function clear() {
    entries = [];
    if (frozen) frozen = [];
    expanded = null;
  }

  const text = () => shown.map(lineText).join("\n");
  const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
  const levelLabel = (value: LogLevel) => t(value === "debug" ? "term.debug" : value === "info" ? "term.info" : value === "warn" ? "term.warn" : "term.error");
  const linkLabel = $derived(paused ? t("term.paused") : link === "live" ? t("term.live") : link === "offline" ? t("term.offline") : t("term.connecting"));
</script>

<section class="terminal" class:open={terminal.open} class:lg={terminal.open && terminal.size === "lg"} aria-label={t("term.title")}>
  <header class="term-bar">
    <button class="term-toggle" type="button" aria-expanded={terminal.open} title={terminal.open ? t("term.collapse") : t("term.expand")} onclick={() => setTerminal(!terminal.open)}>
      <Icon name="terminal" size={15} />
      <span class="term-title">{t("term.title")}</span>
      {#if terminal.open}
        <span class="dot {paused ? 'warn' : link === 'live' ? 'ok live' : link === 'offline' ? 'danger' : 'off'}"></span>
        <span class="term-link">{linkLabel}</span>
      {/if}
      <span class="term-chev" class:flip={terminal.open}><Icon name="chevron-up" size={14} /></span>
    </button>
    {#if terminal.open}
      <div class="term-tools">
        <div class="term-select"><Select size="sm" label={t("term.level")} value={level} onchange={(v) => (level = v)}
          options={LEVELS.map((value) => ({ value, label: levelLabel(value) }))} /></div>
        <div class="term-select"><Select size="sm" label={t("term.module")} value={mod} onchange={(v) => (mod = v)}
          options={[{ value: "", label: t("term.allModules") }, ...modules.map((value) => ({ value, label: value }))]} /></div>
        <div class="search term-search">
          <Icon name="search" size={13} />
          <input class="input sm" type="search" placeholder={t("term.search")} aria-label={t("term.search")} bind:value={query} />
        </div>
        <button class="btn sm" type="button" onclick={togglePause}>
          <Icon name={paused ? "play" : "pause"} size={13} />{paused ? (waiting ? t("term.resumeNew", { n: waiting }) : t("term.resume")) : t("term.pause")}
        </button>
        <button class="btn ghost icon sm" type="button" title={t("term.copy")} aria-label={t("term.copy")} onclick={() => copyText(text())}><Icon name="copy" size={14} /></button>
        <button class="btn ghost icon sm" type="button" title={t("term.download")} aria-label={t("term.download")} onclick={() => downloadText("tgseek-" + stamp() + ".log", text() + "\n")}><Icon name="download" size={14} /></button>
        <button class="btn ghost icon sm" type="button" title={t("term.clear")} aria-label={t("term.clear")} onclick={clear}><Icon name="trash" size={14} /></button>
        <button class="btn ghost icon sm" type="button" title={terminal.size === "lg" ? t("term.smaller") : t("term.bigger")} aria-label={terminal.size === "lg" ? t("term.smaller") : t("term.bigger")}
          onclick={() => setTerminal(true, terminal.size === "lg" ? "md" : "lg")}><Icon name="layers" size={14} /></button>
      </div>
    {/if}
  </header>
  {#if terminal.open}
    <div class="term-body" bind:this={body} {onscroll} role="log" aria-live="off">
      {#each shown as entry (entry.seq)}
        <div class="term-line {entry.level}" class:open={expanded === entry.seq}>
          <button class="term-row" type="button" onclick={() => (expanded = expanded === entry.seq ? null : entry.seq)}>
            <span class="term-time">{clock(Date.parse(entry.ts) || Date.now())}</span>
            <span class="term-level">{entry.level}</span>
            <span class="term-mod">{entry.mod ?? "—"}</span>
            <span class="term-content">
              <span class="term-msg">{entry.msg}</span>
              {#if Object.keys(entry.fields).length}
                <span class="term-fields">
                  {#each fieldPairs(entry) as pair (pair.key)}
                    <span class="term-kv"><span class="term-k">{pair.key}</span><span class="term-eq">=</span><span class="term-v {pair.kind}">{pair.value}</span></span>
                  {/each}
                </span>
              {/if}
            </span>
          </button>
          {#if expanded === entry.seq}<pre class="term-json">{JSON.stringify({ ts: entry.ts, level: entry.level, mod: entry.mod, msg: entry.msg, ...entry.fields }, null, 2)}</pre>{/if}
        </div>
      {:else}
        <div class="term-empty">{entries.length ? t("term.noMatch") : t("term.empty")}</div>
      {/each}
    </div>
    <footer class="term-foot"><span class="tnum">{t("term.lines", { n: shown.length })}</span><span>{t("term.hint")}</span></footer>
  {/if}
</section>
