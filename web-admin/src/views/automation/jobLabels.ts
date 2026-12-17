/** Console-language wording for the codes a scheduled job's runs, reviews and tool records carry. */
import { t, type Key } from "../../lib/i18n.svelte";
import type { Chat, ReviewFindingCode, RunStatus } from "../../lib/types";

const known = <T extends string>(table: Record<T, Key>, code: string | undefined | null): Key | null =>
  code && Object.hasOwn(table, code) ? table[code as T] : null;

const OUTCOME: Record<string, Key> = {
  done: "out.done", done_by_tools: "out.done_by_tools", skipped: "out.skipped", missing_dependency: "out.missing_dependency",
  required_step_missing: "out.required_step_missing", required_step_failed: "out.required_step_failed",
  model_reported_failure: "out.model_reported_failure", model_unsuitable: "out.model_unsuitable", model_error: "out.model_error",
  timeout: "out.timeout", delivery_unavailable: "out.delivery_unavailable", delivery_failed: "out.delivery_failed",
  delivery_uncertain: "out.delivery_uncertain", stopped: "out.stopped", error: "out.error",
};
/** An outcome code worded for people; an unknown code (a newer server) is shown as it is, an old record's empty one as nothing. */
export const outcomeLabel = (code: string | undefined | null): string => {
  const key = known(OUTCOME, code);
  return key ? t(key) : code ?? "";
};

export const runStatusLabel = (status: RunStatus | string): string =>
  status === "success" ? t("run.success") : status === "failed" ? t("run.failed") : status === "skipped" ? t("run.skipped") : status === "uncertain" ? t("run.uncertain") : status;
export const runStatusTone = (status: RunStatus | string): "ok" | "danger" | "warn" | "neutral" =>
  status === "success" ? "ok" : status === "failed" ? "danger" : status === "uncertain" ? "warn" : "neutral";

const DELIVERY: Record<string, Key> = { sent: "dlv.sent", not_sent: "dlv.not_sent", uncertain: "dlv.uncertain", by_tool: "dlv.by_tool", none: "dlv.none" };
export const deliveryLabel = (code: string): string => { const key = known(DELIVERY, code); return key ? t(key) : code; };
const NOTICE: Record<string, Key> = { sent: "ntc.sent", failed: "ntc.failed", suppressed: "ntc.suppressed", none: "ntc.none" };
export const noticeLabel = (code: string): string => { const key = known(NOTICE, code); return key ? t(key) : code; };

const REASON: Record<string, Key> = {
  missing: "rev.r.missing", notInJob: "rev.r.notInJob", scope: "rev.r.scope", permission: "rev.r.permission",
  sandbox: "rev.r.sandbox", unavailable: "rev.r.unavailable", offered: "rev.r.offered",
};
export const reasonLabel = (code: string): string => { const key = known(REASON, code); return key ? t(key) : code; };

const FINDING: Record<ReviewFindingCode, Key> = {
  creator_lost_task: "rev.f.creator_lost_task", execution_unknown: "rev.f.execution_unknown", delivery_unknown: "rev.f.delivery_unknown",
  delivery_other_instance: "rev.f.delivery_other_instance", delivery_owner_only: "rev.f.delivery_owner_only",
  delivery_not_member: "rev.f.delivery_not_member", missing_dependency: "rev.f.missing_dependency", tools_unregistered: "rev.f.tools_unregistered",
  tools_hidden: "rev.f.tools_hidden", inferred_unavailable: "rev.f.inferred_unavailable", inferred_not_required: "rev.f.inferred_not_required",
  last_run_uncertain: "rev.f.last_run_uncertain", last_run_failed: "rev.f.last_run_failed",
};
export const findingText = (code: string, tools: string[] = []): string => {
  const key = known(FINDING, code);
  return key ? t(key, { tools: tools.join(", ") }) : code;
};

/** A conversation by its title when the console knows it, else by its key. */
export const scopeLabel = (scopeKey: string | null | undefined, chats: Chat[]): string =>
  scopeKey ? chats.find((c) => c.scopeKey === scopeKey)?.title || scopeKey : "";

/** `tool` or `tool(key=value, …)`: a requirement as one line. */
export const requirementText = (req: { tool: string; args?: Record<string, string | number | boolean> }): string => {
  const args = req.args ? Object.entries(req.args).map(([k, v]) => `${k}=${v}`).join(", ") : "";
  return args ? `${req.tool}(${args})` : req.tool;
};
