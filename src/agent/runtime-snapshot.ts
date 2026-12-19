/**
 * Single source of truth for the agent's live runtime state (v0.5.4).
 *
 * Computed from real code on every turn (foreground DM/group, background
 * sub-agent, and persistent goal wakeup) and injected with explicit precedence
 * above long-term memory and rolling summaries so stale memories or ambiguous
 * tool descriptions never mislead the model about its own capabilities.
 */
import type { MultimodalSlotName } from "../db/repo/providers";

export interface RuntimeSandboxSnapshot {
  available: boolean;
  isOwner: boolean;
  networkAllowed: boolean;
  allowedHosts?: readonly string[];
  timeoutMaxSec: number;
  mountEnabled: boolean;
  tmpRetentionDays?: number;
  /** How network access leaves the host: directly, through the web proxy, or not at all (the proxy route is closed). */
  network?: "direct" | "proxy" | "blocked";
  /** Per-command limits (processes and threads, CPU seconds, private memory in MiB). */
  limits?: { maxProcs: number; maxCpuSec: number; maxMemMiB: number };
  /** What this kernel does not provide (from the launcher's probe); absent when unknown. */
  kernel?: { procVisible: boolean; proxyKernelEnforced: boolean; signalScope: boolean };
  /** The shared toolbox: what is installed in it (recent first, bounded) and how full it is. Names are already redacted. */
  toolbox?: { totalBytes: number; maxBytes: number; count: number; tools: ReadonlyArray<{ name: string; version: string; kind: string }> };
}

const GIB = 1024 ** 3;

function gib(bytes: number): string {
  return (bytes / GIB).toFixed(bytes < 10 * GIB ? 1 : 0);
}

/**
 * The toolbox line: what the shared toolbox already holds, so the model does not install it again, and how an owner
 * adds more. Members only read and run it.
 */
function toolboxLine(s: RuntimeSandboxSnapshot): string | null {
  const t = s.toolbox;
  if (!t) return null;
  const used = `${gib(t.totalBytes)} of ${gib(t.maxBytes)} GiB used`;
  const named = t.tools.map((tool) => `${tool.name}${tool.version ? ` ${tool.version}` : ""} (${tool.kind})`);
  const more = t.count > t.tools.length ? `, and ${t.count - t.tools.length} more (\`tgseek-pkg list\` shows all)` : "";
  const have = named.length ? `installed: ${named.join(", ")}${more}` : "nothing installed yet";
  if (!s.isOwner) return `- Toolbox (shared tools on PATH, read-only for this member; ${used}): ${have}.`;
  const full = t.totalBytes >= t.maxBytes ? " The toolbox is over its size cap: installing is refused until something is removed in the console (nothing is removed automatically)." : "";
  return `- Toolbox (tools that stay installed across restarts and are shared with members; ${used}): ${have}. Check \`tgseek-pkg list\` before installing again. Install Debian packages without root with \`tgseek-pkg install <package>\`; \`uv tool install\`, \`uv python install\` and \`npm install -g\` also persist here.${full}`;
}

/** The sandbox caveats a command should know about, as English sentences. */
function sandboxCaveats(s: RuntimeSandboxSnapshot): string[] {
  const out: string[] = [];
  if (!s.isOwner && s.allowedHosts?.length) {
    const hosts = s.allowedHosts.slice(0, 20);
    const more = s.allowedHosts.length - hosts.length;
    out.push(`configured member destinations: ${hosts.join(", ")}${more ? ` and ${more} more` : ""}`);
    if (s.networkAllowed) out.push("only these hosts via HTTP_PROXY and HTTPS_PROXY (Landlock ABI 4+ pins TCP to the member proxy port)");
    else if (s.network === "blocked") out.push("offline because the required web proxy is unavailable");
    else out.push("offline because Landlock ABI 4+ TCP port pinning is unavailable");
  } else if (s.networkAllowed && s.network === "proxy") {
    out.push("network access goes only through the web proxy (HTTP_PROXY and HTTPS_PROXY are set; UDP and direct connections are refused)");
    if (s.kernel && !s.kernel.proxyKernelEnforced) out.push("this kernel cannot pin connections to the proxy port, so the proxy rule is checked by the launcher only");
  } else if (s.networkAllowed && s.network === "blocked") {
    out.push("network access is closed now: it must use the web proxy, which is not configured or not working");
  }
  if (s.kernel) {
    if (s.isOwner && !s.kernel.procVisible) out.push("/proc of other processes is closed (only the command's own memory map and the CPU, memory and load figures are readable)");
    if (!s.isOwner) out.push("/proc and /dev/shm are closed; the shared toolbox is read-only");
    if (!s.kernel.signalScope) out.push("signals between processes and Unix sockets are unavailable on this kernel");
  }
  if (s.limits) {
    out.push(`one command may run ${s.limits.maxProcs} processes and threads at once, use ${s.limits.maxCpuSec} s of CPU time and hold ${s.limits.maxMemMiB} MiB of private memory; passing a limit stops it`);
  }
  return out;
}

export interface RuntimeSnapshotInput {
  callerIsOwner: boolean;
  sandbox?: RuntimeSandboxSnapshot;
  /** Whether a sandbox command or workspace operation is running right now in this workspace. */
  sandboxBusy?: boolean;
  /** Live web search availability (`!ready` emits a concise unavailability notice). */
  searchStatus?: { ready: boolean; mode?: string; problem?: string | null };
  chatMaxIterations?: number;
  bgMaxIterations?: number;
  canSpawnBackground?: boolean;
  multimodalSlots?: readonly MultimodalSlotName[];
  vaultConfigured?: boolean;
  playbookCount?: number;
  webAdminEnabled?: boolean;
  activePlugins?: number;
  /** Feature plugin ids/names enabled in this conversation (capped cleanly). */
  enabledPlugins?: readonly string[];
  activeGoals?: ReadonlyArray<{ id: string; title: string; byOwner?: boolean }>;
  runningTasks?: ReadonlyArray<{ id: string; title: string }>;
  /** Knowledge-base files in the current conversation (`kb_read` default scope `"current"`). */
  kbPaths?: readonly string[];
  /** Shared/global knowledge-base files readable here (`kb_read` with `scope="global"`). */
  globalKbPaths?: readonly string[];
}

export function buildRuntimeSnapshot(input: RuntimeSnapshotInput): string {
  const lines: string[] = [
    "## Live runtime state (facts with the highest priority)",
    "- System code computed this state just now. It outranks every long-term memory and summary: where an old memory or old conversation conflicts with it, this is right; never treat an outdated limit as the present state.",
  ];

  if (input.sandbox) {
    const s = input.sandbox;
    if (s.available) {
      if (s.isOwner) {
        lines.push(
          `- Sandbox: on for the owner (workspace available; ${s.network === "proxy" ? "the owner sandbox reaches the network through the web proxy" : s.network === "blocked" ? "the owner sandbox has no network access now" : "the owner sandbox has direct network access by default"}; a command may run up to ${s.timeoutMaxSec}s; external /workspace mount: ${s.mountEnabled ? "on" : "off"}).`,
        );
      } else {
        const network = s.allowedHosts?.length ? (s.networkAllowed ? "restricted" : "offline") : (s.networkAllowed ? "allowed" : "off by default");
        lines.push(
          `- Sandbox: an isolated workspace is on for this member (member network: ${network}; a command may run up to ${s.timeoutMaxSec}s).`,
        );
      }
      if (s.isOwner && s.tmpRetentionDays) {
        lines.push(`- Put scratch scripts and intermediate outputs in tmp/ (auto-cleaned after ${s.tmpRetentionDays} days). Save requested deliverables outside tmp/. Never move the user's existing files into tmp/ without permission.`);
      }
      const caveats = sandboxCaveats(s);
      if (caveats.length) lines.push(`- Sandbox limits: ${caveats.join("; ")}.`);
      const toolbox = toolboxLine(s);
      if (toolbox) lines.push(toolbox);
      if (input.sandboxBusy) {
        lines.push("- Sandbox status: a command or workspace operation is currently running in this workspace; new commands or workspace writes may wait or return busy.");
      }
    } else {
      lines.push("- Sandbox: not available to this caller or in this conversation.");
    }
  }

  if (input.searchStatus && !input.searchStatus.ready) {
    lines.push(`- Web search: currently unavailable (${input.searchStatus.problem || "not configured"}).`);
  }

  if (input.chatMaxIterations !== undefined || input.bgMaxIterations !== undefined) {
    const chatPart = input.chatMaxIterations !== undefined ? `up to ${input.chatMaxIterations} rounds in a chat turn` : null;
    const bgPart = input.bgMaxIterations !== undefined ? `up to ${input.bgMaxIterations} rounds in a background task` : null;
    const budget = [chatPart, bgPart].filter(Boolean).join(" / ");
    const bgHint = input.canSpawnBackground
      ? " (move multi-step research, batch testing or coding to the background with spawn_background_task on your own initiative)"
      : "";
    lines.push(`- Tool round budget: ${budget}${bgHint}.`);
  }

  if (input.multimodalSlots !== undefined) {
    lines.push(
      `- Multimodal slots: ${input.multimodalSlots.length ? input.multimodalSlots.join(", ") : "none configured (text and the chat model's own vision only)"}.`,
    );
  }

  if (input.callerIsOwner) {
    const ownerParts: string[] = [];
    if (input.vaultConfigured !== undefined) {
      ownerParts.push(input.vaultConfigured ? "secrets vault ready" : "secrets vault not ready");
    }
    if (input.playbookCount !== undefined) {
      ownerParts.push(`${input.playbookCount} Playbook templates`);
    }
    if (input.activePlugins !== undefined) {
      ownerParts.push(`${input.activePlugins} plugins enabled`);
    }
    if (input.webAdminEnabled !== undefined) {
      ownerParts.push(input.webAdminEnabled ? "Web Admin Console running" : "Web Admin Console not running");
    }
    if (ownerParts.length) {
      lines.push(`- System modules: ${ownerParts.join("; ")}.`);
    }
  }

  if (input.enabledPlugins && input.enabledPlugins.length > 0) {
    const shown = input.enabledPlugins.slice(0, 12).join(", ");
    const more = input.enabledPlugins.length > 12 ? ` and more (${input.enabledPlugins.length} in total)` : "";
    lines.push(`- Plugins enabled in this conversation: ${shown}${more}.`);
  }

  if (input.activeGoals && input.activeGoals.length > 0) {
    const items = input.activeGoals
      .slice(0, 5)
      .map((g) => `"${g.title}" (${g.id}${g.byOwner !== undefined ? `, ${g.byOwner ? "owner" : "member"}` : ""})`)
      .join(", ");
    const more = input.activeGoals.length > 5 ? ` and more (${input.activeGoals.length} in total)` : "";
    lines.push(`- Active goals of this conversation: ${items}${more}.`);
  }

  if (input.runningTasks && input.runningTasks.length > 0) {
    const items = input.runningTasks.slice(0, 4).map((t) => `"${t.title}" (${t.id})`).join(", ");
    lines.push(`- Background tasks running in this conversation: ${items}.`);
  }

  const kbEntries = [
    ...(input.globalKbPaths ?? []).map((path) => `${path} (shared: kb_read scope="global")`),
    ...(input.kbPaths ?? []),
  ];
  if (kbEntries.length > 0) {
    const shown = kbEntries.slice(0, 12).join(", ");
    const more = kbEntries.length > 12 ? ` and more (${kbEntries.length} in total)` : "";
    lines.push(`- Knowledge base files: ${shown}${more} (read them with kb_read / kb_search).`);
  }

  return lines.join("\n");
}
