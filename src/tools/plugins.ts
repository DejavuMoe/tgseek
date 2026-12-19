/**
 * `plugin_scope`: a moderator decides whether a running plugin acts in their
 * own conversation; in their direct chat the owner may also target a group on
 * the same channel instance.
 *
 * The plugin was installed and its permissions approved by the operator in the
 * Web Admin Console; this tool grants nothing. It writes the switch of the
 * trusted conversation (or, in the owner's direct chat only, a same-instance
 * group) to `plugin_scopes`, the same switch the console writes.
 */
import { z } from "zod";
import type { PluginScopes } from "../plugins/scopes";
import { instanceIdOfScope } from "../scope";
import { parseChatRef, resolveChat } from "./resolve";
import { ANONYMOUS_ADMIN_ACTOR, defineTool, ToolError, type ToolSpec } from "./types";

export interface SwitchablePlugin {
  id: string;
  name: string;
  description: string;
  /** What the plugin does besides adding tools, as short English labels. */
  uses: string[];
}

export interface PluginScopeToolOptions {
  scopes: Pick<PluginScopes, "state" | "set">;
  /** The plugins that are running right now. */
  running: () => SwitchablePlugin[];
}

const pluginArg = z.string().trim().min(1).max(64);

export function createPluginScopeTool(options: PluginScopeToolOptions): ToolSpec {
  return defineTool({
    name: "plugin_scope",
    description:
      "Shows which plugins are switched on in this conversation, or switches one on or off here. " +
      "Plugins are installed and approved by the operator in the Web Admin Console; this only decides whether an installed plugin's commands, tools and event handlers act in the current conversation. " +
      "Use it only when a moderator or the owner asks for it.",
    schema: z.object({
      action: z.enum(["list", "enable", "disable", "default"]).describe("list: show the plugins and their state here; enable / disable: switch one here; default: return it to the plugin's default"),
      plugin: pluginArg.optional().describe("The plugin id (from list); required for enable, disable and default"),
      target: z
        .string()
        .trim()
        .min(1)
        .max(128)
        .optional()
        .describe("Owner only (in direct chat): target group scope_key, @username, title or chat_id to inspect or switch plugins for"),
    }),
    anyOf: ["mod"],
    scopes: ["chat", "dm"],
    phase: 3,
    // Autonomous work never changes where a plugin acts, and a private chat is the owner's to decide.
    visible: (ctx) => !ctx.job && !ctx.goalId && !ctx.backgroundTaskId && (ctx.scope.type !== "dm" || ctx.isOwnerDm) && options.running().length > 0,
    async execute(args, ctx) {
      let scopeKey = ctx.scope.key;
      if (args.target !== undefined) {
        if (!ctx.caller.isOwner || !ctx.isOwnerDm) {
          throw new ToolError("Managing plugins for another conversation is only available in the owner's direct chat.");
        }
        const ref = parseChatRef(args.target);
        if (ref.kind === "scope" && instanceIdOfScope(ref.scopeKey) !== ctx.scope.instanceId) {
          throw new ToolError("Can only manage plugins for groups on the same channel instance.");
        }
        const target = await resolveChat(ctx, args.target, { types: ["group"] });
        if (target.instanceId !== ctx.scope.instanceId) {
          throw new ToolError("Can only manage plugins for groups on the same channel instance.");
        }
        scopeKey = target.scopeKey;
      }
      const view = (plugin: SwitchablePlugin) => {
        const state = options.scopes.state(plugin.id, scopeKey);
        return {
          id: plugin.id,
          name: plugin.name,
          description: plugin.description,
          uses: plugin.uses,
          enabledHere: state.enabled,
          enabledByDefault: state.byDefault,
          decidedHere: state.override !== null,
        };
      };
      const plugins = options.running();
      if (args.action === "list") return { ...(args.target ? { scopeKey } : {}), plugins: plugins.map(view) };
      if (!args.plugin) throw new ToolError(`${args.action} needs plugin (an id from list).`);
      const wanted = args.plugin.toLowerCase();
      const plugin = plugins.find((p) => p.id === wanted) ?? plugins.find((p) => p.name.toLowerCase() === wanted);
      if (!plugin) throw new ToolError(`No running plugin is called "${args.plugin}". Call list for the ids; a plugin is installed in the Web Admin Console.`);
      const by = ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR;
      options.scopes.set(plugin.id, scopeKey, args.action === "default" ? null : args.action === "enable", by);
      ctx.log.info("plugin switched in a conversation", { plugin: plugin.id, scopeKey, action: args.action, by });
      return { ok: true, ...(args.target ? { scopeKey } : {}), plugin: view(plugin) };
    },
  });
}
