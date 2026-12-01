import { addDays } from "./dates.js";

export type RecurringCharge = { id: string; payee: string; accountId: string; date: string; amountMinor: number };
export type RecurringSuggestion = { key: string; payee: string; accountId: string; cadence: "weekly" | "biweekly" | "monthly" | "every_3_months" | "annual"; nextDate: string; amountMinor: number; observations: RecurringCharge[] };

const day = 86_400_000;
const intervals = [
  { cadence: "weekly", target: 7, tolerance: 1, months: 0 },
  { cadence: "biweekly", target: 14, tolerance: 2, months: 0 },
  { cadence: "monthly", target: 30, tolerance: 5, months: 1 },
  { cadence: "every_3_months", target: 91, tolerance: 8, months: 3 },
  { cadence: "annual", target: 365, tolerance: 15, months: 12 },
] as const;

export function merchantKey(payee: string) {
  return payee.normalize("NFKC").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 240);
}

function nextOccurrence(last: string, interval: typeof intervals[number]) {
  if (!interval.months) return addDays(last, interval.target);
  const [year, month, date] = last.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1 + interval.months, 1));
  const end = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(date, end));
  return next.toISOString().slice(0, 10);
}

export function findRecurringCharges(charges: RecurringCharge[], asOf: string): RecurringSuggestion[] {
  const groups = new Map<string, RecurringCharge[]>();
  for (const charge of charges) {
    const merchant = merchantKey(charge.payee);
    if (!merchant || charge.amountMinor >= 0 || charge.date > asOf) continue;
    const key = `${charge.accountId}:${merchant}`;
    const existing = groups.get(key);
    if (existing) existing.push(charge); else groups.set(key, [charge]);
  }
  const suggestions: RecurringSuggestion[] = [];
  for (const [key, rows] of groups) {
    const byDate = new Map<string, RecurringCharge>();
    const ambiguous = new Set<string>();
    for (const row of rows) {
      if (byDate.has(row.date)) ambiguous.add(row.date);
      byDate.set(row.date, row);
    }
    // Same-day collisions can represent different services from one merchant.
    const evidence = [...byDate.values()].filter((row) => !ambiguous.has(row.date)).sort((a, b) => a.date.localeCompare(b.date)).slice(-5);
    if (evidence.length < 3 || ambiguous.size) continue;
    const gaps = evidence.slice(1).map((row, index) => (Date.parse(row.date) - Date.parse(evidence[index].date)) / day);
    const interval = intervals.find((item) => gaps.slice(-3).every((gap) => Math.abs(gap - item.target) <= item.tolerance));
    if (!interval) continue;
    const last = evidence[evidence.length - 1];
    const nextDate = nextOccurrence(last.date, interval);
    if (addDays(nextDate, interval.tolerance) < asOf) continue;
    const amounts = evidence.map((row) => -row.amountMinor).sort((a, b) => a - b);
    const middle = Math.floor(amounts.length / 2);
    const amountMinor = amounts.length % 2 ? amounts[middle] : Math.round((amounts[middle - 1] + amounts[middle]) / 2);
    suggestions.push({ key, payee: last.payee, accountId: last.accountId, cadence: interval.cadence, nextDate: nextDate < asOf ? asOf : nextDate, amountMinor, observations: evidence });
  }
  return suggestions.sort((a, b) => a.nextDate.localeCompare(b.nextDate) || a.payee.localeCompare(b.payee));
}

export type RefundRecord = { kind: "return"; purchaseId: string; expectedMinor: number; dueDate: string; reference: string; refundIds: string[]; cancelled: boolean; notes: string };
export type MileageRecord = { kind: "mileage"; year: number; unit: "mi" | "km"; rateMinor: number; trips: Array<{ key: string; date: string; origin: string; destination: string; purpose: string; distanceHundredths: number; business: boolean; parkingMinor: number; tollsMinor: number }> };
export type CommitmentRecord = { kind: "commitment"; committedMinor: number; events: Array<{ key: string; date: string; label: string; type: "call" | "distribution"; amountMinor: number; settled: boolean }>; notes: string };
export type GrantRecord = { kind: "grant"; grantType: "rsu" | "iso" | "nso" | "shares"; ticker: string; grantDate: string; expiration: string; grantedUnits: number; sharePriceMinor: number; strikeMinor: number; withholdingBps: number; vesting: Array<{ key: string; date: string; units: number }>; notes: string };
export type GroupExpenseRecord = {
  kind: "group-expenses";
  people: Array<{ key: string; name: string }>;
  expenses: Array<{ key: string; date: string; label: string; payer: string; amountMinor: number; split: "equal" | "weighted" | "exact"; shares: Array<{ person: string; value: number }> }>;
  settlements: Array<{ key: string; date: string; from: string; to: string; amountMinor: number }>;
};
export type InvoiceRecord = {
  kind: "invoice";
  currency?: string;
  number: string;
  issuer: string;
  customer: string;
  issueDate: string;
  dueDate: string;
  state: "draft" | "issued" | "void";
  taxBps: number;
  items: Array<{ key: string; description: string; quantity: number; unitMinor: number }>;
  payments: Array<{ key: string; date: string; amountMinor: number; reference: string; transactionId?: string;
    processorReceipt?: { processor: "stripe" | "paypal"; id: string } }>;
  notes: string;
};

export function invoiceTotals(invoice: InvoiceRecord, today: string) {
  const subtotalMinor = invoice.items.reduce((sum, item) => sum + item.quantity * item.unitMinor, 0);
  const taxMinor = Math.round(subtotalMinor * (invoice.taxBps / 10000));
  const totalMinor = subtotalMinor + taxMinor;
  const paidMinor = invoice.payments.filter((payment) => payment.date <= today).reduce((sum, payment) => sum + payment.amountMinor, 0);
  const balanceMinor = Math.max(0, totalMinor - paidMinor);
  const status = invoice.state === "draft" ? "Draft" : invoice.state === "void" ? "Void" : !balanceMinor ? "Paid" : today > invoice.dueDate ? "Overdue" : paidMinor ? "Partially paid" : "Open";
  return { subtotalMinor, taxMinor, totalMinor, paidMinor, balanceMinor, status };
}

export function groupBalances(group: GroupExpenseRecord) {
  const balances = new Map(group.people.map(({ key }) => [key, 0]));
  const add = (person: string, amount: number) => balances.set(person, (balances.get(person) ?? 0) + amount);
  for (const expense of group.expenses) {
    const people = new Set(expense.shares.map(({ person }) => person));
    if (!balances.has(expense.payer) || !people.size || people.size !== expense.shares.length || [...people].some((person) => !balances.has(person)) || expense.amountMinor <= 0) throw new Error("Choose a payer and at least one distinct participant for each expense.");
    const weights = expense.shares.map(({ value }) => expense.split === "equal" ? 1 : value);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    if (expense.split === "exact" && total !== expense.amountMinor) throw new Error("Exact shares must add up to the expense amount.");
    if (!total || weights.some((weight) => weight <= 0)) throw new Error("Enter a positive value for each selected share.");
    const scale = BigInt(total);
    const portions = expense.shares.map(({ person }, index) => {
      const numerator = BigInt(expense.amountMinor) * BigInt(weights[index]);
      return { person, amount: Number(numerator / scale), remainder: Number(numerator % scale) };
    }).sort((a, b) => b.remainder - a.remainder || a.person.localeCompare(b.person));
    let left = expense.amountMinor - portions.reduce((sum, portion) => sum + portion.amount, 0);
    add(expense.payer, expense.amountMinor);
    for (const portion of portions) add(portion.person, -(portion.amount + (left-- > 0 ? 1 : 0)));
  }
  for (const entry of group.settlements) {
    if (entry.from === entry.to || !balances.has(entry.from) || !balances.has(entry.to) || entry.amountMinor <= 0) throw new Error("Each recorded settlement needs two different participants and a positive amount.");
    add(entry.from, entry.amountMinor);
    add(entry.to, -entry.amountMinor);
  }
  const debtors = [...balances].filter(([, amount]) => amount < 0).map(([person, amount]) => ({ person, amount: -amount }));
  const creditors = [...balances].filter(([, amount]) => amount > 0).map(([person, amount]) => ({ person, amount }));
  const suggested: Array<{ from: string; to: string; amountMinor: number }> = [];
  for (const debtor of debtors) {
    for (const creditor of creditors) {
      const amountMinor = Math.min(debtor.amount, creditor.amount);
      if (!amountMinor) continue;
      suggested.push({ from: debtor.person, to: creditor.person, amountMinor });
      debtor.amount -= amountMinor;
      creditor.amount -= amountMinor;
      if (!debtor.amount) break;
    }
  }
  return { balances, suggested };
}

export function refundProgress(expectedMinor: number, postedMinor: number, dueDate: string, today: string, cancelled: boolean) {
  const remainderMinor = Math.max(0, expectedMinor - postedMinor);
  return { remainderMinor, status: cancelled ? "Closed" : remainderMinor === 0 ? "Received" : today > dueDate ? "Overdue" : postedMinor > 0 ? "Partially received" : "Expected" };
}

export function mileageTotals(value: MileageRecord) {
  const trips = value.trips.filter((trip) => trip.date.startsWith(`${value.year}-`));
  const work = trips.filter((trip) => trip.business);
  const distance = (items: typeof trips) => items.reduce((total, trip) => total + trip.distanceHundredths, 0);
  const businessHundredths = distance(work), personalHundredths = distance(trips) - businessHundredths;
  const extraMinor = work.reduce((total, trip) => total + trip.parkingMinor + trip.tollsMinor, 0);
  return { businessHundredths, personalHundredths, extraMinor, estimateMinor: Math.round(businessHundredths * value.rateMinor / 100) + extraMinor };
}

export function fundCommitment(value: CommitmentRecord, today: string) {
  let paidCalls = 0, received = 0, scheduledCalls = 0, expectedDistributions = 0, overdueCalls = 0;
  for (const event of value.events) {
    if (event.type === "call") {
      if (event.settled) paidCalls += event.amountMinor;
      else { scheduledCalls += event.amountMinor; if (event.date < today) overdueCalls += event.amountMinor; }
    } else if (event.settled) received += event.amountMinor;
    else expectedDistributions += event.amountMinor;
  }
  return { paidCalls, received, scheduledCalls, expectedDistributions, overdueCalls, unfundedMinor: Math.max(0, value.committedMinor - paidCalls), unscheduledMinor: Math.max(0, value.committedMinor - paidCalls - scheduledCalls), netInvestedMinor: paidCalls - received };
}

export function equityGrant(value: GrantRecord, today: string) {
  const expired = !!value.expiration && today > value.expiration;
  const vested = value.vesting.filter((row) => row.date <= today).reduce((total, row) => total + row.units, 0);
  const allocated = value.vesting.reduce((total, row) => total + row.units, 0);
  const option = value.grantType === "iso" || value.grantType === "nso";
  const vestedValueMinor = expired && option ? 0 : vested * Math.max(0, value.sharePriceMinor - (option ? value.strikeMinor : 0));
  return { expired, vested, scheduledUnvested: allocated - vested, unscheduled: value.grantedUnits - allocated,
    vestedValueMinor, exerciseCostMinor: option && !expired ? vested * value.strikeMinor : 0,
    modeledWithholdingMinor: Math.round(vestedValueMinor * (value.withholdingBps / 10000)) };
}
