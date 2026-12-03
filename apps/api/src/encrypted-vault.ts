import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { id, nowIso, randomToken, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, loadSpace, lockHousehold, requireMember, type Actor, type Loaded } from "./finance.js";

const deviceKey=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const label=z.string().trim().min(1).max(50);
const deviceId=z.string().uuid();
const pairingCode=z.string().regex(/^[A-Za-z0-9_-]{16}$/);
const management=z.discriminatedUnion("action",[
  z.object({action:z.literal("enable"),label,resetCode:deviceKey}),
  z.object({action:z.literal("request"),label,pairingCode}),
  z.object({action:z.literal("approve"),sessionId:deviceId,pairingCode}),
  z.object({action:z.literal("revoke"),sessionId:deviceId}),
  z.object({action:z.literal("reset"),label,resetCode:deviceKey,newResetCode:deviceKey}),
]);
type Device={session_id:string;label:string;requested_at:string;approved_at:string|null;revoked_at:string|null};
const resetDigest=(code:string)=>sha256(`budget-vault-device-reset:${code}`);
const pairingDigest=(code:string)=>sha256(`budget-vault-pairing:${code}`);
const sameDigest=(a:string,b:string)=>timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex"));
const keyWhere="user_id=$1 AND household_id=$2 AND space_id=$3";

export function mountEncryptedVault(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit:(key:string,max:number)=>void) {
  const route = "/api/households/:hid/encrypted-vault";
  const ledgerRoute = `${route}/ledger`;
  const envelope = z.object({ format: z.literal(1), owner: z.string().uuid(), space: z.string().uuid(), iv: z.string().regex(/^[\w-]{16}$/),
    ciphertext: z.string().min(23).max(900000).regex(/^[\w-]+$/) });
  async function scope(c: Context) {
    const me = await actor(c);
    const hid = c.req.param("hid")!;
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    c.header("Cache-Control", "no-store");
    return { hid, me, loaded, key: [me.id, hid, loaded.spaceId] };
  }
  async function activeSession(c:Context,userId:string) {
    const token=(c.req.header("authorization")??"").slice(7).trim();
    const [session]=await db.query<{id:string}>(`SELECT id FROM sessions WHERE token_hash=$1 AND user_id=$2
      AND revoked_at IS NULL AND expires_at>$3`,[sha256(token),userId,nowIso()]);
    if(!session) throw new ApiError(403,"Sign in on this device to access the protected vault.");
    return session.id;
  }
  async function protection(key:string[]) {
    const [rule]=await db.query<{reset_hash:string}>(`SELECT reset_hash FROM encrypted_vault_access WHERE ${keyWhere}`,key);
    return rule;
  }
  async function currentDevice(key:string[],sessionId:string) {
    const [device]=await db.query<Device>(`SELECT session_id,label,requested_at,approved_at,revoked_at FROM encrypted_vault_devices
      WHERE ${keyWhere} AND session_id=$4`,[...key,sessionId]);
    return device;
  }
  const approved=(device:Device|undefined)=>!!device?.approved_at&&!device.revoked_at;
  async function checkCloud(c:Context,key:string[],required=false) {
    const rule=await protection(key);
    if((required&&!rule) || (rule&&!approved(await currentDevice(key,await activeSession(c,key[0]))))) {
      throw new ApiError(403,"Approve this device before accessing the encrypted cloud vault.");
    }
  }
  async function saveDevice(key:string[],sessionId:string,label:string,grant:boolean,at:string) {
    await db.query(`INSERT INTO encrypted_vault_devices(user_id,household_id,space_id,session_id,label,requested_at,approved_at)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id,household_id,space_id,session_id) DO UPDATE SET
      label=EXCLUDED.label,approved_at=EXCLUDED.approved_at,requested_at=EXCLUDED.requested_at,revoked_at=NULL`,
    [...key,sessionId,label,at,grant?at:null]);
  }
  app.get(`${route}/devices`,async(c)=>{
    const {key,me,loaded,hid}=await scope(c);
    if(me.privacyMode) throw new ApiError(403,"Show private records before managing vault devices.");
    const sharedRegister=await isHouseholdSpace([hid,loaded.spaceId]);
    const sessionId=await activeSession(c,me.id);
    if(!await protection(key)) return c.json({protected:false,current:"unrestricted",devices:[],sharedRegister});
    const own=await currentDevice(key,sessionId);
    if(!approved(own)) return c.json({protected:true,current:own?.revoked_at?"revoked":own?"pending":"unregistered",devices:[],sharedRegister});
    const devices=await db.query<Device>(`SELECT d.session_id,d.label,d.requested_at,d.approved_at,d.revoked_at FROM encrypted_vault_devices d
      JOIN sessions s ON s.id=d.session_id AND s.user_id=d.user_id AND s.revoked_at IS NULL AND s.expires_at>$4
      WHERE d.user_id=$1 AND d.household_id=$2 AND d.space_id=$3 AND d.revoked_at IS NULL ORDER BY d.requested_at DESC`,[...key,nowIso()]);
    return c.json({protected:true,current:"approved",sharedRegister,devices:devices.map((row)=>({id:row.session_id,label:row.label,
      current:row.session_id===sessionId,approved:!!row.approved_at,requestedAt:row.requested_at}))});
  });
  app.post(`${route}/devices`,bodyLimit({maxSize:2048}),async(c)=>{
    const input=management.parse(await c.req.json());
    const {key,me,hid,loaded}=await scope(c);
    if(me.privacyMode) throw new ApiError(403,"Show private records before managing vault devices.");
    limit(`vault-device:${me.id}`,20);
    return c.json(await db.tx(async()=>{
      await lockHousehold(db,hid);
      await loadSpace(db,me,hid,loaded.spaceId);
      const sessionId=await activeSession(c,me.id),rule=await protection(key),at=nowIso();
      const own=rule?await currentDevice(key,sessionId):undefined;
      if(input.action==="enable") {
        const digest=resetDigest(input.resetCode);
        if(rule) {
          if(approved(own)&&sameDigest(rule.reset_hash,digest)) return {ok:true};
          throw new ApiError(409,"Device approval is already enabled.");
        }
        await db.query("INSERT INTO encrypted_vault_access(user_id,household_id,space_id,reset_hash) VALUES($1,$2,$3,$4)",[...key,digest]);
        await saveDevice(key,sessionId,input.label,true,at);
        return {ok:true};
      }
      if(!rule) throw new ApiError(409,"Enable device approval first.");
      if(input.action==="reset") {
        const digest=resetDigest(input.newResetCode);
        if(sameDigest(rule.reset_hash,digest)&&approved(own)) return {ok:true};
        if(!sameDigest(rule.reset_hash,resetDigest(input.resetCode))||input.resetCode===input.newResetCode) {
          throw new ApiError(403,"The device reset code is invalid or has already been replaced.");
        }
        await db.query(`UPDATE encrypted_vault_access SET reset_hash=$4 WHERE ${keyWhere}`,[...key,digest]);
        await db.query(`UPDATE encrypted_vault_devices SET revoked_at=$5 WHERE ${keyWhere} AND session_id<>$4 AND revoked_at IS NULL`,[...key,sessionId,at]);
        await saveDevice(key,sessionId,input.label,true,at);
        return {ok:true};
      }
      if(input.action==="request") {
        if(own?.revoked_at) throw new ApiError(403,"Sign in again to request approval from this device.");
        if(!own) {
          const [count]=await db.query<{total:number}>(`SELECT count(*)::int AS total FROM encrypted_vault_devices d JOIN sessions s ON s.id=d.session_id
            WHERE d.user_id=$1 AND d.household_id=$2 AND d.space_id=$3 AND d.revoked_at IS NULL AND s.revoked_at IS NULL AND s.expires_at>$4`,[...key,at]);
          if(count.total>=20) throw new ApiError(409,"Remove old device requests before adding more.");
        }
        if(!approved(own)) {
          await saveDevice(key,sessionId,input.label,false,at);
          await db.query(`UPDATE encrypted_vault_devices SET pairing_hash=$5 WHERE ${keyWhere} AND session_id=$4`,[...key,sessionId,pairingDigest(input.pairingCode)]);
        }
        return {ok:true};
      }
      if(!approved(own) || input.sessionId===sessionId) throw new ApiError(403,"Use an approved device to manage another device.");
      if(input.action==="approve") {
        const [changed]=await db.query(`UPDATE encrypted_vault_devices d SET approved_at=COALESCE(d.approved_at,$5) FROM sessions s
          WHERE d.user_id=$1 AND d.household_id=$2 AND d.space_id=$3 AND d.session_id=$4 AND d.revoked_at IS NULL AND
            s.id=d.session_id AND s.user_id=d.user_id AND s.revoked_at IS NULL AND s.expires_at>$5 AND d.pairing_hash=$6
          RETURNING d.session_id`,[...key,input.sessionId,at,pairingDigest(input.pairingCode)]);
        if(!changed) throw new ApiError(409,"The pairing code or device request is no longer valid.");
      } else {
        await db.query(`UPDATE encrypted_vault_devices SET revoked_at=COALESCE(revoked_at,$5) WHERE ${keyWhere} AND session_id=$4`,[...key,input.sessionId,at]);
      }
      return {ok:true};
    }));
  });
  async function authorizeCloud(c:Context,ledger:boolean) {
    const me=await actor(c),hid=c.req.param("hid")!;
    if(ledger&&me.privacyMode) throw new ApiError(403,"Show private records before opening the encrypted ledger copy.");
    await requireMember(db,me.id,hid);
    await lockHousehold(db,hid);
    const loaded=await loadSpace(db,me,hid,c.req.query("spaceId"));
    const key=[me.id,hid,loaded.spaceId];
    await checkCloud(c,key,ledger);
    c.header("Cache-Control","no-store");
    return {key,owner:me.id,loaded};
  }
  app.get(`${ledgerRoute}/source`,async(c)=>c.json(await db.tx(async()=>{
    const {loaded}=await authorizeCloud(c,true);
    return ledgerSource(loaded);
  })));
  const sharedRoute=`${route}/shared-ledger`;
  const sharedVersion=z.number().int().min(0).max(2147483646);
  const sharedEnvelope=envelope.extend({format:z.literal(2),compression:z.literal("gzip").optional()}).strict();
  const helperManagement=`${sharedRoute}/bank-devices`;
  const primaryRoute=`${sharedRoute}/primary`;
  const helperSync="/api/encrypted-bank-sync";
  async function isHouseholdSpace(ids:string[]) {
    const [space]=await db.query("SELECT id FROM spaces WHERE household_id=$1 AND id=$2 AND kind='household'",ids);
    return Boolean(space);
  }
  async function sharedState(c:Context) {
    const {key,loaded}=await authorizeCloud(c,true);
    const ids=key.slice(1);
    if(!await isHouseholdSpace(ids)) throw new ApiError(404,"Shared encrypted ledgers are available in household spaces.");
    const [row]=await db.query<{version:number;envelope:string|null;updated_at:string;primary_enabled:boolean;migrated_at:string|null;migration_source_proof:string|null}>(
      `SELECT version,envelope,updated_at,primary_enabled,migrated_at,migration_source_proof
      FROM encrypted_shared_ledgers WHERE household_id=$1 AND space_id=$2`,ids);
    return {ids,key,loaded,member:loaded.member,row};
  }
  app.get(`${sharedRoute}/source`,async(c)=>c.json(await db.tx(async()=>{
    const {loaded}=await sharedState(c);
    if(loaded.member.role!=="owner") throw new ApiError(403,"Only the household owner can prepare a shared ledger copy.");
    const source=ledgerSource(loaded,true);
    return {source,sourceProof:sha256(JSON.stringify(source))};
  })));
  app.get(sharedRoute,async(c)=>c.json(await db.tx(async()=>{
    const {row}=await sharedState(c);
    return {version:row?.version??0,envelope:row?.envelope?JSON.parse(row.envelope):null,updatedAt:row?.updated_at??null};
  })));
  app.get(primaryRoute,async(c)=>{
    c.header("Cache-Control","no-store");
    const actorUser=await actor(c),household=c.req.param("hid")!;
    await requireMember(db,actorUser.id,household);
    const [row]=await db.query<{id:string;primary_enabled:boolean|null;migrated_at:string|null}>(`
      SELECT s.id,l.primary_enabled,l.migrated_at FROM spaces s LEFT JOIN encrypted_shared_ledgers l
        ON l.household_id=s.household_id AND l.space_id=s.id
      WHERE s.household_id=$1 AND s.kind='household' AND ($2::text IS NULL OR s.id=$2)
      ORDER BY s.created_at,s.id LIMIT 1`,[household,c.req.query("spaceId")??null]);
    return c.json({spaceId:row?.id??null,enabled:row?.primary_enabled??false,migrated:!!row?.migrated_at});
  });
  app.put(primaryRoute,bodyLimit({maxSize:512}),async(c)=>{
    const input=z.object({enabled:z.boolean()}).strict().parse(await c.req.json());
    return c.json(await db.tx(async()=>{
      const {ids,row,member,loaded}=await sharedState(c);
      if(member.role!=="owner") throw new ApiError(403,"The household owner can change the primary budget.");
      if(!row?.envelope||(!row.migrated_at&&input.enabled)) throw new ApiError(409,"Migrate the shared standard budget before making it primary.");
      if(input.enabled&&!row.primary_enabled&&row.migration_source_proof!==sha256(JSON.stringify(ledgerSource(loaded,true)))) {
        throw new ApiError(409,"The standard budget changed after migration. Review and migrate it again before switching Home.");
      }
      await db.query("UPDATE encrypted_shared_ledgers SET primary_enabled=$3 WHERE household_id=$1 AND space_id=$2",[...ids,input.enabled]);
      return {spaceId:ids[1],enabled:input.enabled,migrated:!!row.migrated_at};
    }));
  });
  app.get(helperManagement,async(c)=>c.json(await db.tx(async()=>{
    const {ids,member}=await sharedState(c);
    if(member.role!=="owner") throw new ApiError(403,"The household owner manages bank sync devices.");
    return db.query(`SELECT id,label,created_at,expires_at FROM encrypted_bank_devices
      WHERE household_id=$1 AND space_id=$2 AND revoked_at IS NULL AND expires_at>$3 ORDER BY created_at DESC LIMIT 12`,
      [...ids,nowIso()]);
  })));
  app.post(helperManagement,bodyLimit({maxSize:1024}),async(c)=>{
    const input=z.discriminatedUnion("action",[
      z.object({action:z.literal("create"),label}).strict(),
      z.object({action:z.literal("revoke"),deviceId}).strict(),
    ]).parse(await c.req.json());
    return c.json(await db.tx(async()=>{
      const {ids,member,row,key}=await sharedState(c);
      if(member.role!=="owner") throw new ApiError(403,"The household owner manages bank sync devices.");
      limit(`encrypted-bank-device:${key[0]}`,20);
      if(input.action==="revoke") {
        await db.query(`UPDATE encrypted_bank_devices SET revoked_at=$1
          WHERE household_id=$2 AND space_id=$3 AND id=$4 AND revoked_at IS NULL`,[nowIso(),...ids,input.deviceId]);
        return {revoked:true};
      }
      if(!row?.envelope) throw new ApiError(409,"Create and sync an encrypted budget first.");
      const at=nowIso(),sessionId=await activeSession(c,key[0]);
      const [count]=await db.query<{count:number}>(`SELECT count(*)::int AS count FROM encrypted_bank_devices
        WHERE household_id=$1 AND space_id=$2 AND revoked_at IS NULL AND expires_at>$3`,[...ids,at]);
      if(count.count>=12) throw new ApiError(409,"Revoke an unused bank sync device before adding another.");
      const token=randomToken(),expiresAt=new Date(Date.parse(at)+30*86400000).toISOString();
      await db.query(`INSERT INTO encrypted_bank_devices(id,token_hash,user_id,household_id,space_id,session_id,label,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id(),sha256(token),...key,sessionId,input.label,at,expiresAt]);
      return {token,expiresAt};
    }));
  });
  async function bankDeviceLedger(c:Context) {
    c.header("Cache-Control","no-store");
    const value=(c.req.header("authorization")??"").match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if(!value) throw new ApiError(401,"Use the encrypted bank sync device token.");
    const hash=sha256(value),at=nowIso();
    const [scope]=await db.query<{household_id:string}>("SELECT household_id FROM encrypted_bank_devices WHERE token_hash=$1",[hash]);
    if(!scope) throw new ApiError(401,"This bank sync device is unavailable.");
    await lockHousehold(db,scope.household_id);
    const [row]=await db.query<{household_id:string;space_id:string;version:number;envelope:string;updated_at:string}>(`
      SELECT a.household_id,a.space_id,l.version,l.envelope,l.updated_at FROM encrypted_bank_devices a
      JOIN encrypted_vault_devices d ON d.user_id=a.user_id AND d.household_id=a.household_id AND
        d.space_id=a.space_id AND d.session_id=a.session_id AND d.approved_at IS NOT NULL AND d.revoked_at IS NULL
      JOIN sessions s ON s.id=a.session_id AND s.user_id=a.user_id AND s.revoked_at IS NULL AND s.expires_at>$2
      JOIN memberships m ON m.household_id=a.household_id AND m.user_id=a.user_id AND m.role='owner'
      JOIN users u ON u.id=a.user_id AND u.deleted_at IS NULL AND u.privacy_mode=0
      JOIN encrypted_shared_ledgers l ON l.household_id=a.household_id AND l.space_id=a.space_id AND l.envelope IS NOT NULL
      WHERE a.token_hash=$1 AND a.revoked_at IS NULL AND a.expires_at>$2`,[hash,at]);
    if(!row) throw new ApiError(401,"This bank sync device is unavailable.");
    limit(`encrypted-bank-sync:${hash}`,120);
    return row;
  }
  app.get(helperSync,async(c)=>c.json(await db.tx(async()=>{
    const row=await bankDeviceLedger(c);
    return {version:row.version,envelope:JSON.parse(row.envelope),updatedAt:row.updated_at};
  })));
  app.put(helperSync,bodyLimit({maxSize:920000}),async(c)=>{
    const input=z.object({version:sharedVersion,envelope:sharedEnvelope}).strict().parse(await c.req.json());
    return c.json(await db.tx(async()=>{
      const row=await bankDeviceLedger(c);
      if(input.envelope.owner!==row.household_id||input.envelope.space!==row.space_id) {
        throw new ApiError(400,"This encrypted budget belongs to a different device scope.");
      }
      if(input.version!==row.version) throw new ApiError(409,"The encrypted budget changed. Refresh the current version.");
      await db.query(`UPDATE encrypted_shared_ledgers SET version=$3,envelope=$4,updated_at=$5
        WHERE household_id=$1 AND space_id=$2`,[row.household_id,row.space_id,row.version+1,JSON.stringify(input.envelope),nowIso()]);
      return {version:row.version+1};
    }));
  });
  app.put(sharedRoute,bodyLimit({maxSize:920000}),async(c)=>{
    const input=z.object({version:sharedVersion,envelope:sharedEnvelope.nullable(),rotate:z.boolean().default(false),
      sourceProof:z.string().regex(/^[0-9a-f]{64}$/).optional()}).strict().parse(await c.req.json());
    return c.json(await db.tx(async()=>{
      const {ids,row,member,loaded}=await sharedState(c);
      assertWrite(member);
      if((!row?.envelope||!input.envelope||input.rotate)&&member.role!=="owner") throw new ApiError(403,"The household owner manages the shared ledger and its key.");
      if(input.envelope&&(input.envelope.owner!==ids[0]||input.envelope.space!==ids[1])) {
        throw new ApiError(400,"The encrypted ledger belongs to a different household or space.");
      }
      if((row?.version??0)!==input.version) throw new ApiError(409,"The encrypted ledger changed. Sync again to review edits.");
      if(input.sourceProof&&(member.role!=="owner"||!input.envelope||
        input.sourceProof!==sha256(JSON.stringify(ledgerSource(loaded,true))))) {
        throw new ApiError(409,"The eligible transactions changed. Review the shared copy again.");
      }
      const [stored]=await db.query<{version:number}>(`INSERT INTO encrypted_shared_ledgers(household_id,space_id,version,envelope,updated_at)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(household_id,space_id) DO UPDATE SET version=EXCLUDED.version,
        envelope=EXCLUDED.envelope,updated_at=EXCLUDED.updated_at RETURNING version`,
        [...ids,input.version+1,input.envelope?JSON.stringify(input.envelope):null,nowIso()]);
      if(input.sourceProof||!input.envelope) {
        await db.query(`UPDATE encrypted_shared_ledgers SET migrated_at=$3,migration_source_proof=$4,
          primary_enabled=CASE WHEN $3::text IS NULL THEN false ELSE primary_enabled END WHERE household_id=$1 AND space_id=$2`,
          [...ids,input.sourceProof?nowIso():null,input.sourceProof??null]);
      }
      if(input.rotate||!input.envelope) await db.query(`UPDATE encrypted_bank_devices SET revoked_at=$3
        WHERE household_id=$1 AND space_id=$2 AND revoked_at IS NULL`,[...ids,nowIso()]);
      return stored;
    }));
  });
  for (const [path,table,ledger] of [[route,"encrypted_workspace_vaults",false],[ledgerRoute,"encrypted_ledger_copies",true]] as const) {
    const payload=ledger?sharedEnvelope:envelope;
    app.get(path,async(c)=>c.json(await db.tx(async()=>{
      const {key}=await authorizeCloud(c,ledger);
      const [row]=await db.query<{version:number;envelope:string|null;updated_at:string}>(
        `SELECT version,envelope,updated_at FROM ${table} WHERE ${keyWhere}`,key);
      return {version:row?.version??0,envelope:row?.envelope?JSON.parse(row.envelope):null,updatedAt:row?.updated_at??null};
    })));
    app.put(path,bodyLimit({maxSize:920000}),async(c)=>{
      const body=z.object({version:z.number().int().min(0).max(2147483646),envelope:payload.nullable()}).parse(await c.req.json());
      return c.json(await db.tx(async()=>{
        const {key,owner,loaded}=await authorizeCloud(c,ledger);
        if(body.envelope&&(body.envelope.owner!==owner||body.envelope.space!==loaded.spaceId)) {
          throw new ApiError(400,"This encrypted copy belongs to another budget space or user.");
        }
        const [prior]=await db.query<{version:number}>(`SELECT version FROM ${table} WHERE ${keyWhere}`,key);
        if((prior?.version??0)!==body.version) throw new ApiError(409,"The cloud copy changed on another device. Load its current version before saving.");
        const [stored]=await db.query<{version:number}>(`INSERT INTO ${table}(user_id,household_id,space_id,version,envelope,updated_at)
          VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,household_id,space_id) DO UPDATE SET version=EXCLUDED.version,envelope=EXCLUDED.envelope,
          updated_at=EXCLUDED.updated_at RETURNING version`,[...key,body.version+1,body.envelope?JSON.stringify(body.envelope):null,nowIso()]);
        return stored;
      }));
    });
  }
}

function ledgerSource({input,spaceId,budget,accounts:storedAccounts}:Loaded,sharedOnly=false) {
  const shared=sharedOnly?new Set(storedAccounts.filter((account)=>account.visibility==="shared").map((account)=>account.id)):null;
  const accounts=input.accounts.filter((account)=>account.spaceId===spaceId&&!account.hidden&&(!shared||shared.has(account.id)))
    .sort((left,right)=>left.id.localeCompare(right.id));
  const visible=new Set(accounts.map((account)=>account.id));
  const names=new Map(input.buckets.filter((bucket)=>!bucket.hidden).map((bucket)=>[bucket.id,bucket.name]));
  const entries=input.transactions.filter((entry)=>sharedOnly
    ? visible.has(entry.accountId)&&(!entry.counterAccountId||visible.has(entry.counterAccountId))&&
      (!entry.businessSpaceId||entry.businessSpaceId===spaceId)
    : visible.has(entry.accountId)||visible.has(entry.counterAccountId??""))
    .sort((left,right)=>right.date.localeCompare(left.date)||right.id.localeCompare(left.id));
  const categories=input.buckets.filter(bucket=>bucket.kind==="expense"&&!bucket.hidden&&!bucket.systemRole)
    .sort((a,b)=>a.id.localeCompare(b.id));
  const categoryIds=new Set(categories.map(category=>category.id));
  const allocations=new Map<string,{id:string;kind:"assignment";categoryId:string;month:string;amountMinor:number}>();
  if(sharedOnly) for(const row of input.assignments) {
    if(!categoryIds.has(row.bucketId)) continue;
    const id=`${row.bucketId}-${row.periodKey}`;
    const previous=allocations.get(id)?.amountMinor??0;
    allocations.set(id,{id,kind:"assignment",categoryId:row.bucketId,month:row.periodKey,amountMinor:previous+row.amountMinor});
  }
  const base={asOf:input.asOf,currency:input.currency,totalEntries:entries.length,
    accounts:accounts.map(({id,name,currency})=>({id,name,currency})),
    envelopes:sharedOnly?[]:budget.buckets.filter(({bucketId})=>names.has(bucketId)).sort((left,right)=>left.bucketId.localeCompare(right.bucketId))
      .map(({bucketId,availableMinor})=>({name:names.get(bucketId),availableMinor})),
    entries:(sharedOnly?entries:entries.slice(0,1000)).map((entry)=>{const {id,date,payee,amountMinor,currency,accountId,counterAccountId,type,bankStatus}=entry;return {
      id,date,payee:visible.has(accountId)?payee:"Transfer",amountMinor,currency,accountId:visible.has(accountId)?accountId:null,
      counterAccountId:visible.has(counterAccountId??"")?counterAccountId:null,type,bankStatus,
      ...(sharedOnly?{
        notes:entry.notes,tags:entry.tags,excludeFromReports:entry.excludeFromReports,sourceId:entry.providerTransactionId,
        splits:entry.splits.filter(split=>!split.businessSpaceId||split.businessSpaceId===spaceId).map(split=>({
          categoryId:split.bucketId&&categoryIds.has(split.bucketId)?split.bucketId:undefined,amountMinor:split.amountMinor,role:split.role,
        })),
      }:{}),
    };}),
  };
  if(!sharedOnly) return base;
  const items=[...categories.map(({id,name})=>({id,kind:"category" as const,name})),...allocations.values()]
    .sort((a,b)=>a.id.localeCompare(b.id));
  return {...base,budgetEdits:Object.fromEntries(items.map(entry=>[`${entry.kind}:${entry.id}`,{revision:"migration",entry}]))};
}
