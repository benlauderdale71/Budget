import { expect, it } from "vitest";
import { commerceCandidates, commerceCsvRows, portfolioCoverage, rentalRecordError, rentalStatement, taxWorksheet, type RentalRecord, type TaxRecord } from "../src/operations.js";
import type { EngineInput, Transaction } from "../src/types.js";

it("maps each eligible split once, preserves refunds, and keeps hidden and pending amounts out", () => {
  const base: Transaction = { id: "expense", date: "2026-11-02", accountId: "cash", amountMinor: -12000, currency: "USD", type: "expense", payee: "Vendor", splits: [], bankStatus: "posted", reviewStatus: "reviewed" };
  const input: EngineInput = { currency: "USD", asOf: "2026-11-20", accounts: [], buckets: [], assignments: [], transactions: [
    { ...base, splits: [{ bucketId: "tools", amountMinor: 10000, role: "expense", taxCode: "override" }, { bucketId: "tools", amountMinor: 2000, role: "expense" }] },
    { ...base, id: "refund", type: "refund", amountMinor: 1000, splits: [{ bucketId: "tools", amountMinor: 1000, role: "refund" }] },
    { ...base, id: "income", type: "income", amountMinor: 40000 },
    { ...base, id: "pending", bankStatus: "pending" },
    { ...base, id: "hidden", accountId: "secret" },
    { ...base, id: "future", date: "2026-12-01" },
    { ...base, id: "excluded", excludeFromReports: true },
  ] };
  const value: TaxRecord = { kind: "tax-mapping", year: 2026, accountId: "", mappings: [
    { key: "a", source: "category", sourceId: "tools", form: "Business", line: "tools", label: "" },
    { key: "b", source: "code", sourceId: "override", form: "Business", line: "equipment", label: "" },
  ] };
  const worksheet = taxWorksheet(input, value, new Set(["cash"]));
  expect(worksheet.lines).toHaveLength(4);
  expect(worksheet.unmapped).toBe(1);
  expect(worksheet.groups).toEqual([expect.objectContaining({ line: "equipment", amountMinor: 10000 }), expect.objectContaining({ line: "tools", amountMinor: 1000, count: 2 })]);
});

const rental: RentalRecord = {
  kind: "rental", location: "Fixture", currency: "USD",
  leases: [{ key: "a", unit: "A", tenant: "Fixture tenant", firstDue: "2026-01-31", ends: "2026-03-31", rentMinor: 100000 }],
  entries: [
    { key: "first", lease: "a", date: "2025-12-31", rentDue: "", kind: "deposit", amountMinor: 80000, description: "" },
    { key: "rent", lease: "a", date: "2026-02-15", rentDue: "2026-01-31", kind: "rent", amountMinor: 90000, description: "" },
    { key: "repair", lease: "", date: "2026-02-15", rentDue: "", kind: "expense", amountMinor: 4000, description: "" },
  ],
  jobs: [],
};

it("preserves the end-of-month lease anchor and carries prior-year deposits into the statement", () => {
  expect(rentalRecordError(rental, "2026-03-01")).toBeNull();
  const result = rentalStatement(rental, 2026, "2026-03-01");
  expect(result.rentRoll.map(({ date }) => date)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
  expect(result).toMatchObject({ rentReceivedMinor: 90000, overdueMinor: 110000, operatingCashMinor: 86000, depositsHeldMinor: 80000 });
});

it("rejects unearned deposit refunds and invalid rent allocations", () => {
  expect(rentalRecordError({ ...rental, entries: [...rental.entries, { ...rental.entries[0], key: "return", date: "2026-02-01", kind: "deposit-return", amountMinor: 80001 }] }, "2026-03-01")).toMatch(/cannot exceed/);
  expect(rentalRecordError({ ...rental, entries: [{ ...rental.entries[1], rentDue: "2026-02-27" }] }, "2026-03-01")).toMatch(/scheduled/);
});

it("preserves signed Venmo amounts and matches Amazon charges conservatively", () => {
  const columns = { reference: 0, date: 1, amount: 2, currency: -1, description: 3, status: 4 };
  const venmo = commerceCsvRows([["V", "2026-11-02T18:30:55", "+ $13.20", "Lunch", "Complete"], ["B", "2026-11-02", "- $2", "Pending", "Pending"]], columns, "venmo", "USD");
  expect(venmo.output[0]).toMatchObject({ amountMinor: 1320, date: "2026-11-02", description: "Lunch" });
  expect(venmo.ignored).toBe(1);
  const amazon = commerceCsvRows([["A", "11/2/2026", "$15.00", "Fixture", "Shipped"], ["A", "11/2/2026", "$15.00", "Fixture", "Shipped"], ["R", "11/4/2026", "($7.50)", "Refund", "Posted"]], columns, "amazon", "USD");
  expect(amazon.output.map((row) => row.amountMinor)).toEqual([-1500, 750]);
  expect(amazon.duplicate).toBe(1);
  const seed = { date: "2026-11-03", currency: "USD", amountMinor: -1500 };
  const hits = commerceCandidates(amazon.output[0], "amazon", [
    { ...seed, id: "other-payee", payee: "Coffee" },
    { ...seed, id: "amazon", payee: "AMZN", date: "2026-11-05" },
    { ...seed, id: "wrong-currency", payee: "Amazon", currency: "CAD" },
    { ...seed, id: "too-old", payee: "Amazon", date: "2026-10-20" },
  ]);
  expect(hits.map((row) => row.id)).toEqual(["amazon", "other-payee"]);
});

it("extracts Venmo counterparties and masks instrument identifiers before saving the preview", () => {
  const result = commerceCsvRows([["v-1", "11/14/2026", "- $26.50", "Lunch", "Complete", "Sam", "Jamie", "Payment", "VISA 4250-0000-0000-1111", "Venmo balance", "$0.50"]],
    { reference: 0, date: 1, amount: 2, description: 3, status: 4, from: 5, to: 6, type: 7, fundingSource: 8, destination: 9, fee: 10, currency: -1 }, "venmo", "USD");
  expect(result.errors).toEqual([]);
  expect(result.output[0]).toMatchObject({ amountMinor: -2650, venmo: { from: "Sam", to: "Jamie", type: "Payment", fundingSource: "VISA •••• 1111", destination: "Venmo balance", feeMinor: 50 } });
  expect(JSON.stringify(result)).not.toContain("4250-0000");
});

it("calculates coverage separately for fees and shocks and aggregates symbol exposure", () => {
  const metrics = portfolioCoverage([
    { holdingId: "a", symbol: "CORE", marketValueMinor: 60000 },
    { holdingId: "b", symbol: "CORE", marketValueMinor: 20000 },
    { holdingId: "c", symbol: "BOND", marketValueMinor: 20000 },
    { holdingId: "d", symbol: "MISSING", marketValueMinor: null },
  ], { kind: "fund-review", assessments: [
    { key: "fee", holdingId: "a", expenseBps: 20, stressBps: null, source: "", constituents: [{ symbol: "MSFT", weightBps: 1000 }] },
    { key: "shock", holdingId: "c", expenseBps: null, stressBps: -500, source: "", constituents: [{ symbol: "MSFT", weightBps: 500 }, { symbol: "AAPL", weightBps: 1000 }] },
  ] });
  expect(metrics).toMatchObject({ totalMinor: 100000, annualFeeMinor: 120, feeBps: 20, feeCoverageBps: 6000, stressChangeMinor: -1000,
    stressCoverageBps: 2000, concentration: [{ symbol: "CORE", weightBps: 8000 }, { symbol: "BOND", weightBps: 2000 }],
    underlyingCoverageBps: 900, underlying: [{ symbol: "MSFT", weightBps: 700 }, { symbol: "AAPL", weightBps: 200 }] });
});
