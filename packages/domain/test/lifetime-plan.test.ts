import { expect, it } from "vitest";
import { compareConversionBands, projectLongPlan, type LongPlan } from "../src/lifetime-plan.js";
import { consolidatedCurrencies } from "../src/currency-report.js";

const example: LongPlan = {
  kind: "long-plan", currency: "USD", startYear: 2027, years: 2, retirementYear: 2028,
  cashMinor: 20000, investmentsMinor: 0, traditionalMinor: 50000, rothMinor: 0, debtMinor: 10000, annualDebtPaymentMinor: 5000, debtBps: 1000,
  workingIncomeMinor: 40000, retirementIncomeMinor: 20000, livingMinor: 20000, healthMinor: 4000, postRetirementHealthMinor: 6000,
  reserveMinor: 100000, growthBps: 0, inflationBps: 0, stateTaxBps: 500, terminalTaxBps: 2000, deductionMinor: 10000,
  brackets: [{ key: "first", startsMinor: 0, rateBps: 1000 }, { key: "second", startsMinor: 20000, rateBps: 2000 }],
  overrides: [{ key: "one", year: 2028, subsidyMinor: 1000, conversionMinor: 5000 }], history: [],
};

it("combines deductions, progressive tax, premium subsidies and debts by year", () => {
  const { rows } = projectLongPlan(example);
  expect(rows[0]).toMatchObject({ taxMinor: 5500, healthMinor: 4000, debtPaidMinor: 5000, debtMinor: 6000, cashMinor: 25500, convertedMinor: 0 });
  expect(rows[1]).toMatchObject({ incomeMinor: 20000, taxMinor: 2250, healthMinor: 5000, debtMinor: 1600, traditionalMinor: 45000, rothMinor: 5000, unfundedMinor: 0 });
});

it("keeps unfunded debt on the balance and replays the exact historical window", () => {
  const plan = { ...example, cashMinor: 0, workingIncomeMinor: 1000, overrides: [], history: [{ year: 2008, returnBps: -4000, inflationBps: 300 }] };
  const replay = projectLongPlan(plan, { replay: true });
  expect(replay.rows).toHaveLength(1);
  expect(replay.rows[0]).toMatchObject({ historicalYear: 2008, traditionalMinor: 30000, debtPaidMinor: 0, debtMinor: 11000, unfundedMinor: 28000 });
});

it("fills to the next tax-band threshold only during retirement", () => {
  const view = compareConversionBands(example);
  expect(view.baseline.rows[1].convertedMinor).toBe(5000);
  expect(view.choices[0].rows.map((row) => row.convertedMinor)).toEqual([0, 10000]);
  expect(() => projectLongPlan({ ...example, years: 1000 })).toThrow("1 to 80");
});

it("does not use future or stale FX rates, and converts differing currency exponents", () => {
  const report = consolidatedCurrencies("USD", "2026-11-30", [
    { id: "j", name: "JPY cash", currency: "JPY", amountMinor: 3000 },
    { id: "e", name: "EUR debt", currency: "EUR", amountMinor: -900 },
    { id: "u", name: "Unpriced", currency: "CHF", amountMinor: 500 },
  ], [
    { date: "2026-11-20", currency: "EUR", incomeMinor: 900, spendingMinor: -90 },
    { date: "2026-11-25", currency: "JPY", incomeMinor: 100, spendingMinor: 0 },
  ], [
    { date: "2026-11-27", quote: "JPY", rate: 150 },
    { date: "2026-11-30", quote: "EUR", rate: 0.9 },
    { date: "2026-11-14", quote: "EUR", rate: 0.9 },
    { date: "2026-11-20", quote: "JPY", rate: 100 },
    { date: "2026-11-01", quote: "CHF", rate: 1.1 },
  ]);
  expect(report.balanceMinor).toBe(1000);
  expect(report.balances[2].convertedMinor).toBeNull();
  expect(report.missing).toEqual(["CHF"]);
  expect(report.incomeMinor).toBe(1100);
  expect(report.spendingMinor).toBe(-100);
  expect(report.flows.map((row) => row.rateDate)).toEqual(["2026-11-14", "2026-11-20"]);
});
