import type { Db } from "../client";
import { AclRepo } from "./acl";
import { ActionTokensRepo } from "./action-tokens";
import { AdminAuthRepo, AdminSessionsRepo } from "./admin-auth";
import { ChannelInstancesRepo, OwnerIdentitiesRepo, PairingCodesRepo } from "./channels";
import { ConsolidationRunsRepo } from "./consolidation-runs";
import { EpisodesRepo } from "./episodes";
import { GoalsRepo } from "./goals";
import { JobsRepo } from "./jobs";
import { KbRepo } from "./kb";
import { McpServersRepo } from "./mcp-servers";
import { MemoriesRepo } from "./memories";
import { MessagesRepo } from "./messages";
import { PluginKvRepo } from "./plugin-kv";
import { InstalledPluginsRepo } from "./plugins";
import { ProvidersRepo } from "./providers";
import { SecretsRepo } from "./secrets";
import { SessionEventsRepo } from "./session-events";
import { SettingsRepo } from "./settings";
import { SkillDraftsRepo, SkillRevisionsRepo } from "./skill-evolution";
import { SkillsRepo } from "./skills";
import { ChatSummariesRepo } from "./summaries";
import { TaskStatesRepo } from "./task-states";
import { TracesRepo } from "./traces";
import { UsageRepo } from "./usage";
import { VerificationsRepo } from "./verifications";

export interface Repos {
  db: Db;
  adminAuth: AdminAuthRepo;
  adminSessions: AdminSessionsRepo;
  channels: ChannelInstancesRepo;
  owners: OwnerIdentitiesRepo;
  pairingCodes: PairingCodesRepo;
  usage: UsageRepo;
  /** `kv_settings` and `chat_configs`. */
  settings: SettingsRepo;
  /** `providers`, `provider_models` and `model_slots`. */
  providers: ProvidersRepo;
  /** `acl_rules` and `known_users`. */
  acl: AclRepo;
  messages: MessagesRepo;
  /** `session_events`: the per-lane transcript of every turn (tool traces stay private to their lane). */
  sessionEvents: SessionEventsRepo;
  /** `episodes`: one summary record per finished stretch of work of a lane (private to its caller). */
  episodes: EpisodesRepo;
  memories: MemoriesRepo;
  /** `kb_documents`, `kb_chunks`, `kb_embeddings` and `kb_bindings`: the index derived from the knowledge-base files. */
  kb: KbRepo;
  summaries: ChatSummariesRepo;
  consolidationRuns: ConsolidationRunsRepo;
  verifications: VerificationsRepo;
  jobs: JobsRepo;
  /** `task_states` and `task_runs`. */
  taskStates: TaskStatesRepo;
  secrets: SecretsRepo;
  skills: SkillsRepo;
  /** `skill_revisions`: version history of every skill. */
  skillRevisions: SkillRevisionsRepo;
  /** `skill_drafts`: agent skill changes waiting for approval. */
  skillDrafts: SkillDraftsRepo;
  /** `agent_traces`: compact self-learning traces read by the reflection job. */
  traces: TracesRepo;
  /** `goals` and `goal_runs`: persistent goals and their wakeup log. */
  goals: GoalsRepo;
  mcpServers: McpServersRepo;
  plugins: InstalledPluginsRepo;
  pluginKv: PluginKvRepo;
  actionTokens: ActionTokensRepo;
}

export function createRepos(db: Db): Repos {
  return {
    db,
    adminAuth: new AdminAuthRepo(db),
    adminSessions: new AdminSessionsRepo(db),
    channels: new ChannelInstancesRepo(db),
    owners: new OwnerIdentitiesRepo(db),
    pairingCodes: new PairingCodesRepo(db),
    usage: new UsageRepo(db),
    settings: new SettingsRepo(db),
    providers: new ProvidersRepo(db),
    acl: new AclRepo(db),
    messages: new MessagesRepo(db),
    sessionEvents: new SessionEventsRepo(db),
    episodes: new EpisodesRepo(db),
    memories: new MemoriesRepo(db),
    kb: new KbRepo(db),
    summaries: new ChatSummariesRepo(db),
    consolidationRuns: new ConsolidationRunsRepo(db),
    verifications: new VerificationsRepo(db),
    jobs: new JobsRepo(db),
    taskStates: new TaskStatesRepo(db),
    secrets: new SecretsRepo(db),
    skills: new SkillsRepo(db),
    skillRevisions: new SkillRevisionsRepo(db),
    skillDrafts: new SkillDraftsRepo(db),
    traces: new TracesRepo(db),
    goals: new GoalsRepo(db),
    mcpServers: new McpServersRepo(db),
    plugins: new InstalledPluginsRepo(db),
    pluginKv: new PluginKvRepo(db),
    actionTokens: new ActionTokensRepo(db),
  };
}
