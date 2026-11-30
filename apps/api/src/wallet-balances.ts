import { z } from "zod";
import { isPublicWalletAddress } from "@budgetcents/domain/operations";
import { ApiError } from "./finance.js";
import { nowIso } from "./crypto.js";

export const publicWallet = z.object({ chain: z.enum(["bitcoin", "solana"]), address: z.string().trim().min(26).max(90) })
  .refine(({ chain, address }) => isPublicWalletAddress(chain, address), "Use a public mainnet address for the selected network.");

const sats = z.number().int().safe().nonnegative();
const totals = z.object({ funded_txo_sum: sats, spent_txo_sum: sats });
const btcSchema = z.object({ address: z.string(), chain_stats: totals, mempool_stats: totals });
const solSchema = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.object({ value: sats, context: z.object({ slot: sats }) }) });

export async function readWalletBalance(wallet: z.infer<typeof publicWallet>, request: typeof fetch = fetch) {
  const options = { redirect: "error" as const, signal: AbortSignal.timeout(10000) };
  try {
    if (wallet.chain === "bitcoin") {
      const response = await request(`https://blockstream.info/api/address/${encodeURIComponent(wallet.address)}`, options);
      if (!response.ok) throw new Error("network");
      const output = btcSchema.parse(await response.json());
      if (output.address !== wallet.address || output.chain_stats.funded_txo_sum < output.chain_stats.spent_txo_sum) throw new Error("address or balance");
      return { unit: "BTC", smallestUnits: String(output.chain_stats.funded_txo_sum - output.chain_stats.spent_txo_sum),
        pendingDelta: String(output.mempool_stats.funded_txo_sum - output.mempool_stats.spent_txo_sum), decimals: 8, observedAt: nowIso(), source: "Blockstream" };
    }
    const response = await request("https://api.mainnet-beta.solana.com", { ...options, method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [wallet.address, { commitment: "finalized" }] }) });
    if (!response.ok) throw new Error("network");
    const output = solSchema.parse(await response.json());
    return { unit: "SOL", smallestUnits: String(output.result.value), pendingDelta: null, decimals: 9, observedAt: nowIso(), source: "Solana mainnet", slot: output.result.context.slot };
  } catch {
    throw new ApiError(502, "The selected network could not verify a balance. Check the address and try again.");
  }
}
