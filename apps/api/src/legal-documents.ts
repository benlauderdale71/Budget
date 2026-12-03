import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { isIsoDate } from "@budgetcents/domain";
import { id, nowIso, randomToken, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, loadSpace, lockHousehold, requireMember, type Actor } from "./finance.js";
import { openProviderSecret, sealProviderSecret } from "./providers/secrets.js";
import { preparation, preparationDetails, taxInvestmentAmounts } from "./legal-preparation.js";
import { evidenceZip } from "./evidence-zip.js";
import { activeFilingAttempt, mountTaxFilingPartner } from "./tax-filing-partner.js";

const base = "/api/households/:hid/legal-documents";
const witnessInbox = "/api/households/:hid/estate-witnesses";
const witnessCode=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const kind = z.enum(["tax", "estate"]);
const version = z.number().int().positive();
const taxState = z.string().regex(/^(US|AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)$/);
const declaration = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tax"), title: z.string().trim().min(1).max(120), jurisdiction: taxState, taxYear: z.number().int().min(2000).max(2200) }),
  z.object({ kind: z.literal("estate"), title: z.string().trim().min(1).max(120), jurisdiction: taxState,
    documentType: z.enum(["advance-directive", "will", "power-of-attorney", "other"]) }),
]);
const docPurpose = z.enum(["draft", "signed", "submitted-return", "acknowledgment"]);
const actions = z.enum(["prepared", "submitted", "accepted", "rejected", "executed", "superseded", "revoked"]);
const checklistItems = {
  tax: ["income", "deductions", "payments", "review", "acknowledgment"],
  estate: ["form", "final-review", "signing", "storage"],
} as const;
const checklist = z.object({dueOn:z.string().refine(isIsoDate).nullable(),completed:z.array(z.string().max(30)).max(5),revision:z.number().int().nonnegative()});
const transitions: Record<string, readonly string[]> = {
  draft: ["prepared", "executed"],
  prepared: ["submitted", "executed"],
  submitted: ["accepted", "rejected"],
  rejected: ["submitted"],
  accepted: [],
  executed: ["superseded", "revoked"],
  superseded: [],
  revoked: [],
};
type RecordRow = { id: string; owner_user_id: string; household_id: string; space_id: string; title: string; kind: "tax" | "estate";
  jurisdiction: string; tax_year: number | null; document_type: string; status: string; revision: number; version: number; updated_at: string;
  sealed_checklist: string | null; sealed_preparation:string|null };

const metadata = "revision,purpose,filename,media_type,sha256,byte_count,created_at";
const summary = (row: RecordRow) => ({ id: row.id, title: row.title, kind: row.kind, jurisdiction: row.jurisdiction, taxYear: row.tax_year,
  documentType: row.document_type, status: row.status, revision: row.revision, version: row.version, updatedAt: row.updated_at });
const aad = (row: Pick<RecordRow,"household_id"|"owner_user_id"|"id">, rev: number) =>
  `legal-doc:${row.household_id}:${row.owner_user_id}:${row.id}:${rev}`;
const checklistContext = (row:RecordRow)=>`legal-checklist:${row.household_id}:${row.owner_user_id}:${row.id}`;
const preparationContext=(row:Pick<RecordRow,"household_id"|"owner_user_id"|"id">)=>
  `legal-preparation:${row.household_id}:${row.owner_user_id}:${row.id}`;

export function mountLegalDocumentCases(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void) {
  async function access(c: Context) {
    const me = await actor(c), hid = c.req.param("hid")!;
    if (me.privacyMode) throw new ApiError(403, "Show private records before opening document workspaces.");
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    c.header("Cache-Control", "no-store");
    return { me, hid, loaded };
  }
  async function read(c: Context) {
    const scope = await access(c);
    const [row] = await db.query<RecordRow>(`SELECT * FROM legal_document_cases WHERE id=$1 AND household_id=$2 AND space_id=$3 AND owner_user_id=$4`,
      [c.req.param("id"), scope.hid, scope.loaded.spaceId, scope.me.id]);
    if (!row) throw new ApiError(404, "Document case unavailable.");
    return { ...scope, row };
  }
  mountTaxFilingPartner(app,db,base,read,aad,row=>row.sealed_preparation?
    preparationDetails(preparation.parse(JSON.parse(openProviderSecret(row.sealed_preparation,preparationContext(row))))):null,limit);

  async function witnessAccess(c: Context) {
    const me=await actor(c),hid=c.req.param("hid")??null;
    if(me.privacyMode) throw new ApiError(403,"Show private records before reviewing witness requests.");
    if(hid) await requireMember(db,me.id,hid);
    c.header("Cache-Control","no-store");
    return {me,hid};
  }

  const witnessInboxFrom=`FROM estate_witness_requests r JOIN legal_document_cases c ON c.id=r.case_id
    JOIN users u ON u.id=c.owner_user_id AND u.deleted_at IS NULL
    JOIN memberships m ON m.household_id=c.household_id AND m.user_id=c.owner_user_id
    JOIN legal_document_revisions d ON d.case_id=c.id AND d.revision=r.revision
    JOIN users w ON w.id=r.witness_user_id AND w.email_verified_at IS NOT NULL AND w.deleted_at IS NULL
    WHERE ($1::text IS NULL OR c.household_id=$1) AND r.witness_user_id=$2 AND c.status IN ('draft','executed')
      AND r.withdrawn_at IS NULL AND c.revision=r.revision`;

  app.post("/api/estate-witness-code",async(c)=>{
    const {me}=await witnessAccess(c);
    limit(`estate-witness-code:${me.id}`,8);
    const [user]=await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL",[me.id]);
    if(!user) throw new ApiError(403,"Verify your email before creating a witness code.");
    const code=randomToken(),expiresAt=new Date(Date.now()+7*86400000).toISOString();
    await db.query(`INSERT INTO estate_witness_codes(user_id,code_hash,expires_at) VALUES($1,$2,$3)
      ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at`,[me.id,sha256(code),expiresAt]);
    return c.json({code,expiresAt},201);
  });

  async function listWitnessRequests(c:Context) {
    const {me,hid}=await witnessAccess(c);
    const requests=await db.query(`SELECT r.id,r.revision,r.signed_on,r.expires_at,r.decision,r.answered_at,
      c.jurisdiction,c.document_type,u.display_name AS requested_by,right(d.sha256,12) AS fingerprint
      ${witnessInboxFrom} AND (r.expires_at>$3 OR r.answered_at IS NOT NULL) ORDER BY r.requested_at DESC LIMIT 40`,[hid,me.id,nowIso()]);
    return c.json({requests});
  }

  async function answerWitnessRequest(c:Context) {
    const input=z.discriminatedUnion("decision",[
      z.object({decision:z.literal("declined")}),
      z.object({decision:z.literal("confirmed"),witnessedInPerson:z.literal(true)}),
    ]).parse(await c.req.json());
    const {me,hid}=await witnessAccess(c);
    const requestId=z.string().uuid().parse(c.req.param("requestId"));
    limit(`estate-witness-response:${me.id}`,20);
    return c.json(await db.tx(async()=>{
      const [match]=await db.query<{household_id:string}>(`SELECT c.household_id ${witnessInboxFrom} AND r.id=$3`,[hid,me.id,requestId]);
      if(!match) throw new ApiError(404,"Witness request unavailable.");
      await lockHousehold(db,match.household_id);
      if(hid) await requireMember(db,me.id,hid);
      const [current]=await db.query<{decision:string|null;expires_at:string}>(`SELECT r.decision,r.expires_at ${witnessInboxFrom} AND r.id=$3`,[match.household_id,me.id,requestId]);
      if(!current) throw new ApiError(404,"Witness request unavailable.");
      if(current.decision===input.decision) return {decision:current.decision};
      const at=nowIso();
      if(current.decision || current.expires_at<=at) throw new ApiError(409,"This witness request has closed.");
      await db.query("UPDATE estate_witness_requests SET decision=$1,answered_at=$2 WHERE id=$3",[input.decision,at,requestId]);
      return {decision:input.decision};
    }));
  }
  for(const path of [witnessInbox,"/api/estate-witnesses"]) {
    app.get(path,listWitnessRequests);
    app.post(`${path}/:requestId`,bodyLimit({maxSize:1024}),answerWitnessRequest);
  }

  app.post(`${base}/:id/witnesses`,bodyLimit({maxSize:1024}),async(c)=>{
    const input=z.discriminatedUnion("action",[
      z.object({action:z.literal("request"),version,witness:z.string().uuid().optional(),contactCode:witnessCode.optional(),
        signedOn:z.string().refine(isIsoDate),consent:z.literal(true)}).refine((item)=>Boolean(item.witness)!==Boolean(item.contactCode)),
      z.object({action:z.literal("withdraw"),requestId:z.string().uuid()}),
    ]).parse(await c.req.json());
    const {me,hid}=await access(c);
    limit(`estate-witness-request:${me.id}`,20);
    return c.json(await db.tx(async()=>{
      await lockHousehold(db,hid);
      const {row,loaded}=await read(c);
      assertWrite(loaded.member);
      if(row.kind!=="estate") throw new ApiError(404,"Estate case unavailable.");
      const at=nowIso();
      if(input.action==="withdraw") {
        const [result]=await db.query(`UPDATE estate_witness_requests SET withdrawn_at=$1 WHERE case_id=$2 AND id=$3
          AND answered_at IS NULL AND withdrawn_at IS NULL RETURNING id`,[at,row.id,input.requestId]);
        if(!result) throw new ApiError(409,"The witness request has already closed.");
        return {withdrawn:true};
      }
      if(input.version!==row.version || !["draft","executed"].includes(row.status)) throw new ApiError(409,"Reload the current estate case.");
      if(input.signedOn>loaded.input.asOf) throw new ApiError(400,"Use a past or current signing date.");
      const [doc]=await db.query("SELECT 1 FROM legal_document_revisions WHERE case_id=$1 AND revision=$2 AND purpose='signed'",[row.id,row.revision]);
      if(!doc) throw new ApiError(409,"Upload the signed copy as the current revision first.");
      const codeHash=input.contactCode?sha256(input.contactCode):null;
      if(codeHash) {
        const [used]=await db.query<{id:string;signed_on:string}>(`SELECT id,signed_on FROM estate_witness_requests
          WHERE case_id=$1 AND revision=$2 AND contact_code_hash=$3 AND withdrawn_at IS NULL`,[row.id,row.revision,codeHash]);
        if(used) {
          if(used.signed_on!==input.signedOn) throw new ApiError(409,"This witness code was used for a different signing date.");
          return {id:used.id,duplicate:true};
        }
      }
      const [witness]=codeHash?await db.query<{user_id:string}>(`DELETE FROM estate_witness_codes k USING users u
        WHERE k.code_hash=$1 AND k.expires_at>$2 AND u.id=k.user_id AND u.email_verified_at IS NOT NULL AND u.deleted_at IS NULL
        RETURNING k.user_id`,[codeHash,at]):await db.query<{user_id:string}>(`SELECT m.user_id FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.household_id=$1 AND m.user_id=$2 AND u.email_verified_at IS NOT NULL AND u.deleted_at IS NULL`,[hid,input.witness]);
      if(!witness||witness.user_id===me.id) throw new ApiError(400,"Choose a different verified witness or enter their valid, unused witness code.");
      const [prior]=await db.query<{id:string;signed_on:string;decision:string|null;expires_at:string}>(`SELECT id,signed_on,decision,expires_at FROM estate_witness_requests
        WHERE case_id=$1 AND revision=$2 AND witness_user_id=$3 AND withdrawn_at IS NULL`,[row.id,row.revision,witness.user_id]);
      if(prior && (prior.decision || prior.expires_at>at)) {
        if(prior.signed_on!==input.signedOn) throw new ApiError(409,"An open or answered request already uses a different signing date.");
        return {id:prior.id,duplicate:true};
      }
      if(prior) await db.query("UPDATE estate_witness_requests SET withdrawn_at=$1 WHERE id=$2",[at,prior.id]);
      const [count]=await db.query<{count:number}>("SELECT count(*)::int AS count FROM estate_witness_requests WHERE case_id=$1 AND revision=$2",[row.id,row.revision]);
      if(count.count>=20) throw new ApiError(409,"This signed revision has reached its witness request limit.");
      const requestId=id();
      await db.query(`INSERT INTO estate_witness_requests(id,case_id,revision,witness_user_id,signed_on,requested_at,expires_at,contact_code_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[requestId,row.id,row.revision,witness.user_id,input.signedOn,at,new Date(Date.parse(at)+14*86400000).toISOString(),codeHash]);
      return {id:requestId,duplicate:false};
    }));
  });

  app.get(base, async (c) => {
    const { me, hid, loaded } = await access(c);
    const choice = kind.parse(c.req.query("kind"));
    const rows = await db.query<RecordRow>(`SELECT * FROM legal_document_cases WHERE household_id=$1 AND space_id=$2 AND owner_user_id=$3
      AND kind=$4 ORDER BY updated_at DESC LIMIT 100`, [hid, loaded.spaceId, me.id, choice]);
    return c.json({ cases: rows.map(summary), configured: /^[a-f0-9]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY ?? "") });
  });
  app.post(base, bodyLimit({ maxSize: 4000 }), async (c) => {
    const input = declaration.parse(await c.req.json());
    const { me, hid } = await access(c);
    limit(`legal-create:${me.id}`, 12);
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { loaded } = await access(c);
      assertWrite(loaded.member);
      if (input.kind === "tax" && input.taxYear > Number(loaded.input.asOf.slice(0, 4))) throw new ApiError(400, "Choose a tax year that has started.");
      if (input.kind === "estate" && input.jurisdiction === "US") throw new ApiError(400, "Choose the state governing the document.");
      const [created] = await db.query<RecordRow>(`INSERT INTO legal_document_cases(id,household_id,space_id,owner_user_id,kind,title,jurisdiction,tax_year,document_type,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING *`,
      [id(), hid, loaded.spaceId, me.id, input.kind, input.title, input.jurisdiction,
        input.kind === "tax" ? input.taxYear : null, input.kind === "estate" ? input.documentType : "individual-return", nowIso()]);
      if (!created) throw new ApiError(409, "A case already exists for this tax year and filing authority.");
      return summary(created);
    }), 201);
  });
  app.get(`${base}/:id`, async (c) => {
    const { row } = await read(c);
    const documents = await db.query(`SELECT ${metadata} FROM legal_document_revisions WHERE case_id=$1 ORDER BY revision DESC`, [row.id]);
    const history = await db.query(`SELECT version,status,document_revision,date,detail,created_at FROM legal_document_events WHERE case_id=$1 ORDER BY version DESC`, [row.id]);
    const saved=row.sealed_checklist?checklist.parse(JSON.parse(openProviderSecret(row.sealed_checklist,checklistContext(row)))):null;
    const current=saved && row.kind==="estate" && saved.revision!==row.revision ? {...saved,completed:[]} : saved;
    const witnesses=row.kind==="estate"?await db.query(`SELECT r.id,r.revision,r.signed_on,r.expires_at,r.withdrawn_at,
      r.decision,r.answered_at,u.display_name AS witness_name,right(d.sha256,12) AS fingerprint
      FROM estate_witness_requests r JOIN users u ON u.id=r.witness_user_id
      JOIN legal_document_revisions d ON d.case_id=r.case_id AND d.revision=r.revision WHERE r.case_id=$1
      ORDER BY r.requested_at DESC LIMIT 60`,[row.id]):[];
    const draft=row.sealed_preparation?preparationDetails(preparation.parse(JSON.parse(openProviderSecret(row.sealed_preparation,preparationContext(row))))):null;
    return c.json({ case: summary(row), documents, history, checklist:current, witnesses, preparation:draft });
  });
  app.get(`${base}/:id/filing-packet`,async(c)=>{
    const {row,me}=await read(c);
    if(row.kind!=="tax") throw new ApiError(404,"Tax filing case unavailable.");
    limit(`legal-filing-packet:${me.id}`,12);
    const draft=row.sealed_preparation
      ? preparationDetails(preparation.parse(JSON.parse(openProviderSecret(row.sealed_preparation,preparationContext(row)))))
      : null;
    const readiness=row.sealed_checklist
      ? checklist.parse(JSON.parse(openProviderSecret(row.sealed_checklist,checklistContext(row))))
      : null;
    const events=await db.query<{status:string;document_revision:number|null;date:string;detail:string}>(`
      SELECT status,document_revision,date,detail FROM legal_document_events WHERE case_id=$1 AND version<=$2
      ORDER BY version`,[row.id,row.version]);
    const recordedRevisions=[...new Set([...events].reverse().flatMap((event)=>event.document_revision??[]))].slice(0,5);
    const documents=await db.query<{revision:number;purpose:string;filename:string;sha256:string;encrypted_payload:string}>(`
      SELECT revision,purpose,filename,sha256,encrypted_payload FROM legal_document_revisions
      WHERE case_id=$1 AND revision<=$2 AND (
        revision=ANY($3::int[]) OR revision IN (
          SELECT max(revision) FROM legal_document_revisions WHERE case_id=$1 AND revision<=$2 GROUP BY purpose
        )
      ) ORDER BY purpose,revision DESC`,[row.id,row.revision,recordedRevisions]);
    const files=documents.map((document)=>({
      name:`documents/${document.purpose}-${document.revision}.pdf`,
      bytes:Buffer.from(openProviderSecret(document.encrypted_payload,aad(row,document.revision)),"base64"),
    }));
    const manifest={
      title:row.title,authority:row.jurisdiction,taxYear:row.tax_year,status:row.status,version:row.version,
      readiness,worksheet:draft,events,
      documents:documents.map(({revision,purpose,filename,sha256},index)=>({revision,purpose,filename,sha256,path:files[index].name})),
    };
    const packet=evidenceZip([
      {name:"Read-me.txt",bytes:Buffer.from(
        "Budget HQ Pro filing packet\n\nThis ZIP contains the saved preparation worksheet when available, filing history, up to five recent PDFs cited in that history and the latest saved PDF for each document purpose. Download older revisions individually from the case. Use your authorized filing service to sign and transmit your return and save the acknowledgment. Keep this packet private.\n")},
      {name:"Case-summary.json",bytes:Buffer.from(JSON.stringify(manifest,null,2))},
      ...files,
    ]);
    return c.body(new Uint8Array(packet),200,{
      "Content-Type":"application/zip","Content-Disposition":`attachment; filename="tax-${row.jurisdiction}-${row.tax_year}.zip"`,
      "Cache-Control":"no-store",
    });
  });
  app.get(`${base}/:id/execution-packet`,async(c)=>{
    const {row,me}=await read(c);
    if(row.kind!=="estate") throw new ApiError(404,"Estate case unavailable.");
    limit(`legal-execution-packet:${me.id}`,12);
    const [execution]=await db.query<{document_revision:number;date:string;detail:string;created_at:string}>(`
      SELECT document_revision,date,detail,created_at FROM legal_document_events
      WHERE case_id=$1 AND version<=$2 AND status='executed' ORDER BY version DESC LIMIT 1`,[row.id,row.version]);
    if(!execution) throw new ApiError(409,"Record execution against a signed revision before downloading its packet.");
    const [signed]=await db.query<{filename:string;sha256:string;encrypted_payload:string}>(`
      SELECT filename,sha256,encrypted_payload FROM legal_document_revisions
      WHERE case_id=$1 AND revision=$2 AND purpose='signed'`,[row.id,execution.document_revision]);
    if(!signed) throw new ApiError(404,"The recorded signed revision is unavailable.");
    const witnesses=await db.query(`
      SELECT u.display_name AS name,r.signed_on,r.answered_at FROM estate_witness_requests r
      JOIN users u ON u.id=r.witness_user_id
      WHERE r.case_id=$1 AND r.revision=$2 AND r.signed_on=$3 AND r.withdrawn_at IS NULL AND r.decision='confirmed'
      ORDER BY r.answered_at,r.id`,[row.id,execution.document_revision,execution.date]);
    const events=await db.query(`
      SELECT status,date,detail FROM legal_document_events WHERE case_id=$1 AND version<=$2
      AND status IN ('superseded','revoked') ORDER BY version`,[row.id,row.version]);
    const packet=evidenceZip([
      {name:"Read-me.txt",bytes:Buffer.from("Budget HQ Pro estate execution record\n\nThis private archive contains the exact signed PDF attached to the recorded execution. Any confirmations are separate records of in-person witnessing. Consult the status in the case summary before relying on an older copy.\n")},
      {name:"Execution-record.json",bytes:Buffer.from(JSON.stringify({
        title:row.title,jurisdiction:row.jurisdiction,documentType:row.document_type,status:row.status,
        execution,events,witnesses,document:{filename:signed.filename,sha256:signed.sha256,path:"Signed-document.pdf"},
      },null,2))},
      {name:"Signed-document.pdf",bytes:Buffer.from(openProviderSecret(signed.encrypted_payload,aad(row,execution.document_revision)),"base64")},
    ]);
    return c.body(new Uint8Array(packet),200,{"Content-Type":"application/zip",
      "Content-Disposition":'attachment; filename="estate-execution-record.zip"',"Cache-Control":"no-store"});
  });
  app.put(`${base}/:id/preparation`,bodyLimit({maxSize:65536}),async(c)=>{
    const input=z.object({version,draft:preparation.nullable()}).parse(await c.req.json());
    const {hid}=await access(c);
    return c.json(await db.tx(async()=>{
      await lockHousehold(db,hid);
      const {row,loaded}=await read(c);
      assertWrite(loaded.member);
      if(input.version!==row.version) throw new ApiError(409,"Reload the current case before saving preparation details.");
      if(input.draft?.form==="us-1040-w2-2025") {
        if(row.kind!=="tax"||row.jurisdiction!=="US"||row.tax_year!==2025||!["draft","prepared"].includes(row.status)) {
          throw new ApiError(400,"This worksheet is for an open 2025 federal return case.");
        }
        if(input.draft.withholdingMinor>input.draft.wagesMinor) throw new ApiError(400,"Federal income tax withholding cannot exceed reported wages in this worksheet.");
        const {interestMinor,dividendsMinor,exemptInterestMinor}=taxInvestmentAmounts(input.draft);
        const distributions=input.draft.capitalDistributionsMinor;
        if(distributions&&!input.draft.capitalDistributionsReviewed) {
          throw new ApiError(400,"Confirm that the capital gain distributions meet the Form 1040 instructions for reporting without Schedule D.");
        }
        if(input.draft.wagesMinor+interestMinor+dividendsMinor+distributions+input.draft.unemploymentMinor>20_000_000) {
          throw new ApiError(400,"The federal worksheet supports up to $200,000 of total taxable income before deductions.");
        }
        if(input.draft.qualifiedDividendsMinor>dividendsMinor) {
          throw new ApiError(400,"Qualified dividends cannot exceed total ordinary dividends.");
        }
        if(input.draft.investmentWithholdingMinor>interestMinor+dividendsMinor+exemptInterestMinor+distributions) {
          throw new ApiError(400,"Form 1099 withholding cannot exceed the investment income reported in this worksheet.");
        }
        if(input.draft.unemploymentWithholdingMinor>input.draft.unemploymentMinor) {
          throw new ApiError(400,"Unemployment withholding cannot exceed reported unemployment compensation.");
        }
      }
      if(input.draft?.form==="al-40-w2-2025") {
        if(row.kind!=="tax"||row.jurisdiction!=="AL"||row.tax_year!==2025||!["draft","prepared"].includes(row.status)) {
          throw new ApiError(400,"This worksheet is for an open 2025 Alabama return case.");
        }
        if(input.draft.withholdingMinor>input.draft.wagesMinor) throw new ApiError(400,"Alabama withholding cannot exceed reported wages in this worksheet.");
      }
      if(input.draft?.form==="al-advance-directive") {
        if(row.kind!=="estate"||row.jurisdiction!=="AL"||row.document_type!=="advance-directive"||row.status!=="draft") {
          throw new ApiError(400,"This worksheet is for a draft Alabama advance directive.");
        }
        const {declarant,proxy,alternate,proxyAuthority}=input.draft;
        const names=[declarant,proxy,alternate].filter(Boolean).map((name)=>name.toLowerCase());
        if(new Set(names).size!==names.length || (!proxy&&alternate) || (proxy&&proxyAuthority==="no-proxy") ||
          (!proxy&&!["no-proxy","undecided"].includes(proxyAuthority))) throw new ApiError(400,"Review the primary and alternate proxy choices.");
      }
      if(input.draft?.form==="tn-advance-directive") {
        if(row.kind!=="estate"||row.jurisdiction!=="TN"||row.document_type!=="advance-directive"||row.status!=="draft") {
          throw new ApiError(400,"This worksheet is for a draft Tennessee advance directive.");
        }
        const {declarant,agent,alternate,agentAuthority}=input.draft;
        const names=[declarant,agent?.name,alternate?.name].flatMap((name)=>name?[name.toLowerCase()]:[]);
        if(new Set(names).size!==names.length||(!agent&&(alternate||agentAuthority!=="undecided"))) {
          throw new ApiError(400,"Review the primary and alternate agent choices.");
        }
      }
      if(input.draft?.form==="al-financial-poa") {
        if(row.kind!=="estate"||row.jurisdiction!=="AL"||row.document_type!=="power-of-attorney"||row.status!=="draft") {
          throw new ApiError(400,"This worksheet is for a draft Alabama power of attorney.");
        }
        const {principal,agent,successor,secondSuccessor,general,specific}=input.draft;
        const names=[principal,agent,successor,secondSuccessor].flatMap((person)=>person?[person.name.toLowerCase()]:[]);
        if(new Set(names).size!==names.length||(!successor&&secondSuccessor)||
          new Set(general).size!==general.length||new Set(specific).size!==specific.length) {
          throw new ApiError(400,"Review the agent order and authority selections.");
        }
      }
      const sealed=input.draft?sealProviderSecret(JSON.stringify(input.draft),preparationContext(row)):null;
      await db.query("UPDATE legal_document_cases SET sealed_preparation=$1,version=version+1,updated_at=$2 WHERE id=$3",[sealed,nowIso(),row.id]);
      return {ok:true};
    }));
  });
  app.put(`${base}/:id/checklist`,bodyLimit({maxSize:2048}),async(c)=>{
    const input=checklist.extend({version}).parse(await c.req.json());
    const {hid}=await access(c);
    return c.json(await db.tx(async()=>{
      await lockHousehold(db,hid);
      const {row,loaded}=await read(c);
      assertWrite(loaded.member);
      if(input.version!==row.version || input.revision!==row.revision) throw new ApiError(409,"Reload the current document case before saving the checklist.");
      const allowed=new Set<string>(checklistItems[row.kind]);
      if(input.completed.some((item)=>!allowed.has(item)) || new Set(input.completed).size!==input.completed.length) {
        throw new ApiError(400,"Choose checklist items that belong to this case.");
      }
      const sealed=sealProviderSecret(JSON.stringify(checklist.parse(input)),checklistContext(row));
      await db.query(`UPDATE legal_document_cases SET sealed_checklist=$1,version=version+1,updated_at=$2 WHERE id=$3`,[sealed,nowIso(),row.id]);
      return {ok:true};
    }));
  });
  app.delete(`${base}/:id`, bodyLimit({ maxSize: 1500 }), async (c) => {
    const input = z.object({ version, confirmation: z.literal("DELETE") }).parse(await c.req.json());
    const { hid } = await access(c);
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { row, loaded } = await read(c);
      assertWrite(loaded.member);
      if (row.version !== input.version) throw new ApiError(409, "Reload the document case before deleting it.");
      if(row.kind==="tax"&&await activeFilingAttempt(db,row.id)) {
        throw new ApiError(409,"Close the filing handoff or wait for the provider's acknowledgment before deleting the case.");
      }
      await db.query("DELETE FROM legal_document_cases WHERE id=$1", [row.id]);
      return { deleted: true };
    }));
  });
  app.post(`${base}/:id/revisions`, bodyLimit({ maxSize: 5_650_000 }), async (c) => {
    const input = z.object({ version, purpose: docPurpose, filename: z.string().trim().min(1).max(160),
      data: z.string().max(5_600_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).parse(await c.req.json());
    const { me, hid } = await access(c);
    limit(`legal-upload:${me.id}`, 10);
    const data = Buffer.from(input.data, "base64");
    if (data.length > 4_000_000 || data.toString("base64") !== input.data || data.subarray(0, 5).toString() !== "%PDF-" ||
      !data.subarray(-2048).includes(Buffer.from("%%EOF"))) throw new ApiError(400, "Upload a PDF under 4 MB.");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { row, loaded } = await read(c);
      assertWrite(loaded.member);
      if (row.version !== input.version || row.revision >= 40 || ["revoked", "superseded"].includes(row.status)) {
        throw new ApiError(409, "Reload the current document case or create a new one for further changes.");
      }
      if(row.kind==="tax"&&(row.revision>=39||input.purpose==="acknowledgment")&&await activeFilingAttempt(db,row.id)) {
        throw new ApiError(409,"An active filing handoff is waiting for the provider's acknowledgment.");
      }
      if ((row.kind === "tax" && input.purpose === "signed") ||
        (row.kind === "estate" && !["draft", "signed"].includes(input.purpose))) throw new ApiError(400, "Choose a document purpose that belongs to this case.");
      const filename = input.filename.replace(/[^a-zA-Z0-9_. -]/g, "_");
      const hash = createHash("sha256").update(data).digest("hex");
      const [existing] = await db.query<{ revision: number }>("SELECT revision FROM legal_document_revisions WHERE case_id=$1 AND purpose=$2 AND sha256=$3",
        [row.id, input.purpose, hash]);
      if (existing) return { revision: existing.revision, duplicate: true };
      const revision = row.revision + 1;
      const at = nowIso();
      await db.query(`INSERT INTO legal_document_revisions(case_id,revision,purpose,filename,media_type,encrypted_payload,sha256,byte_count,created_at)
        VALUES($1,$2,$3,$4,'application/pdf',$5,$6,$7,$8)`, [row.id, revision, input.purpose, filename,
        sealProviderSecret(input.data, aad(row, revision)), hash, data.length, at]);
      await db.query("UPDATE legal_document_cases SET revision=$1,version=version+1,updated_at=$2 WHERE id=$3", [revision, at, row.id]);
      return { revision, duplicate: false };
    }), 201);
  });
  app.get(`${base}/:id/revisions/:revision`, async (c) => {
    const { row } = await read(c);
    const revision = z.coerce.number().int().min(1).max(40).parse(c.req.param("revision"));
    const [doc] = await db.query<{ filename: string; encrypted_payload: string }>(
      "SELECT filename,encrypted_payload FROM legal_document_revisions WHERE case_id=$1 AND revision=$2", [row.id, revision]);
    if (!doc) throw new ApiError(404, "Document revision unavailable.");
    return c.body(new Uint8Array(Buffer.from(openProviderSecret(doc.encrypted_payload, aad(row, revision)), "base64")), 200, {
      "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${doc.filename}"`, "Cache-Control": "no-store",
    });
  });
  app.post(`${base}/:id/status`, bodyLimit({ maxSize: 4000 }), async (c) => {
    const input = z.object({ version, status: actions, date: z.string().refine(isIsoDate), documentRevision: z.number().int().min(1).max(40).optional(),
      detail: z.string().trim().min(1).max(600), witnessed: z.literal(true).optional(), reviewed: z.literal(true) }).parse(await c.req.json());
    const { hid } = await access(c);
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { row, loaded } = await read(c);
      assertWrite(loaded.member);
      if (input.version !== row.version || !transitions[row.status]?.includes(input.status)) throw new ApiError(409, "Reload the case and choose an available status.");
      if(row.kind==="tax"&&await activeFilingAttempt(db,row.id)) {
        throw new ApiError(409,"This case is waiting for the filing partner.");
      }
      if ((row.kind === "tax" && ["executed", "superseded", "revoked"].includes(input.status)) ||
        (row.kind === "estate" && !["executed", "superseded", "revoked"].includes(input.status))) throw new ApiError(400, "Choose a status for this kind of case.");
      const [last] = await db.query<{ date: string }>("SELECT date FROM legal_document_events WHERE case_id=$1 ORDER BY version DESC LIMIT 1", [row.id]);
      if (input.date > loaded.input.asOf || (last && input.date < last.date)) throw new ApiError(400, "Enter a date on or before today and after the prior event.");
      const [document] = input.documentRevision ? await db.query<{ purpose: string }>("SELECT purpose FROM legal_document_revisions WHERE case_id=$1 AND revision=$2",
        [row.id, input.documentRevision]) : [];
      if (input.documentRevision && !document) throw new ApiError(404, "Document revision unavailable.");
      if (input.status === "executed" && (document?.purpose !== "signed" || !input.witnessed)) {
        throw new ApiError(400, "Attach the signed revision and confirm that the applicable signing formalities were completed.");
      }
      if (["accepted", "rejected"].includes(input.status) && document?.purpose !== "acknowledgment") {
        throw new ApiError(400, "Attach the filing provider's acceptance or rejection acknowledgment.");
      }
      if(input.status==="submitted" && document && document.purpose!=="submitted-return") {
        throw new ApiError(400,"Attach the return that was submitted.");
      }
      if(["accepted","rejected"].includes(input.status)) {
        const [used]=await db.query(`
          SELECT 1 FROM legal_document_events WHERE case_id=$1 AND document_revision=$2 AND status IN ('accepted','rejected')
        `,[row.id,input.documentRevision]);
        if(used) throw new ApiError(409,"Attach a new acknowledgment for the latest submission.");
      }
      const now = nowIso();
      await db.query(`INSERT INTO legal_document_events(case_id,version,status,document_revision,date,detail,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [row.id, row.version + 1, input.status, input.documentRevision ?? null, input.date, input.detail, now]);
      const [updated] = await db.query<RecordRow>("UPDATE legal_document_cases SET status=$1,version=version+1,updated_at=$2 WHERE id=$3 RETURNING *",
        [input.status, now, row.id]);
      return summary(updated);
    }));
  });
}
