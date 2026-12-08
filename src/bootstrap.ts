/**
 * Startup steps that do not need the network: opening the database, loading
 * the master key file and preparing the admin account. They are separate from
 * `index.ts` so `--reset-admin`, `--healthcheck` and the tests share them.
 */
import { mkdirSync } from "node:fs";
import { type AppConfig, seedDefaults } from "./config";
import { closeDatabase, openDatabase, type Db } from "./db/client";
import { migrate } from "./db/migrations";
import { createRepos, type Repos } from "./db/repo";
import { type Logger, registerSecret } from "./logger";
import { bindMasterKey, loadOrCreateMasterKey, type MasterKeys } from "./secrets/keyfile";
import { ensureAdminBootstrap, formatSetupBanner, resetAdmin } from "./web-admin/auth";

export interface Storage {
  db: Db;
  repos: Repos;
  schema: { from: number; to: number };
}

/** Creates `DATA_DIR` if needed, opens the database, migrates it and seeds the defaults. */
export function openStorage(config: Pick<AppConfig, "dataDir" | "dbPath">): Storage {
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDatabase(config.dbPath);
  try {
    const schema = migrate(db);
    const repos = createRepos(db);
    seedDefaults(repos);
    return { db, repos, schema };
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * Loads `<DATA_DIR>/.secret_key`, creating it on a fresh install. A database
 * that already holds encrypted rows never gets a new key: a missing, damaged
 * or foreign key file stops the start instead.
 */
export function loadMasterKeys(config: Pick<AppConfig, "dataDir">, repos: Pick<Repos, "secrets" | "adminAuth" | "settings">, log?: Logger): MasterKeys {
  const hasEncryptedData = repos.secrets.list().length > 0 || repos.adminAuth.hasEncryptedSecret();
  const { keys } = loadOrCreateMasterKey(config.dataDir, { hasEncryptedData, log });
  bindMasterKey(repos.settings, keys, hasEncryptedData);
  return keys;
}

export type BannerSink = (text: string) => void;

/** Writes straight to stdout: the banner must not pass through the redacting JSON logger. */
export const stdoutBanner: BannerSink = (text) => {
  process.stdout.write(text);
};

/**
 * First boot only: creates the one-time `ADMIN_AUTH_TOKEN`, stores its hash
 * and prints the banner once. Every later start finds the `admin_auth` row and
 * prints nothing. Returns whether the banner was printed.
 */
export function announceFirstBoot(repos: Pick<Repos, "adminAuth">, port: number, write: BannerSink = stdoutBanner): boolean {
  const token = ensureAdminBootstrap(repos.adminAuth);
  if (token === null) return false;
  write(formatSetupBanner(token, port, "first-boot"));
  // From here on the token is a secret like any other: logs never echo it.
  registerSecret(token);
  return true;
}

/**
 * `--reset-admin`: replaces the admin account with a fresh setup token and
 * signs every session out. Stored secrets, channels and chat data are kept.
 * A running instance picks the change up at once (it reads the same database).
 */
export function runResetAdmin(config: Pick<AppConfig, "dataDir" | "dbPath" | "adminWeb">, write: BannerSink = stdoutBanner): void {
  const { db, repos } = openStorage(config);
  try {
    const token = resetAdmin(repos);
    write(formatSetupBanner(token, config.adminWeb.port, "reset"));
  } finally {
    closeDatabase(db);
  }
}

/** Where `--healthcheck` probes: the loopback address unless the console is bound to one specific address. */
export function healthcheckUrl(adminWeb: Pick<AppConfig["adminWeb"], "bind" | "port">): string {
  const { bind, port } = adminWeb;
  const wildcard = bind === "0.0.0.0" || bind === "::" || bind === "" || bind.toLowerCase() === "localhost";
  const host = wildcard ? "127.0.0.1" : bind.includes(":") ? `[${bind}]` : bind;
  return `http://${host}:${port}/api/healthz`;
}

/** True when the Web Admin Console answers its liveness endpoint. */
export async function probeHealth(url: string, timeoutMs = 3_000, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: unknown };
    return body.ok === true;
  } catch {
    return false;
  }
}
