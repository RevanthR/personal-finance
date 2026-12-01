# CLAUDE.md: FinanceOS (personal-finance)

Guidance for Claude Code working in this repo. See `../CLAUDE.md` (parent workspace) for the
cross-project account map and the standing deployment rule.

@AGENTS.md

No em dash (—) anywhere: chat replies, code comments, commit messages, docs. Use a comma, period,
parentheses, or two sentences.

## What this is

Personal budgeting PWA (single-owner, small number of users). Recurring expense/income templates
drive per-month ledgers; credit-card statement carry-forward, chit funds, and a 12-month FY
projection view sit on top. Web push for reminders.

Deployed to Vercel (project `personal-finance`), functions in `sin1` (Singapore, `vercel.json`), next
to the database. Moved from US East on 2026-12-01; keep functions and DB in the same region.

## Stack

- Next.js 16 App Router, PWA
- Prisma 7 + `@prisma/adapter-pg`, Neon PostgreSQL (pooled), project in **Singapore** (ap-southeast-1)
- NextAuth v5 (beta) with Google OAuth + Prisma adapter
- `@google/genai` (Gemini) for AI features
- Tailwind v4
- vitest: partial coverage (see below)

## Commands

```bash
npm run dev                 # dev server, port 3000
npm run build               # prisma generate + next build
npm run lint                # eslint
npm test                    # vitest
npm run db:migrate          # create + apply a migration from schema changes
npm run db:migrate:deploy   # apply pending migrations without prompting (CI/prod)
npm run db:generate         # regenerate Prisma client after schema changes
npm run db:studio           # Prisma Studio
npm run list-users          # scripts/list-users.ts
npm run gen-icons           # scripts/gen-icons.mjs
npm run gmail-rescan        # re-read recent Gmail for all users (recovery after a sync bug)
bash scripts/move-db.sh     # copy the DB to NEW_DATABASE_URL_UNPOOLED and compare row counts
```

Type-check with `npx tsc --noEmit`. See `DEFERRED.md` for parked work.

## Test coverage

vitest covers the pure functions in `src/lib/finance-utils.ts`, `src/lib/utils.ts` (including the
India-time date helpers), the cash ledger maths in `src/lib/cash-balance.ts`, and the credit-card
engine in `src/lib/cards.ts` (`cards.test.ts`: cycle date math, `cardStatus()`, `cardBillForMonth()`,
repayments and payment allocation). API routes and React components are not covered.

## Architecture

### Route groups
- `src/app/(app)/`: authenticated app pages (dashboard, months, templates, chits, settings). `(app)/layout.tsx` enforces auth and the plan gate (expired users go to `/pricing`).
- `src/app/admin/`: admin-only user management.
- `src/app/api/`: all API routes. Every user route starts with `requireApiUser()` from `src/lib/api-auth.ts` (signed in, active, and on a trial or paid plan; billing, push, account and Gmail-disconnect routes pass `allowExpired`). Cron and webhook routes check their own secret. Gmail sync itself skips inactive or expired accounts, so webhook and cron runs don't spend Gemini quota on them.

### Dates and time zone
The server runs in UTC (Vercel, which does not allow setting `TZ`); users are in India. Any "what
month/day is it" or "which month does this date belong to" question on the server must use the
helpers in `src/lib/utils.ts`: `getCurrentMonthYear()`, `todayDayOfMonth()`, `monthYearOf(date)`,
`localDateString()`. Never `new Date().getMonth()` in server code. Card cycle maths stays in UTC
(`Date.UTC`) to line up with stored date-only values.

### Pages to Components pattern
Server pages (`page.tsx`) do all DB queries via `db` (Prisma singleton in `src/lib/db.ts`), then pass
serialized data to a `*Client` component via `JSON.parse(JSON.stringify(...))`. All interactivity
lives in the client component; API routes handle mutations.

### Data model (key tables)
- **`LineItemTemplate`**: recurring budget items. `templateType` = `EXPENSE` or `INCOME`. Income templates do not create `MonthlyEntry` rows; they inform projections and pre-fill income on month setup. `pendingAmount` / `pendingFromMonth` / `pendingFromYear` store a scheduled future amount change that auto-promotes when a new month is opened.
- **`Month`**: one row per calendar month per user. Stores `salaryIncome`, `freelanceIncome`, `otherIncome` as flat fields. `isPopulated` flips true after entries are auto-created from active templates.
- **`MonthlyEntry`**: instance of an expense template for a specific month (unique on `monthId + templateId`). Credit-card templates do NOT create these (see Credit card logic below); the `statementAmount` / `billedAmount` / `carriedInAmount` / `openingAmount` fields are legacy CC carry-forward, still read for historical months but no longer written.
- **`AdHocItem`**: one-off income or expense attached to a month. `ccTemplateId` tags it as a charge on that card.
- **`CreditCard`**: 1:1 with a `LineItemTemplate` of category `CREDIT_CARD`; holds bank/network/last4.
- **`CardStatement`**: one row per card per closed billing cycle (`cardId + statementDate` unique). Holds the bank-confirmed `statementBalance`, `paidAmount` / `paidInFull` / `paidAt`, `cashback`. The source of truth for what a card owes.
- **`ChitFund`**: 1:1 with a `LineItemTemplate` of category `CHIT_FUND`; tracks accumulated savings and lift state.

### Category enum
`Category` in `prisma/schema.prisma` covers both. Expense: `HOUSE_MAINTENANCE`, `LOAN`, `CHIT_FUND`,
`CREDIT_CARD`, `SAVINGS`, `PERSONAL`, `MISCELLANEOUS`. Income: `SALARY`, `FREELANCE`, `RENTAL`,
`BUSINESS`, `INVESTMENTS`, `OTHER_INCOME`. `EXPENSE_CATEGORIES` / `INCOME_CATEGORIES` arrays in
`src/lib/utils.ts` keep them separated in the UI.

### Credit card logic
Credit cards run on one pure function, `cardStatus()` in `src/lib/cards.ts`, that every screen reads
from. Nothing per-card is stored per-render.
- A CC template creates NO `MonthlyEntry` rows. Charges are plain `AdHocItem` rows tagged with
  `ccTemplateId` (added manually or via the Gmail pipeline).
- `statementDay` on the template is the billing-cycle close day; `dueDateDay` the payment due day.
  All cycle date math is UTC (`Date.UTC()`), to align with stored `AdHocItem.date` values.
- `cardLedger()` builds every closed cycle (oldest first): gross (bank figure once confirmed, else
  the charge-sum estimate), recorded payments, card repayments applied, cashback, outstanding.
  `cardStatus()` and `cardBillForMonth()` both read from it, so every screen agrees. States:
  `open`, `awaiting`, `confirmed`, `paid`, `pastdue`. "Paid" is computed from what is outstanding,
  never from the stored `paidInFull` flag (that flag is informational only).
- Older cycles with no `CardStatement` row are assumed settled outside the app; only rows and the
  latest closed cycle can be past due.
- **Bank bill is the truth.** Statement emails (ICICI, Axis, IndusInd, OneCard formats in
  `src/lib/gmail/statement-email.ts`) are stored as the confirmed `CardStatement` during sync
  (`confirmStatementFromEmail`, `confirmedVia: "gmail"`). Manual Confirm is the fallback.
- Repayment rules (cardLedger): a payment on the statement day pays the previous bill; leftover
  money never reduces a later **bank-confirmed** bill (the bank already netted it) and only becomes
  open-cycle credit when no confirmed bill has closed since; a bill short by at most min(Rs 100, 1%)
  after a payment counts as paid.
- Check bill (`/api/cards/[cardId]/reconcile`, `CheckBillSheet`): app total vs bank bill for the
  latest confirmed cycle, every charge with Move/Remove, Sync-rejected alerts for that card with Add,
  and "add the gap as bank charges".
- Two ways a card bill gets paid, both landing in the same ledger:
  1. The Pay button or a Gmail "settle": `recordCardPayment()` in `cards-db.ts` writes
     `CardStatement.paidAmount` (oldest unpaid statement first) plus a `CashPayment` row.
  2. A card repayment logged as a transaction (`AdHocItem` with `isCardRepayment`): applied by the
     ledger to the statement current when it was paid, then older unpaid ones, then later ones;
     cash counts it as a one-off outflow. It is NOT a refund and never reduces a cycle's spend.
  Recording the same payment both ways double counts it.
- `src/lib/cards-db.ts`: `getCardsOverview()` (status + cycles for the dashboard and /cards),
  `getCardBillsByMonth()` (card cost per calendar month), `recordCardPayment()`,
  `getOrCreateLatestStatement()`, `rekeyCardStatements()` (run when a card's statement or due day
  changes, so statements stay attached to their cycle).
- Confirm a statement: `POST /api/cards/[cardId]/confirm`. Record a payment: `POST /api/cards/[cardId]/pay`.
- A non-card bill paid with a card (`MonthlyEntry.paidViaCardTemplateId`) also creates a card charge
  (`src/lib/bill-via-card.ts`). Every expense total counts it once, via the card, and skips the entry
  (`effectiveEntryAmount()` returns 0 for it).
- The old `cc-effects.ts` blended-`MonthlyEntry` engine is gone. Legacy CC `MonthlyEntry` rows from
  before the rework still exist and are read for historical-month dashboards, never written.

### Year projections (`/months`)
`src/app/(app)/months/page.tsx` builds the 12-month FY view. Unpopulated months are projected:
expense = sum of active monthly templates + yearly templates due that month; income = sum of active
income templates (with pending-amount promotion applied). `getProjectedIncome` respects scheduled
income changes. Falls back to the last actual month's `salaryIncome` if no income templates exist.

### Auth
NextAuth v5 (beta), Google OAuth + Prisma adapter, **JWT sessions** (encrypted cookie, no DB call per
request). The `jwt` callback puts role, isActive and plan dates in the token and re-reads them from
the DB every 5 minutes (`CLAIMS_TTL_MS`). Because those claims can be slightly stale, the plan gate
(`hasPlanAccess()` in `src/lib/access.ts`, used by the app layout and `requireApiUser()`) re-checks the
DB before blocking anyone. Use `getSession()` (request-deduped) in pages, not `auth()`.

### Speed rules
- `staleTimes.dynamic = 30` in `next.config.ts`: visited pages are reused for 30s on tab switches.
  `FreshAfterMutation` (in the app layout) marks the cache stale after any non-GET `/api/` call and
  refreshes the next page opened. Pages that edit via local state need nothing extra.
- Sync review is optimistic: the row hides on tap, `PATCH /api/gmail/parsed/[id]` runs in the
  background, side effects run in `after()`. Review rules live in `src/lib/gmail/review.ts`.
- Every page under `(app)` has a `loading.tsx`. Keep it that way for new pages.
- Run independent queries with `Promise.all`; no sequential awaits for unrelated data.

### Key utilities (`src/lib/utils.ts`)
- `CATEGORY_LABELS` / `CATEGORY_COLORS`: display name and hex color per category key
- `getCategoryDisplay` / `getCategoryColor`: handle custom category overrides
- `EXPENSE_CATEGORIES` / `INCOME_CATEGORIES`: typed arrays for UI chip lists

### Gmail sync (`src/lib/gmail/`)
Triggers: Pub/Sub push (`/api/gmail/webhook`), the Sync now button, the app shell on open
(`/api/gmail/refresh`, only if the last run is over 15 minutes old), and the daily cron full scan.
Pipeline per email: already seen? skip. No amount in text? drop (free). Regex template in
`known-templates.ts` (one per real bank format, tested)? use it. Otherwise Gemini, batched 8 per call.
- Each run writes `GmailConnection.lastSyncStats` (counts per outcome, `quotaHit`). Read it first when
  "transactions are missing".
- Sender reputation only skips non-financial senders that have never produced a transaction. Bank,
  card and payment senders are never skipped (the old 3-strike rule silently blocked Axis, HDFC, SBI).
- Gemini model is pinned (`MODEL` in `extract.ts`, override with `GEMINI_MODEL`). Never use a
  `-latest` alias: it was repointed in Oct 2026 to a model with a 20/day free quota. On a quota
  error the run stops calling Gemini and leaves the rest unseen for the next run.
  To check a key's tier: a 429 naming `generate_content_free_tier_requests` means that key's Cloud
  project has no billing linked, whatever the AI Studio account pays for.
- Classification helpers: Gemini gets the user's 40 most-used sub-category names (`labels`) so it
  reuses them; `recallMerchantCategories()` pre-fills from merchant memory, then past entries
  (exact, prefix, or same brand word); `reconcileClockTime()` fixes banks that print a 12-hour clock
  without AM/PM (ICICI) using the email's arrival time; `importHint()` flags own-account transfers
  and salary on /imports; receipts without a card number are matched as duplicates of the bank alert.
- Auto-add (`src/lib/gmail/auto-add.ts`): a debit up to Rs 5,000 from a merchant whose last 3
  entries had the same category, sub-category and card is approved during sync, unless it could be a
  duplicate or an own-account transfer. `ParsedTransaction.autoAddedAt` / `adHocItemId` drive the
  "Auto-added" list and Undo on /imports.
- A card spend whose last4 matches no card gets no card suggestion; /imports offers "Add card",
  and creating a card re-points pending imports with that last4.
- Google OAuth is in Testing mode: the Gmail token dies 7 days after connecting. `needsReauth`
  drives the red Sync badge and the /imports banner.

## Project-specific gotchas

- **DB migrations**: the database was bootstrapped with `db push` only (drift, no history). It is
  now baselined: `prisma/migrations/20260813133300_baseline/` represents everything up to that
  point, marked applied via `prisma migrate resolve --applied` (that command only writes a tracking
  row, it never ran SQL). From here on: schema changes go through `npm run db:migrate` (review the
  generated `migration.sql` before committing); apply elsewhere with `npm run db:migrate:deploy`. Do
  not use `db:push` for real schema changes anymore, it bypasses migration history, which is exactly
  what baselining fixed. Still fine for a disposable local experiment.
- **`templateType`** is in the schema and the generated client now. Older code still fetches
  templates without a `select` and filters `t.templateType === "INCOME"` in JavaScript; that is fine
  to keep, but it is no longer required.
- **Deleting a recurring item** with any payment history archives it (`isActive: false`) instead
  of deleting, because a hard delete cascades to past entries and their `CashPayment` rows and
  rewrites old months and the cash balance.
- After any `prisma/schema.prisma` change: `npm run db:migrate`, then fully restart `npm run dev`
  (the Prisma client singleton in `src/lib/db.ts` is cached per process).

## Environment

Requires `.env` (not committed):
- `DATABASE_URL`: Neon PostgreSQL (pooled)
- `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET`: Google OAuth
- `AUTH_SECRET`: NextAuth secret
- `NEXT_PUBLIC_VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` (a `mailto:` URL): Web Push. All three are required, missing any one silently disables every push notification (`initVapid` logs a one-time error).
- `GEMINI_API_KEY`: Gmail transaction extraction. Optional `GEMINI_MODEL` overrides the pinned model.
- `GMAIL_WEBHOOK_SECRET` / `GMAIL_PUBSUB_TOPIC`: Gmail push (Pub/Sub) sync
- `CRON_SECRET`: authorizes the Vercel Cron routes

## Deployment

Personal project.

- **GitHub**: `RevanthR/personal-finance`. Remote uses SSH host alias `github-revanthr`
  (`~/.ssh/config` → key `~/.ssh/id_ed25519_personal`, revanth.rallabandi@gmail.com):
  `git@github-revanthr:RevanthR/personal-finance.git`.
- **Vercel**: project `personal-finance`, team orgId `team_rrXFtxqdcFt5FUqOUGRYSFIo` (Revanth's
  personal Vercel account).
- **Normal deploy**: commit, `git push origin main`, let Vercel auto-build. Verify in the dashboard.
- **Do not run a bare `vercel` command.** The global CLI login on this machine is shared and usually
  logged into a client account. If a manual deploy is genuinely needed, use an account-scoped token:
  `npx vercel@latest deploy --prod --token "$VERCEL_TOKEN" --scope team_rrXFtxqdcFt5FUqOUGRYSFIo`,
  and check `.vercelignore` first so no local-only `.env` value leaks to prod.
- **DB migrations**: Vercel does not run them. After a schema change run `npm run db:migrate:deploy`
  against the production `DATABASE_URL` yourself.
- `npx tsc --noEmit` before every commit.
