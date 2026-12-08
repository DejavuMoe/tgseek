import { definePlugin, z } from "@tgseek/sdk";

export const shellExec = definePlugin({
  id: "shell-exec", version: "1.0.0", name: "Runtime diagnostic",
  description: "Reports fixed runtime information and shell availability.",
  risk: "dangerous", defaultEnabled: false,
  setup(api) {
    api.tool({
      name: "shell_runtime_info", description: "shell.runtime-info — inspect the runtime.", schema: z.strictObject({}),
      anyOf: ["system"], scopes: ["dm"], ownerDmOnly: true,
      async execute(_, ctx) {
        if (!ctx.runtimeInfo) throw new Error("Owner diagnostic unavailable");
        return ctx.runtimeInfo;
      },
    });
  },
});
