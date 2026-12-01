import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { db } from "@/lib/db";
import { Role } from "@/generated/prisma/client";
import { addDays } from "@/lib/plans";

// How long the role, active flag and plan dates in the session cookie are
// trusted before being re-read from the database.
const CLAIMS_TTL_MS = 5 * 60 * 1000;

type Claims = { role: Role; isActive: boolean; planExpiry: string | null; trialEndsAt: string | null };

async function loadClaims(userId: string): Promise<Claims | null> {
  const u = await db.user.findUnique({
    where: { id: userId },
    select: { role: true, isActive: true, planExpiry: true, trialEndsAt: true },
  });
  if (!u) return null;
  return {
    role: u.role,
    isActive: u.isActive,
    planExpiry: u.planExpiry ? u.planExpiry.toISOString() : null,
    trialEndsAt: u.trialEndsAt ? u.trialEndsAt.toISOString() : null,
  };
}

export const { handlers, auth, signIn } = NextAuth({
  adapter: PrismaAdapter(db),
  // Sessions live in a signed, encrypted cookie instead of a database row,
  // so checking who is signed in costs no database call on every page and
  // API request. The adapter still stores users and linked accounts.
  session: { strategy: "jwt", maxAge: 60 * 24 * 60 * 60 },
  providers: [
    Google({
      clientId: process.env.AUTH_GOOGLE_ID!,
      clientSecret: process.env.AUTH_GOOGLE_SECRET!,
    }),
  ],
  events: {
    async createUser({ user }) {
      // Give every new user a 14-day free trial
      if (user.id) {
        await db.user.update({
          where: { id: user.id },
          data: { trialEndsAt: addDays(new Date(), 14) },
        });
      }
    },
  },
  callbacks: {
    async signIn({ user }) {
      // Block inactive users — new users won't have isActive set yet, so they pass through
      if ((user as unknown as { isActive?: boolean }).isActive === false) return false;
      return true;
    },
    async jwt({ token, user }) {
      if (user?.id) token.sub = user.id;
      const stale = !token.claimsAt || Date.now() - (token.claimsAt as number) > CLAIMS_TTL_MS;
      if (token.sub && (user || stale)) {
        const claims = await loadClaims(token.sub);
        if (claims) Object.assign(token, claims, { claimsAt: Date.now() });
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user && token.sub) {
        session.user.id = token.sub;
        session.user.role = token.role as Role;
        session.user.isActive = token.isActive as boolean;
        session.user.planExpiry = (token.planExpiry as string | null) ?? null;
        session.user.trialEndsAt = (token.trialEndsAt as string | null) ?? null;
      }
      return session;
    },
  },
  pages: {
    signIn: "/login",
    error: "/login",
  },
});
