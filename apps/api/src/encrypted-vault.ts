import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, loadSpace, lockHousehold, type Actor } from "./finance.js";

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
  const envelope = z.object({ format: z.literal(1), owner: z.string().uuid(), space: z.string().uuid(), iv: z.string().regex(/^[\w-]{16}$/),
    ciphertext: z.string().min(23).max(900000).regex(/^[\w-]+$/) });
  app.use(route, bodyLimit({ maxSize: 920000 }));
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
  async function checkCloud(c:Context,key:string[]) {
    if(await protection(key) && !approved(await currentDevice(key,await activeSession(c,key[0])))) {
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
    const {key,me}=await scope(c);
    if(me.privacyMode) throw new ApiError(403,"Show private records before managing vault devices.");
    const sessionId=await activeSession(c,me.id);
    if(!await protection(key)) return c.json({protected:false,current:"unrestricted",devices:[]});
    const own=await currentDevice(key,sessionId);
    if(!approved(own)) return c.json({protected:true,current:own?.revoked_at?"revoked":own?"pending":"unregistered",devices:[]});
    const devices=await db.query<Device>(`SELECT d.session_id,d.label,d.requested_at,d.approved_at,d.revoked_at FROM encrypted_vault_devices d
      JOIN sessions s ON s.id=d.session_id AND s.user_id=d.user_id AND s.revoked_at IS NULL AND s.expires_at>$4
      WHERE d.user_id=$1 AND d.household_id=$2 AND d.space_id=$3 AND d.revoked_at IS NULL ORDER BY d.requested_at DESC`,[...key,nowIso()]);
    return c.json({protected:true,current:"approved",devices:devices.map((row)=>({id:row.session_id,label:row.label,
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
  app.get(route, async (c) => {
    return c.json(await db.tx(async()=>{
      const {key,hid,me,loaded}=await scope(c);
      await lockHousehold(db,hid);
      await loadSpace(db,me,hid,loaded.spaceId);
      await checkCloud(c,key);
      const [row] = await db.query<{version:number;envelope:string|null;updated_at:string}>(
        `SELECT version,envelope,updated_at FROM encrypted_workspace_vaults WHERE ${keyWhere}`,key);
      return {version:row?.version??0,envelope:row?.envelope?JSON.parse(row.envelope):null,updatedAt:row?.updated_at??null};
    }));
  });
  app.put(route, async (c) => {
    const body = z.object({ version: z.number().int().min(0).max(2147483646), envelope: envelope.nullable() }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      const { hid, me, loaded, key } = await scope(c);
      await lockHousehold(db,hid);
      await loadSpace(db,me,hid,loaded.spaceId);
      await checkCloud(c,key);
      if (body.envelope && (body.envelope.owner !== me.id || body.envelope.space !== loaded.spaceId)) {
        throw new ApiError(400,"The encrypted vault belongs to another budget space or user.");
      }
      const [prior] = await db.query<{ version: number }>("SELECT version FROM encrypted_workspace_vaults WHERE user_id=$1 AND household_id=$2 AND space_id=$3",key);
      if ((prior?.version ?? 0) !== body.version) throw new ApiError(409,"The cloud vault changed on another device. Load its current version before saving.");
      const [stored] = await db.query<{ version: number }>(`INSERT INTO encrypted_workspace_vaults(user_id,household_id,space_id,version,envelope,updated_at)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,household_id,space_id) DO UPDATE SET version=EXCLUDED.version,envelope=EXCLUDED.envelope,
        updated_at=EXCLUDED.updated_at RETURNING version`, [...key,body.version+1,body.envelope ? JSON.stringify(body.envelope) : null,nowIso()]);
      return stored;
    }));
  });
}
