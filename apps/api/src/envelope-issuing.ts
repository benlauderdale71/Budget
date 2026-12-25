import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays } from "@budgetcents/domain";
import { nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, canWrite, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { findLithicManagedCard, lithicEnrollment, lithicOrigin, managedBinding, mountLithicEnvelopeProgram,
  scopedLithicManagedCard, type LithicMode } from "./lithic-envelope-program.js";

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
type CardMode = LithicMode;
const issuerCard = z.object({
  token:z.string().uuid(),
  state:z.enum(["OPEN","PAUSED","CLOSED","PENDING_ACTIVATION","PENDING_FULFILLMENT"]),
});
const cardAction = z.object({state:z.enum(["PAUSED","OPEN"]),confirmed:z.literal(true)}).strict();
const cardHandle = (mode:CardMode,card:Binding)=>sha256(JSON.stringify([mode,card.owner,card.household,card.space,card.card]));

function cardManagementKey(mode:CardMode) {
  const key=(mode==="sandbox"?process.env.BUDGETCENTS_LITHIC_SANDBOX_CARD_KEY:process.env.BUDGETCENTS_LITHIC_PRODUCTION_CARD_KEY)?.trim();
  return key||null;
}

async function issuerCardState(mode:CardMode,key:string,token:string,state?:z.infer<typeof cardAction>["state"]) {
  const origin=lithicOrigin(mode);
  let response:Response;
  try {
    response=await fetch(new URL(`/v1/cards/${token}`,origin),{
      method:state?"PATCH":"GET",
      headers:{Authorization:key,Accept:"application/json",...(state?{"Content-Type":"application/json"}:{})},
      body:state?JSON.stringify({state}):undefined,redirect:"error",signal:AbortSignal.timeout(5500),
    });
  } catch {
    throw new ApiError(502,"The issuer did not confirm the current card status. Refresh the status before retrying.");
  }
  if(!response.ok) {
    await response.body?.cancel().catch(()=>{});
    throw new ApiError(502,"The issuer could not complete the card request. Refresh the status before retrying.");
  }
  const parsed=issuerCard.safeParse(await response.json().catch(()=>null));
  if(!parsed.success||parsed.data.token!==token||(state&&parsed.data.state!==state)) {
    throw new ApiError(502,"The issuer did not confirm the requested card status. Refresh the status before retrying.");
  }
  return parsed.data.state;
}
type Review = {
  token:string;card_key:string;household_id:string;space_id:string;user_id:string;bucket_id:string;requested_minor:number;
  approved:boolean|null;status:string|null;hold_minor:number;settlement_minor:number;updated_at:string|null;created_at:string;transaction_id:string|null;
};

function secret(value:string|undefined) {
  if(!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value??"")) return null;
  const key=Buffer.from(value!.slice(6),"base64");
  return key.length>=16?key:null;
}

export const cardProgramMode = () => config()?.mode ?? null;
function config():{mode:CardMode;authorization:Buffer;events:Buffer;cards:Binding[]}|null {
  const mode=process.env.BUDGETCENTS_LITHIC_MODE, authorization=secret(process.env.BUDGETCENTS_LITHIC_ASA_SECRET),
    events=secret(process.env.BUDGETCENTS_LITHIC_EVENTS_SECRET);
  if((mode!=="sandbox"&&mode!=="production") || !authorization || !events ||
    (mode==="production"&&process.env.BUDGETCENTS_LITHIC_CONSUMER_PROGRAM_APPROVED!=="true")) return null;
  const cards=z.array(binding).max(1000).refine((rows)=>new Set(rows.map(({card})=>card)).size===rows.length);
  try { return {mode,authorization,events,cards:cards.parse(JSON.parse(process.env.BUDGETCENTS_LITHIC_CARDS||"[]"))}; }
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
    const auth=parsed.data;
    const managed=await findLithicManagedCard(db,cfg.mode,auth.card.token);
    if(managed&&lithicEnrollment(cfg.mode,managed.user_id,managed.household_id,managed.space_id)?.account!==managed.issuer_account) return c.json(decline);
    const card=managedBinding(managed)??cfg.cards.find((row)=>row.card===auth.card.token);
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
    const event=parsed.data;
    const card=managedBinding(await findLithicManagedCard(db,cfg.mode,event.card_token))??cfg.cards.find((row)=>row.card===event.card_token);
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
  async function assignedCards(cfg:NonNullable<ReturnType<typeof config>>,scope:Awaited<ReturnType<typeof access>>) {
    const managed=managedBinding(await scopedLithicManagedCard(db,cfg.mode,scope));
    const cards=cfg.cards.filter((card)=>card.owner===scope.me.id&&card.household===scope.hid&&card.space===scope.state.spaceId&&card.card!==managed?.card);
    return managed?[managed,...cards]:cards;
  }
  async function cardAccess(c:Context) {
    const scope=await access(c),cfg=config();
    const handle=z.string().regex(/^[a-f0-9]{64}$/).parse(c.req.param("handle"));
    if(!cfg) throw new ApiError(404,"Card unavailable.");
    const card=(await assignedCards(cfg,scope)).find((row)=>cardHandle(cfg.mode,row)===handle);
    if(!card) throw new ApiError(404,"Card unavailable.");
    const key=cardManagementKey(cfg.mode);
    if(!key) throw new ApiError(503,"Issuer card controls are unavailable.");
    return {...scope,mode:cfg.mode,card,key};
  }
  mountLithicEnvelopeProgram(app,db,access,()=>{
    const cfg=config(),key=cfg&&cardManagementKey(cfg.mode);
    return cfg&&key?{mode:cfg.mode,key}:null;
  },limit);

  app.get(path,async(c)=>{
    const scope=await access(c),{me,hid,state}=scope,cfg=config();
    const mode=cfg?.mode??"production";
    const canManage=Boolean(cfg&&cardManagementKey(mode));
    const cards=cfg?(await assignedCards(cfg,scope)).map((card)=>({
      handle:cardHandle(mode,card),label:card.label,maxMinor:card.maxMinor,canManage,
    })):[];
    const rows=await db.query<Review&{linked:boolean}>(`SELECT r.*,EXISTS(${matchedTransaction}) AS linked FROM lithic_card_activity r
      WHERE mode=$1 AND household_id=$2 AND space_id=$3 AND user_id=$4 ORDER BY created_at DESC LIMIT 75`,
      [mode,hid,state.spaceId,me.id]);
    return c.json({mode:cfg?.mode??null,cards,program:canManage&&!!lithicEnrollment(mode,me.id,hid,state.spaceId),
      items:rows.map((row)=>({
      id:row.token,status:row.status??(row.approved?"PENDING":"DECLINED"),amountMinor:Number(row.requested_minor),
      settlementMinor:Number(row.settlement_minor),heldMinor:Number(row.hold_minor),date:row.created_at.slice(0,10),linked:row.linked,
      matches:cfg?.mode==="production"&&row.status==="SETTLED"&&row.settlement_minor<0&&!row.linked?candidates(state,row):[],
    }))});
  });
  app.get(`${path}/cards/:handle/state`,async(c)=>{
    const {me,mode,card,key}=await cardAccess(c);
    limit(`envelope-card-status:${me.id}`,45);
    return c.json({state:await issuerCardState(mode,key,card.card)});
  });
  app.put(`${path}/cards/:handle/state`,bodyLimit({maxSize:512}),async(c)=>{
    const input=cardAction.parse(await c.req.json());
    const {me,state,mode,card,key}=await cardAccess(c);
    assertWrite(state.member);
    limit(`envelope-card-state:${me.id}`,12);
    const managed=await findLithicManagedCard(db,mode,card.card);
    if(input.state==="OPEN"&&managed&&lithicEnrollment(mode,me.id,card.household,card.space)?.account!==managed.issuer_account) {
      throw new ApiError(409,"This issuer enrollment is unavailable.");
    }
    const current=await issuerCardState(mode,key,card.card);
    if(current!=="OPEN"&&current!=="PAUSED") throw new ApiError(409,"Only active or paused cards can change state here.");
    if(current===input.state) return c.json({state:current});
    try {
      return c.json({state:await issuerCardState(mode,key,card.card,input.state)});
    } catch(error) {
      if(!(error instanceof ApiError)||error.status!==502) throw error;
      // A dropped response can follow a successful issuer update. Read back once instead of sending another write.
      const verified=await issuerCardState(mode,key,card.card).catch(()=>null);
      if(verified===input.state) return c.json({state:verified});
      throw error;
    }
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
