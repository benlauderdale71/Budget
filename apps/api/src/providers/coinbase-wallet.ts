import { createPrivateKey, randomBytes, sign } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Database } from "../db.js";
import { nowIso } from "../crypto.js";
import { ApiError, assertWrite, loadSpace, lockHousehold, type Actor } from "../finance.js";
import { publicWallet } from "../wallet-balances.js";
import { openProviderSecret, providerKey } from "./secrets.js";
import { cryptoComKey, readCryptoApp, readCryptoExchange } from "./crypto-com-wallet.js";
import { deleteWallet, refreshWallet, savedWallet, saveWallet, walletContext, walletStatus, type Snapshot, type WalletProvider, type WalletScope } from "./wallet-sync.js";

const route = "/api/households/:hid/coinbase-wallet";
const host = "api.coinbase.com";
const keyName = z.string().regex(/^organizations\/[a-zA-Z0-9-]{8,90}\/apiKeys\/[a-zA-Z0-9-]{8,90}$/);
const credentials = z.object({ name: keyName, pem: z.string().trim().min(50).max(2500) });
type Key = z.infer<typeof credentials>;
const identifier = z.string().regex(/^[a-zA-Z0-9-]{1,120}$/);
const amount = z.object({ amount: z.string().regex(/^-?\d{1,30}(?:\.\d{1,30})?$/), currency: z.string().regex(/^[A-Z0-9]{2,15}$/) });
const account = z.object({ id: identifier, name: z.string().max(240), type: z.string().max(80), balance: amount });
const transaction = z.object({ id: identifier, type: z.string().max(80), status: z.string().max(80), amount,
  created_at: z.string().max(50), network: z.object({ hash: z.string().max(120).nullish(), network_name: z.string().max(100).nullish() }).nullish() });
const pagination = z.object({ next_uri: z.string().max(2500).nullish() }).nullish();
const options = () => ({ redirect: "error" as const, signal: AbortSignal.timeout(10000) });

function bearer(key: Key, path: string) {
  let privateKey;
  try {
    privateKey = createPrivateKey(key.pem.replaceAll("\\n", "\n"));
    if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("Curve");
  } catch { throw new ApiError(400, "Enter an ECDSA P-256 private key from a view-only Coinbase CDP key."); }
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: "ES256", typ: "JWT", kid: key.name, nonce: randomBytes(16).toString("hex") })}.${encode({
    iss: "cdp", sub: key.name, nbf: now, exp: now + 120, uri: `GET ${host}${path}`,
  })}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function coinbase<T>(request: typeof fetch, key: Key, path: string, schema: z.ZodType<T>, query?: URLSearchParams) {
  const authorization = `Bearer ${bearer(key, path)}`;
  const response = await request(`https://${host}${path}${query ? "?" + query : ""}`, {
    ...options(), headers: { Authorization: authorization, Accept: "application/json" },
  }).catch(() => null);
  if (response?.status === 401 || response?.status === 403) throw new ApiError(422, "Coinbase refused the key. Check the portfolio and IP restrictions, or replace the view-only key.");
  if (!response?.ok) throw new ApiError(response?.status === 429 ? 429 : 502, "Coinbase could not return data. Check the view-only key and portfolio.");
  const result = schema.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new ApiError(502, "Coinbase returned an unsupported response.");
  return result.data;
}

async function verifyKey(request: typeof fetch, key: Key, invalidPermissions: 400 | 422 = 400) {
  const permissions = await coinbase(request, key, "/api/v3/brokerage/key_permissions",
    z.object({ can_view: z.boolean(), can_trade: z.boolean(), can_transfer: z.boolean() }));
  if (!permissions.can_view || permissions.can_trade || permissions.can_transfer) {
    throw new ApiError(invalidPermissions, "Use a Coinbase key with View enabled and Trade and Transfer disabled.");
  }
}

function nextPage(value: string | null | undefined, intendedPath: string) {
  if (!value) return null;
  const url = new URL(value, `https://${host}`);
  const cursor = identifier.safeParse(url.searchParams.get("starting_after"));
  return url.origin === `https://${host}` && url.pathname === intendedPath && cursor.success ? cursor.data : null;
}

async function readCoinbaseBalances(raw: unknown, request: typeof fetch, invalidPermissions: 400 | 422 = 422): Promise<Snapshot> {
  const key = credentials.parse(raw);
  await verifyKey(request, key, invalidPermissions);
  const path = "/v2/accounts";
  const all: z.infer<typeof account>[]=[];let cursor:string|null=null;let incomplete=false;
  for(let page=0;page<10;page++){const query=new URLSearchParams({limit:"50"});if(cursor)query.set("starting_after",cursor);const result=await coinbase(request,key,path,z.object({data:z.array(account).max(100),pagination}),query);all.push(...result.data);cursor=nextPage(result.pagination?.next_uri,path);if(!cursor){if(result.pagination?.next_uri)incomplete=true;break;}if(page===9)incomplete=true;}
  const active = all;
  const readActivity=async (row:z.infer<typeof account>) => {
    const href = `/v2/accounts/${row.id}/transactions`;
    const activity:z.infer<typeof transaction>[]=[];let next:string|null=null, partial=false;
    const seen=new Set<string>();
    for(let page=0;page<10;page++){const query=new URLSearchParams({limit:"100"});if(next)query.set("starting_after",next);const history=await coinbase(request,key,href,z.object({data:z.array(transaction).max(100),pagination}),query);activity.push(...history.data);next=nextPage(history.pagination?.next_uri,href);if(history.data.some(t=>Date.parse(t.created_at)<Date.now()-90*86400000)){break;}if(!next){partial=Boolean(history.pagination?.next_uri);break;}if(!history.data.length||seen.has(next)||page===9){partial=true;break;}seen.add(next);}
    return [row.id,{activity,next},partial] as const;
  };
  const activity:PromiseSettledResult<Awaited<ReturnType<typeof readActivity>>>[]=[];
  for(let i=0;i<active.length;i+=6)activity.push(...await Promise.allSettled(active.slice(i,i+6).map(readActivity)));
  return { accounts: all, next: cursor, observedAt: nowIso(), activityError: incomplete||activity.some(row=>row.status==="rejected"||row.value[2])?"Some Coinbase activity did not refresh. Previous history was kept; retry scheduled.":undefined,
    coinbaseActivity: Object.fromEntries(activity.flatMap(row => row.status === "fulfilled" ? [[row.value[0],row.value[1]] as const] : [])) };
}

export const walletReaders = { coinbase: readCoinbaseBalances, "crypto-app": readCryptoApp, "crypto-exchange": readCryptoExchange };

function units(text: string, scale: number) {
  const [whole, fraction = ""] = text.replace(/^-/, "").split(".");
  if (fraction.slice(scale).replace(/0/g, "")) throw new ApiError(409, "The exchange amount has unsupported precision.");
  return BigInt(whole) * 10n ** BigInt(scale) + BigInt(fraction.slice(0, scale).padEnd(scale, "0"));
}

async function confirmWithdrawal(request: typeof fetch, wallet: z.infer<typeof publicWallet>, entry: z.infer<typeof transaction>) {
  if (wallet.tokenAddress || entry.type !== "send" || entry.status !== "completed" || !entry.amount.amount.startsWith("-")) {
    throw new ApiError(409, "Choose a completed native-asset withdrawal to a saved public address.");
  }
  const hash = entry.network?.hash?.toLowerCase() ?? "";
  try {
    if (wallet.chain === "bitcoin" && entry.amount.currency === "BTC" && /^[0-9a-f]{64}$/.test(hash)) {
      const response = await request(`https://blockstream.info/api/tx/${hash}`, options());
      if (!response.ok) throw new Error("Unavailable");
      const output = z.object({ txid: z.literal(hash), status: z.object({ confirmed: z.literal(true) }),
        vout: z.array(z.object({ scriptpubkey_address: z.string().optional(), value: z.number().int().nonnegative().safe() })).max(10000) }).parse(await response.json());
      const received = output.vout.filter((item) => item.scriptpubkey_address === wallet.address).reduce((sum, item) => sum + BigInt(item.value), 0n);
      if (received > 0 && received === units(entry.amount.amount, 8)) return hash;
    }
    if (wallet.chain === "ethereum" && entry.amount.currency === "ETH" && /^0x[0-9a-f]{64}$/.test(hash) &&
      (!entry.network?.network_name || /^ethereum(?: mainnet)?$/i.test(entry.network.network_name))) {
      const rpc = async (method: string, params: unknown[]) => {
        const response = await request("https://ethereum-rpc.publicnode.com", { ...options(), method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
        if (!response.ok) throw new Error("Unavailable");
        return z.object({ id: z.literal(1), result: z.unknown() }).parse(await response.json()).result;
      };
      const quantity = z.string().regex(/^0x[0-9a-f]{1,64}$/i);
      const [tx, receipt, final] = await Promise.all([
        rpc("eth_getTransactionByHash", [hash]).then((value) => z.object({ hash: z.literal(hash), to: z.string(), value: quantity }).parse(value)),
        rpc("eth_getTransactionReceipt", [hash]).then((value) => z.object({ transactionHash: z.literal(hash), status: z.literal("0x1"), blockNumber: quantity }).parse(value)),
        rpc("eth_getBlockByNumber", ["finalized", false]).then((value) => z.object({ number: quantity }).parse(value)),
      ]);
      const received = BigInt(tx.value);
      if (tx.to.toLowerCase() === wallet.address.toLowerCase() && received > 0 && received === units(entry.amount.amount, 18) &&
        BigInt(receipt.blockNumber) <= BigInt(final.number)) return hash;
    }
  } catch {
    throw new ApiError(409, "Could not confirm this transfer on the public network. Review the provider details and try again.");
  }
  throw new ApiError(409, "The withdrawal does not match a supported network, address and exact received amount.");
}

export function mountCoinbaseWallet(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void,
  request: typeof fetch = (...args) => fetch(...args)) {
  const read = async (c: Context, provider: WalletProvider = "coinbase") => {
    const me = await actor(c), hid = c.req.param("hid")!;
    if (me.privacyMode) throw new ApiError(403, "Show amounts to use exchange balances.");
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const scope: [string, string, string] = [hid, loaded.spaceId, me.id];
    const walletScope: WalletScope = [...scope, provider];
    const connection = await savedWallet(db, walletScope);
    c.header("Cache-Control", "no-store");
    return { me, hid, loaded, scope, walletScope, connection, context: walletContext(walletScope) };
  };
  const unlock = async (state: Awaited<ReturnType<typeof read>>) => {
    if (!state.connection) throw new ApiError(404, "Connect Coinbase first.");
    const key = credentials.parse(JSON.parse(openProviderSecret(state.connection.sealed_key, state.context)));
    await verifyKey(request, key);
    return key;
  };
  app.get(route, async (c) => {
    const state = await read(c);
    const matches = await db.query(`SELECT exchange_id,chain,hash,public_address,quantity,observed_at FROM wallet_exchange_matches
      WHERE household_id=$1 AND space_id=$2 AND user_id=$3 ORDER BY observed_at DESC LIMIT 50`, state.scope);
    return c.json({ ...walletStatus(state.connection, state.walletScope), matches });
  });
  app.post(route, bodyLimit({ maxSize: 6000 }), async (c) => {
    const state = await read(c);
    assertWrite(state.loaded.member);
    limit(`coinbase-connect:${state.me.id}`, 4);
    providerKey();
    const form = z.object({ name: z.string().trim(), pem: z.string(), consent: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!form.success || !form.data.consent) throw new ApiError(400, "Confirm read-only access before connecting Coinbase.");
    if (!keyName.safeParse(form.data.name).success) throw new ApiError(400, "Enter the Coinbase CDP key name that starts with organizations/ and contains /apiKeys/.");
    const parsed = credentials.safeParse(form.data);
    if (!parsed.success) throw new ApiError(400, "Paste the ECDSA private key from Coinbase. It starts with -----BEGIN and ends with -----END.");
    const key = parsed.data;
    const snapshot = await readCoinbaseBalances(key, request, 400);
    await db.tx(async () => {
      await lockHousehold(db, state.hid);
      assertWrite((await loadSpace(db, state.me, state.hid, state.loaded.spaceId)).member);
      if ((await savedWallet(db, state.walletScope))?.generation !== state.connection?.generation)
        throw new ApiError(409, "This connection changed. Reopen Wallets and try again.");
      await saveWallet(db, state.walletScope, key, snapshot);
      await db.query("DELETE FROM wallet_exchange_connections WHERE household_id=$1 AND space_id=$2 AND user_id=$3", state.scope);
    });
    return c.json(walletStatus(await savedWallet(db, state.walletScope), state.walletScope), 201);
  });
  app.delete(route, async (c) => {
    const state = await read(c);
    await db.tx(async () => {
      await lockHousehold(db, state.hid);
      await deleteWallet(db, state.walletScope);
      await db.query("DELETE FROM wallet_exchange_connections WHERE household_id=$1 AND space_id=$2 AND user_id=$3", state.scope);
    });
    return c.json({ connected: false });
  });
  app.post(`${route}/refresh`, async (c) => {
    const state = await read(c);
    assertWrite(state.loaded.member);
    limit(`coinbase-read:${state.me.id}`, 15);
    return c.json(await refreshWallet(db, state.walletScope, readCoinbaseBalances, { immediate: true, request }));
  });
  app.get(`${route}/balances`, async (c) => {
    const state = await read(c);
    limit(`coinbase-read:${state.me.id}`, 15);
    const after = identifier.optional().parse(c.req.query("after"));
    const query = new URLSearchParams({ limit: "50" });
    if (after) query.set("starting_after", after);
    const path = "/v2/accounts";
    const result = await coinbase(request, await unlock(state), path, z.object({ data: z.array(account).max(100), pagination }), query);
    if ((await read(c)).connection?.sealed_key !== state.connection?.sealed_key) throw new ApiError(409, "The exchange connection changed.");
    return c.json({ accounts: result.data, next: nextPage(result.pagination?.next_uri, path), observedAt: nowIso() });
  });
  app.get(`${route}/activity/:account`, async (c) => {
    const state = await read(c);
    limit(`coinbase-read:${state.me.id}`, 15);
    const accountId = identifier.parse(c.req.param("account")), after = identifier.optional().parse(c.req.query("after"));
    const query = new URLSearchParams({ limit: "25" });
    if (after) query.set("starting_after", after);
    const path = `/v2/accounts/${accountId}/transactions`;
    const result = await coinbase(request, await unlock(state), path, z.object({ data: z.array(transaction).max(100), pagination }), query);
    if ((await read(c)).connection?.sealed_key !== state.connection?.sealed_key) throw new ApiError(409, "The exchange connection changed.");
    return c.json({ activity: result.data, next: nextPage(result.pagination?.next_uri, path) });
  });
  app.post(`${route}/match`, async (c) => {
    const state = await read(c);
    assertWrite(state.loaded.member);
    limit(`coinbase-match:${state.me.id}`, 8);
    const input = z.object({ account: identifier, transactionId: identifier, walletKey: z.string().min(1).max(180), bookId: identifier,
      consent: z.literal(true) }).parse(await c.req.json());
    const [book] = await db.query<{ payload_json: string }>(`SELECT payload_json FROM planning_workspaces WHERE household_id=$1 AND space_id=$2
      AND owner_user_id=$3 AND id=$4 AND kind='wallet-book'`, [...state.scope, input.bookId]);
    const wallets = book ? z.object({ wallets: z.array(z.object({ key: z.string(), chain: z.string(), address: z.string(), tokenAddress: z.string().optional() })) })
      .parse(JSON.parse(book.payload_json)).wallets : [];
    const wallet = publicWallet.parse(wallets.find((row) => row.key === input.walletKey));
    const path = `/v2/accounts/${input.account}/transactions/${input.transactionId}`;
    const result = await coinbase(request, await unlock(state), path, z.object({ data: transaction }));
    if (result.data.id !== input.transactionId) throw new ApiError(502, "Coinbase returned the wrong transaction.");
    const hash = await confirmWithdrawal(request, wallet, result.data);
    const address = wallet.chain === "ethereum" ? wallet.address.toLowerCase() : wallet.address;
    return c.json(await db.tx(async () => {
      await lockHousehold(db, state.hid);
      const refreshed = await read(c);
      if (refreshed.connection?.sealed_key !== state.connection?.sealed_key) throw new ApiError(409, "The exchange connection changed.");
      assertWrite(refreshed.loaded.member);
      const [saved] = await db.query(`INSERT INTO wallet_exchange_matches(household_id,space_id,user_id,exchange_id,chain,hash,public_address,quantity,observed_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING exchange_id`,
      [...state.scope, result.data.id, wallet.chain, hash, address, result.data.amount.amount.slice(1), nowIso()]);
      if (!saved) {
        const [own] = await db.query("SELECT 1 FROM wallet_exchange_matches WHERE household_id=$1 AND space_id=$2 AND user_id=$3 AND exchange_id=$4 AND hash=$5 AND public_address=$6",
          [...state.scope, result.data.id, hash, address]);
        if (!own) throw new ApiError(409, "The transfer or public address is already matched.");
      }
      return { matched: true, hash };
    }));
  });

  const cryptoRoute = "/api/households/:hid/crypto-com-wallet/:kind";
  async function cryptoState(c: Context) {
    const kind = c.req.param("kind");
    if (kind !== "crypto-app" && kind !== "crypto-exchange") throw new ApiError(404, "Wallet provider not found.");
    return read(c, kind);
  }
  app.get(cryptoRoute, async c => {
    const state = await cryptoState(c);
    return c.json(walletStatus(state.connection, state.walletScope));
  });
  app.post(cryptoRoute, bodyLimit({ maxSize: 3000 }), async c => {
    const state = await cryptoState(c);
    assertWrite(state.loaded.member);
    limit(`crypto-connect:${state.me.id}`, 4);
    providerKey();
    const input = cryptoComKey.extend({ consent: z.literal(true) }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new ApiError(400, "Enter the API key and secret from the selected Crypto.com account and confirm read-only access.");
    const key = { key: input.data.key, secret: input.data.secret };
    const snapshot = await walletReaders[state.walletScope[3]](key, request);
    await db.tx(async () => {
      await lockHousehold(db, state.hid);
      assertWrite((await loadSpace(db, state.me, state.hid, state.loaded.spaceId)).member);
      if ((await savedWallet(db, state.walletScope))?.generation !== state.connection?.generation)
        throw new ApiError(409, "This connection changed. Reopen Wallets and try again.");
      await saveWallet(db, state.walletScope, key, snapshot);
    });
    return c.json(walletStatus(await savedWallet(db, state.walletScope), state.walletScope), 201);
  });
  app.post(`${cryptoRoute}/refresh`, async c => {
    const state = await cryptoState(c);
    assertWrite(state.loaded.member);
    limit(`crypto-read:${state.me.id}`, 15);
    return c.json(await refreshWallet(db, state.walletScope, walletReaders[state.walletScope[3]], { immediate: true, request }));
  });
  app.delete(cryptoRoute, async c => {
    const state = await cryptoState(c);
    await db.tx(async () => {
      await lockHousehold(db, state.hid);
      await deleteWallet(db, state.walletScope);
    });
    return c.json({ connected: false });
  });
}
