import { expect, it } from "vitest";
import { comparePerformance, performanceError, type InvestmentPerformance } from "../src/performance.js";

const example: InvestmentPerformance = {
  kind: "performance", currency: "USD",
  values: [
    { date: "2024-12-31", valueMinor: 10000, externalFlowMinor: 0 },
    { date: "2025-12-31", valueMinor: 16500, externalFlowMinor: 5000 },
    { date: "2026-12-31", valueMinor: 15950, externalFlowMinor: -2000 },
  ],
  benchmark: { name: "Fixture", source: "manual", points: [{ date: "2024-12-31", level: 100 }, { date: "2026-12-31", level: 110 }] },
};

it("removes starting-period flows from growth and compares the same benchmark dates", () => {
  const result = comparePerformance(example);
  expect(result.rate).toBeCloseTo(0.21);
  expect(result.annualized).toBeCloseTo(0.1);
  expect(result.benchmarkReturn).toBeCloseTo(0.1);
  expect(result.difference).toBeCloseTo(0.11);
  expect(result.timeline[1].benchmarkIndex).toBeNull();
  expect(result.timeline[2].portfolioIndex).toBeCloseTo(121);
});

it("declines mismatched dates and rejects duplicate valuations or a double-counted opening flow", () => {
  const result = comparePerformance({ ...example, benchmark: { ...example.benchmark, points: example.benchmark.points.slice(0, 1) } });
  expect(result.benchmarkReturn).toBeNull();
  expect(performanceError({ ...example, values: [example.values[0], example.values[0]] })).toMatch(/unique dates/);
  expect(performanceError({ ...example, values: [{ ...example.values[0], externalFlowMinor: 500 }] })).toMatch(/opening balance/);
});
