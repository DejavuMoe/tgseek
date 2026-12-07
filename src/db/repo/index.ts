import type { Db } from "../client";
import { AclRepo } from "./acl";
import { ActionTokensRepo } from "./action-tokens";
import { JobsRepo } from "./jobs";
import { MemoriesRepo } from "./memories";
import { MessagesRepo } from "./messages";
import { PluginKvRepo } from "./plugin-kv";
import { PluginConfigsRepo } from "./plugins";
import { ProvidersRepo } from "./providers";
import { SecretsRepo } from "./secrets";
import { SettingsRepo } from "./settings";
import { StickersRepo } from "./stickers";
import { ChatSummariesRepo } from "./summaries";
import { TaskStatesRepo } from "./task-states";
import { UsageRepo } from "./usage";
import { VerificationsRepo } from "./verifications";

export interface Repos {
  db: Db;
  usage: UsageRepo;
  settings: SettingsRepo;
  providers: ProvidersRepo;
  acl: AclRepo;
  messages: MessagesRepo;
  memories: MemoriesRepo;
  verifications: VerificationsRepo;
  jobs: JobsRepo;
  stickers: StickersRepo;
  secrets: SecretsRepo;
  taskStates: TaskStatesRepo;
  summaries: ChatSummariesRepo;
  plugins: PluginConfigsRepo;
  pluginKv: PluginKvRepo;
  actionTokens: ActionTokensRepo;
}

export function createRepos(db: Db): Repos {
  return {
    db,
    usage: new UsageRepo(db),
    settings: new SettingsRepo(db),
    providers: new ProvidersRepo(db),
    acl: new AclRepo(db),
    messages: new MessagesRepo(db),
    memories: new MemoriesRepo(db),
    verifications: new VerificationsRepo(db),
    jobs: new JobsRepo(db),
    stickers: new StickersRepo(db),
    secrets: new SecretsRepo(db),
    taskStates: new TaskStatesRepo(db),
    summaries: new ChatSummariesRepo(db),
    plugins: new PluginConfigsRepo(db),
    pluginKv: new PluginKvRepo(db),
    actionTokens: new ActionTokensRepo(db),
  };
}
