import { deepEqual, equal, ok, throws } from "node:assert/strict";
import test from "node:test";
import { calculatorGroups } from "../src/financial-calculators.ts";
import { evaluateFinancialFormula } from "../src/financial-formula.ts";
import { cashFlowYield, periodicRate, presentValue, progressiveTax } from "../src/financial-math.ts";

const tools = calculatorGroups.flatMap((group) => group.calculators);
function calculate(id: string, ...inputs: Array<number | string>) {
  const calculator = tools.find((item) => item.id === id);
  ok(calculator, `Unknown calculator ${id}`);
  return calculator.calculate(inputs.map(String));
}

function close(value: number, target: number) {
  ok(Math.abs(value - target) < 0.000001, `${value} does not match ${target}`);
}

test("every calculator has a unique link, valid defaults and finite outputs", () => {
  ok(tools.length >= 100);
  equal(new Set(tools.map((item) => item.id)).size, tools.length);
  for (const tool of tools) {
    const result = tool.calculate(tool.fields.map((field) => String(field.initial)));
    ok(result.metrics.length > 0, `${tool.id} did not return results`);
    ok(result.metrics.every((metric) => Number.isFinite(metric.value)), `Invalid default result from ${tool.id}`);
    ok(result.table?.rows.every((row) => row.length === result.table?.headings.length && row.every(Number.isFinite)) ?? true);
  }
});

test("fixed loan amortization handles zero interest, extra payments and a balloon", () => {
  const loan = calculate("loan-payment", 1200, 0, 12, 12, 0, 25, 600);
  equal(loan.metrics.find((item) => item.label === "Scheduled payment")?.value, 50);
  equal(loan.metrics.find((item) => item.label === "Total including upfront fees")?.value, 1225);
  deepEqual(loan.table?.rows.at(-1), [12, 650, 0, 650, 0]);
  const accelerated = calculate("loan-payment", 1200, 0, 12, 12, 100, 0, 0);
  equal(accelerated.table?.rows.length, 6);
  const interestOnly = calculate("loan-payment", 1200, 12, 12, 12, 0, 0, 1200);
  close(interestOnly.metrics.find((item) => item.label === "Final balloon")!.value, 1200);
  close(interestOnly.metrics.find((item) => item.label === "Interest over term")!.value, 144);
});

test("mortgage includes tax, insurance, PMI and association dues", () => {
  const result = calculate("mortgage", 140000, 20000, 0, 0, 120, 1200, 600, 35, 15);
  close(result.metrics[0].value, 1200);
  close(result.metrics[1].value, 1000);
});

test("compounding frequency conversion and deposit timing are configurable", () => {
  close(periodicRate(12, 12, 1), 1.01 ** 12 - 1);
  const end = calculate("compound-interest", 0, 100, 12, 1, 12, 12, 0);
  const beginning = calculate("compound-interest", 0, 100, 12, 1, 12, 12, 1);
  close(end.metrics[0].value, 100 * ((1.01 ** 12 - 1) / 0.01));
  close(beginning.metrics[0].value, end.metrics[0].value * 1.01);
  const goal = calculate("savings-goal", 1200, 0, 0, 12, 12, 12, 0);
  close(goal.metrics[0].value, 100);
});

test("cash-flow tools calculate positive and negative rates and flag multiple sign changes", () => {
  close(presentValue([-100, 110], 0.1), 0);
  close(cashFlowYield([-100, 110]), 0.1);
  close(cashFlowYield([-100, 90]), -0.1);
  throws(() => cashFlowYield([-100, 220, -121]), /one sign change/);
  const estimated = calculate("npv-irr", "-100, 220, -121", 10, 1);
  close(estimated.metrics[0].value, 0);
  ok(estimated.note?.includes("sign change"));
});

test("progressive brackets, credits and withholding are applied in order", () => {
  deepEqual(progressiveTax(30000, [[0, 10], [20000, 20]]), { tax: 4000, marginal: 20 });
  const result = calculate("income-tax", 35000, 5000, "0,10\n20000,20", 500, 250, 3100);
  close(result.metrics[1].value, 3250);
  close(result.metrics[2].value, 150);
  throws(() => calculate("income-tax", 35000, 0, "1000,10", 0, 0, 0), /at 0/);
});

test("debt strategy, transfer fees and insufficient payments remain distinct", () => {
  const result = calculate("debt-strategies", "1000,24,50\n500,4,25", 50, 8, 25);
  ok(result.metrics.some((metric) => metric.label === "Avalanche payoff"));
  const transfer = calculate("balance-transfer", 1000, 24, 3, 0, 12, 18, 100);
  close(transfer.metrics.find((item) => item.label === "Transfer cost including fee")!.value, 30);
  ok(calculate("credit-card-payoff", 10000, 30, 10, 15).note?.includes("does not clear"));
});

test("formula supports finance functions, precedence and editable parameters", () => {
  close(evaluateFinancialFormula("x1 * growth(x2 / 100, x3)", [100, 5, 2]), 110.25);
  equal(evaluateFinancialFormula("-2^2 + 2^3^2 + 5 * 2", []), 518);
  equal(evaluateFinancialFormula("payment(1200, 0, 12)", []), 100);
  throws(() => evaluateFinancialFormula("x2 + 1", [2]), /value for x2/);
  throws(() => evaluateFinancialFormula("1/0", []), /undefined result/);
  throws(() => evaluateFinancialFormula("unknown(1)", []), /Unsupported/);
});

test("invalid, incomplete and incompatible inputs produce actionable errors", () => {
  throws(() => calculate("mortgage", 100, 200, 0, 0, 120, 0, 0, 0, 0), /exceed/);
  throws(() => calculate("sinking-fund", 1200, 0, 1.5), /whole number/);
  throws(() => calculate("sinking-fund", "", 0, 5), /Amount due/);
  throws(() => calculate("unit-price", 10, 0, 5, 1), /First quantity/);
  throws(() => calculate("expected-value", "1, 2", "20, 30"), /100%/);
});
