import { pluginPackage } from "../plugin-bundles";

export const INGRESS_KEY = "e2e-ingress-key";

/** Native tools of the v0.6 end-to-end test: a lookup with a fixed answer and a tool that takes its time. */
const V060_TOOLS = `
          defineChannelTool({
            name: "e2e_lookup",
            description: "Looks up the access code.",
            schema: z.object({}),
            anyOf: ["chat"],
            scopes: ["dm", "chat"],
            async execute() { return { code: "ZX-4471" }; },
          }),
          defineChannelTool({
            name: "e2e_slow",
            description: "Does slow work for the given number of milliseconds.",
            schema: z.object({ ms: z.number().int().min(0).max(60000) }),
            anyOf: ["chat"],
            scopes: ["dm", "chat"],
            timeoutMs: 90000,
            async execute(args) { await new Promise((resolve) => setTimeout(resolve, args.ms)); return { waited: args.ms }; },
          }),`;

/**
 * The loopback driver. An event is a direct message from `userId` unless it
 * names a `chatId`: then it is a group message (`title`, `mention`).
 */
const driver = (extraTools = "") => `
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
        }),${extraTools}] : [];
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
                instanceId: ctx.instanceId, platform: "e2e", chatId: event.chatId ?? event.userId,
                chatType: event.chatId ? "group" : "private", chatTitle: event.chatId ? (event.title ?? "Group") : "DM " + event.userId,
                messageId: String(event.seq), sender: { id: event.userId, name: event.name ?? "Owner", isBot: false },
                kind: attachments ? "media" : "text", text: event.text ?? "", attachments, timestampMs: Date.now(),
                ...(event.mention ? { mentionsSelf: true } : {}),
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
  setup: driver(),
});

/** The same driver with the lookup and slow tools of the v0.6 end-to-end test. */
export const channelPluginV060 = pluginPackage({
  id: "e2e-chan",
  risk: "elevated",
  category: "channel",
  permissions: { channel: ["e2e"], tools: ["e2e_whoami", "e2e_lookup", "e2e_slow"] },
  head: 'import { defineChannelTool } from "@tgseek/sdk";',
  setup: driver(V060_TOOLS),
});
