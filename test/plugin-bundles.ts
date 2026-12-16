/**
 * Plugin bundles for tests: ES modules exactly as `bun build --external
 * @tgseek/sdk --external cordis --external zod` leaves them, plus the manifest
 * that describes each one.
 */
import type { PluginCategory, PluginPermissions, PluginRisk } from "../src/sdk";

export interface BundleSpec {
  id?: string;
  version?: string;
  risk?: PluginRisk;
  category?: PluginCategory;
  permissions?: Partial<PluginPermissions>;
  minCoreVersion?: string;
  kind?: "plugin" | "template" | "skill";
  /** Statements at the top of the module, after the host imports. */
  head?: string;
  /** Body of `setup(api)`; `seen` and `VERSION` are in scope. */
  setup?: string;
  /** Leaves `risk`, `category` and `permissions` out of the code, so only the manifest states them. */
  undeclared?: boolean;
  /** Overrides what the code declares, to disagree with the manifest. */
  declared?: { version?: string; risk?: PluginRisk; permissions?: Partial<PluginPermissions> };
  /** Further manifest fields, such as `names` and `descriptions`. */
  manifestExtra?: Record<string, unknown>;
}

const EMPTY: PluginPermissions = { channel: [], tools: [], storage: [], network: [], secrets: [], automation: [] };

export const fullPermissions = (partial: Partial<PluginPermissions> = {}): PluginPermissions => ({ ...EMPTY, ...partial });

export const sha256Of = (bytes: Uint8Array | string): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** `manifest.json` of the plugin a spec describes. */
export function manifestOf(spec: BundleSpec = {}): Record<string, unknown> {
  const id = spec.id ?? "demo";
  return {
    schemaVersion: 2,
    id,
    kind: spec.kind ?? "plugin",
    version: spec.version ?? "1.0.0",
    minCoreVersion: spec.minCoreVersion ?? "0.4.0",
    risk: spec.risk ?? "safe",
    category: spec.category ?? "utility",
    name: `Plugin ${id}`,
    description: `Test plugin ${id}.`,
    author: "tests",
    entry: "index.ts",
    permissions: fullPermissions(spec.permissions),
    ...spec.manifestExtra,
  };
}

/** Source of the bundle: it imports the three host modules and exports what it saw of them. */
export function bundleSource(spec: BundleSpec = {}): string {
  const manifest = manifestOf(spec);
  const declared = spec.undeclared ? {} : {
    risk: spec.declared?.risk ?? manifest.risk,
    category: manifest.category,
    permissions: spec.declared?.permissions ?? spec.permissions ?? {},
  };
  const fields = { id: manifest.id, name: manifest.name, description: manifest.description, version: spec.declared?.version ?? manifest.version, ...declared };
  return `import { Context } from "cordis";
import { z as hostZod } from "zod";
import * as sdk from "@tgseek/sdk";
import { defineChannelDriver, definePlugin, defineTool, z } from "@tgseek/sdk";

const VERSION = ${JSON.stringify(manifest.version)};
/** What this module instance saw: the host's classes, and everything its plugin did. */
export const seen = { Context, hostZod, z, sdk, events: [] };
${spec.head ?? ""}
export default definePlugin({
  ...${JSON.stringify(fields)},
  configSchema: z.object({ label: z.string().max(40).default("demo") }),
  async setup(api) {
    seen.api = api;
    seen.events.push("setup:" + VERSION + ":" + api.config.label);
    api.onDispose(() => seen.events.push("dispose:" + VERSION));
${spec.setup ?? ""}
  },
});
`;
}

export interface TestPackage {
  manifest: Record<string, unknown>;
  bundle: Uint8Array<ArrayBuffer>;
  sha256: string;
  source: string;
}

export function pluginPackage(spec: BundleSpec = {}): TestPackage {
  const source = bundleSource(spec);
  const bundle = new TextEncoder().encode(source);
  return { manifest: manifestOf(spec), bundle, sha256: sha256Of(bundle), source };
}

/** A tool that reports which version of the plugin answered. */
export const VERSION_TOOL = `
    api.tool(defineTool({
      name: "demo_version", description: "Reports the running plugin version.", schema: z.object({}), anyOf: ["chat"],
      async execute() { return { version: VERSION, label: api.config.label }; },
    }));`;

/** A loopback channel driver: every instance records what the host does with it. */
export const ECHO_DRIVER = `
    api.channel(defineChannelDriver({
      platform: "echo",
      name: "Echo",
      description: "Loopback channel.",
      capabilities: {
        richFormat: "plain", maxMessageLength: 1000, supportsThreads: false, supportsEdit: true, supportsDelete: false,
        supportsFiles: false, supportsTyping: false, supportsButtons: true, supportsModeration: false,
      },
      instanceConfigSchema: z.object({ greeting: z.string().min(1).default("hello") }),
      createInstance(instance) {
        seen.instance = instance;
        const id = instance.instanceId;
        return {
          async start(sink) { seen.sink = sink; seen.events.push("start:" + id + ":" + instance.config.greeting); },
          async stop() { seen.events.push("stop:" + id); },
          async handleWebhook(req) { return new Response("hook:" + id + ":" + (await req.text())); },
          handleWebSocketUpgrade(req) {
            if (new URL(req.url).searchParams.get("key") !== "open") return null;
            return {
              open(socket) { socket.send("welcome:" + id); },
              message(socket, data) { socket.send("echo:" + data); if (data === "bye") socket.close(1000, "done"); },
            };
          },
          port: {
            identity: { platform: "echo", id: "bot-" + id, name: "Echo" },
            async send(chatId, message) { seen.events.push("send:" + chatId); return "m1"; },
            async edit() {},
          },
          interactionPort: { async answerAction() {} },
        };
      },
    }));`;
