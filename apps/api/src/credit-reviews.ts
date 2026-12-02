import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays, isIsoDate, localDate } from "@budgetcents/domain";
import { id, nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { openProviderSecret, sealProviderSecret } from "./providers/secrets.js";
import { mailConfigured, queueAccountMail } from "./providers/mail.js";

const route = "/api/households/:hid/credit-reviews";
const bureau = z.enum(["Equifax","Experian","TransUnion"]);
const snapshot = z.object({
  openAccounts: z.number().int().min(0).max(1000),
  hardInquiries: z.number().int().min(0).max(1000),
  derogatoryItems: z.number().int().min(0).max(1000),
  collections: z.number().int().min(0).max(1000),
  reportedBalanceMinor: z.number().int().min(0).max(1e11),
});
const fields = Object.keys(snapshot.shape) as (keyof z.infer<typeof snapshot>)[];
type Review = { id: string; bureau: string; report_date: string; sealed_snapshot: string };
const aad = (ids: string[], row: Review) => JSON.stringify(["credit-review", ...ids, row.id, row.bureau, row.report_date]);
const scheduleScope="user_id=$1 AND household_id=$2 AND space_id=$3 AND bureau=$4";
type Schedule={bureau:string;first_due:string;interval_days:number;last_report:string|null;email_enabled:boolean;emailed_due:string|null;reminder_mail_id:string|null};
const dueDate=(item:Schedule)=>{
  const next=item.last_report?addDays(item.last_report,item.interval_days):item.first_due;
  return next>item.first_due?next:item.first_due;
};
const lastReport=`(SELECT max(r.report_date) FROM credit_report_reviews r WHERE r.user_id=s.user_id
  AND r.household_id=s.household_id AND r.space_id=s.space_id AND r.bureau=s.bureau)`;
const eligibleSchedules=`FROM credit_review_schedules s
  JOIN users u ON u.id=s.user_id AND u.email_verified_at IS NOT NULL AND u.deleted_at IS NULL
  JOIN memberships m ON m.household_id=s.household_id AND m.user_id=s.user_id
  JOIN spaces p ON p.id=s.space_id AND p.household_id=s.household_id
    AND (p.kind<>'personal' OR p.owner_user_id IS NULL OR p.owner_user_id=s.user_id)`;

export async function queueDueCreditReviewReminders(db:Database,now=new Date()) {
  if(!mailConfigured()) return;
  const candidates=await db.query<{user_id:string;household_id:string;space_id:string;bureau:string}>(`SELECT s.user_id,s.household_id,s.space_id,s.bureau
    ${eligibleSchedules}
    CROSS JOIN LATERAL (SELECT GREATEST(s.first_due,(${lastReport}::date+s.interval_days)::text) AS due) next_review
    WHERE s.email_enabled=true AND s.emailed_due IS DISTINCT FROM next_review.due
      AND next_review.due<=TO_CHAR(($1::timestamptz AT TIME ZONE u.time_zone),'YYYY-MM-DD')
    ORDER BY next_review.due,s.user_id LIMIT 100`,[now.toISOString()]);
  for(const row of candidates) await db.tx(async()=>{
    await lockHousehold(db,row.household_id);
    const key=[row.user_id,row.household_id,row.space_id,row.bureau];
    const [schedule]=await db.query<Schedule&{email:string;time_zone:string}>(`SELECT s.*,u.email,u.time_zone,${lastReport} AS last_report
      ${eligibleSchedules} WHERE s.user_id=$1 AND s.household_id=$2 AND s.space_id=$3 AND s.bureau=$4 AND s.email_enabled=true`,key);
    if(!schedule) return;
    const due=dueDate(schedule);
    if(due>localDate(schedule.time_zone,now)||schedule.emailed_due===due) return;
    const mailId=await queueAccountMail(db,row.user_id,schedule.email,"Budget HQ Pro review reminder",
      "A private review you scheduled is due. Sign in to Budget HQ Pro to see your reminders.",now.toISOString());
    await db.query(`UPDATE credit_review_schedules SET emailed_due=$5,reminder_mail_id=$6 WHERE ${scheduleScope}`,[...key,due,mailId]);
  });
}

export function mountCreditReviews(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  app.use(route, bodyLimit({maxSize:4096}));
  async function scope(c: Context) {
    const me = await actor(c), hid = c.req.param("hid")!;
    if (me.privacyMode) throw new ApiError(403, "Show amounts before reviewing credit reports.");
    const loaded = await loadSpace(db,me,hid,c.req.query("spaceId"));
    c.header("Cache-Control","no-store");
    return { me,hid,loaded,key:[me.id,hid,loaded.spaceId] };
  }
  app.get(route, async (c) => {
    const state = await scope(c);
    const rows = await db.query<Review>(`SELECT id,bureau,report_date,sealed_snapshot FROM credit_report_reviews
      WHERE user_id=$1 AND household_id=$2 AND space_id=$3 ORDER BY report_date DESC,id LIMIT 100`,state.key);
    const reports = rows.map((row)=>({id:row.id,bureau:row.bureau,date:row.report_date,
      metrics:snapshot.parse(JSON.parse(openProviderSecret(row.sealed_snapshot,aad(state.key,row))))}));
    const schedules=await db.query<Schedule>(`SELECT s.*,${lastReport} AS last_report FROM credit_review_schedules s
      WHERE s.user_id=$1 AND s.household_id=$2 AND s.space_id=$3 ORDER BY s.bureau`,state.key);
    return c.json({today:state.loaded.input.asOf,configured:/^[0-9a-f]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY ?? ""),
      mailAvailable:mailConfigured()&&Boolean((await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL",[state.me.id]))[0]),
      schedules:schedules.map((item)=>({bureau:item.bureau,firstDue:item.first_due,intervalDays:item.interval_days,dueOn:dueDate(item),email:item.email_enabled})),
      reports:reports.map((row,index)=>{
        const previous=reports.slice(index+1).find((entry)=>entry.bureau===row.bureau);
        return {...row,previousDate:previous?.date ?? null,changes:previous?Object.fromEntries(fields.map((field)=>[field,row.metrics[field]-previous.metrics[field]])):null};
      })});
  });
  app.put(`${route}/schedule`,bodyLimit({maxSize:1024}),async(c)=>{
    const choice=z.object({bureau,firstDue:z.string().refine(isIsoDate),intervalDays:z.number().int().min(7).max(366),email:z.boolean().default(false)}).parse(await c.req.json());
    const state=await scope(c);
    const today=state.loaded.input.asOf;
    if(choice.firstDue<today || choice.firstDue>addDays(today,366)) throw new ApiError(400,"Choose a first review date within the next year.");
    await db.tx(async()=>{
      await lockHousehold(db,state.hid);
      await loadSpace(db,state.me,state.hid,state.loaded.spaceId);
      if(choice.email&&(!mailConfigured()||!(await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL",[state.me.id])).length)) {
        throw new ApiError(409,"Verify your email and check email delivery before enabling reminders.");
      }
      const key=[...state.key,choice.bureau];
      await db.query(`UPDATE outbox SET transport_status='expired' WHERE transport_status='queued' AND id=(
        SELECT reminder_mail_id FROM credit_review_schedules WHERE ${scheduleScope} AND (first_due<>$5 OR interval_days<>$6 OR $7=false))`,
      [...key,choice.firstDue,choice.intervalDays,choice.email]);
      await db.query(`INSERT INTO credit_review_schedules(user_id,household_id,space_id,bureau,first_due,interval_days,email_enabled)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id,household_id,space_id,bureau) DO UPDATE SET
        first_due=excluded.first_due,interval_days=excluded.interval_days,email_enabled=excluded.email_enabled`,
      [...key,choice.firstDue,choice.intervalDays,choice.email]);
    });
    return c.json({ok:true});
  });
  app.delete(`${route}/schedule/:bureau`,async(c)=>{
    const state=await scope(c);
    const key=[...state.key,bureau.parse(c.req.param("bureau"))];
    await db.tx(async()=>{
      await lockHousehold(db,state.hid);
      const [removed]=await db.query<{reminder_mail_id:string|null}>(`DELETE FROM credit_review_schedules WHERE ${scheduleScope} RETURNING reminder_mail_id`,key);
      if(removed?.reminder_mail_id) await db.query("UPDATE outbox SET transport_status='expired' WHERE id=$1 AND transport_status='queued'",[removed.reminder_mail_id]);
    });
    return c.json({ok:true});
  });
  app.post(route, async (c) => {
    const body = z.object({bureau,date:z.string().refine(isIsoDate),metrics:snapshot,
      confirmed:z.literal(true)}).parse(await c.req.json());
    return c.json(await db.tx(async ()=>{
      const state=await scope(c);
      await lockHousehold(db,state.hid);
      await loadSpace(db,state.me,state.hid,state.loaded.spaceId);
      if (body.date>state.loaded.input.asOf) throw new ApiError(400,"Use the date on the report.");
      const row={id:id(),bureau:body.bureau,report_date:body.date,sealed_snapshot:""};
      const [result]=await db.query(`INSERT INTO credit_report_reviews(id,user_id,household_id,space_id,bureau,report_date,sealed_snapshot,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
      [row.id,...state.key,row.bureau,row.report_date,sealProviderSecret(JSON.stringify(body.metrics),aad(state.key,row)),nowIso()]);
      if (!result) throw new ApiError(409,"A review for that bureau and date already exists.");
      return result;
    }),201);
  });
  app.delete(`${route}/:review`,async(c)=>{
    const state=await scope(c);
    const [removed]=await db.query("DELETE FROM credit_report_reviews WHERE user_id=$1 AND household_id=$2 AND space_id=$3 AND id=$4 RETURNING id",
      [...state.key,c.req.param("review")]);
    if (!removed) throw new ApiError(404,"Credit review unavailable.");
    return c.json({ok:true});
  });
}
