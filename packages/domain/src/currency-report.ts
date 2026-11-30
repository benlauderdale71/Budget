import { daysBetween } from "./dates.js";
import { divRoundHalfAway, minorFactor } from "./money.js";

export type CurrencyPoint = { quote: string; date: string; rate: number };
type OriginalBalance = { id: string; name: string; currency: string; amountMinor: number };
type OriginalFlow = { date: string; currency: string; incomeMinor: number; spendingMinor: number };

export function consolidatedCurrencies(base: string, asOf: string, balances: OriginalBalance[], flows: OriginalFlow[], points: CurrencyPoint[]) {
  const series = new Map<string, CurrencyPoint[]>();
  for (const point of points) {
    const existing = series.get(point.quote);
    if (existing) existing.push(point);
    else series.set(point.quote, [point]);
  }
  for (const rows of series.values()) rows.sort((a, b) => a.date.localeCompare(b.date));

  function rateAt(currency: string, date: string): CurrencyPoint | undefined {
    if (currency === base) return { quote: currency, date, rate: 1 };
    const rows = series.get(currency);
    if (!rows?.length) return;
    let low = 0, high = rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (rows[middle].date <= date) low = middle + 1;
      else high = middle;
    }
    const found = rows[low - 1];
    return found && daysBetween(found.date, date) <= 6 ? found : undefined;
  }

  function convert(amount: number, point: CurrencyPoint | undefined) {
    if (amount === 0) return 0;
    if (!point || !Number.isSafeInteger(amount) || !Number.isFinite(point.rate) || point.rate <= 0 || point.rate > 1e12) return null;
    const decimal = point.rate.toFixed(16).replace(".", "");
    const denominator = BigInt(decimal) * BigInt(minorFactor(point.quote));
    if (!denominator) return null;
    const minor = Number(divRoundHalfAway(BigInt(amount) * BigInt(minorFactor(base)) * 10n ** 16n, denominator));
    return Number.isSafeInteger(minor) ? minor : null;
  }
  const positions = balances.map((row) => {
    const point = rateAt(row.currency, asOf);
    return { ...row, convertedMinor: convert(row.amountMinor, point), rate: point?.rate ?? null, rateDate: point?.date ?? null };
  });
  const days = flows.map((row) => {
    const point = rateAt(row.currency, row.date);
    return { ...row, convertedIncomeMinor: convert(row.incomeMinor, point), convertedSpendingMinor: convert(row.spendingMinor, point), rate: point?.rate ?? null, rateDate: point?.date ?? null };
  });
  const missing = [...new Set([
    ...positions.filter((row) => row.convertedMinor == null).map((row) => row.currency),
    ...days.filter((row) => row.convertedIncomeMinor == null || row.convertedSpendingMinor == null).map((row) => row.currency),
  ])].sort();
  const asSafe = (number: number) => Number.isSafeInteger(number) ? number : null;
  return { base, asOf, balances: positions, flows: days, missing,
    balanceMinor: asSafe(positions.reduce((sum, row) => sum + (row.convertedMinor ?? 0), 0)),
    incomeMinor: asSafe(days.reduce((sum, row) => sum + (row.convertedIncomeMinor ?? 0), 0)),
    spendingMinor: asSafe(days.reduce((sum, row) => sum + (row.convertedSpendingMinor ?? 0), 0)),
  };
}
