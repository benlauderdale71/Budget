import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays, isIsoDate } from "@budgetcents/domain";
import { id, nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { openProviderSecret, sealProviderSecret } from "./providers/secrets.js";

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
    const schedules=await db.query<{bureau:string;first_due:string;interval_days:number;last_report:string|null}>(`SELECT s.bureau,s.first_due,s.interval_days,
      (SELECT max(r.report_date) FROM credit_report_reviews r WHERE r.user_id=s.user_id AND r.household_id=s.household_id AND
        r.space_id=s.space_id AND r.bureau=s.bureau) AS last_report
      FROM credit_review_schedules s WHERE s.user_id=$1 AND s.household_id=$2 AND s.space_id=$3 ORDER BY s.bureau`,state.key);
    return c.json({today:state.loaded.input.asOf,configured:/^[0-9a-f]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY ?? ""),
      schedules:schedules.map((item)=>{
        const next=item.last_report ? addDays(item.last_report,item.interval_days) : item.first_due;
        return {bureau:item.bureau,firstDue:item.first_due,intervalDays:item.interval_days,dueOn:next>item.first_due?next:item.first_due};
      }),
      reports:reports.map((row,index)=>{
        const previous=reports.slice(index+1).find((entry)=>entry.bureau===row.bureau);
        return {...row,previousDate:previous?.date ?? null,changes:previous?Object.fromEntries(fields.map((field)=>[field,row.metrics[field]-previous.metrics[field]])):null};
      })});
  });
  app.put(`${route}/schedule`,bodyLimit({maxSize:1024}),async(c)=>{
    const choice=z.object({bureau,firstDue:z.string().refine(isIsoDate),intervalDays:z.number().int().min(7).max(366)}).parse(await c.req.json());
    const state=await scope(c);
    const today=state.loaded.input.asOf;
    if(choice.firstDue<today || choice.firstDue>addDays(today,366)) throw new ApiError(400,"Choose a first review date within the next year.");
    await db.query(`INSERT INTO credit_review_schedules(user_id,household_id,space_id,bureau,first_due,interval_days)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,household_id,space_id,bureau) DO UPDATE SET
      first_due=excluded.first_due,interval_days=excluded.interval_days`,[...state.key,choice.bureau,choice.firstDue,choice.intervalDays]);
    return c.json({ok:true});
  });
  app.delete(`${route}/schedule/:bureau`,async(c)=>{
    const state=await scope(c);
    await db.query(`DELETE FROM credit_review_schedules WHERE user_id=$1 AND household_id=$2 AND space_id=$3 AND bureau=$4`,
      [...state.key,bureau.parse(c.req.param("bureau"))]);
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
