import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { loadEnv } from "../config/env.js";
import { logger } from "../lib/logger.js";

export interface MigrationOptions {
  migratorDatabaseUrl?: string;
  appUserPassword?: string;
  embeddingDimensions?: number;
  migrationsDir?: string;
  syncAppUserRole?: boolean;
}

export async function runMigrations(options: MigrationOptions = {}): Promise<void> {
  const env = loadEnv();
  const migratorUrl =
    options.migratorDatabaseUrl ?? env.MIGRATOR_DATABASE_URL ?? env.DATABASE_URL;
  const appUserPassword = options.appUserPassword ?? env.APP_USER_PASSWORD;
  const embeddingDimensions = options.embeddingDimensions ?? env.EMBEDDING_DIMENSIONS;
  const syncAppUserRole = options.syncAppUserRole ?? true;

  if (!Number.isInteger(embeddingDimensions) || embeddingDimensions <= 0) {
    throw new Error("EMBEDDING_DIMENSIONS must be a positive integer");
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const migrationsDir = options.migrationsDir ?? path.join(currentDir, "migrations");

  const pool = new Pool({ connectionString: migratorUrl });
  const client = await pool.connect();
  const MIGRATION_LOCK_ID = 72491032;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tmp_app_user_pw', $1, true)", [appUserPassword]);
    await client.query(
      `
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
          BEGIN
            EXECUTE format(
              'CREATE ROLE app_user LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT',
              current_setting('app.tmp_app_user_pw')
            );
          EXCEPTION
            WHEN duplicate_object THEN NULL;
          END;
        ELSIF $1::boolean THEN
          EXECUTE format(
            'ALTER ROLE app_user WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT',
            current_setting('app.tmp_app_user_pw')
          );
        END IF;
      END $$;
    `.replace("$1::boolean", syncAppUserRole ? "true" : "false")
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
      REVOKE ALL ON schema_migrations FROM PUBLIC;
    `);
    await client.query("COMMIT");

    const entries = await fs.readdir(migrationsDir);
    const sqlFiles = entries.filter((f) => f.endsWith(".sql")).sort();

    for (const file of sqlFiles) {
      const existing = await client.query<{ filename: string }>(
        "SELECT filename FROM schema_migrations WHERE filename = $1",
        [file]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        continue;
      }

      const rawSql = await fs.readFile(path.join(migrationsDir, file), "utf8");
      const renderedSql = rawSql.replaceAll(
        "__EMBEDDING_DIMENSIONS__",
        String(embeddingDimensions)
      );

      await client.query("BEGIN");
      await client.query(renderedSql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      logger.info({ migration: file }, "Applied database migration");
    }
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch(() => undefined);
    client.release();
    await pool.end();
  }
}

const isCli =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("migrate.ts") || process.argv[1].endsWith("migrate.js"));

if (isCli) {
  runMigrations()
    .then(() => {
      logger.info("All database migrations complete");
      process.exit(0);
    })
    .catch((err: unknown) => {
      logger.error({ err }, "Database migration failed");
      process.exit(1);
    });
}
