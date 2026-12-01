"use client";

import { useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";

// Pairs with staleTimes in next.config.ts. Visited pages are kept in the
// browser for 30s so tab switches are instant. Pages edit through their
// own local state, so any write (a non-GET to /api/) marks every other
// cached page as possibly stale. The next page opened shows its cached
// copy at once and refreshes itself in the background.
const IGNORE = ["/api/gmail/refresh", "/api/push"];

export function FreshAfterMutation() {
  const router = useRouter();
  const pathname = usePathname();
  const dirty = useRef(false);
  const lastPath = useRef(pathname);

  useEffect(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const res = await original(input, init);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
      const path = url.startsWith("http") ? new URL(url).pathname : url;
      if (res.ok && method !== "GET" && path.startsWith("/api/") && !IGNORE.some(p => path.startsWith(p))) {
        dirty.current = true;
      }
      return res;
    };
    return () => { window.fetch = original; };
  }, []);

  useEffect(() => {
    if (pathname === lastPath.current) return;
    lastPath.current = pathname;
    if (dirty.current) {
      dirty.current = false;
      router.refresh();
    }
  }, [pathname, router]);

  return null;
}
