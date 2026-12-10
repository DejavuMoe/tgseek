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
  timeoutMaxSec: number;
  mountEnabled: boolean;
}

export interface RuntimeSnapshotInput {
  callerIsOwner: boolean;
  sandbox?: RuntimeSandboxSnapshot;
  chatMaxIterations?: number;
  bgMaxIterations?: number;
  canSpawnBackground?: boolean;
  multimodalSlots?: readonly MultimodalSlotName[];
  vaultConfigured?: boolean;
  playbookCount?: number;
  webAdminEnabled?: boolean;
  activePlugins?: number;
  activeGoals?: ReadonlyArray<{ id: string; title: string }>;
  runningTasks?: ReadonlyArray<{ id: string; title: string }>;
  kbPaths?: readonly string[];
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
          `- Sandbox: on for the owner (workspace available; the owner sandbox has direct network access by default; a command may run up to ${s.timeoutMaxSec}s; external /workspace mount: ${s.mountEnabled ? "on" : "off"}).`,
        );
      } else {
        lines.push(
          `- Sandbox: an isolated workspace is on for this member (member network: ${s.networkAllowed ? "allowed" : "off by default"}; a command may run up to ${s.timeoutMaxSec}s).`,
        );
      }
    } else {
      lines.push("- Sandbox: not available to this caller or in this conversation.");
    }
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

  if (input.activeGoals && input.activeGoals.length > 0) {
    const items = input.activeGoals.slice(0, 5).map((g) => `"${g.title}" (${g.id})`).join(", ");
    const more = input.activeGoals.length > 5 ? ` and more (${input.activeGoals.length} in total)` : "";
    lines.push(`- Active goals of this conversation: ${items}${more}.`);
  }

  if (input.runningTasks && input.runningTasks.length > 0) {
    const items = input.runningTasks.slice(0, 4).map((t) => `"${t.title}" (${t.id})`).join(", ");
    lines.push(`- Background tasks running in this conversation: ${items}.`);
  }

  if (input.kbPaths && input.kbPaths.length > 0) {
    const shown = input.kbPaths.slice(0, 12).join(", ");
    const more = input.kbPaths.length > 12 ? ` and more (${input.kbPaths.length} in total)` : "";
    lines.push(`- Knowledge base files: ${shown}${more} (read them with kb_read / kb_search).`);
  }

  return lines.join("\n");
}
