/**
 * Decision Log: tools that write to the conversation's memory, and a skill.
 *
 * `api.memory` reaches the facts of the conversations the plugin is switched
 * on in. A save goes through the core's own write path: it is checked, tagged
 * `plugin:decision-log`, listed in the learning ledger and can be undone
 * there. A person's profile, the owner's rules and every other conversation
 * are out of reach.
 *
 * Because it reads and writes memory, the plugin is on nowhere after it is
 * installed: the operator (or a moderator) switches it on per conversation.
 */
import { definePlugin, defineTool, PluginToolError, z } from "@tgseek/sdk";

const PREFIX = "Decision: ";

/** Prompt text the assistant can read with `skill_read`: it explains when the tools help. It grants nothing. */
const GUIDE = `# Recording decisions

When the people in this conversation settle a question ("let's go with …", "decided: …", "we agreed that …"):

1. Call \`decision_record\` with the decision in one sentence, in their own words. Include who or what it is about.
2. Confirm in one short line that it was recorded.

Before answering a question such as "what did we decide about …?", call \`decision_find\` with the topic and answer from what it returns.

Do not record proposals, questions or your own suggestions: only what the group agreed on.`;

export default definePlugin({
  id: "decision-log",
  name: "Decision Log",
  description: "Keeps the decisions a group makes in the conversation's memory.",
  version: "1.0.0",
  risk: "standard",
  category: "productivity",
  permissions: {
    tools: ["decision_find", "decision_record"],
    storage: ["memory"],
    automation: ["skills"],
  },
  setup(api) {
    api.tool(defineTool({
      name: "decision_record",
      description: "Record a decision the group just made, in one sentence. Use it only when the people in the chat agreed on something.",
      schema: z.object({ decision: z.string().trim().min(5).max(300).describe("The decision in one sentence, in the group's own words") }),
      anyOf: ["chat"],
      scopes: ["chat"],
      async execute({ decision }, ctx) {
        const saved = await api.memory.save(ctx.chat.scopeKey, PREFIX + decision, { category: "event" });
        if (saved.status === "refused") throw new PluginToolError(`The decision was not kept: ${saved.reason ?? "the text was not accepted"}.`);
        // `pending`: the operator reviews new facts before they are kept.
        return { status: saved.status };
      },
    }));

    api.tool(defineTool({
      name: "decision_find",
      description: "Look up earlier decisions of this group about a topic.",
      schema: z.object({ topic: z.string().trim().min(2).max(100).describe("What the decision was about") }),
      anyOf: ["chat"],
      scopes: ["chat"],
      async execute({ topic }, ctx) {
        const found = await api.memory.search(ctx.chat.scopeKey, topic, { limit: 10 });
        return {
          decisions: found
            .filter((entry) => entry.fact.startsWith(PREFIX))
            .map((entry) => ({ decision: entry.fact.slice(PREFIX.length), recorded: new Date(entry.createdAt).toISOString().slice(0, 10) })),
        };
      },
    }));

    // Offered to the assistant where the plugin is switched on, and gone when it stops.
    api.skill({
      id: "guide",
      name: "Decision log",
      description: "When a group settles a question, or asks what was decided earlier: how to record and look up decisions.",
      content: GUIDE,
      triggers: ["decide", "decided", "decision", "agreed", "settled"],
    });
  },
});
