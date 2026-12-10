import "dotenv/config";
import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createDbPool } from "./db/pool.js";
import { logger } from "./lib/logger.js";

const env = loadEnv();
const pool = createDbPool(env.DATABASE_URL);
const app = createApp({ pool, env, logger });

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
