import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { isIsoDate } from "@budgetcents/domain";
import { id, nowIso, randomToken, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, lockHousehold, type Loaded } from "./finance.js";
import { openProviderSecret, sealProviderSecret } from "./providers/secrets.js";

type TaxCase={id:string;household_id:string;owner_user_id:string;kind:string;status:string;jurisdiction:string;
  tax_year:number|null;version:number;revision:number;sealed_preparation:string|null};
type CaseAccess={me:{id:string};row:TaxCase;loaded:Loaded};
type Attempt={id:string;status:"pending"|"claimed"|"submitted"|"accepted"|"rejected"|"closed";
  provider_ref:string|null;expires_at:string};

const fields={handoff:z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  eventId:z.string().regex(/^[\w.-]{1,100}$/),providerRef:z.string().regex(/^[\w.-]{1,100}$/)};
const date=z.string().refine(isIsoDate);
const filingScope={authority:z.string().regex(/^[A-Z]{2}$/),taxYear:z.number().int().min(2000).max(2099)};
const worksheetContext=(attemptId:string)=>`tax-filing-worksheet:${attemptId}`;
const event=z.discriminatedUnion("type",[
  z.object({...fields,type:z.literal("claimed")}).strict(),
  z.object({...fields,type:z.literal("closed")}).strict(),
  z.object({...fields,...filingScope,type:z.literal("submitted"),date}).strict(),
  z.object({...fields,...filingScope,type:z.enum(["accepted","rejected"]),date,
    pdf:z.string().max(5_333_336).regex(/^[A-Za-z0-9+/]+={0,2}$/)}).strict(),
]);

export const taxPartnerConfigured = () => Boolean(settings());
function settings() {
  const secret=process.env.BUDGETCENTS_TAX_FILING_SECRET??"";
  const coverage=new Set((process.env.BUDGETCENTS_TAX_FILING_COVERAGE??"").split(",").map(value=>value.trim()));
  if(!/^[0-9a-f]{64}$/i.test(secret)||! [...coverage].some(value=>/^(US|[A-Z]{2}):20\d\d$/.test(value))) return null;
  if(!/^[0-9a-f]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY??"")) return null;
  try {
    const url=new URL(process.env.BUDGETCENTS_TAX_FILING_URL??"");
    if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash) return null;
    return {url,secret:Buffer.from(secret,"hex"),coverage};
  } catch {return null;}
}

export async function activeFilingAttempt(db:Database,caseId:string) {
  const [row]=await db.query<Attempt>(`SELECT id,status,provider_ref,expires_at FROM tax_filing_attempts
    WHERE case_id=$1 AND (status IN ('claimed','submitted') OR (status='pending' AND expires_at>$2))
    ORDER BY created_at DESC LIMIT 1`,[caseId,nowIso()]);
  return row;
}

function acknowledgmentBytes(value:string) {
  const bytes=Buffer.from(value,"base64");
  if(bytes.length>4_000_000||bytes.toString("base64")!==value||
    bytes.subarray(0,5).toString()!=="%PDF-"||!bytes.subarray(-2048).includes(Buffer.from("%%EOF"))) {
    throw new ApiError(400,"Attach an acknowledgment PDF under 4 MB.");
  }
  return bytes;
}

export function mountTaxFilingPartner(app:Hono,db:Database,base:string,read:(c:Context)=>Promise<CaseAccess>,
  revisionContext:(row:TaxCase,revision:number)=>string,worksheet:(row:TaxCase)=>unknown,limit:(key:string,max:number)=>void) {
  const route=`${base}/:id/filing-partner`;
  const eligible=(row:TaxCase,config:ReturnType<typeof settings>)=>
    config?.coverage.has(`${row.jurisdiction}:${row.tax_year}`)===true;
  app.get(route,async(c)=>{
    const {row}=await read(c);
    if(row.kind!=="tax") throw new ApiError(404,"Tax case unavailable.");
    return c.json({configured:eligible(row,settings()),attempt:await activeFilingAttempt(db,row.id)??null});
  });
  app.post(route,bodyLimit({maxSize:1024}),async(c)=>{
    const input=z.discriminatedUnion("action",[
      z.object({action:z.literal("start"),version:z.number().int().positive(),consent:z.literal(true),shareWorksheet:z.boolean().default(false)}).strict(),
      z.object({action:z.literal("cancel")}).strict(),
    ]).parse(await c.req.json());
    const {me,row:initial}=await read(c);
    limit(`tax-filing-handoff:${me.id}`,12);
    return c.json(await db.tx(async()=>{
      await lockHousehold(db,initial.household_id);
      const {row,loaded}=await read(c);
      assertWrite(loaded.member);
      if(row.kind!=="tax") throw new ApiError(404,"Tax case unavailable.");
      const current=await activeFilingAttempt(db,row.id);
      if(input.action==="cancel") {
        if(current?.status!=="pending") throw new ApiError(409,"Only an unclaimed handoff can be canceled here.");
        await db.query("UPDATE tax_filing_attempts SET status='closed',sealed_worksheet=NULL WHERE id=$1",[current.id]);
        return {canceled:true};
      }
      const config=settings();
      if(!config||!eligible(row,config)) throw new ApiError(503,"An e-file provider is unavailable for this authority and year.");
      if(current||row.revision>=40||row.version!==input.version||!["prepared","rejected"].includes(row.status)) {
        throw new ApiError(409,"Reload the prepared case before opening a new provider handoff.");
      }
      await db.query("UPDATE tax_filing_attempts SET status='closed',sealed_worksheet=NULL WHERE case_id=$1 AND status='pending'",[row.id]);
      const handoff=randomToken(),attemptId=id(),now=nowIso(),expiresAt=new Date(Date.parse(now)+30*60*1000).toISOString();
      const prepared=input.shareWorksheet?worksheet(row):null;
      await db.query(`INSERT INTO tax_filing_attempts(id,case_id,token_hash,status,created_at,expires_at,sealed_worksheet)
        VALUES($1,$2,$3,'pending',$4,$5,$6)`,[attemptId,row.id,sha256(handoff),now,expiresAt,
          prepared?sealProviderSecret(JSON.stringify(prepared),worksheetContext(attemptId)):null]);
      config.url.hash=new URLSearchParams({handoff}).toString();
      return {url:config.url.toString(),expiresAt};
    }));
  });

  app.post("/api/webhooks/tax-filing",bodyLimit({maxSize:5_400_000}),async(c)=>{
    c.header("Cache-Control","no-store");
    const config=settings();
    if(!config) throw new ApiError(503,"Tax filing partner is unavailable.");
    const timestamp=c.req.header("x-budgethq-timestamp")??"",signature=c.req.header("x-budgethq-signature")??"";
    if(!/^\d{10}$/.test(timestamp)||!/^[0-9a-f]{64}$/i.test(signature)||Math.abs(Date.now()/1000-Number(timestamp))>300) {
      throw new ApiError(401,"Invalid filing event signature.");
    }
    const raw=await c.req.text();
    const expected=createHmac("sha256",config.secret).update(`${timestamp}.${raw}`).digest();
    if(!timingSafeEqual(Buffer.from(signature,"hex"),expected)) throw new ApiError(401,"Invalid filing event signature.");
    let value:unknown;
    try { value=JSON.parse(raw); } catch { throw new ApiError(400,"Invalid filing event JSON."); }
    const input=event.parse(value),tokenHash=sha256(input.handoff),digest=sha256(raw);
    limit(`tax-filing-events:${tokenHash}`,40);
    return c.json(await db.tx(async()=>{
      const [scope]=await db.query<{household_id:string}>(`SELECT c.household_id FROM tax_filing_attempts a
        JOIN legal_document_cases c ON c.id=a.case_id WHERE a.token_hash=$1`,[tokenHash]);
      if(!scope) throw new ApiError(404,"Filing handoff unavailable.");
      await lockHousehold(db,scope.household_id);
      const [attempt]=await db.query<Attempt&{case_id:string;sealed_worksheet:string|null}>(`SELECT a.id,a.case_id,a.status,a.provider_ref,a.expires_at,a.sealed_worksheet
        FROM tax_filing_attempts a JOIN legal_document_cases c ON c.id=a.case_id
        JOIN memberships m ON m.user_id=c.owner_user_id AND m.household_id=c.household_id
        JOIN users u ON u.id=c.owner_user_id AND u.deleted_at IS NULL
        WHERE a.token_hash=$1 AND c.kind='tax'`,[tokenHash]);
      if(!attempt) throw new ApiError(404,"Filing handoff unavailable.");
      const [row]=await db.query<TaxCase>("SELECT * FROM legal_document_cases WHERE id=$1",[attempt.case_id]);
      if(!row||!eligible(row,config)) throw new ApiError(409,"This filing authority and year are unavailable.");
      if("authority" in input&&(input.authority!==row.jurisdiction||input.taxYear!==row.tax_year)) {
        throw new ApiError(409,"Filing year or authority differs from the case.");
      }
      const claimWorksheet=input.type==="claimed"&&attempt.sealed_worksheet?
        JSON.parse(openProviderSecret(attempt.sealed_worksheet,worksheetContext(attempt.id))) as unknown:null;
      const [replay]=await db.query<{digest:string}>(`SELECT digest FROM tax_filing_partner_events
        WHERE attempt_id=$1 AND event_id=$2`,[attempt.id,input.eventId]);
      if(replay) {
        if(replay.digest!==digest) throw new ApiError(409,"This filing event ID already has different content.");
        return {recorded:true,duplicate:true,authority:row.jurisdiction,taxYear:row.tax_year,worksheet:claimWorksheet};
      }
      const now=nowIso();
      if(input.type==="claimed") {
        if(attempt.status!=="pending"||attempt.expires_at<=now||!["prepared","rejected"].includes(row.status)) {
          throw new ApiError(409,"This filing handoff expired or closed.");
        }
        await db.query("UPDATE tax_filing_attempts SET status='claimed',provider_ref=$2 WHERE id=$1",[attempt.id,input.providerRef]);
      } else {
        if(input.providerRef!==attempt.provider_ref) throw new ApiError(409,"Filing provider reference does not match.");
        if(input.type==="closed") {
          if(attempt.status!=="claimed") throw new ApiError(409,"A submitted filing must receive an acknowledgment.");
        } else {
          const submitted=input.type==="submitted";
          if(submitted?(attempt.status!=="claimed"||!["prepared","rejected"].includes(row.status)):
            (attempt.status!=="submitted"||row.status!=="submitted")) {
            throw new ApiError(409,"Filing events arrived out of order.");
          }
          const [latest]=await db.query<{date:string}>(`SELECT date FROM legal_document_events
            WHERE case_id=$1 ORDER BY version DESC LIMIT 1`,[row.id]);
          if(input.date>now.slice(0,10)||(latest&&input.date<latest.date)) throw new ApiError(400,"Invalid filing event date.");
          let revision=row.revision;
          if(input.type==="accepted"||input.type==="rejected") {
            const bytes=acknowledgmentBytes(input.pdf);
            const hash=createHash("sha256").update(bytes).digest("hex");
            if(revision>=40) throw new ApiError(409,"This case has reached its document limit.");
            const [old]=await db.query(`SELECT 1 FROM legal_document_revisions
              WHERE case_id=$1 AND purpose='acknowledgment' AND sha256=$2`,[row.id,hash]);
            if(old) throw new ApiError(409,"This case already has that acknowledgment PDF.");
            revision+=1;
            await db.query(`INSERT INTO legal_document_revisions
              (case_id,revision,purpose,filename,media_type,encrypted_payload,sha256,byte_count,created_at)
              VALUES($1,$2,'acknowledgment',$3,'application/pdf',$4,$5,$6,$7)`,
              [row.id,revision,`provider-${input.type}.pdf`,sealProviderSecret(input.pdf,revisionContext(row,revision)),hash,bytes.length,now]);
          }
          await db.query(`INSERT INTO legal_document_events(case_id,version,status,document_revision,date,detail,created_at)
            VALUES($1,$2,$3,$4,$5,$6,$7)`,[row.id,row.version+1,input.type,submitted?null:revision,input.date,
            `Filing provider reference ${input.providerRef}`,now]);
          await db.query("UPDATE legal_document_cases SET status=$2,revision=$3,version=version+1,updated_at=$4 WHERE id=$1",
            [row.id,input.type,revision,now]);
        }
        await db.query("UPDATE tax_filing_attempts SET status=$2,sealed_worksheet=NULL WHERE id=$1",[attempt.id,input.type]);
      }
      await db.query("INSERT INTO tax_filing_partner_events(attempt_id,event_id,digest) VALUES($1,$2,$3)",[attempt.id,input.eventId,digest]);
      return {recorded:true,duplicate:false,authority:row.jurisdiction,taxYear:row.tax_year,worksheet:claimWorksheet};
    }));
  });
}
