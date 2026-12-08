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

/** `templates` is the alternate response field for the playbook list. */
export async function loadTemplates<T>(): Promise<T[]> {
  const data = await api<{ templates?: T[]; playbooks?: T[] }>("playbooks");
  return data.templates ?? data.playbooks ?? [];
}

/** Sends `multipart/form-data` (a plugin upload); the browser sets the boundary itself. */
export async function upload<T = unknown>(path: string, form: FormData): Promise<T> {
  let response: Response;
  try {
    response = await fetch("/api/" + path, {
      method: "POST",
      headers: { accept: "application/json", ...(csrf ? { "x-csrf-token": csrf } : {}) },
      credentials: "same-origin",
      body: form,
    });
  } catch {
    throw new ApiError(0, "无法连接管理后台，请检查服务是否在运行。");
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    if (response.status === 401) onUnauthorized();
    const message = typeof data.error === "string" ? data.error : "请求失败（HTTP " + response.status + "）。";
    throw new ApiError(response.status, message, data);
  }
  return data as T;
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
