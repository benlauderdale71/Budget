import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { openMemoryDatabase } from "../src/db.js";
import { ApiError } from "../src/finance.js";
import { readCryptoApp, readCryptoExchange } from "../src/providers/crypto-com-wallet.js";
import { deleteWallet, pollWalletProviders, refreshWallet, savedWallet, saveWallet, walletStatus,
  type Snapshot, type WalletScope } from "../src/providers/wallet-sync.js";

const credentials = { key: "example-read-key", secret: "example-read-secret" };
const stamp = "2026-12-10T12:00:00.000Z";

it("signs the Crypto.com App read requests and preserves decimal balances", async () => {
  const request = vi.fn<typeof fetch>(async (input, options) => {
    const url = new URL(String(input));
    const headers = new Headers(options?.headers);
    expect(url.origin).toBe("https://wapi.crypto.com");
    expect(options?.method ?? "GET").toBe("GET");
    expect(headers.get("Cdc-Api-Key")).toBe(credentials.key);
    expect(headers.get("Cdc-Api-Signature")).toBe(createHmac("sha256", credentials.secret)
      .update(headers.get("Cdc-Api-Timestamp") + "GET" + url.pathname).digest("base64"));
    if (url.pathname === "/v1/crypto-account") return Response.json({ ok: true, account: { wallets: [
      { currency: "BTC", balance: { amount: "0.123456789012345678" } },
    ] } });
    if (url.pathname === "/v1/fiat-account") return Response.json({ ok: true, account: { balances: [
      { amount: { amount: "12.90", currency: "USD" } },
    ] } });
    expect(url.pathname).toBe("/v1/transactions");
    return Response.json({ ok: true, transactions: [
      { id: "transaction-1", type: "deposit", created_at: stamp, amount: { amount: "12.90", currency: "USD" } },
    ] });
  });
  const snapshot = await readCryptoApp(credentials, request);
  expect(snapshot.accounts.map(account => account.balance.amount)).toEqual(["0.123456789012345678", "12.90"]);
  expect(snapshot.recent?.[0]).toMatchObject({ id: "transaction-1", amount: "12.90", date: stamp });
  expect(request).toHaveBeenCalledTimes(3);
  const withoutHistory = await readCryptoApp(credentials, (input, options) =>
    new URL(String(input)).pathname === "/v1/transactions"
      ? Promise.resolve(new Response(null, { status: 403 }))
      : request(input, options));
  expect(withoutHistory.accounts).toEqual(snapshot.accounts);
  expect(withoutHistory.recent).toEqual([]);
  expect(withoutHistory.activityError).toContain("recent activity");
});

it("uses only the signed read endpoints for Crypto.com Exchange", async () => {
  const request = vi.fn<typeof fetch>(async (input, options) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(options?.body));
    expect(url.origin).toBe("https://api.crypto.com");
    expect(url.pathname).toBe("/exchange/v1/" + body.method);
    expect(options?.method).toBe("POST");
    const params = Object.keys(body.params).sort().map(key => key + body.params[key]).join("");
    expect(body.sig).toBe(createHmac("sha256", credentials.secret)
      .update(body.method + body.id + body.api_key + params + body.nonce).digest("hex"));
    if (body.method === "private/user-balance") return Response.json({ code: 0, result: { data: [
      { position_balances: [{ instrument_name: "ETH", quantity: "2.010000000000000001" }] },
    ] } });
    expect(body.method).toBe("private/get-transactions");
    return Response.json({ code: 0, result: { data: [
      { journal_id: "event-1", event_timestamp_ns: String(BigInt(Date.parse(stamp)) * 1_000_000n),
        instrument_name: "ETH", transaction_qty: "-0.001", journal_type: "TRADING_FEE" },
    ] } });
  });
  const snapshot = await readCryptoExchange(credentials, request);
  expect(snapshot.accounts[0].balance.amount).toBe("2.010000000000000001");
  expect(snapshot.recent?.[0]).toMatchObject({ date: stamp, amount: "-0.001", currency: "ETH" });
  expect(request).toHaveBeenCalledTimes(3);
  const windows=request.mock.calls.filter(([,options])=>JSON.parse(String(options?.body)).method==="private/get-transactions").map(([,options])=>JSON.parse(String(options?.body)).params);
  expect(BigInt(windows[0].start_time)-BigInt(windows[1].start_time)).toBe(7n*86400000n*1000000n);
});

it("polls encrypted saved connections, retains a failed snapshot and respects disconnect during a refresh", async () => {
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY", "51".repeat(32));
  const db = await openMemoryDatabase();
  const scope: WalletScope = ["household", "space", "user", "crypto-app"];
  const now = Date.parse(stamp);
  const snapshot: Snapshot = {
    accounts: [{ id: "fixture-wallet", name: "BTC", balance: { amount: "1", currency: "BTC" } }],
    next: null, observedAt: stamp, recent: [],
  };
  try {
    await db.exec(`
      INSERT INTO users (id,email,password_hash,display_name,created_at) VALUES ('user','test@example.test','fixture','Fixture','2026-01-01');
      INSERT INTO households (id,name,kind,currency,budget_approach,created_at) VALUES ('household','Home','personal','USD','zero','2026-01-01');
      INSERT INTO spaces (id,household_id,name,kind,owner_user_id,currency,created_at) VALUES ('space','household','Home','personal','user','USD','2026-01-01');
      INSERT INTO memberships (household_id,user_id,role,created_at) VALUES ('household','user','owner','2026-01-01');
    `);
    await saveWallet(db, scope, credentials, { ...snapshot, observedAt: "2026-12-10T11:00:00.000Z" });
    const saved = await savedWallet(db, scope);
    expect(saved.sealed_key).not.toContain(credentials.secret);
    expect(saved.sealed_snapshot).not.toContain(snapshot.accounts[0].id);
    const read = vi.fn(async (key: unknown) => {
      expect(key).toEqual(credentials);
      return snapshot;
    });
    const readers = { coinbase: read, "crypto-app": read, "crypto-exchange": read };
    await pollWalletProviders(db, readers, now);
    await pollWalletProviders(db, readers, now + 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(walletStatus(await savedWallet(db, scope), scope)).toMatchObject({
      connected: true, snapshot, lastSync: stamp, nextSync: "2026-12-10T12:15:00.000Z",
    });
    const partial = await refreshWallet(db, scope, async () => ({...snapshot,observedAt:"2026-12-10T12:15:00.000Z", activityError:"History failed"}),{now:now+15*60_000});
    expect(partial).toMatchObject({lastSync:stamp,nextSync:"2026-12-10T12:20:00.000Z",error:"History failed"});
    const offline = await refreshWallet(db, scope, async () => { throw new ApiError(429, "Rate limited"); }, {
      now: now + 20 * 60_000,
    });
    expect(offline).toMatchObject({ connected: true, lastSync:stamp, error: "Rate limited", needsKey: false });
    const disconnected = await refreshWallet(db, scope, async () => {
      await deleteWallet(db, scope);
      return snapshot;
    }, { now: now + 30 * 60_000 });
    expect(disconnected.connected).toBe(false);
    expect(await savedWallet(db, scope)).toBeUndefined();
  } finally {
    await db.close();
    vi.unstubAllEnvs();
  }
}, 20_000);

it("splits capped Crypto.com exchange history windows and flags unresolved coverage",async()=>{
 const request=vi.fn<typeof fetch>(async(_input,options)=>{
   const body=JSON.parse(String(options?.body));if(body.method==="private/user-balance")return Response.json({code:0,result:{data:[]}});
   const start=BigInt(body.params.start_time),end=BigInt(body.params.end_time);
   const full=end-start>4n*86400000n*1000000n;
   const data=Array.from({length:full?100:2},(_,i)=>({journal_id:String(start+BigInt(i)),event_timestamp_ns:String(start+BigInt(i)),instrument_name:"ETH",transaction_qty:"1",journal_type:"TRADE"}));
   return Response.json({code:0,result:{data}});
 });
 const snapshot=await readCryptoExchange(credentials,request);expect(snapshot.activityError).toBeUndefined();expect(request.mock.calls.length).toBeGreaterThan(3);expect(snapshot.recent?.length).toBeGreaterThan(100);
 const failure=await readCryptoExchange(credentials,async(input,opts)=>JSON.parse(String(opts?.body)).method==="private/get-transactions"?new Response(null,{status:429}):request(input,opts));
 expect(failure.activityError).toContain("incomplete");
});
