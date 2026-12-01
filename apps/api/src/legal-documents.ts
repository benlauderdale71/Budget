import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { isIsoDate } from "@budgetcents/domain";
import { id, nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { openProviderSecret, sealProviderSecret } from "./providers/secrets.js";

const base = "/api/households/:hid/legal-documents";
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
  sealed_checklist: string | null };

const metadata = "revision,purpose,filename,media_type,sha256,byte_count,created_at";
const summary = (row: RecordRow) => ({ id: row.id, title: row.title, kind: row.kind, jurisdiction: row.jurisdiction, taxYear: row.tax_year,
  documentType: row.document_type, status: row.status, revision: row.revision, version: row.version, updatedAt: row.updated_at });
const aad = (row: RecordRow, rev: number) => `legal-doc:${row.household_id}:${row.owner_user_id}:${row.id}:${rev}`;
const checklistContext = (row:RecordRow)=>`legal-checklist:${row.household_id}:${row.owner_user_id}:${row.id}`;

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
    return c.json({ case: summary(row), documents, history, checklist:current });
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
      const now = nowIso();
      await db.query(`INSERT INTO legal_document_events(case_id,version,status,document_revision,date,detail,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [row.id, row.version + 1, input.status, input.documentRevision ?? null, input.date, input.detail, now]);
      const [updated] = await db.query<RecordRow>("UPDATE legal_document_cases SET status=$1,version=version+1,updated_at=$2 WHERE id=$3 RETURNING *",
        [input.status, now, row.id]);
      return summary(updated);
    }));
  });
}
