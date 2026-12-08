import { definePlugin } from "@tgseek/sdk";
import { githubSecurityWatch } from "./template";

export const githubWatchPlugin = definePlugin({
  id: "github-watch",
  name: githubSecurityWatch.title,
  description: githubSecurityWatch.description,
  version: "1.0.0",
  risk: "elevated",
  defaultEnabled: true,
  templateIds: [githubSecurityWatch.id],
  setup(api) { api.playbook(githubSecurityWatch); },
});
