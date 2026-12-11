import "dotenv/config";
import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createDbPool } from "./db/pool.js";
import { logger } from "./lib/logger.js";
import { GeminiModelProvider } from "./providers/gemini.js";

const env = loadEnv();
const pool = createDbPool(env.DATABASE_URL);
const modelProvider = env.GEMINI_API_KEY ? new GeminiModelProvider(env) : undefined;
if (!modelProvider) {
  logger.warn("GEMINI_API_KEY is not set; chat answering endpoint will return 503 until configured");
}

const app = createApp({ pool, env, logger, modelProvider });

const server = app.listen(env.API_PORT, () => {
  logger.info({ port: env.API_PORT }, "API server listening");
});

function shutdown(signal: string): void {
  logger.info({ signal }, "Shutting down API server");
  server.close(() => {
    void pool.end().then(() => process.exit(0));
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
