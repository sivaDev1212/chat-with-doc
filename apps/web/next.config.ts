import type { NextConfig } from "next";

const apiInternalUrl = process.env.API_INTERNAL_URL ?? "http://localhost:4000";

const nextConfig: NextConfig = {
  experimental: {
    proxyTimeout: 120_000
  },
  rewrites() {
    return Promise.resolve([
      {
        source: "/api/:path*",
        destination: `${apiInternalUrl}/api/:path*`
      }
    ]);
  }
};

export default nextConfig;
