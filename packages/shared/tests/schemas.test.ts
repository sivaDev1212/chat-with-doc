import { describe, expect, it } from "vitest";
import { LoginRequestSchema, SignupRequestSchema } from "../src/schemas.js";

describe("auth schemas", () => {
  it("normalizes email and enforces password length on signup", () => {
    const parsed = SignupRequestSchema.parse({
      email: "  Alice@Example.COM ",
      password: "correcthorsebattery"
    });
    expect(parsed.email).toBe("alice@example.com");

    const weak = SignupRequestSchema.safeParse({
      email: "alice@example.com",
      password: "short"
    });
    expect(weak.success).toBe(false);
  });

  it("validates login credentials", () => {
    const ok = LoginRequestSchema.safeParse({
      email: "bob@example.com",
      password: "any-non-empty-password"
    });
    expect(ok.success).toBe(true);

    const badEmail = LoginRequestSchema.safeParse({
      email: "not-an-email",
      password: "password123"
    });
    expect(badEmail.success).toBe(false);
  });
});
