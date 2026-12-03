import { expect, it } from "vitest";
import { compareConversionBands, projectLongPlan, publishedFederalTable, replayHistoricalMix, type HistoricalMix, type LongPlan } from "../src/lifetime-plan.js";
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

it("uses exact published years and an annual incremental Roth tax cap", () => {
  const taxable = { ...example, startYear: 2026, years: 3, retirementYear: 2040,
    workingIncomeMinor: 10_000_000, overrides: [], brackets: [], federalFiling: "single" as const, stateTaxBps: 0, inflationBps: 0,
    traditionalMinor: 10_000_000, rothBudget: { first: 2027, last: 2027, extraTaxMinor: 100000 } };
  expect(publishedFederalTable(2027, "head")?.deductionMinor).toBe(2492500);
  const baseline = projectLongPlan(taxable);
  expect(baseline.rows.map((row) => row.taxTableYear)).toEqual([2026, 2027, 2027]);
  expect(baseline.rows[0].taxMinor).toBe(1317000);
  expect(baseline.rows[1].taxMinor).toBe(1288950);
  const result = projectLongPlan(taxable, { conversionTaxBudget: true });
  expect(result.rows[0].convertedMinor).toBe(0);
  expect(result.rows[1].convertedMinor).toBeGreaterThan(0);
  expect(result.rows[1].conversionTaxMinor).toBe(100000);
  expect(result.rows[2].convertedMinor).toBe(0);
});

it("projects Marketplace credits, state overrides and Medicare lookback costs by year", () => {
  const plan: LongPlan = { ...example, startYear: 2026, years: 3, retirementYear: 2040, federalFiling: "single",
    workingIncomeMinor: 3_130_000, healthMinor: 0, stateTaxBps: 0, overrides: [
      { key: "market", year: 2026, stateRateBps: 500, stateDeductionMinor: 1_000_000, marketplace: { size: 1,
        eligible: true, months: 12, benchmarkMonthlyMinor: 60000, planMonthlyMinor: 50000 } },
      { key: "medicare", year: 2028, medicare: { months: 12, beneficiaries: 1, partD: true } },
    ] };
  const baseline = projectLongPlan(plan);
  expect(baseline.rows[0]).toMatchObject({ magiMinor: 3_130_000, marketplaceCreditMinor: 513420, healthMinor: 86580, taxMinor: 264100 });
  expect(baseline.rows[2]).toMatchObject({ healthMinor: 251280, medicareSurchargeMinor: 0 });
  const adjusted = projectLongPlan({ ...plan, overrides: [{ ...plan.overrides[0], magiAdjustmentMinor: 10_000_000 }, plan.overrides[1]] });
  expect(adjusted.rows[0].marketplaceCreditMinor).toBe(0);
  expect(adjusted.rows[2].medicareSurchargeMinor).toBe(118920);
});

it("satisfies the IRA distribution first and apportions nondeductible basis for conversions", () => {
  const plan: LongPlan = { ...example, startYear: 2026, years: 2, ira: { birthYear: 1953, requiredAge: 73, basisMinor: 265000 },
    traditionalMinor: 2_650_000, workingIncomeMinor: 0, overrides: [{ key: "conv", year: 2026, conversionMinor: 300000 }] };
  const projection = projectLongPlan(plan);
  expect(projection.rows[0]).toMatchObject({ requiredDrawMinor: 100000, withdrawalMinor: 100000, convertedMinor: 300000,
    remainingIraBasisMinor: 225000, traditionalMinor: 2_250_000, magiMinor: 360000 });
  expect(projection.rows[1].requiredDrawMinor).toBe(88236);
});

it("limits conversions at a modeled future Medicare threshold and preserves Marketplace credits", () => {
  const plan: LongPlan = { ...example, startYear: 2026, years: 3, retirementYear: 2040, traditionalMinor: 5_000_000,
    federalFiling: "single", workingIncomeMinor: 11_000_000, stateTaxBps: 0,
    overrides: [{ key: "medicare", year: 2028, medicare: { months: 12, beneficiaries: 1, partD: true } }],
    rothBudget: { first: 2026, last: 2026, extraTaxMinor: 5_000_000, protectHealthBenefits: true } };
  const protectedResult = projectLongPlan(plan, { conversionTaxBudget: true });
  expect(protectedResult.rows[0].convertedMinor).toBe(200000);
  expect(protectedResult.rows[2].medicareSurchargeMinor).toBe(0);
  const withoutProtection = projectLongPlan({ ...plan, rothBudget: { ...plan.rothBudget!, protectHealthBenefits: false } }, { conversionTaxBudget: true });
  expect(withoutProtection.rows[0].convertedMinor).toBe(5_000_000);
  expect(withoutProtection.rows[2].medicareSurchargeMinor).toBeGreaterThan(0);
  const market: LongPlan = { ...plan, workingIncomeMinor: 3_130_000, overrides: [{ key: "market", year: 2026, marketplace: {
    size: 1, eligible: true, months: 12, benchmarkMonthlyMinor: 60000, planMonthlyMinor: 50000,
  } }] };
  expect(projectLongPlan(market, { conversionTaxBudget: true }).rows[0].convertedMinor).toBeLessThan(100);
});

it("replays sourced stock and bond returns, with distinct annual rebalancing and drift", () => {
  const mix: HistoricalMix = { series: "tsp-cpi-u-2025", first: 2008, last: 2009, rebalance: "annual", weights: { g: 0, f: 4000, c: 6000, s: 0, i: 0 } };
  const [first, second] = replayHistoricalMix(mix);
  expect(first.returnBps).toBeCloseTo(-2001.4);
  expect(first.inflationBps).toBeCloseTo(384.0277, 2);
  expect(second.returnBps).toBeCloseTo(1840.4);
  const drift = replayHistoricalMix({ ...mix, rebalance: "drift" });
  expect(drift[1].beginningWeights[2]).toBeCloseTo(0.4726577);
  expect(drift[1].returnBps).toBeLessThan(second.returnBps);
  const plan = { ...example, historicalMix: mix };
  const result = projectLongPlan(plan, { replay: "mix" });
  expect(result.rows.map((row) => row.historicalYear)).toEqual([2008, 2009]);
  expect(result.rows[0].traditionalMinor).toBe(39993);
  expect(result.rows[1].livingMinor).toBe(20768);
  expect(projectLongPlan(plan).rows[0].traditionalMinor).toBe(50000);
  expect(() => projectLongPlan({ ...plan, currency: "CAD" })).toThrow("uses USD");
  expect(() => replayHistoricalMix({ ...mix, weights: { ...mix.weights, g: 10 } })).toThrow("100%");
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
