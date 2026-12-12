/**
 * Real-tool acceptance run for the toolbox (docs/roadmap.md §1.4 TB-5).
 *
 * `scripts/toolbox-accept.sh` bundles this file and runs it with `docker exec` inside the hardened
 * container, as the service user, through the real `SandboxRunner` and the real launcher. It needs the
 * internet in the `install` phase (Debian archive, PyPI, the Python and Playwright download hosts, npm);
 * the `use` phase runs again after the container was recreated with no network at all, so a tool that
 * secretly downloads again fails there.
 *
 * Usage: bun driver.js --phase install|use [--only ffmpeg,python,chromium]
 *   install  starts from an empty toolbox, installs and uses ffmpeg, a Python with native packages, and
 *            headless Chromium, and records what needed a workaround
 *   use      only uses them again (no installer is run); exit code 0 only if all of them still work
 * The JSON report goes to stdout, a readable summary to stderr.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { hardenProcess } from "../../src/sandbox/harden";
import { SandboxError, SandboxRunner, type SandboxSettings } from "../../src/sandbox/runner";

hardenProcess();

const DATA = process.env.DATA_DIR ?? "/data";
const TOOLBOX = path.join(DATA, "sandbox", "toolbox");

const SETTINGS: SandboxSettings = {
  sandboxMode: "owner_anywhere",
  // The longest a single command may run; installs that take longer are split into several commands.
  sandboxTimeoutSec: 600,
  sandboxMaxOutputBytes: 65_536,
  sandboxMountEnabled: false,
  sandboxCodeTimeoutSec: 20,
  sandboxCodeMaxOutputBytes: 32_768,
  sandboxCodeAllowNetwork: false,
};
const runner = new SandboxRunner({ dataDir: DATA, settings: () => SETTINGS });

interface Step {
  tool: "ffmpeg" | "python" | "chromium";
  name: string;
  command: string;
  /** Decides the step: the exit code is 0 and, when given, this holds for stdout. */
  expect?: (stdout: string) => boolean;
  /** A step that only records an observation (never fails the run). */
  diag?: boolean;
  timeoutSec?: number;
}

interface StepResult {
  tool: string;
  name: string;
  ok: boolean;
  diag: boolean;
  exitCode: number | null;
  durationMs: number;
  limitExceeded?: string;
  notice?: string;
  refused?: string;
  stdout: string;
  stderr: string;
}

const clip = (text: string, max = 900): string => {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max / 2)}\n…\n${t.slice(-max / 2)}` : t;
};

async function runStep(step: Step): Promise<StepResult> {
  const base = { tool: step.tool, name: step.name, diag: step.diag ?? false };
  try {
    const r = await runner.exec(step.command, { timeoutSec: step.timeoutSec ?? 600 });
    const ok = r.exitCode === 0 && !r.timedOut && (step.expect ? step.expect(r.stdout) : true);
    return { ...base, ok, exitCode: r.exitCode, durationMs: r.durationMs,
      ...(r.limitExceeded ? { limitExceeded: r.limitExceeded } : {}), ...(r.notice ? { notice: r.notice } : {}),
      stdout: clip(r.stdout), stderr: clip(r.stderr) };
  } catch (err) {
    if (!(err instanceof SandboxError)) throw err;
    return { ...base, ok: false, exitCode: null, durationMs: 0, refused: err.message, stdout: "", stderr: "" };
  }
}

// ---------------------------------------------------------------------------------------------
// The three tools. `use` steps are shared by both phases; `install` steps exist only in the first.

/**
 * Two kinds of library directory a Debian package expects in the real `/usr/lib/<arch>/` tree that the toolbox's
 * unpacked copy does not provide to the dynamic linker (found by this run):
 *  - `libpulse.so.0` finds its `libpulsecommon-*.so` through an absolute RUNPATH (`/usr/lib/<arch>/pulseaudio`), the
 *    image's directory, not the toolbox's;
 *  - `libblas.so.3` and `liblapack.so.3` are only reachable through `update-alternatives` links (`blas/`, `lapack/`),
 *    and no post-install step runs without root.
 * `ffmpeg` links both, so a plain run fails to start. The first step records the plain run as a finding; the others
 * put these directories on `LD_LIBRARY_PATH`, the workaround an agent has to know.
 */
const LIBDIR_FIX = 'for d in "$TGSEEK_TOOLBOX"/usr/lib/*/pulseaudio "$TGSEEK_TOOLBOX"/usr/lib/*/blas "$TGSEEK_TOOLBOX"/usr/lib/*/lapack; do [ -d "$d" ] && LD_LIBRARY_PATH="$d:$LD_LIBRARY_PATH"; done; export LD_LIBRARY_PATH';

/** A one-second silent WAV, probed back: ffmpeg and ffprobe both run, and the duration is about 1 s. */
const FFMPEG_USE: Step[] = [
  {
    tool: "ffmpeg", name: "finding: ffmpeg -version with no workaround",
    command: "ffmpeg -hide_banner -version 2>&1 | head -2",
    diag: true,
  },
  {
    tool: "ffmpeg", name: "generate a 1 s WAV and probe it (private library directories on LD_LIBRARY_PATH)",
    command: [
      "set -e",
      LIBDIR_FIX,
      "mkdir -p accept",
      "ffmpeg -hide_banner -loglevel error -y -f lavfi -i anullsrc=r=8000:cl=mono -t 1 accept/silence.wav",
      "ffprobe -v error -show_entries format=duration -of csv=p=0 accept/silence.wav",
    ].join("\n"),
    expect: (out) => Math.abs(Number.parseFloat(out.trim().split("\n").pop() ?? "") - 1) < 0.2,
  },
  {
    tool: "ffmpeg", name: "encode a 1 s test pattern to MP4 (libx264)",
    command: [
      "set -e",
      LIBDIR_FIX,
      "ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=size=160x120:rate=10 -t 1 -pix_fmt yuv420p accept/test.mp4",
      "ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height -of csv=p=0 accept/test.mp4",
    ].join("\n"),
    expect: (out) => /h264,160,120/.test(out),
  },
];

const PYTHON_VENV = '"$TGSEEK_TOOLBOX/venvs/accept"';
const PYTHON_CHECK = [
  "import sys, numpy, PIL",
  "from PIL import Image",
  "a = numpy.arange(12.0).reshape(3, 4)",
  "assert float((a @ a.T).sum()) == 1134.0, 'numpy matmul'",
  "im = Image.new('RGB', (16, 16), (200, 30, 30)).resize((32, 32))",
  "assert im.getpixel((5, 5)) == (200, 30, 30), 'pillow'",
  "print('python', sys.version.split()[0], 'numpy', numpy.__version__, 'pillow', PIL.__version__)",
].join("\n");
const PYTHON_USE: Step[] = [
  {
    tool: "python", name: "run the toolbox Python with numpy and Pillow (native code)",
    command: `${PYTHON_VENV}/bin/python - <<'PY'\n${PYTHON_CHECK}\nPY`,
    expect: (out) => /^python 3\.\d+\.\d+ numpy \S+ pillow \S+/m.test(out),
  },
  {
    tool: "python", name: "uv run --offline --with pillow (cache in the owner workspace)",
    command: "uv run --offline --python 3.12 --with pillow python -c \"import PIL; print('uv-run pillow', PIL.__version__)\"",
    expect: (out) => /uv-run pillow \S+/.test(out),
    diag: true,
  },
];

/**
 * A page on 127.0.0.1 and a headless Chromium screenshot of it. Playwright's Node API from the toolbox;
 * with Playwright's default (it passes `--no-sandbox`: the container, not Chromium, is the sandbox); a diag step records whether Chromium's own sandbox (`chromiumSandbox: true`) can start.
 */
const SHOT_MJS = `
import http from "node:http";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.TGSEEK_TOOLBOX + "/lib/node_modules/playwright");
const html = "<!doctype html><meta charset=utf-8><title>accept</title><body style='font:24px sans-serif;background:#fff'><h1 id=t>tgseek toolbox acceptance</h1><p>Rendered by headless Chromium from the toolbox.</p></body>";
const server = http.createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(html); });
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const url = "http://127.0.0.1:" + server.address().port + "/";
// Playwright adds --no-sandbox itself unless chromiumSandbox is true; the diag step asks for Chromium's own sandbox.
const browser = await chromium.launch({ chromiumSandbox: Boolean(process.env.SHOT_CHROMIUM_SANDBOX) });
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 240 } });
  await page.goto(url);
  const heading = await page.textContent("#t");
  await page.screenshot({ path: "accept/shot.png" });
  const png = fs.readFileSync("accept/shot.png");
  const isPng = png.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  console.log(JSON.stringify({ version: browser.version(), heading, url, bytes: png.length, isPng }));
} finally { await browser.close(); server.close(); }
`;
const CHROMIUM_USE: Step[] = [
  {
    tool: "chromium", name: "finding: the same screenshot with Chromium's own sandbox (chromiumSandbox: true)",
    command: `mkdir -p accept\ncat > accept/shot.mjs <<'JS'\n${SHOT_MJS}\nJS\nSHOT_CHROMIUM_SANDBOX=1 node accept/shot.mjs 2>&1 | head -c 600`,
    diag: true,
  },
  {
    tool: "chromium", name: "screenshot a page served on 127.0.0.1 with headless Chromium",
    command: `mkdir -p accept\ncat > accept/shot.mjs <<'JS'\n${SHOT_MJS}\nJS\nnode accept/shot.mjs`,
    expect: (out) => {
      const line = out.trim().split("\n").pop() ?? "";
      try {
        const j = JSON.parse(line) as { heading: string; bytes: number; isPng: boolean };
        return j.isPng && j.bytes > 1500 && j.heading === "tgseek toolbox acceptance";
      } catch { return false; }
    },
  },
];

/** The Debian packages headless Chromium needs on Debian 13 (Playwright's own list for it), plus a font. */
const CHROMIUM_LIBS = [
  "libasound2t64", "libatk-bridge2.0-0t64", "libatk1.0-0t64", "libcairo2", "libcups2t64", "libdbus-1-3", "libdrm2",
  "libgbm1", "libglib2.0-0t64", "libnspr4", "libnss3", "libpango-1.0-0", "libx11-6", "libxcb1", "libxcomposite1",
  "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2", "fonts-liberation",
];

const INSTALL: Record<string, Step[]> = {
  ffmpeg: [
    { tool: "ffmpeg", name: "tgseek-pkg install ffmpeg", command: "tgseek-pkg install ffmpeg", timeoutSec: 600 },
    { tool: "ffmpeg", name: "which ffmpeg / ffprobe", command: "command -v ffmpeg ffprobe", diag: true },
  ],
  python: [
    { tool: "python", name: "uv python install 3.12", command: "uv python install 3.12", timeoutSec: 600 },
    { tool: "python", name: "uv venv in the toolbox", command: `uv venv --python 3.12 ${PYTHON_VENV}` },
    { tool: "python", name: "uv pip install numpy pillow (wheels with native code)",
      command: `uv pip install --python ${PYTHON_VENV}/bin/python numpy pillow`, timeoutSec: 600 },
  ],
  chromium: [
    { tool: "chromium", name: "npm install -g playwright", command: "npm install -g playwright", timeoutSec: 600 },
    { tool: "chromium", name: "playwright install chromium (headless shell and browser)",
      command: "playwright install chromium", timeoutSec: 600 },
    { tool: "chromium", name: "tgseek-pkg install the libraries Chromium links against",
      command: `tgseek-pkg install ${CHROMIUM_LIBS.join(" ")}`, timeoutSec: 600 },
    { tool: "chromium", name: "ldd of the Chromium binaries: anything not found",
      command: "for f in $(find \"$PLAYWRIGHT_BROWSERS_PATH\" -type f \\( -name chrome -o -name headless_shell -o -name chrome-headless-shell \\)); do echo \"== $f\"; ldd \"$f\" | grep 'not found' || echo 'all libraries found'; done",
      diag: true },
  ],
};

const USE: Record<string, Step[]> = { ffmpeg: FFMPEG_USE, python: PYTHON_USE, chromium: CHROMIUM_USE };

// ---------------------------------------------------------------------------------------------

function dirBytes(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) { files++; bytes += statSync(p).size; }
    }
  };
  if (existsSync(dir)) walk(dir);
  return { bytes, files };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const phase = arg("phase");
if (phase !== "install" && phase !== "use") {
  console.error("usage: driver.js --phase install|use [--only ffmpeg,python,chromium]");
  process.exit(2);
}
const TOOLS = ["ffmpeg", "python", "chromium"];
const only = (arg("only") ?? TOOLS.join(",")).split(",").map((t) => t.trim()).filter(Boolean);
const unknown = only.filter((t) => !TOOLS.includes(t));
if (only.length === 0 || unknown.length > 0) {
  console.error(`--only needs at least one of ${TOOLS.join(", ")}${unknown.length > 0 ? ` (unknown: ${unknown.join(", ")})` : ""}`);
  process.exit(2);
}

const before = dirBytes(TOOLBOX);
if (phase === "install" && before.files > 0) {
  console.error(`the toolbox is not empty (${before.files} files); TB-5 starts from an empty one`);
  process.exit(2);
}

const results: StepResult[] = [];
for (const tool of only) {
  const steps = [...(phase === "install" ? INSTALL[tool] ?? [] : []), ...(USE[tool] ?? [])];
  for (const step of steps) {
    const r = await runStep(step);
    results.push(r);
    const mark = r.ok ? "ok  " : r.diag ? "info" : "FAIL";
    console.error(`[${mark}] ${r.tool}: ${r.name} (${(r.durationMs / 1000).toFixed(1)} s, exit ${r.exitCode ?? r.refused})`);
    if ((!r.ok && !r.diag) || (r.diag && r.name.startsWith("finding"))) {
      console.error(`       ${clip(`${r.stdout}\n${r.stderr}`, 500).split("\n").join("\n       ")}`);
    }
  }
}

const after = dirBytes(TOOLBOX);
const tools: Record<string, boolean> = {};
for (const tool of only) {
  const own = results.filter((r) => r.tool === tool && !r.diag);
  tools[tool] = own.length > 0 && own.every((r) => r.ok);
}
const report = {
  phase,
  toolbox: { beforeBytes: before.bytes, afterBytes: after.bytes, beforeFiles: before.files, afterFiles: after.files },
  tools,
  results,
};
console.log(JSON.stringify(report, null, 2));
console.error(`\n${phase}: ${Object.entries(tools).map(([t, ok]) => `${t}=${ok ? "OK" : "FAIL"}`).join(" ")}  toolbox ${(after.bytes / 1048576).toFixed(0)} MiB, ${after.files} files`);
process.exit(only.length > 0 && Object.values(tools).every(Boolean) ? 0 : 1);
