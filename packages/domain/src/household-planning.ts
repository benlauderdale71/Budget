import { addDays, isIsoDate } from "./dates.js";
import { projectCash, type ForecastEvent } from "./forecast.js";
import type { CommitmentRecord, GrantRecord, GroupExpenseRecord, InvoiceRecord, MileageRecord, RefundRecord } from "./finance-expansion.js";
import type { SpendingFilters, SpendingLayout } from "./spending-report.js";
import type { CommerceRecord, FundReview, RentalRecord, TaxRecord, WalletBook } from "./operations.js";
import type { LongPlan } from "./lifetime-plan.js";
import type { InvestmentPerformance } from "./performance.js";
import type { ServiceSavings } from "./service-savings.js";

export type PlanningGoal = "deadline" | "fees" | "interest" | "smallest";
export type PlanningEvent = ForecastEvent & { accountId?: string; bucketId?: string | null };
export type PlanningSnapshot = { asOf: string; days: number; startingMinor: number; events: PlanningEvent[] };
export type PaymentRule = { defer: boolean; feeMinor: number; annualRate: number };
export type ScenarioChange = {
  key: string; label: string; date: string; amountMinor: number;
  kind: "income" | "expense" | "goal" | "debt"; replacesId?: string;
  interestChangeMinor?: number; goalId?: string;
};

export function paymentPlan(snapshot: PlanningSnapshot, options: {
  bufferMinor: number; essentialsMinor: number; useExpectedPay: boolean; goal: PlanningGoal; rules: Record<string, PaymentRule>;
}) {
  const cashEvents = snapshot.events.filter((event) => event.kind !== "plan" && event.kind !== "transfer" && (options.useExpectedPay || !event.expectedIncome));
  const income = cashEvents.filter((event) => event.amountMinor > 0);
  const bills = cashEvents.filter((event) => event.amountMinor < 0);
  const due = new Map<string, typeof bills>();
  const deposits = new Map<string, number>();
  for (const bill of bills) due.set(bill.date, [...(due.get(bill.date) ?? []), bill]);
  for (const pay of income) deposits.set(pay.date, (deposits.get(pay.date) ?? 0) + pay.amountMinor);
  const rules = (bill: PlanningEvent) => options.rules[bill.id] ?? { defer: false, feeMinor: 0, annualRate: 0 };
  let balance = snapshot.startingMinor;
  const waiting: typeof bills = [];
  const payments: Array<{ id: string; label: string; due: string; date: string | null; amountMinor: number; status: "on-time" | "late" | "review" }> = [];
  const rows = [];
  const paydays = [...deposits.keys()].sort();
  for (let offset = 0; offset < snapshot.days; offset += 1) {
    const date = addDays(snapshot.asOf, offset);
    const pay = deposits.get(date) ?? 0;
    const essentials = pay ? options.essentialsMinor : 0;
    const outstanding = waiting.length;
    const today = due.get(date) ?? [];
    balance += pay - essentials;
    waiting.push(...today);
    const nextPay = paydays.find((day) => day > date) ?? addDays(snapshot.asOf, snapshot.days);
    const reservedMinor = bills.filter((bill) => bill.date > date && bill.date < nextPay && !rules(bill).defer).reduce((total, bill) => total - bill.amountMinor, 0);
    const priority = (left: PlanningEvent, right: PlanningEvent) => {
      const a = rules(left), b = rules(right);
      return Number(a.defer) - Number(b.defer) || (options.goal === "fees" ? b.feeMinor - a.feeMinor
        : options.goal === "interest" ? b.annualRate * -right.amountMinor - a.annualRate * -left.amountMinor
        : options.goal === "smallest" ? right.amountMinor - left.amountMinor : 0)
        || left.date.localeCompare(right.date) || left.id.localeCompare(right.id);
    };
    waiting.sort(priority);
    let paidMinor = 0;
    for (let index = 0; index < waiting.length;) {
      const bill = waiting[index];
      const amount = -bill.amountMinor;
      const overdueRequired = rules(bill).defer ? waiting.filter((item) => !rules(item).defer).reduce((sum, item) => sum - item.amountMinor, 0) : 0;
      const reserve = rules(bill).defer ? reservedMinor + overdueRequired : 0;
      if (balance - amount < options.bufferMinor + reserve) { index += 1; continue; }
      balance -= amount;
      paidMinor += amount;
      payments.push({ id: bill.id, label: bill.label, due: bill.date, date, amountMinor: amount, status: date === bill.date ? "on-time" : "late" });
      waiting.splice(index, 1);
    }
    if (pay || today.length || outstanding !== waiting.length || offset === 0) rows.push({ date, payMinor: pay, essentialsMinor: essentials, paidMinor, reservedMinor, balanceMinor: balance, unpaidMinor: waiting.reduce((sum, bill) => sum - bill.amountMinor, 0) });
  }
  for (const bill of waiting) payments.push({ id: bill.id, label: bill.label, due: bill.date, date: null, amountMinor: -bill.amountMinor, status: "review" });
  const atRisk = payments.filter((payment) => payment.status !== "on-time");
  const riskCosts = atRisk.reduce((total, payment) => {
    const rule = options.rules[payment.id];
    if (!rule) return total;
    const through = payment.date ?? addDays(snapshot.asOf, snapshot.days);
    const days = Math.max(0, (Date.parse(through) - Date.parse(payment.due)) / 86400000);
    return { feesMinor: total.feesMinor + rule.feeMinor, interestMinor: total.interestMinor + Math.round(payment.amountMinor * rule.annualRate * days / 36500) };
  }, { feesMinor: 0, interestMinor: 0 });
  return { rows, payments, endingMinor: balance, atRisk, ...riskCosts };
}

export type PlanningTask = { key: string; label: string; date: string; owner: string; done: boolean; amountMinor?: number };
export type WorkspacePayload =
  | ServiceSavings
  | { kind: "advisor-case"; recipientId: string; expires: string; agenda: string; meeting: string;
    metrics: Array<{ key: string; label: string; amountMinor: number; currency: string }>;
    messages: Array<{ id: string; by: "owner" | "advisor"; sentAt: string; text: string }> }
  | RefundRecord | MileageRecord | CommitmentRecord | GrantRecord | GroupExpenseRecord | InvoiceRecord | TaxRecord | RentalRecord | CommerceRecord | LongPlan | WalletBook | FundReview | InvestmentPerformance
  | { kind: "spending-report"; period: "fixed" | "month" | "last-month" | "90-days" | "year" | "last-year"; filters: SpendingFilters; layout?: SpendingLayout }
  | { kind: "payments"; accountId: string; days: number; bufferMinor: number; essentialsMinor: number; useExpectedPay: boolean; rules: Array<PaymentRule & { id: string }>; goal: PlanningGoal; tasks: PlanningTask[] }
  | { kind: "scenario"; accountId: string; days: number; includeExpectedIncome: boolean; changes: ScenarioChange[]; tasks: PlanningTask[] }
  | { kind: "policy"; insurer: string; policyReference: string; contact: string; renews: string; deductibleMinor: number; limitMinor: number; basis: "replacement" | "actual-cash-value" | "unknown"; riders: string; notes: string }
  | { kind: "claim"; policyId: string; incidentDate: string; reference: string; status: "preparing" | "submitted" | "settled"; items: Array<{ assetId: string; name: string; serial: string; condition: string; quantity: number; resaleMinor: number | null; replacementMinor: number | null; valuationDate: string; documentIds: string[] }>; expenseIds: string[]; reimbursementIds: string[]; notes: string }
  | { kind: "handoff"; recipientId: string; expires: string; tasks: PlanningTask[]; contacts: string; instructions: string; documentIds: string[] };

export type WorkspaceRecord = { id: string; title: string; version: number; updatedAt: string; owned: boolean; canEdit?: boolean; payload: WorkspacePayload };

export function compareHouseholdScenario(snapshot: PlanningSnapshot, changes: ScenarioChange[], includeExpectedIncome: boolean) {
  const events = snapshot.events.filter((event) => event.kind !== "plan" && event.kind !== "transfer");
  const ids = new Set(events.map((event) => event.id));
  const valid = changes.filter((change) => isIsoDate(change.date));
  const replacements = new Set(valid.flatMap((change) => change.replacesId && ids.has(change.replacesId) ? [change.replacesId] : []));
  const current = valid.filter((change) => !change.replacesId || replacements.has(change.replacesId));
  const end = addDays(snapshot.asOf, snapshot.days - 1);
  const within = current.filter((change) => change.date >= snapshot.asOf && change.date <= end);
  const modified: ForecastEvent[] = [...events.filter((event) => !replacements.has(event.id)), ...within.map((change): ForecastEvent => ({
    id: `scenario:${change.key}`, date: change.date, label: change.label, amountMinor: change.amountMinor,
    kind: change.kind === "income" ? "income" : "expense", expectedIncome: change.kind === "income" && change.amountMinor > 0,
  }))];
  const simulate = (items: ForecastEvent[]) => {
    const result = projectCash({ startingMinor: snapshot.startingMinor, startDate: snapshot.asOf, days: snapshot.days, events: items, includeExpectedIncome });
    const negative = new Set(result.points.filter((point) => point.balanceMinor < 0).map((point) => point.date));
    return { ...result, billsAtRisk: items.filter((event) => event.amountMinor < 0 && negative.has(event.date)) };
  };
  return { baseline: simulate(events), projected: simulate(modified), missingReplacements: changes.filter((change) => change.replacesId && !ids.has(change.replacesId)),
    outsideHorizon: [...changes.filter((change) => !isIsoDate(change.date)), ...current.filter((change) => change.date < snapshot.asOf || change.date > end)],
    goalMinor: within.filter((change) => change.kind === "goal").reduce((sum, change) => sum - change.amountMinor, 0),
    goalAllocations: within.filter((change) => change.kind === "goal" && change.goalId).map((change) => ({ goalId: change.goalId!, date: change.date, amountMinor: -change.amountMinor })),
    interestChangeMinor: within.filter((change) => change.kind === "debt").reduce((sum, change) => sum + (change.interestChangeMinor ?? 0), 0),
  };
}
