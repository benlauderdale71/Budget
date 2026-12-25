import { createHmac } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../finance.js";
import type { Snapshot } from "./wallet-sync.js";

const keyPart = z.string().trim().min(12).max(300).regex(/^[A-Za-z0-9._+\/=-]+$/);
export const cryptoComKey = z.object({ key: keyPart, secret: keyPart });
const decimal = z.string().regex(/^-?\d{1,30}(?:\.\d{1,30})?$/);
const currency = z.string().regex(/^[A-Za-z0-9._-]{2,24}$/);
const amount = z.object({ amount: decimal, currency: currency.optional() });
const id = z.string().min(1).max(160);
const init = { redirect: "error" as const };
const events = z.array(z.record(z.string(), z.unknown()));
const activityError = "Crypto.com could not refresh recent activity. Any previously synced activity is still available.";

function format<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiError(502, "Crypto.com returned an unfamiliar response. Your last sync was kept.");
  return result.data;
}
async function requestJson(request: typeof fetch, url: string, options: RequestInit) {
  const response = await request(url, { ...init, ...options, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (response?.status === 401 || response?.status === 403)
    throw new ApiError(422, "Crypto.com refused this key. Check its permissions, expiry and restrictions, or replace it.");
  if (!response?.ok) throw new ApiError(response?.status === 429 ? 429 : 502, "Crypto.com is temporarily unavailable. Your saved data is kept.");
  return await response.json().catch(() => null);
}
const object = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};
const getText = (value: unknown) => typeof value === "string" ? value.slice(0, 160) : null;
function date(value: unknown) {
  if (typeof value !== "string") return "";
  const stamp = /^\d{16,20}$/.test(value) ? Number(BigInt(value) / 1_000_000n) : Date.parse(value);
  return Number.isFinite(stamp) && Math.abs(stamp) <= 8.64e15 ? new Date(stamp).toISOString() : "";
}

export async function readCryptoApp(raw: unknown, request: typeof fetch): Promise<Snapshot> {
  const key = format(cryptoComKey, raw);
  async function read(path: "/v1/crypto-account" | "/v1/fiat-account" | "/v1/transactions") {
    const stamp = String(Date.now());
    const sig = createHmac("sha256", key.secret).update(stamp + "GET" + path).digest("base64");
    const payload = object(await requestJson(request, "https://wapi.crypto.com" + path, { headers: {
      "Cdc-Api-Key": key.key, "Cdc-Api-Timestamp": stamp, "Cdc-Api-Signature": sig, Accept: "application/json",
    } }));
    if (payload.ok !== true) {
      if (["key_not_active","api_key_not_found","unauthorized"].includes(String(payload.error ?? payload.code)))
        throw new ApiError(422, "The Crypto.com App Agent Key is expired, revoked or lacks access. Replace it to resume syncing.");
      throw new ApiError(502, "Crypto.com App could not return data. Your last sync was kept.");
    }
    return payload;
  }
  const [crypto, fiat, activity] = await Promise.all([
    read("/v1/crypto-account"),
    read("/v1/fiat-account"),
    read("/v1/transactions").then(result => format(events.max(300), result.transactions)).catch(() => null),
  ]);
  const wallets = format(z.array(z.object({ currency, balance: amount.optional(), available: amount.optional() })).max(1000), object(crypto.account).wallets);
  const cash = fiat.account === null ? [] :
    format(z.array(z.object({ currency: currency.optional(), amount })).max(150), object(fiat.account).balances);
  return { observedAt: new Date().toISOString(), next: null, accounts: [
    ...wallets.flatMap(row => {
      const value = row.balance ?? row.available;
      return value ? [{ id: "crypto:" + row.currency, name: row.currency + (row.balance ? "" : " available"),
        balance: { amount: value.amount, currency: row.currency } }] : [];
    }),
    ...cash.flatMap(row => {
      const symbol = row.currency ?? row.amount.currency;
      return symbol ? [{ id: "fiat:" + symbol, name: symbol + " cash", balance: { amount: row.amount.amount, currency: symbol } }] : [];
    }),
  ], activityError: activity === null ? activityError : undefined, recent: (activity ?? []).flatMap(row => {
    const eventId = id.safeParse(row.id ?? row.transaction_id);
    if (!eventId.success) return [];
    const value = amount.safeParse(row.amount);
    return [{ id: eventId.data, date: date(row.created_at ?? row.updated_at),
      label: getText(row.type ?? row.transaction_type ?? row.status) ?? "Transaction",
      amount: value.success ? value.data.amount : null, currency: value.success ? value.data.currency ?? null : null }];
  }) };
}

export async function readCryptoExchange(raw: unknown, request: typeof fetch, previous?: Snapshot | null): Promise<Snapshot> {
  const key = format(cryptoComKey, raw);
  async function call(method: "private/user-balance" | "private/get-transactions", params: Record<string, string | number> = {}) {
    const nonce = Date.now();
    const paramsText = Object.entries(params).sort(([a],[b]) => a.localeCompare(b, "en")).map(([k,v]) => k + v).join("");
    const sig = createHmac("sha256", key.secret).update(method + nonce + key.key + paramsText + nonce).digest("hex");
    const payload = object(await requestJson(request, "https://api.crypto.com/exchange/v1/" + method, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: nonce, method, params, nonce, api_key: key.key, sig }),
    }));
    if (String(payload.code) !== "0") {
      if (["10002","10003","40101","40102","40103","40104"].includes(String(payload.code)))
        throw new ApiError(422, "Crypto.com Exchange refused the key. Check Can Read access and any IP restrictions.");
      throw new ApiError(502, "Crypto.com Exchange could not return data. Your last sync was kept.");
    }
    return object(payload.result);
  }
  const now = Date.now();
  const historyRows: z.infer<typeof events> = [];
  const week = 7 * 86400000;
  const ns = (ms: number) => BigInt(ms) * 1000000n;
  const windows: [string, string][] = [];
  // Continue pending intervals and also check for newly arrived records.
  // Partition long outages one week per request. Never advance past a failed interval.
  const through = previous?.exchangeThrough;
  let end = ns(now);
  const startAt = ns(through == null ? now - 2 * week : Math.min(now, through - 60000));
  const pending = previous?.exchangeWindows ?? [];
  for (let n = 0; end >= startAt && n < 2; n++) {
    const start = end - ns(week) < startAt ? startAt : end - ns(week) + (n ? 1n : 0n);
    windows.push([String(start), String(end)]);
    end = start - 1n;
  }
  if (end >= startAt) windows.push([String(startAt), String(end)]);
  if (pending.length) windows.splice(1,0,...pending);
  const balance = await call("private/user-balance");
  const failed: typeof windows = [];
  for (let calls = 0; windows.length && calls < 24; calls++) {
    const range = windows.shift()!;
    const [start, finish] = range.map(BigInt);
    const from = finish - start > ns(week) ? finish - ns(week) : start;
    if (from > start) windows.unshift([String(start), String(from - 1n)]);
    try {
      const result = await call("private/get-transactions", {start_time:String(from), end_time:String(finish), limit:100});
      const rows = format(events.max(100), result.data);
      if (rows.some(row => !id.safeParse(row.journal_id).success)) throw new Error("Missing journal identifier");
      historyRows.push(...rows);
      if (rows.length < 100) continue;
      if (from === finish) {
        failed.push([String(from), String(finish)]);
        continue;
      }
      const mid = (from + finish) / 2n;
      windows.push([String(mid + 1n), String(finish)], [String(from), String(mid)]);
    } catch (error) {
      if (error instanceof ApiError && error.status === 422) throw error;
      failed.push([String(from), String(finish)]);
      // On provider failure preserve the cursor and avoid a burst of retries.
      break;
    }
  }
  windows.push(...failed);
  const partial = windows.length > 0;
  // If the provider returned no usable activity at all, retry from the same
  // watermark. Do not accumulate another failed interval on every outage.
  const stalled = partial && historyRows.length === 0 && through !== undefined;
  const history=[...new Map(historyRows.map(row=>[[row.journal_id,row.event_timestamp_ns,row.isolation_id,row.instrument_name].join(":"),row])).values()];
  const positions = z.array(z.object({ instrument_name: currency, quantity: decimal })).max(500);
  const groups = format(z.array(z.object({ position_balances: positions, isolated_positions: z.array(z.object({
    position_balances: positions, isolation_id: id,
  })).max(100).optional() })).max(100), balance.data);
  return { observedAt: new Date().toISOString(), next: null, exchangeThrough: stalled ? through : now, exchangeWindows: stalled ? pending : windows, accounts: groups.flatMap((row,i) => [
    ...row.position_balances.map(p => ({ id: "wallet:" + i + ":" + p.instrument_name, name: p.instrument_name,
      balance: { amount: p.quantity, currency: p.instrument_name } })),
    ...(row.isolated_positions ?? []).flatMap(wallet => wallet.position_balances.map(p => ({
      id: wallet.isolation_id + ":" + p.instrument_name, name: p.instrument_name + " isolated",
      balance: { amount: p.quantity, currency: p.instrument_name },
    }))),
  ]), activityError: partial ? activityError + " A history window was incomplete; retry is scheduled." : undefined, recent: history.flatMap(row => {
    const journal = id.safeParse(row.journal_id);
    if (!journal.success) return [];
    return [{ id: [journal.data,row.event_timestamp_ns,row.isolation_id,row.instrument_name].join(":"),
      date: date(row.event_timestamp_ns) || date(row.event_date), label: getText(row.journal_type) ?? "Transaction",
      amount: decimal.safeParse(row.transaction_qty).data ?? null, currency: getText(row.instrument_name) }];
  }) };
}
