import type { Db } from "../client";
import { AclRepo } from "./acl";
import { JobsRepo } from "./jobs";
import { MemoriesRepo } from "./memories";
import { MessagesRepo } from "./messages";
import { ProvidersRepo } from "./providers";
import { SecretsRepo } from "./secrets";
import { SettingsRepo } from "./settings";
import { StickersRepo } from "./stickers";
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
  };
}
