import "dotenv/config";
import { loadEnv } from "./config/env.js";
import { createDbPool } from "./db/pool.js";
import { logger } from "./lib/logger.js";

interface ClaimedJob {
  job_id: string;
  owner_id: string;
  document_id: string;
  version_id: string;
  attempts: number;
  max_attempts: number;
}

const env = loadEnv();
const pool = createDbPool(env.DATABASE_URL);

let running = true;

async function pollOnce(): Promise<boolean> {
  await pool.query("SELECT reclaim_stale_ingestion_jobs()");
  const claimed = await pool.query<ClaimedJob>(
    "SELECT job_id, owner_id, document_id, version_id, attempts, max_attempts FROM claim_next_ingestion_job($1)",
    [120]
  );
  const job = claimed.rows[0];
  if (!job) {
    return false;
  }

  logger.info({ jobId: job.job_id, versionId: job.version_id }, "Claimed job (Phase 1 worker stub)");
  return true;
}

async function main(): Promise<void> {
  logger.info("Ingestion worker started");
  while (running) {
    try {
      const processed = await pollOnce();
      if (!processed) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } catch (err) {
      logger.error({ errorName: err instanceof Error ? err.name : "UnknownError" }, "Worker poll error");
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

function shutdown(signal: string): void {
  logger.info({ signal }, "Shutting down worker");
  running = false;
  void pool.end().then(() => process.exit(0));
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

void main();
