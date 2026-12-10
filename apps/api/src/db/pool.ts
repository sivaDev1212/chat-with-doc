import { Pool, type PoolClient } from "pg";
import { logger } from "../lib/logger.js";

export function createDbPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
  });
  pool.on("error", (err) => {
    logger.error({ errorName: err.name }, "Postgres pool idle client error");
  });
  return pool;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function withUserDb<T>(
  pool: Pool,
  ownerId: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  if (!UUID_RE.test(ownerId)) {
    throw new Error("Invalid ownerId UUID for RLS transaction");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [ownerId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors after failure
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function withSystemTx<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}
