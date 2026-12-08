import { WEB_ADMIN_PLUGIN_ID } from "./ids";
import { z } from "zod";
import { definePlugin } from "../kernel/plugin-manager";
import { WebAdminServer, type WebAdminDeps } from "../web-admin";

export type WebAdminRuntime = WebAdminDeps;

declare module "cordis" {
  interface Context {
    webAdminDeps: WebAdminDeps;
  }
}

export const webAdminPlugin = definePlugin({
  id: WEB_ADMIN_PLUGIN_ID,
  name: "管理后台",
  description: "内嵌的网页管理后台。",
  defaultEnabled: false,
  configSchema: z.strictObject({}),
  inject: ["appConfig", "webAdminDeps"],
  apply(ctx) {
    const server = new WebAdminServer(ctx.appConfig.adminWeb, ctx.webAdminDeps);
    ctx.effect(() => {
      server.start();
      // The listener closes now. A request disabling this plugin must finish its response.
      return () => { void server.stop(); };
    }, "web-admin:http");
  },
});
