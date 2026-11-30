import { describe, expect, it } from "vitest";
import { compareHouseholdScenario, paymentPlan, type PlanningSnapshot } from "../src/household-planning.js";

const snapshot: PlanningSnapshot = {
  asOf: "2026-11-30", days: 15, startingMinor: 10000,
  events: [
    { id: "power", date: "2026-11-30", amountMinor: -5000, label: "Power", kind: "expense" },
    { id: "optional", date: "2026-11-30", amountMinor: -4000, label: "Optional", kind: "expense" },
    { id: "water", date: "2026-12-02", amountMinor: -3000, label: "Water", kind: "expense" },
    { id: "pay", date: "2026-12-03", amountMinor: 8000, label: "Pay", kind: "income", expectedIncome: true },
  ],
};
const rules = { optional: { defer: true, feeMinor: 500, annualRate: 12 } };

describe("household decision tools", () => {
  it("reserves required bills and never assumes an expected deposit in confirmed-only mode", () => {
    const options = { bufferMinor: 2000, essentialsMinor: 0, goal: "fees" as const, rules };
    const confirmed = paymentPlan(snapshot, { ...options, useExpectedPay: false });
    expect(confirmed.payments.find((item) => item.id === "optional")).toMatchObject({ date: null, status: "review" });
    expect(confirmed.payments.find((item) => item.id === "water")?.status).toBe("on-time");
    expect(confirmed.endingMinor).toBe(2000);
    const projected = paymentPlan(snapshot, { ...options, useExpectedPay: true });
    expect(projected.payments.find((item) => item.id === "optional")).toMatchObject({ date: "2026-12-03", status: "late" });
    expect(projected.feesMinor).toBe(500);
    expect(projected.interestMinor).toBe(4);
    expect(projected.endingMinor).toBe(6000);
  });

  it("compares priority choices on the same funding and does not pay partial bills", () => {
    const source = { ...snapshot, startingMinor: 6000, events: snapshot.events.slice(0, 2) };
    const options = { bufferMinor: 1000, essentialsMinor: 0, useExpectedPay: false, rules: { optional: { ...rules.optional, defer: false } } };
    expect(paymentPlan(source, { ...options, goal: "smallest" }).payments[0]).toMatchObject({ id: "optional", amountMinor: 4000 });
    expect(paymentPlan(source, { ...options, goal: "deadline" }).payments[0]).toMatchObject({ id: "optional" });
    expect(paymentPlan(source, { ...options, goal: "smallest" }).atRisk[0]).toMatchObject({ id: "power", amountMinor: 5000, date: null });
  });

  it("reschedules an expected paycheck once, keeps the baseline, and counts reserve and debt inputs", () => {
    const result = compareHouseholdScenario(snapshot, [
      { key: "move", label: "Pay moved", date: "2026-12-08", amountMinor: 8000, kind: "income", replacesId: "pay" },
      { key: "goal", label: "Savings reserve", date: "2026-12-08", amountMinor: -500, kind: "goal", goalId: "emergency" },
      { key: "debt", label: "Refinance cost", date: "2026-12-08", amountMinor: -100, kind: "debt", interestChangeMinor: -400 },
      { key: "gone", label: "Earlier event", date: "2026-12-08", amountMinor: 99000, kind: "income", replacesId: "already-posted" },
    ], true);
    expect(result.baseline.endingMinor).toBe(6000);
    expect(result.projected.endingMinor).toBe(5400);
    expect(result.projected.points.find((point) => point.date === "2026-12-03")?.balanceMinor).toBe(-2000);
    expect(result.goalMinor).toBe(500);
    expect(result.goalAllocations).toEqual([{ goalId: "emergency", date: "2026-12-08", amountMinor: 500 }]);
    expect(result.interestChangeMinor).toBe(-400);
    expect(result.missingReplacements.map((item) => item.key)).toEqual(["gone"]);
    expect(snapshot.events).toHaveLength(4);
  });
});
