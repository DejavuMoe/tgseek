import { githubWatchPlugin } from "../examples/plugins/github-watch";
import { httpJsonWatchPlugin } from "../examples/plugins/http-json-watch";
import { loadConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import { createKernel, PluginManager } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { toPluginDefinition } from "../src/sdk/runtime";
import { SecretsVault } from "../src/secrets";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { OWNER_ID, silentLog } from "./helpers";

/** The two watch plugins as an operator who switched them on has them: `startDefaults()` mounts both. */
export const watchDefinitions = () =>
  [githubWatchPlugin, httpJsonWatchPlugin].map((plugin) => ({ ...toPluginDefinition(plugin), defaultEnabled: true }));

export function watchManager(repos: Repos, playbooks: PlaybookRegistry, secrets = new SecretsVault(repos.secrets), http = new ReadOnlyHttpClient()) {
  const appConfig = loadConfig({ TG_BOT_TOKEN: "123456:" + "x".repeat(30), OWNER_TG_ID: String(OWNER_ID) });
  return new PluginManager(createKernel({ playbooks, repos, secrets, http, tasks: new TaskTracker(), tools: createToolExecutor(silentLog),
    appConfig, log: silentLog }, silentLog), watchDefinitions(), silentLog);
}
