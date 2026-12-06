import { Database } from "bun:sqlite";

export type Db = Database;

const PRAGMAS = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = NORMAL;",
  "PRAGMA busy_timeout = 5000;",
  "PRAGMA foreign_keys = ON;",
  "PRAGMA temp_store = MEMORY;",
];

/**
 * Opens (creating if needed) the SQLite database and applies the mandatory
 * PRAGMAs (§4.1). `strict: true` lets named parameters be bound without the
 * `$` prefix and makes missing bindings an error instead of a silent NULL.
 */
export function openDatabase(file: string): Db {
  const db = new Database(file, { create: true, strict: true });
  for (const pragma of PRAGMAS) db.run(pragma);
  return db;
}

/** Folds the WAL back into the main file and closes the handle (graceful shutdown). */
export function closeDatabase(db: Db): void {
  try {
    db.run("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }
}
