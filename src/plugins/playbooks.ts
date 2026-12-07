/**
 * `playbooks-builtin` (§12.3.4): registers the compiled-in Hybrid Playbooks
 * into the `playbooks` registry for the lifetime of the plugin's fiber.
 * Disposing the fiber unregisters them (LIFO), so jobs referencing them fail
 * cleanly ("找不到 Playbook") instead of running stale definitions.
 */
import { z } from "zod";
import { definePlugin } from "../kernel/plugin-manager";
import { BUILTIN_PLAYBOOKS } from "../playbooks";

export const PlaybooksBuiltinConfig = z.object({
  /** Playbook ids to leave unregistered. */
  disabled: z.array(z.string()).default([]),
});
export type PlaybooksBuiltinConfig = z.infer<typeof PlaybooksBuiltinConfig>;

export const playbooksBuiltin = definePlugin<PlaybooksBuiltinConfig>({
  id: "playbooks-builtin",
  name: "内置 Playbook",
  description: "github-security-watch 与 http-json-watch",
  defaultEnabled: true,
  configSchema: PlaybooksBuiltinConfig,
  inject: ["playbooks"],
  apply(ctx, config) {
    const registry = ctx.playbooks;
    for (const def of BUILTIN_PLAYBOOKS) {
      if (config.disabled.includes(def.id)) continue;
      ctx.effect(() => registry.register(def), `playbook:${def.id}`);
    }
  },
});
