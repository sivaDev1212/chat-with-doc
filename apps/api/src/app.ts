import cookieParser from "cookie-parser";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import type { Logger } from "pino";
import type { AppEnv } from "./config/env.js";
import { asyncHandler } from "./lib/http.js";
import { extractSafeErrorInfo } from "./lib/safe-error.js";
import { createCsrfMiddleware } from "./middleware/csrf.js";
import { createRateLimiters, type RateLimitConfig } from "./middleware/rate-limit.js";
import { createRequireAuth } from "./middleware/require-auth.js";
import type { ModelProvider } from "./providers/model-provider.js";
import { createAuthRouter } from "./routes/auth.js";
import { createChatRouter } from "./routes/chat.js";
import { createDocumentsRouter } from "./routes/documents.js";

export interface AppDependencies {
  pool: Pool;
  env: AppEnv;
  logger: Logger;
  rateLimitConfig?: RateLimitConfig;
  modelProvider?: ModelProvider;
}

export function createApp({
  pool,
  env,
  logger,
  rateLimitConfig,
  modelProvider
}: AppDependencies): Express {
  const app = express();
  app.set("trust proxy", 1);

  app.use(express.json({ limit: "256kb" }));
  app.use(cookieParser());
  app.use(createCsrfMiddleware(env.ALLOWED_ORIGINS));

  const { authLimiter, apiLimiter } = createRateLimiters(rateLimitConfig);
  const requireAuth = createRequireAuth(pool);

  app.get(
    "/api/health",
    asyncHandler(async (_req, res) => {
      try {
        await pool.query("SELECT 1");
        res.status(200).json({ ok: true });
      } catch {
        res.status(503).json({ ok: false });
      }
    })
  );

  app.use("/api/auth", createAuthRouter(pool, env, requireAuth, authLimiter, apiLimiter));
  app.use("/api/documents", apiLimiter, createDocumentsRouter(pool, env, requireAuth));
  app.use("/api/chat", apiLimiter, createChatRouter(pool, requireAuth, modelProvider));

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const safe = extractSafeErrorInfo(err);
    logger.error(
      {
        method: req.method,
        path: req.path,
        errorClass: safe.errorClass,
        providerStatus: safe.providerStatus,
        sanitizedMessage: safe.sanitizedMessage
      },
      "Unhandled API error"
    );
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
