import { expect, it } from "vitest";
import { amazonChargeSuggestions, amazonGroupError } from "../src/amazon-matching.js";
import { commerceCsvRows } from "../src/operations.js";

const importColumns = { reference: 0, orderId: 1, date: 2, amount: 3, description: 4, currency: -1, status: -1 };

it("retains distinct order items and proposes exact single or split charges", () => {
  const { output, duplicate } = commerceCsvRows([
    ["SKU-A", "Order A", "2026-11-05", "10.00", "Notebook"],
    ["SKU-B", "Order A", "2026-11-05", "17.50", "Calculator"],
    ["SKU-A", "Order B", "2026-11-06", "10.00", "Notebook again"],
  ], importColumns, "amazon", "USD");
  expect(duplicate).toBe(0);
  expect(output.map((row) => row.orderId)).toEqual(["Order A", "Order A", "Order B"]);
  const ledger = [
    { id: "one", date: "2026-11-06", currency: "USD", amountMinor: -1000, payee: "AMZN" },
    { id: "two", date: "2026-11-07", currency: "USD", amountMinor: -1750, payee: "Amazon" },
    { id: "three", date: "2026-11-06", currency: "USD", amountMinor: -2750, payee: "AMZN combined" },
    { id: "old", date: "2026-09-01", currency: "USD", amountMinor: -2750, payee: "Amazon" },
  ];
  const rows = output.slice(0, 2);
  expect(amazonChargeSuggestions(rows, ledger).suggestions).toEqual([["three"], ["one", "two"]]);
  expect(amazonGroupError(rows, ledger.slice(0, 2))).toBeNull();
  expect(amazonGroupError(rows, [ledger[0]])).toMatch(/add up exactly/);
});

it("requires consistent direction, currency, and nearby dates for every original row", () => {
  const { output } = commerceCsvRows([
    ["a", "A", "2026-11-05", "10.00", "Item"],
    ["b", "B", "2026-09-01", "5.00", "Old item"],
    ["c", "C", "2026-11-07", "-5.00", "Refund"],
  ], importColumns, "amazon", "USD");
  const recent = { id: "recent", date: "2026-11-06", currency: "USD", amountMinor: -1500, payee: "Amazon" };
  expect(amazonGroupError(output.slice(0, 2), [recent])).toMatch(/within ten days/);
  expect(amazonGroupError([output[0], output[2]], [recent])).toMatch(/same currency and direction/);
  expect(amazonGroupError([output[0]], [{ ...recent, amountMinor: -1000, currency: "CAD" }])).toMatch(/same currency/);
});

it("can import a positive-amount refund file without treating the refunds as debits", () => {
  const { output } = commerceCsvRows([["R1", "Order-1", "2026-11-08", "8.50", "Partial refund"]], importColumns, "amazon", "USD", true);
  expect(output[0]).toMatchObject({ reference: "R1", orderId: "Order-1", amountMinor: 850 });
});
