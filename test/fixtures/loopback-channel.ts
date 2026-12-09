import { pluginPackage } from "../plugin-bundles";

export const INGRESS_KEY = "e2e-ingress-key";

const DRIVER = `
    api.channel(defineChannelDriver({
      platform: "e2e",
      name: "E2E loopback",
      description: "Loopback channel of the v0.5 end-to-end test.",
      capabilities: {
        richFormat: "plain", maxMessageLength: 4000, supportsThreads: false, supportsEdit: false, supportsDelete: false,
        supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false,
      },
      instanceConfigSchema: z.object({ nativeTool: z.boolean().default(true) }),
      createInstance(ctx) {
        const outbox = [];
        let nextId = 100;
        const tools = ctx.config.nativeTool ? [defineChannelTool({
          name: "e2e_whoami",
          description: "Reports which channel instance the conversation runs on.",
          schema: z.object({}),
          anyOf: ["chat"],
          scopes: ["dm", "chat"],
          async execute(_args, tool) { return { instance: ctx.instanceId, conversation: tool.chat.instanceId }; },
        })] : [];
        return {
          async start() {},
          async stop() {},
          async handleWebhook(req) {
            if (req.headers.get("x-e2e-key") !== ${JSON.stringify(INGRESS_KEY)}) return new Response("denied", { status: 401 });
            if (req.method === "GET") return Response.json({ outbox });
            const event = await req.json();
            const attachments = event.voice ? [{
              kind: "voice", mime: "audio/ogg", filename: "memo.ogg", size: 4, durationSec: 2,
              load: async () => Uint8Array.from(atob(event.voice), (c) => c.charCodeAt(0)),
            }] : undefined;
            const accepted = await ctx.inbound.dispatch({
              type: "message",
              message: {
                instanceId: ctx.instanceId, platform: "e2e", chatId: event.userId, chatType: "private", chatTitle: "DM " + event.userId,
                messageId: String(event.seq), sender: { id: event.userId, name: "Owner", isBot: false },
                kind: attachments ? "media" : "text", text: event.text ?? "", attachments, timestampMs: Date.now(),
              },
            });
            return Response.json({ accepted });
          },
          port: {
            identity: { platform: "e2e", id: "bot-" + ctx.instanceId, name: "E2E bot" },
            async send(chatId, message) { outbox.push({ kind: "text", chatId, text: message.text }); return String(nextId++); },
            async sendMedia(chatId, media) {
              outbox.push({ kind: media.kind, chatId, filename: media.filename, size: media.bytes.byteLength, caption: media.caption ?? "" });
              return String(nextId++);
            },
          },
          tools,
        };
      },
    }));`;

export const channelPlugin = pluginPackage({
  id: "e2e-chan",
  risk: "elevated",
  category: "channel",
  permissions: { channel: ["e2e"], tools: ["e2e_whoami"] },
  head: 'import { defineChannelTool } from "@tgseek/sdk";',
  setup: DRIVER,
});
