import { Router, type RequestHandler } from "express";
import type { Pool } from "pg";
import { LoginRequestSchema, SignupRequestSchema } from "@chat-with-doc/shared";
import {
  clearSessionCookie,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  setSessionCookie,
  verifyDummyPassword,
  verifyPassword
} from "../lib/auth.js";
import { withUserDb } from "../db/pool.js";
import { asyncHandler } from "../lib/http.js";
import type { AppEnv } from "../config/env.js";

interface RegisteredRow {
  user_id: string;
  email: string;
  created_at: Date;
}

interface LoginRow {
  user_id: string;
  email: string;
  password_hash: string;
  created_at: Date;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "23505"
  );
}

export function createAuthRouter(
  pool: Pool,
  env: AppEnv,
  requireAuth: RequestHandler,
  authLimiter: RequestHandler,
  apiLimiter: RequestHandler
): Router {
  const router = Router();

  router.post(
    "/signup",
    authLimiter,
    asyncHandler(async (req, res) => {
      const parsed = SignupRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? "Invalid signup input"
        });
        return;
      }

      const passwordHash = await hashPassword(parsed.data.password);
      let userRow: RegisteredRow | undefined;
      try {
        const result = await pool.query<RegisteredRow>(
          "SELECT user_id, email, created_at FROM auth_register_user($1, $2)",
          [parsed.data.email, passwordHash]
        );
        userRow = result.rows[0];
      } catch (err) {
        if (isUniqueViolation(err)) {
          res.status(409).json({ error: "An account with this email already exists" });
          return;
        }
        throw err;
      }

      if (!userRow) {
        throw new Error("Failed to register user");
      }

      const token = generateSessionToken();
      const tokenHash = hashSessionToken(token);
      const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000);

      await pool.query("SELECT auth_create_session($1, $2, $3)", [
        userRow.user_id,
        tokenHash,
        expiresAt
      ]);

      setSessionCookie(res, token, env.COOKIE_SECURE, env.SESSION_TTL_HOURS);
      res.status(201).json({
        user: {
          id: userRow.user_id,
          email: userRow.email,
          createdAt: userRow.created_at.toISOString()
        }
      });
    })
  );

  router.post(
    "/login",
    authLimiter,
    asyncHandler(async (req, res) => {
      const parsed = LoginRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? "Invalid login input"
        });
        return;
      }

      const result = await pool.query<LoginRow>(
        "SELECT user_id, email, password_hash, created_at FROM auth_get_user_by_email($1)",
        [parsed.data.email]
      );
      const userRow = result.rows[0];

      if (!userRow) {
        await verifyDummyPassword(parsed.data.password);
        res.status(401).json({ error: "Invalid email or password" });
        return;
      }

      const valid = await verifyPassword(userRow.password_hash, parsed.data.password);
      if (!valid) {
        res.status(401).json({ error: "Invalid email or password" });
        return;
      }

      const token = generateSessionToken();
      const tokenHash = hashSessionToken(token);
      const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000);

      await pool.query("SELECT auth_create_session($1, $2, $3)", [
        userRow.user_id,
        tokenHash,
        expiresAt
      ]);

      setSessionCookie(res, token, env.COOKIE_SECURE, env.SESSION_TTL_HOURS);
      res.status(200).json({
        user: {
          id: userRow.user_id,
          email: userRow.email,
          createdAt: userRow.created_at.toISOString()
        }
      });
    })
  );

  router.post(
    "/logout",
    apiLimiter,
    requireAuth,
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      await withUserDb(pool, auth.userId, async (client) => {
        await client.query("DELETE FROM sessions WHERE id = $1 AND owner_id = $2", [
          auth.sessionId,
          auth.userId
        ]);
      });

      clearSessionCookie(res, env.COOKIE_SECURE);
      res.status(204).send();
    })
  );

  router.get("/me", apiLimiter, requireAuth, (req, res) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    res.status(200).json({
      user: {
        id: auth.userId,
        email: auth.email,
        createdAt: auth.createdAt
      }
    });
  });

  return router;
}
