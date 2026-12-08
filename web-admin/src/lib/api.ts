/** Same-origin JSON client: session cookie + CSRF header, 401 drops back to the login screen. */

import type { McpServerInput, McpServerView } from "./types";

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly data: Record<string, unknown> = {}) {
    super(message);
  }
}

let csrf = "";
let onUnauthorized: () => void = () => {};

export function setCsrf(token: string): void { csrf = token; }
export function handleUnauthorized(fn: () => void): void { onUnauthorized = fn; }

export async function api<T = unknown>(path: string, method = "GET", body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && csrf) headers["x-csrf-token"] = csrf;
  let response: Response;
  try {
    response = await fetch("/api/" + path, {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "无法连接管理后台，请检查服务是否在运行。");
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("auth/")) onUnauthorized();
    const message = typeof data.error === "string" ? data.error : "请求失败（HTTP " + response.status + "）。";
    throw new ApiError(response.status, message, data);
  }
  return data as T;
}

export const enc = encodeURIComponent;

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Saves a JSON value as a local file. Everything stays in the page: a Blob, an
 * object URL and a temporary anchor; nothing is fetched and no external URL is used.
 */
export function downloadJson(filename: string, value: unknown): void {
  const blob = new Blob([JSON.stringify(value, null, 2) + "\n"], { type: "application/json" });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

/** File name for an exported bundle: `<kind>-<id>.json`, limited to safe characters. */
export function bundleFileName(kind: "plugin" | "template", id: string): string {
  return kind + "-" + id.replace(/[^a-zA-Z0-9_.-]+/g, "_") + ".json";
}

/** `templates` is the alternate response field for the playbook list. */
export async function loadTemplates<T>(): Promise<T[]> {
  const data = await api<{ templates?: T[]; playbooks?: T[] }>("playbooks");
  return data.templates ?? data.playbooks ?? [];
}

/** Exports a plugin or template bundle and saves it as a JSON file. */
export async function exportBundle(kind: "plugin" | "template", id: string): Promise<void> {
  const path = (kind === "plugin" ? "plugins/" : "templates/") + enc(id) + "/export";
  const { manifest } = await api<{ manifest: Record<string, unknown> }>(path);
  downloadJson(bundleFileName(kind, id), manifest);
}

/* ---------- MCP remote services ---------- */

export async function listMcpServers(): Promise<McpServerView[]> {
  return (await api<{ servers: McpServerView[] }>("mcp/servers")).servers;
}

export async function createMcpServer(input: McpServerInput): Promise<McpServerView> {
  return (await api<{ server: McpServerView }>("mcp/servers", "POST", input)).server;
}

export async function updateMcpServer(id: string, patch: McpServerInput): Promise<McpServerView> {
  return (await api<{ server: McpServerView }>("mcp/servers/" + enc(id), "PATCH", patch)).server;
}

export async function deleteMcpServer(id: string): Promise<void> {
  await api<{ removed: true }>("mcp/servers/" + enc(id), "DELETE");
}

export async function syncMcpServer(id: string): Promise<McpServerView> {
  return (await api<{ server: McpServerView }>("mcp/servers/" + enc(id) + "/sync", "POST")).server;
}
