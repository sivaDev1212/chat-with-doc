import { loadEnv, type AppEnv } from "../../src/config/env.js";

const TEST_DB_NAME = "chat_with_doc_test";

function withTestDb(connStr: string): string {
  const url = new URL(connStr);
  url.pathname = `/${TEST_DB_NAME}`;
  return url.toString();
}

export function getTestEnv(overrides: Record<string, string | undefined> = {}): AppEnv {
  const defaultAppUserUrl = withTestDb(
    process.env.TEST_DATABASE_URL ??
      process.env.DATABASE_URL ??
      "postgres://app_user:change_me_app_user_pw@localhost:5432/chat_with_doc_test"
  );
  const defaultMigratorUrl = withTestDb(
    process.env.TEST_MIGRATOR_DATABASE_URL ??
      process.env.MIGRATOR_DATABASE_URL ??
      "postgres://app_migrator:change_me_migrator_pw@localhost:5432/chat_with_doc_test"
  );

  return loadEnv({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: defaultAppUserUrl,
    MIGRATOR_DATABASE_URL: defaultMigratorUrl,
    ALLOWED_ORIGINS: "http://localhost:3000",
    LOG_LEVEL: "silent",
    ...overrides
  });
}
