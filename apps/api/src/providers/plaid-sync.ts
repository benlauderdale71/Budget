import type { Hono, Context } from "hono";
import { z } from "zod";
import { addDays } from "@budgetcents/domain";
import { id, nowIso } from "../crypto.js";
import type { Database } from "../db.js";
import { ApiError, assertWrite, canSeeAccount, lockHousehold, requireMember, type Actor } from "../finance.js";

const base="/api/households/:hid/providers/plaid";
const SIX_HOURS=21600000;
type Link={id:string;household_id:string;user_id:string;product:string};
type Target={id:string;connection_id:string;external_account_id:string;account_id:string;space_id:string;next_attempt_at:string;last_attempt_at:string|null;last_success_at:string|null};
export type BankRow={id:string;date:string;payee:string;originalDescription:string;amountMinor:number;currency:string|null;pending:boolean;bankCategory?:string};
type Page={source:{currency:string|null;type:string};rows:BankRow[];total:number};
export type SyncInsert=(uid:string,hid:string,spaceId:string)=>Promise<(row:BankRow,accountId:string,type:"income"|"expense")=>Promise<unknown>>;
type Hooks={accounts:(link:Link)=>Promise<{id:string;type:string}[]>;connection:(hid:string,uid:string,id:string)=>Promise<Link>;page:(link:Link,externalId:string,start:string,end:string,offset:number)=>Promise<Page>;prepare:SyncInsert};
type Existing={date:string;amount_minor:number;account_id:string;counter_account_id:string|null;provider_transaction_id:string|null;deleted:number;payee?:string|null;original_description?:string|null};
export function syncDecision(row:BankRow,accountId:string,currency:string,opening:string,existing:Existing[]):"duplicate"|"hold"|"pending"|"income"|"expense"{
 if(row.pending)return "pending";
 const exact=existing.filter(t=>t.provider_transaction_id===row.id||t.provider_transaction_id?.endsWith(":"+row.id));
 if(exact.length)return exact.every(t=>t.account_id===accountId&&(Number(t.deleted)||Number(t.amount_minor)===row.amountMinor&&t.date===row.date))?"duplicate":"hold";
 if(!row.currency||row.currency!==currency||!row.amountMinor||!Number.isSafeInteger(row.amountMinor)||row.date<=opening)return "hold";
 const cat=row.bankCategory??"", text=row.payee+" "+row.originalDescription;
 if(/^(TRANSFER_|LOAN_PAYMENTS)/.test(cat)||/\b(transfer|xfer|refund|reimbursement|credit card payment|card payment|payment thank you|loan payment|cash advance|reversal)\b/i.test(text))return "hold";
 const merchant=(value:string)=>value.toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
 const labels=[row.payee,row.originalDescription].map(merchant).filter(Boolean);
 if(existing.some(t=>{
   if(Number(t.deleted)||!(t.account_id===accountId||t.counter_account_id===accountId)||Math.abs(Date.parse(t.date)-Date.parse(row.date))>2*86400000||t.provider_transaction_id?.includes(":plaid:")||t.provider_transaction_id?.startsWith("plaid:"))return false;
   const signed=t.account_id===accountId?Number(t.amount_minor):-Number(t.amount_minor);
   if(signed!==row.amountMinor)return false;
   const known=[t.payee,t.original_description].filter((v):v is string=>Boolean(v)).map(merchant).filter(Boolean);
   return !known.length||!labels.length||known.some(a=>labels.some(b=>a===b||a.includes(b)||b.includes(a)));
 }))return "hold";
 if(row.amountMinor>0)return /^INCOME_/.test(cat)||/\b(payroll|salary|direct deposit)\b/i.test(text)?"income":"hold";
 return "expense";
}
export function mountPlaidSync(app:Hono,db:Database,actor:(c:Context)=>Promise<Actor>,hooks:Hooks){
 async function destination(uid:string,hid:string,spaceId:string,accountId:string){
   assertWrite(await requireMember(db,uid,hid));
   const [a]=await db.query("SELECT a.*,s.kind AS space_kind,s.owner_user_id AS space_owner FROM accounts a JOIN spaces s ON s.id=a.space_id AND s.household_id=a.household_id WHERE a.id=$1 AND a.household_id=$2 AND a.space_id=$3 AND a.archived=0",[accountId,hid,spaceId]);
   if(!a||!canSeeAccount(uid,{visibility:String(a.visibility),owner_user_id:a.owner_user_id==null?null:String(a.owner_user_id)})||a.space_kind==="personal"&&a.space_owner!=null&&a.space_owner!==uid)throw new ApiError(404,"Choose an accessible budget account.");
   if(!["checking","savings","cash","credit","credit_card"].includes(String(a.kind)))throw new ApiError(400,"Automatic Plaid import supports deposit and credit card accounts.");
   if(a.visibility==="shared"&&(await db.query("SELECT 1 FROM encrypted_shared_ledgers WHERE household_id=$1 AND space_id=$2 AND primary_enabled",[hid,spaceId])).length)throw new ApiError(400,"Use the encrypted budget's import instead.");
   return {currency:String(a.currency)};
 }
 async function run(link:Link,targetId:string,manual=false){
   const now=new Date(),at=now.toISOString(),end=at.slice(0,10);
   const target=await db.tx(async()=>{
     await lockHousehold(db,link.household_id);
     await hooks.connection(link.household_id,link.user_id,link.id);
     const [r]=await db.query<Target>("SELECT * FROM plaid_sync_targets WHERE id=$1 AND connection_id=$2",[targetId,link.id]);
     if(!r)return null;
     await destination(link.user_id,link.household_id,r.space_id,r.account_id);
     if(manual?r.last_attempt_at&&Date.parse(r.last_attempt_at)>now.getTime()-15*60000:r.next_attempt_at>at)return null;
     await db.query("UPDATE plaid_sync_targets SET last_attempt_at=$1,next_attempt_at=$2 WHERE id=$3",[at,new Date(now.getTime()+3600000).toISOString(),r.id]);
     return r;
   });
   if(!target)return {status:"not_due",imported:0,held:0,pending:0};
   try{
     const start=[addDays(end,-89),target.last_success_at?addDays(target.last_success_at.slice(0,10),-14):addDays(end,-89)].sort().at(-1)!;
     const rows:BankRow[]=[]; const seen=new Set<string>(); let total:number|undefined, sourceCurrency:string|null=null;
     for(let offset=0;offset<2500;offset+=500){
       const page=await hooks.page(link,target.external_account_id,start,end,offset);
       if(!["depository","credit"].includes(page.source.type)||!page.source.currency)throw new ApiError(400,"Plaid did not return a supported bank or credit card account.");
       if(total!==undefined&&page.total!==total)throw new ApiError(409,"Bank history changed while loading; retry later.");
       total=page.total;sourceCurrency=page.source.currency;
       for(const row of page.rows){if(seen.has(row.id))throw new ApiError(409,"Bank history changed while loading; retry later.");seen.add(row.id);rows.push(row);}
       if(offset+500>=page.total)break;
       if(offset===2000)throw new ApiError(400,"Too many transactions for automatic import. Use the history preview.");
     }
     if(rows.length!==total)throw new ApiError(409,"Incomplete bank history; no transactions were imported.");
     const posted=rows.filter(r=>!r.pending).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
     const pending=rows.filter(r=>r.pending);
     return await db.tx(async()=>{
       await lockHousehold(db,link.household_id);
       await hooks.connection(link.household_id,link.user_id,link.id);
       const [current]=await db.query<Target>("SELECT * FROM plaid_sync_targets WHERE id=$1 AND connection_id=$2",[target.id,link.id]);
       if(!current||current.last_attempt_at!==at||current.account_id!==target.account_id||current.external_account_id!==target.external_account_id)return {status:"cancelled",imported:0,held:0,pending:0};
       const dest=await destination(link.user_id,link.household_id,target.space_id,target.account_id);
       if(dest.currency!==sourceCurrency)throw new ApiError(400,"Bank and budget account currencies differ.");
       const [opening]=await db.query<{date:string}>("SELECT date FROM transactions WHERE household_id=$1 AND account_id=$2 AND type='opening' AND deleted=0 ORDER BY date DESC LIMIT 1",[link.household_id,target.account_id]);
       const rawIds=posted.flatMap(r=>[r.id,"csv:"+target.account_id+":"+r.id]);
       const existing=await db.query<Existing>("SELECT date,amount_minor,account_id,counter_account_id,provider_transaction_id,deleted,payee,original_description FROM transactions WHERE household_id=$1 AND ((((account_id=$2 OR counter_account_id=$2) OR provider_transaction_id LIKE 'csv:%:plaid:%') AND date BETWEEN $3 AND $4) OR provider_transaction_id=ANY($5::text[]))",[link.household_id,target.account_id,addDays(start,-2),addDays(end,2),rawIds]);
       let imported=0,held=0,duplicates=0;
       const insert=await hooks.prepare(link.user_id,link.household_id,target.space_id);
       for(const row of posted){
         const choice=syncDecision(row,target.account_id,dest.currency,opening?.date??"",existing);
         if(choice==="duplicate"){duplicates++;await db.query("DELETE FROM plaid_sync_held WHERE target_id=$1 AND provider_id=$2",[target.id,row.id]);continue;}
         if(choice==="hold"||choice==="pending"||row.date<start||row.date>end){
           await db.query(`INSERT INTO plaid_sync_held(target_id,provider_id,row_json,posted_date,first_seen_at,last_seen_at)
             VALUES($1,$2,$3,$4,$5,$5) ON CONFLICT(target_id,provider_id) DO UPDATE SET
             row_json=EXCLUDED.row_json,posted_date=EXCLUDED.posted_date,last_seen_at=EXCLUDED.last_seen_at,
             dismissed_at=CASE WHEN plaid_sync_held.row_json=EXCLUDED.row_json THEN plaid_sync_held.dismissed_at ELSE NULL END`,
             [target.id,row.id,JSON.stringify(row),row.date,at]);
           continue;
         }
         await insert(row,target.account_id,choice);imported++;
         await db.query("DELETE FROM plaid_sync_held WHERE target_id=$1 AND provider_id=$2",[target.id,row.id]);
         existing.push({date:row.date,amount_minor:row.amountMinor,account_id:target.account_id,counter_account_id:null,provider_transaction_id:"csv:"+target.account_id+":"+row.id,deleted:0,payee:row.payee,original_description:row.originalDescription});
       }
       const [reviewCount]=await db.query<{count:number}>("SELECT count(*)::int AS count FROM plaid_sync_held WHERE target_id=$1 AND dismissed_at IS NULL",[target.id]);
       held=Number(reviewCount?.count??0);
       const latestPosted=posted.map(r=>r.date).sort().at(-1)??null,latestPending=pending.map(r=>r.date).sort().at(-1)??null;
       await db.query("UPDATE plaid_sync_targets SET last_success_at=$1,next_attempt_at=$2,latest_posted=$3,latest_pending=$4,pending_count=$5,imported_count=$6,held_count=$7,last_error=NULL WHERE id=$8",[at,new Date(now.getTime()+SIX_HOURS).toISOString(),latestPosted,latestPending,pending.length,imported,held,target.id]);
       return {status:"synced",imported,duplicates,held,pending:pending.length,latestPosted,latestPending};
     });
   }catch(e){
     const message=e instanceof ApiError?e.message:"Bank synchronization could not finish. Existing transactions were preserved.";
     await db.query("UPDATE plaid_sync_targets SET last_error=$1 WHERE id=$2 AND last_attempt_at=$3",[message,target.id,at]);
     return {status:"error",error:message,imported:0,held:0,pending:0};
   }
 }

 // Recover a previously imported mapping only from exact stable provider references.
 // No balance, last four digits, merchant or account-name guessing.
 async function discover(link:Link) {
   const at=nowIso(), next=new Date(Date.now()+SIX_HOURS).toISOString();
   const [lease]=await db.query("INSERT INTO plaid_sync_discovery(connection_id,next_attempt_at) VALUES($1,$2) ON CONFLICT(connection_id) DO UPDATE SET next_attempt_at=EXCLUDED.next_attempt_at WHERE plaid_sync_discovery.next_attempt_at<=$3 RETURNING connection_id",[link.id,next,at]);
   if(!lease)return;
   let unmapped=0;
   try{
     const sources=await hooks.accounts(link);
     for(const source of sources){
       if(!["depository","credit"].includes(source.type))continue;
       if((await db.query("SELECT 1 FROM plaid_sync_targets WHERE connection_id=$1 AND external_account_id=$2 UNION ALL SELECT 1 FROM plaid_sync_disabled WHERE connection_id=$1 AND external_account_id=$2",[link.id,source.id])).length)continue;
       const refs:string[]=[]; const today=at.slice(0,10);
       for(let offset=0;offset<2500;offset+=500){
         const page=await hooks.page(link,source.id,addDays(today,-89),today,offset);
         refs.push(...page.rows.filter(row=>!row.pending).map(row=>row.id));
         if(offset+500>=page.total)break;
       }
       if(!refs.length){unmapped++;continue;}
       const matches=await db.query<{account_id:string;space_id:string;matches:number}>(`SELECT t.account_id,a.space_id,count(DISTINCT t.provider_transaction_id)::int AS matches
         FROM transactions t JOIN accounts a ON a.id=t.account_id AND a.household_id=t.household_id
         WHERE t.household_id=$1 AND t.deleted=0 AND a.archived=0 AND (t.provider_transaction_id=ANY($2::text[]) OR regexp_replace(t.provider_transaction_id,'^csv:[^:]+:','')=ANY($2::text[]))
         GROUP BY t.account_id,a.space_id`,[link.household_id,refs]);
       if(matches.length!==1||Number(matches[0].matches)<2){unmapped++;continue;}
       const m=matches[0];
       await db.tx(async()=>{
         await lockHousehold(db,link.household_id);
         await hooks.connection(link.household_id,link.user_id,link.id);
         await destination(link.user_id,link.household_id,m.space_id,m.account_id);
         if((await db.query("SELECT 1 FROM plaid_sync_disabled WHERE connection_id=$1 AND external_account_id=$2",[link.id,source.id])).length)return;
         await db.query("INSERT INTO plaid_sync_targets(id,connection_id,external_account_id,account_id,space_id,next_attempt_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",[id(),link.id,source.id,m.account_id,m.space_id,at]);
       });
     }
     await db.query("UPDATE plaid_sync_discovery SET last_success_at=$1,last_error=$2 WHERE connection_id=$3",[at,unmapped?unmapped+" bank account(s) need an explicit ledger mapping under Connections.":null,link.id]);
   }catch(e){
     await db.query("UPDATE plaid_sync_discovery SET last_error=$1,next_attempt_at=$2 WHERE connection_id=$3",[e instanceof ApiError?e.message:"Could not recover existing bank account mappings.",new Date(Date.now()+3600000).toISOString(),link.id]);
   }
 }
 async function list(uid:string,hid:string){
   return db.query("SELECT t.id,t.connection_id,t.external_account_id,t.account_id,t.space_id,t.last_attempt_at,t.last_success_at,t.next_attempt_at,t.latest_posted,t.latest_pending,t.pending_count,t.imported_count,t.held_count,t.last_error,a.name AS account_name FROM plaid_sync_targets t JOIN plaid_connections c ON c.id=t.connection_id JOIN accounts a ON a.id=t.account_id JOIN spaces s ON s.id=a.space_id WHERE c.household_id=$1 AND c.user_id=$2 AND c.revoked_at IS NULL AND (a.visibility<>'private' OR a.owner_user_id=$2) AND (s.kind<>'personal' OR s.owner_user_id IS NULL OR s.owner_user_id=$2)",[hid,uid]);
 }
 app.post(base+"/:id/sync-targets",async c=>{
   const me=await actor(c),hid=c.req.param("hid")!,link=await hooks.connection(hid,me.id,c.req.param("id")!);
   if(link.product!=="transactions")throw new ApiError(400,"Choose a bank transaction connection.");
   const b=z.object({externalAccountId:z.string().min(1).max(256),accountId:z.string().min(1).max(180),spaceId:z.string().min(1).max(180),consent:z.literal(true)}).parse(await c.req.json());
   const targetId=await db.tx(async()=>{
     await lockHousehold(db,hid);await hooks.connection(hid,me.id,link.id);await destination(me.id,hid,b.spaceId,b.accountId);
     const [previous]=await db.query<Target>("SELECT * FROM plaid_sync_targets WHERE connection_id=$1 AND external_account_id=$2",[link.id,b.externalAccountId]);
     if(previous){if(previous.account_id!==b.accountId||previous.space_id!==b.spaceId)throw new ApiError(409,"Disable the existing mapping before choosing a different account.");return previous.id;}
     const [other]=await db.query("SELECT id FROM plaid_sync_targets WHERE account_id=$1",[b.accountId]);if(other)throw new ApiError(409,"This ledger account already has an automatic Plaid mapping.");
     await db.query("DELETE FROM plaid_sync_disabled WHERE connection_id=$1 AND external_account_id=$2",[link.id,b.externalAccountId]);const key=id();await db.query("INSERT INTO plaid_sync_targets(id,connection_id,external_account_id,account_id,space_id,next_attempt_at) VALUES($1,$2,$3,$4,$5,$6)",[key,link.id,b.externalAccountId,b.accountId,b.spaceId,nowIso()]);return key;
   });
   return c.json(await run(link,targetId,true));
 });
 app.delete(base+"/:id/sync-targets/:targetId",async c=>{
   const me=await actor(c),hid=c.req.param("hid")!,link=await hooks.connection(hid,me.id,c.req.param("id")!);
   await db.tx(async()=>{await lockHousehold(db,hid);await hooks.connection(hid,me.id,link.id);await db.query("INSERT INTO plaid_sync_disabled(connection_id,external_account_id) SELECT connection_id,external_account_id FROM plaid_sync_targets WHERE id=$1 AND connection_id=$2 ON CONFLICT DO NOTHING",[c.req.param("targetId"),link.id]);await db.query("DELETE FROM plaid_sync_targets WHERE id=$1 AND connection_id=$2",[c.req.param("targetId"),link.id]);});return c.json({disabled:true});
 });
 async function reviewTarget(c:Context) {
   const me=await actor(c),hid=c.req.param("hid")!,link=await hooks.connection(hid,me.id,c.req.param("id")!);
   const [t]=await db.query<Target>("SELECT * FROM plaid_sync_targets WHERE id=$1 AND connection_id=$2",[c.req.param("targetId"),link.id]);
   if(!t)throw new ApiError(404,"Automatic import mapping not found.");
   await destination(me.id,hid,t.space_id,t.account_id);
   return t;
 }
 app.get(base+"/:id/sync-targets/:targetId/held",async c=>{
   const t=await reviewTarget(c);
   const offset=z.coerce.number().int().min(0).max(1000000).parse(c.req.query("offset")??0);
   const rows=await db.query<{row_json:string;first_seen_at:string;last_seen_at:string}>("SELECT row_json,first_seen_at,last_seen_at FROM plaid_sync_held WHERE target_id=$1 AND dismissed_at IS NULL ORDER BY posted_date DESC,provider_id LIMIT 51 OFFSET $2",[t.id,offset]);
   return c.json({rows:rows.slice(0,50).map(r=>({...JSON.parse(r.row_json) as BankRow,firstSeen:r.first_seen_at,lastSeen:r.last_seen_at})),nextOffset:rows.length>50?offset+50:null});
 });
 app.post(base+"/:id/sync-targets/:targetId/held/dismiss",async c=>{
   const t=await reviewTarget(c);
   const b=z.object({providerId:z.string().min(1).max(512),lastSeen:z.string().min(1).max(64),confirm:z.literal(true)}).parse(await c.req.json());
   await db.tx(async()=>{
     // Recheck permission and record version in the same locked transaction.
     const me=await actor(c),hid=c.req.param("hid")!;
     await lockHousehold(db,hid);
     await hooks.connection(hid,me.id,c.req.param("id")!);
     await destination(me.id,hid,t.space_id,t.account_id);
     const updated=await db.query("UPDATE plaid_sync_held SET dismissed_at=$1 WHERE target_id=$2 AND provider_id=$3 AND last_seen_at=$4 AND dismissed_at IS NULL RETURNING provider_id",[nowIso(),t.id,b.providerId,b.lastSeen]);
     if(!updated.length)throw new ApiError(409,"This item changed or has already been reviewed. Refresh the list.");
     await db.query("UPDATE plaid_sync_targets SET held_count=(SELECT count(*)::int FROM plaid_sync_held WHERE target_id=$1 AND dismissed_at IS NULL) WHERE id=$1",[t.id]);
   });
   return c.json({dismissed:true});
 });
 app.post(base+"/sync-now",async c=>{
   const me=await actor(c),hid=c.req.param("hid")!;assertWrite(await requireMember(db,me.id,hid));
   const b=z.object({spaceId:z.string().min(1),targetId:z.string().optional()}).parse(await c.req.json());
   const targets=await db.query<Target>("SELECT t.* FROM plaid_sync_targets t JOIN plaid_connections c ON c.id=t.connection_id WHERE c.household_id=$1 AND c.user_id=$2 AND c.revoked_at IS NULL AND t.space_id=$3 AND ($4::text IS NULL OR t.id=$4) ORDER BY t.id LIMIT 8",[hid,me.id,b.spaceId,b.targetId??null]);
   const results=[];for(const t of targets){try{results.push(await run(await hooks.connection(hid,me.id,t.connection_id),t.id,true));}catch(e){results.push({status:"error",error:e instanceof ApiError?e.message:"Sync unavailable.",imported:0,held:0,pending:0});}}
   return c.json({results,configured:targets.length});
 });
 return {list,async poll(){
   const links=await db.query<Link>(`SELECT c.id,c.household_id,c.user_id,c.product FROM plaid_connections c JOIN users u ON u.id=c.user_id JOIN memberships m ON m.user_id=c.user_id AND m.household_id=c.household_id LEFT JOIN plaid_sync_discovery d ON d.connection_id=c.id WHERE c.revoked_at IS NULL AND c.product='transactions' AND u.deleted_at IS NULL AND m.role IN ('owner','admin','editor','contributor') AND (d.next_attempt_at IS NULL OR d.next_attempt_at<=$1) ORDER BY d.next_attempt_at NULLS FIRST LIMIT 4`,[nowIso()]);
   for(const link of links)await discover(link);
   const due=await db.query<{id:string;connection_id:string;household_id:string;user_id:string}>("SELECT t.id,t.connection_id,c.household_id,c.user_id FROM plaid_sync_targets t JOIN plaid_connections c ON c.id=t.connection_id JOIN users u ON u.id=c.user_id JOIN memberships m ON m.user_id=c.user_id AND m.household_id=c.household_id WHERE t.next_attempt_at<=$1 AND c.revoked_at IS NULL AND c.product='transactions' AND u.deleted_at IS NULL AND m.role IN ('owner','admin','editor','contributor') ORDER BY t.next_attempt_at LIMIT 4",[nowIso()]);
   let synced=0,failed=0,imported=0;for(const t of due){try{const result=await run(await hooks.connection(t.household_id,t.user_id,t.connection_id),t.id);if(result.status==="synced"){synced++;imported+=result.imported;}else if(result.status==="error")failed++;}catch{failed++;await db.query("UPDATE plaid_sync_targets SET last_error=$1,next_attempt_at=$2 WHERE id=$3",["Automatic sync unavailable; check account permissions.",new Date(Date.now()+3600000).toISOString(),t.id]);}}return {discovery:links.length,due:due.length,synced,failed,imported};
 }};
}
