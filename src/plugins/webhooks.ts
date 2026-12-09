/**
 * Inbound HTTP webhook registry for feature plugins (`/webhooks/plugin/<pluginId>[/<sub-path>]`).
 *
 * Each plugin may register at most one handler (gated by `permissions.automation`: `"webhook"`).
 * The route carries no admin session: the plugin authenticates every request itself
 * (Bearer token, HMAC signature, etc.).
 */
import type { PluginWebhookHandler } from "../sdk/types";

export class PluginWebhookRegistry {
  private readonly handlers = new Map<string, PluginWebhookHandler>();

  register(pluginId: string, handler: PluginWebhookHandler): () => void {
    if (this.handlers.has(pluginId)) {
      throw new Error(`plugin ${pluginId}: webhook handler is already registered`);
    }
    this.handlers.set(pluginId, handler);
    return () => {
      if (this.handlers.get(pluginId) === handler) {
        this.handlers.delete(pluginId);
      }
    };
  }

  has(pluginId: string): boolean {
    return this.handlers.has(pluginId);
  }

  async handle(pluginId: string, req: Request): Promise<Response | null> {
    const handler = this.handlers.get(pluginId);
    if (!handler) return null;
    return await handler(req);
  }
}
