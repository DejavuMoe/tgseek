/**
 * Stylesheet for the embedded Web Admin Console, served as `/app.css`.
 *
 * Kept in an ordinary template literal on purpose: String.raw tags must never be
 * used here, because `bun build --compile` rewrites non-ASCII characters to
 * `\uXXXX` escapes, which String.raw tags would then ship to the browser verbatim.
 * The stylesheet also avoids backslashes and `${` so the literal stays exact.
 */
export const ADMIN_CSS = `
:root {
  color-scheme: light;
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-2: #f9fafb;
  --sunken: #f1f3f5;
  --hover: #eef1f4;
  --line: #e3e6ea;
  --line-strong: #d0d5db;
  --text: #0f1720;
  --text-2: #3f4a55;
  --muted: #6b7682;
  --accent: #0f766e;
  --accent-hover: #0d5f59;
  --accent-soft: #e6f4f2;
  --accent-line: #a7d8d1;
  --on-accent: #ffffff;
  --success: #047857; --success-soft: #e7f6ef; --success-line: #a6dcc4;
  --warning: #b45309; --warning-soft: #fdf3e3; --warning-line: #f1cf96;
  --danger: #be123c;  --danger-soft: #fdecef;  --danger-line: #f4b4c1;
  --info: #0369a1;    --info-soft: #e7f3fa;    --info-line: #a9d3ec;
  --neutral-soft: #eef0f2;
  --shadow-sm: 0 1px 2px rgba(15, 23, 32, .05);
  --shadow: 0 1px 2px rgba(15, 23, 32, .04), 0 4px 16px rgba(15, 23, 32, .06);
  --shadow-lg: 0 12px 40px rgba(15, 23, 32, .18), 0 2px 6px rgba(15, 23, 32, .08);
  --radius: 10px;
  --radius-sm: 7px;
  --sidebar: 232px;
  --mono: ui-monospace, "SF Mono", "Cascadia Code", "JetBrains Mono", Menlo, Consolas, monospace;
  font: 14px/1.55 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif;
  -webkit-text-size-adjust: 100%;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #0b0f13;
    --surface: #12171c;
    --surface-2: #151b21;
    --sunken: #0e1317;
    --hover: #1b232a;
    --line: #232c34;
    --line-strong: #33404a;
    --text: #e8edf1;
    --text-2: #bcc6ce;
    --muted: #8593a0;
    --accent: #2dd4bf;
    --accent-hover: #5eead4;
    --accent-soft: rgba(45, 212, 191, .12);
    --accent-line: rgba(45, 212, 191, .38);
    --on-accent: #042f2e;
    --success: #34d399; --success-soft: rgba(52, 211, 153, .12); --success-line: rgba(52, 211, 153, .35);
    --warning: #fbbf24; --warning-soft: rgba(251, 191, 36, .12); --warning-line: rgba(251, 191, 36, .35);
    --danger: #fb7185;  --danger-soft: rgba(251, 113, 133, .12); --danger-line: rgba(251, 113, 133, .38);
    --info: #38bdf8;    --info-soft: rgba(56, 189, 248, .12);    --info-line: rgba(56, 189, 248, .35);
    --neutral-soft: #1c242b;
    --shadow-sm: 0 1px 2px rgba(0, 0, 0, .3);
    --shadow: 0 1px 2px rgba(0, 0, 0, .3), 0 6px 20px rgba(0, 0, 0, .25);
    --shadow-lg: 0 16px 48px rgba(0, 0, 0, .55), 0 2px 8px rgba(0, 0, 0, .4);
  }
}

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { margin: 0; }
body { background: var(--bg); color: var(--text); min-height: 100dvh; }
h1, h2, h3, h4, p { margin: 0; }
h1 { font-size: 1.32rem; line-height: 1.3; letter-spacing: -.015em; font-weight: 650; }
h2 { font-size: 1.02rem; line-height: 1.35; font-weight: 640; letter-spacing: -.005em; }
h3 { font-size: .94rem; font-weight: 620; }
a { color: var(--accent); }
code, .mono { font-family: var(--mono); font-size: .86em; }
.num, .tabular { font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.break { overflow-wrap: anywhere; word-break: break-word; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
::selection { background: var(--accent-soft); }

/* ---------- Form controls ---------- */
button, input, select, textarea { font: inherit; color: inherit; }
input, select, textarea {
  width: 100%; min-width: 0; padding: .5rem .7rem; border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm); background: var(--surface); color: var(--text);
  transition: border-color .12s, box-shadow .12s;
}
input:hover, select:hover, textarea:hover { border-color: var(--muted); }
input:focus, select:focus, textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
input:disabled, select:disabled, textarea:disabled { background: var(--sunken); color: var(--muted); cursor: not-allowed; }
input[type=checkbox], input[type=radio] { width: auto; accent-color: var(--accent); margin: 0; }
textarea { resize: vertical; min-height: 6rem; line-height: 1.6; }
textarea.tall { min-height: 22rem; font-size: .94rem; }
input::placeholder, textarea::placeholder { color: var(--muted); opacity: .8; }

.field { display: grid; gap: .35rem; min-width: 0; }
.field > .label { font-size: .84rem; font-weight: 560; color: var(--text-2); }
.field > .hint { font-size: .8rem; color: var(--muted); }
.field > .hint.accent { color: var(--accent); }
.form-grid { display: grid; gap: 1rem; }
.form-grid.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.form-grid.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.span-all { grid-column: 1 / -1; }
.check-row { display: flex; align-items: center; gap: .55rem; cursor: pointer; color: var(--text-2); }
.check-list { display: grid; gap: .45rem; max-height: 16rem; overflow: auto; padding: .6rem .7rem; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); }
.radio-group { display: flex; flex-wrap: wrap; gap: .5rem; }
.radio-group .check-row { padding: .4rem .7rem; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface); }
.form-error { padding: .6rem .8rem; border-radius: var(--radius-sm); background: var(--danger-soft); color: var(--danger); border: 1px solid var(--danger-line); font-size: .88rem; }

/* ---------- Buttons ---------- */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: .4rem; white-space: nowrap;
  padding: .45rem .85rem; min-height: 2.15rem; border-radius: var(--radius-sm); border: 1px solid var(--line-strong);
  background: var(--surface); color: var(--text); font-weight: 540; font-size: .9rem; cursor: pointer;
  box-shadow: var(--shadow-sm); transition: background .12s, border-color .12s, color .12s;
}
.btn:hover { background: var(--hover); }
.btn:disabled { opacity: .55; cursor: not-allowed; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.btn.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn.danger { color: var(--danger); }
.btn.danger:hover { background: var(--danger-soft); border-color: var(--danger-line); }
.btn.danger-solid { background: var(--danger); border-color: var(--danger); color: #fff; }
.btn.ghost { background: transparent; border-color: transparent; box-shadow: none; color: var(--text-2); }
.btn.ghost:hover { background: var(--hover); color: var(--text); }
.btn.sm { min-height: 1.85rem; padding: .25rem .6rem; font-size: .83rem; }
.btn.icon { padding: .3rem; min-width: 2rem; }
.btn.busy { position: relative; color: transparent !important; pointer-events: none; }
.btn.busy::after {
  content: ""; position: absolute; width: 1rem; height: 1rem; border-radius: 50%;
  border: 2px solid var(--muted); border-right-color: transparent; animation: spin .7s linear infinite;
}
.btn.primary.busy::after, .btn.danger-solid.busy::after { border-color: var(--on-accent); border-right-color: transparent; }
.btn-row { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.btn-row.end { justify-content: flex-end; }
@keyframes spin { to { transform: rotate(360deg); } }

/* Switch (button[role=switch]) */
.switch {
  position: relative; flex: none; width: 2.35rem; height: 1.35rem; padding: 0; border-radius: 999px;
  border: 1px solid var(--line-strong); background: var(--line-strong); cursor: pointer; transition: background .15s, border-color .15s;
}
.switch::after {
  content: ""; position: absolute; top: 1px; left: 1px; width: calc(1.35rem - 4px); height: calc(1.35rem - 4px);
  border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, .25); transition: transform .15s;
}
.switch[aria-checked=true] { background: var(--accent); border-color: var(--accent); }
.switch[aria-checked=true]::after { transform: translateX(1rem); }
.switch:disabled { opacity: .5; cursor: not-allowed; }
.switch-row { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: .75rem 0; border-top: 1px solid var(--line); }
.switch-row:first-child { border-top: 0; }
.switch-row .text { display: grid; gap: .1rem; min-width: 0; }
.switch-row .title { font-weight: 560; }
.switch-row .desc { color: var(--muted); font-size: .84rem; }

/* ---------- Badges & pills ---------- */
.badge {
  display: inline-flex; align-items: center; gap: .3rem; padding: .08rem .5rem; border-radius: 999px;
  font-size: .76rem; font-weight: 560; line-height: 1.5; white-space: nowrap; border: 1px solid var(--line);
  background: var(--neutral-soft); color: var(--text-2);
}
.badge.accent { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-line); }
.badge.success { background: var(--success-soft); color: var(--success); border-color: var(--success-line); }
.badge.warning { background: var(--warning-soft); color: var(--warning); border-color: var(--warning-line); }
.badge.danger { background: var(--danger-soft); color: var(--danger); border-color: var(--danger-line); }
.badge.info { background: var(--info-soft); color: var(--info); border-color: var(--info-line); }
.badge.mono { font-family: var(--mono); font-weight: 500; }
.pill { padding-left: .45rem; }
.pill::before { content: ""; width: .42rem; height: .42rem; border-radius: 50%; background: currentColor; flex: none; }
.pill.live::before { animation: pulse 1.8s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
.badges { display: flex; flex-wrap: wrap; gap: .35rem; align-items: center; }

/* ---------- Login ---------- */
.login-screen { min-height: 100dvh; display: grid; place-items: center; padding: 1.5rem; background:
  radial-gradient(60rem 30rem at 50% -10%, var(--accent-soft), transparent 70%), var(--bg); }
.login-card { width: min(24rem, 100%); padding: 2rem; display: grid; gap: 1.25rem; background: var(--surface); border: 1px solid var(--line); border-radius: 14px; box-shadow: var(--shadow); }
.login-card .brand { margin-bottom: .25rem; }
.login-card h1 { font-size: 1.25rem; }
.login-card p.muted { font-size: .88rem; margin-top: .2rem; }
.login-card .btn { width: 100%; min-height: 2.5rem; }

/* ---------- Brand ---------- */
.brand { display: flex; align-items: center; gap: .6rem; font-weight: 680; letter-spacing: -.01em; color: inherit; text-decoration: none; }
.brand-mark { width: 1.9rem; height: 1.9rem; flex: none; }
.brand-mark .bg { fill: var(--accent); }
.brand-mark .fg { fill: var(--on-accent); }
.brand-name { font-size: 1.02rem; }
.brand-sub { font-size: .74rem; color: var(--muted); font-weight: 500; display: block; letter-spacing: 0; }

/* ---------- Shell ---------- */
.shell { display: grid; grid-template-columns: var(--sidebar) minmax(0, 1fr); min-height: 100dvh; }
.sidebar {
  position: sticky; top: 0; height: 100dvh; display: flex; flex-direction: column; gap: 1rem;
  padding: 1.1rem .8rem; border-right: 1px solid var(--line); background: var(--surface);
}
.sidebar .brand { padding: .2rem .5rem .6rem; }
.nav { display: grid; gap: 2px; }
.nav-link {
  position: relative; display: flex; align-items: center; gap: .65rem; padding: .5rem .7rem; border-radius: var(--radius-sm);
  color: var(--text-2); text-decoration: none; font-weight: 520; font-size: .92rem;
}
.nav-link:hover { background: var(--hover); color: var(--text); }
.nav-link[aria-current=page] { background: var(--accent-soft); color: var(--accent); font-weight: 620; }
.nav-link[aria-current=page]::before {
  content: ""; position: absolute; left: -.8rem; top: .45rem; bottom: .45rem; width: 3px; border-radius: 0 3px 3px 0; background: var(--accent);
}
.nav-icon { width: 1.05rem; height: 1.05rem; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.sidebar-foot { margin-top: auto; display: grid; gap: .5rem; padding-top: .8rem; border-top: 1px solid var(--line); }
.sidebar-foot .meta { font-size: .76rem; color: var(--muted); padding: 0 .5rem; }
.sidebar-foot .btn { justify-content: flex-start; }

.main { min-width: 0; display: flex; flex-direction: column; }
.page-head {
  position: sticky; top: 0; z-index: 5; display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap;
  padding: 1.1rem 2rem; background: color-mix(in srgb, var(--bg) 88%, transparent); backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--line);
}
.page-head .titles { display: grid; gap: .15rem; min-width: 0; }
.page-head .subtitle { color: var(--muted); font-size: .88rem; }
.view { padding: 1.5rem 2rem 3rem; display: grid; gap: 1.5rem; align-content: start; max-width: 1280px; width: 100%; }
.view:focus { outline: none; }

/* ---------- Surfaces ---------- */
.card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow-sm); min-width: 0; }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: .75rem; flex-wrap: wrap; padding: .9rem 1.1rem; border-bottom: 1px solid var(--line); }
.card-head .titles { display: grid; gap: .1rem; min-width: 0; }
.card-head .desc { color: var(--muted); font-size: .84rem; }
.card-body { padding: 1rem 1.1rem; display: grid; gap: .9rem; }
.card-body.flush { padding: 0; }
.card-foot { padding: .75rem 1.1rem; border-top: 1px solid var(--line); background: var(--surface-2); border-radius: 0 0 var(--radius) var(--radius); }
.section { display: grid; gap: .85rem; }
.section-head { display: flex; align-items: flex-end; justify-content: space-between; gap: .75rem; flex-wrap: wrap; }
.section-head .titles { display: grid; gap: .15rem; }
.section-head .desc { color: var(--muted); font-size: .86rem; }
.grid { display: grid; gap: 1rem; }
.grid.kpis { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.grid.slots { grid-template-columns: repeat(auto-fill, minmax(15.5rem, 1fr)); }
.grid.cards { grid-template-columns: repeat(auto-fill, minmax(21rem, 1fr)); }
.grid.split { grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); align-items: start; }
.stack { display: grid; gap: .75rem; }
.row { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; min-width: 0; }
.row.between { justify-content: space-between; }
.spacer { flex: 1; }

/* KPI cards */
.kpi { padding: 1rem 1.1rem; display: grid; gap: .45rem; align-content: start; }
.kpi .kpi-label { font-size: .8rem; color: var(--muted); font-weight: 540; display: flex; align-items: center; gap: .4rem; }
.kpi .kpi-value { font-size: 1.55rem; font-weight: 650; letter-spacing: -.02em; line-height: 1.15; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.kpi .kpi-value .unit { font-size: .9rem; font-weight: 540; color: var(--muted); margin-left: .2rem; }
.kpi .kpi-sub { font-size: .8rem; color: var(--muted); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.meter { width: 100%; height: .35rem; appearance: none; -webkit-appearance: none; border: 0; border-radius: 999px; overflow: hidden; background: var(--sunken); }
.meter::-webkit-progress-bar { background: var(--sunken); border-radius: 999px; }
.meter::-webkit-progress-value { background: var(--accent); border-radius: 999px; }
.meter::-moz-progress-bar { background: var(--accent); border-radius: 999px; }

.counts { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); }
.count { padding: .85rem 1.1rem; display: grid; gap: .15rem; border-left: 1px solid var(--line); }
.count:first-child { border-left: 0; }
.count .label { font-size: .8rem; color: var(--muted); }
.count .value { font-size: 1.2rem; font-weight: 640; font-variant-numeric: tabular-nums; }

.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr)); gap: .75rem; }
.stat { padding: .7rem .85rem; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--line); display: grid; gap: .1rem; }
.stat .label { font-size: .78rem; color: var(--muted); }
.stat .value { font-size: 1.08rem; font-weight: 640; font-variant-numeric: tabular-nums; }

/* Segmented control & tabs */
.segmented { display: inline-flex; padding: 3px; gap: 2px; border-radius: 8px; background: var(--sunken); border: 1px solid var(--line); }
.segmented button { border: 0; background: transparent; padding: .28rem .7rem; border-radius: 6px; font-size: .84rem; font-weight: 540; color: var(--muted); cursor: pointer; }
.segmented button:hover { color: var(--text); }
.segmented button[aria-pressed=true] { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm); }
.tabs { display: flex; gap: .25rem; border-bottom: 1px solid var(--line); overflow-x: auto; scrollbar-width: none; }
.tabs::-webkit-scrollbar { display: none; }
.tab {
  position: relative; padding: .6rem .85rem; color: var(--muted); text-decoration: none; font-weight: 560; font-size: .92rem; white-space: nowrap;
  border: 0; background: none; cursor: pointer;
}
.tab:hover { color: var(--text); }
.tab[aria-selected=true] { color: var(--text); }
.tab[aria-selected=true]::after { content: ""; position: absolute; left: .6rem; right: .6rem; bottom: -1px; height: 2px; border-radius: 2px; background: var(--accent); }
.filter-pills { display: flex; flex-wrap: wrap; gap: .35rem; }
.filter-pills button {
  border: 1px solid var(--line); background: var(--surface); color: var(--text-2); padding: .25rem .75rem; border-radius: 999px;
  font-size: .83rem; cursor: pointer; font-weight: 520;
}
.filter-pills button:hover { background: var(--hover); }
.filter-pills button[aria-pressed=true] { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); }
.toolbar { display: flex; flex-wrap: wrap; gap: .6rem; align-items: center; }
.toolbar .grow { flex: 1 1 14rem; min-width: 0; }
.toolbar select { width: auto; max-width: 100%; }

/* Chart */
.chart-wrap { width: 100%; overflow: hidden; }
.chart { display: block; width: 100%; height: auto; }
.chart .grid-line { stroke: var(--line); stroke-width: 1; }
.chart .axis-label { fill: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.chart .bar { fill: var(--accent); opacity: .85; transition: opacity .1s; }
.chart .bar.zero { fill: var(--line-strong); opacity: .6; }
.chart .hit { fill: transparent; cursor: default; }
.chart g:hover .bar { opacity: 1; }
.chart g:hover .hit { fill: var(--accent-soft); }
.legend { display: flex; gap: 1rem; flex-wrap: wrap; font-size: .8rem; color: var(--muted); }

/* Tables */
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: .89rem; }
th { text-align: left; font-weight: 560; font-size: .78rem; color: var(--muted); padding: .6rem 1.1rem; background: var(--surface-2); border-bottom: 1px solid var(--line); white-space: nowrap; }
td { padding: .65rem 1.1rem; border-bottom: 1px solid var(--line); vertical-align: middle; }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:hover td { background: var(--surface-2); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
td.actions { text-align: right; white-space: nowrap; }

/* Lists */
.list { display: grid; }
.list-item { display: flex; gap: 1rem; align-items: flex-start; justify-content: space-between; padding: .85rem 1.1rem; border-top: 1px solid var(--line); min-width: 0; }
.list-item:first-child { border-top: 0; }
.list-item .main-col { display: grid; gap: .4rem; min-width: 0; flex: 1; }
.list-item .side-col { display: flex; gap: .35rem; align-items: center; flex: none; flex-wrap: wrap; justify-content: flex-end; }
.list-item .text { white-space: pre-wrap; overflow-wrap: anywhere; }
.list-item .meta { display: flex; flex-wrap: wrap; gap: .35rem .75rem; align-items: center; color: var(--muted); font-size: .8rem; font-variant-numeric: tabular-nums; }
.clamp { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: .45rem 1rem; font-size: .88rem; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; overflow-wrap: anywhere; min-width: 0; }

/* Slot & provider cards */
.slot-card { display: flex; flex-direction: column; }
.slot-card .card-body { flex: 1; gap: .7rem; align-content: start; }
.slot-role { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
.slot-role .name { font-weight: 640; }
.slot-role .key { font-family: var(--mono); font-size: .74rem; color: var(--muted); }
.slot-model { display: grid; gap: .1rem; padding: .6rem .7rem; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--line); min-width: 0; }
.slot-model .provider { font-size: .78rem; color: var(--muted); }
.slot-model .model { font-family: var(--mono); font-size: .88rem; font-weight: 560; overflow-wrap: anywhere; }
.slot-model.empty .model { font-family: inherit; color: var(--muted); font-weight: 500; }
.slot-params { font-size: .8rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.provider-card .card-head .titles .id { font-family: var(--mono); font-weight: 640; font-size: .98rem; }
.catalog { border-top: 1px solid var(--line); }
.catalog-head { display: flex; align-items: center; justify-content: space-between; gap: .5rem; flex-wrap: wrap; padding: .75rem 1.1rem; background: var(--surface-2); }
.catalog-head h3 { font-size: .86rem; }
.model-row { display: grid; gap: .45rem; padding: .7rem 1.1rem; border-top: 1px solid var(--line); }
.model-row .top { display: flex; gap: .75rem; align-items: center; justify-content: space-between; flex-wrap: wrap; }
.model-row .ident { display: grid; gap: .05rem; min-width: 0; }
.model-row .ident .id { font-family: var(--mono); font-size: .87rem; font-weight: 560; overflow-wrap: anywhere; }
.model-row .ident .alias { font-size: .8rem; color: var(--muted); }
.model-row.disabled .ident { opacity: .6; }
.upstream { border-top: 1px dashed var(--line-strong); padding: .75rem 1.1rem; display: grid; gap: .6rem; background: var(--sunken); }
.upstream-list { max-height: 18rem; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface); }
.upstream-row { display: flex; align-items: center; justify-content: space-between; gap: .75rem; padding: .45rem .7rem; border-top: 1px solid var(--line); }
.upstream-row:first-child { border-top: 0; }
.upstream-row .id { font-family: var(--mono); font-size: .84rem; overflow-wrap: anywhere; min-width: 0; }
.chips { display: flex; flex-wrap: wrap; gap: .35rem; }
.chip { border: 1px solid var(--line); background: var(--surface); border-radius: 999px; padding: .15rem .6rem; font-size: .8rem; font-family: var(--mono); cursor: pointer; color: var(--text-2); }
.chip:hover { border-color: var(--accent-line); color: var(--accent); background: var(--accent-soft); }

/* Probe results */
.probe { display: grid; gap: .35rem; padding: .65rem .8rem; border-radius: var(--radius-sm); border: 1px solid var(--line); background: var(--surface-2); }
.probe.ok { border-color: var(--success-line); background: var(--success-soft); }
.probe.fail { border-color: var(--danger-line); background: var(--danger-soft); }
.probe .headline { font-weight: 620; display: flex; gap: .5rem; align-items: center; }
.probe.ok .headline { color: var(--success); }
.probe.fail .headline { color: var(--danger); }
.probe-step { display: flex; gap: .6rem; align-items: baseline; font-size: .84rem; flex-wrap: wrap; }
.probe-step .mark { font-weight: 700; width: 1rem; flex: none; text-align: center; }
.probe-step .mark.ok { color: var(--success); }
.probe-step .mark.fail { color: var(--danger); }
.probe-step .latency { color: var(--muted); font-variant-numeric: tabular-nums; }
.probe-step .detail { flex-basis: 100%; padding-left: 1.6rem; color: var(--danger); overflow-wrap: anywhere; }

/* Callouts */
.callout { display: flex; gap: .75rem; padding: .8rem 1rem; border-radius: var(--radius); border: 1px solid var(--line); background: var(--surface-2); align-items: flex-start; }
.callout .body { display: grid; gap: .2rem; min-width: 0; }
.callout .title { font-weight: 620; }
.callout.warning { background: var(--warning-soft); border-color: var(--warning-line); }
.callout.warning .title { color: var(--warning); }
.callout.danger { background: var(--danger-soft); border-color: var(--danger-line); }
.callout.danger .title { color: var(--danger); }
.callout.info { background: var(--info-soft); border-color: var(--info-line); }
.callout.info .title { color: var(--info); }
.callout-icon { width: 1.1rem; height: 1.1rem; flex: none; margin-top: .1rem; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.callout.warning .callout-icon { color: var(--warning); }
.callout.danger .callout-icon { color: var(--danger); }
.callout.info .callout-icon { color: var(--info); }

/* Empty & loading */
.empty { display: grid; justify-items: center; gap: .4rem; padding: 2.2rem 1rem; text-align: center; color: var(--muted); }
.empty .empty-title { color: var(--text); font-weight: 600; }
.empty .empty-icon { width: 2.2rem; height: 2.2rem; fill: none; stroke: var(--line-strong); stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; margin-bottom: .3rem; }
.empty .btn { margin-top: .5rem; }
.skeleton { display: grid; gap: 1rem; }
.skel { border-radius: var(--radius); background: linear-gradient(90deg, var(--sunken) 25%, var(--hover) 37%, var(--sunken) 63%); background-size: 400% 100%; animation: shimmer 1.3s ease infinite; }
.skel.h-kpi { height: 6.5rem; }
.skel.h-row { height: 3.2rem; }
.skel.h-block { height: 14rem; }
@keyframes shimmer { 0% { background-position: 100% 50%; } 100% { background-position: 0 50%; } }
.spinner { width: 1.2rem; height: 1.2rem; border-radius: 50%; border: 2px solid var(--line-strong); border-right-color: var(--accent); animation: spin .7s linear infinite; }
.loading-line { display: flex; gap: .6rem; align-items: center; color: var(--muted); padding: 1rem 0; }

/* Code / pre */
pre.code {
  margin: 0; padding: .8rem 1rem; max-height: 24rem; overflow: auto; border-radius: var(--radius-sm); border: 1px solid var(--line);
  background: var(--sunken); font-family: var(--mono); font-size: .8rem; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere;
}
pre.report { font-family: inherit; font-size: .88rem; }

/* Timeline */
.timeline { display: grid; gap: 0; }
.tl-item { display: grid; grid-template-columns: 1rem minmax(0, 1fr); gap: .75rem; padding-bottom: .9rem; position: relative; }
.tl-item::before { content: ""; position: absolute; left: .43rem; top: 1.1rem; bottom: 0; width: 1px; background: var(--line); }
.tl-item:last-child::before { display: none; }
.tl-dot { width: .7rem; height: .7rem; border-radius: 50%; margin-top: .35rem; background: var(--muted); box-shadow: 0 0 0 3px var(--surface); }
.tl-dot.success { background: var(--success); }
.tl-dot.failed { background: var(--danger); }
.tl-dot.skipped { background: var(--warning); }
.tl-body { display: grid; gap: .25rem; min-width: 0; }

/* Dialog */
dialog.modal {
  padding: 0; border: 1px solid var(--line); border-radius: 14px; background: var(--surface); color: var(--text);
  width: min(34rem, calc(100vw - 2rem)); max-height: calc(100dvh - 3rem); box-shadow: var(--shadow-lg); overflow: hidden;
}
dialog.modal.wide { width: min(52rem, calc(100vw - 2rem)); }
dialog.modal[open] { display: flex; flex-direction: column; animation: pop .14s ease-out; }
dialog.modal::backdrop { background: rgba(8, 12, 16, .5); backdrop-filter: blur(2px); }
@keyframes pop { from { opacity: 0; transform: translateY(6px) scale(.985); } to { opacity: 1; transform: none; } }
.modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; padding: 1.05rem 1.25rem .9rem; border-bottom: 1px solid var(--line); }
.modal-head .titles { display: grid; gap: .15rem; min-width: 0; }
.modal-head .desc { color: var(--muted); font-size: .86rem; }
.modal-body { flex: 1 1 auto; min-height: 0; padding: 1.1rem 1.25rem; overflow: auto; display: grid; gap: 1rem; align-content: start; }
.modal-foot { display: flex; justify-content: flex-end; gap: .5rem; flex-wrap: wrap; padding: .85rem 1.25rem; border-top: 1px solid var(--line); background: var(--surface-2); }
.modal-foot .left { margin-right: auto; }
.modal form, .modal .modal-inner { display: contents; }
.close-x { font-size: 1.25rem; line-height: 1; }

/* Toasts */
.toasts { position: fixed; right: 1.25rem; bottom: 1.25rem; z-index: 100; display: grid; gap: .5rem; width: min(24rem, calc(100vw - 2.5rem)); }
.toast {
  display: flex; gap: .65rem; align-items: flex-start; padding: .75rem .85rem; border-radius: var(--radius); background: var(--surface);
  border: 1px solid var(--line); box-shadow: var(--shadow-lg); animation: toast-in .18s ease-out; font-size: .9rem;
}
.toast .dot { width: .55rem; height: .55rem; border-radius: 50%; margin-top: .42rem; flex: none; background: var(--info); }
.toast.success .dot { background: var(--success); }
.toast.error .dot { background: var(--danger); }
.toast.warning .dot { background: var(--warning); }
.toast .msg { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.toast .btn { margin: -.2rem -.3rem 0 0; }
.toast.leaving { opacity: 0; transform: translateY(4px); transition: opacity .18s, transform .18s; }
@keyframes toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }

/* ---------- Responsive ---------- */
@media (max-width: 1100px) {
  .grid.kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .grid.split { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 860px) {
  .shell { grid-template-columns: minmax(0, 1fr); }
  .sidebar {
    position: sticky; top: 0; z-index: 20; height: auto; flex-direction: row; flex-wrap: wrap; align-items: center; gap: .4rem .75rem;
    padding: .6rem 1rem 0; border-right: 0; border-bottom: 1px solid var(--line);
  }
  .sidebar .brand { padding: 0; flex: 1; }
  .brand-sub { display: none; }
  .nav { order: 3; flex-basis: 100%; display: flex; gap: .15rem; overflow-x: auto; scrollbar-width: none; margin: 0 -1rem; padding: 0 .75rem; }
  .nav::-webkit-scrollbar { display: none; }
  .nav-link { padding: .55rem .7rem .65rem; border-radius: 0; white-space: nowrap; font-size: .88rem; }
  .nav-link[aria-current=page] { background: none; }
  .nav-link[aria-current=page]::before { left: .5rem; right: .5rem; top: auto; bottom: 0; width: auto; height: 2px; border-radius: 2px 2px 0 0; }
  .nav-icon { display: none; }
  .sidebar-foot { order: 2; margin: 0; padding: 0; border: 0; display: flex; }
  .sidebar-foot .meta { display: none; }
  .page-head { position: static; padding: 1rem; }
  .view { padding: 1rem 1rem 2.5rem; gap: 1.1rem; }
  .counts { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .count:nth-child(4) { border-left: 0; }
  .count:nth-child(n+4) { border-top: 1px solid var(--line); }
  .form-grid.two, .form-grid.three { grid-template-columns: minmax(0, 1fr); }
  .grid.cards { grid-template-columns: minmax(0, 1fr); }
  .list-item { flex-direction: column; }
  .list-item .side-col { justify-content: flex-start; }
  th, td { padding-left: .8rem; padding-right: .8rem; }
}
@media (max-width: 520px) {
  .grid.kpis { grid-template-columns: minmax(0, 1fr); }
  .counts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .count { border-left: 0 !important; border-top: 1px solid var(--line); }
  .count:nth-child(-n+2) { border-top: 0; }
  .count:nth-child(even) { border-left: 1px solid var(--line) !important; }
  .toasts { right: .75rem; left: .75rem; bottom: .75rem; width: auto; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
}
`;
