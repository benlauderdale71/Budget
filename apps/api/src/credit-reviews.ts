import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { isIsoDate } from "@budgetcents/domain";
import { id, nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { openProviderSecret, sealProviderSecret } from "./providers/secrets.js";

const route = "/api/households/:hid/credit-reviews";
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
    return c.json({today:state.loaded.input.asOf,configured:/^[0-9a-f]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY ?? ""),
      reports:reports.map((row,index)=>{
        const previous=reports.slice(index+1).find((entry)=>entry.bureau===row.bureau);
        return {...row,previousDate:previous?.date ?? null,changes:previous?Object.fromEntries(fields.map((field)=>[field,row.metrics[field]-previous.metrics[field]])):null};
      })});
  });
  app.post(route, async (c) => {
    const body = z.object({bureau:z.enum(["Equifax","Experian","TransUnion"]),date:z.string().refine(isIsoDate),metrics:snapshot,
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
