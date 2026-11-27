import type { NextConfig } from "next";

// The FastAPI backend. The site proxies /api/* to it, so the browser only ever talks to this
// origin: no CORS preflights, and on Vercel the CDN in front of the site caches the API answers
// the backend marks cacheable (cell images, profile pages, plate layouts).
const API_ORIGIN = (process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:8000").replace(/\/$/, "");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Keep the development badge clear of the sidebar footer (status and theme switch).
  devIndicators: { position: "bottom-right" },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_ORIGIN}/api/:path*` }];
  },
  experimental: {
    // Local development proxy: allow slow first answers (default 30 s).
    proxyTimeout: 120_000,
  },
};

export default nextConfig;
