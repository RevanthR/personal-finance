import { getSession } from "@/lib/get-session";
import { db } from "@/lib/db";
import { redirect, notFound } from "next/navigation";
import { DashboardClient } from "@/components/dashboard/dashboard-client";
import { getCardBillsByMonth } from "@/lib/cards-db";
import { getCashBalance } from "@/lib/cash-balance";
import { getCurrentMonthYear, nextMonthYear } from "@/lib/utils";

export default async function MonthDetailPage({
  params,
}: {
  params: Promise<{ monthId: string }>;
}) {
  const session = await getSession();
  if (!session?.user?.id) redirect("/login");

  const { monthId } = await params;

  const currentMonth = await db.month.findFirst({
    where: { id: monthId, userId: session.user.id },
    include: {
      entries: {
        include: { template: { include: { chitFund: true } } },
        orderBy: { template: { sortOrder: "asc" } },
      },
      adHocItems: { orderBy: { date: "desc" } },
    },
  });

  if (!currentMonth) notFound();

  const { month: nextM, year: nextY } = nextMonthYear(currentMonth.month, currentMonth.year);

  const [recentMonths, ccTemplates, allTemplates, customCategories, subCategorySuggestions, settledCarryOverEntries] = await Promise.all([
    db.month.findMany({
      where: { userId: session.user.id },
      orderBy: [{ year: "desc" }, { month: "desc" }],
      take: 6,
      select: {
        id: true, month: true, year: true,
        salaryIncome: true, freelanceIncome: true, otherIncome: true, openingBalance: true,
        entries: { select: { id: true, templateId: true, amount: true, cashbackAmount: true } },
        adHocItems: { select: { id: true, type: true, amount: true, category: true, customCategory: true, customCategoryId: true, subCategory: true, notes: true, ccTemplateId: true, isCredit: true, isCardRepayment: true, date: true } },
      },
    }),
    db.lineItemTemplate.findMany({
      where: { userId: session.user.id, category: "CREDIT_CARD", isActive: true },
      select: { id: true, name: true, statementDay: true, dueDateDay: true },
    }),
    db.lineItemTemplate.findMany({
      where: { userId: session.user.id, isActive: true },
      include: { chitFund: true },
    }),
    db.customCategory.findMany({
      where: { userId: session.user.id },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    db.adHocItem.findMany({
      where: { month: { userId: session.user.id }, subCategory: { not: null } },
      select: { category: true, customCategoryId: true, subCategory: true },
      distinct: ["category", "customCategoryId", "subCategory"],
      orderBy: { date: "desc" },
    }),
    // Same "settled during the month being viewed" query as the live
    // dashboard (src/app/(app)/dashboard/page.tsx) — see comment there.
    db.carriedDebtSettlement.findMany({
      where: {
        userId: session.user.id,
        settledOn: {
          gte: new Date(currentMonth.year, currentMonth.month - 1, 1),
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

  const { month: todayMonth, year: todayYear } = getCurrentMonthYear();

  const ccByMonth = await getCardBillsByMonth(session.user.id, [{ month: currentMonth.month, year: currentMonth.year }]);
  const ccMonth = ccByMonth.get(`${currentMonth.year}-${currentMonth.month}`) ?? { total: 0, paid: 0, cashback: 0, unbilled: 0, byCard: [] };

  const isRealCurrentMonth = currentMonth.month === todayMonth && currentMonth.year === todayYear;
  const cashAsOf = isRealCurrentMonth
    ? new Date()
    : new Date(Date.UTC(currentMonth.year, currentMonth.month, 1) - 1);
  const cashBalance = await getCashBalance(session.user.id, cashAsOf);

  return (
    <DashboardClient
      currentMonth={JSON.parse(JSON.stringify(currentMonth))}
      cards={null}
      ccMonth={JSON.parse(JSON.stringify(ccMonth))}
      cashBalance={JSON.parse(JSON.stringify(cashBalance))}
      recentMonths={JSON.parse(JSON.stringify(recentMonths))}
      ccTemplates={JSON.parse(JSON.stringify(ccTemplates))}
      customCategories={customCategories}
      subCategorySuggestions={subCategorySuggestions}
      incomeTemplates={JSON.parse(JSON.stringify(incomeTemplates))}
      todayMonth={todayMonth}
      todayYear={todayYear}
      targetMonth={currentMonth.month}
      targetYear={currentMonth.year}
      userId={session.user.id}
      settledCarryOverEntries={JSON.parse(JSON.stringify(settledCarryOverEntries))}
    />
  );
}
