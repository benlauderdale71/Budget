import { z } from "zod";
import { ApiError } from "../finance.js";
import { nowIso } from "../crypto.js";

const fund = /^[A-Z][A-Z0-9.\-]{0,19}$/;
const ratio = z.string().trim().regex(/^\d{1,3}(\.\d{1,10})?%?$/);
const profile = z.object({
  net_expense_ratio: ratio.nullish().or(z.literal("None")),
  holdings: z.array(z.object({ symbol: z.string().nullish(), weight: ratio.nullish().or(z.literal("None")) })).max(10000),
});

export async function fetchFundProfile(symbol: string, key: string, request: typeof fetch = fetch) {
  if (!fund.test(symbol)) throw new ApiError(400, "Use a supported ETF ticker.");
  const url = new URL("https://www.alphavantage.co/query");
  url.search = new URLSearchParams({ function: "ETF_PROFILE", symbol, apikey: key }).toString();
  const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new ApiError(502, "The ETF profile provider was unavailable.");
  const match = profile.safeParse(await response.json());
  if (!match.success) throw new ApiError(502, "The provider did not return a usable ETF profile. Check ticker and provider coverage.");
  const constituents = match.data.holdings.flatMap((holding) => {
    const ticker = holding.symbol?.trim().toUpperCase();
    return ticker && fund.test(ticker) && holding.weight && holding.weight !== "None" ? [{ symbol: ticker, weight: holding.weight }] : [];
  }).sort((a, b) => parseFloat(b.weight) - parseFloat(a.weight)).slice(0, 200);
  return { symbol, expense: match.data.net_expense_ratio === "None" ? null : match.data.net_expense_ratio ?? null, constituents, observedAt: nowIso() };
}
