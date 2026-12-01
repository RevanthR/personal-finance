import { Suspense } from "react";
import { getSession } from "@/lib/get-session";
import { getActiveTemplates } from "@/lib/cached-queries";
import { db } from "@/lib/db";
import { setupMonth } from "@/lib/months/setup-month";
import { redirect } from "next/navigation";
import { DashboardClient } from "@/components/dashboard/dashboard-client";
import { getCardsOverview, getCardBillsByMonth, projectedCardTotal, EMPTY_CARD_BILLS } from "@/lib/cards-db";
import { getCashBalance } from "@/lib/cash-balance";
import { getCurrentMonthYear, prevMonthYear, nextMonthYear } from "@/lib/utils";
import { projectMonth } from "@/lib/months/projection";
import DashboardLoading from "./loading";

function monthNav(m: number, y: number, todayM: number, todayY: number) {
  const isToday = m === todayM && y === todayY;
  return isToday ? "/dashboard" : `/dashboard?month=${m}&year=${y}`;
}

// ── Outer shell: resolves session immediately, streams loading skeleton ───────
export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string; year?: string }>;
}) {
  const session = await getSession();
  if (!session?.user?.id) redirect("/login");

  const { month: todayMonth, year: todayYear } = getCurrentMonthYear();
  const params = await searchParams;

  // A missing or garbled ?month=/?year= falls back to today instead of a 500.
  const pm = Number.parseInt(params.month ?? "", 10);
  const py = Number.parseInt(params.year ?? "", 10);
  const targetMonth = Number.isFinite(pm) ? Math.min(12, Math.max(1, pm)) : todayMonth;
  const targetYear  = Number.isFinite(py) ? Math.min(2100, Math.max(2020, py)) : todayYear;

  const { month: prevM, year: prevY } = prevMonthYear(targetMonth, targetYear);
  const { month: nextM, year: nextY } = nextMonthYear(targetMonth, targetYear);
  const prevUrl = monthNav(prevM, prevY, todayMonth, todayYear);
  const nextUrl = monthNav(nextM, nextY, todayMonth, todayYear);
  const isFuture = targetYear > todayYear || (targetYear === todayYear && targetMonth > todayMonth);

  // The Suspense boundary means the loading skeleton streams to the browser
  // immediately — DB queries run inside DashboardData without blocking the shell.
  return (
    <Suspense fallback={<DashboardLoading />}>
      <DashboardData
        userId={session.user.id}
        targetMonth={targetMonth}
        targetYear={targetYear}
        todayMonth={todayMonth}
        todayYear={todayYear}
        prevUrl={prevUrl}
        nextUrl={nextUrl}
        isFuture={isFuture}
      />
    </Suspense>
  );
}

// ── Inner data component: all DB queries live here ────────────────────────────
async function DashboardData({
  userId, targetMonth, targetYear, todayMonth, todayYear, prevUrl, nextUrl, isFuture,
}: {
  userId: string;
  targetMonth: number; targetYear: number;
  todayMonth: number;  todayYear: number;
  prevUrl: string; nextUrl: string;
  isFuture: boolean;
}) {
  // Account-level (not month-scoped). Started now, awaited later, so it
  // runs alongside the month queries instead of before them.
  const gmailStatusP: Promise<"ok" | "reminder" | "broken"> = db.gmailConnection.findUnique({
    where: { userId },
    select: { needsReauth: true, connectedAt: true },
  }).then(conn => {
    if (!conn) return "ok";
    if (conn.needsReauth) return "broken";
    const days = (new Date().getTime() - conn.connectedAt.getTime()) / 86_400_000;
    return days >= 6 ? "reminder" : "ok";
  });

  // ── Future month → projected view ─────────────────────────────────────────
  if (isFuture) {
    const [gmailStatus, allTemplates, ccBills, futureMonthRecord, pendingReceivables, lastPopulatedMonth] = await Promise.all([
      gmailStatusP,
      getActiveTemplates(userId),
      // CC bill for the projected month, one rule (cardBillForMonth): the
      // statement due that month, confirmed / closed-cycle sum / projection.
      getCardBillsByMonth(userId, [{ month: targetMonth, year: targetYear }]),
      db.month.findUnique({
        where: { userId_month_year: { userId, month: targetMonth, year: targetYear } },
        select: { adHocItems: { select: { name: true, amount: true, type: true } } },
      }),
      db.receivable.findMany({
        where: { userId, status: "PENDING", expectedDate: { not: null } },
        select: { description: true, expectedAmount: true, expectedDate: true },
      }),
      db.month.findFirst({
        where: { userId, isPopulated: true },
        orderBy: [{ year: "desc" }, { month: "desc" }],
        select: { salaryIncome: true },
      }),
    ]);

    const projection = projectMonth({
      month: targetMonth, year: targetYear,
      templates: allTemplates,
      // Forward estimate: an unclosed cycle's running spend counts here (see
      // projectedCardTotal) so a future month doesn't sit at 0 all month.
      ccBills: projectedCardTotal(ccBills.get(`${targetYear}-${targetMonth}`) ?? EMPTY_CARD_BILLS),
      receivables: pendingReceivables,
      existingAdHoc: futureMonthRecord?.adHocItems ?? [],
      fallbackIncome: lastPopulatedMonth?.salaryIncome ?? 0,
    });

    return (
      <DashboardClient
        currentMonth={null}
        cards={null}
        ccMonth={null}
        cashBalance={null}
        recentMonths={[]}
        ccTemplates={[]}
        customCategories={[]}
        subCategorySuggestions={[]}
        incomeTemplates={[]}
        todayMonth={todayMonth}
        todayYear={todayYear}
        userId={userId}
        targetMonth={targetMonth}
        targetYear={targetYear}
        prevUrl={prevUrl}
        nextUrl={nextUrl}
        projectedIncome={projection.income}
        projectedIncomeSources={projection.incomeSources}
        projectedEntries={projection.expenseItems}
        gmailStatus={gmailStatus}
      />
    );
  }

  // Old unpaid bills (any category except CC/LOAN/CHIT_FUND, which carry
  // forward or amortize on their own) are never copied into the new month
  // anymore — they stay payable against their real original entry, in
  // their real original month. Only worth surfacing on the actual current
  // month (paying something "as of now" only makes sense there, not while
  // browsing a past or projected month).
  const isRealCurrentMonth = targetMonth === todayMonth && targetYear === todayYear;
  const { month: nextM, year: nextY } = nextMonthYear(targetMonth, targetYear);

  // ── Actual (past or current) month ────────────────────────────────────────
  // Real-time cash: as of now for the current month, as of the last moment
  // of the viewed month for a past one (src/lib/cash-balance.ts). It needs
  // nothing from the queries below, so it starts now and runs in parallel.
  const cashAsOf = isRealCurrentMonth
    ? new Date()
    : new Date(Date.UTC(targetYear, targetMonth, 1) - 1);
  const cashBalanceP = getCashBalance(userId, cashAsOf);

  const [currentMonth, recentMonths, ccTemplates, allTemplates, customCategories, subCategorySuggestions, carriedOverEntries, settledCarryOverEntries] = await Promise.all([
    db.month.findUnique({
      where: { userId_month_year: { userId, month: targetMonth, year: targetYear } },
      include: {
        entries: {
          include: { template: { include: { chitFund: true } } },
          orderBy: { template: { sortOrder: "asc" } },
        },
        adHocItems: { orderBy: [{ date: "desc" }, { createdAt: "desc" }] },
      },
    }),
    db.month.findMany({
      where: { userId },
      orderBy: [{ year: "desc" }, { month: "desc" }],
      take: 6,
      select: {
        id: true, month: true, year: true,
        salaryIncome: true, freelanceIncome: true, otherIncome: true, openingBalance: true,
        entries: { select: { id: true, templateId: true, amount: true, cashbackAmount: true, paidViaCardTemplateId: true, template: { select: { category: true } } } },
        adHocItems: { select: { id: true, name: true, type: true, amount: true, category: true, customCategory: true, customCategoryId: true, subCategory: true, notes: true, ccTemplateId: true, isCredit: true, isCardRepayment: true, date: true } },
      },
    }),
    db.lineItemTemplate.findMany({
      where: { userId, category: "CREDIT_CARD", isActive: true },
      select: { id: true, name: true, statementDay: true, dueDateDay: true },
    }),
    db.lineItemTemplate.findMany({
      where: { userId, isActive: true },
      include: { chitFund: true },
    }),
    db.customCategory.findMany({
      where: { userId },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    // Every distinct (parent category, sub-category name) pair this user
    // has used, so the add-expense form can scope its sub-category
    // suggestions to whichever category is currently selected instead of
    // offering a flat, unscoped list. orderBy date desc before distinct
    // means each distinct combo keeps its most-recent usage's position,
    // so the list comes back recent-first — used to power the category
    // picker's "Recent" section.
    db.adHocItem.findMany({
      where: { month: { userId }, subCategory: { not: null } },
      select: { category: true, customCategoryId: true, subCategory: true },
      distinct: ["category", "customCategoryId", "subCategory"],
      orderBy: { date: "desc" },
    }),
    isRealCurrentMonth
      ? db.monthlyEntry.findMany({
          where: {
            isPaid: false,
            template: { category: { notIn: ["CREDIT_CARD", "LOAN", "CHIT_FUND"] } },
            month: {
              userId,
              OR: [{ year: { lt: todayYear } }, { year: todayYear, month: { lt: todayMonth } }],
            },
          },
          select: {
            id: true, monthId: true, amount: true, cashbackAmount: true, paidAmount: true,
            template: { select: { name: true, category: true, customCategory: true, dueDateDay: true, statementDay: true } },
            month: { select: { month: true, year: true } },
          },
          orderBy: [{ month: { year: "asc" } }, { month: { month: "asc" } }],
        })
      : Promise.resolve([]),
    // Real payment EVENTS that settled an earlier month's own bill during
    // the month being viewed — the exact amount moved this cycle (not the
    // bill's whole original amount, which may have been partly paid back
    // in its own month already). Belongs in Payables even though the bill
    // itself isn't this month's own commitment. See CarriedDebtSettlement.
    db.carriedDebtSettlement.findMany({
      where: {
        userId,
        settledOn: {
          gte: new Date(targetYear, targetMonth - 1, 1),
          lt: new Date(nextY, nextM - 1, 1),
        },
      },
      select: {
        id: true, amount: true, billMonth: true, billYear: true,
        template: { select: { name: true } },
      },
      orderBy: [{ billYear: "asc" }, { billMonth: "asc" }],
    }),
  ]);

  // A brand-new account's very first month: skip the "enter your income to
  // start" prompt entirely. It's pure friction here (real dropoff, per user
  // feedback) and there are no templates yet to populate anyway, so it buys
  // nothing. Silently create the month with 0 income and land straight on
  // a normal, mostly-empty dashboard instead. recentMonths.length === 0
  // means no Month row has ever existed for this user, not just this one —
  // a returning user opening any other month still gets the normal
  // "Set Up This Month" prompt below.
  let resolvedMonth = currentMonth;
  if (!resolvedMonth && recentMonths.length === 0) {
    await setupMonth(userId, targetMonth, targetYear, 0);
    resolvedMonth = await db.month.findUnique({
      where: { userId_month_year: { userId, month: targetMonth, year: targetYear } },
      include: {
        entries: { include: { template: { include: { chitFund: true } } }, orderBy: { template: { sortOrder: "asc" } } },
        adHocItems: { orderBy: [{ date: "desc" }, { createdAt: "desc" }] },
      },
    });
  }

  const incomeTemplates = allTemplates
    .filter(t => t.templateType === "INCOME")
    .map(t => ({
      id: t.id,
      name: t.name,
      amount: t.amount,
      pendingAmount: t.pendingAmount,
      pendingFromMonth: t.pendingFromMonth,
      pendingFromYear: t.pendingFromYear,
    }));

  // Credit cards: the current month gets the interactive per-card status
  // (cardStatus, for the "owed now" tile and confirm/pay actions). Every
  // month, current included, also gets getCardBillsByMonth for THIS
  // month's bill figure (due-date attributed, so the same statement can't
  // land in two calendar months depending on which screen).
  // The same call also covers the recent months, for the trend chart.
  const [cards, ccByMonth, cashBalance, gmailStatus] = await Promise.all([
    isRealCurrentMonth ? getCardsOverview(userId) : Promise.resolve([]),
    getCardBillsByMonth(userId, [{ month: targetMonth, year: targetYear }, ...recentMonths.map(m => ({ month: m.month, year: m.year }))]),
    cashBalanceP,
    gmailStatusP,
  ]);
  const ccMonth = ccByMonth.get(`${targetYear}-${targetMonth}`) ?? EMPTY_CARD_BILLS;
  const cardBillByMonth: Record<string, number> = Object.fromEntries(
    recentMonths.map(m => [`${m.year}-${m.month}`, ccByMonth.get(`${m.year}-${m.month}`)?.total ?? 0]),
  );


  return (
    <DashboardClient
      currentMonth={resolvedMonth ? JSON.parse(JSON.stringify(resolvedMonth)) : null}
      cards={isRealCurrentMonth ? JSON.parse(JSON.stringify(cards)) : null}
      ccMonth={JSON.parse(JSON.stringify(ccMonth))}
      cashBalance={JSON.parse(JSON.stringify(cashBalance))}
      recentMonths={JSON.parse(JSON.stringify(recentMonths))}
      ccTemplates={JSON.parse(JSON.stringify(ccTemplates))}
      customCategories={customCategories}
      subCategorySuggestions={subCategorySuggestions}
      incomeTemplates={JSON.parse(JSON.stringify(incomeTemplates))}
      todayMonth={todayMonth}
      todayYear={todayYear}
      userId={userId}
      targetMonth={targetMonth}
      targetYear={targetYear}
      prevUrl={prevUrl}
      nextUrl={nextUrl}
      gmailStatus={gmailStatus}
      carriedOverEntries={JSON.parse(JSON.stringify(carriedOverEntries))}
      settledCarryOverEntries={JSON.parse(JSON.stringify(settledCarryOverEntries))}
      cardBillByMonth={cardBillByMonth}
    />
  );
}
