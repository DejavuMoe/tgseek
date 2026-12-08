import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import pkg from "../package.json" with { type: "json" };
import { APP_VERSION, ConfigError, DB_FILE_NAME, loadConfig, seedDefaults } from "../src/config";
import { freshRepos } from "./helpers";

const DEFAULTS = {
  timeZone: "Asia/Shanghai",
  dataDir: "/data",
  dbPath: join("/data", "tgseek.sqlite"),
  adminWeb: { bind: "0.0.0.0", port: 8787, trustProxyBind: true },
};

describe("environment configuration", () => {
  test("an empty environment is a complete configuration", () => {
    expect(loadConfig({})).toEqual(DEFAULTS);
    expect(DB_FILE_NAME).toBe("tgseek.sqlite");
    // Blank values (a `KEY=` line in an env file) mean "use the default".
    expect(loadConfig({ TZ: "", ADMIN_WEB_BIND: " ", ADMIN_WEB_PORT: "", ADMIN_WEB_TRUST_PROXY_BIND: "", DATA_DIR: "" })).toEqual(DEFAULTS);
  });

  test("the five variables are read and validated", () => {
    const config = loadConfig({
      TZ: "Europe/Berlin", ADMIN_WEB_BIND: "127.0.0.1", ADMIN_WEB_PORT: "9000", ADMIN_WEB_TRUST_PROXY_BIND: "false", DATA_DIR: "/srv/tgseek",
    });
    expect(config).toEqual({
      timeZone: "Europe/Berlin",
      dataDir: "/srv/tgseek",
      dbPath: join("/srv/tgseek", "tgseek.sqlite"),
      adminWeb: { bind: "127.0.0.1", port: 9000, trustProxyBind: false },
    });
    for (const off of ["false", "0", "off", "no"]) expect(loadConfig({ ADMIN_WEB_TRUST_PROXY_BIND: off }).adminWeb.trustProxyBind).toBe(false);
    for (const on of ["true", "1", "on", "yes"]) expect(loadConfig({ ADMIN_WEB_TRUST_PROXY_BIND: on }).adminWeb.trustProxyBind).toBe(true);
    expect(loadConfig({ ADMIN_WEB_PORT: "0" }).adminWeb.port).toBe(0);
  });

  test("invalid values name the variable", () => {
    for (const [name, value] of [
      ["TZ", "Mars/Olympus_Mons"],
      ["ADMIN_WEB_PORT", "65536"],
      ["ADMIN_WEB_PORT", "-1"],
      ["ADMIN_WEB_PORT", "http"],
      ["ADMIN_WEB_TRUST_PROXY_BIND", "maybe"],
    ] as const) {
      expect(() => loadConfig({ [name]: value })).toThrow(ConfigError);
      expect(() => loadConfig({ [name]: value })).toThrow(name);
    }
  });

  test("v0.3.x variables are ignored: nothing but the five reaches the configuration", () => {
    const legacy = {
      TG_BOT_TOKEN: "123456:legacy-bot-token-value-abcdefghijklmn",
      OWNER_TG_ID: "42",
      TG_API_ROOT: "https://tg.example",
      LLM_BASE_URL: "https://llm.example/v1",
      LLM_API_KEY: "sk-legacy-llm-key",
      LLM_MODEL: "legacy-model",
      SECRET_ENCRYPTION_KEY: "legacy-secret-encryption-key-0123456789",
      ADMIN_WEB_ENABLED: "false",
      ADMIN_WEB_AUTH_TOKEN: "legacy-admin-token",
      ADMIN_WEB_PASSWORD_HASH: "$argon2id$legacy",
      WEB_PROXY: "socks5://127.0.0.1:1080",
      WEB_DIRECT_ACCESS: "all",
      LOG_LEVEL: "debug",
      RATE_LIMIT_CHAT_PER_MIN: "1",
      TGSEEK_ALLOW_DANGEROUS_PLUGINS: "true",
      // Not even a malformed legacy value can stop the start.
      OWNER_TG_ID_LIST: "not,a,number",
    };
    const config = loadConfig(legacy);
    expect(config).toEqual(DEFAULTS);
    const text = JSON.stringify(config);
    for (const value of Object.values(legacy).filter((v) => v.length > 8)) expect(text).not.toContain(value);
    // The console cannot be switched off any more: there is no flag to carry.
    expect(Object.keys(config.adminWeb).sort()).toEqual(["bind", "port", "trustProxyBind"]);
    expect(Object.keys(config).sort()).toEqual(["adminWeb", "dataDir", "dbPath", "timeZone"]);
  });

  test("seeded defaults need no operator input and leave channels and providers empty", () => {
    const repos = freshRepos({ owner: false });
    using _db = repos.db;
    seedDefaults(repos);
    const session = repos.settings.get("guard_session_uuid");
    // The persona needs no seed: missing layers fall back to the defaults.
    expect(repos.settings.get("agent_persona")).toBeNull();
    expect(session).toBeTruthy();
    seedDefaults(repos);
    expect(repos.settings.get("guard_session_uuid")).toBe(session);
    expect(repos.channels.count()).toBe(0);
    expect(repos.providers.count()).toBe(0);
    expect(repos.owners.list()).toEqual([]);
  });
});

describe("runtime dependency whitelist", () => {
  test("production dependencies are zod, croner and cordis", () => {
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["cordis", "croner", "zod"]);
    expect(APP_VERSION).toBe(`v${pkg.version}`);
  });

  test("the Telegram-only layer is gone from the core", async () => {
    const root = new URL("../", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    expect(existsSync(root + "src/bot")).toBe(false);
    expect(existsSync(root + "src/plugins/channel-telegram.ts")).toBe(false);
    let files = 0;
    for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: root + "src" })) {
      if (file.endsWith("assets.generated.ts")) continue;
      files++;
      const source = await Bun.file(root + "src/" + file).text();
      expect(source, file).not.toMatch(/from\s+["'](?:grammy|@grammyjs\/[^"']+)["']/);
      expect(source, file).not.toMatch(/\bOWNER_TG_ID\b|\bTG_BOT_TOKEN\b|\bSECRET_ENCRYPTION_KEY\b/);
    }
    expect(files).toBeGreaterThan(50);
  });
});
