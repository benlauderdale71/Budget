import { daysBetween, periodFromDate, type Cadence } from "./dates.js";
import type { Account, Bucket, EngineInput, Schedule, Transaction } from "./types.js";
import { displayBalance, isLiability, isOnBudgetCash } from "./budget.js";

export interface ReportRow {
  key: string;
  label: string;
  amountMinor: number;
  transactionIds: string[];
}

function inRange(txn: Transaction, from: string, to: string): boolean {
  return !txn.deleted && txn.date >= from && txn.date <= to && txn.bankStatus !== "pending" && !txn.excludeFromReports;
}

const SPEND_TYPES = new Set(["expense", "fee", "interest"]);
const NON_SPEND = new Set(["transfer", "cc_payment", "loan_proceeds", "opening", "reconciliation", "buy", "sell"]);

/** One spending contribution per split; principal and internal movements never count twice. */
export function spendingContributions(txn: Transaction): { bucketId: string | null; amountMinor: number; memo?: string; index: number }[] {
  if (NON_SPEND.has(txn.type)) return [];
  const refund = txn.type === "refund" || txn.type === "reimbursement";
  if (!refund && !SPEND_TYPES.has(txn.type) && txn.type !== "loan_payment") return [];
  return (txn.splits.length ? txn.splits : [{ bucketId: null, amountMinor: Math.abs(txn.amountMinor), role: "expense" }])
    .flatMap((split, index) => ["principal", "transfer", "income"].includes(split.role) ? [] : [{
      bucketId: split.bucketId, amountMinor: (refund || split.role === "refund" ? -1 : 1) * Math.abs(split.amountMinor),
      memo: "memo" in split ? split.memo : undefined, index,
    }]);
}

export function spendingRows(input: EngineInput, from: string, to: string, keyOf: (txn: Transaction, bucketId: string | null) => string): ReportRow[] {
  const map = new Map<string, ReportRow>();
  for (const txn of input.transactions) {
    if (!inRange(txn, from, to)) continue;
    const account = input.accounts.find((a) => a.id === txn.accountId);
    if (!account) continue;
    for (const split of spendingContributions(txn)) {
      const key = keyOf(txn, split.bucketId);
      const row = map.get(key) ?? { key, label: key, amountMinor: 0, transactionIds: [] };
      row.amountMinor += split.amountMinor;
      if (!row.transactionIds.includes(txn.id)) row.transactionIds.push(txn.id);
      map.set(key, row);
    }
    void account;
  }
  return [...map.values()].sort((a, b) => b.amountMinor - a.amountMinor);
}

export function incomeRows(input: EngineInput, from: string, to: string): ReportRow[] {
  const map = new Map<string, ReportRow>();
  for (const txn of input.transactions) {
    if (!inRange(txn, from, to) || txn.type !== "income" || !input.accounts.some(a => a.id === txn.accountId)) continue;
    const key = txn.payee || "Income";
    const row = map.get(key) ?? { key, label: key, amountMinor: 0, transactionIds: [] };
    row.amountMinor += Math.abs(txn.amountMinor);
    row.transactionIds.push(txn.id);
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => b.amountMinor - a.amountMinor);
}

export interface SankeyLink {
  source: string;
  target: string;
  amountMinor: number;
}

export function cashFlowSankey(input: EngineInput, from: string, to: string): { links: SankeyLink[] } {
  const links: SankeyLink[] = [];
  const spending = spendingRows(input, from, to, (txn, bucketId) => {
    const bucket = input.buckets.find((b) => b.id === bucketId);
    return bucket?.group || "Uncategorized";
  });
  const income = incomeRows(input, from, to);
  // Prefix source and category names so a merchant called "Spending" cannot create a cycle.
  for (const row of income) if (row.amountMinor > 0) links.push({ source: "Income: " + row.label, target: "Inflow", amountMinor: row.amountMinor });
  const totalSpend = spending.reduce((s, row) => s + row.amountMinor, 0);
  if (totalSpend > 0) links.push({ source: "Inflow", target: "Spending", amountMinor: totalSpend });
  for (const row of spending) {
    if (row.amountMinor > 0) links.push({ source: "Spending", target: "Category: " + row.label, amountMinor: row.amountMinor });
    else if (row.amountMinor < 0) links.push({ source: "Net refund: " + row.label, target: "Spending", amountMinor: -row.amountMinor });
  }
  if (totalSpend < 0) links.push({ source: "Spending", target: "Remaining refund credit", amountMinor: -totalSpend });
  return { links };
}

export interface NetWorthBreakdown {
  assetsMinor: number;
  liabilitiesMinor: number;
  netMinor: number;
  liquidMinor: number;
  formula: string;
  accounts: { accountId: string; name: string; displayMinor: number; contributionMinor: number; liquid: boolean }[];
}

export function netWorth(input: EngineInput, values?: { accountId: string; valueMinor: number }[]): NetWorthBreakdown {
  const accounts = input.accounts
    .filter((account) => !account.excludeFromNetWorth && !account.archived)
    .map((account) => {
      const override = values?.find((value) => value.accountId === account.id);
      const display = override ? override.valueMinor : displayBalance(account, input.transactions, input.asOf, false);
      const contribution = isLiability(account) ? -display : display;
      return {
        accountId: account.id,
        name: account.name,
        displayMinor: display,
        contributionMinor: contribution,
        liquid: isOnBudgetCash(account),
      };
    });
  const assets = accounts.filter((row) => row.contributionMinor > 0).reduce((s, row) => s + row.contributionMinor, 0);
  const liabilities = accounts.filter((row) => row.contributionMinor < 0).reduce((s, row) => s + -row.contributionMinor, 0);
  const liquid = accounts.filter((row) => row.liquid).reduce((s, row) => s + row.contributionMinor, 0);
  return {
    assetsMinor: assets,
    liabilitiesMinor: liabilities,
    netMinor: assets - liabilities,
    liquidMinor: liquid,
    formula: "Net worth is owned balances minus amounts owed. Liquid net worth is on-budget checking, savings, and cash only. Investment values are included only from holdings or a dated valuation you entered — missing prices are not filled in.",
    accounts,
  };
}

export function savingsRate(incomeMinor: number, spendingMinor: number): { rateBps: number | null; formula: string } {
  if (incomeMinor <= 0) return { rateBps: null, formula: "Savings rate needs positive income in the selected period." };
  const saved = incomeMinor - spendingMinor;
  return {
    rateBps: Math.round((saved / incomeMinor) * 10000),
    formula: "(Income − spending) / income. Transfers, credit-card payments, and refunds are not income. Refunds reduce spending.",
  };
}

export interface WatchlistSpec {
  id: string;
  name: string;
  payees?: string[];
  bucketIds?: string[];
  tags?: string[];
  targetMinor?: number;
  from?: string;
  to?: string;
}

export function evaluateWatchlist(spec: WatchlistSpec, input: EngineInput, asOf: string): {
  actualMinor: number;
  targetMinor: number | null;
  averageMonthlyMinor: number | null;
  transactionIds: string[];
  formula: string;
} {
  const from = spec.from ?? periodFromDate(asOf).start;
  const to = spec.to ?? asOf;
  const ids: string[] = [];
  let actual = 0;
  for (const txn of input.transactions) {
    if (!inRange(txn, from, to)) continue;
    if (spec.payees?.length && !spec.payees.some((payee) => txn.payee.toLowerCase().includes(payee.toLowerCase()))) continue;
    if (spec.tags?.length && !spec.tags.some((tag) => txn.tags?.includes(tag))) continue;
    if (spec.bucketIds?.length && !txn.splits.some((split) => split.bucketId && spec.bucketIds!.includes(split.bucketId))) continue;
    if (NON_SPEND.has(txn.type) || txn.type === "income") continue;
    const sign = txn.type === "refund" || txn.type === "reimbursement" ? -1 : 1;
    actual += sign * Math.abs(txn.amountMinor);
    ids.push(txn.id);
  }
  const days = Math.max(1, daysBetween(from, to) + 1);
  const average = Math.round((actual / days) * 30);
  return {
    actualMinor: actual,
    targetMinor: spec.targetMinor ?? null,
    averageMonthlyMinor: average,
    transactionIds: ids,
    formula: "Actual spending in the window, with refunds subtracted. The monthly average annualizes the selected days × 30 and does not invent activity outside the window. Pending transactions are excluded.",
  };
}

export interface RoadmapMilestone {
  id: string;
  label: string;
  complete: boolean;
  detail: string;
}

export function financialRoadmap(input: {
  emergencyMonths: number;
  essentialMonthlyMinor: number;
  emergencySavedMinor: number;
  debtBalanceMinor: number;
  retirementContributionAnnualMinor: number;
  retirementTargetAnnualMinor: number;
  order: { id: string; label: string }[];
}): RoadmapMilestone[] {
  const facts: Record<string, RoadmapMilestone> = {
    starter_emergency: {
      id: "starter_emergency",
      label: "Starter emergency buffer",
      complete: input.emergencySavedMinor >= input.essentialMonthlyMinor,
      detail: "One month of essential spending set aside.",
    },
    debt_free: {
      id: "debt_free",
      label: "Consumer debt payoff",
      complete: input.debtBalanceMinor <= 0,
      detail: "Modeled consumer debts are at zero.",
    },
    full_emergency: {
      id: "full_emergency",
      label: "Full emergency reserve",
      complete: input.emergencySavedMinor >= input.essentialMonthlyMinor * input.emergencyMonths,
      detail: `${input.emergencyMonths} months of essential spending.`,
    },
    retirement: {
      id: "retirement",
      label: "Retirement contribution",
      complete: input.retirementContributionAnnualMinor >= input.retirementTargetAnnualMinor && input.retirementTargetAnnualMinor > 0,
      detail: "Annual contributions meet the target you set. This is not a projection of investment returns.",
    },
  };
  return input.order.map((item) => facts[item.id] ?? { id: item.id, label: item.label, complete: false, detail: "Custom milestone — mark it when you decide it is done." });
}

const OCCURRENCES_PER_YEAR: Record<Cadence, number> = {
  weekly: 52,
  biweekly: 26,
  twice_monthly: 24,
  monthly: 12,
  every_2_months: 6,
  every_3_months: 4,
  every_6_months: 2,
  annual: 1,
  custom: 0,
};

/** Integer monthly equivalent. Custom cadences use a 30-day month and do not invent a default bill. */
export function monthlyEquivalentMinor(amountMinor: number, cadence: Cadence, customDays?: number): number {
  if (!Number.isInteger(amountMinor)) throw new Error("amount must be an integer number of minor units");
  if (cadence === "custom") {
    const days = customDays && customDays > 0 ? customDays : 30;
    return Math.round((amountMinor * 30) / days);
  }
  return Math.round((amountMinor * OCCURRENCES_PER_YEAR[cadence]) / 12);
}

export interface EssentialSource {
  name: string;
  monthlyMinor: number;
  kind: "bill" | "debt_minimum";
}

/**
 * Essential spending is the household's confirmed obligations, not a stand-in amount.
 * Flexible spending and expected income are left out. Loan minimums are included only
 * when that loan is not already represented by a confirmed payment schedule.
 */
export function essentialObligations(input: {
  schedules: Schedule[];
  buckets: Bucket[];
  accounts: Account[];
}): { amountMinor: number; sources: EssentialSource[]; formula: string } {
  const sources: EssentialSource[] = [];
  const coveredAccounts = new Set<string>();
  for (const schedule of input.schedules) {
    if (schedule.paused || schedule.direction !== "outflow" || schedule.confirmed === false) continue;
    if (schedule.type === "transfer" || schedule.type === "fill" || schedule.type === "income") continue;
    const bucket = schedule.bucketId ? input.buckets.find((item) => item.id === schedule.bucketId) : undefined;
    if (bucket?.systemRole) continue;
    const markedObligation = schedule.type === "bill" || schedule.type === "subscription" || schedule.type === "debt_payment";
    const fixedBucket = bucket?.flexRole === "fixed" || bucket?.flexRole === "non_monthly" || bucket?.purpose === "debt";
    if (!markedObligation && !fixedBucket) continue;
    if (!(schedule.cadence in OCCURRENCES_PER_YEAR)) continue;
    const monthly = monthlyEquivalentMinor(schedule.amountMinor, schedule.cadence, schedule.customDays);
    if (monthly <= 0) continue;
    sources.push({ name: schedule.name, monthlyMinor: monthly, kind: "bill" });
    if (schedule.accountId) coveredAccounts.add(schedule.accountId);
  }
  for (const account of input.accounts) {
    if (account.archived) continue;
    if (!["loan", "student_loan", "mortgage"].includes(account.kind)) continue;
    const minimum = account.minimumPaymentMinor ?? 0;
    if (minimum <= 0 || coveredAccounts.has(account.id)) continue;
    sources.push({ name: `${account.name} minimum`, monthlyMinor: minimum, kind: "debt_minimum" });
  }
  const amountMinor = sources.reduce((sum, source) => sum + source.monthlyMinor, 0);
  const formula = sources.length
    ? "Essential monthly spending adds the monthly equivalent of confirmed bills, subscriptions, and debt payments, plus loan minimums that are not already scheduled. Flexible spending and expected income are not included. No default amount is substituted."
    : "No confirmed bills or loan minimums are selected, so essential monthly spending is zero. Budget HQ PRO does not substitute a default amount.";
  return { amountMinor, sources, formula };
}

export function emergencyGap(essentialMonthlyMinor: number, months: number, currentMinor: number): {
  targetMinor: number;
  gapMinor: number;
  formula: string;
} {
  const target = essentialMonthlyMinor * months;
  return {
    targetMinor: target,
    gapMinor: Math.max(0, target - currentMinor),
    formula: "Target = essential monthly spending × months of coverage. Current funds are the emergency envelopes only, so the same dollars are not also counted as spendable cash.",
  };
}

export function accountRunningBalance(account: Account, txns: Transaction[], asOf: string): { id: string; date: string; signedMinor: number; displayMinor: number }[] {
  const rows = txns
    .filter((txn) => !txn.deleted && txn.date <= asOf && txn.bankStatus !== "pending")
    .filter((txn) => txn.accountId === account.id || txn.counterAccountId === account.id)
    .sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date < b.date ? -1 : 1));
  let signed = 0;
  return rows.map((txn) => {
    const leg = txn.accountId === account.id ? txn.amountMinor : -txn.amountMinor;
    signed += leg;
    const display = isLiability(account) ? -signed : signed;
    return { id: txn.id, date: txn.date, signedMinor: leg, displayMinor: display };
  });
}
