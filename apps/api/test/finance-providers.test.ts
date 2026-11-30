import { expect, it, vi } from "vitest";
import { fetchCurrencyPoints } from "../src/currency-reports.js";
import { publicWallet, readWalletBalance } from "../src/wallet-balances.js";
import { loadMonthlyBenchmark } from "../src/benchmark-provider.js";

it("reads monthly adjusted closes rather than raw closes and rejects an unexpected symbol", async () => {
  const data = { "Meta Data": { "2. Symbol": "VTI" }, "Monthly Adjusted Time Series": {
    "2026-02-27": { "4. close": "99", "5. adjusted close": "101.25" },
    "2026-01-30": { "4. close": "100", "5. adjusted close": "98.50" },
  } };
  const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(data)));
  expect(await loadMonthlyBenchmark("VTI", "fixture", request)).toEqual([{ date: "2026-01-30", level: 98.5 }, { date: "2026-02-27", level: 101.25 }]);
  const url = new URL(String(request.mock.calls[0][0]));
  expect(url.searchParams.get("function")).toBe("TIME_SERIES_MONTHLY_ADJUSTED");
  await expect(loadMonthlyBenchmark("SPY", "fixture", request)).rejects.toMatchObject({ status: 502 });
});

it("requests only the selected currency range and rejects unrelated rate rows", async () => {
  const mock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify([
    { base: "USD", quote: "EUR", rate: 0.84, date: "2026-11-27" },
    { base: "USD", quote: "CHF", rate: 0.79, date: "2026-11-27" },
    { base: "USD", quote: "EUR", rate: 0.87, date: "2026-12-01" },
  ])));
  expect(await fetchCurrencyPoints("USD", ["EUR"], "2026-11-30", "2026-11-30", mock)).toEqual([
    { base: "USD", quote: "EUR", rate: 0.84, date: "2026-11-27" },
  ]);
  const request = new URL(String(mock.mock.calls[0][0]));
  expect(request.hostname).toBe("api.frankfurter.dev");
  expect(request.searchParams.get("from")).toBe("2026-11-24");
});

it("reads Bitcoin confirmed and pending balances separately without handling credentials", async () => {
  const address = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
  const mock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ address,
    chain_stats: { funded_txo_sum: 12000, spent_txo_sum: 9000 }, mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 1000 },
  })));
  expect(await readWalletBalance(publicWallet.parse({ chain: "bitcoin", address }), mock)).toMatchObject({ unit: "BTC", smallestUnits: "3000", pendingDelta: "-1000", decimals: 8 });
  expect(mock.mock.calls[0][0]).toBe(`https://blockstream.info/api/address/${address}`);
  expect(publicWallet.safeParse({ chain: "bitcoin", address: "http://example.com/anything" }).success).toBe(false);
});

it("requests the finalized Solana balance and rejects values that cannot be represented exactly", async () => {
  const address = "11111111111111111111111111111111";
  const mock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 1000000001, context: { slot: 12000 } } })));
  expect(await readWalletBalance(publicWallet.parse({ chain: "solana", address }), mock)).toMatchObject({ unit: "SOL", smallestUnits: "1000000001", slot: 12000, decimals: 9 });
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body)).params).toEqual([address, { commitment: "finalized" }]);
  const large = vi.fn<typeof fetch>(async () => new Response('{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":12000},"value":9007199254740993}}'));
  await expect(readWalletBalance({ chain: "solana", address }, large)).rejects.toMatchObject({ status: 502 });
});
