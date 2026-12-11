import { Pool } from "pg";
import { runMigrations } from "../src/db/migrate.js";

const TEST_DB_NAME = "chat_with_doc_test";

function replaceDbName(connStr: string, dbName: string): string {
  const url = new URL(connStr);
  url.pathname = `/${dbName}`;
  return url.toString();
}

export async function setup(): Promise<void> {
  // Only provision test Postgres if running integration tests (unit-only invocations can skip if DB absent)
  const runUnitOnly = process.argv.some((arg) => arg.includes("tests/unit"));
  if (runUnitOnly) {
    return;
  }

  const baseMigratorUrl =
    process.env.TEST_MIGRATOR_DATABASE_URL ??
    replaceDbName(
      process.env.MIGRATOR_DATABASE_URL ??
        "postgres://app_migrator:change_me_migrator_pw@localhost:5432/postgres",
      "postgres"
    );

  const testMigratorUrl =
    process.env.TEST_MIGRATOR_DATABASE_URL ?? replaceDbName(baseMigratorUrl, TEST_DB_NAME);

  const adminPool = new Pool({ connectionString: replaceDbName(baseMigratorUrl, "postgres") });
  try {
    const exists = await adminPool.query<{ exists: number }>(
      "SELECT 1 AS exists FROM pg_database WHERE datname = $1",
      [TEST_DB_NAME]
    );
    if ((exists.rowCount ?? 0) === 0) {
      await adminPool.query(`CREATE DATABASE ${TEST_DB_NAME}`);
    }
  } finally {
    await adminPool.end();
  }

  await runMigrations({
    migratorDatabaseUrl: testMigratorUrl,
    appUserPassword: process.env.APP_USER_PASSWORD ?? "change_me_app_user_pw",
    embeddingDimensions: Number(process.env.EMBEDDING_DIMENSIONS ?? 768),
    syncAppUserRole: false
  });
}
