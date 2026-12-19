/**
 * Quick Notes: tools the assistant can call.
 *
 * A tool is what the model may run for a caller. Its arguments are validated
 * by `schema`, the caller needs one of the capabilities in `anyOf`, and its
 * storage is bound to the conversation the call came from, so one group never
 * sees another group's notes.
 */
import { definePlugin, defineTool, PluginToolError, z } from "@tgseek/sdk";

interface Note {
  text: string;
  by: string;
  at: number;
}

const KEY = "notes";

export default definePlugin({
  id: "quick-notes",
  name: "Quick Notes",
  description: "Short notes per conversation: the assistant saves and lists them on request.",
  version: "1.0.0",
  risk: "safe",
  category: "productivity",
  // Everything the plugin uses is listed here; the operator approves exactly this.
  permissions: {
    tools: ["notes_add", "notes_clear", "notes_list"],
    storage: ["chat"],
  },
  // Settings the operator edits in the console; `api.config` is the validated result.
  configSchema: z.object({
    maxNotes: z.number().int().min(1).max(200).default(50).describe("Notes kept per conversation; the oldest are dropped beyond this"),
  }),
  setup(api) {
    api.tool(defineTool({
      name: "notes_add",
      description: "Save a short note for the current conversation. Use it when someone asks to note or remember something for this group.",
      schema: z.object({ text: z.string().trim().min(1).max(500).describe("The note, in the user's words") }),
      anyOf: ["chat"],
      async execute({ text }, ctx) {
        const notes = ctx.storage.get<Note[]>(KEY) ?? [];
        notes.push({ text, by: ctx.caller.name, at: Date.now() });
        const kept = notes.slice(-api.config.maxNotes);
        // Leave room below the host's 64 KiB limit even for multi-byte text.
        const encoder = new TextEncoder();
        while (kept.length && encoder.encode(JSON.stringify(kept)).length > 56_000) kept.shift();
        if (!kept.length) throw new PluginToolError("This note is too large to store.");
        ctx.storage.set(KEY, kept);
        return { saved: true, total: kept.length };
      },
    }));

    api.tool(defineTool({
      name: "notes_list",
      description: "List the notes saved for the current conversation, newest first.",
      schema: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
      anyOf: ["chat"],
      async execute({ limit }, ctx) {
        const notes = ctx.storage.get<Note[]>(KEY) ?? [];
        return { total: notes.length, notes: notes.slice(-limit).reverse() };
      },
    }));

    api.tool(defineTool({
      name: "notes_clear",
      description: "Delete every note of the current conversation. Only moderators may do this.",
      schema: z.object({ confirm: z.literal(true) }),
      anyOf: ["mod"],
      scopes: ["chat"],
      async execute(_args, ctx) {
        // A `PluginToolError` is an expected failure: the model reads its message and tells the caller.
        if (!ctx.storage.delete(KEY)) throw new PluginToolError("This conversation has no notes yet.");
        api.log.info("notes cleared", { scope: ctx.chat.scopeKey });
        return { cleared: true };
      },
    }));
  },
});
