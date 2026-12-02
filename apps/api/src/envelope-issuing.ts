import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays } from "@budgetcents/domain";
import { nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, canWrite, loadSpace, lockHousehold, type Actor } from "./finance.js";

const path = "/api/households/:hid/envelope-issuing";
const integer = z.number().int().min(-1e9).max(1e9);
const usd = z.object({ amount:integer,currency:z.literal("USD") });
const binding = z.object({ card:z.string().uuid(),owner:z.string().uuid(),household:z.string().uuid(),space:z.string().uuid(),
  bucket:z.string().uuid(),label:z.string().trim().min(1).max(80),maxMinor:z.number().int().positive().max(1e6) });
const request = z.object({ event_type:z.literal("card_authorization.approval_request"),token:z.string().uuid(),card:z.object({token:z.string().uuid()}),
  status:z.enum(["AUTHORIZATION","FINANCIAL_AUTHORIZATION"]),cash_amount:z.literal(0),
  amounts:z.object({cardholder:usd,hold:usd}) });
const activity = z.object({event_type:z.literal("card_transaction.updated"),token:z.string().uuid(),card_token:z.string().uuid(),
  updated:z.iso.datetime(),status:z.enum(["DECLINED","EXPIRED","PENDING","SETTLED","VOIDED"]),
  amounts:z.object({hold:usd,settlement:usd}) });
type Binding = z.infer<typeof binding>;
type Review = {
  token:string;card_key:string;household_id:string;space_id:string;user_id:string;bucket_id:string;requested_minor:number;
  approved:boolean|null;status:string|null;hold_minor:number;settlement_minor:number;updated_at:string|null;created_at:string;transaction_id:string|null;
};

function secret(value:string|undefined) {
  if(!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value??"")) return null;
  const key=Buffer.from(value!.slice(6),"base64");
  return key.length>=16?key:null;
}

function config() {
  const mode=process.env.BUDGETCENTS_LITHIC_MODE, authorization=secret(process.env.BUDGETCENTS_LITHIC_ASA_SECRET),
    events=secret(process.env.BUDGETCENTS_LITHIC_EVENTS_SECRET);
  if((mode!=="sandbox"&&mode!=="production") || !authorization || !events ||
    (mode==="production"&&process.env.BUDGETCENTS_LITHIC_CONSUMER_PROGRAM_APPROVED!=="true")) return null;
  const cards=z.array(binding).min(1).max(1000).refine((rows)=>new Set(rows.map(({card})=>card)).size===rows.length);
  try { return {mode,authorization,events,cards:cards.parse(JSON.parse(process.env.BUDGETCENTS_LITHIC_CARDS??"[]"))}; }
  catch { return null; }
}

function signed(c:Context, body:Buffer, key:Buffer) {
  const ts=c.req.header("webhook-timestamp")??"", event=c.req.header("webhook-id")??"";
  if(!/^\d{10}$/.test(ts) || !/^[\w-]{1,128}$/.test(event) || Math.abs(Date.now()/1000-Number(ts))>300) return false;
  const digest=createHmac("sha256",key).update(`${event}.${ts}.`).update(body).digest();
  return (c.req.header("webhook-signature")??"").split(/\s+/).some((signature)=>{
    if(!/^v1,[A-Za-z0-9+/]{43}=$/.test(signature)) return false;
    return timingSafeEqual(digest,Buffer.from(signature.slice(3),"base64"));
  });
}

const safeParse=(body:Buffer):unknown=>{try {return JSON.parse(body.toString("utf8"));} catch {return null;}};
const scope=(card:Binding)=>[card.card,card.household,card.space,card.owner,card.bucket];
const decline={result:"INSUFFICIENT_FUNDS"};
const unavailable={result:"UNAUTHORIZED_MERCHANT"};
const matches=(row:Review,card:Binding)=>[row.card_key,row.household_id,row.space_id,row.user_id,row.bucket_id]
  .every((value,index)=>value===scope(card)[index]);
const matchedTransaction=`SELECT 1 FROM transactions t WHERE t.id=r.transaction_id AND t.household_id=r.household_id
  AND t.space_id=r.space_id AND t.currency='USD' AND t.bank_status='posted' AND t.type='expense'
  AND t.deleted=0 AND t.amount_minor=r.settlement_minor
  AND (SELECT COALESCE(sum(s.amount_minor),0) FROM splits s WHERE s.transaction_id=t.id AND s.bucket_id=r.bucket_id)=-r.settlement_minor`;

export function mountEnvelopeIssuing(app:Hono,db:Database,actor:(c:Context)=>Promise<Actor>,limit:(key:string,max:number)=>void) {
  app.post("/api/webhooks/lithic-authorization",bodyLimit({maxSize:65536}),async(c)=>{
    const start=Date.now(), cfg=config(), raw=Buffer.from(await c.req.arrayBuffer());
    if(!cfg || !signed(c,raw,cfg.authorization)) throw new ApiError(401,"Invalid card authorization signature.");
    const parsed=request.safeParse(safeParse(raw));
    if(!parsed.success) return c.json(unavailable);
    const auth=parsed.data, card=cfg.cards.find((row)=>row.card===auth.card.token);
    const amount=Math.max(Math.abs(auth.amounts.cardholder.amount),Math.abs(auth.amounts.hold.amount));
    if(!card || amount===0 || amount>card.maxMinor) return c.json(decline);
    return c.json(await db.tx(async()=>{
      await lockHousehold(db,card.household);
      const [prior]=await db.query<Review>("SELECT * FROM lithic_card_activity WHERE mode=$1 AND token=$2",[cfg.mode,auth.token]);
      if(prior) return prior.approved&&Number(prior.requested_minor)===amount&&matches(prior,card)?{result:"APPROVED"}:decline;
      const [user]=await db.query<{time_zone:string}>("SELECT time_zone FROM users WHERE id=$1 AND deleted_at IS NULL",[card.owner]);
      if(!user) return decline;
      const owner:Actor={id:card.owner,email:"",displayName:"",locale:"en-US",timeZone:user.time_zone,theme:"",privacyMode:false,aiEnabled:false,weekStart:0};
      const state=await loadSpace(db,owner,card.household,card.space).catch((error)=>{
        if(error instanceof ApiError) return null;
        throw error;
      });
      const bucket=state?.input.buckets.find(({id,hidden,archived})=>id===card.bucket&&!hidden&&!archived);
      const available=state?.budget.buckets.find(({bucketId})=>bucketId===card.bucket)?.availableMinor??0;
      if(!state || !bucket || !canWrite(state.member.role) || state.member.currency!=="USD") return decline;
      const [reserved]=await db.query<{minor:number|string}>(`SELECT COALESCE(sum(
        CASE WHEN r.status IS NULL AND r.approved THEN r.requested_minor
             WHEN r.status='PENDING' THEN r.hold_minor ELSE 0 END
        + CASE WHEN r.settlement_minor<0 AND NOT EXISTS(${matchedTransaction}) THEN -r.settlement_minor ELSE 0 END),0) AS minor
        FROM lithic_card_activity r WHERE mode=$1 AND household_id=$2 AND space_id=$3 AND bucket_id=$4`,
        [cfg.mode,card.household,card.space,card.bucket]);
      const approved=Date.now()-start<2400 && amount<=available-Number(reserved.minor);
      await db.query(`INSERT INTO lithic_card_activity(mode,token,card_key,household_id,space_id,user_id,bucket_id,
        requested_minor,approved,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [cfg.mode,auth.token,...scope(card),amount,approved,nowIso()]);
      return approved?{result:"APPROVED"}:decline;
    }));
  });

  app.post("/api/webhooks/lithic-card-events",bodyLimit({maxSize:250000}),async(c)=>{
    const cfg=config(), raw=Buffer.from(await c.req.arrayBuffer());
    if(!cfg || !signed(c,raw,cfg.events)) throw new ApiError(401,"Invalid card transaction signature.");
    const parsed=activity.safeParse(safeParse(raw));
    if(!parsed.success) throw new ApiError(400,"Unsupported card transaction payload.");
    const event=parsed.data,card=cfg.cards.find((row)=>row.card===event.card_token);
    if(!card) return c.json({received:true});
    await db.tx(async()=>{
      await lockHousehold(db,card.household);
      await db.query(`INSERT INTO lithic_card_activity AS r(mode,token,card_key,household_id,space_id,user_id,bucket_id,created_at,
        status,hold_minor,settlement_minor,updated_at)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$8
        WHERE EXISTS (SELECT 1 FROM buckets WHERE id=$7 AND household_id=$4 AND space_id=$5)
        ON CONFLICT(mode,token) DO UPDATE SET status=excluded.status, hold_minor=excluded.hold_minor,
          settlement_minor=excluded.settlement_minor,updated_at=excluded.updated_at
        WHERE (r.updated_at IS NULL OR r.updated_at<excluded.updated_at)
          AND (r.card_key,r.household_id,r.space_id,r.user_id,r.bucket_id)=
            (excluded.card_key,excluded.household_id,excluded.space_id,excluded.user_id,excluded.bucket_id)`,
        [cfg.mode,event.token,...scope(card),new Date(event.updated).toISOString(),event.status,
          Math.max(0,-event.amounts.hold.amount),event.amounts.settlement.amount]);
    });
    return c.json({received:true});
  });

  async function access(c:Context) {
    const me=await actor(c),hid=c.req.param("hid")!;
    if(me.privacyMode) throw new ApiError(403,"Show amounts to review envelope card activity.");
    c.header("Cache-Control","no-store");
    const state=await loadSpace(db,me,hid,c.req.query("spaceId"));
    return {me,hid,state};
  }

  app.get(path,async(c)=>{
    const {me,hid,state}=await access(c),cfg=config();
    const cards=cfg?.cards.filter((card)=>card.owner===me.id&&card.household===hid&&card.space===state.spaceId)??[];
    const mode=cfg?.mode??"production";
    const rows=await db.query<Review&{linked:boolean}>(`SELECT r.*,EXISTS(${matchedTransaction}) AS linked FROM lithic_card_activity r
      WHERE mode=$1 AND household_id=$2 AND space_id=$3 AND user_id=$4 ORDER BY created_at DESC LIMIT 75`,
      [mode,hid,state.spaceId,me.id]);
    return c.json({mode:cfg?.mode??null,cards:cards.map(({label,maxMinor})=>({label,maxMinor})),items:rows.map((row)=>({
      id:row.token,status:row.status??(row.approved?"PENDING":"DECLINED"),amountMinor:Number(row.requested_minor),
      settlementMinor:Number(row.settlement_minor),heldMinor:Number(row.hold_minor),date:row.created_at.slice(0,10),linked:row.linked,
      matches:cfg?.mode==="production"&&row.status==="SETTLED"&&row.settlement_minor<0&&!row.linked?candidates(state,row):[],
    }))});
  });

  app.post(`${path}/:token/match`,bodyLimit({maxSize:1024}),async(c)=>{
    const initial=await access(c), cfg=config(), token=z.string().uuid().parse(c.req.param("token"));
    const {transaction}=z.object({transaction:z.string().uuid(),confirmed:z.literal(true)}).parse(await c.req.json());
    limit(`envelope-card-match:${initial.me.id}`,30);
    if(cfg?.mode!=="production") throw new ApiError(409,"Ledger matching is available for live card settlements.");
    return c.json(await db.tx(async()=>{
      await lockHousehold(db,initial.hid);
      const {me,hid,state}=await access(c);
      assertWrite(state.member);
      const [row]=await db.query<Review>(`SELECT * FROM lithic_card_activity WHERE mode='production' AND token=$1
        AND household_id=$2 AND space_id=$3 AND user_id=$4 AND status='SETTLED' AND settlement_minor<0`,[token,hid,state.spaceId,me.id]);
      if(!row || !candidates(state,row).some(({id})=>id===transaction)) throw new ApiError(409,"Choose an eligible posted envelope expense.");
      const [used]=await db.query("SELECT 1 FROM lithic_card_activity WHERE mode='production' AND transaction_id=$1 AND token<>$2",[transaction,token]);
      if(used) throw new ApiError(409,"That expense is already matched to another card settlement.");
      await db.query("UPDATE lithic_card_activity SET transaction_id=$1 WHERE mode='production' AND token=$2",[transaction,token]);
      return {matched:true};
    }));
  });
}

function candidates(state:Awaited<ReturnType<typeof loadSpace>>,row:Review) {
  const date=(row.updated_at??row.created_at).slice(0,10), amount=-Number(row.settlement_minor);
  return state.input.transactions.filter((entry)=>entry.type==="expense"&&entry.bankStatus==="posted"&&entry.currency==="USD"&&
    entry.amountMinor===-amount&&entry.date>=addDays(date,-7)&&entry.date<=addDays(date,7)&&
    entry.splits.filter(({bucketId})=>bucketId===row.bucket_id).reduce((sum,{amountMinor})=>sum+amountMinor,0)===amount)
    .slice(0,20).map(({id,date,payee})=>({id,date,payee}));
}
