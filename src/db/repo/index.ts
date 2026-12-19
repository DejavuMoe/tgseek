import type { Db } from "../client";
import { AclRepo } from "./acl";
import { ActionTokensRepo } from "./action-tokens";
import { AdminAuthRepo, AdminSessionsRepo } from "./admin-auth";
import { ChannelInstancesRepo, OwnerIdentitiesRepo, PairingCodesRepo } from "./channels";
import { ConsolidationRunsRepo } from "./consolidation-runs";
import { DurableTasksRepo } from "./durable-tasks";
import { EpisodesRepo } from "./episodes";
import { GoalsRepo } from "./goals";
import { JobsRepo } from "./jobs";
import { KbRepo } from "./kb";
import { LearningEventsRepo } from "./learning-events";
import { LessonsRepo } from "./lessons";
import { McpServersRepo } from "./mcp-servers";
import { MediaSessionsRepo } from "./media-sessions";
import { MemoriesRepo } from "./memories";
import { MessagesRepo } from "./messages";
import { ModerationRepo } from "./moderation";
import { OutcomesRepo } from "./outcomes";
import { KbSourcesRepo } from "./kb-sources";
import { PluginKvRepo } from "./plugin-kv";
import { PluginScopesRepo } from "./plugin-scopes";
import { InstalledPluginsRepo } from "./plugins";
import { ProvidersRepo } from "./providers";
import { RemindersRepo } from "./reminders";
import { SandboxRunsRepo } from "./sandbox-runs";
import { SecretsRepo } from "./secrets";
import { SessionEventsRepo } from "./session-events";
import { SettingsRepo } from "./settings";
import { SkillDraftsRepo, SkillRevisionsRepo } from "./skill-evolution";
import { SkillsRepo } from "./skills";
import { ChatSummariesRepo } from "./summaries";
import { TaskStatesRepo } from "./task-states";
import { ToolAuditsRepo } from "./tool-audits";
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
  mediaSessions: MediaSessionsRepo;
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
  /** `turn_outcomes` and `turn_replies`: how every turn ended, the feedback it got and which message answered it. */
  outcomes: OutcomesRepo;
  /** `lessons`: what the agent learned about how to work, by reach. */
  lessons: LessonsRepo;
  /** `learning_events`: the ledger of every learned change (approve, reject, undo). */
  learningEvents: LearningEventsRepo;
  /** `goals` and `goal_runs`: persistent goals and their wakeup log. */
  goals: GoalsRepo;
  mcpServers: McpServersRepo;
  plugins: InstalledPluginsRepo;
  pluginKv: PluginKvRepo;
  /** `plugin_scopes`: the conversations where a plugin is switched on or off against its default. */
  pluginScopes: PluginScopesRepo;
  /** `kb_sources` and `kb_source_docs`: knowledge-base sources pulled through a plugin's importer. */
  kbSources: KbSourcesRepo;
  actionTokens: ActionTokensRepo;
  /** `reminders`: the notes members asked the bot to post back to them (`self_remind`). */
  reminders: RemindersRepo;
  /** `durable_tasks`: background tasks and sandbox jobs with their steps; interrupted ones after a restart (DT-1). */
  durableTasks: DurableTasksRepo;
  /** `sandbox_runs`: one bounded, redacted record per sandbox command, job and file sent (SB-8). */
  sandboxRuns: SandboxRunsRepo;
  /** `chat_configs.rules_json`, `moderation_actions` and `scheduled_deletions`: a group's rules and what they did (DU-92). */
  moderation: ModerationRepo;
  /** `tool_audits`: which tools each turn or run had, was offered and called, and why others were missing (DU-112). */
  toolAudits: ToolAuditsRepo;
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
    mediaSessions: new MediaSessionsRepo(db),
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
    outcomes: new OutcomesRepo(db),
    lessons: new LessonsRepo(db),
    learningEvents: new LearningEventsRepo(db),
    goals: new GoalsRepo(db),
    mcpServers: new McpServersRepo(db),
    plugins: new InstalledPluginsRepo(db),
    pluginKv: new PluginKvRepo(db),
    pluginScopes: new PluginScopesRepo(db),
    kbSources: new KbSourcesRepo(db),
    actionTokens: new ActionTokensRepo(db),
    reminders: new RemindersRepo(db),
    durableTasks: new DurableTasksRepo(db),
    sandboxRuns: new SandboxRunsRepo(db),
    moderation: new ModerationRepo(db),
    toolAudits: new ToolAuditsRepo(db),
  };
}
