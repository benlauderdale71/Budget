import type { Context, Hono } from "hono";
import { z } from "zod";
import { addDays, daysBetween, displayBalance, isIsoDate, isLiability, localDate, spendingContributions, toCsv } from "@budgetcents/domain";
import { consolidatedCurrencies, type CurrencyPoint } from "@budgetcents/domain/currency-report";
import type { Database } from "./db.js";
import { ApiError, loadSpace, requireMember, type Actor } from "./finance.js";

const currencyCode = z.string().regex(/^[A-Z]{3}$/);
const date = z.string().refine(isIsoDate);
const pointsSchema = z.array(z.object({ date, base: currencyCode, quote: currencyCode, rate: z.number().positive().max(1e12) })).max(10000);

export async function fetchCurrencyPoints(base: string, currencies: string[], from: string, to: string, request: typeof fetch = fetch): Promise<CurrencyPoint[]> {
  if (!currencies.length) return [];
  const url = new URL("https://api.frankfurter.dev/v2/rates");
  url.search = new URLSearchParams({ base, quotes: currencies.join(","), from: addDays(from, -6), to }).toString();
  const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error("The reference exchange-rate service did not respond.");
  return pointsSchema.parse(await response.json()).filter((row) => row.base === base && currencies.includes(row.quote) && row.date <= to);
}

export function mountCurrencyReports(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void) {
  const cache = new Map<string, { expires: number; points: Promise<CurrencyPoint[]> }>();
  function rates(base: string, currencies: string[], from: string, to: string) {
    const key = JSON.stringify([base, currencies, from, to]);
    const existing = cache.get(key);
    if (existing && existing.expires > Date.now()) return existing.points;
    const entry = {
      expires: Date.now() + 60 * 60_000,
      points: fetchCurrencyPoints(base, currencies, from, to).catch((error) => { cache.delete(key); throw error; }),
    };
    if (cache.size >= 80) cache.delete(cache.keys().next().value!);
    cache.set(key, entry);
    return entry.points;
  }
  app.get("/api/households/:hid/currency-report", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    limit(`currency-report:${me.id}`, 30);
    const { timeZone } = await requireMember(db, me.id, hid);
    const today = localDate(timeZone);
    const to = date.parse(c.req.query("to") ?? today);
    const from = date.parse(c.req.query("from") ?? addDays(to, -29));
    if (from < "1900-01-01" || from > to || to > today || daysBetween(from, to) > 365) throw new ApiError(400, "Choose a date range ending today or earlier and spanning up to 366 days.");
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"), to);
    const base = loaded.member.currency;
    const accounts = loaded.input.accounts.filter((row) => row.spaceId === loaded.spaceId && loaded.visibleAccountIds.has(row.id) && !row.archived);
    const ids = new Set(accounts.map((row) => row.id));
    const balances = accounts.filter((row) => !row.excludeFromNetWorth).map((row) => ({
      id: row.id, name: row.name, currency: row.currency, amountMinor: (isLiability(row) ? -1 : 1) * displayBalance(row, loaded.balanceTransactions, to),
    }));
    const byDay = new Map<string, { date: string; currency: string; incomeMinor: number; spendingMinor: number }>();
    for (const txn of loaded.input.transactions) {
      if (txn.date < from || txn.date > to || txn.deleted || txn.bankStatus !== "posted" || !ids.has(txn.accountId) || txn.excludeFromReports || txn.counterAccountId) continue;
      const income = txn.type === "income" ? Math.max(0, txn.amountMinor) : 0;
      const spending = spendingContributions(txn).reduce((sum, row) => sum + row.amountMinor, 0);
      if (!income && !spending) continue;
      const key = `${txn.currency}:${txn.date}`;
      const row = byDay.get(key) ?? { date: txn.date, currency: txn.currency, incomeMinor: 0, spendingMinor: 0 };
      row.incomeMinor += income;
      row.spendingMinor += spending;
      byDay.set(key, row);
    }
    const flows = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency));
    const currencies = [...new Set([...balances, ...flows].map((row) => row.currency).filter((currency) => currency !== base && /^[A-Z]{3}$/.test(currency)))].sort();
    if (currencies.length > 20) throw new ApiError(400, "This report supports up to 20 foreign currencies in one space.");
    let points: CurrencyPoint[] = [], providerUnavailable = false;
    try { points = await rates(base, currencies, from, to); } catch { providerUnavailable = true; }
    const result = consolidatedCurrencies(base, to, balances, flows, points);
    c.header("Cache-Control", "no-store");
    if (c.req.query("format") === "csv") {
      const lines = [
        ...result.balances.map((row) => ({ Date: to, Type: "Balance", Account: row.name, Currency: row.currency, "Original in minor units": row.amountMinor,
          "Reporting currency": base, "Converted in minor units": row.convertedMinor ?? "", "Rate date": row.rateDate ?? "", "Source per reporting unit": row.rate ?? "" })),
        ...result.flows.flatMap((row) => ([
          ["Income", row.incomeMinor, row.convertedIncomeMinor],
          ["Spending", row.spendingMinor, row.convertedSpendingMinor],
        ] as const).filter(([, original]) => original).map(([type, original, converted]) => ({ Date: row.date, Type: type, Account: "", Currency: row.currency, "Original in minor units": original,
          "Reporting currency": base, "Converted in minor units": converted ?? "", "Rate date": row.rateDate ?? "", "Source per reporting unit": row.rate ?? "" }))),
      ];
      return c.body(toCsv(lines), 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="currency-report-${to}.csv"` });
    }
    return c.json({ ...result, from, providerUnavailable });
  });
}
