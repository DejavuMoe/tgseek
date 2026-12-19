/**
 * Welcome Bot: a slash command, a member event and a button.
 *
 * - `/welcome` is answered by the core's command router without a model call;
 *   the caller needs the `mod` capability.
 * - `on("member")` runs when someone joins a group, after join verification
 *   where that is on. Speaking from an event needs the `notify` permission.
 * - A button's `action` comes back as an `action` event in the same
 *   conversation.
 *
 * The plugin reacts to member events, so it is on nowhere after it is
 * installed: the operator (or a moderator) switches it on per group.
 */
import { definePlugin, mdText, PluginToolError, z } from "@tgseek/sdk";

const KEY = "welcome";
const OFF = "";

export default definePlugin({
  id: "welcome-bot",
  name: "Welcome Bot",
  description: "Greets new members with a message a moderator sets.",
  version: "1.0.0",
  risk: "standard",
  category: "utility",
  permissions: {
    storage: ["chat"],
    automation: ["command:welcome", "event:member", "notify"],
  },
  configSchema: z.object({
    defaultText: z.string().trim().min(1).max(500).default("Welcome, {name}! Have a look at the pinned message, then say hello.")
      .describe("Greeting of a group that has not set its own; {name} is the newcomer"),
  }),
  setup(api) {
    const textFor = (stored: string | undefined) => (stored === undefined ? api.config.defaultText : stored);

    api.command({
      name: "welcome",
      description: "Show or set the welcome message",
      descriptions: { "zh-CN": "查看或设置欢迎语" },
      usage: "[text | off | default]",
      anyOf: ["mod"],
      scopes: ["chat"],
      async handler(ctx) {
        const stored = ctx.storage.get<string>(KEY);
        if (!ctx.args) {
          const current = textFor(stored);
          await ctx.reply(current === OFF ? "New members are not greeted here. Set a message with `/welcome <text>`." : `Current welcome message:\n\n${current}`, {
            buttons: [[{ text: "Preview", action: "preview", onlyFor: ctx.caller.id ?? undefined }]],
          });
          return;
        }
        if (ctx.args.length > 500) throw new PluginToolError("A welcome message is at most 500 characters.");
        if (ctx.args === "off") ctx.storage.set(KEY, OFF);
        else if (ctx.args === "default") ctx.storage.delete(KEY);
        else ctx.storage.set(KEY, ctx.args);
        await ctx.reply(ctx.args === "off" ? "New members will not be greeted." : "Welcome message saved.");
      },
    });

    api.on("member", async (event, ctx) => {
      if (event.kind !== "joined" || event.user.isBot) return;
      const text = textFor(ctx.storage.get<string>(KEY));
      if (text === OFF) return;
      // Names come from the platform: escape them before they go into Markdown.
      await ctx.reply(text.replaceAll("{name}", () => mdText(event.user.name, 64)), {
        buttons: [[{ text: "👋 Wave", action: "wave", data: event.user.id }]],
      });
    });

    api.on("action", async (event, ctx) => {
      if (event.action === "preview") {
        const text = textFor(ctx.storage.get<string>(KEY));
        await ctx.reply(text === OFF ? "Nothing to preview: greetings are off." : text.replaceAll("{name}", () => mdText(event.user.name, 64)));
      } else if (event.action === "wave" && event.data !== event.user.id) {
        await ctx.reply(`${mdText(event.user.name, 64)} waves 👋`);
      }
    });
  },
});
