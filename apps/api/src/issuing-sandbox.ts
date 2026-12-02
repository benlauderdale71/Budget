import type { Context,Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError,canWrite,loadSpace,lockHousehold,type Actor } from "./finance.js";
import { validStripeSignature } from "./invoice-stripe.js";

const authorizationId = z.string().regex(/^iauth_[A-Za-z0-9]{1,100}$/);
const cardId = z.string().regex(/^ic_[A-Za-z0-9]{1,100}$/);
const authorization = z.object({id:authorizationId,object:z.literal("issuing_authorization"),
  card:z.object({id:cardId}),
  pending_request:z.object({amount:z.number().int().positive().max(1e9),currency:z.literal("usd"),merchant_currency:z.literal("usd")})});
const issuerCard = z.union([cardId,z.object({id:cardId}).transform((card)=>card.id)]);
const issuerAuthorization=z.union([authorizationId,z.object({id:authorizationId}).transform((item)=>item.id)]).nullable();
const lifecycle = z.discriminatedUnion("type", [
  z.object({type:z.enum(["issuing_authorization.created","issuing_authorization.updated"]),data:z.object({object:z.object({
    id:authorizationId,object:z.literal("issuing_authorization"),card:issuerCard,currency:z.literal("usd"),
    status:z.enum(["pending","closed","reversed","expired"]),approved:z.boolean(),amount:z.number().int().min(0).max(1e9),
  })})}),
  z.object({type:z.literal("issuing_transaction.created"),data:z.object({object:z.object({
    id:z.string().regex(/^ipi_[A-Za-z0-9]{1,100}$/),object:z.literal("issuing.transaction"),card:issuerCard,currency:z.literal("usd"),
    authorization:issuerAuthorization,type:z.enum(["capture","refund"]),amount:z.number().int().min(-1e9).max(1e9),
  })})}),
]);
const testEvent = z.object({livemode:z.literal(false),created:z.number().int().positive().max(4102444800)});
const rule = z.object({card:cardId,label:z.string().min(1).max(80),household:z.string().uuid(),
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

const amounts = `LEFT JOIN issuer_authorization_states s ON s.authorization_id=r.authorization_id
  LEFT JOIN LATERAL (SELECT sum(amount_minor) FILTER (WHERE kind='capture') AS captured,
    sum(amount_minor) FILTER (WHERE kind='refund') AS refunded
    FROM issuer_test_transactions WHERE authorization_id=r.authorization_id) t ON true`;
const netCaptured = `GREATEST(COALESCE(t.captured,0)-COALESCE(t.refunded,0),0)`;

async function matchLateSettlements(db:Database,policy:z.infer<typeof rule>,authorization:string) {
  await db.query(`WITH moved AS (
    DELETE FROM issuer_test_unmatched_settlements WHERE authorization_id=$1 AND card_key=$2 AND household_id=$3
      AND space_id=$4 AND user_id=$5 AND bucket_id=$6
    RETURNING transaction_id,authorization_id,kind,amount_minor
  ) INSERT INTO issuer_test_transactions(transaction_id,authorization_id,kind,amount_minor)
    SELECT transaction_id,authorization_id,kind,amount_minor FROM moved ON CONFLICT(transaction_id) DO NOTHING`,
  [authorization,policy.card,policy.household,policy.space,policy.owner,policy.bucket]);
}

async function applyLifecycle(db:Database, rules:z.infer<typeof rule>[], event:unknown) {
  const envelope=testEvent.safeParse(event), parsed=lifecycle.safeParse(event);
  if(!envelope.success || !parsed.success) return;
  const object=parsed.data.data.object;
  const policy=rules.find((item)=>item.card===object.card);
  if(!policy) return;
  await db.tx(async()=>{
    await lockHousehold(db,policy.household);
    const id=object.object==="issuing.transaction" ? object.authorization : object.id;
    const [review]=await db.query(`SELECT authorization_id FROM issuer_authorization_reviews
      WHERE authorization_id=$1 AND card_key=$2 AND household_id=$3 AND space_id=$4 AND user_id=$5 AND bucket_id=$6`,
    [id,policy.card,policy.household,policy.space,policy.owner,policy.bucket]);
    if(object.object==="issuing.transaction") {
      if(object.type==="capture" ? object.amount>=0 : object.amount<=0) return;
      if(review) {
        await db.query(`INSERT INTO issuer_test_transactions(transaction_id,authorization_id,kind,amount_minor)
          VALUES($1,$2,$3,$4) ON CONFLICT(transaction_id) DO NOTHING`,[object.id,id,object.type,Math.abs(object.amount)]);
      } else {
        await db.query(`INSERT INTO issuer_test_unmatched_settlements(transaction_id,authorization_id,kind,amount_minor,
          household_id,space_id,user_id,bucket_id,card_key,settled_at) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10
          WHERE NOT EXISTS (SELECT 1 FROM issuer_test_transactions WHERE transaction_id=$1)
            AND EXISTS (SELECT 1 FROM buckets WHERE id=$8 AND household_id=$5 AND space_id=$6)
          ON CONFLICT(transaction_id) DO NOTHING`,[object.id,id,object.type,Math.abs(object.amount),policy.household,policy.space,
          policy.owner,policy.bucket,policy.card,new Date(envelope.data.created*1000).toISOString()]);
      }
      return;
    }
    if(!review) return;
    await db.query(`INSERT INTO issuer_authorization_states(authorization_id,status,provider_approved,remaining_minor,event_time)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(authorization_id) DO UPDATE SET status=excluded.status,
      provider_approved=excluded.provider_approved,remaining_minor=excluded.remaining_minor,event_time=excluded.event_time
      WHERE (issuer_authorization_states.status='pending' OR excluded.status<>'pending') AND
        (excluded.event_time>issuer_authorization_states.event_time OR (excluded.event_time=issuer_authorization_states.event_time
          AND issuer_authorization_states.status='pending' AND excluded.status<>'pending'))`,
    [id,object.status,object.approved,object.amount,envelope.data.created]);
  });
}

export function mountIssuingSandbox(app:Hono,db:Database,actor:(c:Context)=>Promise<Actor>) {
  const hook="/api/webhooks/issuing-sandbox";
  app.post(hook,bodyLimit({maxSize:50000}),async(c)=>{
    const cfg=settings(), raw=await c.req.text();
    if (!cfg || !validStripeSignature(raw,c.req.header("stripe-signature"),cfg.secret)) throw new ApiError(400,"Invalid authorization signature.");
    c.header("Stripe-Version","2025-03-31.basil");
    let event: unknown;
    try { event=JSON.parse(raw); } catch { return c.json({approved:false}); }
    if(lifecycle.safeParse(event).success) {
      await applyLifecycle(db,cfg.rules,event);
      return c.json({received:true});
    }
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
      const [holds]=await db.query<{held_minor:number}>(`SELECT COALESCE(sum(
        ${netCaptured} + CASE
          WHEN s.status='pending' AND s.provider_approved THEN s.remaining_minor
          WHEN s.status='closed' AND s.provider_approved AND t.captured IS NULL THEN r.amount_minor
          WHEN s.status IS NULL AND r.approved AND r.created_at>=$4 THEN GREATEST(r.amount_minor-COALESCE(t.captured,0),0)
          ELSE 0 END),0) AS held_minor FROM issuer_authorization_reviews r ${amounts}
        WHERE r.household_id=$1 AND r.space_id=$2 AND r.bucket_id=$3`,[policy.household,policy.space,policy.bucket,cutoff]);
      const amount=auth.pending_request.amount;
      const [unmatched]=await db.query<{held_minor:number}>(`SELECT COALESCE(sum(amount_minor),0) AS held_minor
        FROM issuer_test_unmatched_settlements WHERE household_id=$1 AND space_id=$2 AND bucket_id=$3 AND kind='capture'`,
      [policy.household,policy.space,policy.bucket]);
      const within=Date.now()-start<1400;
      const approved=within && amount<=policy.maxMinor && amount<=available-Number(holds?.held_minor??0)-Number(unmatched.held_minor);
      if(!within) reason="Authorization deadline exceeded";
      await db.query(`INSERT INTO issuer_authorization_reviews(authorization_id,household_id,space_id,user_id,bucket_id,card_key,amount_minor,approved,reason,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[auth.id,policy.household,policy.space,policy.owner,policy.bucket,policy.card,amount,approved,approved?"Envelope funds reserved in test mode":reason,nowIso()]);
      await matchLateSettlements(db,policy,auth.id);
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
    const decisions=await db.query(`SELECT r.authorization_id,r.amount_minor,r.approved,r.reason,r.created_at,
      s.status AS network_status,s.provider_approved,COALESCE(t.captured,0) AS captured_minor,COALESCE(t.refunded,0) AS refunded_minor
      FROM issuer_authorization_reviews r ${amounts}
      WHERE r.household_id=$1 AND r.space_id=$2 AND r.user_id=$3 ORDER BY r.created_at DESC LIMIT 75`,[hid,state.spaceId,me.id]);
    const unmatched=await db.query(`SELECT transaction_id,authorization_id,kind,amount_minor,settled_at FROM issuer_test_unmatched_settlements
      WHERE household_id=$1 AND space_id=$2 AND user_id=$3 ORDER BY settled_at DESC,transaction_id LIMIT 75`,[hid,state.spaceId,me.id]);
    return c.json({cards:cards.map(({label,maxMinor})=>({label,maxMinor})),decisions,unmatched});
  });
}
