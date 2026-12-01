import { db } from "@/lib/db";
import { isAccessAllowed } from "@/lib/plans";

type SessionUser = { id: string; role: string; trialEndsAt: string | null; planExpiry: string | null };

// Plan gate for pages and API routes. The session cookie's plan dates can
// be up to a few minutes old (see CLAIMS_TTL_MS in auth.ts), so a "blocked"
// answer is confirmed against the database before it is acted on. That
// matters right after a payment, when the cookie still says expired.
export async function hasPlanAccess(u: SessionUser): Promise<boolean> {
  if (u.role === "ADMIN") return true;
  if (isAccessAllowed(u)) return true;
  const fresh = await db.user.findUnique({ where: { id: u.id }, select: { trialEndsAt: true, planExpiry: true } });
  return !!fresh && isAccessAllowed(fresh);
}
