import { definePlugin } from "@tgseek/sdk";
import { httpJsonWatch } from "./template";

export const httpJsonWatchPlugin = definePlugin({
  id: "http-json-watch",
  name: httpJsonWatch.title,
  description: httpJsonWatch.description,
  version: "1.0.0",
  risk: "elevated",
  defaultEnabled: true,
  templateIds: [httpJsonWatch.id],
  setup(api) { api.playbook(httpJsonWatch); },
});
