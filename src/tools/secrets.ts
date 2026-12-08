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
    allowedConsumers: z.array(z.string().min(1)).describe("允许使用该凭据的消费者，如 template:<模板id>、plugin:<插件id>、mcp:<服务id>、channel:<通道实例id>"),
  }),
  z.object({ action: z.literal("list") }),
  z.object({ action: z.literal("delete"), name: SecretName }),
]);

export function createSecretManageTool(vault: SecretsVault) {
  return defineTool({
    name: "sys_secret_manage",
    description: "管理任务凭据。新增和更新凭据建议直接使用 Web 管理后台。set 加密保存，list 仅列出元数据，delete 删除凭据。",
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
