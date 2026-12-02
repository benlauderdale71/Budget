import { createPublicKey, randomBytes, verify } from "node:crypto";
import { isIP } from "node:net";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays, isIsoDate, localDate } from "@budgetcents/domain";
import { serviceContactUrl, type ServiceSavings } from "@budgetcents/domain/service-savings";
import { id, nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { mailConfigured, queueAccountMail } from "./providers/mail.js";
import { openProviderSecret, sealProviderSecret } from "./providers/secrets.js";

const own = "/api/households/:hid/service-contacts/:case";
const publicPath = "/api/public/service-reply";
const deskPath = "/api/service-negotiation-desk";
const token = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const date = z.string().refine(isIsoDate);
const money = z.number().int().nonnegative().max(1e10);
const quote = z.object({ provider: z.string().trim().min(1).max(150), link: z.string().max(1500).refine(serviceContactUrl),
  monthlyMinor: money, introductoryMinor: money, introductoryMonths: z.number().int().min(0).max(60),
  upfrontMinor: money, exitMinor: money, expires: date,
  available: z.literal(true) });
const feedback = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("cannot-help"), evidence: z.string().trim().min(1).max(400) }),
  z.object({ outcome: z.literal("canceled"), effectiveDate: date, evidence: z.string().trim().min(1).max(400) }),
  z.object({ outcome: z.literal("offer"), quote, evidence: z.string().trim().min(1).max(400), addressVerified:z.literal(true).optional() }),
  z.object({ outcome: z.literal("applied"), effectiveDate: date, evidence: z.string().trim().min(1).max(400) }),
  z.object({ outcome: z.literal("staff-plan"), evidence: z.string().trim().min(1).max(400) }),
  z.object({ outcome: z.literal("staff-quote"), quote, evidence: z.string().trim().min(1).max(400) }),
]);

const deskResponse=z.discriminatedUnion("outcome",[
  z.object({outcome:z.literal("staff-plan"),evidence:z.string().trim().min(1).max(400)}),
  z.object({outcome:z.literal("staff-quote"),quote,evidence:z.string().trim().min(1).max(400)}),
  z.object({outcome:z.literal("cannot-help"),evidence:z.string().trim().min(1).max(400)}),
]);

const serviceTypes = ["internet", "mobile", "tv", "home-security"] as const;
const streetLine=(max:number)=>z.string().trim().min(1).max(max).regex(/^[^\p{C}\u2028\u2029]+$/u);
const serviceAddress=z.object({street:streetLine(120),city:streetLine(80),region:z.string().regex(/^[A-Z]{2}$/),zip:z.string().regex(/^\d{5}(?:-\d{4})?$/)});
const addressContext=(requestId:string)=>`service-address:${requestId}`;
const catalogEntry = quote.omit({available:true,exitMinor:true}).extend({
  id: z.string().uuid(), link: z.string().min(1).max(1500).refine(serviceContactUrl),
  service: z.enum(serviceTypes), currency: z.literal("USD"), checkedOn: date,
  zipCodes: z.array(z.string().regex(/^\d{5}$/)).min(1).max(500),
  terms: z.string().trim().min(1).max(500),
  quoteEmail: z.string().trim().email().max(250).optional(),
});
const catalogEntries=z.array(catalogEntry).max(300).refine((entries)=>new Set(entries.map((entry)=>entry.id)).size===entries.length);
const currentOffers=(catalog:z.infer<typeof catalogEntries>,today:string,zip:string)=>catalog.filter((item)=>
  item.expires>=today && item.checkedOn<=today && item.checkedOn>=addDays(today,-30) && item.zipCodes.includes(zip));
const partnerFeed=z.object({version:z.literal(1),publishedAt:z.iso.datetime(),offers:catalogEntries});
const maxFeedBytes=2_000_000;

async function partnerCatalog(url:URL, publicKey:string) {
  const key=createPublicKey({key:Buffer.from(publicKey,"base64"),format:"der",type:"spki"});
  if(key.asymmetricKeyType!=="ed25519") return null;
  const response=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(4000),headers:{accept:"application/json"},cache:"no-store"});
  const signature=response.headers.get("x-budgethq-catalog-signature")??"";
  if(!response.ok || !response.body || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
    await response.body?.cancel();return null;
  }
  const reader=response.body.getReader(), parts:Uint8Array[]=[];
  let size=0;
  try {
    for(;;) {
      const part=await reader.read();
      if(part.done) break;
      size+=part.value.byteLength;
      if(size>maxFeedBytes) {await reader.cancel();return null;}
      parts.push(part.value);
    }
  } finally {reader.releaseLock();}
  const content=Buffer.concat(parts,size);
  if(!verify(null,content,key,Buffer.from(signature,"base64url"))) return null;
  const feed=partnerFeed.parse(JSON.parse(content.toString("utf8")));
  const published=Date.parse(feed.publishedAt),now=Date.now();
  if(published>now+60_000 || published<now-86_400_000) return null;
  return {offers:feed.offers,validThrough:published+86_400_000};
}

function serviceCatalog() {
  const raw=process.env.BUDGETCENTS_SERVICE_CATALOG;
  if(!raw) return null;
  try {
    return catalogEntries.parse(JSON.parse(raw));
  } catch { return null; }
}

function catalogFeeds() {
  const legacyUrl=process.env.BUDGETCENTS_SERVICE_CATALOG_URL,legacyKey=process.env.BUDGETCENTS_SERVICE_CATALOG_PUBLIC_KEY;
  const schema=z.array(z.object({url:z.string().min(1).max(1500),publicKey:z.string().min(1).max(200)})).max(8);
  let feeds:{url:string;publicKey:string}[]=[];
  try { feeds=schema.parse(JSON.parse(process.env.BUDGETCENTS_SERVICE_CATALOG_FEEDS??"[]")); }
  catch { /* A malformed feed list does not disable the existing source. */ }
  if(legacyUrl&&legacyKey) feeds.push({url:legacyUrl,publicKey:legacyKey});
  return [...new Map(feeds.map((feed)=>[feed.url,feed])).values()];
}

type Contact = { id: string; case_id: string; household_id: string; space_id: string; owner_user_id: string; provider: string;
  intent: ServiceSavings["intent"]; currency: string; message: string; account_reference: string; sent_at: string; expires_at: string;
  canceled_at: string | null; answered_at: string | null; response_json: string | null; status: string; member_role: string | null;
  recipient: string; offer_request_id: string | null; sealed_service_address:string|null;staff_review:boolean;provider_reply_email:string|null };

const standard = {
  cancel: "Please cancel the service associated with this request. Confirm the effective date and provide a confirmation reference.",
  negotiate: "Please provide an available lower rate with fees, promotion length and eligibility. The customer will review the offer before any change.",
  switch: "Please confirm that a plan is available for the customer's service location and provide an offer with all applicable monthly and upfront charges.",
};

function appOrigin() {
  try {
    const url = new URL(process.env.BUDGETCENTS_PUBLIC_URL ?? "");
    if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) return url.origin;
  } catch { /* An unset origin disables email delivery. */ }
  return null;
}

function negotiationDesk() {
  const email=z.string().trim().email().max(250).safeParse(process.env.BUDGETCENTS_NEGOTIATION_DESK_EMAIL);
  return email.success ? email.data : null;
}

export function mountServiceContacts(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void) {
  const feedCache=new Map<string,{refreshAt:number;pending:ReturnType<typeof partnerCatalog>}>();
  function remoteFeed(address:string,key:string) {
    if(!address || !serviceContactUrl(address)) return null;
    const url=new URL(address);
    if(url.port||url.search||url.hash||url.hostname.split(".").length<2||isIP(url.hostname)) return null;
    const config=JSON.stringify([address,key]);
    let entry=feedCache.get(config);
    if(!entry || entry.refreshAt<=Date.now()) {
      const fresh={refreshAt:Date.now()+30_000,pending:partnerCatalog(url,key).catch(()=>null)};
      if(feedCache.size>=20) feedCache.delete(feedCache.keys().next().value!);
      feedCache.set(config,fresh);
      void fresh.pending.then((feed)=>{if(feed) fresh.refreshAt=Math.min(Date.now()+15*60_000,feed.validThrough);});
      entry=fresh;
    }
    return entry.pending;
  }
  async function remoteCatalog() {
    const feeds=(await Promise.all(catalogFeeds().map(({url,publicKey})=>remoteFeed(url,publicKey))))
      .filter((feed)=>feed!==null).filter((feed)=>feed.validThrough>Date.now());
    if(!feeds.length) return null;
    const listings=new Map<string,z.infer<typeof catalogEntry>>();
    const ambiguous=new Set<string>();
    for(const feed of feeds) for(const offer of feed.offers) {
      const prior=listings.get(offer.id);
      if(prior&&JSON.stringify(prior)!==JSON.stringify(offer)) ambiguous.add(offer.id);
      else listings.set(offer.id,offer);
    }
    return [...listings.values()].filter(({id})=>!ambiguous.has(id));
  }
  const discovery = "/api/households/:hid/service-catalog";
  app.post(discovery, bodyLimit({maxSize:512}), async (c) => {
    const me=await actor(c);
    if(me.privacyMode) throw new ApiError(403,"Show amounts to search provider offers.");
    const loaded=await loadSpace(db,me,c.req.param("hid"),c.req.query("spaceId"));
    limit(`service-catalog:${me.id}`,30);
    c.header("Cache-Control","no-store");
    const input=z.object({zip:z.string().trim().regex(/^\d{5}$/),service:z.enum(serviceTypes)}).parse(await c.req.json());
    const fromPartner=loaded.member.currency==="USD"?await remoteCatalog():null;
    const catalog=fromPartner??serviceCatalog();
    const today=localDate(loaded.member.timeZone);
    const offers=currentOffers(catalog??[],today,input.zip).filter((item)=>item.service===input.service&&item.currency===loaded.member.currency);
    return c.json({configured: catalog!==null && loaded.member.currency==="USD",catalogSource:fromPartner?"partner":catalog?"configured":null,
      offers:offers.map(({id,provider,link,monthlyMinor,
      introductoryMinor,introductoryMonths,upfrontMinor,expires,checkedOn,terms,quoteEmail})=>({key:id,provider,link,monthlyMinor,
      introductoryMinor,introductoryMonths,upfrontMinor,exitMinor:0,expires,checkedOn,terms,addressQuote:Boolean(quoteEmail)}))});
  });
  app.use(own, bodyLimit({ maxSize: 5500 }));
  app.use(publicPath, bodyLimit({ maxSize: 5500 }));
  async function owned(c: Context) {
    const me = await actor(c), hid = c.req.param("hid")!;
    if (me.privacyMode) throw new ApiError(403, "Show amounts to review provider correspondence.");
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const [row] = await db.query<{ id: string; version: number; payload_json: string }>(`SELECT id,version,payload_json FROM planning_workspaces
      WHERE id=$1 AND household_id=$2 AND space_id=$3 AND owner_user_id=$4 AND kind='service-savings'`,
      [c.req.param("case"), hid, loaded.spaceId, me.id]);
    if (!row) throw new ApiError(404, "Provider request unavailable.");
    c.header("Cache-Control", "no-store");
    return { me, hid, loaded, row, value: JSON.parse(row.payload_json) as ServiceSavings };
  }

  app.get(own, async (c) => {
    const { row } = await owned(c);
    const history = await db.query<{ id: string; provider: string; recipient: string; sent_at: string; expires_at: string; canceled_at: string | null;
      answered_at: string | null; response_json: string | null; transport_status: string; offer_request_id: string | null; address_check:boolean;staff_review:boolean }>(`SELECT s.id,s.provider,s.recipient,s.sent_at,s.expires_at,
      s.canceled_at,s.answered_at,s.response_json,s.offer_request_id,o.transport_status,s.staff_review,(s.sealed_service_address IS NOT NULL) AS address_check
      FROM service_contact_requests s JOIN outbox o ON o.id=s.mail_id
      WHERE s.case_id=$1 ORDER BY sent_at DESC LIMIT 50`, [row.id]);
    return c.json({ configured: Boolean(appOrigin()) && mailConfigured(), addressChecks:/^[a-f0-9]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY??""),
      negotiationDesk:negotiationDesk(),
      history: history.map(({ response_json, ...item }) =>
      ({ ...item, response: response_json ? feedback.parse(JSON.parse(response_json)) : null })) });
  });

  app.post(own, async (c) => {
    const input = z.discriminatedUnion("action", [
      z.object({ action: z.literal("send"), opId: z.string().uuid(), version: z.number().int().positive(), recipient: z.string().trim().email().max(250),
        provider: z.string().trim().min(1).max(150), accountReference: z.string().trim().max(80),
        note: z.string().trim().max(700), consent: z.literal(true),
        eligibility:z.object({address:serviceAddress,shareAddress:z.literal(true)}).optional() }),
      z.object({action:z.literal("catalog-quote"),opId:z.string().uuid(),version:z.number().int().positive(),listing:z.string().uuid(),
        eligibility:z.object({address:serviceAddress,shareAddress:z.literal(true)}),note:z.string().trim().max(700),consent:z.literal(true)}),
      z.object({ action: z.literal("withdraw"), requestId: z.string().uuid() }),
      z.object({ action: z.literal("accept-offer"), opId: z.string().uuid(), version: z.number().int().positive(),
        requestId: z.string().uuid(), consent: z.literal(true) }),
      z.object({ action:z.literal("staff-review"),opId:z.string().uuid(),version:z.number().int().positive(),
        recipient:z.string().trim().email().max(250),note:z.string().trim().max(500),consent:z.literal(true),
        accountReference:z.string().trim().max(80).optional() }),
    ]).parse(await c.req.json());
    const me = await actor(c), hid = c.req.param("hid")!;
    limit(`service-contacts:${me.id}`, 16);
    const partnerOffers=input.action==="catalog-quote"?await remoteCatalog():null;
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { loaded, row, value } = await owned(c);
      assertWrite(loaded.member);
      if (input.action === "withdraw") {
        const [withdrawn] = await db.query<Pick<Contact, "id"> & { mail_id: string }>(`UPDATE service_contact_requests SET canceled_at=$1
          WHERE id=$2 AND case_id=$3 AND answered_at IS NULL AND canceled_at IS NULL RETURNING id,mail_id`, [nowIso(), input.requestId, row.id]);
        if (!withdrawn) throw new ApiError(409, "This request was answered or already withdrawn.");
        await db.query("UPDATE outbox SET transport_status='expired' WHERE id=$1 AND transport_status='queued'", [withdrawn.mail_id]);
        return { withdrawn: true };
      }
      const operationHash = sha256(JSON.stringify(input));
      const [previous] = await db.query<{ id: string; operation_hash: string }>("SELECT id,operation_hash FROM service_contact_requests WHERE case_id=$1 AND operation_id=$2", [row.id, input.opId]);
      if (previous) {
        if (previous.operation_hash !== operationHash) throw new ApiError(409, "Reload the request before sending changed details.");
        return { queued: true, requestId: previous.id, duplicate: true };
      }
      if (row.version !== input.version) throw new ApiError(409, "Save and reload the case before sending.");
      if (["confirmed", "declined"].includes(value.activity.at(-1)?.status ?? "")) throw new ApiError(409, "Open a new case for a finished request.");
      if (input.action === "send" && value.intent !== "switch" && (!value.supportEmail || value.supportEmail.toLowerCase() !== input.recipient.toLowerCase() || value.provider !== input.provider)) {
        throw new ApiError(400, "Use the saved provider name and official support email in this case.");
      }
      const eligibility=input.action==="send"||input.action==="catalog-quote"?input.eligibility:undefined;
      if(eligibility && (value.intent!=="switch"||value.currency!=="USD")) throw new ApiError(400,"Address checks are available for U.S. service switching cases.");
      let delivery: {recipient:string;provider:string;accountReference:string;message:string;offerRequestId:string|null};
      let providerReplyEmail:string|null=null;
      let acceptedAddress: string | null = null;
      if(input.action==="accept-offer") {
        const [original]=await db.query<Contact>(`SELECT * FROM service_contact_requests WHERE id=$1 AND case_id=$2`,[input.requestId,row.id]);
        const response=original?.response_json ? feedback.parse(JSON.parse(original.response_json)) : null;
        const selected=value.offers.find((item)=>item.key===value.selectedOffer);
        const today=localDate(loaded.member.timeZone);
        const staffQuote=response?.outcome==="staff-quote";
        if(!original || original.intent!==value.intent || original.currency!==value.currency || original.canceled_at ||
          (response?.outcome!=="offer"&&!staffQuote) || (staffQuote&&(!original.provider_reply_email||original.provider!==value.provider||original.provider_reply_email!==value.supportEmail)) ||
          (original.sealed_service_address&&(response.outcome!=="offer"||!response.addressVerified)) || response.quote.expires<today || selected?.key!==original.id ||
          Object.entries(response.quote).some(([key,field])=>key!=="available" && selected[key as keyof typeof selected]!==field)) {
          throw new ApiError(409,"Save and select the original provider offer with its exact terms before accepting.");
        }
        if((await db.query("SELECT 1 FROM service_contact_requests WHERE offer_request_id=$1 AND canceled_at IS NULL",[original.id])).length) {
          throw new ApiError(409,"This offer already has an acceptance request.");
        }
        if(original.sealed_service_address) acceptedAddress=openProviderSecret(original.sealed_service_address,addressContext(original.id));
        const terms=response.quote;
        const formatter=new Intl.NumberFormat("en-US",{style:"currency",currency:value.currency,currencyDisplay:"code"});
        const scale=10**(formatter.resolvedOptions().maximumFractionDigits ?? 2);
        const price=(amount:number)=>formatter.format(amount/scale);
        const promotion=terms.introductoryMonths ? `${price(terms.introductoryMinor)} per month for ${terms.introductoryMonths} months. ` : "";
        delivery={recipient:staffQuote?original.provider_reply_email!:original.recipient,provider:original.provider,accountReference:original.account_reference,offerRequestId:original.id,
          message:`The customer authorizes applying the offer for ${terms.provider} by ${terms.expires} under the exact quoted terms. ${promotion}Regular rate ${price(terms.monthlyMinor)} per month. Upfront fees ${price(terms.upfrontMinor)}. Quoted exit costs ${price(terms.exitMinor)}. Terms: ${response.evidence}\n\nConfirm the effective date and reference after applying the offer, or report that it could not be applied.`};
      } else if(input.action==="staff-review") {
        const desk=negotiationDesk();
        if(value.intent!=="negotiate"||!value.provider||!desk||input.recipient!==desk) throw new ApiError(409,"This negotiation desk is unavailable. Reload the case.");
        const [open]=await db.query("SELECT 1 FROM service_contact_requests WHERE case_id=$1 AND staff_review=true AND answered_at IS NULL AND canceled_at IS NULL AND expires_at>$2",[row.id,nowIso()]);
        if(open) throw new ApiError(409,"A negotiation desk request is already awaiting a response.");
        const formatter=new Intl.NumberFormat("en-US",{style:"currency",currency:value.currency,currencyDisplay:"code"});
        const price=formatter.format(value.currentMonthlyMinor/(10**(formatter.resolvedOptions().maximumFractionDigits??2)));
        providerReplyEmail=value.supportEmail||null;
        delivery={recipient:desk,provider:value.provider,accountReference:input.accountReference??"",offerRequestId:null,
          message:[`The customer asks you to seek a lower quote for a ${value.provider} bill of ${price} per month. Record the provider's quote and reference, or respond with next steps. The customer must separately approve the exact terms before a change is authorized.`,input.note].filter(Boolean).join("\n\n")};
      } else if(input.action==="catalog-quote") {
        const [listed]=currentOffers(partnerOffers??serviceCatalog()??[],localDate(loaded.member.timeZone),input.eligibility.address.zip.slice(0,5))
          .filter((entry)=>entry.id===input.listing);
        if(!listed?.quoteEmail) throw new ApiError(409,"Search again for a current listing that accepts address quote requests in this ZIP code.");
        delivery={recipient:listed.quoteEmail,provider:listed.provider,accountReference:"",offerRequestId:null,
          message:[`Please check address eligibility and quote the listed ${listed.provider} ${listed.service} plan, listing ${listed.id}.`,standard.switch,input.note].filter(Boolean).join("\n\n")};
      } else {
        delivery={recipient:input.recipient,provider:input.provider,accountReference:input.accountReference,offerRequestId:null,
          message:[standard[value.intent],input.note].filter(Boolean).join("\n\n")};
      }
      const [verified] = await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL", [me.id]);
      if (!verified) throw new ApiError(403, "Verify your own email before contacting a provider.");
      const origin = appOrigin();
      if (!origin || !mailConfigured()) throw new ApiError(503, "Configure an HTTPS app URL and email delivery before contacting providers.");
      const sentAt = nowIso();
      const [count] = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM service_contact_requests s JOIN planning_workspaces w ON w.id=s.case_id
        WHERE w.owner_user_id=$1 AND s.sent_at>=$2`, [me.id, new Date(Date.parse(sentAt) - 86400000).toISOString()]);
      if (count.count >= 12) throw new ApiError(429, "This account has reached its daily provider email limit.");
      const accessToken = randomBytes(32).toString("base64url"), requestId = id();
      const {recipient,provider,message,accountReference,offerRequestId}=delivery;
      const address=eligibility?JSON.stringify(eligibility.address):acceptedAddress;
      const sealed=address?sealProviderSecret(address,addressContext(requestId)):null;
      const body = [`Request for ${provider}`, message, accountReference ? `Account reference supplied by customer: ${accountReference}` : "",
        address?(offerRequestId?"Use the private link for the same verified service address and to confirm activation.":
          "The customer supplied a service address. Open the private link to view it and confirm address eligibility before quoting."):"",
        "Use this private link to respond within 14 days.", `${origin}/service-reply#${accessToken}`].filter(Boolean).join("\n\n");
      const mail = await queueAccountMail(db, me.id, recipient, "Budget HQ Pro service request", body, sentAt);
      await db.query(`INSERT INTO service_contact_requests(id,case_id,operation_id,operation_hash,token_hash,recipient,provider,intent,currency,message,account_reference,mail_id,sent_at,expires_at,offer_request_id,sealed_service_address,staff_review,provider_reply_email)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [requestId, row.id, input.opId, operationHash, sha256(accessToken), recipient, provider, value.intent, value.currency,
        message, accountReference, mail, sentAt, new Date(Date.parse(sentAt) + 14 * 86400000).toISOString(),offerRequestId,sealed,input.action==="staff-review",providerReplyEmail]);
      return { queued: true, requestId, duplicate: false };
    }));
  });

  async function currentStaff(c: Context) {
    const me=await actor(c), desk=negotiationDesk();
    c.header("Cache-Control","no-store");
    if(!desk || me.privacyMode) return null;
    const [user]=await db.query<{email:string}>(`SELECT email FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL`,[me.id]);
    return user?.email.toLowerCase()===desk.toLowerCase()?{id:me.id,email:desk.toLowerCase()}:null;
  }

  const assignedRequests=`FROM service_contact_requests s
    JOIN planning_workspaces w ON w.id=s.case_id AND w.kind='service-savings'
    JOIN users u ON u.id=w.owner_user_id AND u.deleted_at IS NULL
    JOIN memberships m ON m.household_id=w.household_id AND m.user_id=w.owner_user_id
      AND m.role IN ('owner','admin','editor','contributor')
    JOIN spaces p ON p.id=w.space_id AND p.household_id=w.household_id
      AND (p.kind<>'personal' OR p.owner_user_id IS NULL OR p.owner_user_id=w.owner_user_id)
    WHERE lower(s.recipient)=$1 AND s.staff_review=true AND s.intent='negotiate'
      AND s.canceled_at IS NULL AND s.answered_at IS NULL AND s.expires_at>$2`;

  app.get(deskPath,async(c)=>{
    const staff=await currentStaff(c);
    if(!staff) return c.json({authorized:false,requests:[]});
    limit(`negotiation-desk:${staff.id}`,30);
    const requests=await db.query(`SELECT s.id,s.provider,s.currency,s.message,s.account_reference,s.sent_at,s.expires_at,
      (s.provider_reply_email IS NOT NULL) AS can_quote ${assignedRequests} ORDER BY s.sent_at LIMIT 100`,[staff.email,nowIso()]);
    return c.json({authorized:true,requests});
  });

  app.post(`${deskPath}/:request`,bodyLimit({maxSize:4000}),async(c)=>{
    const staff=await currentStaff(c);
    if(!staff) throw new ApiError(404,"Negotiation desk unavailable.");
    const request=z.string().uuid().parse(c.req.param("request"));
    const response=deskResponse.parse(await c.req.json());
    limit(`negotiation-desk-reply:${staff.id}`,30);
    return c.json(await db.tx(async()=>{
      const at=nowIso();
      const [item]=await db.query<{household_id:string}>(`SELECT w.household_id ${assignedRequests} AND s.id=$3`,
        [staff.email,at,request]);
      if(!item) throw new ApiError(409,"This request is no longer assigned to the desk.");
      await lockHousehold(db,item.household_id);
      const [current]=await db.query<{provider:string;provider_reply_email:string|null}>(`SELECT s.provider,s.provider_reply_email
        ${assignedRequests} AND s.id=$3`,[staff.email,at,request]);
      if(!current) throw new ApiError(409,"This request has closed.");
      if(response.outcome==="staff-quote") {
        const today=localDate("America/Chicago");
        if(!current.provider_reply_email || response.quote.provider!==current.provider) throw new ApiError(400,"Use the provider assigned to the request.");
        if(response.quote.expires<today || response.quote.expires>addDays(today,366)) throw new ApiError(400,"Choose a quote expiry within the next year.");
      }
      await db.query("UPDATE service_contact_requests SET response_json=$1,answered_at=$2 WHERE id=$3",[JSON.stringify(response),at,request]);
      return {answered:true};
    }));
  });

  async function requestByHash(hash: string) {
    const [row] = await db.query<Contact>(`SELECT s.*,w.household_id,w.space_id,w.owner_user_id,o.transport_status AS status,m.role AS member_role
      FROM service_contact_requests s JOIN planning_workspaces w ON w.id=s.case_id JOIN outbox o ON o.id=s.mail_id
      JOIN users u ON u.id=w.owner_user_id AND u.deleted_at IS NULL
      LEFT JOIN memberships m ON m.household_id=w.household_id AND m.user_id=w.owner_user_id WHERE s.token_hash=$1`, [hash]);
    if (!row || row.canceled_at || row.expires_at <= nowIso() || row.status !== "accepted" ||
      !["owner", "admin", "editor", "contributor"].includes(row.member_role ?? "")) throw new ApiError(404, "This request link is unavailable.");
    return row;
  }

  app.post(publicPath, async (c) => {
    const body = z.object({ token, response: feedback.optional() }).parse(await c.req.json());
    const hash = sha256(body.token);
    limit(`service-reply:${hash}`, 15);
    c.header("Cache-Control", "no-store");
    const item = await requestByHash(hash);
    if (!body.response) return c.json({ provider: item.provider, intent: item.intent, currency: item.currency,
      request: item.message, reference: item.account_reference, answered: Boolean(item.answered_at), acceptance:Boolean(item.offer_request_id),staffReview:item.staff_review,
      staffCanQuote:item.staff_review&&Boolean(item.provider_reply_email),
      address:item.sealed_service_address&&!item.answered_at?serviceAddress.parse(JSON.parse(openProviderSecret(item.sealed_service_address,addressContext(item.id)))):null });
    return c.json(await db.tx(async () => {
      await lockHousehold(db, item.household_id);
      const current = await requestByHash(hash);
      if (current.answered_at) throw new ApiError(409, "A response was already recorded.");
      const response = body.response!;
      const expected=current.staff_review?"staff-plan":current.offer_request_id ? "applied" : current.intent==="cancel" ? "canceled" : "offer";
      const staffQuote=current.staff_review&&current.provider_reply_email&&response.outcome==="staff-quote";
      if (response.outcome!=="cannot-help" && response.outcome!==expected && !staffQuote) {
        throw new ApiError(400, "Choose an outcome for this request type.");
      }
      if(response.outcome==="offer"&&Boolean(current.sealed_service_address)!==Boolean(response.addressVerified)) {
        throw new ApiError(400,"Confirm service availability at the supplied address before sending an offer.");
      }
      const today = localDate("America/Chicago");
      if ((response.outcome === "offer" || response.outcome === "staff-quote") && (response.quote.expires < today || response.quote.expires > addDays(today, 366))) {
        throw new ApiError(400, "Enter an offer expiry between today and one year from today.");
      }
      if ((response.outcome === "canceled" || response.outcome === "applied") && (response.effectiveDate < current.sent_at.slice(0, 10) ||
        response.effectiveDate > addDays(today, 366))) throw new ApiError(400, "Enter a valid effective date for this request.");
      await db.query("UPDATE service_contact_requests SET response_json=$1,answered_at=$2 WHERE id=$3", [JSON.stringify(response), nowIso(), current.id]);
      return { answered: true };
    }));
  });
}
