import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { createKernel, PluginManager } from "../src/kernel";
import { PluginWebhookRegistry } from "../src/plugins/webhooks";
import { effectiveRisk, minimumRisk, normalizePermissions } from "../src/plugins/permissions";
import { PlaybookRegistry } from "../src/playbooks";
import { definePlugin, PluginPermissionError, PluginToolError } from "../src/sdk";
import { toPluginDefinition } from "../src/sdk/runtime";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { WebAdminServer } from "../src/web-admin";
import { silentLog, TEST_KEYS } from "./helpers";

function createTestHarness() {
  const db = openDatabase(":memory:");
  migrate(db);
  const repos = createRepos(db);
  const pluginWebhooks = new PluginWebhookRegistry();
  const sentMarkdown: Array<{ scopeKey: string; markdown: string }> = [];
  const emittedWebhooks: Array<{ tag: string; context: string }> = [];

  const kernel = createKernel({
    db,
    repos,
    appConfig: {
      dataDir: "/tmp/tgseek-test",
      dbPath: ":memory:",
      timeZone: "UTC",
      adminWeb: { bind: "127.0.0.1", port: 0, trustProxyBind: false },
    },
    tools: createToolExecutor(silentLog),
    tasks: new TaskTracker(),
    log: silentLog,
    playbooks: new PlaybookRegistry(),
    secrets: { configured: false, resolveForPlugin: () => { throw new Error("none"); } } as never,
    http: {} as never,
    pluginWebhooks,
    actionPort: {
      sendRichMarkdown: async (scopeKey: string, markdown: string) => {
        sentMarkdown.push({ scopeKey, markdown });
        return ["msg-1"];
      },
    },
    goals: {
      onWebhook: (tag: string, context: string) => {
        emittedWebhooks.push({ tag, context });
        return 2;
      },
    },
  }, silentLog);

  const server = new WebAdminServer(
    { bind: "127.0.0.1", port: 0, trustProxyBind: false },
    {
      repos,
      owners: { isOwner: () => false },
      llm: {
        probe: async () => ({ providerId: "p", modelId: "m", ok: true, steps: [] }),
        clearCooldown: () => 0,
        cooldowns: () => [],
      },
      jobs: { runNow: () => true, setEnabled: async () => null, nextRun: () => null },
      playbooks: new PlaybookRegistry(),
      secrets: { configured: false, list: () => [], set: () => ({} as never), delete: () => false },
      pluginWebhooks,
    },
    { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS },
  );

  return { db, kernel, pluginWebhooks, server, sentMarkdown, emittedWebhooks };
}

describe("plugin inbound webhooks, goal emission and notifications", () => {
  test("permissions.automation accepts webhook & notify and raises minimumRisk to standard", () => {
    const perms = normalizePermissions({ automation: ["webhook", "notify"] });
    expect(perms.automation).toEqual(["notify", "webhook"]);
    expect(minimumRisk(perms)).toBe("standard");
    expect(effectiveRisk({ risk: "safe", permissions: perms })).toBe("standard");
  });

  test("enforces webhook and notify permissions", async () => {
    const { db, kernel } = createTestHarness();
    try {
      let webhookErr: unknown;
      let goalErr: unknown;
      let notifyErr: unknown;

      const plugin = definePlugin({
        id: "no-perms",
        name: "No Perms",
        description: "Tests permission refusal",
        version: "1.0.0",
        permissions: {},
        async setup(api) {
          try { api.webhook(() => new Response("ok")); } catch (err) { webhookErr = err; }
          try { api.goals.emitWebhook("t", "c"); } catch (err) { goalErr = err; }
          try { await api.notify.sendMarkdown("tg:chat:1", "hi"); } catch (err) { notifyErr = err; }
        },
      });

      const manager = new PluginManager(kernel, [toPluginDefinition(plugin)], silentLog);
      await manager.enable("no-perms");

      expect(webhookErr).toBeInstanceOf(PluginPermissionError);
      expect(goalErr).toBeInstanceOf(PluginPermissionError);
      expect(notifyErr).toBeInstanceOf(PluginPermissionError);
      await manager.disposeAll();
    } finally {
      db.close();
    }
  });

  test("routes /webhooks/plugin/<id>[/<sub-path>], emits goals, sends markdown and unregisters on disable", async () => {
    const { db, kernel, server, sentMarkdown, emittedWebhooks } = createTestHarness();
    try {
      let seenPath = "";
      let invalidScopeErr: unknown;
      const plugin = definePlugin({
        id: "hook-demo",
        name: "Hook Demo",
        description: "Demo webhook plugin",
        version: "1.0.0",
        risk: "standard",
        permissions: { automation: ["webhook", "notify"] },
        setup(api) {
          seenPath = api.webhookPath;
          api.webhook(async (req) => {
            const url = new URL(req.url);
            const sub = url.pathname.slice(api.webhookPath.length);
            if (sub === "/bad-scope") {
              try { await api.notify.sendMarkdown("not-a-scope", "x"); } catch (err) { invalidScopeErr = err; }
              return Response.json({ ok: false }, { status: 400 });
            }
            const body = await req.text();
            const woken = api.goals.emitWebhook("stock-alert", body);
            const notified = await api.notify.sendMarkdown("tg-main:chat:-1001", `**Alert**: ${body}`);
            return Response.json({ ok: true, sub, woken, notified });
          });
        },
      });

      const manager = new PluginManager(kernel, [toPluginDefinition(plugin)], silentLog);
      await manager.enable("hook-demo");
      expect(seenPath).toBe("/webhooks/plugin/hook-demo");

      // POST with sub-path works without admin session
      const postUrl = new URL("http://127.0.0.1/webhooks/plugin/hook-demo/dmit");
      const postRes = await server.respond(
        new Request(postUrl.href, { method: "POST", body: "LAX.Pro in stock", headers: { "content-length": "16" } }),
        postUrl,
        "127.0.0.1",
      );
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ ok: true, sub: "/dmit", woken: 2, notified: true });
      expect(emittedWebhooks).toEqual([{ tag: "stock-alert", context: "LAX.Pro in stock" }]);
      expect(sentMarkdown).toEqual([{ scopeKey: "tg-main:chat:-1001", markdown: "**Alert**: LAX.Pro in stock" }]);

      // Invalid scopeKey rejected by PluginToolError
      const badScopeUrl = new URL("http://127.0.0.1/webhooks/plugin/hook-demo/bad-scope");
      await server.respond(new Request(badScopeUrl.href, { method: "POST", headers: { "content-length": "0" } }), badScopeUrl, "127.0.0.1");
      expect(invalidScopeErr).toBeInstanceOf(PluginToolError);

      // Unsupported HTTP method returns 405
      const delRes = await server.respond(new Request(postUrl.href, { method: "DELETE" }), postUrl, "127.0.0.1");
      expect(delRes.status).toBe(405);

      // Unknown plugin returns 404
      const missingUrl = new URL("http://127.0.0.1/webhooks/plugin/unknown-plugin/test");
      const missingRes = await server.respond(new Request(missingUrl.href, { method: "POST", headers: { "content-length": "0" } }), missingUrl, "127.0.0.1");
      expect(missingRes.status).toBe(404);

      // Oversized body > 1 MiB returns 413
      const bigRes = await server.respond(
        new Request(postUrl.href, { method: "POST", headers: { "content-length": String(2 * 1024 * 1024) } }),
        postUrl,
        "127.0.0.1",
      );
      expect(bigRes.status).toBe(413);

      // Disabling unregisters the handler
      await manager.disable("hook-demo");
      const afterDisable = await server.respond(
        new Request(postUrl.href, { method: "POST", body: "x", headers: { "content-length": "1" } }),
        postUrl,
        "127.0.0.1",
      );
      expect(afterDisable.status).toBe(404);

      await manager.disposeAll();
    } finally {
      db.close();
    }
  });
});
