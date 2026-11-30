import { isIsoDate } from "@budgetcents/domain";
import type { BenchmarkPoint } from "@budgetcents/domain/performance";
import { z } from "zod";
import { ApiError } from "./finance.js";

export const benchmarkSymbol = z.enum(["SPY", "VTI", "BND"]);
export type BenchmarkSymbol = z.infer<typeof benchmarkSymbol>;

export async function loadMonthlyBenchmark(symbol: BenchmarkSymbol, apiKey: string, request: typeof fetch = fetch): Promise<BenchmarkPoint[]> {
  try {
    const url = new URL("https://www.alphavantage.co/query");
    url.search = new URLSearchParams({ function: "TIME_SERIES_MONTHLY_ADJUSTED", symbol, apikey: apiKey }).toString();
    const response = await request(url, { signal: AbortSignal.timeout(12_000), redirect: "error", cache: "no-store" });
    if (!response.ok) throw new Error();
    const data = z.object({
      "Meta Data": z.object({ "2. Symbol": z.string() }),
      "Monthly Adjusted Time Series": z.record(z.string(), z.object({ "5. adjusted close": z.string().regex(/^\d+(\.\d+)?$/) })),
    }).parse(await response.json());
    if (data["Meta Data"]["2. Symbol"] !== symbol) throw new Error();
    const points = Object.entries(data["Monthly Adjusted Time Series"]).map(([date, row]) => ({ date, level: Number(row["5. adjusted close"]) }));
    if (points.length < 2 || points.length > 600 || points.some(({ date, level }) => !isIsoDate(date) || !Number.isFinite(level) || level < 1e-12 || level > 1e12)) throw new Error();
    return points.sort((a, b) => a.date.localeCompare(b.date));
  } catch {
    throw new ApiError(502, "Benchmark data is unavailable. Check the provider plan or import a benchmark CSV.");
  }
}
