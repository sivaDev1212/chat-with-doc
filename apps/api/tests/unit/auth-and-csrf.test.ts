import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  SESSION_COOKIE_NAME,
  verifyPassword
} from "../../src/lib/auth.js";
import { createCsrfMiddleware } from "../../src/middleware/csrf.js";

function invokeCsrf(
  csrf: ReturnType<typeof createCsrfMiddleware>,
  opts: { method: string; headers?: Record<string, string>; cookies?: Record<string, string> }
): { statusCode: number | null; body: unknown; nextCalled: boolean } {
  let statusCode: number | null = null;
  let body: unknown = null;
  const headers = Object.fromEntries(
    Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
  );

  const req = {
    method: opts.method,
    cookies: opts.cookies ?? {},
    get(name: string) {
      return headers[name.toLowerCase()];
    }
  } as unknown as Request;

  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    }
  } as unknown as Response;

  const next = vi.fn() as unknown as NextFunction;
  csrf(req, res, next);
  return {
    statusCode,
    body,
    nextCalled: (next as unknown as ReturnType<typeof vi.fn>).mock.calls.length > 0
  };
}

describe("auth and CSRF helpers", () => {
  it("hashes and verifies passwords using argon2id", async () => {
    const hash = await hashPassword("correct-horse-battery-staple");
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(hash, "correct-horse-battery-staple")).toBe(true);
    expect(await verifyPassword(hash, "wrong-password")).toBe(false);
  });

  it("hashes session tokens deterministically with SHA-256", () => {
    const token = generateSessionToken();
    expect(token.length).toBeGreaterThanOrEqual(32);
    const h1 = hashSessionToken(token);
    const h2 = hashSessionToken(token);
    expect(h1.length).toBe(32);
    expect(h1.equals(h2)).toBe(true);
  });

  it("enforces Origin/Referer CSRF validation on state-changing requests", () => {
    const csrf = createCsrfMiddleware("http://localhost:3000");

    expect(invokeCsrf(csrf, { method: "GET" }).nextCalled).toBe(true);

    const evilOrigin = invokeCsrf(csrf, {
      method: "POST",
      headers: { Origin: "https://evil.example" }
    });
    expect(evilOrigin.statusCode).toBe(403);
    expect(evilOrigin.nextCalled).toBe(false);

    const missingOriginWithCookie = invokeCsrf(csrf, {
      method: "POST",
      cookies: { [SESSION_COOKIE_NAME]: "some-session-token" }
    });
    expect(missingOriginWithCookie.statusCode).toBe(403);
    expect(missingOriginWithCookie.nextCalled).toBe(false);

    const validOriginWithCookie = invokeCsrf(csrf, {
      method: "POST",
      headers: { Origin: "http://localhost:3000" },
      cookies: { [SESSION_COOKIE_NAME]: "some-session-token" }
    });
    expect(validOriginWithCookie.nextCalled).toBe(true);
    expect(validOriginWithCookie.statusCode).toBeNull();
  });
});
