import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isIsoDate } from "@budgetcents/domain";
import { z } from "zod";
import { id, nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { mailConfigured, queueAccountMail } from "./providers/mail.js";
import { sealProviderSecret } from "./providers/secrets.js";
import { creditFile, creditReportScope, manualCreditScore, readCreditReport, saveCreditReport, type ReportRow } from "./credit-report-history.js";

export const creditBureau = z.enum(["Equifax", "Experian", "TransUnion"]);
export const creditMetrics = z.object({
  openAccounts: z.number().int().min(0).max(1000),
  hardInquiries: z.number().int().min(0).max(1000),
  derogatoryItems: z.number().int().min(0).max(1000),
  collections: z.number().int().min(0).max(1000),
  reportedBalanceMinor: z.number().int().min(0).max(1e11),
}).strict();
export const creditReviewAad = (ids: string[], row: { id: string; bureau: string; report_date: string }) =>
  JSON.stringify(["credit-review", ...ids, row.id, row.bureau, row.report_date]);

const base = "/api/households/:hid/credit-reviews/monitoring";
const eventPath = "/api/webhooks/credit-monitoring";
const date = z.string().refine(isIsoDate);
const alert = z.enum(["new-account", "hard-inquiry", "collection", "derogatory-change", "report-change"]);
const eventEnvelope = { eventId: z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/), enrollment: z.string().regex(/^[\w-]{43}$/) };
const eventSchema = z.discriminatedUnion("type", [
  z.object({ ...eventEnvelope, type: z.literal("enrolled") }).strict(),
  z.object({ ...eventEnvelope, type: z.literal("closed") }).strict(),
  z.object({ ...eventEnvelope, type: z.literal("report"), bureau: creditBureau, date, metrics: creditMetrics, details:creditFile.optional() }).strict(),
  z.object({ ...eventEnvelope, type: z.literal("alert"), bureau: creditBureau, date, alert }).strict(),
]);
type Enrollment = {
  id: string; user_id: string; household_id: string; space_id: string; status: "pending" | "active" | "closed";
  enrolled_at: string | null; expires_at: string; email_alerts: boolean;
  details_consent_at:string|null;
};

export const creditPartnerConfigured = () => Boolean(settings());
function settings() {
  const encryption = process.env.BUDGETCENTS_PROVIDER_KEY ?? "";
  const key = process.env.BUDGETCENTS_CREDIT_PARTNER_WEBHOOK_SECRET ?? "";
  if (!/^[\da-f]{64}$/i.test(encryption) || !/^[\da-f]{64}$/i.test(key)) return null;
  try {
    const url = new URL(process.env.BUDGETCENTS_CREDIT_PARTNER_ENROLLMENT_URL ?? "");
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port) return null;
    return { url, secret: Buffer.from(key, "hex") };
  } catch { return null; }
}

function authenticatedEvent(key: Buffer, timestamp: string, signature: string, raw: string) {
  return /^\d{10}$/.test(timestamp) && /^[a-f\d]{64}$/i.test(signature) &&
    Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300 &&
    timingSafeEqual(Buffer.from(signature, "hex"), createHmac("sha256", key).update(`${timestamp}.${raw}`).digest());
}

export function mountCreditMonitoring(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void) {
  async function scope(c: Context) {
    const me = await actor(c), hid = c.req.param("hid")!;
    if (me.privacyMode) throw new ApiError(403, "Show private records to review credit monitoring.");
    const { spaceId } = await loadSpace(db, me, hid, c.req.query("spaceId"));
    c.header("Cache-Control", "no-store");
    return { me, hid, spaceId, key:[me.id,hid,spaceId] };
  }
  const owner = "user_id=$1 AND household_id=$2 AND space_id=$3";

  app.get(base, async (c) => {
    const scoped = await scope(c);
    const [enrollment] = await db.query<Enrollment>(`SELECT id,status,enrolled_at,expires_at,email_alerts,details_consent_at FROM credit_monitoring_enrollments
      WHERE ${owner} ORDER BY created_at DESC,id DESC LIMIT 1`, scoped.key);
    const alerts = await db.query(`SELECT a.event_id,a.enrollment_id,a.bureau,a.event_date,a.alert FROM credit_monitoring_events a
      JOIN credit_monitoring_enrollments e ON e.id=a.enrollment_id WHERE e.user_id=$1 AND e.household_id=$2 AND e.space_id=$3
        AND a.alert IS NOT NULL ORDER BY a.event_date DESC,a.created_at DESC LIMIT 80`, scoped.key);
    const pending=enrollment?.status==="pending"&&enrollment.expires_at>nowIso()?enrollment:null;
    const status=pending?"pending":enrollment?.status==="active"?"active":"closed";
    return c.json({ available: Boolean(settings()), mailAvailable: mailConfigured(), enrolledAt: enrollment?.enrolled_at ?? null,
      status,pending:pending?{id:pending.id,expiresAt:pending.expires_at}:null,
      emailAlerts:enrollment?.status==="active"&&enrollment.email_alerts,
      detailsConsent:enrollment?.status==="active"&&!!enrollment.details_consent_at,alerts });
  });

  app.post(base, bodyLimit({ maxSize:1024 }), async (c) => {
    const scoped = await scope(c), config = settings();
    if (!config) throw new ApiError(503, "Credit monitoring partner enrollment is unavailable.");
    const input = z.object({ consent:z.literal(true), emailAlerts:z.boolean(),reportDetails:z.boolean().default(false) }).parse(await c.req.json());
    limit(`credit-monitoring-enroll:${scoped.me.id}`, 8);
    const challenge = randomBytes(32).toString("base64url");
    const at = nowIso();
    const enrollmentId=id(),expiresAt=new Date(Date.parse(at)+30*60_000).toISOString();
    await db.tx(async () => {
      await lockHousehold(db, scoped.hid);
      await loadSpace(db, scoped.me, scoped.hid, scoped.spaceId);
      const [user] = await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL", [scoped.me.id]);
      if (!user) throw new ApiError(403, "Verify your email before enrolling.");
      const [active] = await db.query(`SELECT 1 FROM credit_monitoring_enrollments WHERE ${owner} AND status='active'`, scoped.key);
      if (active) throw new ApiError(409, "Credit monitoring is already active here.");
      await db.query(`UPDATE credit_monitoring_enrollments SET status='closed' WHERE ${owner} AND status='pending'`, scoped.key);
      await db.query(`INSERT INTO credit_monitoring_enrollments(id,user_id,household_id,space_id,challenge_hash,status,created_at,expires_at,email_alerts,details_consent_at)
        VALUES($1,$2,$3,$4,$5,'pending',$6,$7,$8,$9)`,[enrollmentId,...scoped.key,sha256(challenge),at,
        expiresAt,input.emailAlerts&&mailConfigured(),input.reportDetails?at:null]);
    });
    config.url.searchParams.set("enrollment", challenge);
    if(input.reportDetails) config.url.searchParams.set("report_details","requested");
    return c.json({ url:config.url.toString(),id:enrollmentId,expiresAt },201);
  });

  app.delete(base, async (c) => {
    const scoped = await scope(c);
    await db.tx(async()=>{
      await lockHousehold(db, scoped.hid);
      await loadSpace(db, scoped.me, scoped.hid, scoped.spaceId);
      await db.query(`UPDATE outbox SET transport_status='expired' WHERE transport_status='queued' AND id IN
        (SELECT a.mail_id FROM credit_monitoring_events a JOIN credit_monitoring_enrollments e ON e.id=a.enrollment_id
          WHERE e.user_id=$1 AND e.household_id=$2 AND e.space_id=$3)`,scoped.key);
      await db.query(`UPDATE credit_monitoring_enrollments SET status='closed' WHERE ${owner} AND status<>'closed'`, scoped.key);
    });
    return c.json({ ok:true });
  });
  app.put(`${base}/preferences`,bodyLimit({maxSize:256}),async(c)=>{
    const scoped=await scope(c);
    const {emailAlerts}=z.object({emailAlerts:z.boolean()}).strict().parse(await c.req.json());
    limit(`credit-monitoring-preferences:${scoped.me.id}`,20);
    await db.tx(async()=>{
      await lockHousehold(db,scoped.hid);
      await loadSpace(db,scoped.me,scoped.hid,scoped.spaceId);
      if(emailAlerts) {
        if(!mailConfigured()) throw new ApiError(503,"Email delivery is unavailable.");
        const [user]=await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL",[scoped.me.id]);
        if(!user) throw new ApiError(403,"Verify your email before enabling alerts.");
      }
      const [active]=await db.query<{id:string}>(`UPDATE credit_monitoring_enrollments SET email_alerts=$4
        WHERE ${owner} AND status='active' RETURNING id`,[...scoped.key,emailAlerts]);
      if(!active) throw new ApiError(409,"Credit monitoring is not active for this enrollment.");
      if(!emailAlerts) await db.query(`UPDATE outbox SET transport_status='expired' WHERE transport_status='queued' AND id IN
        (SELECT mail_id FROM credit_monitoring_events WHERE enrollment_id=$1)`,[active.id]);
    });
    return c.json({emailAlerts});
  });
  app.put(`${base}/report-consent`,bodyLimit({maxSize:256}),async(c)=>{
    const scoped=await scope(c),{allowed}=z.object({allowed:z.boolean()}).strict().parse(await c.req.json());
    limit(`credit-monitoring-report-consent:${scoped.me.id}`,20);
    const [updated]=await db.tx(async()=>{
      await lockHousehold(db,scoped.hid);
      await loadSpace(db,scoped.me,scoped.hid,scoped.spaceId);
      return db.query(`UPDATE credit_monitoring_enrollments SET details_consent_at=$4 WHERE ${owner} AND status='active' RETURNING id`,
        [...scoped.key,allowed?nowIso():null]);
    });
    if(!updated) throw new ApiError(409,"Credit monitoring is not active for this enrollment.");
    return c.json({detailsConsent:allowed});
  });
  app.get(`${base}/reports`,async(c)=>{
    const scoped=await scope(c);
    const rows=await db.query<ReportRow>(`SELECT * FROM credit_monitoring_reports WHERE ${creditReportScope}
       ORDER BY report_date DESC,created_at DESC,id DESC LIMIT 120`,scoped.key);
    const summaries=rows.map((row)=>{
      const {accounts,inquiries,factors,...summary}=readCreditReport(scoped.key,row);
      return {...summary,accounts:accounts.length,inquiries:inquiries.length,factors:factors.length};
    });
    const config=settings();
    let portal:string|null=null;
    if(config) {
      const [enrolled]=await db.query(`SELECT 1 FROM credit_monitoring_enrollments WHERE ${owner} AND status='active'`,scoped.key);
      try {
        const target=new URL(process.env.BUDGETCENTS_CREDIT_PARTNER_REPORT_PORTAL??"");
        if(enrolled&&target.origin===config.url.origin&&!target.username&&!target.password&&!target.search&&!target.hash) portal=target.href;
      } catch { /* This partner has no configured report portal. */ }
    }
    return c.json({reports:summaries,portal,configured:/^[a-f0-9]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY??"")});
  });
  app.post(`${base}/reports/manual`,bodyLimit({maxSize:2048}),async(c)=>{
    const scoped=await scope(c),input=manualCreditScore.parse(await c.req.json());
    limit(`credit-monitoring-manual:${scoped.me.id}`,20);
    const reportId=await saveCreditReport(db,scoped.key,input.bureau,input.date,
      {score:input.score,factors:[],accounts:[],inquiries:[],refreshDays:null},null);
    return c.json({id:reportId},201);
  });
  app.get(`${base}/reports/:id`,async(c)=>{
    const scoped=await scope(c),reportId=z.string().uuid().parse(c.req.param("id"));
    const [record]=await db.query<ReportRow>(`SELECT * FROM credit_monitoring_reports WHERE ${creditReportScope} AND id=$4`,
      [...scoped.key,reportId]);
    if(!record) throw new ApiError(404,"Credit report unavailable.");
    return c.json(readCreditReport(scoped.key,record));
  });
  app.delete(`${base}/reports/:id`,async(c)=>{
    const scoped=await scope(c),reportId=z.string().uuid().parse(c.req.param("id"));
    limit(`credit-monitoring-delete:${scoped.me.id}`,20);
    const [record]=await db.query(`DELETE FROM credit_monitoring_reports WHERE ${creditReportScope} AND id=$4 RETURNING id`,[...scoped.key,reportId]);
    if(!record) throw new ApiError(404,"Credit report unavailable.");
    return c.json({deleted:true});
  });

  app.post(eventPath, bodyLimit({ maxSize:131072 }), async (c) => {
    const config = settings(), raw = await c.req.text(), at = nowIso();
    c.header("Cache-Control","no-store");
    if (!config) throw new ApiError(503, "Credit monitoring is unavailable.");
    if (!authenticatedEvent(config.secret,c.req.header("x-budgethq-timestamp")??"",c.req.header("x-budgethq-signature")??"",raw)) {
      throw new ApiError(401,"Invalid monitoring event signature.");
    }
    let payload: unknown;
    try { payload=JSON.parse(raw); } catch { throw new ApiError(400,"Invalid monitoring event."); }
    const event=eventSchema.parse(payload);
    const key=sha256(event.enrollment);
    limit(`credit-monitoring-events:${key}`, 120);
    const digest=sha256(raw);
    return c.json(await db.tx(async()=>{
      const [scope] = await db.query<{household_id:string}>("SELECT household_id FROM credit_monitoring_enrollments WHERE challenge_hash=$1",[key]);
      if (!scope) throw new ApiError(404,"Monitoring enrollment unavailable.");
      await lockHousehold(db,scope.household_id);
      const [enrollment] = await db.query<Enrollment&{email:string}>(`SELECT e.*,u.email FROM credit_monitoring_enrollments e
        JOIN users u ON u.id=e.user_id AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
        JOIN memberships m ON m.user_id=e.user_id AND m.household_id=e.household_id
        JOIN spaces p ON p.id=e.space_id AND p.household_id=e.household_id
          AND (p.kind<>'personal' OR p.owner_user_id IS NULL OR p.owner_user_id=e.user_id)
        WHERE e.challenge_hash=$1`,[key]);
      if (!enrollment) throw new ApiError(404,"Monitoring enrollment unavailable.");
      const [previous]=await db.query<{digest:string}>(`SELECT digest FROM credit_monitoring_events WHERE enrollment_id=$1 AND event_id=$2`,[enrollment.id,event.eventId]);
      if (previous) {
        if (previous.digest!==digest) throw new ApiError(409,"This event ID already has different content.");
        return { accepted:true, duplicate:true };
      }
      if (event.type==="enrolled") {
        if (enrollment.status!=="pending" || enrollment.expires_at<=at) throw new ApiError(409,"The enrollment link expired or closed.");
        await db.query("UPDATE credit_monitoring_enrollments SET status='active',enrolled_at=$2 WHERE id=$1",[enrollment.id,at]);
      } else if (event.type==="closed") {
        await db.query("UPDATE credit_monitoring_enrollments SET status='closed' WHERE id=$1",[enrollment.id]);
        await db.query(`UPDATE outbox SET transport_status='expired' WHERE transport_status='queued' AND id IN
          (SELECT mail_id FROM credit_monitoring_events WHERE enrollment_id=$1)`,[enrollment.id]);
      } else {
        if (enrollment.status!=="active") throw new ApiError(409,"Credit monitoring is not active for this enrollment.");
        if (event.date>at.slice(0,10)) throw new ApiError(400,"A report or alert date cannot be in the future.");
      }
      if (event.type==="report") {
        const row={id:id(),bureau:event.bureau,report_date:event.date};
        const scope=[enrollment.user_id,enrollment.household_id,enrollment.space_id];
        const encrypted=sealProviderSecret(JSON.stringify(event.metrics),creditReviewAad(scope,row));
        await db.query(`INSERT INTO credit_report_reviews(id,user_id,household_id,space_id,bureau,report_date,sealed_snapshot,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,[row.id,...scope,row.bureau,row.report_date,encrypted,at]);
        if(event.details&&enrollment.details_consent_at) await saveCreditReport(db,scope,event.bureau,event.date,event.details,enrollment.id);
      }
      const mailId=event.type==="alert"&&enrollment.email_alerts&&mailConfigured()
        ? await queueAccountMail(db,enrollment.user_id,enrollment.email,"Budget HQ Pro review update",
          "A private update is ready. Sign in to Budget HQ Pro to review it.",at) : null;
      await db.query(`INSERT INTO credit_monitoring_events(enrollment_id,event_id,digest,bureau,event_date,alert,mail_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[enrollment.id,event.eventId,digest,"bureau" in event?event.bureau:null,
        "date" in event?event.date:null,event.type==="alert"?event.alert:null,mailId,at]);
      return { accepted:true,duplicate:false };
    }));
  });
}
