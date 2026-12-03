import { z } from "zod";
import { isWalletAsset } from "@budgetcents/domain/operations";
import { ApiError } from "./finance.js";
import { nowIso } from "./crypto.js";

export const publicWallet = z.object({ chain: z.enum(["bitcoin", "solana", "ethereum"]), address: z.string().trim().min(26).max(90),
  tokenAddress: z.string().trim().min(26).max(90).optional() })
  .refine(({ chain, address, tokenAddress }) => isWalletAsset(chain, address, tokenAddress), "Use public mainnet addresses for the selected wallet and token.");

const sats = z.number().int().safe().nonnegative();
const totals = z.object({ funded_txo_sum: sats, spent_txo_sum: sats });
const btcSchema = z.object({ address: z.string(), chain_stats: totals, mempool_stats: totals });
const solSchema = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.object({ value: sats, context: z.object({ slot: sats }) }) });
const tokenAccount = z.object({ pubkey: z.string(), account: z.object({ data: z.object({ parsed: z.object({ info: z.object({
  mint: z.string(), owner: z.string(), tokenAmount: z.object({ amount: z.string().regex(/^\d{1,20}$/), decimals: z.number().int().min(0).max(255) }),
}) }) }) }) });
const hex = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/);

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
    async function rpc(method: string, params: unknown[]) {
      const url = wallet.chain === "ethereum" ? "https://ethereum-rpc.publicnode.com" : "https://api.mainnet-beta.solana.com";
      const response = await request(url, { ...options, method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      if (!response.ok) throw new Error("network");
      return response.json();
    }
    const ethereum = async (method: string, params: unknown[]) => z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: hex }).parse(await rpc(method, params)).result;
    if (wallet.chain === "ethereum") {
      const block = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.object({ number: hex }) }).parse(await rpc("eth_getBlockByNumber", ["finalized", false])).result.number;
      if (!wallet.tokenAddress) return { unit: "ETH", smallestUnits: String(BigInt(await ethereum("eth_getBalance", [wallet.address, block]))),
        pendingDelta: null, decimals: 18, observedAt: nowIso(), source: "Ethereum mainnet via PublicNode", block: String(BigInt(block)) };
      const contract = wallet.tokenAddress;
      const fromAddress = wallet.address.slice(2).toLowerCase().padStart(64, "0");
      const [value, scale] = await Promise.all([
        ethereum("eth_call", [{ to: contract, data: `0x70a08231${fromAddress}` }, block]),
        ethereum("eth_call", [{ to: contract, data: "0x313ce567" }, block]),
      ]);
      const decimals = Number(BigInt(scale));
      if (decimals > 255) throw new Error("decimals");
      return { unit: "ERC-20", smallestUnits: String(BigInt(value)), pendingDelta: null, decimals, observedAt: nowIso(),
        source: "Ethereum mainnet via PublicNode", block: String(BigInt(block)) };
    }
    if (wallet.tokenAddress) {
      const result = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.object({
        value: z.array(tokenAccount).max(500), context: z.object({ slot: sats }),
      }) }).parse(await rpc("getTokenAccountsByOwner", [wallet.address, { mint: wallet.tokenAddress }, { encoding: "jsonParsed", commitment: "finalized" }])).result;
      if (new Set(result.value.map((row) => row.pubkey)).size !== result.value.length) throw new Error("duplicate accounts");
      const entries = result.value.map((row) => row.account.data.parsed.info);
      const decimals = entries[0]?.tokenAmount.decimals ?? 0;
      if (entries.some((row) => row.owner !== wallet.address || row.mint !== wallet.tokenAddress || row.tokenAmount.decimals !== decimals)) throw new Error("unexpected token");
      const smallestUnits = entries.reduce((sum, row) => sum + BigInt(row.tokenAmount.amount), 0n);
      return { unit: "SPL token", smallestUnits: String(smallestUnits), pendingDelta: null, decimals, observedAt: nowIso(), source: "Solana mainnet", slot: result.context.slot };
    }
    const output = solSchema.parse(await rpc("getBalance", [wallet.address, { commitment: "finalized" }]));
    return { unit: "SOL", smallestUnits: String(output.result.value), pendingDelta: null, decimals: 9, observedAt: nowIso(), source: "Solana mainnet", slot: output.result.context.slot };
  } catch {
    throw new ApiError(502, "The selected network could not verify a balance. Check the address and try again.");
  }
}
