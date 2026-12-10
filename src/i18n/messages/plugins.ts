import { messages } from "../define";

/** The plugin runtime (`src/sdk/`): storage and the credentials a plugin request may use. */
export const plugins = messages(
  {
    "plugins.storage.readOnlyPreview": "试跑期间插件存储为只读。",
    "plugins.secrets.ownerOnly": "只有主人创建的任务可以使用凭据。",
    "plugins.secrets.vaultOff": "凭据保险箱还没有启用，无法使用凭据。",
    "plugins.secrets.denied": "凭据 {secret} 不存在，或没有授权给插件 {plugin}。请在管理后台的凭据保险箱里勾选它。",
  },
  {
    "plugins.storage.readOnlyPreview": "Plugin storage is read-only during a dry run.",
    "plugins.secrets.ownerOnly": "Only tasks the owner created can use credentials.",
    "plugins.secrets.vaultOff": "The secrets vault is not set up, so credentials cannot be used.",
    "plugins.secrets.denied": "Credential {secret} does not exist or is not granted to plugin {plugin}. Allow it in the secrets vault of the admin console.",
  },
);
