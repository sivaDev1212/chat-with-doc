import type { RequestHandler } from "express";
import type { Pool } from "pg";
import { hashSessionToken, SESSION_COOKIE_NAME } from "../lib/auth.js";
import { asyncHandler } from "../lib/http.js";

export interface AuthenticatedUser {
  userId: string;
  email: string;
  sessionId: string;
  createdAt: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthenticatedUser;
    }
  }
}

interface SessionLookupRow {
  session_id: string;
  user_id: string;
  email: string;
  user_created_at: Date;
  expires_at: Date;
}

export function createRequireAuth(pool: Pool): RequestHandler {
  return asyncHandler(async (req, res, next) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const rawToken = cookies?.[SESSION_COOKIE_NAME];
    if (typeof rawToken !== "string" || rawToken.length < 16) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const tokenHash = hashSessionToken(rawToken);
    const result = await pool.query<SessionLookupRow>(
      "SELECT session_id, user_id, email, user_created_at, expires_at FROM auth_lookup_session($1)",
      [tokenHash]
    );

    const row = result.rows[0];
    if (!row) {
      res.status(401).json({ error: "Invalid or expired session" });
      return;
    }

    req.auth = {
      userId: row.user_id,
      email: row.email,
      sessionId: row.session_id,
      createdAt: row.user_created_at.toISOString()
    };
    next();
  });
}
