/**
 * HTTP Bridge: a channel driver.
 *
 * A channel driver connects one chat platform. The operator creates any
 * number of instances of it in the console; each instance is one account with
 * its own settings, secrets and conversations. The core does everything else:
 * who may talk, memory, tools, formatting, splitting long answers.
 *
 * This driver speaks a small JSON protocol, enough to connect a system of
 * your own:
 *
 *   inbound   POST /webhooks/channel/<instanceId>   Authorization: Bearer <token>
 *             { "chatId": "42", "messageId": "m1", "text": "hello",
 *               "sender": { "id": "7", "name": "Ada" }, "group": false }
 *   outbound  POST <deliverUrl>                     Authorization: Bearer <token>
 *             { "chatId": "42", "text": "…", "replyTo": "m1" }   → { "id": "m2" }
 *
 * Replace the two halves with your platform's API and keep the shape.
 */
import { defineChannelDriver, definePlugin, SECRET_NAME_RE, sha256Hex, z } from "@tgseek/sdk";

const PLATFORM = "http-bridge";

const instanceConfigSchema = z.object({
  deliverUrl: z.string().url().startsWith("https://").describe("Where replies are posted"),
  // Credentials are never settings: the operator stores the value in the vault and names it here.
  tokenSecret: z.string().regex(SECRET_NAME_RE).describe("Vault secret (kind bridge_token) both directions are authenticated with"),
  botName: z.string().trim().min(1).max(64).default("Assistant").describe("The name the bot is addressed by"),
});

const inboundSchema = z.object({
  chatId: z.string().min(1).max(64).regex(/^[\w.-]+$/),
  chatTitle: z.string().max(200).optional(),
  group: z.boolean().default(false),
  messageId: z.string().min(1).max(64),
  text: z.string().max(8000),
  sender: z.object({ id: z.string().min(1).max(64), name: z.string().min(1).max(100) }),
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export default definePlugin({
  id: "http-bridge",
  name: "HTTP Bridge",
  description: "Connects a system of your own through a small JSON protocol over HTTPS.",
  version: "1.0.0",
  risk: "elevated",
  category: "channel",
  permissions: {
    channel: [PLATFORM],
    // The hosts `deliverUrl` may point to.
    network: ["bridge.example.com"],
    secrets: ["bridge_token"],
  },
  setup(api) {
    api.channel(defineChannelDriver({
      platform: PLATFORM,
      name: "HTTP Bridge",
      description: "Messages in and out as JSON over HTTPS.",
      // What the platform can do; the core adapts to it (plain text here, no edits, no buttons).
      capabilities: {
        richFormat: "plain",
        maxMessageLength: 4000,
        supportsThreads: false,
        supportsEdit: false,
        supportsDelete: false,
        supportsFiles: false,
        supportsTyping: false,
        supportsButtons: false,
        supportsModeration: false,
      },
      instanceConfigSchema,
      createInstance(ctx) {
        // Only a channel instance may read a secret's value, and only one released to it.
        // Keep it in memory and send it nowhere but the platform.
        const token = ctx.secrets.resolve(ctx.config.tokenSecret);
        const expected = sha256Hex(token);
        const mention = `@${ctx.config.botName.toLowerCase()}`;
        let sent = 0;

        return {
          async start() {
            // A driver that polls or holds a gateway connection starts it here and passes events to the sink it is given.
            ctx.reportStatus({ state: "connected", webhook: ctx.webhookPath });
          },
          async stop() {
            ctx.reportStatus({ state: "stopped" });
          },

          // The route has no admin session: the driver authenticates every request itself.
          async handleWebhook(req) {
            if (req.method !== "POST") return json(405, { error: "POST only" });
            const given = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
            // Comparing digests keeps the comparison from leaking how much of the token matched.
            if (sha256Hex(given) !== expected) return json(401, { error: "bad token" });
            const parsed = inboundSchema.safeParse(await req.json().catch(() => null));
            if (!parsed.success) return json(400, { error: "bad message" });
            const message = parsed.data;
            const accepted = await ctx.inbound.dispatch({
              type: "message",
              message: {
                instanceId: ctx.instanceId,
                platform: PLATFORM,
                chatId: message.chatId,
                chatType: message.group ? "group" : "private",
                chatTitle: message.chatTitle ?? (message.group ? message.chatId : message.sender.name),
                messageId: message.messageId,
                sender: { id: message.sender.id, name: message.sender.name, isBot: false },
                kind: "text",
                text: message.text,
                mentionsSelf: message.text.toLowerCase().includes(mention),
                timestampMs: Date.now(),
              },
            });
            return json(accepted ? 200 : 503, { accepted });
          },

          port: {
            identity: { platform: PLATFORM, id: ctx.instanceId, name: ctx.config.botName },
            // One message, already converted to `richFormat` and within the length limit.
            async send(chatId, message, opts) {
              const response = await ctx.http.fetch(ctx.config.deliverUrl, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body: JSON.stringify({ chatId, text: message.text, ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}) }),
                signal: ctx.signal,
              });
              if (!response.ok) throw new Error(`delivery failed: HTTP ${response.status}`);
              const body = (await response.json().catch(() => null)) as { id?: unknown } | null;
              return typeof body?.id === "string" && body.id ? body.id : `${ctx.instanceId}-${Date.now()}-${++sent}`;
            },
          },
        };
      },
    }));
  },
});
