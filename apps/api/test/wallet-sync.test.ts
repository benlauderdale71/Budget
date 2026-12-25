import { walletReaders } from "../src/providers/coinbase-wallet.js";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { openMemoryDatabase } from "../src/db.js";
import { ApiError } from "../src/finance.js";
import { readCryptoApp, readCryptoExchange } from "../src/providers/crypto-com-wallet.js";
import { deleteWallet, historyPage, pollWalletProviders, refreshWallet, savedWallet, saveWallet, walletStatus,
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
    const batch = Array.from({length: 10013},(_,i)=>({id:"secret-"+i,date:new Date(now-i*1000).toISOString(),label:"Private",amount:"1",currency:"BTC"}));
    const migrated = await refreshWallet(db,scope,async ()=>({...snapshot,recent:batch,observedAt:new Date(now+1800000).toISOString()}),{now:now+1800000});
    expect(migrated.snapshot?.recent).toHaveLength(100);
    const first = await historyPage(db,scope,saved.generation,"");
    expect(first.items[0].id).toBe("secret-0");
    expect((await historyPage(db,scope,saved.generation,"",first.next!)).items[0].id).toBe("secret-50");
    expect((await historyPage(db,scope,saved.generation,"other")).items).toHaveLength(0);
    const corrected = {...batch[0],amount:"2"};
    await refreshWallet(db,scope,async ()=>({...snapshot,recent:[corrected]}),{now:now+3600000});
    expect((await historyPage(db,scope,saved.generation,"")).items[0].amount).toBe("2");
    expect(await db.query("SELECT count(*)::int AS n FROM wallet_activity_history")).toEqual([{n:10013}]);
    const disconnected = await refreshWallet(db, scope, async () => {
      await deleteWallet(db, scope);
      return snapshot;
    }, { now: now + 90 * 60_000 });
    expect(await db.query("SELECT 1 FROM wallet_activity_history LIMIT 1")).toEqual([]);
    expect(disconnected.connected).toBe(false);
    expect(await savedWallet(db, scope)).toBeUndefined();
  } finally {
    await db.close();
    vi.unstubAllEnvs();
  }
}, 60_000);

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

it("resumes capped Coinbase history after a restart and checks the head for new entries",async()=>{
  const {privateKey}=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const key={name:"organizations/org-fixture/apiKeys/key-fixture",pem:privateKey.export({format:"pem",type:"pkcs8"}).toString()};
  const seen:number[]=[];
  const request:typeof fetch=async input=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith("key_permissions"))return Response.json({can_view:true,can_trade:false,can_transfer:false});
    const amount={amount:"1",currency:"BTC"};
    if(url.pathname==="/v2/accounts")return Response.json({data:[{name:"BTC",id:"abc",balance:amount,type:"wallet"}]});
    const page=Number(url.searchParams.get("starting_after")??0)+1;
    seen.push(page);
    return Response.json({data:[{id:String(page),type:"buy",status:"completed",amount,created_at:new Date().toISOString()}],
      pagination:{next_uri:page<14?url.pathname+"?starting_after="+page:null}});
  };
  const first=await walletReaders.coinbase(key,request);
  expect(first.activityError).toBeTruthy();
  expect(first.coinbaseResume?.abc.cursor).toBe("10");
  const next=await walletReaders.coinbase(key,request,JSON.parse(JSON.stringify(first)));
  expect(seen.slice(10)).toEqual([1,11,12,13,14]);
  expect(next.activityError).toBeUndefined();
  expect(next.coinbaseResume).toEqual({});
});

it("keeps unfinished Crypto.com windows across refreshes including a provider interruption",async()=>{
  let fail=true;
  const seen:string[]=[];
  const request:typeof fetch=async(_,options)=>{
    const body=JSON.parse(String(options?.body));
    if(body.method==="private/get-transactions"){
      seen.push(body.params.start_time);
      if(fail)return new Response(null,{status:429});
    }
    return Response.json({code:0,result:{data:[]}});
  };
  const first=await readCryptoExchange(credentials,request);
  expect(first.exchangeWindows).toHaveLength(2);
  fail=false;
  const next=await readCryptoExchange(credentials,request,first);
  expect(next.activityError).toBeUndefined();
  expect(seen.slice(1)).toContain(seen[0]);
  expect(next.exchangeWindows).toEqual([]);
});

it("continues Coinbase balance pages past the tenth and rejects malformed next links",async()=>{
  const {privateKey}=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const key={name:"organizations/org-fixture/apiKeys/key-fixture",pem:privateKey.export({format:"pem",type:"pkcs8"}).toString()};
  let malformed=false;
  const request:typeof fetch=async input=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith("key_permissions"))return Response.json({can_view:true,can_trade:false,can_transfer:false});
    if(url.pathname!=="/v2/accounts")return Response.json({data:[]});
    const n=Number(url.searchParams.get("starting_after")??0)+1;
    return Response.json({data:[{name:"Account",id:String(n),balance:{amount:"1",currency:"BTC"},type:"wallet"}],
      pagination:{next_uri:malformed?"http://[":n<12?"/v2/accounts?starting_after="+n:null}});
  };
  const first=await walletReaders.coinbase(key,request);
  expect(first.accountCursor).toBe("10");
  expect(first.activityError).toBeTruthy();
  const next=await walletReaders.coinbase(key,request,first);
  expect(next.accounts).toHaveLength(12);
  expect(next.activityError).toBeUndefined();
  malformed=true;
  expect((await walletReaders.coinbase(key,request,next)).activityError).toBeTruthy();
});
