import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keep visited pages in the browser for 30s, so switching tabs and going
  // back is instant instead of a fresh server render each time. Every
  // mutation in the app calls router.refresh(), which clears this cache.
  experimental: {
    staleTimes: { dynamic: 30 },
  },
  async headers() {
    return [
      {
        // The service worker must never be served stale, or a deploy's new
        // worker (and the cache-busting it does on activate) is picked up a
        // day late. updateViaCache:"none" on the client side covers most
        // browsers; this covers the rest and any intermediary cache.
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

export default nextConfig;
