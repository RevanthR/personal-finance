"use client";

import { useEffect, useState } from "react";
import type { SyncBadge } from "@/lib/sync-badge";

const POLL_MS = 60_000;

// Live Sync badge for the nav (one instance, in Sidebar). Polls a cheap
// count endpoint, re-polls on focus/visibility and the instant the service
// worker relays a gmail-sync push. On open and on return to the
// foreground it also asks the server to sync if the last run is stale
// (POST /api/gmail/refresh is a no-op when fresh), then re-polls once the
// background run has had time to land.
export function useImportsBadge(initial: SyncBadge = { count: 0, needsReauth: false }): SyncBadge {
  const [badge, setBadge] = useState(initial);
  // Adopt a new server value on navigation (adjust-state-on-prop-change).
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial.count !== prevInitial.count || initial.needsReauth !== prevInitial.needsReauth) {
    setPrevInitial(initial);
    setBadge(initial);
  }

  useEffect(() => {
    let followUp: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      fetch("/api/gmail/parsed/count")
        .then(r => r.ok ? r.json() : null)
        .then((d: SyncBadge | null) => { if (d) setBadge({ count: d.count, needsReauth: d.needsReauth }); })
        .catch(() => {});
    };
    const refresh = () => {
      fetch("/api/gmail/refresh", { method: "POST" })
        .then(r => r.ok ? r.json() : null)
        .then(d => {
          if (d?.started) { clearTimeout(followUp); followUp = setTimeout(poll, 25_000); }
        })
        .catch(() => {});
    };
    refresh();
    const interval = setInterval(poll, POLL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") { poll(); refresh(); }
    };
    const onSwMessage = (e: MessageEvent) => { if (e.data?.type === "gmail-sync-updated") poll(); };
    // The Sync page moves the count the instant a row is reviewed.
    const onDelta = (e: Event) => {
      const delta = (e as CustomEvent<number>).detail;
      setBadge(b => ({ ...b, count: Math.max(0, b.count + delta) }));
    };
    window.addEventListener("sync-badge-delta", onDelta);
    document.addEventListener("visibilitychange", onVisibilityChange);
    navigator.serviceWorker?.addEventListener("message", onSwMessage);
    return () => {
      clearInterval(interval);
      clearTimeout(followUp);
      window.removeEventListener("sync-badge-delta", onDelta);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      navigator.serviceWorker?.removeEventListener("message", onSwMessage);
    };
  }, []);

  return badge;
}
