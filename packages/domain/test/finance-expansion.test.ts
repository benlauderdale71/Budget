import { expect, it } from "vitest";
import { equityGrant, findRecurringCharges, fundCommitment, groupBalances, invoiceTotals, mileageTotals, refundProgress, type GroupExpenseRecord, type InvoiceRecord } from "../src/finance-expansion.js";

it("matches calendar-month charges and ignores duplicates, stale patterns and incoming money", () => {
  const charges = ["2025-12-31", "2026-01-31", "2026-02-28"].map((date, index) => ({ id: String(index), payee: index === 1 ? "ACME-media" : "Acme Media", accountId: "a", date, amountMinor: -[1999, 2099, 1999][index] }));
  expect(findRecurringCharges(charges, "2026-03-03")).toEqual([expect.objectContaining({ cadence: "monthly", amountMinor: 1999, nextDate: "2026-03-28" })]);
  expect(findRecurringCharges([...charges, { ...charges[0], id: "duplicate" }], "2026-03-03")).toEqual([]);
  expect(findRecurringCharges(charges, "2026-04-17")).toEqual([]);
  expect(findRecurringCharges(charges.map((item) => ({ ...item, amountMinor: 100 })), "2026-03-03")).toEqual([]);
});

it("tracks partial and overdue returns and excludes personal mileage costs", () => {
  expect(refundProgress(3000, 1200, "2026-07-01", "2026-07-01", false)).toEqual({ remainderMinor: 1800, status: "Partially received" });
  expect(refundProgress(3000, 1200, "2026-07-01", "2026-07-02", false).status).toBe("Overdue");
  expect(refundProgress(3000, 3100, "2026-07-01", "2026-07-02", false)).toEqual({ remainderMinor: 0, status: "Received" });
  const trip = { key: "1", date: "2026-07-01", origin: "A", destination: "B", purpose: "", business: true, distanceHundredths: 1000, parkingMinor: 100, tollsMinor: 0 };
  expect(mileageTotals({ kind: "mileage", year: 2026, unit: "mi", rateMinor: 72.5, trips: [trip, { ...trip, key: "2", business: false }, { ...trip, key: "3", date: "2025-12-31" }] })).toEqual({ businessHundredths: 1000, personalHundredths: 1000, extraMinor: 100, estimateMinor: 825 });
});

it("distinguishes contribution commitments, dated vesting and expired options", () => {
  const event = { key: "paid", date: "2026-01-15", label: "Initial draw", type: "call" as const, amountMinor: 2000, settled: true };
  expect(fundCommitment({ kind: "commitment", committedMinor: 10000, notes: "", events: [event, { ...event, key: "past", amountMinor: 3000, settled: false }, { ...event, key: "distribution", type: "distribution", amountMinor: 500 }] }, "2026-05-01")).toMatchObject({ paidCalls: 2000, overdueCalls: 3000, unfundedMinor: 8000, unscheduledMinor: 5000, netInvestedMinor: 1500 });
  const grant = { kind: "grant" as const, grantType: "iso" as const, ticker: "FIX", grantDate: "2025-01-01", expiration: "2026-06-01", grantedUnits: 100, sharePriceMinor: 1250, strikeMinor: 750, withholdingBps: 3000, notes: "", vesting: [{ key: "half", date: "2026-01-01", units: 50 }] };
  expect(equityGrant(grant, "2026-05-01")).toMatchObject({ vested: 50, unscheduled: 50, vestedValueMinor: 25000, exerciseCostMinor: 37500, modeledWithholdingMinor: 7500 });
  expect(equityGrant(grant, "2026-06-02")).toMatchObject({ expired: true, vested: 50, vestedValueMinor: 0, exerciseCostMinor: 0 });
});

it("allocates indivisible cents and reconciles partial group settlements", () => {
  const group: GroupExpenseRecord = { kind: "group-expenses", people: ["a", "b", "c"].map((key) => ({ key, name: key })), expenses: [
    { key: "e", date: "2026-07-01", label: "Lunch", payer: "a", amountMinor: 100, split: "equal", shares: ["c", "b", "a"].map((person) => ({ person, value: 1 })) },
    { key: "w", date: "2026-07-01", label: "Taxi", payer: "b", amountMinor: 75, split: "weighted", shares: [{ person: "b", value: 2 }, { person: "c", value: 1 }] },
  ], settlements: [{ key: "s", date: "2026-07-02", from: "c", to: "a", amountMinor: 20 }] };
  const result = groupBalances(group);
  expect(Object.fromEntries(result.balances)).toEqual({ a: 46, b: -8, c: -38 });
  expect(result.suggested).toEqual([{ from: "b", to: "a", amountMinor: 8 }, { from: "c", to: "a", amountMinor: 38 }]);
  expect(() => groupBalances({ ...group, expenses: [{ ...group.expenses[0], split: "exact" }] })).toThrow("Exact shares");
});

it("computes invoice tax and ages only the receivable balance", () => {
  const invoice: InvoiceRecord = { kind: "invoice", number: "FIX", issuer: "Seller", customer: "Buyer", issueDate: "2026-07-01", dueDate: "2026-07-15", state: "issued", taxBps: 825, notes: "", items: [{ key: "work", description: "Work", quantity: 2, unitMinor: 1000 }], payments: [{ key: "payment", date: "2026-07-02", amountMinor: 1000, reference: "Check" }] };
  expect(invoiceTotals(invoice, "2026-07-10")).toEqual({ subtotalMinor: 2000, taxMinor: 165, totalMinor: 2165, paidMinor: 1000, balanceMinor: 1165, status: "Partially paid" });
  expect(invoiceTotals(invoice, "2026-07-16").status).toBe("Overdue");
});
