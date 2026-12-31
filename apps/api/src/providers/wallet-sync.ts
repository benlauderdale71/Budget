import { createHmac, randomUUID } from "node:crypto";
import type { Database } from "../db.js";
import { ApiError } from "../finance.js";
import { openProviderSecret, sealProviderSecret, providerKey } from "./secrets.js";

export const providers = ["coinbase", "crypto-app", "crypto-exchange"] as const;
export type WalletProvider = typeof providers[number];
export type WalletScope = [household: string, space: string, user: string, provider: WalletProvider];
export type Snapshot = {
  accounts: { id: string; name: string; balance: { amount: string; currency: string } }[];
  next: string | null;
  observedAt: string;
  recent?: { id: string; date: string; label: string; amount: string | null; currency: string | null }[];
  activityError?: string;
  archived?: boolean;
  // Resume state lives inside the encrypted snapshot and is never used as a URL.
  exchangeWindows?: [string, string][];
  exchangeThrough?: number;
  accountCursor?: string;
  accountScanPending?: boolean;
  pendingAccounts?: string[];
  coinbaseResume?: Record<string, { cursor: string; cutoff: number; started: number }>;
  coinbaseThrough?: Record<string, number>;
  coinbaseActivity?: Record<string, { activity: { id: string; type: string; status: string; created_at: string;
    amount: { amount: string; currency: string }; network?: { hash?: string | null } | null }[]; next: string | null }>;
};
type WalletReader = (key: unknown, request: typeof fetch, previous?: Snapshot | null) => Promise<Snapshot>;
export type WalletReaders = Record<WalletProvider, WalletReader>;
const interval = 15 * 60_000;
const filter = "household_id=$1 AND space_id=$2 AND user_id=$3 AND provider=$4";
type Saved = {
  sealed_key: string; generation: string; sealed_snapshot: string | null; last_success_at: string | null;
  next_attempt_at: string; last_error: string | null; needs_key: boolean; failures: number;
};
export const walletContext = (scope: WalletScope) => [scope[3], ...scope.slice(0, 3)].join(":");
const snapshotContext = (scope: WalletScope) => walletContext(scope) + ":snapshot";
export async function savedWallet(db: Database, scope: WalletScope) {
  return (await db.query<Saved>(`SELECT * FROM wallet_provider_sync WHERE ${filter}`, scope))[0];
}
export function walletStatus(row: Saved | undefined, scope: WalletScope) {
  let snapshot: Snapshot | null = null;
  let unavailable = false;
  try {
    if (row?.sealed_snapshot) snapshot = JSON.parse(openProviderSecret(row.sealed_snapshot, snapshotContext(scope))) as Snapshot;
  } catch { unavailable = true; }
  return { connected: Boolean(row), snapshot, overdue: Boolean(row && !row.needs_key && Date.parse(row.next_attempt_at) < Date.now() - 5*60000), lastSync: row?.last_success_at ?? null, stale: Boolean(row && (!row.last_success_at || Date.now()-Date.parse(row.last_success_at)>12*3600000)), nextSync: row?.next_attempt_at ?? null,
    error: unavailable ? "The saved balances could not be opened." : row?.last_error ?? null, needsKey: row?.needs_key ?? false };
}
// The hot snapshot remains small. Event bodies stay encrypted and provider IDs
// are keyed within one connection. Never commit a partial archive migration.
async function archive(db: Database, scope: WalletScope, generation: string, snapshot: Snapshot) {
  const secret = providerKey();
  const opaque = (value: string) => createHmac("sha256", secret).update(JSON.stringify([generation,value])).digest("hex");
  async function store(stream: string, events: {id: string; date?: string; created_at?: string}[]) {
    const distinct = [...new Map(events.map(e => [e.id,e])).values()];
    const channel = opaque(stream);
    for (let i=0; i<distinct.length; i+=250) {
      const params: string[] = [...scope,generation,channel];
      const values = distinct.slice(i,i+250).map(event => {
        const id = opaque(event.id), index = params.length;
        const stamp = Date.parse(event.date ?? event.created_at ?? "");
        params.push(id, Number.isFinite(stamp) ? new Date(stamp).toISOString() : "",
          sealProviderSecret(JSON.stringify(event), [walletContext(scope),generation,channel,id].join(":")));
        return "($1,$2,$3,$4,$5,$6,$"+(index+1)+",$"+(index+2)+",$"+(index+3)+")";
      });
      await db.query("INSERT INTO wallet_activity_history (household_id,space_id,user_id,provider,generation,stream,event_key,occurred_at,sealed_event) VALUES "+
        values.join(",")+" ON CONFLICT (household_id,space_id,user_id,provider,generation,stream,event_key) DO UPDATE SET occurred_at=EXCLUDED.occurred_at,sealed_event=EXCLUDED.sealed_event",params);
    }
  }
  if (snapshot.recent) await store("",snapshot.recent);
  for (const [account, data] of Object.entries(snapshot.coinbaseActivity ?? {})) await store(account,data.activity);
}

export async function historyPage(db: Database, scope: WalletScope, generation: string, stream: string, after?: string) {
  const channel = createHmac("sha256",providerKey()).update(JSON.stringify([generation,stream])).digest("hex");
  const rows = await db.query<{event_key:string;sealed_event:string}>(`SELECT event_key,sealed_event FROM wallet_activity_history h
    WHERE ${filter} AND generation=$5 AND stream=$6 AND ($7::text IS NULL OR (occurred_at,event_key) <
      (SELECT occurred_at,event_key FROM wallet_activity_history WHERE ${filter} AND generation=$5 AND stream=$6 AND event_key=$7))
    ORDER BY occurred_at DESC,event_key DESC LIMIT 51`,[...scope,generation,channel,after??null]);
  return {items:rows.slice(0,50).map(row=>JSON.parse(openProviderSecret(row.sealed_event,
    [walletContext(scope),generation,channel,row.event_key].join(":")))), next:rows.length>50?rows[49].event_key:null};
}

export async function saveWallet(db: Database, scope: WalletScope, credentials: unknown, snapshot: Snapshot | null) {
  // Replacing credentials starts a new history. Never mix two exchange identities.
  await db.query(`DELETE FROM wallet_activity_history WHERE ${filter}`,scope);
  const key = sealProviderSecret(JSON.stringify(credentials), walletContext(scope));
  const sealed = snapshot ? sealProviderSecret(JSON.stringify(snapshot), snapshotContext(scope)) : null;
  await db.query(`INSERT INTO wallet_provider_sync (household_id,space_id,user_id,provider,sealed_key,generation,
    sealed_snapshot,last_success_at,next_attempt_at,last_error)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (household_id,space_id,user_id,provider) DO UPDATE SET
      sealed_key=EXCLUDED.sealed_key,generation=EXCLUDED.generation,sealed_snapshot=EXCLUDED.sealed_snapshot,
      last_success_at=EXCLUDED.last_success_at,next_attempt_at=EXCLUDED.next_attempt_at,
      lease_until=NULL,lease_token=NULL,failures=0,last_error=EXCLUDED.last_error,needs_key=false`,
    [...scope, key, randomUUID(), sealed, snapshot?.activityError ? null : snapshot?.observedAt ?? null,
      snapshot ? new Date(Date.parse(snapshot.observedAt) + (snapshot.activityError?5*60_000:interval)).toISOString() : new Date().toISOString(),snapshot?.activityError??null]);
}
export async function deleteWallet(db: Database, scope: WalletScope) {
  await db.query(`DELETE FROM wallet_provider_sync WHERE ${filter}`, scope);
}
export async function refreshWallet(db: Database, scope: WalletScope, read: WalletReader, options: {
  immediate?: boolean; request?: typeof fetch; now?: number;
} = {}) {
  const now = options.now ?? Date.now(), at = new Date(now).toISOString(), lease = randomUUID();
  const [row] = await db.query<Saved>(`UPDATE wallet_provider_sync
    SET lease_until=$5,lease_token=$6
    WHERE ${filter} AND (lease_until IS NULL OR lease_until<=$7)
      AND (next_attempt_at<=$7 OR ($8::boolean AND NOT needs_key
        AND (last_success_at IS NULL OR last_success_at<=$9)
        AND (last_error IS NULL OR next_attempt_at<=$7)))
      AND EXISTS (SELECT 1 FROM users u JOIN memberships m ON m.user_id=u.id
        JOIN spaces s ON s.household_id=m.household_id
        WHERE u.id=$3 AND u.deleted_at IS NULL AND m.household_id=$1 AND s.id=$2
          AND m.role IN ('owner','admin','editor','contributor')
          AND (s.kind<>'personal' OR s.owner_user_id IS NULL OR s.owner_user_id=u.id))
    RETURNING *`, [...scope, new Date(now + 600_000).toISOString(), lease, at, Boolean(options.immediate),
    new Date(now - 60_000).toISOString()]);
  if (!row) return walletStatus(await savedWallet(db, scope), scope);
  try {
    const key = JSON.parse(openProviderSecret(row.sealed_key, walletContext(scope)));
    const previous = walletStatus(row, scope).snapshot; // Includes any pending continuation.
    if (row.sealed_snapshot && !previous) throw new Error("Unreadable saved history");
    const snapshot = await read(key, options.request ?? fetch, previous);
    await db.tx(async () => {
      const held = await db.query(`SELECT 1 FROM wallet_provider_sync WHERE ${filter} AND generation=$5 AND lease_token=$6 FOR UPDATE`,
        [...scope,row.generation,lease]);
      if (!held.length) return;
      if (previous && !previous.archived) await archive(db,scope,row.generation,previous);
      await archive(db,scope,row.generation,snapshot);
      snapshot.archived = true;
      if (snapshot.recent || previous?.recent) {
        snapshot.recent = [...new Map([...(previous?.recent ?? []), ...(snapshot.recent ?? [])].map(item => [item.id, item])).values()]
          .sort((a, b) => b.date.localeCompare(a.date)).slice(0,100);
      }
      if (snapshot.coinbaseActivity || previous?.coinbaseActivity) {
        const history = {...previous?.coinbaseActivity};
        for(const [accountId,current] of Object.entries(snapshot.coinbaseActivity ?? {})){
          const old=history[accountId];history[accountId]={next:current.next,activity:[...new Map([...(old?.activity??[]),...current.activity].map(row=>[row.id,row])).values()].sort((a,b)=>b.created_at.localeCompare(a.created_at))};
        }
        for (const entry of Object.values(history)) entry.activity = entry.activity.slice(0,100);
        snapshot.coinbaseActivity=history;
      }
      const sealed = sealProviderSecret(JSON.stringify(snapshot), snapshotContext(scope));
      await db.query(`UPDATE wallet_provider_sync SET sealed_snapshot=$5,last_success_at=$6,next_attempt_at=$7,
        lease_until=NULL,lease_token=NULL,failures=CASE WHEN $10::text IS NULL THEN 0 ELSE failures+1 END,last_error=$10,needs_key=false
        WHERE ${filter} AND generation=$8 AND lease_token=$9`,
        [...scope, sealed, snapshot.activityError?row.last_success_at:snapshot.observedAt, new Date(Date.parse(snapshot.observedAt) + (snapshot.activityError?5*60_000:interval)).toISOString(), row.generation, lease,snapshot.activityError??null]);
    });
  } catch (error) {
    const needsKey = error instanceof ApiError && error.status === 422;
    const message = error instanceof ApiError ? error.message : "The exchange refresh failed. The last saved balances are available.";
    const delay = needsKey ? 24 * 60 * 60_000 : Math.min(60 * 60_000, 5 * 60_000 * 2 ** Math.min(row.failures, 4));
    await db.query(`UPDATE wallet_provider_sync SET next_attempt_at=$5,last_error=$6,needs_key=$7,
      lease_until=NULL,lease_token=NULL,failures=failures+1 WHERE ${filter} AND generation=$8 AND lease_token=$9`,
      [...scope, new Date(now + delay).toISOString(), message, needsKey, row.generation, lease]);
  }
  return walletStatus(await savedWallet(db, scope), scope);
}
export async function pollWalletProviders(db: Database, readers: WalletReaders, now = Date.now()) {
  const [counts] = await db.query<{configured:number;needs_key:number;overdue:number}>(`
    SELECT count(*)::int AS configured, count(*) FILTER (WHERE needs_key)::int AS needs_key,
    count(*) FILTER (WHERE NOT needs_key AND next_attempt_at<$1)::int AS overdue
    FROM wallet_provider_sync`,[new Date(now-5*60000).toISOString()]);
  const rows = await db.query<{ household_id: string; space_id: string; user_id: string; provider: WalletProvider }>(`
    SELECT w.household_id,w.space_id,w.user_id,w.provider FROM wallet_provider_sync w
    JOIN users u ON u.id=w.user_id
    JOIN memberships m ON m.user_id=w.user_id AND m.household_id=w.household_id
    JOIN spaces s ON s.id=w.space_id AND s.household_id=w.household_id
    WHERE w.next_attempt_at<=$1 AND (w.lease_until IS NULL OR w.lease_until<=$1)
      AND u.deleted_at IS NULL AND m.role IN ('owner','admin','editor','contributor')
      AND (s.kind<>'personal' OR s.owner_user_id IS NULL OR s.owner_user_id=w.user_id)
    ORDER BY w.next_attempt_at LIMIT 12`, [new Date(now).toISOString()]);
  let synced=0,failed=0;
  for (const row of rows) {
    try{const result=await refreshWallet(db, [row.household_id, row.space_id, row.user_id, row.provider], readers[row.provider], { now });if(result.error)failed++;else synced++;}catch{failed++;}
  }
  return {due:rows.length,synced,failed,configured:Number(counts?.configured??0),needsKey:Number(counts?.needs_key??0),overdue:Number(counts?.overdue??0)};
}
