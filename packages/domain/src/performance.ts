import { isIsoDate } from "./dates.js";
import { moneyWeightedReturn, timeWeightedReturn, type ValuationPoint } from "./invest.js";

export type BenchmarkPoint = { date: string; level: number };
export type InvestmentPerformance = {
  kind: "performance";
  currency: string;
  values: ValuationPoint[];
  benchmark: { name: string; source: "manual" | "alpha-vantage"; points: BenchmarkPoint[] };
};

export function performanceError(value: InvestmentPerformance) {
  for (const rows of [value.values, value.benchmark.points]) {
    if (rows.some((row, index) => !isIsoDate(row.date) || (index > 0 && row.date <= rows[index - 1].date))) return "Enter unique dates in chronological order.";
  }
  if (value.values[0]?.externalFlowMinor) return "The first valuation already includes its opening balance. Set its external flow to zero.";
  return null;
}

export function comparePerformance(value: InvestmentPerformance) {
  const error = performanceError(value);
  if (error) throw new Error(error);
  const { values, benchmark } = value;
  const first = values[0], last = values.at(-1);
  const twr = timeWeightedReturn(values);
  const cash = first && last ? [
    { date: first.date, amountMinor: -first.valueMinor },
    ...values.slice(1).map((row, index) => ({ date: values[index].date, amountMinor: -row.externalFlowMinor })),
    { date: last.date, amountMinor: last.valueMinor },
  ] : [];
  const mwr = values.length >= 2 ? moneyWeightedReturn(cash).rate : null;
  const levels = new Map(benchmark.points.map((row) => [row.date, row.level]));
  const start = first && levels.get(first.date), end = last && levels.get(last.date);
  const benchmarkReturn = values.length >= 2 && start && end ? end / start - 1 : null;
  let indexValue = 100;
  let viable = true;
  const timeline = values.map((row, index) => {
    if (index) {
      const opened = values[index - 1].valueMinor + row.externalFlowMinor;
      if (opened <= 0) viable = false;
      else if (viable) indexValue *= row.valueMinor / opened;
    }
    const level = levels.get(row.date);
    return { ...row, portfolioIndex: viable && Number.isFinite(indexValue) ? indexValue : null, benchmarkIndex: start && level ? 100 * level / start : null };
  });
  const rate = Number.isFinite(twr.rate) ? twr.rate : null;
  return { rate, annualized: mwr != null && Number.isFinite(mwr) && mwr > -1 ? mwr : null, benchmarkReturn,
    difference: rate != null && benchmarkReturn != null ? rate - benchmarkReturn : null, timeline };
}
