export { channelConsumer, pluginConsumer, SecretsVault, SecretVaultError, type SecretsVaultOptions } from "./vault";
export { KeyfileError, KEY_FILE_NAME, bindMasterKey, loadOrCreateMasterKey, openValue, sealValue, type MasterKeys } from "./keyfile";
export type { SecretMetadata } from "../db/repo/secrets";
