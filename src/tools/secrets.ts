import { z } from "zod";
import { SECRET_NAME_RE, SecretVaultError, type SecretsVault } from "../secrets/vault";
import { defineTool, ToolError } from "./types";

const SecretName = z.string().regex(SECRET_NAME_RE);
const Schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set"),
    name: SecretName,
    kind: z.string().trim().min(1),
    value: z.string().min(1),
    allowedConsumers: z.array(z.string().min(1)).describe("Consumers allowed to use this credential, such as template:<template id>, plugin:<plugin id>, mcp:<server id>, channel:<channel instance id>"),
  }),
  z.object({ action: z.literal("list") }),
  z.object({ action: z.literal("delete"), name: SecretName }),
]);

export function createSecretManageTool(vault: SecretsVault) {
  return defineTool({
    name: "sys_secret_manage",
    description: "Manage task credentials in the secrets vault. Prefer the Web Admin Console for adding and updating credentials. set stores one encrypted, list shows metadata only, delete removes one.",
    schema: Schema,
    ownerDmOnly: true,
    anyOf: ["system"],
    scopes: ["dm"],
    phase: 3,
    visible: (ctx) => ctx.job === undefined,
    async execute(args) {
      try {
        switch (args.action) {
          case "set": {
            const { name, kind, value, allowedConsumers } = args;
            return vault.set({ name, kind, value, allowedConsumers });
          }
          case "list": return vault.list();
          case "delete": return { deleted: vault.delete(args.name) };
        }
      } catch (err) {
        if (err instanceof SecretVaultError) throw new ToolError(err.message);
        throw err;
      }
    },
  });
}
