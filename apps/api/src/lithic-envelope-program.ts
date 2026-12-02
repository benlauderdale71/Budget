import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, canWrite, loadSpace, lockHousehold, type Actor } from "./finance.js";

export type LithicMode = "sandbox" | "production";
type Access = { me: Actor; hid: string; state: Awaited<ReturnType<typeof loadSpace>> };
type CardRow = { user_id:string; household_id:string; space_id:string; issuer_account:string; issue_token:string;
  card_token:string|null; bucket_id:string; max_minor:number; terms_url:string; terms_revision:string; created_at:string };
type FundingRow = { token:string; amount_minor:number; status:string; created_at:string; issuer_updated_at:string|null;
  financial_account:string; bank_account:string; submitted_at:string|null };
const path = "/api/households/:hid/envelope-issuing/program";
const uuid=z.string().uuid();
const eligibility=z.object({owner:uuid,household:uuid,space:uuid,account:uuid,financial:uuid,bank:uuid,
  last4:z.string().regex(/^\d{4}$/),maxPurchase:z.number().int().min(100).max(1_000_000),maxLoad:z.number().int().min(100).max(1_000_000)});
const enrollments=z.array(eligibility).max(1000).refine((rows)=>new Set(rows.map((r)=>r.account)).size===rows.length&&
  new Set(rows.map((r)=>[r.owner,r.household,r.space].join(":"))).size===rows.length);
const cardWhere="mode=$1 AND user_id=$2 AND household_id=$3 AND space_id=$4";
const endOfRetryWindow=29*86_400_000;
const transfers=z.object({token:uuid,financial_account_token:uuid,external_bank_account_token:uuid,category:z.literal("ACH"),
  direction:z.literal("DEBIT"),source:z.literal("CUSTOMER"),currency:z.literal("USD"),method:z.literal("ACH_NEXT_DAY"),
  updated:z.iso.datetime({offset:true}),status:z.enum(["PENDING","SETTLED","DECLINED","REVERSED","CANCELED","RETURNED"]),
  pending_amount:z.number().int(),settled_amount:z.number().int()});
export const lithicOrigin=(mode:LithicMode)=>mode==="sandbox"?"https://sandbox.lithic.com":"https://api.lithic.com";

function httpsUrl(value:string|undefined,originOnly=false) {
  if(!value) return null;
  try {
    const url=new URL(value);
    if(url.protocol!=="https:"||url.username||url.password||url.hash||
      (originOnly&&(url.pathname!=="/"||url.search))) return null;
    return originOnly?url.origin:url.href;
  } catch {return null;}
}

export function lithicEnrollment(mode:LithicMode,owner:string,household:string,space:string) {
  const suffix=mode==="sandbox"?"SANDBOX":"PRODUCTION";
  const termsUrl=httpsUrl(process.env[`BUDGETCENTS_LITHIC_${suffix}_TERMS_URL`]);
  const termsRevision=process.env[`BUDGETCENTS_LITHIC_${suffix}_TERMS_REVISION`]?.trim();
  if(!termsUrl||!termsRevision||termsRevision.length>80) return null;
  try {
    const entries=enrollments.parse(JSON.parse(process.env[`BUDGETCENTS_LITHIC_${suffix}_ENROLLMENTS`]??"[]"));
    const entry=entries.find((row)=>row.owner===owner&&row.household===household&&row.space===space);
    return entry?{...entry,termsUrl,termsRevision}:null;
  } catch { return null; }
}

async function provider(mode:LithicMode,key:string,endpoint:string,body?:object,requestId?:string,missingOkay=false):Promise<unknown> {
  let reply:Response;
  try {
    reply=await fetch(new URL(endpoint,lithicOrigin(mode)),{
      method:body?"POST":"GET",redirect:"error",signal:AbortSignal.timeout(6500),
      headers:{Authorization:key,Accept:"application/json",...(body?{"Content-Type":"application/json"}:{}),
        ...(requestId?{"Idempotency-Key":requestId}:{})},body:body?JSON.stringify(body):undefined,
    });
  } catch { throw new ApiError(502,"The issuer could not confirm the request. Check or retry the saved request."); }
  if(!reply.ok) {
    await reply.body?.cancel().catch(()=>{});
    if(missingOkay&&reply.status===404) return null;
    throw new ApiError(502,"The issuer could not confirm the request. Check or retry the saved request.");
  }
  return reply.json().catch(()=>{throw new ApiError(502,"The issuer did not return a usable response.");});
}

export async function findLithicManagedCard(db:Database,mode:LithicMode,token:string) {
  const [row]=await db.query<CardRow>("SELECT * FROM lithic_envelope_cards WHERE mode=$1 AND card_token=$2",[mode,token]);
  return row;
}

export async function scopedLithicManagedCard(db:Database,mode:LithicMode,{me,hid,state}:Access) {
  const [row]=await db.query<CardRow>(`SELECT * FROM lithic_envelope_cards WHERE ${cardWhere}`,[mode,me.id,hid,state.spaceId]);
  return row;
}

export function managedBinding(row:CardRow|undefined) {
  if(!row?.card_token) return undefined;
  return {card:row.card_token,owner:row.user_id,household:row.household_id,space:row.space_id,bucket:row.bucket_id,
    label:"Virtual envelope debit card",maxMinor:row.max_minor};
}

function fundingView(row:FundingRow) {
  return {id:row.token,amountMinor:row.amount_minor,status:row.status,createdAt:row.created_at,
    canCancel:row.status==="UNCONFIRMED"&&!row.submitted_at};
}

export function mountLithicEnvelopeProgram(app:Hono,db:Database,access:(c:Context)=>Promise<Access>,
  configuration:()=>{mode:LithicMode;key:string}|null,limit:(key:string,max:number)=>void) {
  async function program(c:Context) {
    const scope=await access(c),cfg=configuration();
    if(!cfg) throw new ApiError(404,"Envelope card enrollment is unavailable.");
    const {me,hid,state}=scope;
    const enrolled=lithicEnrollment(cfg.mode,me.id,hid,state.spaceId);
    const card=await scopedLithicManagedCard(db,cfg.mode,scope);
    const ids=[cfg.mode,me.id,hid,state.spaceId];
    if(state.member.currency!=="USD"||!enrolled||(card&&card.issuer_account!==enrolled.account)) {
      throw new ApiError(404,"Envelope card enrollment is unavailable in this space.");
    }
    return {...scope,...cfg,enrolled,card,ids};
  }
  async function funds(ids:string[],token:string) {
    const [row]=await db.query<FundingRow>(`SELECT * FROM lithic_envelope_funding WHERE ${cardWhere} AND token=$5`,[...ids,token]);
    if(!row) throw new ApiError(404,"Funding request unavailable.");
    return row;
  }
  function eligibleBuckets(state:Access["state"]) {
    return state.input.buckets.filter((row)=>row.kind==="expense"&&!row.hidden&&!row.archived);
  }
  async function checkFinancialAccount(p:Awaited<ReturnType<typeof program>>) {
    const accounts=z.object({data:z.array(z.object({token:uuid,account_token:uuid,type:z.string(),status:z.string(),
      credit_configuration:z.unknown()}))}).safeParse(await provider(p.mode,p.key,
      `/v1/financial_accounts?account_token=${p.enrolled.account}`));
    if(!accounts.success||!accounts.data.data.some((account)=>account.token===p.enrolled.financial&&
      account.account_token===p.enrolled.account&&account.type==="ISSUING"&&account.status==="OPEN"&&account.credit_configuration==null)) {
      throw new ApiError(409,"The issuer could not confirm the active prepaid financial account.");
    }
  }
  async function submitFunding(c:Context,allowSubmission:boolean) {
    const p=await program(c),token=uuid.parse(c.req.param("token"));
    const row=await funds(p.ids,token);
    limit(`lithic-funding-refresh:${p.me.id}`,45);
    const endpoint=`/v1/payments/${token}`;
    const lookup=await provider(p.mode,p.key,endpoint,undefined,undefined,true);
    if(lookup===null&&!allowSubmission) return fundingView(row);
    let data=lookup;
    if(data===null) {
      assertWrite(p.state.member);
      if(row.status!=="UNCONFIRMED"||row.bank_account!==p.enrolled.bank||row.financial_account!==p.enrolled.financial||
        row.amount_minor>p.enrolled.maxLoad||
        Date.now()-Date.parse(row.created_at)>endOfRetryWindow) throw new ApiError(409,"This request requires review with the issuer.");
      await checkFinancialAccount(p);
      const bank=z.object({token:uuid,account_token:uuid,last_four:z.string(),currency:z.literal("USD"),
        state:z.literal("ENABLED"),verification_state:z.literal("ENABLED")}).safeParse(
        await provider(p.mode,p.key,`/v1/external_bank_accounts/${row.bank_account}`));
      if(!bank.success||bank.data.token!==row.bank_account||bank.data.account_token!==p.enrolled.account||bank.data.last_four!==p.enrolled.last4) {
        throw new ApiError(409,"The issuer could not verify the approved funding account.");
      }
      const claimed=await db.tx(async()=>{
        await lockHousehold(db,p.hid);
        assertWrite((await access(c)).state.member);
        const [result]=await db.query(`UPDATE lithic_envelope_funding SET submitted_at=COALESCE(submitted_at,$6)
          WHERE ${cardWhere} AND token=$5 AND status='UNCONFIRMED' RETURNING token`,[...p.ids,token,nowIso()]);
        return result;
      });
      if(!claimed) return fundingView(await funds(p.ids,token));
      data=await provider(p.mode,p.key,"/v1/payments",{token,amount:row.amount_minor,type:"COLLECTION",method:"ACH_NEXT_DAY",
        method_attributes:{sec_code:"WEB"},financial_account_token:row.financial_account,external_bank_account_token:row.bank_account},token);
    }
    const parsed=transfers.safeParse(data);
    if(!parsed.success||parsed.data.token!==token||parsed.data.financial_account_token!==row.financial_account||
      parsed.data.external_bank_account_token!==row.bank_account||
      (parsed.data.status==="SETTLED"&&parsed.data.settled_amount!==row.amount_minor)||
      (parsed.data.status==="PENDING"&&parsed.data.pending_amount+parsed.data.settled_amount!==row.amount_minor)) {
      throw new ApiError(502,"The issuer returned a funding record that could not be matched.");
    }
    await db.query(`UPDATE lithic_envelope_funding SET status=$6,issuer_updated_at=$7 WHERE ${cardWhere} AND token=$5
      AND (issuer_updated_at IS NULL OR issuer_updated_at<$7)`,[...p.ids,token,parsed.data.status,new Date(parsed.data.updated).toISOString()]);
    return fundingView(await funds(p.ids,token));
  }

  app.get(path,async(c)=>{
    const p=await program(c);
    const funding=await db.query<FundingRow>(`SELECT * FROM lithic_envelope_funding WHERE ${cardWhere}
      ORDER BY created_at DESC,token DESC LIMIT 25`,p.ids);
    return c.json({termsUrl:p.enrolled.termsUrl,termsRevision:p.enrolled.termsRevision,bankLast4:p.enrolled.last4,maxLoad:p.enrolled.maxLoad,
      maxPurchase:p.enrolled.maxPurchase,canWrite:canWrite(p.state.member.role),
      card:p.card?{bucket:p.card.bucket_id,issued:!!p.card.card_token}:null,
      buckets:eligibleBuckets(p.state).map(({id,name})=>({id,name})),funding:funding.map(fundingView)});
  });

  app.post(`${path}/issue`,bodyLimit({maxSize:1024}),async(c)=>{
    const p=await program(c);
    assertWrite(p.state.member);
    limit(`lithic-card-issue:${p.me.id}`,10);
    const input=z.object({bucket:uuid,termsRevision:z.string().max(80),accepted:z.literal(true)}).strict().parse(await c.req.json());
    if(input.termsRevision!==p.enrolled.termsRevision) throw new ApiError(409,"Review the current cardholder terms.");
    const saved=await db.tx(async()=>{
      await lockHousehold(db,p.hid);
      const scope=await access(c);
      assertWrite(scope.state.member);
      if(!eligibleBuckets(scope.state).some(({id})=>id===input.bucket)) throw new ApiError(409,"Choose an active spending envelope.");
      const [verified]=await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL",[p.me.id]);
      if(!verified) throw new ApiError(403,"Verify your email before requesting an envelope card.");
      await db.query(`INSERT INTO lithic_envelope_cards(mode,user_id,household_id,space_id,issuer_account,issue_token,bucket_id,max_minor,terms_url,terms_revision,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
        [...p.ids,p.enrolled.account,randomUUID(),input.bucket,p.enrolled.maxPurchase,p.enrolled.termsUrl,p.enrolled.termsRevision,nowIso()]);
      const row=await scopedLithicManagedCard(db,p.mode,scope);
      if(!row||row.bucket_id!==input.bucket||row.issuer_account!==p.enrolled.account||
        row.terms_revision!==p.enrolled.termsRevision||row.terms_url!==p.enrolled.termsUrl) {
        throw new ApiError(409,"The issuer enrollment or saved card request has changed.");
      }
      return row;
    });
    if(saved.card_token) return c.json({issued:true});
    if(Date.now()-Date.parse(saved.created_at)>endOfRetryWindow) throw new ApiError(409,"The saved issuance request requires issuer review.");
    await checkFinancialAccount(p);
    const response=z.object({token:uuid,account_token:uuid,state:z.literal("PAUSED"),type:z.literal("VIRTUAL")}).safeParse(
      await provider(p.mode,p.key,"/v1/cards",{account_token:saved.issuer_account,type:"VIRTUAL",state:"PAUSED",
        spend_limit:saved.max_minor,spend_limit_duration:"TRANSACTION"},saved.issue_token));
    if(!response.success||response.data.account_token!==saved.issuer_account) throw new ApiError(502,"The issuer could not confirm a paused virtual card.");
    const [issued]=await db.query(`UPDATE lithic_envelope_cards SET card_token=$5 WHERE ${cardWhere}
      AND (card_token IS NULL OR card_token=$5) RETURNING card_token`,[...p.ids,response.data.token]);
    if(!issued) throw new ApiError(409,"The issued card changed. Refresh before continuing.");
    return c.json({issued:true});
  });

  app.post(`${path}/funding`,bodyLimit({maxSize:1024}),async(c)=>{
    const p=await program(c);
    assertWrite(p.state.member);
    limit(`lithic-funding-create:${p.me.id}`,12);
    const input=z.object({token:uuid,amountMinor:z.number().int().min(100).max(1_000_000),
      bankLast4:z.string().regex(/^\d{4}$/),confirmed:z.literal(true)}).strict().parse(await c.req.json());
    if(!p.card?.card_token||input.amountMinor>p.enrolled.maxLoad||input.bankLast4!==p.enrolled.last4) {
      throw new ApiError(409,"Review the current funding source and limit.");
    }
    const row=await db.tx(async()=>{
      await lockHousehold(db,p.hid);
      assertWrite((await access(c)).state.member);
      const [saved]=await db.query<FundingRow>(`SELECT * FROM lithic_envelope_funding WHERE ${cardWhere} AND token=$5`,[...p.ids,input.token]);
      if(saved) {
        if(saved.amount_minor!==input.amountMinor||saved.bank_account!==p.enrolled.bank) throw new ApiError(409,"This request has different funding instructions.");
        return saved;
      }
      const [open]=await db.query(`SELECT 1 FROM lithic_envelope_funding WHERE ${cardWhere} AND status IN ('UNCONFIRMED','PENDING')`,p.ids);
      if(open) throw new ApiError(409,"Review the existing funding request before starting another.");
      await db.query(`INSERT INTO lithic_envelope_funding(mode,user_id,household_id,space_id,token,amount_minor,bank_account,financial_account,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
        [...p.ids,input.token,input.amountMinor,p.enrolled.bank,p.enrolled.financial,nowIso()]);
      return funds(p.ids,input.token);
    });
    return c.json(fundingView(row),201);
  });
  app.post(`${path}/funding/:token/submit`,async(c)=>c.json(await submitFunding(c,true)));
  app.get(`${path}/funding/:token`,async(c)=>c.json(await submitFunding(c,false)));
  app.post(`${path}/funding/:token/cancel`,async(c)=>{
    const p=await program(c),token=uuid.parse(c.req.param("token"));
    assertWrite(p.state.member);
    limit(`lithic-funding-cancel:${p.me.id}`,12);
    await db.tx(async()=>{
      await lockHousehold(db,p.hid);
      assertWrite((await access(c)).state.member);
      const [row]=await db.query(`UPDATE lithic_envelope_funding SET status='CANCELED' WHERE ${cardWhere}
        AND token=$5 AND status='UNCONFIRMED' AND submitted_at IS NULL RETURNING token`,[...p.ids,token]);
      if(!row) throw new ApiError(409,"Check the issuer's status for this funding request.");
    });
    return c.json(fundingView(await funds(p.ids,token)));
  });

  app.get(`${path}/balance`,async(c)=>{
    const p=await program(c);
    if(!p.card?.card_token) throw new ApiError(404,"Issue an envelope card to check its funded balance.");
    limit(`lithic-funding-balance:${p.me.id}`,35);
    const result=z.object({data:z.array(z.object({financial_account_token:uuid,financial_account_type:z.string(),
      available_amount:z.number().int(),pending_amount:z.number().int(),currency:z.string()}))}).safeParse(
      await provider(p.mode,p.key,`/v1/financial_accounts/${p.enrolled.financial}/balances`));
    const balance=result.success?result.data.data.find((row)=>row.financial_account_token===p.enrolled.financial&&
      row.financial_account_type==="ISSUING"&&row.currency==="USD"):undefined;
    if(!balance) throw new ApiError(502,"The issuer did not confirm the USD card balance.");
    return c.json({availableMinor:balance.available_amount,pendingMinor:balance.pending_amount});
  });
  app.post(`${path}/details`,async(c)=>{
    const p=await program(c),origin=httpsUrl(process.env.BUDGETCENTS_PUBLIC_URL,true);
    if(!p.card?.card_token||!origin) throw new ApiError(404,"Issuer card details are unavailable.");
    limit(`lithic-card-details:${p.me.id}`,12);
    const expiration=Math.floor(Date.now()/1000)+120;
    const parsed=z.object({session:z.string().min(20).max(4000)}).safeParse(await provider(p.mode,p.key,
      `/v1/cards/${p.card.card_token}/embed`,{type:"CARD_EMBED",target_origin:origin,expiration}));
    if(!parsed.success) throw new ApiError(502,"The issuer did not open a card details session.");
    return c.json({session:parsed.data.session,expiresAt:expiration,origin:lithicOrigin(p.mode)});
  });
}
