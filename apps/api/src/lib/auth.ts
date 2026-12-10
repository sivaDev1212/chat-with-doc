import crypto from "node:crypto";
import argon2 from "argon2";
import type { CookieOptions, Response } from "express";

export const SESSION_COOKIE_NAME = "cwd_session";

// Precomputed dummy argon2id hash for timing-safe login rejection when email is unknown
const DUMMY_PASSWORD_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHR2YWx1ZTEyMw$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

export async function verifyDummyPassword(password: string): Promise<void> {
  try {
    await argon2.verify(DUMMY_PASSWORD_HASH, password);
  } catch {
    // ignore invalid dummy format if any
  }
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashSessionToken(token: string): Buffer {
  return crypto.createHash("sha256").update(token, "utf8").digest();
}

export function getSessionCookieOptions(secure: boolean, ttlHours: number): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge: ttlHours * 60 * 60 * 1000
  };
}

export function setSessionCookie(
  res: Response,
  token: string,
  secure: boolean,
  ttlHours: number
): void {
  res.cookie(SESSION_COOKIE_NAME, token, getSessionCookieOptions(secure, ttlHours));
}

export function clearSessionCookie(res: Response, secure: boolean): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/"
  });
}
