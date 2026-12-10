import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";

describe("web proxy configuration", () => {
  it("configures 120s proxyTimeout and /api rewrite to Express", async () => {
    expect(nextConfig.experimental?.proxyTimeout).toBe(120_000);
    const rewrites = await nextConfig.rewrites?.();
    expect(rewrites).toEqual([
      {
        source: "/api/:path*",
        destination: expect.stringMatching(/\/api\/:path\*$/) as unknown
      }
    ]);
  });
});
