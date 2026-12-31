import type { Context, Hono } from "hono";
import { randomBytes } from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays, detailedSpending, displayBalance, incomeRows, isIsoDate, isLiability, isOnBudgetCash, localDate, multiplyDecimalByMinor, presetSpendingRange, spendingFeedRows, spendingLayouts, spendingRangeError, spendingRows, toCsv, type WorkspacePayload, type WorkspaceRecord } from "@budgetcents/domain";
import { id, nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, audit, canWrite, guidanceFor, loadSpace, lockHousehold, requireMember, type Actor, type Loaded } from "./finance.js";
import { coverageFor } from "./household-tools.js";
import { expectedIncomeEvents } from "./income.js";
import { evidenceZip } from "./evidence-zip.js";
import { findRecurringCharges, groupBalances, invoiceTotals, merchantKey, refundProgress } from "@budgetcents/domain/finance-expansion";
import { commerceCandidates, commerceReference, isWalletAsset, maskPaymentReference, rentalRecordError, taxWorksheet, walletAssetKey } from "@budgetcents/domain/operations";
import { longPlanError } from "@budgetcents/domain/lifetime-plan";
import { emergencyGrant, mountEmergencyHandoffs } from "./emergency-handoffs.js";
import { mountInvoiceService, saveInvoiceDepositLinks } from "./invoice-service.js";
import { mountFinancialConnector } from "./financial-connector.js";
import { mountPortfolioCapture } from "./portfolio-capture.js";
import { fetchFundProfile } from "./providers/fund-profile.js";
import { serviceContactUrl } from "@budgetcents/domain/service-savings";
import { mountServiceContacts } from "./service-contacts.js";
import { mountLegalDocumentCases } from "./legal-documents.js";
import { publicWallet, readWalletBalance, readAddressActivity } from "./wallet-balances.js";
import { amazonChargeSuggestions, amazonGroupError } from "@budgetcents/domain/amazon-matching";
import { performanceError } from "@budgetcents/domain/performance";
import { benchmarkSymbol, loadMonthlyBenchmark, type BenchmarkSymbol } from "./benchmark-provider.js";

const identifier = z.string().min(1).max(180);
const label = z.string().trim().min(1).max(150);
const small = z.string().trim().max(500);
const notes = z.string().max(6000);
const date = z.string().refine(isIsoDate, "Enter a valid date.");
const optionalDate = z.union([date, z.literal("")]);
const money = z.number().int().min(0).max(1e13);
const signedMoney = z.number().int().min(-1e13).max(1e13);
const year = z.number().int().min(1900).max(2200);
const bps = z.number().int().min(0).max(10000);
const returnBps = z.number().int().min(-10000).max(50000);
const inflationBps = z.number().int().min(-5000).max(15000);
const ids = z.array(identifier).max(100).refine((values) => new Set(values).size === values.length, "Each item can be selected once.");
const task = z.object({ key: identifier, label, date: optionalDate, owner: small, done: z.boolean(), amountMinor: money.optional() });
const tasks = z.array(task).max(100).refine((values) => new Set(values.map((item) => item.key)).size === values.length, "Each task needs a unique identifier.");
const horizon = z.number().int().min(7).max(180);
const rule = z.object({ id: identifier, defer: z.boolean(), feeMinor: money, annualRate: z.number().min(0).max(1000) });
const uniqueRows = <T extends { key: string }>(values: T[]) => new Set(values.map((item) => item.key)).size === values.length;
const instrumentLabel = label.transform(maskPaymentReference);
const venmoDetails = z.object({ from: label.optional(), to: label.optional(), type: label.optional(),
  fundingSource: instrumentLabel.optional(), destination: instrumentLabel.optional(), feeMinor: money.optional() });
const commerceRow = z.object({ key: identifier, reference: label, orderId: label.optional(), date, currency: z.string().regex(/^[A-Z]{3}$/),
  amountMinor: signedMoney.refine((value) => value !== 0, "Enter a nonzero amount."), description: small, transactionId: small, venmo: venmoDetails.optional() });
const nonemptyIds = ids.refine((values) => values.length > 0, "Select at least one item.");
const commerceGroup = z.object({ key: identifier, rowKeys: nonemptyIds, transactionIds: nonemptyIds });
const payload = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("performance"), currency: z.string().regex(/^[A-Z]{3}$/),
    values: z.array(z.object({ date, valueMinor: money, externalFlowMinor: signedMoney })).max(360),
    benchmark: z.object({ name: small, source: z.enum(["manual", "alpha-vantage"]),
      points: z.array(z.object({ date, level: z.number().min(1e-12).max(1e12) })).max(600) }),
  }),
  z.object({ kind: z.literal("fund-review"), assessments: z.array(z.object({
    key: identifier, holdingId: identifier, expenseBps: bps.nullable(), stressBps: returnBps.nullable(), source: small,
    constituents: z.array(z.object({ symbol: z.string().regex(/^[A-Z][A-Z0-9.\-]{0,19}$/), weightBps: bps.positive() })).max(200)
      .refine((rows) => new Set(rows.map((row) => row.symbol)).size === rows.length && rows.reduce((sum, row) => sum + row.weightBps, 0) <= 10000,
        "Enter distinct constituents with combined weights no greater than 100%.").optional(),
    profileObservedAt: z.iso.datetime().optional(),
  })).max(200).refine(uniqueRows) }),
  z.object({ kind: z.literal("wallet-book"), wallets: z.array(z.object({
    key: identifier, label, chain: z.enum(["bitcoin", "solana", "ethereum"]), address: z.string().trim().min(26).max(90), tokenAddress: z.string().trim().min(26).max(90).optional(),
  })).max(25).refine(uniqueRows) }),
  z.object({
    kind: z.literal("long-plan"), currency: z.string().regex(/^[A-Z]{3}$/), startYear: year, years: z.number().int().min(1).max(80), retirementYear: year,
    cashMinor: money, investmentsMinor: money, traditionalMinor: money, rothMinor: money, debtMinor: money, annualDebtPaymentMinor: money, debtBps: bps,
    workingIncomeMinor: money, retirementIncomeMinor: money, livingMinor: money, healthMinor: money, postRetirementHealthMinor: money, reserveMinor: money,
    growthBps: returnBps, inflationBps, stateTaxBps: bps, terminalTaxBps: bps, deductionMinor: money,
    brackets: z.array(z.object({ key: identifier, startsMinor: money, rateBps: bps })).max(12).refine(uniqueRows),
    overrides: z.array(z.object({ key: identifier, year, incomeMinor: money.optional(), spendingMinor: money.optional(), healthcareMinor: money.optional(),
      subsidyMinor: money.optional(), deductionMinor: money.optional(), traditionalDrawMinor: money.optional(), conversionMinor: money.optional(), oneTimeMinor: signedMoney.optional(),
      stateRateBps: bps.optional(), stateDeductionMinor: money.optional(), magiAdjustmentMinor: signedMoney.optional(),
      marketplace: z.object({ size: z.number().int().min(1).max(20), eligible: z.boolean(), months: z.number().int().min(1).max(12),
        benchmarkMonthlyMinor: money.positive(), planMonthlyMinor: money.positive(), povertyOverrideMinor: money.positive().optional() }).optional(),
      medicare: z.object({ months: z.number().int().min(1).max(12), beneficiaries: z.number().int().min(1).max(2), partD: z.boolean(),
        separateLivedTogether: z.boolean().optional(), priorMagiMinor: money.optional() }).optional(),
    })).max(80).refine(uniqueRows),
    history: z.array(z.object({ year, returnBps, inflationBps })).max(100),
    historicalMix: z.object({ series: z.literal("tsp-cpi-u-2025"), first: year, last: year,
      weights: z.object({ g: bps, f: bps, c: bps, s: bps, i: bps }), rebalance: z.enum(["annual", "drift"]),
    }).optional(),
    federalFiling: z.enum(["single", "joint", "separate", "head"]).optional(),
    rothBudget: z.object({ first: year, last: year, extraTaxMinor: money, protectHealthBenefits: z.boolean().optional() }).optional(),
    ira: z.object({ birthYear: year, requiredAge: z.union([z.literal(72), z.literal(73), z.literal(75)]), basisMinor: money }).optional(),
  }),
  z.object({ kind: z.literal("commerce"), provider: z.enum(["amazon", "venmo"]), rows: z.array(commerceRow).max(100).refine(uniqueRows),
    groups: z.array(commerceGroup).max(100).refine(uniqueRows).optional() }),
  z.object({
    kind: z.literal("tax-mapping"), year: z.number().int().min(1900).max(2200), accountId: small,
    mappings: z.array(z.object({ key: identifier, source: z.enum(["category", "code", "income"]), sourceId: small, form: label, line: label, label: small })).max(150).refine(uniqueRows),
  }),
  z.object({
    kind: z.literal("rental"), location: small, currency: z.string().regex(/^[A-Z]{3}$/),
    leases: z.array(z.object({ key: identifier, unit: label, tenant: label, firstDue: date, ends: date, rentMinor: money.positive() })).max(40).refine(uniqueRows),
    entries: z.array(z.object({ key: identifier, lease: small, date, rentDue: optionalDate, kind: z.enum(["rent", "expense", "deposit", "deposit-return"]), amountMinor: money.positive(), description: small })).max(300).refine(uniqueRows),
    jobs: z.array(z.object({ key: identifier, title: label, due: optionalDate, status: z.enum(["open", "scheduled", "closed"]) })).max(75).refine(uniqueRows),
  }),
  z.object({ kind: z.literal("return"), purchaseId: identifier, expectedMinor: money.positive(), dueDate: date, reference: small, refundIds: ids, cancelled: z.boolean(), notes }),
  z.object({
    kind: z.literal("spending-report"), period: z.enum(["fixed", "month", "last-month", "90-days", "year", "last-year"]), layout: z.enum(spendingLayouts).optional(),
    filters: z.object({ from: date, to: date, accountId: small.optional(), bucketId: small.optional(), group: small.optional(), merchant: small.optional(),
      merchantGroup: small.optional(), tag: small.optional(), q: small.optional(), review: small.optional() }),
  }),
  z.object({
    kind: z.literal("group-expenses"),
    people: z.array(z.object({ key: identifier, name: label })).max(12).refine(uniqueRows),
    expenses: z.array(z.object({ key: identifier, date, label, payer: identifier, amountMinor: money.positive(),
      split: z.enum(["equal", "weighted", "exact"]), shares: z.array(z.object({ person: identifier, value: money })).min(1).max(12) })).max(100).refine(uniqueRows),
    settlements: z.array(z.object({ key: identifier, date, from: identifier, to: identifier, amountMinor: money.positive() })).max(100).refine(uniqueRows),
  }),
  z.object({
    kind: z.literal("invoice"), currency: z.string().regex(/^[A-Z]{3}$/).optional(), number: label, issuer: label, customer: label, issueDate: date, dueDate: date,
    state: z.enum(["draft", "issued", "void"]), taxBps: z.number().int().min(0).max(10000), notes,
    items: z.array(z.object({ key: identifier, description: label, quantity: z.number().int().min(1).max(10000), unitMinor: z.number().int().min(0).max(100000000) })).max(50).refine(uniqueRows),
    payments: z.array(z.object({ key: identifier, date, amountMinor: money.positive(), reference: small, transactionId: identifier.optional(),
      processorReceipt: z.object({ processor: z.enum(["stripe", "paypal"]), id: z.string().trim().regex(/^[A-Za-z0-9_-]{4,150}$/) }).optional(),
    })).max(100).refine(uniqueRows),
  }),
  z.object({ kind: z.literal("mileage"), year: z.number().int().min(1900).max(2200), unit: z.enum(["mi", "km"]), rateMinor: z.number().min(0).max(100000), trips: z.array(z.object({ key: identifier, date, origin: label, destination: label, purpose: small, distanceHundredths: z.number().int().min(1).max(10000000), business: z.boolean(), parkingMinor: money, tollsMinor: money })).max(365).refine(uniqueRows), }),
  z.object({ kind: z.literal("commitment"), committedMinor: money, events: z.array(z.object({ key: identifier, date, label, type: z.enum(["call", "distribution"]), amountMinor: money.positive(), settled: z.boolean() })).max(150).refine(uniqueRows), notes }),
  z.object({ kind: z.literal("grant"), grantType: z.enum(["rsu", "iso", "nso", "shares"]), ticker: label, grantDate: date, expiration: optionalDate, grantedUnits: z.number().int().min(1).max(10000000), sharePriceMinor: z.number().int().min(0).max(100000000), strikeMinor: z.number().int().min(0).max(100000000), withholdingBps: z.number().int().min(0).max(10000), vesting: z.array(z.object({ key: identifier, date, units: z.number().int().min(1).max(10000000) })).max(150).refine(uniqueRows), notes }),
  z.object({ kind: z.literal("payments"), accountId: identifier, days: horizon, bufferMinor: money, essentialsMinor: money, useExpectedPay: z.boolean(), rules: z.array(rule).max(150), goal: z.enum(["deadline", "fees", "interest", "smallest"]), tasks }),
  z.object({ kind: z.literal("scenario"), accountId: z.string().max(180), days: horizon, includeExpectedIncome: z.boolean(), changes: z.array(z.object({ key: identifier, label, date, amountMinor: signedMoney, kind: z.enum(["income", "expense", "goal", "debt"]), replacesId: identifier.optional(), interestChangeMinor: signedMoney.optional(), goalId: identifier.optional() })).max(100).refine((items) => {
    const targets = items.flatMap((item) => item.replacesId ? [item.replacesId] : []);
    return new Set(targets).size === targets.length && new Set(items.map((item) => item.key)).size === items.length;
  }, "Each existing forecast event may be changed once."), tasks }),
  z.object({ kind: z.literal("policy"), insurer: label, policyReference: small, contact: small, renews: optionalDate, deductibleMinor: money, limitMinor: money, basis: z.enum(["replacement", "actual-cash-value", "unknown"]), riders: notes, notes }),
  z.object({ kind: z.literal("claim"), policyId: z.string().max(180), incidentDate: date, reference: small, status: z.enum(["preparing", "submitted", "settled"]), items: z.array(z.object({ assetId: identifier, name: label, serial: small, condition: small, quantity: z.number().int().min(1).max(1e6), resaleMinor: money.nullable(), replacementMinor: money.nullable(), valuationDate: optionalDate, documentIds: ids })).max(90).refine((items) => new Set(items.map((item) => item.assetId)).size === items.length, "Select an asset only once."), expenseIds: ids, reimbursementIds: ids, notes }),
  z.object({ kind: z.literal("handoff"), recipientId: z.string().max(180), expires: optionalDate, tasks, contacts: notes, instructions: notes, documentIds: ids }),
  z.object({ kind: z.literal("advisor-case"), recipientId: z.string().max(180), expires: optionalDate, agenda: notes,
    meeting: z.iso.datetime().or(z.literal("")), metrics: z.array(z.object({ key: identifier, label, amountMinor: signedMoney, currency: z.string().regex(/^[A-Z]{3}$/) })).max(20).refine(uniqueRows),
    messages: z.array(z.object({ id: identifier, by: z.enum(["owner", "advisor"]), sentAt: z.iso.datetime(), text: z.string().min(1).max(2000) })).max(100),
  }),
  z.object({
    kind: z.literal("service-savings"), intent: z.enum(["cancel", "negotiate", "switch"]), provider: label,
    currency: z.string().regex(/^[A-Z]{3}$/), currentMonthlyMinor: money, horizonMonths: z.number().int().min(1).max(60),
    supportLink: z.string().max(1500).refine(serviceContactUrl), supportEmail: z.string().email().max(250).or(z.literal("")),
    offers: z.array(z.object({ key: identifier, provider: label, link: z.string().max(1500).refine(serviceContactUrl),
      monthlyMinor: money, introductoryMinor: money, introductoryMonths: z.number().int().min(0).max(60),
      upfrontMinor: money, exitMinor: money, expires: optionalDate })).max(20).refine(uniqueRows),
    selectedOffer: small, activity: z.array(z.object({ key: identifier, date, status: z.enum(["requested", "followed-up", "confirmed", "declined"]),
      evidence: z.string().trim().min(1).max(500) })).max(50).refine(uniqueRows),
    effectiveDate: optionalDate, confirmedMonthlyMinor: money.nullable(),
  }).superRefine((value, ctx) => {
    const last = value.activity.at(-1);
    if (value.activity.length && value.activity[0].status !== "requested") ctx.addIssue({ code: "custom", message: "Record the initial request first." });
    if (value.activity.some((item, index) => index > 0 && (item.date < value.activity[index - 1].date ||
      item.status === "requested" || ["confirmed", "declined"].includes(value.activity[index - 1].status)))) {
      ctx.addIssue({ code: "custom", message: "Use chronological updates and stop after the provider's final response." });
    }
    const selected = value.offers.find((offer) => offer.key === value.selectedOffer);
    if (value.selectedOffer && !selected) ctx.addIssue({ code: "custom", message: "Choose an offer saved in this case." });
    if (last?.status === "confirmed") {
      if (!value.effectiveDate || value.effectiveDate < last.date || value.confirmedMonthlyMinor == null ||
        (value.intent === "cancel" && value.confirmedMonthlyMinor !== 0) ||
        (value.intent === "switch" && (!selected || (selected.expires && selected.expires < value.activity[0].date)))) {
        ctx.addIssue({ code: "custom", message: "Record the confirmed effective date and price, and choose an eligible offer when switching." });
      }
    } else if (value.effectiveDate || value.confirmedMonthlyMinor != null) {
      ctx.addIssue({ code: "custom", message: "Record the provider confirmation before saving an effective date or confirmed price." });
    }
  }),
]);
type Row = { id: string; household_id: string; space_id: string; owner_user_id: string; recipient_user_id: string | null; expires_on: string | null; kind: WorkspacePayload["kind"]; title: string; payload_json: string; version: number; updated_at: string };
type Evidence = { id: string; filename: string; data_base64: string };
type GroupAccess = { id: string; permission: "view" | "edit" };
const groupGrants = `SELECT g.record_id AS id,g.permission FROM group_expense_access g
  JOIN users u ON u.id=g.member_user_id AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
  WHERE g.household_id=$1 AND g.member_user_id=$2`;

function commerceLedger(loaded: Loaded) {
  return loaded.input.transactions.filter((txn) => !txn.deleted && txn.date <= loaded.input.asOf && txn.bankStatus === "posted"
    && loaded.visibleAccountIds.has(txn.accountId) && !["opening", "reconciliation"].includes(txn.type));
}

function view(row: Row, userId: string): WorkspaceRecord {
  return { id: row.id, title: row.title, version: Number(row.version), updatedAt: row.updated_at, owned: row.owner_user_id === userId, payload: payload.parse(JSON.parse(row.payload_json)) };
}

export function mountPlanningWorkspaces(app: Hono, db: Database, actor: (context: Context) => Promise<Actor>, limit: (key: string, max: number) => void) {
  const base = "/api/households/:hid/planning-workspaces";
  mountEmergencyHandoffs(app, db, actor);
  mountInvoiceService(app, db, actor);
  mountFinancialConnector(app, db, actor, limit);
  mountPortfolioCapture(app, db, actor);
  mountServiceContacts(app, db, actor, limit);
  mountLegalDocumentCases(app, db, actor, limit);
  const benchmarkCache = new Map<BenchmarkSymbol, { until: number; points: ReturnType<typeof loadMonthlyBenchmark> }>();
  app.use(base, bodyLimit({ maxSize: 160_000 }));
  app.use(`${base}/documents`, bodyLimit({ maxSize: 8_200_000 }));
  async function context(c: Context) {
    const me = await actor(c), hid = c.req.param("hid")!;
    const member = await requireMember(db, me.id, hid);
    return { me, hid, today: localDate(member.timeZone) };
  }
  app.get(`${base}/benchmark-data`, async (c) => {
    const { me, today } = await context(c);
    c.header("Cache-Control", "no-store");
    const apiKey = process.env.ALPHA_VANTAGE_API_KEY;
    if (!c.req.query("symbol")) return c.json({ configured: !!apiKey });
    const symbol = benchmarkSymbol.parse(c.req.query("symbol"));
    if (!apiKey) throw new ApiError(503, "Provider needed. Configure Alpha Vantage or import a benchmark CSV.");
    limit(`benchmark-data:${me.id}`, 6);
    let item = benchmarkCache.get(symbol);
    if (!item || item.until <= Date.now()) {
      const points = loadMonthlyBenchmark(symbol, apiKey).catch((error) => { benchmarkCache.delete(symbol); throw error; });
      item = { points, until: Date.now() + 60 * 60 * 1000 };
      benchmarkCache.set(symbol, item);
    }
    return c.json({ configured: true, name: symbol, points: (await item.points).filter((point) => point.date <= today) });
  });
  const profileCache = new Map<string, { until: number; data: ReturnType<typeof fetchFundProfile> }>();
  app.get(`${base}/fund-profile`, async (c) => {
    const { me, hid } = await context(c);
    const key = process.env.ALPHA_VANTAGE_API_KEY;
    c.header("Cache-Control", "no-store");
    if (!c.req.query("holdingId")) return c.json({ configured: !!key });
    if (!key) throw new ApiError(503, "Provider needed. Configure Alpha Vantage or import holdings from a fund document.");
    const holdingId = identifier.parse(c.req.query("holdingId"));
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const [holding] = await db.query<{ symbol: string }>("SELECT symbol FROM holdings WHERE id=$1 AND household_id=$2 AND account_id=ANY($3::text[])",
      [holdingId, hid, [...loaded.visibleAccountIds]]);
    if (!holding) throw new ApiError(404, "Holding unavailable.");
    limit(`fund-profile:${me.id}`, 6);
    const symbol = holding.symbol.toUpperCase();
    let item = profileCache.get(symbol);
    if (!item || item.until <= Date.now()) {
      if (profileCache.size >= 100) profileCache.delete(profileCache.keys().next().value!);
      const data = fetchFundProfile(symbol, key).catch((error) => { profileCache.delete(symbol); throw error; });
      item = { until: Date.now() + 3600000, data };
      profileCache.set(symbol, item);
    }
    return c.json({ configured: true, ...await item.data });
  });
  async function readRow(hid: string, userId: string, today: string, recordId: string) {
    const [row] = await db.query<Row>(`SELECT w.* FROM planning_workspaces w LEFT JOIN emergency_handoffs e ON e.record_id=w.id WHERE w.household_id=$1 AND w.id=$2 AND (
      w.owner_user_id=$3 OR (w.kind IN ('handoff','advisor-case') AND w.recipient_user_id=$3 AND w.expires_on>=$4
        AND EXISTS (SELECT 1 FROM memberships m WHERE m.household_id=w.household_id AND m.user_id=w.owner_user_id)
        AND EXISTS (SELECT 1 FROM users u WHERE u.id=$3 AND u.email_verified_at IS NOT NULL AND u.deleted_at IS NULL))
        OR (w.kind='handoff' AND ${emergencyGrant("$3", "$5")}))`, [hid, recordId, userId, today, nowIso()]);
    if (!row) throw new ApiError(404, "Planning record unavailable.");
    return row;
  }
  const feeds = `${base}/:id/read-tokens`;
  const publicFeed = "/api/v1/saved-spending";
  function savedReportView(loaded: Loaded, row: Row, userId: string) {
    const saved = view(row, userId).payload;
    if (saved.kind !== "spending-report" || (saved.filters.accountId && !loaded.visibleAccountIds.has(saved.filters.accountId))) return null;
    const filters = saved.period === "fixed" ? saved.filters : { ...saved.filters, ...presetSpendingRange(saved.period, loaded.input.asOf) };
    const scopedIds = new Set(loaded.input.accounts.filter((account) => account.spaceId === row.space_id && loaded.visibleAccountIds.has(account.id)).map(({ id }) => id));
    const scopedInput = { ...loaded.input, transactions: loaded.input.transactions.filter((txn) => scopedIds.has(txn.accountId)) };
    const report = detailedSpending(scopedInput, filters);
    const layout = saved.layout ?? "transactions";
    return { from: report.from, to: report.to, currency: report.currency, layout, ...spendingFeedRows(report, layout) };
  }

  async function reportOwner(c: Context) {
    const { me, hid, today } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const report = await readRow(hid, me.id, today, c.req.param("id")!);
    if (report.owner_user_id !== me.id || report.space_id !== loaded.spaceId || report.kind !== "spending-report") throw new ApiError(404, "Saved spending report unavailable.");
    return { report, loaded, me };
  }
  app.get(`${base}/:id/report-output`, async (c) => {
    const { report, loaded, me } = await reportOwner(c);
    const result = savedReportView(loaded, report, me.id);
    if (!result) throw new ApiError(404, "The selected report account is unavailable.");
    if (c.req.query("format") === "csv") {
      const csv = result.rows.length ? toCsv(result.rows) : `${result.columns.join(",")}\n`;
      return c.body(csv, 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="saved-spending.csv"' });
    }
    return c.json({ ...result, rows: result.rows.slice(0, 25), rowCount: result.rows.length });
  });
  app.get(feeds, async (c) => {
    const { report } = await reportOwner(c);
    const tokens = await db.query(`SELECT id,label,created_at,expires_at,last_read_at FROM report_read_tokens WHERE record_id=$1 AND record_version=$2 AND expires_at>$3 ORDER BY created_at DESC`, [report.id, report.version, nowIso()]);
    return c.json({ path: publicFeed, tokens });
  });
  app.post(feeds, bodyLimit({ maxSize: 4000 }), async (c) => {
    const body = z.object({ label, validDays: z.number().int().min(1).max(90) }).parse(await c.req.json());
    const hid = c.req.param("hid")!;
    const issued = await db.tx(async () => {
      await lockHousehold(db, hid);
      const { report } = await reportOwner(c);
      const issuedAt = nowIso();
      await db.query("DELETE FROM report_read_tokens WHERE record_id=$1 AND (expires_at<=$2 OR record_version<>$3)", [report.id, issuedAt, report.version]);
      const [count] = await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM report_read_tokens WHERE record_id=$1", [report.id]);
      if (Number(count.count) >= 10) throw new ApiError(409, "Revoke a key before adding another one for this report.");
      const token = `bhq_report_${randomBytes(32).toString("base64url")}`;
      const expiresAt = new Date(Date.parse(issuedAt) + body.validDays * 86_400_000).toISOString();
      await db.query(`INSERT INTO report_read_tokens(id,record_id,record_version,token_hash,label,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [id(), report.id, report.version, sha256(token), body.label, issuedAt, expiresAt]);
      return { token, expiresAt, path: publicFeed };
    });
    return c.json(issued, 201);
  });
  app.delete(`${feeds}/:tokenId`, async (c) => {
    await db.tx(async () => {
      await lockHousehold(db, c.req.param("hid")!);
      const { report } = await reportOwner(c);
      await db.query("DELETE FROM report_read_tokens WHERE id=$1 AND record_id=$2", [c.req.param("tokenId"), report.id]);
    });
    return c.json({ ok: true });
  });
  app.get(publicFeed, async (c) => {
    const format = z.enum(["json", "csv"]).parse(c.req.query("format") ?? "json");
    const credential = c.req.header("Authorization")?.match(/^Bearer (bhq_report_[A-Za-z0-9_-]{43})$/i)?.[1];
    const unavailable = () => new ApiError(401, "A valid report key is required.");
    if (!credential) throw unavailable();
    const hash = sha256(credential);
    const [hint] = await db.query<{ household_id: string }>(`SELECT w.household_id FROM report_read_tokens t JOIN planning_workspaces w ON w.id=t.record_id WHERE t.token_hash=$1`, [hash]);
    if (!hint) throw unavailable();
    const result = await db.tx(async () => {
      const hid = hint.household_id;
      await lockHousehold(db, hid);
      const [row] = await db.query<Row & { token_id: string }>(`SELECT w.*,t.id AS token_id FROM report_read_tokens t
        JOIN planning_workspaces w ON w.id=t.record_id AND w.version=t.record_version
        JOIN users u ON u.id=w.owner_user_id AND u.deleted_at IS NULL
        JOIN memberships m ON m.household_id=w.household_id AND m.user_id=w.owner_user_id
        WHERE t.token_hash=$1 AND t.expires_at>$2 AND w.kind='spending-report'`, [hash, nowIso()]);
      if (!row) throw unavailable();
      limit(`saved-spending:${row.token_id}`, 12);
      const reporter: Actor = { id: row.owner_user_id, email: "", displayName: "", locale: "en-US", timeZone: "UTC", theme: "", privacyMode: false, aiEnabled: false, weekStart: 0 };
      const loaded = await loadSpace(db, reporter, hid, row.space_id);
      const report = savedReportView(loaded, row, reporter.id);
      if (!report) throw unavailable();
      await db.query("UPDATE report_read_tokens SET last_read_at=$1 WHERE id=$2", [nowIso(), row.token_id]);
      return report;
    });
    if (format === "csv") {
      const csv = result.rows.length ? toCsv(result.rows) : `${result.columns.join(",")}\n`;
      return c.body(csv, 200, { "Content-Type": "text/csv; charset=utf-8", Vary: "Authorization" });
    }
    c.header("Vary", "Authorization");
    return c.json(result);
  });

  app.get(`${base}/snapshot`, async (c) => {
    const { me, hid } = await context(c);
    const days = horizon.parse(Number(c.req.query("days") ?? 45));
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const accountId = c.req.query("accountId") || "";
    const accounts = loaded.input.accounts.filter((account) => loaded.visibleAccountIds.has(account.id) && isOnBudgetCash(account) && account.currency === loaded.member.currency);
    const account = accounts.find((item) => item.id === accountId);
    if (accountId && !account) throw new ApiError(404, "Cash account unavailable.");
    const start = loaded.input.asOf;
    const events = [...guidanceFor(loaded, days).events, ...await expectedIncomeEvents(db, me, hid, loaded.spaceId, start)]
      .filter((event) => event.date >= start && event.date < addDays(start, days) && (!accountId || event.accountId === accountId));
    const coverage = await coverageFor(db, loaded, Number(start.slice(0, 4)), accountId || undefined);
    const watched = coverage.accounts.filter((item) => !accountId ? coverage.requiredAccountIds.includes(item.accountId) : item.accountId === accountId);
    const unverified = watched.filter((item) => !item.statements.some((statement) => statement.verified && statement.end >= addDays(start, -45))).map(({ accountId, name }) => ({ accountId, name }));
    const goalRows = await db.query<{ id: string; bucket_id: string; name: string; target_minor: number; target_date: string | null }>("SELECT id,bucket_id,name,target_minor,target_date FROM goals WHERE space_id=$1 AND archived=0 ORDER BY name,id", [loaded.spaceId]);
    const goals = goalRows.flatMap((goal) => {
      const bucket = loaded.budget.buckets.find((item) => item.bucketId === goal.bucket_id);
      return bucket ? [{ id: goal.id, name: goal.name, targetMinor: Number(goal.target_minor), targetDate: goal.target_date, availableMinor: bucket.availableMinor }] : [];
    });
    c.header("Cache-Control", "no-store");
    return c.json({ asOf: start, days, startingMinor: account ? displayBalance(account, loaded.balanceTransactions, start) : loaded.budget.cashPoolMinor,
      events, accounts: accounts.map(({ id, name }) => ({ id, name })), unverified, goals, currency: loaded.member.currency, spaceId: loaded.spaceId });
  });

  app.get(`${base}/recurring`, async (c) => {
    const { me, hid, today } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const charges = loaded.input.transactions.filter((txn) => !txn.deleted && txn.bankStatus === "posted" && txn.type === "expense" && !txn.counterAccountId && txn.currency === loaded.member.currency && loaded.visibleAccountIds.has(txn.accountId) && txn.date >= addDays(today, -1500));
    const existing = loaded.input.schedules ?? [];
    const dismissals = await db.query<{ merchant_key: string }>("SELECT merchant_key FROM recurring_suggestion_dismissals WHERE user_id=$1 AND space_id=$2", [me.id, loaded.spaceId]);
    const dismissed = new Set(dismissals.map((item) => item.merchant_key));
    const suggestions = findRecurringCharges(charges, today).filter((suggestion) => !existing.some((schedule) => !schedule.archived && schedule.direction === "outflow" && (!schedule.accountId || schedule.accountId === suggestion.accountId) && [schedule.name, schedule.payee ?? ""].some((name) => merchantKey(name) === merchantKey(suggestion.payee))));
    c.header("Cache-Control", "no-store");
    return c.json({ spaceId: loaded.spaceId, suggestions: suggestions.slice(0, 100).map((item) => ({ ...item, dismissed: dismissed.has(item.key) })) });
  });

  app.post(`${base}/recurring`, bodyLimit({ maxSize: 4000 }), async (c) => {
    const { me, hid } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const { key, dismissed } = z.object({ key: z.string().min(1).max(400), dismissed: z.boolean() }).parse(await c.req.json());
    if (dismissed) {
      await db.tx(async () => {
        await lockHousehold(db, hid);
        await requireMember(db, me.id, hid);
        const [count] = await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM recurring_suggestion_dismissals WHERE user_id=$1 AND space_id=$2", [me.id, loaded.spaceId]);
        if (Number(count.count) >= 2000) throw new ApiError(400, "Restore a dismissed suggestion before dismissing another.");
        await db.query("INSERT INTO recurring_suggestion_dismissals(user_id,space_id,merchant_key) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [me.id, loaded.spaceId, key]);
      });
    } else await db.query("DELETE FROM recurring_suggestion_dismissals WHERE user_id=$1 AND space_id=$2 AND merchant_key=$3", [me.id, loaded.spaceId, key]);
    return c.json({ ok: true });
  });

  app.get(`${base}/returns`, async (c) => {
    const { me, hid, today } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const rows = await db.query<Row>("SELECT * FROM planning_workspaces WHERE household_id=$1 AND space_id=$2 AND owner_user_id=$3 AND kind='return'", [hid, loaded.spaceId, me.id]);
    const visible = loaded.input.transactions.filter((txn) => !txn.deleted && txn.date <= today && txn.bankStatus === "posted" && loaded.visibleAccountIds.has(txn.accountId) && txn.currency === loaded.member.currency);
    const purchases = visible.filter((txn) => txn.type === "expense" && txn.amountMinor < 0 && !txn.counterAccountId);
    const saved = rows.flatMap((row): unknown[] => {
      const record = view(row, me.id);
      if (record.payload.kind !== "return") return [];
      const value = record.payload;
      const purchase = purchases.find((item) => item.id === value.purchaseId);
      if (!purchase) return [{ id: record.id, unavailable: true }];
      const refunds = visible.filter((txn) => txn.type === "refund" && txn.amountMinor > 0 && txn.date >= purchase.date && (txn.refundOfId === purchase.id || (!txn.refundOfId && value.refundIds.includes(txn.id))));
      const postedMinor = refunds.reduce((total, txn) => total + txn.amountMinor, 0);
      return [{ id: record.id, unavailable: false, postedMinor, ...refundProgress(value.expectedMinor, postedMinor, value.dueDate, today, value.cancelled), refunds: refunds.map(({id, payee, date, amountMinor}) => ({id, payee, date, amountMinor})) }];
    });
    const recent = (rows: typeof visible) => rows.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 150).map(({id, payee, date, amountMinor}) => ({id, payee, date, amountMinor}));
    c.header("Cache-Control", "no-store");
    return c.json({ today, saved, purchases: recent(purchases), refunds: recent(visible.filter((txn) => txn.type === "refund" && txn.amountMinor > 0 && !txn.refundOfId)) });
  });

  app.get(`${base}/verification`, async (c) => {
    const { me, hid } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const year = z.coerce.number().int().min(1900).max(2200).parse(c.req.query("year") ?? loaded.input.asOf.slice(0, 4));
    const coverage = await coverageFor(db, loaded, year);
    const links = await db.query<{ label: string; cache_fetched_at: string | null }>("SELECT label,cache_fetched_at FROM bank_links WHERE household_id=$1 AND user_id=$2 AND revoked_at IS NULL", [hid, me.id]);
    const accounts = coverage.accounts.map((account) => {
      const transactions = loaded.balanceTransactions.filter((txn) => !txn.deleted && txn.accountId === account.accountId && txn.date.startsWith(`${year}-`));
      const candidates = new Map<string, typeof transactions>();
      for (const txn of transactions) {
        if (txn.bankStatus !== "posted" || !txn.importBatchId || txn.type === "opening" || txn.counterAccountId || !txn.payee.trim()) continue;
        const key = `${txn.date}:${txn.amountMinor}:${txn.payee.trim().toLowerCase()}`;
        candidates.set(key, [...(candidates.get(key) ?? []), txn]);
      }
      const overlap = [...candidates.values()].filter((rows) => new Set(rows.map((txn) => txn.importBatchId)).size > 1).slice(0, 50)
        .map((rows) => ({ date: rows[0].date, payee: rows[0].payee, amountMinor: rows[0].amountMinor, ids: rows.slice(0, 50).map((txn) => txn.id) }));
      return { ...account, pending: transactions.filter((txn) => txn.bankStatus === "pending").length,
        posted: transactions.filter((txn) => txn.bankStatus === "posted" && txn.type !== "opening").length,
        sources: { file: transactions.filter((txn) => !!txn.importBatchId).length, linked: transactions.filter((txn) => !txn.importBatchId && !!txn.providerTransactionId).length, manual: transactions.filter((txn) => !txn.importBatchId && !txn.providerTransactionId && txn.type !== "opening").length }, overlap };
    });
    c.header("Cache-Control", "no-store");
    return c.json({ ...coverage, accounts, asOf: loaded.input.asOf, links: links.map((link) => ({ name: link.label, lastFetch: link.cache_fetched_at, stale: !link.cache_fetched_at || link.cache_fetched_at.slice(0, 10) < addDays(loaded.input.asOf, -3) })) });
  });

  app.get(`${base}/tax-options`, async (c) => {
    const { me, hid } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const accounts = loaded.input.accounts.filter((account) => loaded.visibleAccountIds.has(account.id) && account.currency === loaded.member.currency);
    c.header("Cache-Control", "no-store");
    return c.json({ accounts: accounts.map(({ id, name }) => ({ id, name })), categories: loaded.input.buckets.map(({ id, name, group }) => ({ id, name, group })) });
  });

  app.post(`${base}/wallet-activity`, bodyLimit({maxSize:4000}), async c=>{
    const {me}=await context(c);
    if(me.privacyMode)throw new ApiError(403,"Show amounts to view address activity.");
    limit("wallet-activity:"+me.id,12);
    const input=z.object({wallet:publicWallet,after:z.string().max(100).optional()}).parse(await c.req.json());
    c.header("Cache-Control","no-store");
    return c.json(await readAddressActivity(input.wallet,input.after));
  });

  app.post(`${base}/wallet-balance`, bodyLimit({ maxSize: 4000 }), async (c) => {
    const { me } = await context(c);
    limit(`wallet-balance:${me.id}`, 12);
    const wallet = publicWallet.parse(await c.req.json());
    return c.json(await readWalletBalance(wallet));
  });

  app.get(`${base}/long-plan-start`, async (c) => {
    const { me, hid } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const { input, balanceTransactions, spaceId } = loaded;
    const accounts = input.accounts.filter((row) => row.spaceId === spaceId && !row.archived && loaded.visibleAccountIds.has(row.id));
    const same = accounts.filter((row) => row.currency === input.currency);
    const amounts = same.map((account) => ({ account, balance: displayBalance(account, balanceTransactions, input.asOf) }));
    const cashMinor = amounts.filter(({ account }) => ["checking", "savings", "cash"].includes(account.kind)).reduce((sum, item) => sum + item.balance, 0);
    const debts = amounts.filter(({ account, balance }) => isLiability(account) && balance > 0);
    const debtMinor = debts.reduce((sum, row) => sum + row.balance, 0);
    const debtBps = debtMinor && debts.every(({ account }) => account.aprBps != null) ? Math.round(debts.reduce((sum, row) => sum + row.balance * (row.account.aprBps ?? 0), 0) / debtMinor) : null;
    const annualDebtPaymentMinor = debts.reduce((sum, row) => sum + (row.account.minimumPaymentMinor ?? 0) * 12, 0);
    const ids = new Map(same.filter((row) => ["brokerage", "retirement", "education", "crypto"].includes(row.kind)).map((row) => [row.id, row.kind]));
    const holdings = await db.query("SELECT * FROM holdings WHERE household_id=$1 AND account_id=ANY($2::text[])", [hid, [...ids.keys()]]);
    const symbols = [...new Set(holdings.map((row) => String(row.symbol)))];
    const quotes = await db.query("SELECT DISTINCT ON(symbol,currency) symbol,currency,price_minor FROM quotes WHERE household_id=$1 AND symbol=ANY($2::text[]) AND as_of<=$3 ORDER BY symbol,currency,as_of DESC,saved_sequence DESC", [hid, symbols, input.asOf]);
    const latest = new Map(quotes.map((row) => [`${row.symbol}:${row.currency}`, Number(row.price_minor)]));
    let investmentsMinor = 0, unclassifiedRetirementMinor = 0, unpriced = 0;
    for (const row of holdings) {
      const price = row.currency === input.currency ? latest.get(`${row.symbol}:${row.currency}`) : undefined;
      if (price == null) { unpriced++; continue; }
      const marketValueMinor = multiplyDecimalByMinor(String(row.quantity), price);
      if (ids.get(String(row.account_id)) === "retirement") unclassifiedRetirementMinor += marketValueMinor;
      if (ids.get(String(row.account_id)) === "brokerage" || ids.get(String(row.account_id)) === "crypto") investmentsMinor += marketValueMinor;
    }
    const sameIds = new Set(same.map((row) => row.id));
    const from = addDays(input.asOf, -364);
    const sample = { ...input, transactions: input.transactions.filter((row) => sameIds.has(row.accountId) && row.currency === input.currency && row.bankStatus === "posted") };
    const incomeMinor = incomeRows(sample, from, input.asOf).reduce((sum, row) => sum + row.amountMinor, 0);
    const spendingMinor = spendingRows({ ...sample, transactions: sample.transactions.filter((row) => row.type !== "loan_payment") }, from, input.asOf, () => "total").reduce((sum, row) => sum + row.amountMinor, 0);
    c.header("Cache-Control", "no-store");
    return c.json({ asOf: input.asOf, from, currency: input.currency, cashMinor, investmentsMinor, unclassifiedRetirementMinor, unpriced, debtMinor,
      debtBps, annualDebtPaymentMinor, incomeMinor, spendingMinor, omittedOtherCurrency: accounts.length - same.length });
  });

  app.post(`${base}/commerce-matches`, bodyLimit({ maxSize: 160_000 }), async (c) => {
    const { me, hid } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const body = z.object({ provider: z.enum(["amazon", "venmo"]), rows: z.array(commerceRow).max(100).refine(uniqueRows) }).parse(await c.req.json());
    const amounts = new Set(body.rows.map((row) => `${row.currency}:${row.amountMinor}`));
    const ledger = commerceLedger(loaded).filter((txn) => amounts.has(`${txn.currency}:${txn.amountMinor}`));
    c.header("Cache-Control", "no-store");
    return c.json({ results: body.rows.map((row) => ({ key: row.key, candidates: commerceCandidates(row, body.provider, ledger) })) });
  });

  app.post(`${base}/amazon-charge-suggestions`, bodyLimit({ maxSize: 120_000 }), async (c) => {
    const { me, hid } = await context(c);
    limit(`amazon-matching:${me.id}`, 20);
    const { rows, used } = z.object({ rows: z.array(commerceRow).min(1).max(100).refine(uniqueRows), used: z.array(identifier).max(300) }).parse(await c.req.json());
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const blocked = new Set(used);
    c.header("Cache-Control", "no-store");
    return c.json(amazonChargeSuggestions(rows, commerceLedger(loaded).filter(({ id }) => !blocked.has(id))));
  });

  app.get(`${base}/commerce-details/:transactionId`, async (c) => {
    const { me, hid } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const ledger = new Map(commerceLedger(loaded).map((row) => [row.id, row]));
    const txn = ledger.get(c.req.param("transactionId"));
    if (!txn) throw new ApiError(404, "Transaction unavailable.");
    const records = await db.query<Row>("SELECT * FROM planning_workspaces WHERE household_id=$1 AND space_id=$2 AND owner_user_id=$3 AND kind='commerce'", [hid, loaded.spaceId, me.id]);
    const details = records.flatMap((record) => {
      const { payload: saved } = view(record, me.id);
      if (saved.kind !== "commerce") return [];
      const direct = saved.rows.filter((row) => row.transactionId === txn.id && commerceCandidates(row, saved.provider, [txn]).length);
      const grouped = (saved.groups ?? []).filter((group) => group.transactionIds.includes(txn.id)).flatMap((group) => {
        const rows = saved.rows.filter((row) => group.rowKeys.includes(row.key));
        const posted = group.transactionIds.flatMap((id) => ledger.has(id) ? [ledger.get(id)!] : []);
        return posted.length === group.transactionIds.length && !amazonGroupError(rows, posted) ? rows : [];
      });
      return [...direct, ...grouped].map(({ reference, orderId, date, description, currency, venmo }) => ({
        provider: saved.provider, reference, orderId, date, description, currency, venmo: saved.provider === "venmo" ? venmo : undefined, recordName: record.title,
      }));
    });
    c.header("Cache-Control", "no-store");
    return c.json({ details });
  });

  app.get(`${base}/:id/tax-export`, async (c) => {
    const { me, hid, today } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const row = await readRow(hid, me.id, today, c.req.param("id"));
    const record = view(row, me.id);
    const value = record.payload;
    if (!record.owned || row.space_id !== loaded.spaceId || value.kind !== "tax-mapping") throw new ApiError(404, "Tax worksheet unavailable.");
    if (value.accountId && !loaded.visibleAccountIds.has(value.accountId)) throw new ApiError(404, "The selected account is unavailable.");
    const result = taxWorksheet(loaded.input, value, loaded.visibleAccountIds);
    c.header("Cache-Control", "no-store");
    if (c.req.query("format") === "csv") {
      const csv = toCsv(result.lines.map((line) => ({
        Date: line.date, Transaction: line.id, Split: line.split, Payee: line.payee, Account: line.account, Category: line.category,
        "Existing tax code": line.code, Type: line.kind, Currency: result.currency, "Amount in minor units": line.amountMinor,
        Form: line.form, Line: line.line, Label: line.label, Mapped: line.form ? "Yes" : "No",
      })));
      return c.body(csv, 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="tax-worksheet-${value.year}.csv"` });
    }
    const { lines, ...summary } = result;
    return c.json({ ...summary, rowCount: lines.length, unmappedPreview: lines.filter((line) => !line.form).slice(0, 25) });
  });

  app.get(base, async (c) => {
    const { me, hid, today } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const release = emergencyGrant("$2", "$5");
    const rows = await db.query<Row & { group_permission?: "view" | "edit"; emergency_expires_at: string | null }>(`SELECT w.*,g.permission AS group_permission,
      CASE WHEN ${release} THEN e.expires_at END AS emergency_expires_at FROM planning_workspaces w
      LEFT JOIN emergency_handoffs e ON e.record_id=w.id
      LEFT JOIN (${groupGrants}) AS g ON g.id=w.id WHERE w.household_id=$1 AND (
      (w.owner_user_id=$2 AND w.space_id=$3) OR (w.kind IN ('handoff','advisor-case') AND w.recipient_user_id=$2 AND w.expires_on>=$4
      AND EXISTS (SELECT 1 FROM memberships m WHERE m.household_id=w.household_id AND m.user_id=w.owner_user_id)
      AND EXISTS (SELECT 1 FROM users u WHERE u.id=$2 AND u.email_verified_at IS NOT NULL AND u.deleted_at IS NULL))
      OR (w.kind='handoff' AND ${release})
      OR (w.kind='group-expenses' AND g.id IS NOT NULL)) ORDER BY w.updated_at DESC,w.id`, [hid, me.id, loaded.spaceId, today, nowIso()]);
    const recipients = await db.query<{ id: string; name: string }>(`SELECT u.id,u.display_name AS name FROM memberships m JOIN users u ON u.id=m.user_id
      WHERE m.household_id=$1 AND u.id<>$2 AND u.email_verified_at IS NOT NULL AND u.deleted_at IS NULL ORDER BY u.display_name,u.id`, [hid, me.id]);
    c.header("Cache-Control", "no-store");
    const records = await Promise.all(rows.map(async (row) => {
      const record = { ...view(row, me.id), ...(row.emergency_expires_at ? { emergencyExpiresAt: row.emergency_expires_at } : {}) };
      if (record.payload.kind === "group-expenses" && !record.owned) return { ...record, canEdit: row.group_permission === "edit" && canWrite(loaded.member.role) };
      if (record.payload.kind !== "handoff" || !record.payload.documentIds.length) return record;
      const documents = await db.query<{ id: string; filename: string }>("SELECT id,filename FROM physical_asset_documents WHERE household_id=$1 AND owner_user_id=$2 AND id=ANY($3::text[])", [hid, row.owner_user_id, record.payload.documentIds]);
      return { ...record, documents };
    }));
    return c.json({ records, recipients });
  });

  app.post(`${base}/:recordId/advisor-message`, bodyLimit({ maxSize: 6000 }), async (c) => {
    const { me, hid, today } = await context(c);
    const { text } = z.object({ text: z.string().trim().min(1).max(2000) }).parse(await c.req.json());
    const recordId = c.req.param("recordId");
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const row = await readRow(hid, me.id, today, recordId);
      const record = view(row, me.id);
      const value = record.payload;
      if (value.kind !== "advisor-case") throw new ApiError(404, "Advisor workspace unavailable.");
      if (value.messages.length >= 100) throw new ApiError(409, "Start a new advisor workspace to continue this discussion.");
      const entry = { id: id(), by: record.owned ? "owner" : "advisor", sentAt: nowIso(), text };
      await db.query("UPDATE planning_workspaces SET payload_json=$1,version=version+1,updated_at=$2 WHERE id=$3",
        [JSON.stringify({ ...value, messages: [...value.messages, entry] }), entry.sentAt, row.id]);
      return { entry };
    }), 201);
  });

  const groupShare = `${base}/:id/group-access`;
  async function groupOwner(c: Context) {
    const { me, hid } = await context(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const [record] = await db.query<Row>(`SELECT * FROM planning_workspaces WHERE id=$1 AND household_id=$2 AND owner_user_id=$3 AND space_id=$4 AND kind='group-expenses'`,
      [c.req.param("id"), hid, me.id, loaded.spaceId]);
    if (!record) throw new ApiError(404, "Expense group unavailable.");
    return record;
  }
  app.get(groupShare, async (c) => {
    const record = await groupOwner(c);
    const people = await db.query<{ id: string; name: string; role: string; permission: "view" | "edit" | null }>(`SELECT u.id,u.display_name AS name,m.role,g.permission
      FROM memberships m JOIN users u ON u.id=m.user_id AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
      LEFT JOIN group_expense_access g ON g.member_user_id=m.user_id AND g.record_id=$2
      WHERE m.household_id=$1 AND u.id<>$3 ORDER BY u.display_name,u.id`, [record.household_id, record.id, record.owner_user_id]);
    c.header("Cache-Control", "no-store");
    return c.json({ people: people.map(({ role, ...person }) => ({ ...person, eligibleToEdit: canWrite(role) })) });
  });
  app.post(groupShare, bodyLimit({ maxSize: 4000 }), async (c) => {
    const body = z.object({ userId: identifier, permission: z.enum(["view", "edit", "none"]) }).parse(await c.req.json());
    await db.tx(async () => {
      await lockHousehold(db, c.req.param("hid")!);
      const record = await groupOwner(c);
      const params = [record.id, body.userId];
      if (body.permission === "none") {
        await db.query("DELETE FROM group_expense_access WHERE record_id=$1 AND member_user_id=$2", params);
        await audit(db, record.household_id, record.owner_user_id, "group.access_revoke", "Revoked access to an expense group.", "planning_workspace", record.id, { visibility: "private", ownerUserId: record.owner_user_id });
        return;
      }
      const [person] = await db.query<{ role: string }>(`SELECT m.role FROM memberships m JOIN users u ON u.id=m.user_id AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
        WHERE m.household_id=$1 AND m.user_id=$2 AND u.id<>$3`, [record.household_id, body.userId, record.owner_user_id]);
      if (!person || (body.permission === "edit" && !canWrite(person.role))) throw new ApiError(400, "Select a verified household member with the required access.");
      await db.query(`INSERT INTO group_expense_access(record_id,member_user_id,household_id,owner_user_id,permission)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(record_id,member_user_id) DO UPDATE SET permission=EXCLUDED.permission`,
        [...params, record.household_id, record.owner_user_id, body.permission]);
      await audit(db, record.household_id, record.owner_user_id, "group.access_grant", "Updated access to an expense group.", "planning_workspace", record.id, { visibility: "private", ownerUserId: record.owner_user_id });
    });
    return c.json({ ok: true });
  });

  app.get(`${base}/documents`, async (c) => {
    const { me, hid } = await context(c);
    const documents = await db.query<{ id: string; filename: string }>(`SELECT id,filename FROM physical_asset_documents WHERE household_id=$1 AND owner_user_id=$2
      AND lower(filename) ~ '\\.(pdf|png|jpe?g|webp|txt)$' ORDER BY created_at DESC,id LIMIT 600`, [hid, me.id]);
    c.header("Cache-Control", "no-store");
    return c.json({ documents });
  });

  app.post(`${base}/documents`, async (c) => {
    const { me, hid } = await context(c);
    const form = await c.req.parseBody();
    const raw = form.file;
    if (!(raw instanceof File) || !raw.size || raw.size > 8_000_000 || !/\.(pdf|png|jpe?g|webp|txt)$/i.test(raw.name)) throw new ApiError(400, "Choose a PDF, PNG, JPEG, WebP or text file up to 8 MB.");
    const filename = raw.name.replace(/[\x00-\x1f\x7f/\\]/g, "_").slice(0, 180);
    const bytes = Buffer.from(await raw.arrayBuffer());
    const fingerprint = sha256(bytes.toString("base64"));
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      await requireMember(db, me.id, hid);
      const [existing] = await db.query<{ id: string; filename: string }>("SELECT id,filename FROM physical_asset_documents WHERE household_id=$1 AND owner_user_id=$2 AND fingerprint=$3", [hid, me.id, fingerprint]);
      if (existing) return existing;
      const [usage] = await db.query<{ total: number }>("SELECT COALESCE(SUM(size_bytes),0) AS total FROM physical_asset_documents WHERE household_id=$1", [hid]);
      if (Number(usage.total) + bytes.length > 100_000_000) throw new ApiError(400, "This household has reached its 100 MB document limit.");
      const documentId = id();
      await db.query("INSERT INTO physical_asset_documents(id,household_id,owner_user_id,filename,data_base64,fingerprint,size_bytes,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [documentId, hid, me.id, filename, bytes.toString("base64"), fingerprint, bytes.length, nowIso()]);
      return { id: documentId, filename };
    }), 201);
  });

  app.post(base, async (c) => {
    const { me, hid, today } = await context(c);
    const body = z.object({ id: identifier.optional(), version: z.number().int().positive().optional(), title: label, payload }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
      const value = body.payload;
      if (value.kind === "service-savings" && value.activity.some((entry) => entry.date > today)) throw new ApiError(400, "Record provider communications on or before today.");
      if (value.kind === "performance") {
        const invalid = performanceError(value);
        if (invalid) throw new ApiError(400, invalid);
        if (value.values.some((point) => point.date > today) || value.benchmark.points.some((point) => point.date > today)) throw new ApiError(400, "Use observed values dated today or earlier.");
        if (value.benchmark.source === "alpha-vantage" && value.currency !== "USD") throw new ApiError(400, "Use a benchmark series in the portfolio reporting currency.");
      }
      if (value.kind === "fund-review") {
        const ids = value.assessments.map((row) => row.holdingId);
        if (new Set(ids).size !== ids.length) throw new ApiError(400, "Use each holding once within a review.");
        const visible = await db.query<{ id: string }>("SELECT id FROM holdings WHERE household_id=$1 AND id=ANY($2::text[]) AND account_id=ANY($3::text[])", [hid, ids, [...loaded.visibleAccountIds]]);
        if (visible.length !== ids.length) throw new ApiError(404, "One or more reviewed holdings are unavailable.");
      }
      if (value.kind === "wallet-book" && (value.wallets.some(({ chain, address, tokenAddress }) => !isWalletAsset(chain, address, tokenAddress))
        || new Set(value.wallets.map((row) => walletAssetKey(row.chain, row.address, row.tokenAddress))).size !== value.wallets.length)) throw new ApiError(400, "Use distinct public mainnet wallet and token combinations.");
      if (value.kind === "long-plan") {
        const invalid = longPlanError(value);
        if (invalid) throw new ApiError(400, invalid);
      }
      if (value.kind === "commerce") {
        const links = value.rows.filter((row) => row.transactionId);
        const groups = value.groups ?? [];
        if (value.provider !== "amazon" && groups.length) throw new ApiError(400, "Grouped matches are available for Amazon statements.");
        if (value.rows.some((row) => value.provider === "amazon" ? !!row.venmo : !!row.orderId)) throw new ApiError(400, "Statement details must belong to the selected provider.");
        const references = new Set(value.rows.map((row) => commerceReference(row, value.provider)));
        const allLinked = [...links.map((row) => row.transactionId), ...groups.flatMap((group) => group.transactionIds)];
        const usedRows = [...links.map((row) => row.key), ...groups.flatMap((group) => group.rowKeys)];
        const transactionIds = new Set(allLinked);
        if (allLinked.length > 300) throw new ApiError(400, "Use up to 300 posted transactions per saved statement.");
        if (references.size !== value.rows.length || transactionIds.size !== allLinked.length || new Set(usedRows).size !== usedRows.length) throw new ApiError(400, "Use each source row and ledger entry only once within an import.");
        const ledger = new Map(commerceLedger(loaded).map((txn) => [txn.id, txn]));
        if (links.some((row) => {
          const txn = ledger.get(row.transactionId);
          return !txn || !commerceCandidates(row, value.provider, [txn]).length;
        })) throw new ApiError(400, "Check that each match is a visible posted transaction with the same currency and amount within ten days.");
        const byKey = new Map(value.rows.map((row) => [row.key, row]));
        for (const group of groups) {
          const rows = group.rowKeys.flatMap((key) => byKey.has(key) ? [byKey.get(key)!] : []);
          const posted = group.transactionIds.flatMap((id) => ledger.has(id) ? [ledger.get(id)!] : []);
          if (rows.length !== group.rowKeys.length || posted.length !== group.transactionIds.length) throw new ApiError(400, "Choose available statement rows and visible posted transactions.");
          const invalid = amazonGroupError(rows, posted);
          if (invalid) throw new ApiError(400, invalid);
        }
        const prior = await db.query<Row>("SELECT * FROM planning_workspaces WHERE household_id=$1 AND space_id=$2 AND owner_user_id=$3 AND kind='commerce' AND id<>$4", [hid, loaded.spaceId, me.id, body.id ?? ""]);
        if (prior.some((record) => {
          const saved = view(record, me.id).payload;
          return saved.kind === "commerce" && saved.provider === value.provider && (
            saved.rows.some((row) => references.has(commerceReference(row, saved.provider)) || (row.transactionId && transactionIds.has(row.transactionId)))
            || saved.groups?.some((group) => group.transactionIds.some((id) => transactionIds.has(id)))
          );
        })) throw new ApiError(409, "A source reference or matched ledger entry from this provider already belongs to another saved import.");
      }
      if (value.kind === "tax-mapping") {
        if (value.accountId && !loaded.visibleAccountIds.has(value.accountId)) throw new ApiError(404, "Account unavailable.");
        const keys = value.mappings.map(({ source, sourceId }) => `${source}:${sourceId}`);
        if (new Set(keys).size !== keys.length || value.mappings.some(({ source, sourceId }) => source === "income" ? !!sourceId : !sourceId || (source === "category" && !loaded.input.buckets.some((bucket) => bucket.id === sourceId)))) throw new ApiError(400, "Use each available category, tax code, or income fallback once.");
      }
      if (value.kind === "rental") {
        const invalid = rentalRecordError(value, today);
        if (invalid) throw new ApiError(400, invalid);
        if (!body.id && value.currency !== loaded.member.currency) throw new ApiError(400, "Choose the household currency for a new rental.");
        if (body.id) {
          const [prior] = await db.query<Row>("SELECT * FROM planning_workspaces WHERE id=$1 AND household_id=$2 AND space_id=$3 AND owner_user_id=$4 AND kind='rental'", [body.id, hid, loaded.spaceId, me.id]);
          if (prior) {
            const saved = view(prior, me.id).payload;
            if (saved.kind === "rental" && saved.currency !== value.currency) throw new ApiError(400, "Keep the original currency for this rental.");
          }
        }
      }
      if (value.kind === "spending-report") {
        const invalid = spendingRangeError(value.filters.from, value.filters.to);
        if (invalid) throw new ApiError(400, invalid);
        if (value.filters.accountId && !loaded.visibleAccountIds.has(value.filters.accountId)) throw new ApiError(404, "Account unavailable.");
        if (value.filters.bucketId && value.filters.bucketId !== "uncategorized" && !loaded.input.buckets.some((item) => item.id === value.filters.bucketId)) throw new ApiError(404, "Category unavailable.");
      }
      if (value.kind === "return") {
        const visible = loaded.input.transactions.filter((txn) => !txn.deleted && txn.date <= today && txn.bankStatus === "posted" && loaded.visibleAccountIds.has(txn.accountId) && txn.currency === loaded.member.currency);
        const purchase = visible.find((txn) => txn.id === value.purchaseId && txn.type === "expense" && txn.amountMinor < 0 && !txn.counterAccountId);
        if (!purchase || value.expectedMinor > -purchase.amountMinor || value.dueDate < purchase.date) throw new ApiError(400, "Choose an available purchase, a return amount within the purchase total, and a due date on or after the purchase.");
        const earlier = await db.query<Row>("SELECT * FROM planning_workspaces WHERE household_id=$1 AND space_id=$2 AND owner_user_id=$3 AND kind='return' AND id<>$4", [hid, loaded.spaceId, me.id, body.id ?? ""]);
        const otherReturns = earlier.map((row) => view(row, me.id).payload).filter((item) => item.kind === "return");
        if (otherReturns.some((item) => item.purchaseId === purchase.id)) throw new ApiError(409, "This purchase already has a return record. Open that record to update it.");
        if (value.refundIds.some((refundId) => otherReturns.some((item) => item.refundIds.includes(refundId)) || !visible.some((txn) => txn.id === refundId && txn.type === "refund" && txn.amountMinor > 0 && txn.date >= purchase.date && (!txn.refundOfId || txn.refundOfId === purchase.id)))) throw new ApiError(400, "Choose available posted refunds that have not been linked to a different purchase or return.");
      }
      if (value.kind === "grant" && (value.vesting.reduce((sum, row) => sum + row.units, 0) > value.grantedUnits || value.vesting.some((row) => row.date < value.grantDate || (!!value.expiration && row.date > value.expiration)) || (value.expiration && value.expiration < value.grantDate))) throw new ApiError(400, "Vesting must stay within the grant dates and granted units.");
      if (value.kind === "mileage" && value.trips.some((trip) => !trip.date.startsWith(`${value.year}-`))) throw new ApiError(400, "Every trip must be in the selected year.");
      if (value.kind === "group-expenses") {
        try { groupBalances(value); }
        catch (error) { throw new ApiError(400, error instanceof Error ? error.message : "Review the group expenses and settlements."); }
      }
      if (value.kind === "invoice") {
        const [priorInvoice] = body.id ? await db.query<Row>("SELECT * FROM planning_workspaces WHERE id=$1 AND household_id=$2 AND space_id=$3 AND owner_user_id=$4 AND kind='invoice'",
          [body.id, hid, loaded.spaceId, me.id]) : [];
        const previous = priorInvoice ? view(priorInvoice, me.id).payload : undefined;
        value.currency = (previous?.kind === "invoice" ? previous.currency : undefined) ?? loaded.member.currency;
        if (previous?.kind === "invoice" && value.payments.some((payment) => {
          if (!payment.processorReceipt) return false;
          const prior = previous.payments.find((row) => row.processorReceipt?.processor === payment.processorReceipt?.processor &&
            row.processorReceipt?.id === payment.processorReceipt?.id);
          return prior && (prior.key !== payment.key || prior.date !== payment.date || prior.amountMinor !== payment.amountMinor);
        })) throw new ApiError(409, "Remove the processor receipt before changing the payment it documents.");
        const totals = invoiceTotals(value, today);
        if (value.dueDate < value.issueDate || (value.state === "issued" && (value.issueDate > today || totals.totalMinor <= 0))) throw new ApiError(400, "Use a due date on or after the issue date and include a positive invoice total before issuing.");
        if ((value.state === "draft" && value.payments.length) || value.payments.some((payment) => payment.date < value.issueDate || payment.date > today) || totals.paidMinor > totals.totalMinor) throw new ApiError(400, "Recorded payments must be dated between issue and today and fit within the invoice total.");
        const rows = await db.query<Row>("SELECT * FROM planning_workspaces WHERE household_id=$1 AND space_id=$2 AND owner_user_id=$3 AND kind='invoice' AND id<>$4", [hid, loaded.spaceId, me.id, body.id ?? ""]);
        if (rows.some((row) => {
          const earlier = view(row, me.id).payload;
          return earlier.kind === "invoice" && earlier.number.toUpperCase() === value.number.toUpperCase();
        })) throw new ApiError(409, "This invoice number is already in use in this workspace.");
      }
      let recipient: string | null = null, expires: string | null = null;
      if (value.kind === "advisor-case") {
        const [existing] = body.id ? await db.query<Row>("SELECT * FROM planning_workspaces WHERE id=$1 AND household_id=$2 AND space_id=$3 AND owner_user_id=$4 AND kind='advisor-case'",
          [body.id, hid, loaded.spaceId, me.id]) : [];
        const previous = existing ? view(existing, me.id).payload : undefined;
        if (previous?.kind === "advisor-case" && previous.recipientId && value.recipientId && previous.recipientId !== value.recipientId) {
          throw new ApiError(409, "Create a separate workspace for a different advisor.");
        }
        if (previous?.kind === "advisor-case" && !previous.recipientId && value.recipientId && previous.messages.length) {
          throw new ApiError(409, "Create a new workspace before sharing a private discussion.");
        }
        value.messages = previous?.kind === "advisor-case" ? previous.messages : [];
      }
      if ((value.kind === "handoff" || value.kind === "advisor-case") && value.recipientId) {
        const verified = await db.query(`SELECT u.id FROM memberships m JOIN users u ON u.id=m.user_id AND u.email_verified_at IS NOT NULL AND u.deleted_at IS NULL
          WHERE m.household_id=$1 AND m.user_id=$2 AND u.id<>$3`, [hid, value.recipientId, me.id]);
        if (!verified.length || !value.expires || value.expires < today || value.expires > addDays(today, 90)) throw new ApiError(400, "Choose an active, verified household member and an expiration within 90 days.");
        recipient = value.recipientId;
        expires = value.expires;
      }
      const selected = value.kind === "handoff" ? value.documentIds : value.kind === "claim" ? [...new Set(value.items.flatMap((item) => item.documentIds))] : [];
      if (selected.length) {
        const allowed = await db.query("SELECT id FROM physical_asset_documents WHERE owner_user_id=$1 AND household_id=$2 AND id=ANY($3::text[])", [me.id, hid, selected]);
        if (allowed.length !== selected.length) throw new ApiError(400, "Choose only documents you own in this household.");
      }
      if (value.kind === "claim") {
        const overlap = value.expenseIds.some((txnId) => value.reimbursementIds.includes(txnId));
        const visible = new Map(loaded.input.transactions.filter((txn) => !txn.deleted && txn.bankStatus === "posted" && !txn.accountId.startsWith("redacted:") && !txn.counterAccountId && !["opening", "transfer", "cc_payment"].includes(txn.type)).map((txn) => [txn.id, txn.amountMinor]));
        if (overlap || value.expenseIds.some((txnId) => (visible.get(txnId) ?? 0) >= 0) || value.reimbursementIds.some((txnId) => (visible.get(txnId) ?? 0) <= 0)) throw new ApiError(400, "Select distinct, visible posted expenses and reimbursements.");
        if (value.policyId && !(await db.query("SELECT id FROM planning_workspaces WHERE id=$1 AND household_id=$2 AND space_id=$3 AND owner_user_id=$4 AND kind='policy'", [value.policyId, hid, loaded.spaceId, me.id])).length) throw new ApiError(400, "Choose an available policy in this workspace.");
      }
      if (body.id) {
        if (value.kind === "group-expenses" && canWrite(loaded.member.role)) {
          const [grant] = await db.query<GroupAccess>(`SELECT * FROM (${groupGrants}) AS grants WHERE id=$3 AND permission='edit'`, [hid, me.id, body.id]);
          if (grant) {
            const [shared] = await db.query<Row>(`UPDATE planning_workspaces SET title=$1,payload_json=$2,updated_at=$3,version=version+1
              WHERE id=$4 AND household_id=$5 AND kind='group-expenses' AND version=$6 RETURNING *`,
              [body.title, JSON.stringify(value), nowIso(), body.id, hid, body.version ?? -1]);
            if (!shared) throw new ApiError(409, "The group changed. Reload it before saving your changes.");
            return { ...view(shared, me.id), canEdit: true };
          }
        }
        const [updated] = await db.query<Row>(`UPDATE planning_workspaces SET title=$1,payload_json=$2,recipient_user_id=$3,expires_on=$4,updated_at=$5,version=version+1
          WHERE id=$6 AND household_id=$7 AND space_id=$8 AND owner_user_id=$9 AND version=$10 AND kind=$11 RETURNING *`,
        [body.title, JSON.stringify(value), recipient, expires, nowIso(), body.id, hid, loaded.spaceId, me.id, body.version ?? -1, value.kind]);
        if (!updated) throw new ApiError(409, "This record changed or is unavailable. Reload the workspace before saving.");
        if (value.kind === "invoice") await saveInvoiceDepositLinks(db, loaded, hid, updated.id, value);
        if (value.kind === "handoff") await audit(db, hid, me.id, "handoff.update", "Updated household handoff access", "planning_workspace", updated.id, { visibility: "private", ownerUserId: me.id });
        return view(updated, me.id);
      }
      const [count] = await db.query<{ total: number }>("SELECT COUNT(*) AS total FROM planning_workspaces WHERE household_id=$1 AND owner_user_id=$2", [hid, me.id]);
      if (Number(count.total) >= 100) throw new ApiError(400, "Remove an old record before saving more than 100 planning records.");
      const [created] = await db.query<Row>(`INSERT INTO planning_workspaces(id,household_id,space_id,owner_user_id,recipient_user_id,expires_on,kind,title,payload_json,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [id(), hid, loaded.spaceId, me.id, recipient, expires, value.kind, body.title, JSON.stringify(value), nowIso()]);
      if (value.kind === "invoice") await saveInvoiceDepositLinks(db, loaded, hid, created.id, value);
      if (value.kind === "handoff") await audit(db, hid, me.id, "handoff.create", "Saved household handoff", "planning_workspace", created.id, { visibility: "private", ownerUserId: me.id });
      return view(created, me.id);
    }));
  });

  app.delete(`${base}/:recordId`, async (c) => {
    const { me, hid } = await context(c);
    const version = z.coerce.number().int().positive().parse(c.req.query("version"));
    const removed = await db.tx(async () => {
      await lockHousehold(db, hid);
      await requireMember(db, me.id, hid);
      return db.query("DELETE FROM planning_workspaces WHERE id=$1 AND household_id=$2 AND owner_user_id=$3 AND version=$4 RETURNING id", [c.req.param("recordId"), hid, me.id, version]);
    });
    if (!removed.length) throw new ApiError(409, "The record changed or is unavailable.");
    return c.json({ ok: true });
  });

  app.get(`${base}/:recordId/document/:documentId`, async (c) => {
    const { me, hid, today } = await context(c);
    const row = await readRow(hid, me.id, today, c.req.param("recordId"));
    if (me.privacyMode) throw new ApiError(403, "Show amounts before downloading a document.");
    const { payload: value } = view(row, me.id);
    const documentId = c.req.param("documentId");
    if (value.kind !== "handoff" || !value.documentIds.includes(documentId)) throw new ApiError(404, "Document unavailable.");
    const [document] = await db.query<Evidence>("SELECT id,filename,data_base64 FROM physical_asset_documents WHERE id=$1 AND household_id=$2 AND owner_user_id=$3", [documentId, hid, row.owner_user_id]);
    if (!document) throw new ApiError(404, "Document unavailable.");
    const filename = encodeURIComponent(document.filename).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`);
    return c.body(Uint8Array.from(Buffer.from(document.data_base64, "base64")), 200, { "Cache-Control": "no-store", "Content-Type": "application/octet-stream", "X-Content-Type-Options": "nosniff", "Content-Disposition": `attachment; filename*=UTF-8''${filename}` });
  });

  app.get(`${base}/:recordId/evidence`, async (c) => {
    const { me, hid, today } = await context(c);
    const row = await readRow(hid, me.id, today, c.req.param("recordId"));
    if (me.privacyMode) throw new ApiError(403, "Show amounts before exporting claim evidence.");
    const record = view(row, me.id), value = record.payload;
    if (!record.owned || value.kind !== "claim") throw new ApiError(404, "Claim unavailable.");
    const selected = [...new Set(value.items.flatMap((item) => item.documentIds))];
    const [size] = await db.query<{ bytes: number }>("SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM physical_asset_documents WHERE household_id=$1 AND owner_user_id=$2 AND id=ANY($3::text[])", [hid, me.id, selected]);
    if (Number(size.bytes) > 25_000_000) throw new ApiError(400, "The packet exceeds 25 MB. Deselect some evidence files and try again.");
    const evidence = await db.query<Evidence>("SELECT id,filename,data_base64 FROM physical_asset_documents WHERE household_id=$1 AND owner_user_id=$2 AND id=ANY($3::text[]) ORDER BY id", [hid, me.id, selected]);
    const policyRows = value.policyId ? await db.query<Row>("SELECT * FROM planning_workspaces WHERE id=$1 AND household_id=$2 AND owner_user_id=$3 AND space_id=$4 AND kind='policy'", [value.policyId, hid, me.id, row.space_id]) : [];
    const policy = policyRows[0] ? view(policyRows[0], me.id).payload : null;
    const loaded = await loadSpace(db, me, hid, row.space_id);
    const ledger = loaded.input.transactions.filter((txn) => !txn.deleted && !txn.accountId.startsWith("redacted:") && (value.expenseIds.includes(txn.id) || value.reimbursementIds.includes(txn.id)))
      .map(({ id: transactionId, date: postedDate, payee, amountMinor, currency }) => ({ id: transactionId, postedDate, payee, amountMinor, currency, category: value.expenseIds.includes(transactionId) ? "expense" : "reimbursement" }));
    const packet = { exportedAt: nowIso(), title: record.title, currency: loaded.member.currency, claim: value, policy, ledger, files: evidence.map((file, index) => ({ id: file.id, name: `evidence/${index + 1}-${file.filename.replace(/[^\p{L}\p{N}._ -]/gu, "_")}` })), unavailableDocumentIds: selected.filter((documentId) => !evidence.some((file) => file.id === documentId)) };
    const overview = [record.title, `Incident date: ${value.incidentDate}`, `Claim reference: ${value.reference}`, `Status: ${value.status}`, "", ...value.items.map((item) => `${item.quantity} × ${item.name} | Serial ${item.serial || "unrecorded"} | ${item.condition || "condition unrecorded"}`), "", value.notes, "", "See evidence.json for entered amounts in currency minor units, policy details and attachment mappings."].join("\n");
    const file = evidenceZip([{ name: "claim-summary.txt", bytes: Buffer.from(overview) }, { name: "evidence.json", bytes: Buffer.from(JSON.stringify(packet, null, 2)) }, ...evidence.map((item, index) => ({ name: packet.files[index].name, bytes: Buffer.from(item.data_base64, "base64") }))]);
    return c.body(Uint8Array.from(file), 200, { "Cache-Control": "no-store", "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="claim-evidence.zip"' });
  });
}
