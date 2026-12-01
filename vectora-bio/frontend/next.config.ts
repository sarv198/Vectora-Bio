import type { NextConfig } from "next";

// The site's data is static (public/data, written by scripts/export_static.py). The only code
// that runs on demand is the cell image function, api/images.py, which Vercel deploys as a
// Python Function at /api/images. During `npm run dev`, /api/images is forwarded to a local copy
// of that function (python scripts/serve_images.py, port 5328).
const LOCAL_IMAGES = process.env.LOCAL_IMAGE_SERVER ?? "http://127.0.0.1:5328";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Keep the development badge clear of the sidebar footer (status and theme switch).
  devIndicators: { position: "bottom-right" },
  async rewrites() {
    if (process.env.NODE_ENV !== "development") return [];
    return [{ source: "/api/images", destination: `${LOCAL_IMAGES}/api/images` }];
  },
};

export default nextConfig;
