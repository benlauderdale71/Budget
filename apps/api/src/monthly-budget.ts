import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { parseBillGrids, parseSingleBill, type Transaction } from "@budgetcents/domain";
import { readBillDocument } from "./bill-document-reader.js";
import { type Database } from "./db.js";
import { ApiError, assertBudget, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { id, nowIso } from "./crypto.js";

const monthSchema=z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const money=z.number().int().min(0).max(100000000000);
const line=z.object({id:z.string().min(1).max(100),name:z.string().trim().min(1).max(150),amountMinor:money,period:z.enum(["first","second"]),dueDay:z.number().int().min(1).max(31).nullable(),kind:z.enum(["fixed","variable"]),aliases:z.string().max(500),paymentMethod:z.string().max(100),notes:z.string().max(2000),balanceMinor:money.nullable(),paidReference:z.string().max(100)});
const planSchema=z.object({accountId:z.string().max(180),firstPeriodEndDay:z.number().int().min(1).max(30).default(13),incomeFirst:money,incomeSecond:money,weeklyPayMinor:money.nullable().default(null),lines:z.array(line).max(500).refine(rows=>new Set(rows.map(r=>r.id)).size===rows.length),decisions:z.record(z.string().max(180),z.string().max(180)).refine(d=>Object.keys(d).length<=5000)});
type Plan=z.infer<typeof planSchema>;
type Line=z.infer<typeof line>;
const empty:Plan={accountId:"",firstPeriodEndDay:13,incomeFirst:0,incomeSecond:0,weeklyPayMinor:null,lines:[],decisions:{}};
const normalize=(value:string)=>value.toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
function phrase(text:string,word:string){const key=normalize(word);return key.length>=3&&(" "+text+" ").includes(" "+key+" ");}
export function reconcileMonthly(plan:Plan,transactions:Transaction[],month:string,buckets:Map<string,string>){
  const totals=new Map(plan.lines.map(r=>[r.id,0]));
  const matches:{transactionId:string;lineId:string|null;reason:string}[]=[];
  const rows=transactions.filter(t=>!t.deleted&&t.bankStatus==="posted"&&t.date.startsWith(month+"-")&&t.accountId===plan.accountId&&t.amountMinor<0&&!["opening","reconciliation","transfer","buy","sell"].includes(t.type)).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
  for(const t of rows){
    const override=plan.decisions[t.id];
    if(override==="one-time"){matches.push({transactionId:t.id,lineId:null,reason:"One-time"});continue;}
    let selected=plan.lines.find(r=>r.id===override);
    let reason=selected?"Manual":"Unreviewed";
    if(!selected){
      const text=normalize(t.payee+" "+(t.originalDescription??""));
      const categoryNames=t.splits.map(s=>s.bucketId?buckets.get(s.bucketId)??"":"").map(normalize);
      const candidates=plan.lines.filter(r=>r.amountMinor>0&&(phrase(text,r.name)||r.aliases.split(",").some(a=>phrase(text,a))||r.kind==="variable"&&categoryNames.includes(normalize(r.name))));
      const period=Number(t.date.slice(8,10))<=plan.firstPeriodEndDay?"first":"second";
      const exact=candidates.filter(r=>r.kind==="fixed"&&r.amountMinor===-t.amountMinor&&(totals.get(r.id)??0)===0);
      const variable=candidates.filter(r=>r.kind==="variable"&&r.period===period);
      if(exact.length===1){selected=exact[0];reason="Merchant and amount";}
      else if(exact.length>1){const nearby=exact.filter(r=>r.period===period);if(nearby.length===1){selected=nearby[0];reason="Merchant, amount and period";}}
      else if(variable.length===1){selected=variable[0];reason="Merchant/category and period";}
      else if(exact.length===0&&candidates.length===1&&candidates[0].kind==="fixed"&&(totals.get(candidates[0].id)??0)===0&&candidates[0].dueDay!==null&&Math.abs(Number(t.date.slice(8,10))-candidates[0].dueDay)<=5){selected=candidates[0];reason="Merchant and due date; amount differs";}
    }
    if(selected)totals.set(selected.id,(totals.get(selected.id)??0)-t.amountMinor);
    matches.push({transactionId:t.id,lineId:selected?.id??null,reason});
  }
  return {rows:plan.lines.map(r=>({...r,actualMinor:totals.get(r.id)??0})),transactions:rows.map(t=>({id:t.id,date:t.date,payee:t.payee,description:t.originalDescription??"",amountMinor:-t.amountMinor,type:t.type})),matches};
}
export function mountMonthlyBudget(app:Hono,db:Database,actor:(c:Context)=>Promise<Actor>){
  const base="/api/households/:hid/monthly-budget";
  app.use(base,bodyLimit({maxSize:1000000}));
  app.use(base+"/import",bodyLimit({maxSize:9000000}));
  async function ctx(c:Context,requestedSpace?:string){const me=await actor(c),hid=c.req.param("hid")!;const loaded=await loadSpace(db,me,hid,requestedSpace??c.req.query("spaceId"));return {me,hid,loaded};}
  async function record(me:Actor,hid:string,spaceId:string,month:string){
    const [row]=await db.query<{month:string;version:number;payload_json:string}>(`SELECT month,version,payload_json FROM monthly_budget_plans WHERE user_id=$1 AND household_id=$2 AND space_id=$3 AND month<=$4 ORDER BY month DESC LIMIT 1`,[me.id,hid,spaceId,month]);
    if(!row)return {version:0,plan:empty,carriedFrom:null};
    const plan=planSchema.parse(JSON.parse(row.payload_json));
    return row.month===month?{version:Number(row.version),plan,carriedFrom:null}:{version:0,plan:{...plan,decisions:{}},carriedFrom:row.month};
  }
  app.get(base,async c=>{
    const {me,hid,loaded}=await ctx(c),month=monthSchema.parse(c.req.query("month"));
    const saved=await record(me,hid,loaded.spaceId,month);
    const accounts=loaded.input.accounts.filter(a=>loaded.visibleAccountIds.has(a.id)).map(a=>({id:a.id,name:a.name}));
    const visible=saved.plan.accountId&&accounts.some(a=>a.id===saved.plan.accountId);
    const reconciliation=reconcileMonthly(visible?saved.plan:{...saved.plan,accountId:""},loaded.input.transactions,month,new Map(loaded.input.buckets.map(b=>[b.id,b.name])));
    const incomeTransactions=visible?loaded.input.transactions.filter(t=>!t.deleted&&t.bankStatus==="posted"&&t.accountId===saved.plan.accountId&&t.date.startsWith(month+"-")&&t.type==="income"&&t.amountMinor>0).map(t=>({id:t.id,date:t.date,amountMinor:t.amountMinor})):[];
    c.header("Cache-Control","no-store");
    return c.json({...saved,...reconciliation,incomeTransactions,accounts,spaceId:loaded.spaceId});
  });
  app.put(base,async c=>{
    const input=z.object({month:monthSchema,spaceId:z.string().min(1),version:z.number().int().nonnegative(),plan:planSchema}).parse(await c.req.json());
    const {me,hid,loaded}=await ctx(c,input.spaceId);assertBudget(loaded.member);
    if(!loaded.visibleAccountIds.has(input.plan.accountId))throw new ApiError(400,"Select a visible payment account.");
    const lineIds=new Set(input.plan.lines.map(r=>r.id));
    if(Object.values(input.plan.decisions).some(v=>v!=="one-time"&&!lineIds.has(v)))throw new ApiError(400,"A review references a removed budget item.");
    const ids=new Set(loaded.input.transactions.filter(t=>t.accountId===input.plan.accountId&&t.date.startsWith(input.month+"-")).map(t=>t.id));
    // Stale/deleted transaction decisions are harmless, but do not retain cross-account IDs.
    const plan={...input.plan,decisions:Object.fromEntries(Object.entries(input.plan.decisions).filter(([key])=>ids.has(key)))};
    await db.tx(async()=>{
      await lockHousehold(db,hid);
      const current=await loadSpace(db,me,hid,input.spaceId);assertBudget(current.member);
      if(!current.visibleAccountIds.has(plan.accountId))throw new ApiError(403,"Payment account is no longer accessible.");
      const [existing]=await db.query<{version:number}>(`SELECT version FROM monthly_budget_plans WHERE user_id=$1 AND household_id=$2 AND space_id=$3 AND month=$4`,[me.id,hid,current.spaceId,input.month]);
      if(Number(existing?.version??0)!==input.version)throw new ApiError(409,"Budget changed on another device. Reload before saving.");
      await db.query(`INSERT INTO monthly_budget_plans(user_id,household_id,space_id,month,version,payload_json,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id,household_id,space_id,month) DO UPDATE SET version=EXCLUDED.version,payload_json=EXCLUDED.payload_json,updated_at=EXCLUDED.updated_at`,[me.id,hid,current.spaceId,input.month,input.version+1,JSON.stringify(plan),nowIso()]);
    });
    return c.json({ok:true,version:input.version+1});
  });
  app.post(base+"/import",async c=>{
    const form=await c.req.parseBody(),space=z.string().min(1).parse(form.spaceId),month=monthSchema.parse(form.month);
    const {loaded}=await ctx(c,space);assertBudget(loaded.member);
    if(loaded.member.currency!=="USD")throw new ApiError(400,"This import currently expects USD amounts.");
    const file=form.file;
    if(!file||typeof file==="string"||Array.isArray(file))throw new ApiError(400,"Choose a budget file.");
    let doc;
    try{doc=await readBillDocument(Buffer.from(await file.arrayBuffer()),file.name);}catch(e){throw new ApiError(400,e instanceof Error?e.message:"Unable to read file.");}
    const lines:(Omit<Line,"amountMinor">&{amountMinor:number|null})[]=[];
    const warnings=[...doc.warnings];let incomeFirst:number|null=null,incomeSecond:number|null=null;
    for(const grid of doc.grids){
      let group:"first"|"second"="first",foundTotal=false;
      let parsed=parseBillGrids([grid],month);
      if(!parsed.length)parsed=parseSingleBill(grid.rows.map(r=>r.join("\t")).join("\n"),month);
      for(const row of parsed){
        const cell=(name:string)=>row.sourceCells.find(c=>normalize(c.column)===name)?.value??"";
        if(row.kind==="ignore"){if(/total/i.test(row.name)){group="second";foundTotal=true;}continue;}
        const explicit=normalize(cell("period")||cell("pay period"));
        const due=row.anchorDay??(row.nextDate?Number(row.nextDate.slice(8,10)):null);
        const period=explicit==="second"||explicit==="2"?"second":explicit==="first"||explicit==="1"?"first":foundTotal?group:due?due<=13?"first":"second":group;
        if(row.kind==="income"){if(row.amountMinor!=null){if(period==="first")incomeFirst=(incomeFirst??0)+row.amountMinor;else incomeSecond=(incomeSecond??0)+row.amountMinor;}continue;}
        lines.push({id:id(),name:row.name,amountMinor:row.amountMinor!=null&&row.amountMinor>=0?row.amountMinor:null,period,dueDay:due,kind:row.kind==="estimate"||normalize(cell("kind"))==="variable"?"variable":"fixed",aliases:cell("aliases"),paymentMethod:row.paymentMethod,notes:row.notes,balanceMinor:row.balanceOwedMinor!=null&&row.balanceOwedMinor>=0?row.balanceOwedMinor:null,paidReference:row.paidReference});
        if(row.warnings.length)warnings.push(row.name+": "+row.warnings.join(" "));
      }
    }
    if(lines.length>500)throw new ApiError(400,"Import no more than 500 budget items at a time.");
    if(!lines.length)throw new ApiError(400,"No budget rows recognized. Check the file or enter items manually.");
    return c.json({lines,incomeFirst,incomeSecond,warnings});
  });
}
