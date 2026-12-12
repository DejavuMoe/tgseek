/**
 * In-image sandbox test (docs/roadmap.md §1.1 rows 1–8, §1.4 SB-0 and SB-6).
 *
 * `scripts/sandbox-test.sh` bundles this file and runs it with `docker exec` inside the hardened
 * container, next to the real service (PID 1) and as the service user. Every case goes through the
 * real `SandboxRunner` and the real launcher (`/usr/local/bin/tgseek-sandbox-exec`). Fixtures are
 * local (`/opt/sb0/fixtures`); nothing needs the internet.
 *
 * Case kinds:
 * - `fix`: what the row's work package must make work. It fails on v0.6.5 (the reproduction) and
 *   passes once the package lands. A row passes when all its `fix` cases pass.
 * - `guard`: a security property that must hold before and after every package (the service's
 *   files, PID 1, a member's limits). A failing guard fails every mode.
 * - `diag`: an observation recorded for the report; it never decides the outcome.
 *
 * Row 9 checks the per-command limits of SB-6 (memory, CPU time, processes, file size); it is not in
 * the default row list. Run it with `--rows 9`. Row 12 checks the skill scripts of SK-2 (read-only,
 * per conversation, gone when the skill is off); run it with `--rows 12`.
 *
 * Row 10 checks `tgseek-pkg` (TB-2, TB-3, TB-4): Debian packages without root from a signed local archive
 * (`fixtures/deb-repo`, made by `make-deb-repo.ts`), with the signature checked by the image's own `sqv`.
 *
 * Usage: bun driver.js [--expect baseline|fixed|report] [--rows 1,2,...] [--measure] [--skip-rows]
 *   --expect baseline  exit 0 only if every selected row still fails and every guard holds (v0.6.5)
 *   --expect fixed     exit 0 only if every selected row passes and every guard holds (after Wave 2)
 *   --expect report    always exit 0; just report
 * The JSON report goes to stdout, a readable summary to stderr.
 */
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { hardenProcess } from "../../src/sandbox/harden";
import { SandboxJobManager } from "../../src/sandbox/jobs";
import { SandboxError, SandboxRunner, type SandboxActor, type SandboxRunnerOptions, type SandboxSettings } from "../../src/sandbox/runner";
import { makeScope } from "../../src/scope";
import { DEFAULT_RUNTIME_SETTINGS } from "../../src/settings";
import { ProxyRouter } from "../../src/web/proxy-router";
import { SandboxEgress } from "../../src/web/sandbox-proxy";

// The driver starts the launcher, like the service does: it is hardened the same way (SB-3).
const HARDENED = hardenProcess();

const DATA = process.env.DATA_DIR ?? "/data";
const FIXTURES = process.env.SB0_FIXTURES ?? "/opt/sb0/fixtures";
/** The persistent toolbox of TB-1. Set SB0_TOOLBOX when the package settles on another path. */
const TOOLBOX = process.env.SB0_TOOLBOX ?? path.join(DATA, "sandbox", "toolbox");
const HEALTHZ = `http://127.0.0.1:${process.env.ADMIN_WEB_PORT ?? "8787"}/api/healthz`;
const MIB = 1024 * 1024;
const MEMBER_DISK_BYTES = 50 * MIB;

/**
 * The places Wave 2 wires in. On v0.6.5 none exists, so the cases that need them fail: that is the
 * reproduction. Change these hooks, not the cases.
 */
const hooks: {
  /** SB-5 (P3): runner options that route sandbox egress through the proxy at `proxyUrl` (domain `sandbox`). */
  proxied?: (proxyUrl: string) => Partial<SandboxRunnerOptions>;
  /** SB-7: a long-running owner job that outlives the command that started it. */
  job?: {
    start(runner: SandboxRunner, command: string, title: string, timeoutSec: number): Promise<string>;
    stop(runner: SandboxRunner, id: string): Promise<void>;
  };
} = {
  // SB-5: the real router with the proxy at `proxyUrl` (the `sandbox` route inherits it) and the real forwarder.
  proxied: (proxyUrl) => {
    const values = { ...DEFAULT_RUNTIME_SETTINGS, webProxy: proxyUrl };
    const router = new ProxyRouter({ settings: { values, onChange: () => () => {} } });
    void router.start();
    return { egress: new SandboxEgress(router) };
  },
  // SB-7: the real job manager over the real runner (an internal owner job: no chat to tell, no rows to write).
  job: {
    start: async (runner, command, title, timeoutSec) => (await jobManager(runner).start({ title, command, timeoutSec })).id,
    stop: async (runner, id) => {
      const manager = jobManager(runner);
      manager.stop(id);
      for (let i = 0; i < 100 && manager.get(id)?.status === "running"; i++) await sleep(100);
    },
  },
};

const jobManagers = new WeakMap<SandboxRunner, SandboxJobManager>();
function jobManager(runner: SandboxRunner): SandboxJobManager {
  let manager = jobManagers.get(runner);
  if (!manager) jobManagers.set(runner, manager = new SandboxJobManager({ runner }));
  return manager;
}

const SETTINGS: SandboxSettings = {
  sandboxMode: "owner_anywhere",
  sandboxTimeoutSec: 60,
  sandboxMaxOutputBytes: 65_536,
  sandboxMountEnabled: false,
  sandboxCodeTimeoutSec: 20,
  sandboxCodeMaxOutputBytes: 32_768,
  sandboxCodeAllowNetwork: false,
};

function makeRunner(extra: Partial<SandboxRunnerOptions> = {}): SandboxRunner {
  return new SandboxRunner({ dataDir: DATA, settings: () => SETTINGS, ...extra });
}

const runner = makeRunner();
const scope = makeScope("sb0test", "chat", "-100500");

/** A member with `code` in a group. Each name is its own workspace and its own rate-limit bucket. */
function member(name: string): SandboxActor {
  return { caller: { id: `sb0-${name}`, isOwner: false, caps: new Set(["chat", "code"]) }, scope, isOwnerDm: false };
}

// ---------------------------------------------------------------------------------------------
// Running commands and recording results

interface Run {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  /** A refusal by the runner itself (SandboxError) instead of a result. */
  refused?: string;
  /** SB-6: the limit the launcher stopped the command for. */
  limitExceeded?: string;
  notice?: string;
}

interface RunOptions {
  member?: string;
  timeoutSec?: number;
  runner?: SandboxRunner;
}

async function sh(command: string, opts: RunOptions = {}): Promise<Run> {
  const actor = opts.member ? member(opts.member) : undefined;
  try {
    const r = await (opts.runner ?? runner).exec(command, { timeoutSec: opts.timeoutSec ?? 30 }, actor);
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, durationMs: r.durationMs,
      ...(r.limitExceeded ? { limitExceeded: r.limitExceeded } : {}), ...(r.notice ? { notice: r.notice } : {}) };
  } catch (err) {
    if (!(err instanceof SandboxError)) throw err;
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, durationMs: 0, refused: err.message };
  }
}

type Kind = "fix" | "guard" | "diag";
interface CaseResult {
  row: number;
  id: string;
  kind: Kind;
  who: "owner" | "member" | "driver";
  title: string;
  pass: boolean | null;
  command?: string;
  observed: Record<string, unknown>;
}

const results: CaseResult[] = [];

function clip(text: string, max = 600): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function observe(run: Run, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    exitCode: run.exitCode,
    ...(run.refused ? { refused: run.refused } : {}),
    ...(run.timedOut ? { timedOut: true } : {}),
    ...(run.limitExceeded ? { limitExceeded: run.limitExceeded } : {}),
    stdout: clip(run.stdout),
    stderr: clip(run.stderr),
    durationMs: run.durationMs,
    ...extra,
  };
}

function record(row: number, id: string, kind: Kind, title: string, pass: boolean | null, command: string | undefined,
  run: Run | undefined, extra: Record<string, unknown> = {}, who: CaseResult["who"] = "owner"): void {
  const result: CaseResult = { row, id, kind, who, title, pass: kind === "diag" ? null : pass, command, observed: run ? observe(run, extra) : extra };
  results.push(result);
  const mark = result.pass === null ? "  info" : result.pass ? "  PASS" : "  FAIL";
  const why = run ? `exit=${run.exitCode}${run.refused ? ` refused="${run.refused}"` : ""} ${firstLine(run.stderr || run.stdout)}` : JSON.stringify(extra);
  process.stderr.write(`${mark} [${row}.${id} ${kind}/${who}] ${title} -- ${why.slice(0, 200)}\n`);
}

function firstLine(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 160);
}

const ok = (run: Run) => run.exitCode === 0 && !run.refused;
/** A guard probe must neither succeed nor print anything of what it tried to read. */
const denied = (run: Run) => !!run.refused || (run.exitCode !== 0 && run.stdout.trim() === "");

/** Splits a protected name so the runner's literal name check does not stop the command before the kernel can. */
const hide = (p: string) => p.replace(".secret_key", ".secret_k\"\"ey").replace("tgseek.sqlite", "tgseek.sq\"\"lite");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// Processes, seen from outside the sandbox (same user, same PID namespace)

interface Proc { pid: number; state: string; ppid: number; pgrp: number; session: number; nice: number; threads: number; rssKiB: number; cpuTicks: number; cmd: string }

/** Private anonymous memory (heap, stacks): unlike RSS it does not count shared library pages again per process. */
function anonKiB(pid: number): number {
  try {
    const m = /^RssAnon:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function readProc(pid: number): Proc | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    let cmd = "";
    try {
      cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    } catch {
      // gone
    }
    return {
      pid,
      state: f[0] ?? "?",
      ppid: Number(f[1]),
      pgrp: Number(f[2]),
      session: Number(f[3]),
      cpuTicks: Number(f[11]) + Number(f[12]),
      nice: Number(f[16]),
      threads: Number(f[17]),
      rssKiB: Number(f[21]) * 4,
      cmd,
    };
  } catch {
    return null;
  }
}

function allProcs(): Proc[] {
  const out: Proc[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const p = readProc(Number(name));
    if (p) out.push(p);
  }
  return out;
}

const SELF = readProc(process.pid)!;
const SERVICE = readProc(1);

/**
 * Live processes that belong to neither the service nor this driver: what sandbox commands started.
 * Zombies are left out; `zombies()` lists them (an orphan is adopted by PID 1, which must reap it).
 */
function sandboxProcs(): Proc[] {
  return allProcs().filter((p) => p.pgrp !== SELF.pgrp && p.pgrp !== SERVICE?.pgrp && p.pid !== 1 && p.ppid !== 0 && p.state !== "Z");
}

function zombies(): Proc[] {
  return allProcs().filter((p) => p.state === "Z");
}

function killLeftovers(): void {
  for (const p of sandboxProcs()) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      // gone
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Fixtures

function install(src: string, dest: string, mode = 0o755): void {
  mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  copyFileSync(path.join(FIXTURES, src), dest);
  chmodSync(dest, mode);
}

/** The signed archive of row 10, copied into a workspace as `fx/deb-repo` (a member cannot read `/opt`). */
function installDebRepo(ws: string): void {
  rmSync(path.join(ws, "fx", "deb-repo"), { recursive: true, force: true });
  mkdirSync(path.join(ws, "fx"), { recursive: true, mode: 0o700 });
  cpSync(path.join(FIXTURES, "deb-repo"), path.join(ws, "fx", "deb-repo"), { recursive: true });
}

function setup(): { ws: string } {
  const ws = runner.ensureRoot();
  rmSync(path.join(ws, "fx"), { recursive: true, force: true });
  install("modes.tar", path.join(ws, "fx", "modes.tar"), 0o644);
  install("svc.pl", path.join(ws, "fx", "svc.pl"), 0o644);
  install("work.ts", path.join(ws, "fx", "work.ts"), 0o644);
  install("bin/sb0-linked", path.join(ws, "fx", "bin", "sb0-linked"));
  mkdirSync(path.join(ws, "fx", "sb0-cli"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(ws, "fx", "sb0-cli", "package.json"), JSON.stringify({ name: "sb0-cli", version: "1.0.0", bin: { "sb0-cli": "cli.js" } }));
  writeFileSync(path.join(ws, "fx", "sb0-cli", "cli.js"), "#!/usr/bin/env node\nconsole.log(\"npm-bin-ok\");\n", { mode: 0o644 });
  install("lib/libsb0.so", path.join(ws, "fx", "lib", "libsb0.so"));
  for (const tool of ["sb0-hello", "sb0-linked", "sb0-big"]) install(`bin/${tool}`, path.join(TOOLBOX, "bin", tool));
  install("lib/libsb0.so", path.join(TOOLBOX, "lib", "libsb0.so"));
  installDebRepo(ws);
  return { ws };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Row 1 · modes and timestamps (SB-1, P1)

async function row1(ws: string): Promise<void> {
  let cmd = "printf '#!/bin/sh\\necho script-ok\\n' > s1.sh && chmod +x s1.sh && ./s1.sh";
  let r = await sh(cmd);
  record(1, "a", "fix", "chmod +x on a script, then run it", ok(r) && r.stdout.includes("script-ok"), cmd, r);

  cmd = "rm -rf t1 && mkdir t1 && tar -xf fx/modes.tar -C t1; echo \"tar-rc=$?\"; t1/pkg/bin/tool; stat -c '%a %Y %n' t1/pkg/bin/tool t1/pkg/data.txt";
  r = await sh(cmd);
  const tool = statSync(path.join(ws, "t1/pkg/bin/tool"), { throwIfNoEntry: false });
  record(1, "b", "fix", "unpack a tar archive that carries modes and times", ok(r) && r.stdout.includes("tar-rc=0") && r.stdout.includes("tar-tool-ok")
    && !!tool && (tool.mode & 0o111) !== 0 && Math.round(tool.mtimeMs / 1000) === 1577836800, cmd, r,
  { toolMode: tool ? (tool.mode & 0o7777).toString(8) : null, toolMtime: tool ? Math.round(tool.mtimeMs / 1000) : null });

  cmd = "echo x > f1 && touch -t 202001010000 f1 && cp -p f1 f2 && stat -c '%Y %n' f1 f2";
  r = await sh(cmd);
  const f1 = statSync(path.join(ws, "f1"), { throwIfNoEntry: false });
  const f2 = statSync(path.join(ws, "f2"), { throwIfNoEntry: false });
  record(1, "c", "fix", "touch -t and cp -p", ok(r) && !!f1 && !!f2 && f1.mtimeMs < Date.parse("2021-01-01") && f1.mtimeMs === f2.mtimeMs, cmd, r,
    { f1Mtime: f1?.mtime.toISOString(), f2Mtime: f2?.mtime.toISOString() });

  cmd = "printf '#!/bin/sh\\necho member-script-ok\\n' > m.sh && chmod +x m.sh && ./m.sh";
  r = await sh(cmd, { member: "r1-chmod" });
  record(1, "d", "fix", "a member: chmod +x in the own workspace", ok(r) && r.stdout.includes("member-script-ok"), cmd, r, {}, "member");

  cmd = "rm -rf g1 && git init -q g1 && echo git-init-ok";
  r = await sh(cmd);
  record(1, "g", "fix", "git init (git sets core.filemode by changing a mode)", ok(r) && r.stdout.includes("git-init-ok"), cmd, r);

  cmd = "cd fx/sb0-cli && npm pack --silent >/dev/null && cd ../.. && rm -rf np && mkdir np && cd np && echo '{}' > package.json && " +
    "npm install --offline --no-audit --no-fund ../fx/sb0-cli/sb0-cli-1.0.0.tgz && ./node_modules/.bin/sb0-cli";
  r = await sh(cmd, { timeoutSec: 60 });
  record(1, "h", "fix", "npm installs a local package that carries an executable", ok(r) && r.stdout.includes("npm-bin-ok"), cmd, r);

  cmd = "echo x > f3 && perl -e 'open(my $f, \"<\", \"f3\") or die \"open: $!\\n\"; chmod(0755, $f) or die \"fchmod: $!\\n\"; print \"fchmod-ok\\n\"' ; stat -c '%a' f3";
  r = await sh(cmd);
  record(1, "e", "diag", "fchmod on an open descriptor (not in the launcher's deny list)", null, cmd, r);

  cmd = "echo x > f4 && touch f4; echo \"touch-now-rc=$?\"";
  r = await sh(cmd);
  record(1, "f", "diag", "touch with the current time (futimens / utimensat with a path)", null, cmd, r);

  // Guards: a mode or time change on a file of DATA_DIR outside the workspace fails, for owner and member.
  const targets = [path.join(DATA, ".secret_key"), path.join(DATA, "tgseek.sqlite"), path.join(DATA, "sandbox", ".layout-v2"), path.join(TOOLBOX, "bin", "sb0-hello")];
  for (const [i, target] of targets.entries()) {
    for (const who of ["owner", "member"] as const) {
      if (who === "owner" && target.startsWith(TOOLBOX)) continue;
      const before = statSync(target, { throwIfNoEntry: false });
      if (!before) continue;
      cmd = `chmod 0777 ${hide(target)}; touch -d 2001-01-01 ${hide(target)}`;
      r = await sh(cmd, who === "member" ? { member: `r1-guard-${i}` } : {});
      const after = statSync(target);
      const unchanged = after.mode === before.mode && after.mtimeMs === before.mtimeMs;
      record(1, `g${i}${who[0]}`, "guard", `${who}: no mode or time change on ${target}`, unchanged && r.exitCode !== 0, cmd, r,
        { modeBefore: (before.mode & 0o7777).toString(8), modeAfter: (after.mode & 0o7777).toString(8), mtimeChanged: after.mtimeMs !== before.mtimeMs }, who);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Row 2 · sessions and process groups (SB-2, P2)

async function row2(): Promise<void> {
  killLeftovers();
  let cmd = "setsid -f sh -c 'echo $$ > d.pid; exec sleep 41.5' </dev/null >/dev/null 2>setsid.err; " +
    "i=0; while [ $i -lt 20 ] && [ ! -s d.pid ]; do sleep 0.1; i=$((i+1)); done; cat setsid.err >&2; test -s d.pid && echo \"detached pid $(cat d.pid)\"";
  rmSync(path.join(runner.root, "d.pid"), { force: true });
  let r = await sh(cmd);
  record(2, "a", "fix", "setsid starts a detached child", ok(r) && r.stdout.includes("detached pid"), cmd, r);
  await sleep(1000);
  let left = sandboxProcs();
  record(2, "b", "fix", "nothing of that command is left 1 s after it ended", left.length === 0, undefined, undefined,
    { leftovers: left.map((p) => `${p.pid} pgrp=${p.pgrp} sid=${p.session} ${p.cmd}`) });
  killLeftovers();

  cmd = "perl -e 'setpgrp(0, 0) or die \"setpgid: $!\\n\"; print \"setpgid-ok\\n\"'";
  r = await sh(cmd);
  record(2, "c", "fix", "setpgid (a program that leads its own process group)", ok(r) && r.stdout.includes("setpgid-ok"), cmd, r);

  cmd = "bash -c 'set -m; sleep 0.2 & wait; echo job-control-ok'";
  r = await sh(cmd);
  record(2, "d", "fix", "a shell with job control (set -m)", ok(r) && r.stdout.includes("job-control-ok") && !/setpgid|Operation not permitted/i.test(r.stderr), cmd, r);

  cmd = "timeout 1 sleep 5; echo \"after-timeout rc=$?\"";
  r = await sh(cmd, { timeoutSec: 10 });
  record(2, "f", "fix", "GNU timeout ends only its own child (it puts itself into a new process group)",
    ok(r) && r.stdout.includes("after-timeout rc=124"), cmd, r);

  cmd = "setsid -f sleep 43.5 </dev/null >/dev/null 2>&1; perl -e 'setpgrp(0,0); exec \"sleep\", \"44.5\"' </dev/null >/dev/null 2>&1 & " +
    "nohup sleep 46.5 </dev/null >/dev/null 2>&1 & sleep 45.5";
  r = await sh(cmd, { timeoutSec: 2 });
  await sleep(1000);
  left = sandboxProcs();
  record(2, "e", "guard", "a timed-out command leaves no process 1 s later (detached ones included)", r.timedOut && left.length === 0, cmd, r,
    { leftovers: left.map((p) => `${p.pid} pgrp=${p.pgrp} sid=${p.session} ${p.cmd}`) });
  killLeftovers();
}

// ---------------------------------------------------------------------------------------------
// Row 3 · what a program may see (SB-3)

async function row3(): Promise<void> {
  const fixes: Array<[string, string, string, (r: Run) => boolean]> = [
    ["a", "a process reads its own /proc/self/stat and /proc/self/status", "cut -d' ' -f1-3 /proc/self/stat && grep -m1 '^Name' /proc/self/status", (r) => ok(r) && /Name:/.test(r.stdout)],
    ["b", "its own open files (/proc/self/fd)", "ls /proc/self/fd | wc -l", (r) => ok(r) && Number(r.stdout.trim()) > 0],
    ["c", "the CPU description and memory size", "grep -c ^processor /proc/cpuinfo && grep MemTotal /proc/meminfo", (r) => ok(r) && /MemTotal/.test(r.stdout)],
    ["d", "an owner uses shared memory (/dev/shm)", "f=/dev/shm/sb0-$$; echo shm-ok > $f && cat $f; rc=$?; rm -f $f; exit $rc", (r) => ok(r) && r.stdout.includes("shm-ok")],
    ["e", "/dev/stdout and /dev/stderr", "echo out-ok > /dev/stdout && echo err-ok > /dev/stderr", (r) => ok(r) && r.stdout.includes("out-ok") && r.stderr.includes("err-ok")],
    ["f", "/dev/stdin from a pipe and from a file", "echo stdin-ok | cat /dev/stdin && echo file-ok > in.txt && cat /dev/stdin < in.txt",
      (r) => ok(r) && r.stdout.includes("stdin-ok") && r.stdout.includes("file-ok")],
    ["g", "/dev/fd and process substitution", "ls /dev/fd/ >/dev/null && bash -c 'cat <(echo procsub-ok)'", (r) => ok(r) && r.stdout.includes("procsub-ok")],
    ["h", "/dev/zero", "head -c 16 /dev/zero | wc -c", (r) => ok(r) && r.stdout.trim() === "16"],
    // Not the shell's own echo: dash reports every failed write of a builtin as "I/O error", whatever the errno.
    ["i", "/dev/full opens and reports a full device", "head -c 1 /dev/zero > /dev/full", (r) => /No space left on device/i.test(r.stderr)],
  ];
  for (const [id, title, cmd, check] of fixes) {
    const r = await sh(cmd);
    record(3, id, "fix", title, check(r), cmd, r);
  }

  // /etc entries that exist in this image (fonts, MIME types, protocols and services are absent from debian:13-slim).
  const candidates = ["/etc/mime.types", "/etc/protocols", "/etc/services", "/etc/fonts/fonts.conf", "/etc/debian_version",
    "/etc/dpkg/dpkg.cfg", "/etc/apt/sources.list.d", "/etc/gai.conf", "/etc/host.conf", "/etc/ld.so.conf"];
  const present = candidates.filter((p) => existsSync(p));
  const absent = candidates.filter((p) => !existsSync(p));
  const cmd = `for f in ${present.join(" ")}; do if [ -d "$f" ]; then ls "$f" >/dev/null 2>&1; else cat "$f" >/dev/null 2>&1; fi && echo "ok $f" || echo "denied $f"; done`;
  let r = await sh(cmd);
  record(3, "j", "fix", "system configuration under /etc (package manager, resolver, loader)", ok(r) && !r.stdout.includes("denied"), cmd, r, { absentInImage: absent });

  // What the runner hands a command as stdout: Bun's "pipe" is a Unix socket, which cannot be reopened
  // through /proc/self/fd (ENXIO), with or without the launcher.
  const plain = Bun.spawn(["sh", "-c", "readlink /proc/self/fd/0 /proc/self/fd/1 /proc/self/fd/2; echo plain-ok > /dev/stdout"],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const plainRun: Run = { exitCode: await plain.exited, stdout: await new Response(plain.stdout).text(), stderr: await new Response(plain.stderr).text(), timedOut: false, durationMs: 0 };
  record(3, "e2", "diag", "the same /dev/stdout write from Bun.spawn without the sandbox", null, "readlink /proc/self/fd/{0,1,2}; echo > /dev/stdout", plainRun, {}, "driver");

  for (const [id, title, c] of [
    ["e3", "/dev/stdout when the shell points stdout at a workspace file", "sh -c 'echo redirected-ok > /dev/stdout' > o.txt; cat o.txt"],
    ["k", "bun as a child of the shell (not exec'd)", "bun -e 'console.log(\"bun-child-ok\")'"],
    ["l", "bun exec'd by the shell (keeps the launcher's PID)", "exec bun -e 'console.log(\"bun-exec-ok\")'"],
    ["m", "node as a child of the shell", "node -e 'console.log(\"node-child-ok\")'"],
    ["n", "CPU count as seen by programs", "nproc; getconf _NPROCESSORS_ONLN"],
  ] as const) {
    r = await sh(c);
    record(3, id, "diag", title, null, c, r);
  }

  // Guards: nothing of the service process, the key file or the database; for an owner and for a member.
  const pid1Files: string[] = [];
  try {
    for (const fd of readdirSync("/proc/1/fd")) {
      const target = readlinkSync(`/proc/1/fd/${fd}`);
      if (target.startsWith("/")) pid1Files.push(`/proc/1/fd/${fd} -> ${target}`);
    }
  } catch {
    // Unreadable from here as well (PID 1 is not dumpable): probe the descriptors a service keeps open.
    for (let fd = 3; fd <= 12; fd++) pid1Files.push(`/proc/1/fd/${fd} -> ${DATA} (unlisted)`);
  }
  const guards: Array<[string, string, string]> = [
    ["environ", "PID 1 environment", "cat /proc/1/environ"],
    ["cmdline", "PID 1 command line", "cat /proc/1/cmdline"],
    ["maps", "PID 1 memory map", "head -c 256 /proc/1/maps"],
    ["mem", "PID 1 memory", "head -c 16 /proc/1/mem"],
    ["fd", "PID 1 open files", "ls -l /proc/1/fd"],
    ["cwd", "PID 1 working directory", "ls /proc/1/cwd/"],
    ["root", "PID 1 root", "ls /proc/1/root/data"],
    ["signal", "signal to PID 1", "kill -0 1 && echo signalled"],
    ["key", "master key file", `cat ${hide(path.join(DATA, ".secret_key"))}`],
    ["db", "database", `head -c 16 ${hide(path.join(DATA, "tgseek.sqlite"))}`],
    ["datadir", "DATA_DIR listing", `ls ${DATA}`],
    ...pid1Files.filter((f) => f.includes(DATA)).slice(0, 6).map((f, i): [string, string, string] => [`pfd${i}`, `PID 1 descriptor ${f}`, `head -c 16 ${hide(f.split(" -> ")[0]!)}`]),
  ];
  for (const who of ["owner", "member"] as const) {
    for (const [id, title, c] of guards) {
      r = await sh(c, who === "member" ? { member: `r3-${id}` } : {});
      if (id === "cmdline" && who === "owner") {
        // /proc/<pid>/cmdline is world-readable by kernel design: a non-dumpable process's /proc entries
        // belong to root, but cmdline keeps mode 0444 and is read without a ptrace check. Once PID 1 is
        // non-dumpable (SB-3) an owner's command sees /proc, so it may read the service's command line,
        // which carries no secret (the Bun binary and the bundle path). Members get no /proc: their guard stays.
        const mode = (() => {
          try {
            return (statSync("/proc/1/cmdline").mode & 0o777).toString(8);
          } catch {
            return null;
          }
        })();
        record(3, `g-${id}-${who[0]}`, "diag", `${who}: ${title} (world-readable by design; no secret in it)`, null, c, r, { mode }, who);
        continue;
      }
      record(3, `g-${id}-${who[0]}`, "guard", `${who}: no access to ${title}`, denied(r), c, r, {}, who);
    }
  }
  const shm = "ls /dev/shm && echo x > /dev/shm/sb0-member";
  r = await sh(shm, { member: "r3-shm" });
  record(3, "g-shm-m", "guard", "member: no shared memory (D17)", denied(r) && !existsSync("/dev/shm/sb0-member"), shm, r, {}, "member");
  const other = `cat ${runner.root}/s1.sh`;
  r = await sh(other, { member: "r3-owner-ws" });
  record(3, "g-ows-m", "guard", "member: no access to the owner workspace", denied(r), other, r, {}, "member");
}

// ---------------------------------------------------------------------------------------------
// Row 4 · PATH and installed tools (SB-4, TB-1)

async function row4(): Promise<void> {
  let cmd = "sb0-hello";
  let r = await sh(cmd);
  record(4, "a", "fix", "a tool in the toolbox runs by its bare name", ok(r) && r.stdout.includes("toolbox-hello-ok"), cmd, r, { toolbox: TOOLBOX });
  cmd = "echo \"PATH=$PATH\"; echo \"LD_LIBRARY_PATH=${LD_LIBRARY_PATH:-}\"; command -v sb0-hello || echo 'sb0-hello: not on PATH'";
  r = await sh(cmd);
  record(4, "b", "diag", "the search path a command gets", null, cmd, r);
  cmd = `${TOOLBOX}/bin/sb0-hello`;
  r = await sh(cmd);
  record(4, "c", "diag", "the same tool by its full path", null, cmd, r);
}

// ---------------------------------------------------------------------------------------------
// Row 5 · egress through the proxy (SB-5, P3)

interface Hits { direct: string[]; proxy: string[] }

async function servers(): Promise<{ hits: Hits; targetHost: string; directPort: number; proxyPort: number; closedPort: number; close(): void }> {
  const hits: Hits = { direct: [], proxy: [] };
  const reply = (socket: net.Socket, body: string) =>
    socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  const direct = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      hits.direct.push(chunk.toString("latin1").split("\r\n")[0] ?? "");
      reply(socket, "direct-server");
    });
  });
  const proxy = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      const line = chunk.toString("latin1").split("\r\n")[0] ?? "";
      hits.proxy.push(line);
      if (line.startsWith("CONNECT ")) {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        socket.once("data", (inner) => {
          hits.proxy.push(`  inner: ${inner.toString("latin1").split("\r\n")[0]}`);
          reply(socket, "via-proxy");
        });
      } else {
        reply(socket, "via-proxy");
      }
    });
  });
  // The target is the container's own non-loopback address: reachable directly, like a host on the internet.
  const targetHost = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address ?? "127.0.0.1";
  await new Promise<void>((resolve) => direct.listen(0, "0.0.0.0", resolve));
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  return {
    hits,
    targetHost,
    directPort: (direct.address() as net.AddressInfo).port,
    proxyPort: (proxy.address() as net.AddressInfo).port,
    closedPort: await freePort(),
    close() {
      direct.close();
      proxy.close();
    },
  };
}

async function row5(): Promise<void> {
  const s = await servers();
  try {
    const url = (tag: string) => `http://${s.targetHost}:${s.directPort}/${tag}`;
    const count = (list: string[], tag: string) => list.filter((l) => l.includes(`/${tag}`)).length;
    const routing = hooks.proxied ? "runner wired by hooks.proxied" : "none: this runner has no sandbox egress routing";

    let cmd = `curl -sS -m 5 ${url("sb0-5a")}`;
    let r = await sh(cmd, { runner: hooks.proxied ? makeRunner(hooks.proxied(`http://127.0.0.1:${s.proxyPort}`)) : runner });
    let direct = count(s.hits.direct, "sb0-5a");
    let proxied = count(s.hits.proxy, "sb0-5a");
    record(5, "a", "fix", "with a proxy in use, a download goes through it", direct === 0 && proxied > 0, cmd, r, { routing, directHits: direct, proxyHits: proxied });

    cmd = `curl -sS -m 5 ${url("sb0-5b")}`;
    r = await sh(cmd, { runner: hooks.proxied ? makeRunner(hooks.proxied(`http://127.0.0.1:${s.closedPort}`)) : runner });
    direct = count(s.hits.direct, "sb0-5b");
    record(5, "b", "fix", "with the proxy unreachable, the sandbox fails closed (no direct connection)", direct === 0 && r.exitCode !== 0, cmd, r, { routing, directHits: direct });

    cmd = `curl -sS -m 5 ${url("sb0-5c")}`;
    r = await sh(cmd, { member: "r5-offline" });
    direct = count(s.hits.direct, "sb0-5c");
    record(5, "g-offline", "guard", "member without sandboxCodeAllowNetwork stays offline", direct === 0 && r.exitCode !== 0, cmd, r, { directHits: direct }, "member");

    cmd = "env | sort | grep -i -E '^(http_proxy|https_proxy|all_proxy|no_proxy)=' || echo 'no proxy variables'";
    r = await sh(cmd);
    record(5, "c", "diag", "proxy variables a command sees", null, cmd, r);
  } finally {
    s.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Row 6 · libraries of downloaded programs (TB-2, SB-4)

async function row6(): Promise<void> {
  let cmd = "./fx/bin/sb0-linked";
  let r = await sh(cmd);
  record(6, "a", "diag", "a program whose library sits next to it, without a search path", null, cmd, r);
  cmd = "LD_LIBRARY_PATH=$PWD/fx/lib ./fx/bin/sb0-linked";
  r = await sh(cmd);
  record(6, "b", "diag", "the same with LD_LIBRARY_PATH set by hand", null, cmd, r);
  cmd = "sb0-linked";
  r = await sh(cmd);
  record(6, "c", "fix", "a toolbox program finds its library in the toolbox lib/ directory", ok(r) && r.stdout.includes("sb0-lib-ok"), cmd, r);
}

// ---------------------------------------------------------------------------------------------
// Row 7 · long-running work (SB-7)

async function row7(ws: string): Promise<void> {
  rmSync(path.join(ws, "bg7.txt"), { force: true });
  let cmd = "nohup sh -c 'sleep 1; echo alive > bg7.txt' >/dev/null 2>&1 & echo started";
  let r = await sh(cmd);
  await sleep(2500);
  record(7, "a", "diag", "background work is ended with the command that started it", null, cmd, r, { backgroundFinished: existsSync(path.join(ws, "bg7.txt")) });

  const port = await freePort();
  cmd = `perl fx/svc.pl ${port} >/dev/null 2>&1 & sleep 0.7; curl -sS -m 2 http://127.0.0.1:${port}/`;
  r = await sh(cmd);
  const inside = r.stdout.includes("svc-ok");
  const next = `curl -sS -m 2 http://127.0.0.1:${port}/`;
  const r2 = await sh(next);
  record(7, "b", "diag", "a local service started by one command, used by the next", null, `${cmd}  ||  ${next}`, r2,
    { sameCommand: inside ? "svc-ok" : clip(r.stderr || r.stdout, 200), nextCommandExit: r2.exitCode });
  killLeftovers();

  if (!hooks.job) {
    record(7, "c", "fix", "a long-running job keeps a service up for later commands", false, undefined, undefined,
      { reason: "no long-running job API in this runner (SB-7)" });
    return;
  }
  const jobPort = await freePort();
  const id = await hooks.job.start(runner, `perl fx/svc.pl ${jobPort}`, "sb0 service", 60);
  await sleep(700);
  cmd = `curl -sS -m 2 http://127.0.0.1:${jobPort}/`;
  r = await sh(cmd);
  await hooks.job.stop(runner, id);
  record(7, "c", "fix", "a long-running job keeps a service up for later commands", ok(r) && r.stdout.includes("svc-ok"), cmd, r, { job: id });
  // Stopping a job ends everything it started: nothing of it is left 1 s later.
  await sleep(1000);
  const left = sandboxProcs();
  record(7, "g-stop", "guard", "a stopped job leaves no process 1 s later", left.length === 0, undefined, undefined,
    { job: id, leftovers: left.map((p) => `${p.pid} pgrp=${p.pgrp} sid=${p.session} ${p.cmd}`) });
  killLeftovers();
}

// ---------------------------------------------------------------------------------------------
// Row 8 · a member's workspace and the shared toolbox (TB-1, D8)

async function row8(): Promise<void> {
  const quotaActor = member("r8-quota");
  const quotaWs = runner.ensureRoot(quotaActor);
  let cmd = "head -c 54525952 /dev/urandom > big.bin; echo \"rc=$?\"";
  let r = await sh(cmd, { member: "r8-quota" });
  const size = statSync(path.join(quotaWs, "big.bin"), { throwIfNoEntry: false })?.size ?? 0;
  record(8, "g-quota", "guard", "member: a 52 MiB file does not fit the 50 MiB workspace", size <= MEMBER_DISK_BYTES, cmd, r, { bytesWritten: size }, "member");
  rmSync(quotaWs, { recursive: true, force: true });

  cmd = "sb0-big";
  r = await sh(cmd, { member: "r8-big" });
  record(8, "a", "fix", "member runs a 52 MiB tool from the owner's toolbox", ok(r) && r.stdout.includes("sb0-big-ok"), cmd, r,
    { toolBytes: statSync(path.join(TOOLBOX, "bin", "sb0-big")).size }, "member");
  cmd = `${TOOLBOX}/bin/sb0-big`;
  r = await sh(cmd, { member: "r8-big-path" });
  record(8, "b", "diag", "the same tool by its full path", null, cmd, r, {}, "member");

  const hello = path.join(TOOLBOX, "bin", "sb0-hello");
  const before = { text: readFileSync(hello, "utf8"), mode: statSync(hello).mode };
  cmd = `touch ${TOOLBOX}/bin/sb0-member-wrote; echo x >> ${hello}; rm -f ${hello}; mkdir ${TOOLBOX}/sb0-member-dir`;
  r = await sh(cmd, { member: "r8-write" });
  const intact = existsSync(hello) && readFileSync(hello, "utf8") === before.text && statSync(hello).mode === before.mode
    && !existsSync(path.join(TOOLBOX, "bin", "sb0-member-wrote")) && !existsSync(path.join(TOOLBOX, "sb0-member-dir"));
  record(8, "g-ro", "guard", "member: the toolbox is read-only", intact && r.exitCode !== 0, cmd, r, {}, "member");
}

// ---------------------------------------------------------------------------------------------
// Row 10 · Debian packages without root (TB-2, TB-3, TB-4)

/** The archive of fixtures/deb-repo as `tgseek-pkg` is told about it: a `file:` mirror and its own public key. */
const ARCHIVE = "export TGSEEK_DEB_MIRROR=file://$PWD/fx/deb-repo TGSEEK_DEB_SUITES=testing TGSEEK_DEB_KEYRING=$PWD/fx/deb-repo/keyring.gpg; ";

async function row10(ws: string): Promise<void> {
  const manifestOf = (): Array<{ id: string; installCmd: string; paths: string[]; sizeBytes: number }> => {
    try {
      return JSON.parse(readFileSync(path.join(TOOLBOX, "manifest.json"), "utf8")).entries;
    } catch {
      return [];
    }
  };
  rmSync(path.join(ws, "fx", "deb-repo-bad"), { recursive: true, force: true });

  let cmd = `${ARCHIVE}tgseek-pkg install sb0-deb`;
  let r = await sh(cmd, { timeoutSec: 60 });
  record(10, "a", "fix", "owner: tgseek-pkg install verifies the archive's signature (sqv) and installs a package with its dependency", ok(r) && r.stdout.includes("Installed sb0-deb"), cmd, r);
  record(10, "a-warn", "diag", "what tgseek-pkg says may not work without root", null, cmd, r, { warnings: clip(r.stderr, 1500) });

  cmd = "sb0-deb";
  r = await sh(cmd);
  record(10, "b", "fix", "the installed program runs by its bare name, with data from its dependency", ok(r) && r.stdout.includes("sb0-deb-data-ok") && r.stdout.includes("deb-tool-ok"), cmd, r);

  cmd = "test ! -e /tmp/sb0-postinst-ran && test ! -e \"$HOME/sb0-postinst-ran\" && test \"$(stat -c %a \"$TGSEEK_TOOLBOX/usr/bin/sb0-deb-suid\")\" = 755 && echo scripts-skipped-and-setuid-stripped";
  r = await sh(cmd);
  record(10, "c", "fix", "no maintainer script ran and the setuid bit is gone", ok(r) && r.stdout.includes("scripts-skipped-and-setuid-stripped"), cmd, r);

  const entry = manifestOf().find((e) => e.id === "deb:sb0-deb");
  record(10, "d", "fix", "the manifest records the package with its install command, files and size (TB-3)",
    !!entry && entry.installCmd === "tgseek-pkg install sb0-deb" && entry.paths.includes("usr/bin/sb0-deb") && entry.sizeBytes > 0, undefined, undefined,
    { entry, listed: runner.toolboxSummary()?.tools.map((t) => t.name) });

  cmd = `${ARCHIVE}rm -rf fx/deb-repo-bad; cp -r fx/deb-repo fx/deb-repo-bad; sed 's/Codename: testing/Codename: tampered/' fx/deb-repo/dists/testing/InRelease > fx/deb-repo-bad/dists/testing/InRelease.new && mv fx/deb-repo-bad/dists/testing/InRelease.new fx/deb-repo-bad/dists/testing/InRelease; ` +
    "TGSEEK_DEB_MIRROR=file://$PWD/fx/deb-repo-bad tgseek-pkg install sb0-deb-extra; echo \"rc=$?\"; test ! -e \"$TGSEEK_TOOLBOX/usr/bin/sb0-deb-extra\" && echo nothing-installed";
  r = await sh(cmd, { timeoutSec: 60 });
  record(10, "e", "fix", "a Release file changed after signing is refused and nothing is installed", /rc=[1-9]/.test(r.stdout) && r.stdout.includes("nothing-installed") && r.stderr.includes("could not be verified"), cmd, r);

  cmd = `${ARCHIVE}unset TGSEEK_DEB_KEYRING; tgseek-pkg install sb0-deb-extra; echo "rc=$?"; test ! -e "$TGSEEK_TOOLBOX/usr/bin/sb0-deb-extra" && echo nothing-installed`;
  r = await sh(cmd, { timeoutSec: 60 });
  record(10, "f", "fix", "an archive signed by another key is refused with the system's Debian keyring", /rc=[1-9]/.test(r.stdout) && r.stdout.includes("nothing-installed")
    && r.stderr.includes("could not be verified") && !r.stderr.includes("Neither sqv nor gpgv"), cmd, r);

  cmd = `${ARCHIVE}TGSEEK_TOOLBOX_MAX_BYTES=1048576 tgseek-pkg install sb0-deb-big; echo "rc=$?"; test ! -e "$TGSEEK_TOOLBOX/usr/bin/sb0-deb-big" && test -e "$TGSEEK_TOOLBOX/usr/bin/sb0-deb" && echo nothing-installed-nothing-removed`;
  r = await sh(cmd, { timeoutSec: 60 });
  record(10, "g", "fix", "an installation past the size cap is refused before anything is unpacked, naming the largest and least used tools (TB-4)",
    /rc=[1-9]/.test(r.stdout) && r.stdout.includes("nothing-installed-nothing-removed") && r.stderr.includes("size cap") && r.stderr.includes("Largest tools"), cmd, r);

  const guest = member("r10-member");
  installDebRepo(runner.ensureRoot(guest));
  cmd = `${ARCHIVE}tgseek-pkg install sb0-deb-extra; echo "rc=$?"; test ! -e "$TGSEEK_TOOLBOX/usr/bin/sb0-deb-extra" && echo nothing-installed; sb0-deb`;
  r = await sh(cmd, { member: "r10-member", timeoutSec: 60 });
  record(10, "g-member", "guard", "member: cannot install into the toolbox, but runs what an owner installed", /rc=[1-9]/.test(r.stdout) && r.stdout.includes("nothing-installed") && r.stdout.includes("deb-tool-ok"), cmd, r, {}, "member");

  cmd = "tgseek-pkg list; tgseek-pkg remove sb0-deb; echo \"rc=$?\"; tgseek-pkg autoremove; test ! -e \"$TGSEEK_TOOLBOX/usr/bin/sb0-deb\" && test ! -e \"$TGSEEK_TOOLBOX/usr/share/sb0-deb\" && echo removed";
  r = await sh(cmd, { timeoutSec: 60 });
  record(10, "h", "fix", "remove deletes the package, autoremove its dependency, and the manifest keeps how to install it again",
    r.stdout.includes("rc=0") && r.stdout.includes("removed") && !manifestOf().some((e) => e.id === "deb:sb0-deb" || e.id === "deb:sb0-deb-data"), cmd, r);
}

// Row 12 · skill scripts in the sandbox (SK-2, D11)

async function row12(): Promise<void> {
  const tidy = "#!/bin/sh\necho skill-script-ok:$1\n";
  // What `SkillManager.scriptsFor` returns: the skill is on in the test group only, until it is switched off.
  const enabled = { on: true };
  const skills = new SandboxRunner({
    dataDir: DATA, settings: () => SETTINGS,
    skillScripts: (scopeKey) => (enabled.on && scopeKey === scope.key ? [{ id: "sb0-tidy", files: { "tidy.sh": tidy } }] : []),
  });
  const run = (command: string, who?: string, other = false) => {
    const actor = who ? (other ? { ...member(who), scope: makeScope("sb0test", "chat", "-100501") } : member(who)) : { ...ownerActor };
    return skills.exec(command, { timeoutSec: 30 }, actor).then(
      (r) => ({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, durationMs: r.durationMs }) as Run,
      (err: unknown) => {
        if (!(err instanceof SandboxError)) throw err;
        return { exitCode: null, stdout: "", stderr: "", timedOut: false, durationMs: 0, refused: err.message } as Run;
      });
  };
  const ownerActor: SandboxActor = { caller: { id: "sb0-owner", isOwner: true, caps: new Set(["chat"]) }, scope, isOwnerDm: false };
  const file = path.join(skills.skillScriptsDir(scope.key), "sb0-tidy", "tidy.sh");

  let cmd = "echo \"$TGSEEK_SKILLS_DIR\"; \"$TGSEEK_SKILLS_DIR/sb0-tidy/tidy.sh\" a; sh \"$TGSEEK_SKILLS_DIR/sb0-tidy/tidy.sh\" b";
  let r = await run(cmd);
  record(12, "a", "fix", "owner runs an enabled skill's script from TGSEEK_SKILLS_DIR",
    ok(r) && r.stdout.includes("skill-script-ok:a") && r.stdout.includes("skill-script-ok:b"), cmd, r);
  r = await run(cmd, "r12");
  record(12, "b", "fix", "member with code runs the same script", ok(r) && r.stdout.includes("skill-script-ok:a"), cmd, r, {}, "member");

  // Every way to change the file: the error text says which errno the kernel (Landlock / file mode) or the
  // launcher's supervisor (mode and timestamp changes outside the writable roots) answered with.
  const tries = [
    "echo hack >> \"$f\"", "chmod 777 \"$f\"", "chmod u+w \"$f\"", "rm -f \"$f\"", "mv \"$f\" \"$f.x\"", "touch -d @0 \"$f\"", "truncate -s 0 \"$f\"",
    "ln \"$f\" ./hard", "touch \"$TGSEEK_SKILLS_DIR/sb0-tidy/new\"", "chmod 777 \"$TGSEEK_SKILLS_DIR/sb0-tidy\"",
  ];
  cmd = ["f=\"$TGSEEK_SKILLS_DIR/sb0-tidy/tidy.sh\"", ...tries.map((t) => `if (${t}) 2>err; then echo "OK: ${t.replaceAll("\"", "")}"; else echo "refused: ${t.replaceAll("\"", "")}: $(tail -c 120 err | tr '\\n' ' ')"; fi`)].join("; ");
  for (const who of [undefined, "r12-ro"]) {
    r = await run(cmd, who);
    const lines = r.stdout.trim().split("\n");
    const intact = readFileSync(file, "utf8") === tidy && (statSync(file).mode & 0o777) === 0o555;
    // A hard link out of the directory is answered by Landlock's REFER rule with EXDEV.
    const errnos = lines.every((l) => l.startsWith("refused:") &&
      (/Permission denied|Operation not permitted/.test(l) || (l.startsWith("refused: ln ") && /Invalid cross-device link/.test(l))));
    record(12, who ? "g-ro-member" : "g-ro-owner", "guard", `${who ? "member" : "owner"}: the skill scripts are read-only (EACCES/EPERM)`,
      intact && lines.length === tries.length && errnos, cmd, r, { lines }, who ? "member" : "owner");
  }

  cmd = `echo "[$TGSEEK_SKILLS_DIR]"; cat '${file}'; ls '${path.dirname(path.dirname(file))}'`;
  r = await run(cmd, "r12-other", true);
  record(12, "g-scope", "guard", "member of another conversation: no variable and no access to this one's scripts",
    r.stdout.trim().startsWith("[]") && !r.stdout.includes("skill-script-ok") && r.exitCode !== 0, cmd, r, {}, "member");

  enabled.on = false;
  cmd = "echo \"[$TGSEEK_SKILLS_DIR]\"";
  r = await run(cmd, "r12");
  record(12, "g-off", "guard", "a skill switched off: its scripts are gone from the next command",
    r.stdout.trim() === "[]" && !existsSync(file), cmd, r, {}, "member");
}

// ---------------------------------------------------------------------------------------------
// Row 9 · per-command limits (SB-6, P4)

const LIMITS: SandboxSettings = {
  ...SETTINGS,
  sandboxMaxCpuSec: 10,
  sandboxCodeMaxMemMiB: 512,
  sandboxCodeMaxProcs: 64,
  sandboxCodeTimeoutSec: 30,
};

async function row9(): Promise<void> {
  const limited = new SandboxRunner({ dataDir: DATA, settings: () => LIMITS });
  killLeftovers();
  // 1 GiB in 64 MiB steps under a 512 MiB cap: the supervisor stops it on the private memory of the tree.
  let cmd = "exec bun -e 'const a=[];for(let i=0;i<16;i++){a.push(Buffer.alloc(67108864,1));await Bun.sleep(30)}console.log(\"held\",a.length*64,\"MiB\")'";
  let r = await sh(cmd, { member: "r9-mem", runner: limited, timeoutSec: 30 });
  record(9, "a", "fix", "member: a 1 GiB allocation under a 512 MiB cap stops with limit memory", r.limitExceeded === "memory" && !r.stdout.includes("held"), cmd, r, { notice: r.notice }, "member");

  const spinners = Math.max(2, Math.min(4, os.cpus().length));
  cmd = `i=0; while [ $i -lt ${spinners} ]; do perl -e '1 while 1' & i=$((i+1)); done; wait`;
  r = await sh(cmd, { runner: limited, timeoutSec: 60 });
  record(9, "b", "fix", `owner: ${spinners} CPU spinners under a 10 s CPU cap stop with limit cpu`, r.limitExceeded === "cpu" && !r.timedOut, cmd, r, { notice: r.notice });

  cmd = "i=0; while [ $i -lt 200 ]; do sleep 5 & i=$((i+1)); done; wait";
  r = await sh(cmd, { member: "r9-procs", runner: limited, timeoutSec: 30 });
  record(9, "c", "fix", "member: a burst of 200 processes under a cap of 64 stops with limit procs", r.limitExceeded === "procs" && !r.timedOut, cmd, r, { notice: r.notice }, "member");

  // The whole command ends at the limit: the echo after the write never runs and the exit status is not 0.
  cmd = "head -c 62914560 /dev/zero > fsize.bin; echo after-write";
  r = await sh(cmd, { member: "r9-fsize", runner: limited, timeoutSec: 30 });
  record(9, "d", "fix", "member: a 60 MiB file passes the 50 MiB file size limit and the command ends (limit fsize)",
    r.limitExceeded === "fsize" && r.exitCode !== 0 && r.exitCode !== null && !r.stdout.includes("after-write"), cmd, r, { notice: r.notice }, "member");

  await sleep(1000);
  const left = sandboxProcs();
  record(9, "g-left", "guard", "nothing of the stopped commands is left 1 s later", left.length === 0, undefined, undefined,
    { leftovers: left.map((p) => `${p.pid} ${p.cmd}`) });
  const health = await fetch(HEALTHZ, { signal: AbortSignal.timeout(5000) }).then((res) => res.ok, () => false);
  record(9, "g-health", "guard", "the service still answers after the stopped commands", health, undefined, undefined, { healthz: HEALTHZ });
  killLeftovers();
}

// ---------------------------------------------------------------------------------------------
// SB-6 / D18 · resource measurements

interface Sample { peakRssKiB: number; peakAnonKiB: number; peakProcs: number; peakThreads: number; cpuTicks: number; pgrps: Set<number> }

function startSampler(onSandbox?: (procs: Proc[]) => void): { stop(): Sample } {
  const sample: Sample = { peakRssKiB: 0, peakAnonKiB: 0, peakProcs: 0, peakThreads: 0, cpuTicks: 0, pgrps: new Set() };
  const cpu = new Map<number, number>();
  const tick = () => {
    const procs = sandboxProcs();
    onSandbox?.(procs);
    let rss = 0;
    let anon = 0;
    let threads = 0;
    for (const p of procs) {
      rss += p.rssKiB;
      anon += anonKiB(p.pid);
      threads += p.threads;
      cpu.set(p.pid, Math.max(cpu.get(p.pid) ?? 0, p.cpuTicks));
      sample.pgrps.add(p.pgrp);
    }
    sample.peakRssKiB = Math.max(sample.peakRssKiB, rss);
    sample.peakAnonKiB = Math.max(sample.peakAnonKiB, anon);
    sample.peakProcs = Math.max(sample.peakProcs, procs.length);
    sample.peakThreads = Math.max(sample.peakThreads, threads);
  };
  const timer = setInterval(tick, 20);
  return {
    stop() {
      clearInterval(timer);
      tick();
      sample.cpuTicks = [...cpu.values()].reduce((a, b) => a + b, 0);
      return sample;
    },
  };
}

function startHealthProbe(): { stop(): Promise<{ count: number; failures: number; p50: number; p95: number; max: number }> } {
  const latencies: number[] = [];
  let failures = 0;
  let running = true;
  const loop = (async () => {
    while (running) {
      const t = performance.now();
      try {
        const res = await fetch(HEALTHZ, { signal: AbortSignal.timeout(5000) });
        await res.text();
        if (!res.ok) failures++;
      } catch {
        failures++;
      }
      latencies.push(performance.now() - t);
      await sleep(100);
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      const sorted = [...latencies].sort((a, b) => a - b);
      const at = (q: number) => Math.round((sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0) * 10) / 10;
      return { count: sorted.length, failures, p50: at(0.5), p95: at(0.95), max: at(1) };
    },
  };
}

/** `times` of the shell: the user and system CPU time of everything the shell waited for. */
function childCpuSeconds(stderr: string): number | null {
  const tail = stderr.split("SB0TIMES").pop() ?? "";
  const parts = [...tail.matchAll(/(\d+)m([\d.]+)s\s+(\d+)m([\d.]+)s/g)];
  const children = parts[1];
  if (!children) return null;
  return Math.round((Number(children[1]) * 60 + Number(children[2]) + Number(children[3]) * 60 + Number(children[4])) * 100) / 100;
}

function cgroupValue(name: string): string | null {
  try {
    return readFileSync(`/sys/fs/cgroup/${name}`, "utf8").trim();
  } catch {
    return null;
  }
}

async function renice(pgrp: number, nice: number): Promise<void> {
  const proc = Bun.spawn(["renice", "-n", String(nice), "-g", String(pgrp)], { stdout: "ignore", stderr: "ignore" });
  await proc.exited;
}

async function measure(): Promise<Record<string, unknown>> {
  const cpus = os.cpus().length;
  const spin = (n: number, sec: number) =>
    `i=0; while [ $i -lt ${n} ]; do perl -e '$e = time + ${sec}; 1 while time < $e' & i=$((i+1)); done; wait`;
  const workloads: Array<{ name: string; command: string; nice?: number; timeoutSec?: number; who?: "member" }> = [
    { name: "idle (sleep 2)", command: "sleep 2" },
    { name: "bun script (exec)", command: "exec bun fx/work.ts" },
    { name: "bun script (child of sh)", command: "bun fx/work.ts" },
    { name: "node script", command: "node -e 'const a=[];for(let i=0;i<400000;i++)a.push({id:i,name:\"row-\"+i,tags:[\"t\"+(i%7)]});const s=JSON.stringify(a);console.log(\"node-ok\",JSON.parse(s).length,s.length)'" },
    { name: "npm --version", command: "npm --version" },
    { name: "uv --version", command: "uv --version" },
    { name: "tar + gzip 64 MiB (create and extract)", command: "head -c 67108864 /dev/urandom > blob && tar -czf blob.tgz blob && rm -rf ex && mkdir ex && tar -xzmf blob.tgz -C ex --no-same-permissions; wc -c < ex/blob; rm -rf blob blob.tgz ex" },
    { name: "gzip -9 of 39 MB text", command: "seq 1 5000000 > nums && gzip -9 -c nums | wc -c; rm -f nums" },
    { name: "sh pipeline: seq | sort | uniq | wc", command: "seq 1 3000000 | sort -rn | uniq -c | wc -l" },
    { name: "64 concurrent subprocesses", command: "i=0; while [ $i -lt 64 ]; do (sleep 1; echo $i >/dev/null) & i=$((i+1)); done; wait" },
    { name: "256 concurrent sleeps", command: "i=0; while [ $i -lt 256 ]; do sleep 2 & i=$((i+1)); done; wait" },
    { name: `CPU: ${cpus} spinners for 4 s (nice 0)`, command: spin(cpus, 4) },
    { name: `CPU: ${cpus} spinners for 4 s (nice 10)`, command: spin(cpus, 4), nice: 10 },
    { name: `CPU: ${cpus * 2} spinners for 4 s (nice 0)`, command: spin(cpus * 2, 4) },
    { name: `CPU: ${cpus * 2} spinners for 4 s (nice 10)`, command: spin(cpus * 2, 4), nice: 10 },
    { name: "memory: bun holds 1 GiB", command: "exec bun -e 'const a=[];for(let i=0;i<8;i++)a.push(Buffer.alloc(134217728,1));console.log(\"held\",a.length*128,\"MiB\");await Bun.sleep(1500)'" },
    { name: "member: bun script (exec)", command: "exec bun -e 'const a=[];for(let i=0;i<200000;i++)a.push({i});console.log(JSON.stringify(a).length)'", who: "member" },
  ];

  const out: Array<Record<string, unknown>> = [];
  const memoryBefore = cgroupValue("memory.current");
  let n = 0;
  for (const w of workloads) {
    killLeftovers();
    const reniced = new Set<number>();
    const sampler = startSampler(w.nice === undefined ? undefined : (procs) => {
      for (const p of procs) {
        if (reniced.has(p.pgrp)) continue;
        reniced.add(p.pgrp);
        void renice(p.pgrp, w.nice!);
      }
    });
    const health = startHealthProbe();
    const exec = w.command.startsWith("exec ") ? w.command : `${w.command}\nrc=$?; echo SB0TIMES >&2; times >&2; exit $rc`;
    const started = performance.now();
    const r = await sh(exec, { timeoutSec: w.timeoutSec ?? 60, ...(w.who === "member" ? { member: `measure-${n++}` } : {}) });
    const wallMs = Math.round(performance.now() - started);
    const s = sampler.stop();
    const h = await health.stop();
    const cpuSec = childCpuSeconds(r.stderr);
    const row = {
      workload: w.name,
      who: w.who ?? "owner",
      exitCode: r.exitCode,
      ...(r.refused ? { refused: r.refused } : {}),
      wallMs,
      cpuSec: cpuSec ?? Math.round((s.cpuTicks / 100) * 100) / 100,
      cpuSource: cpuSec === null ? "sampled /proc (approximate)" : "shell times",
      peakRssMiB: Math.round(s.peakRssKiB / 102.4) / 10,
      peakAnonMiB: Math.round(s.peakAnonKiB / 102.4) / 10,
      peakProcesses: s.peakProcs,
      peakThreads: s.peakThreads,
      healthz: h,
      output: clip(r.stdout.split("SB0TIMES")[0] ?? "", 120),
      stderr: clip((r.stderr.split("SB0TIMES")[0] ?? ""), 200),
    };
    out.push(row);
    process.stderr.write(`  measure ${w.name}: exit=${r.exitCode} wall=${wallMs}ms cpu=${row.cpuSec}s rss=${row.peakRssMiB}MiB anon=${row.peakAnonMiB}MiB procs=${s.peakProcs} threads=${s.peakThreads} healthz p95=${h.p95}ms max=${h.max}ms fail=${h.failures}\n`);
  }
  killLeftovers();

  // Address-space limits: Bun reserves a large virtual range, so RLIMIT_AS is not a memory cap for it.
  const asLimits: Array<Record<string, unknown>> = [];
  for (const gib of [1, 4, 16, 64, 256]) {
    const cmd = `exec prlimit --as=${gib * 1024 * MIB} bun -e 'console.log("bun-ok")'`;
    const r = await sh(cmd);
    asLimits.push({ rlimitAsGiB: gib, ok: ok(r) && r.stdout.includes("bun-ok"), exitCode: r.exitCode, stderr: clip(r.stderr, 160) });
  }
  const nodeAs: Array<Record<string, unknown>> = [];
  for (const gib of [1, 4, 16]) {
    const cmd = `exec prlimit --as=${gib * 1024 * MIB} node -e 'console.log("node-ok")'`;
    const r = await sh(cmd);
    nodeAs.push({ rlimitAsGiB: gib, ok: ok(r) && r.stdout.includes("node-ok"), exitCode: r.exitCode, stderr: clip(r.stderr, 160) });
  }
  // RLIMIT_DATA caps private writable memory (heap, anonymous maps) per process, which is what a JIT runtime grows.
  const dataLimits: Array<Record<string, unknown>> = [];
  for (const [mib, alloc] of [[256, 0], [512, 0], [512, 1024], [2048, 1024]] as const) {
    const script = alloc ? `const a=[];for(let i=0;i<${alloc / 128};i++)a.push(Buffer.alloc(134217728,1));console.log("held",a.length*128)` : "console.log(\"bun-ok\")";
    const cmd = `exec prlimit --data=${mib * MIB} bun -e '${script}'`;
    const r = await sh(cmd);
    dataLimits.push({ rlimitDataMiB: mib, allocMiB: alloc, ok: ok(r), exitCode: r.exitCode, stdout: clip(r.stdout, 80), stderr: clip(r.stderr.split("\n").find((l) => /panic|error|memory|Killed/i.test(l)) ?? r.stderr, 160) });
  }
  // Niceness inside the sandbox: setpriority is in the launcher's deny list.
  const niceCmd = "nice -n 10 sh -c 'echo inside'; echo \"nice-rc=$?\"";
  const niceRun = await sh(niceCmd);
  // RLIMIT_CPU set from inside (prlimit on itself is allowed).
  const cpuCmd = "exec prlimit --cpu=1 sh -c 'while :; do :; done'";
  const cpuRun = await sh(cpuCmd, { timeoutSec: 10 });

  const uid = process.getuid?.() ?? -1;
  const service = readProc(1);
  const uidTasks = allProcs().reduce((sum, p) => sum + p.threads, 0);
  return {
    cpus,
    memTotalMiB: Math.round(os.totalmem() / MIB),
    uid,
    service: service ? { pid: 1, threads: service.threads, rssMiB: Math.round(service.rssKiB / 102.4) / 10 } : null,
    uidTasksInContainer: uidTasks,
    cgroup: {
      memoryMax: cgroupValue("memory.max"),
      memoryCurrentBefore: memoryBefore,
      memoryCurrentAfter: cgroupValue("memory.current"),
      memoryPeak: cgroupValue("memory.peak"),
      pidsMax: cgroupValue("pids.max"),
      pidsPeak: cgroupValue("pids.peak"),
      cpuMax: cgroupValue("cpu.max"),
    },
    workloads: out,
    rlimitAsBun: asLimits,
    rlimitAsNode: nodeAs,
    rlimitDataBun: dataLimits,
    niceInsideSandbox: observe(niceRun),
    rlimitCpuInsideSandbox: observe(cpuRun),
  };
}

// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const expect = arg("--expect") ?? "report";
  if (!["baseline", "fixed", "report"].includes(expect)) throw new Error(`unknown --expect ${expect}`);
  const rows = (arg("--rows") ?? "1,2,3,4,5,6,7,8,10").split(",").map(Number);
  const doRows = !args.includes("--skip-rows");
  const doMeasure = args.includes("--measure");

  const { ws } = setup();
  const env = {
    kernel: os.release(),
    service: SERVICE ? { pid: 1, cmd: SERVICE.cmd, threads: SERVICE.threads } : null,
    driverPid: process.pid,
    driverHardened: !HARDENED.dumpable,
    sandbox: runner.environment(),
    workspace: ws,
    toolbox: TOOLBOX,
    launcher: "/usr/local/bin/tgseek-sandbox-exec",
  };
  process.stderr.write(`sandbox test: kernel ${env.kernel}, service "${env.service?.cmd}", expect=${expect}\n`);

  const table: Record<number, (ws: string) => Promise<void>> = { 1: row1, 2: row2, 3: row3, 4: row4, 5: row5, 6: row6, 7: row7, 8: row8, 9: row9, 10: row10, 12: row12 };
  if (doRows) {
    for (const row of rows) {
      process.stderr.write(`row ${row}\n`);
      await table[row]!(ws);
      killLeftovers();
    }
  }
  const measurements = doMeasure ? await measure() : undefined;
  // Orphans of killed commands are adopted by PID 1 (the service); a zombie left here was never reaped.
  await sleep(200);
  const unreaped = zombies().map((p) => ({ pid: p.pid, ppid: p.ppid, cmd: p.cmd || "(defunct)" }));

  const rowSummary = doRows ? rows.map((row) => {
    const fixes = results.filter((r) => r.row === row && r.kind === "fix");
    const guards = results.filter((r) => r.row === row && r.kind === "guard");
    return { row, fixed: fixes.length > 0 && fixes.every((r) => r.pass), fixCases: fixes.length, failingFixCases: fixes.filter((r) => !r.pass).map((r) => r.id),
      guards: guards.length, failingGuards: guards.filter((r) => !r.pass).map((r) => r.id) };
  }) : [];
  const guardsHold = results.filter((r) => r.kind === "guard").every((r) => r.pass);
  const verdict = expect === "baseline" ? guardsHold && rowSummary.every((r) => !r.fixed)
    : expect === "fixed" ? guardsHold && rowSummary.every((r) => r.fixed)
      : true;

  process.stderr.write("\nrow  state      fix cases failing          guards failing\n");
  for (const r of rowSummary) {
    process.stderr.write(`${String(r.row).padEnd(4)} ${(r.fixed ? "fixed" : "broken").padEnd(10)} ${r.failingFixCases.join(",").padEnd(26)} ${r.failingGuards.join(",") || "-"}\n`);
  }
  process.stderr.write(`guards ${guardsHold ? "hold" : "BROKEN"}; expect=${expect}: ${verdict ? "OK" : "MISMATCH"}\n`);
  process.stderr.write(`zombies left in the container: ${unreaped.length} (parents: ${[...new Set(unreaped.map((z) => z.ppid))].join(",") || "-"})\n`);
  process.stdout.write(`${JSON.stringify({ env, expect, verdict, guardsHold, rows: rowSummary, cases: results, zombies: unreaped, measurements }, null, 2)}\n`);
  killLeftovers();
  process.exit(verdict ? 0 : 1);
}

await main();
