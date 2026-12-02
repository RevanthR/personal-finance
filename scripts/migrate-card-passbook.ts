// One-time move to the card passbook model (src/lib/card-ledger.ts).
//   npx tsx --env-file=.env scripts/migrate-card-passbook.ts          # dry run, report only
//   npx tsx --env-file=.env scripts/migrate-card-passbook.ts --apply  # write
//
// 1. Pay-button payments (CashPayment rows linked to a statement) become
//    payment entries (AdHocItem, isCardRepayment) on the same date, so a
//    payment is recorded one way only. Cash balance is unchanged: the
//    payment entry is the same cash outflow on the same day.
// 2. Those CashPayment rows are deleted; statement paidAmount is reset.
// 3. Bills are corrected to the bank's figures where the statement email
//    showed them; the ₹1 test bill on ICICI 5018 is removed.
// 4. The Axis 1 Dec 2026 bill typed in by hand (no bank email, user
//    confirmed it was wrong) is removed.
// 5. ICICI 5018 is billed with ICICI CC 1001 (user confirmed).
// 6. Each card learns its statement and due day from its latest bill.
import { db } from "../src/lib/db";
import { monthYearOf } from "../src/lib/utils";
import { cardView, entryKindOf, findDuplicatePayment } from "../src/lib/card-ledger";
import { getCashBalance } from "../src/lib/cash-balance";

const APPLY = process.argv.includes("--apply");
const BANK_FIXES: { card: string; date: string; amount: number }[] = [
  { card: "Amazon Pay CC", date: "2026-10-02", amount: 0 },
  { card: "Axis CC", date: "2026-10-01", amount: 54696.44 },
  { card: "Indus Ind", date: "2026-09-15", amount: 18647 },
  { card: "Indus Ind", date: "2026-10-15", amount: 14836 },
  { card: "One Card", date: "2026-10-05", amount: 0 },
];
const dayOnly = (d: Date) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`);

async function main() {
  const users = await db.user.findMany({ where: { creditCards: { some: {} } }, select: { id: true, name: true } });
  for (const u of users) {
    console.log(`\n=== ${u.name} (${APPLY ? "APPLY" : "dry run"})`);
    const cashBefore = (await getCashBalance(u.id)).balance;
    const cards = await db.creditCard.findMany({
      where: { userId: u.id },
      include: { template: { select: { id: true, name: true } }, statements: { include: { cashPayments: true }, orderBy: { statementDate: "asc" } } },
    });
    const months = await db.month.findMany({ where: { userId: u.id }, select: { id: true, month: true, year: true } });
    const monthId = (d: Date) => { const { month, year } = monthYearOf(d); return months.find(m => m.month === month && m.year === year)?.id; };

    for (const card of cards) {
      const name = card.template.name;
      const repayments = await db.adHocItem.findMany({ where: { ccTemplateId: card.templateId, isCardRepayment: true }, select: { date: true, amount: true } });
      const creates: { date: Date; amount: number; monthId: string }[] = [];
      const notes: string[] = [];
      let cashRowsToDelete: string[] = [];

      for (const s of card.statements) {
        if (s.cashPayments.length === 0) continue;
        cashRowsToDelete = cashRowsToDelete.concat(s.cashPayments.map(p => p.id));
        const net = Math.round(s.cashPayments.reduce((a, p) => a + p.amount, 0) * 100) / 100;
        if (net <= 0) continue;
        if (name === "ICICI 5018" && net <= 1) { notes.push("drop ₹1 test payment"); continue; }
        const last = s.cashPayments.reduce((a, p) => (p.paidOn > a ? p.paidOn : a), s.cashPayments[0].paidOn);
        const date = dayOnly(last);
        if (findDuplicatePayment(repayments, { date, amount: net })) { notes.push(`skip duplicate ${net} on ${date.toISOString().slice(0, 10)}`); continue; }
        const mId = monthId(date);
        if (!mId) { notes.push(`NO MONTH for payment ${net} on ${date.toISOString().slice(0, 10)}`); continue; }
        creates.push({ date, amount: net, monthId: mId });
      }

      const fixes = BANK_FIXES.filter(f => f.card === name);
      const testBill = name === "ICICI 5018" ? card.statements.filter(s => (s.statementBalance ?? 0) <= 1)
        : name === "Axis CC" ? card.statements.filter(s => s.statementDate.toISOString().startsWith("2026-12-01"))
        : [];

      // After-state preview with the new engine.
      const entriesNow = await db.adHocItem.findMany({ where: { ccTemplateId: card.templateId }, select: { date: true, amount: true, isCredit: true, isCardRepayment: true, cardEntryKind: true } });
      const entries = [
        ...entriesNow.map(e => ({ date: e.date, amount: e.amount, kind: entryKindOf(e) })),
        ...creates.map(c => ({ date: c.date, amount: c.amount, kind: "payment" as const })),
      ];
      const bills = card.statements
        .filter(s => s.confirmedAt && s.statementBalance != null && !testBill.includes(s))
        .map(s => {
          const fix = fixes.find(f => f.date === s.statementDate.toISOString().slice(0, 10));
          return { statementDate: s.statementDate, dueDate: s.paymentDueDate, totalDue: fix ? fix.amount : s.statementBalance! };
        });
      const v = cardView(entries, bills, new Date());
      const latest = bills[bills.length - 1];
      console.log(`- ${name}: +${creates.length} payment entries (${creates.reduce((a, c) => a + c.amount, 0).toFixed(2)}), delete ${cashRowsToDelete.length} cash rows, ${fixes.length} bill fixes${testBill.length ? ", remove test bill" : ""}${notes.length ? `; ${notes.join("; ")}` : ""}`);
      console.log(`    after: ${v.status}, owing now ${v.owingNow}, bill ${v.bill?.totalDue ?? "-"} due ${v.bill?.dueDate.toISOString().slice(0, 10) ?? "-"}, left ${v.leftToPay}, spent since ${v.spentSinceBill}, bill vs app ${v.bill ? v.bill.difference : "-"}`);

      if (!APPLY) continue;
      await db.$transaction(async tx => {
        for (const c of creates) {
          await tx.adHocItem.create({ data: {
            monthId: c.monthId, name: `${name} bill payment`, amount: c.amount, type: "EXPENSE", category: null,
            ccTemplateId: card.templateId, isCredit: true, isCardRepayment: true, date: c.date, notes: "Recorded with Pay",
          } });
        }
        await tx.cashPayment.deleteMany({ where: { id: { in: cashRowsToDelete } } });
        await tx.cardStatement.updateMany({ where: { cardId: card.id }, data: { paidAmount: 0, paidInFull: false, paidAt: null } });
        for (const f of fixes) {
          await tx.cardStatement.updateMany({ where: { cardId: card.id, statementDate: new Date(`${f.date}T00:00:00Z`) }, data: { statementBalance: f.amount, confirmedVia: "gmail" } });
        }
        if (testBill.length) await tx.cardStatement.deleteMany({ where: { id: { in: testBill.map(s => s.id) } } });
        await tx.cardStatement.deleteMany({ where: { cardId: card.id, OR: [{ confirmedAt: null }, { statementBalance: null }] } });
        if (name === "ICICI 5018") {
          const parent = cards.find(c => c.template.name === "ICICI CC");
          if (parent) await tx.creditCard.update({ where: { id: card.id }, data: { billedWithCardId: parent.id } });
        }
        if (latest) {
          await tx.lineItemTemplate.update({ where: { id: card.templateId }, data: {
            statementDay: new Date(latest.statementDate).getUTCDate(), dueDateDay: new Date(latest.dueDate).getUTCDate(),
          } });
        }
      }, { timeout: 60_000, maxWait: 10_000 });
    }
    const cashAfter = (await getCashBalance(u.id)).balance;
    console.log(`cash balance: before ${cashBefore}, after ${APPLY ? cashAfter : "(dry run)"}`);
  }
  await db.$disconnect();
}
main().catch(e => { console.error(e); process.exit(1); });
