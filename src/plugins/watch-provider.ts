import { z } from "zod";
import { definePlugin } from "../kernel/plugin-manager";
import type { AnyPlaybookDefinition } from "../playbooks/types";

export function watchProvider(id: string, template: AnyPlaybookDefinition) {
  return definePlugin({
    id, name: template.title, description: template.description,
    templateIds: [template.id],
    defaultEnabled: true,
    configSchema: z.strictObject({}),
    inject: ["playbooks"],
    apply(ctx) {
      ctx.effect(() => ctx.playbooks.register(template, id), `playbook:${template.id}`);
    },
  });
}
