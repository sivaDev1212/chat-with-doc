import rateLimit, { type RateLimitRequestHandler } from "express-rate-limit";

export interface RateLimitConfig {
  authMax?: number;
  apiMax?: number;
  windowMs?: number;
}

export function createRateLimiters(config: RateLimitConfig = {}): {
  authLimiter: RateLimitRequestHandler;
  apiLimiter: RateLimitRequestHandler;
} {
  const windowMs = config.windowMs ?? 15 * 60 * 1000;

  const authLimiter = rateLimit({
    windowMs,
    limit: config.authMax ?? 30,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many authentication requests, please try again later." }
  });

  const apiLimiter = rateLimit({
    windowMs,
    limit: config.apiMax ?? 120,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Rate limit exceeded, please slow down." }
  });

  return { authLimiter, apiLimiter };
}
