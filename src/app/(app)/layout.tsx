import { getSession } from "@/lib/get-session";
import { redirect } from "next/navigation";
import { Sidebar } from "@/components/shared/sidebar";
import { Header } from "@/components/shared/header";
import { NavProgress } from "@/components/shared/nav-progress";
import { PrivacyProvider } from "@/contexts/privacy-context";
import { LegalFooter } from "@/components/shared/legal-footer";
import { WelcomeModal } from "@/components/coach/welcome-modal";
import { PwaInstallBanner } from "@/components/shared/pwa-install-banner";
import { PullToRefresh } from "@/components/shared/pull-to-refresh";
import { TrialBanner } from "@/components/shared/trial-banner";
import { isTrialActive } from "@/lib/plans";
import { hasPlanAccess } from "@/lib/access";
import { getSyncBadge } from "@/lib/sync-badge";
import { Suspense } from "react";
import { FreshAfterMutation } from "@/components/shared/fresh-after-mutation";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session?.user) redirect("/login");

  const isAdmin = session.user.role === "ADMIN";
  const user = session.user;

  if (!user.isActive) redirect("/login");

  // Admins always have access. Everyone else who's blocked gets sent to
  // /pricing, which is where the payment-reconciliation self-heal check
  // lives — keeping that external Razorpay lookup off this global gate
  // means it never runs on every page load, only on the one low-traffic
  // page a blocked user actually lands on.
  if (!(await hasPlanAccess(user))) {
    redirect("/pricing");
  }

  const showTrialBanner = !isAdmin && isTrialActive(user.trialEndsAt) && !user.planExpiry;
  // Server value so the badge is right on every navigation and refresh.
  const importsBadge = await getSyncBadge(user.id);

  return (
    <PrivacyProvider>
      <WelcomeModal />
      <PwaInstallBanner />
      <PullToRefresh />
      <FreshAfterMutation />
      <div className="flex flex-col h-screen overflow-hidden bg-background">
        {showTrialBanner && <TrialBanner trialEndsAt={user.trialEndsAt!} />}
        <div className="flex flex-1 min-h-0 overflow-hidden">
          <Suspense><NavProgress /></Suspense>
          <Sidebar isAdmin={isAdmin} importsBadge={importsBadge} />
          <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
            <Header user={session.user} />
            {/* flex-col + a flex-1 wrapper around children is the sticky-footer
                trick: on a short page the footer sits pinned at the bottom of
                the viewport instead of floating right under sparse content;
                on a tall page it scrolls down with everything else as usual. */}
            <main className="flex-1 overflow-y-auto p-4 md:p-6 pb-28 md:pb-6 flex flex-col">
              <div className="flex-1">{children}</div>
              <LegalFooter />
            </main>
          </div>
        </div>
      </div>
    </PrivacyProvider>
  );
}
