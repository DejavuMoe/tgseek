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
    "【实时运行状态（最高优先级事实）】",
    "- 以下状态由系统代码此刻实时计算，权威性高于一切长期记忆与历史摘要；若旧记忆或旧对话与此处冲突，一律以此处为准，切勿把过时限制当成现状。",
  ];

  if (input.sandbox) {
    const s = input.sandbox;
    if (s.available) {
      if (s.isOwner) {
        lines.push(
          `- 沙盒执行：对当前主人已开启（工作区可用；主人沙盒默认允许直连联网，单次命令超时上限 ${s.timeoutMaxSec}s，外部 /workspace 挂载：${s.mountEnabled ? "已开启" : "未开启"}）。`,
        );
      } else {
        lines.push(
          `- 沙盒执行：对当前成员已开启隔离工作区（成员网络：${s.networkAllowed ? "已放通" : "默认禁用"}，单次命令超时上限 ${s.timeoutMaxSec}s）。`,
        );
      }
    } else {
      lines.push("- 沙盒执行：当前身份或会话未启用。");
    }
  }

  if (input.chatMaxIterations !== undefined || input.bgMaxIterations !== undefined) {
    const chatPart = input.chatMaxIterations !== undefined ? `前台最多 ${input.chatMaxIterations} 轮` : null;
    const bgPart = input.bgMaxIterations !== undefined ? `后台子代理最多 ${input.bgMaxIterations} 轮` : null;
    const budget = [chatPart, bgPart].filter(Boolean).join(" / ");
    const bgHint = input.canSpawnBackground
      ? "（多步调研、批量测试或编码请主动用 spawn_background_task 转后台异步执行）"
      : "";
    lines.push(`- 工具调用预算：${budget}${bgHint}。`);
  }

  if (input.multimodalSlots !== undefined) {
    lines.push(
      `- 多模态槽位：${input.multimodalSlots.length ? input.multimodalSlots.join("、") : "未配置（仅文本/主模型视觉）"}。`,
    );
  }

  if (input.callerIsOwner) {
    const ownerParts: string[] = [];
    if (input.vaultConfigured !== undefined) {
      ownerParts.push(input.vaultConfigured ? "密钥保险箱已就绪" : "密钥保险箱未就绪");
    }
    if (input.playbookCount !== undefined) {
      ownerParts.push(`Playbook 模板 ${input.playbookCount} 个`);
    }
    if (input.activePlugins !== undefined) {
      ownerParts.push(`已启用插件 ${input.activePlugins} 个`);
    }
    if (input.webAdminEnabled !== undefined) {
      ownerParts.push(input.webAdminEnabled ? "Web 管理后台已启用" : "Web 管理后台未启用");
    }
    if (ownerParts.length) {
      lines.push(`- 系统模块状态：${ownerParts.join("；")}。`);
    }
  }

  if (input.activeGoals && input.activeGoals.length > 0) {
    const items = input.activeGoals.slice(0, 5).map((g) => `「${g.title}」(${g.id})`).join("、");
    const more = input.activeGoals.length > 5 ? ` 等 ${input.activeGoals.length} 个` : "";
    lines.push(`- 本会话进行中目标：${items}${more}。`);
  }

  if (input.runningTasks && input.runningTasks.length > 0) {
    const items = input.runningTasks.slice(0, 4).map((t) => `「${t.title}」(${t.id})`).join("、");
    lines.push(`- 本会话运行中后台任务：${items}。`);
  }

  if (input.kbPaths && input.kbPaths.length > 0) {
    const shown = input.kbPaths.slice(0, 12).join("、");
    const more = input.kbPaths.length > 12 ? ` 等共 ${input.kbPaths.length} 份` : "";
    lines.push(`- 知识库文件索引：${shown}${more}（可用 kb_read / kb_search 查阅）。`);
  }

  return lines.join("\n");
}
