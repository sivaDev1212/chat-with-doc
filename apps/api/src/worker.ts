import "dotenv/config";
import { loadEnv } from "./config/env.js";
import { createDbPool, withUserDb } from "./db/pool.js";
import { logger } from "./lib/logger.js";
import { GeminiModelProvider } from "./providers/gemini.js";
import type { ModelProvider } from "./providers/model-provider.js";
import { type ClaimedIngestionJob, processIngestionJob } from "./services/ingestion.js";

const env = loadEnv();
const pool = createDbPool(env.DATABASE_URL);

let provider: ModelProvider | null = null;
if (env.GEMINI_API_KEY) {
  provider = new GeminiModelProvider(env);
} else {
  logger.warn("GEMINI_API_KEY is not set; worker cannot process PDF or embedding jobs until configured");
}

let running = true;

async function renewLease(job: ClaimedIngestionJob): Promise<void> {
  await withUserDb(pool, job.owner_id, async (client) => {
    await client.query(
      `UPDATE ingestion_jobs
       SET lease_expires_at = now() + interval '120 seconds', updated_at = now()
       WHERE owner_id = $1 AND id = $2 AND status = 'processing'`,
      [job.owner_id, job.job_id]
    );
  });
}

async function pollOnce(): Promise<boolean> {
  if (!provider) {
    return false;
  }

  await pool.query("SELECT reclaim_stale_ingestion_jobs()");
  const claimed = await pool.query<ClaimedIngestionJob>(
    "SELECT job_id, owner_id, document_id, version_id, attempts, max_attempts FROM claim_next_ingestion_job($1)",
    [120]
  );
  const job = claimed.rows[0];
  if (!job) {
    return false;
  }

  const heartbeat = setInterval(() => {
    void renewLease(job).catch((err: unknown) => {
      logger.warn(
        { jobId: job.job_id, errorName: err instanceof Error ? err.name : "UnknownError" },
        "Failed to renew worker lease"
      );
    });
  }, 30_000);

  try {
    await processIngestionJob(pool, provider, env, job);
  } finally {
    clearInterval(heartbeat);
  }

  return true;
}

async function main(): Promise<void> {
  logger.info(
    {
      hasApiKey: Boolean(env.GEMINI_API_KEY),
      transcribeModel: env.GEMINI_TRANSCRIBE_MODEL,
      embedModel: env.GEMINI_EMBED_MODEL
    },
    "Ingestion worker started"
  );
  while (running) {
    try {
      const processed = await pollOnce();
      if (!processed) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } catch (err) {
      logger.error(
        { errorName: err instanceof Error ? err.name : "UnknownError" },
        "Worker poll error"
      );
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
