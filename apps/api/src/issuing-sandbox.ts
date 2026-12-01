import type { Context,Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError,canWrite,loadSpace,lockHousehold,type Actor } from "./finance.js";
import { validStripeSignature } from "./invoice-stripe.js";

const authorization = z.object({id:z.string().regex(/^iauth_[A-Za-z0-9]{1,100}$/),object:z.literal("issuing_authorization"),
  card:z.object({id:z.string().regex(/^ic_[A-Za-z0-9]{1,100}$/)}),
  pending_request:z.object({amount:z.number().int().positive().max(1e9),currency:z.literal("usd"),merchant_currency:z.literal("usd")})});
const rule = z.object({card:z.string().regex(/^ic_[A-Za-z0-9]{1,100}$/),label:z.string().min(1).max(80),household:z.string().uuid(),
  space:z.string().uuid(),owner:z.string().uuid(),bucket:z.string().uuid(),maxMinor:z.number().int().positive().max(1e6)});
function settings() {
  const secret=process.env.BUDGETCENTS_STRIPE_ISSUING_TEST_SECRET;
  if (!secret || !/^whsec_[A-Za-z0-9]{12,200}$/.test(secret)) return null;
  try {
    const rules=z.array(rule).max(1000).parse(JSON.parse(process.env.BUDGETCENTS_STRIPE_ISSUING_TEST_CARDS ?? "[]"));
    if (new Set(rules.map((item)=>item.card)).size!==rules.length) return null;
    return {secret,rules};
  } catch { return null; }
}

export function mountIssuingSandbox(app:Hono,db:Database,actor:(c:Context)=>Promise<Actor>) {
  const hook="/api/webhooks/issuing-sandbox";
  app.post(hook,bodyLimit({maxSize:50000}),async(c)=>{
    const cfg=settings(), raw=await c.req.text();
    if (!cfg || !validStripeSignature(raw,c.req.header("stripe-signature"),cfg.secret)) throw new ApiError(400,"Invalid authorization signature.");
    c.header("Stripe-Version","2025-03-31.basil");
    let event: unknown;
    try { event=JSON.parse(raw); } catch { return c.json({approved:false}); }
    const parsed=z.object({type:z.literal("issuing_authorization.request"),livemode:z.literal(false),data:z.object({object:authorization})}).safeParse(event);
    if(!parsed.success) return c.json({approved:false});
    const auth=parsed.data.data.object, policy=cfg.rules.find((item)=>item.card===auth.card.id);
    if(!policy) return c.json({approved:false});
    const start=Date.now();
    return c.json(await db.tx(async()=>{
      await lockHousehold(db,policy.household);
      const [prior]=await db.query<{approved:boolean;amount_minor:number;card_key:string;household_id:string;space_id:string;user_id:string;bucket_id:string}>(
        "SELECT * FROM issuer_authorization_reviews WHERE authorization_id=$1",[auth.id]);
      if(prior) return {approved:prior.approved && prior.amount_minor===auth.pending_request.amount && prior.card_key===policy.card &&
        prior.household_id===policy.household && prior.space_id===policy.space && prior.user_id===policy.owner && prior.bucket_id===policy.bucket};
      let available=0, reason="Envelope unavailable";
      const [active]=await db.query("SELECT id FROM users WHERE id=$1 AND deleted_at IS NULL",[policy.owner]);
      if(active) {
        const owner:Actor={id:policy.owner,email:"",displayName:"",locale:"en-US",timeZone:"UTC",theme:"",privacyMode:false,aiEnabled:false,weekStart:0};
        try {
          const state=await loadSpace(db,owner,policy.household,policy.space);
          if(canWrite(state.member.role) && state.member.currency==="USD") {
            const bucket=state.budget.buckets.find((item)=>item.bucketId===policy.bucket);
            if(bucket) {available=bucket.availableMinor;reason="Insufficient envelope balance or authorization cap";}
          }
        } catch (error) {if(!(error instanceof ApiError)) throw error;}
      }
      const cutoff=new Date(Date.now()-24*3600000).toISOString();
      const [holds]=await db.query<{held_minor:number}>(`SELECT COALESCE(sum(amount_minor),0) AS held_minor FROM issuer_authorization_reviews
        WHERE household_id=$1 AND space_id=$2 AND bucket_id=$3 AND approved=true AND created_at>=$4`,[policy.household,policy.space,policy.bucket,cutoff]);
      const amount=auth.pending_request.amount;
      const within=Date.now()-start<1400;
      const approved=within && amount<=policy.maxMinor && amount<=available-(holds?.held_minor ?? 0);
      if(!within) reason="Authorization deadline exceeded";
      await db.query(`INSERT INTO issuer_authorization_reviews(authorization_id,household_id,space_id,user_id,bucket_id,card_key,amount_minor,approved,reason,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[auth.id,policy.household,policy.space,policy.owner,policy.bucket,policy.card,amount,approved,approved?"Envelope funds reserved in test mode":reason,nowIso()]);
      return {approved};
    }));
  });
  app.get("/api/households/:hid/issuing-sandbox",async(c)=>{
    const me=await actor(c),hid=c.req.param("hid");
    if(me.privacyMode) throw new ApiError(403,"Show amounts to review card activity.");
    const state=await loadSpace(db,me,hid,c.req.query("spaceId"));
    c.header("Cache-Control","no-store");
    const cfg=settings();
    const cards=cfg?.rules.filter((item)=>item.owner===me.id&&item.household===hid&&item.space===state.spaceId) ?? [];
    const decisions=await db.query(`SELECT authorization_id,amount_minor,approved,reason,created_at FROM issuer_authorization_reviews
      WHERE household_id=$1 AND space_id=$2 AND user_id=$3 ORDER BY created_at DESC LIMIT 75`,[hid,state.spaceId,me.id]);
    return c.json({cards:cards.map(({label,maxMinor})=>({label,maxMinor})),decisions});
  });
}
