import type { NextFunction, Request, Response } from "express";
import { SESSION_COOKIE_NAME } from "../lib/auth.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function extractOrigin(headerValue: string | undefined): string | null {
  if (!headerValue) {
    return null;
  }
  try {
    return new URL(headerValue).origin;
  } catch {
    return null;
  }
}

export function createCsrfMiddleware(allowedOriginsCsv: string) {
  const allowedOrigins = new Set(
    allowedOriginsCsv
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );

  return function csrfGuard(req: Request, res: Response, next: NextFunction): void {
    if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    const originHeader = req.get("origin");
    const refererHeader = req.get("referer");
    const requestOrigin = extractOrigin(originHeader) ?? extractOrigin(refererHeader);

    const cookies = req.cookies as Record<string, unknown> | undefined;
    const hasSessionCookie = typeof cookies?.[SESSION_COOKIE_NAME] === "string";

    if (requestOrigin !== null) {
      if (!allowedOrigins.has(requestOrigin)) {
        res.status(403).json({ error: "Invalid request origin" });
        return;
      }
      next();
      return;
    }

    if (hasSessionCookie) {
      res.status(403).json({ error: "Missing request origin for authenticated mutation" });
      return;
    }

    next();
  };
}
