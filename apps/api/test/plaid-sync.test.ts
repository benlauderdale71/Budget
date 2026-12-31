import {describe,it,expect} from "vitest";
import {syncDecision,type BankRow} from "../src/providers/plaid-sync.js";
const row:BankRow={id:"plaid:abc",date:"2026-12-13",payee:"Market",originalDescription:"Market",amountMinor:-1000,currency:"USD",pending:false,bankCategory:"FOOD_AND_DRINK_GROCERIES"};
describe("Plaid automatic sync safety",()=>{
 it("posts ordinary purchases and recognizable income",()=>{expect(syncDecision(row,"a","USD","",[])).toBe("expense");expect(syncDecision({...row,amountMinor:1000,bankCategory:"INCOME_WAGES"},"a","USD","",[])).toBe("income");});
 it("does not post pending or transfers and uncertain credits",()=>{expect(syncDecision({...row,pending:true},"a","USD","",[])).toBe("pending");expect(syncDecision({...row,bankCategory:"TRANSFER_OUT_ACCOUNT_TRANSFER"},"a","USD","",[])).toBe("hold");expect(syncDecision({...row,amountMinor:1000,bankCategory:undefined},"a","USD","",[])).toBe("hold");});
 it("does not recreate imported or deleted IDs and holds cross-account IDs",()=>{const old={date:row.date,amount_minor:-1000,account_id:"a",counter_account_id:null,provider_transaction_id:"csv:a:plaid:abc",deleted:1};expect(syncDecision(row,"a","USD","",[old])).toBe("duplicate");expect(syncDecision(row,"b","USD","",[old])).toBe("hold");});
 it("distinguishes unrelated merchants and quarantines changed stable IDs",()=>{const prior={date:row.date,amount_minor:-1000,account_id:"a",counter_account_id:null,provider_transaction_id:null,deleted:0,payee:"Cinema"};expect(syncDecision(row,"a","USD","",[prior])).toBe("expense");expect(syncDecision(row,"a","USD","",[{...prior,payee:"Market"}])).toBe("hold");expect(syncDecision({...row,amountMinor:-1200},"a","USD","",[{...prior,provider_transaction_id:"csv:a:plaid:abc"}])).toBe("hold");});
 it("holds possible manual duplicates, mismatched currency and pre-opening dates",()=>{expect(syncDecision(row,"a","USD","",[{date:row.date,amount_minor:-1000,account_id:"a",counter_account_id:null,provider_transaction_id:null,deleted:0}])).toBe("hold");expect(syncDecision(row,"a","EUR","",[])).toBe("hold");expect(syncDecision(row,"a","USD","2026-12-13",[])).toBe("hold");});
});

import { Hono } from "hono";
import { openMemoryDatabase } from "../src/db.js";
import { mountPlaidSync } from "../src/providers/plaid-sync.js";
it("recovers an existing account from exact imported IDs, catches up once and respects the next due time",async()=>{
 const db=await openMemoryDatabase();
 const today=new Date().toISOString().slice(0,10),link={id:"link",household_id:"h",user_id:"u",product:"transactions"};
 try{
 await db.exec(`
 INSERT INTO users(id,email,password_hash,display_name,created_at) VALUES('u','sync@example.test','fixture','Sync','2026-01-01');
 INSERT INTO households(id,name,kind,currency,budget_approach,created_at) VALUES('h','Home','personal','USD','zero','2026-01-01');
 INSERT INTO spaces(id,household_id,name,kind,owner_user_id,currency,created_at) VALUES('s','h','Home','personal','u','USD','2026-01-01');
 INSERT INTO memberships(household_id,user_id,role,created_at) VALUES('h','u','owner','2026-01-01');
 INSERT INTO accounts(id,household_id,space_id,name,kind,currency,created_at) VALUES('a','h','s','Checking','checking','USD','2026-01-01');
 INSERT INTO plaid_connections(id,household_id,user_id,secret,product,env,institution,item_hash,created_at) VALUES('link','h','u','fixture','transactions','sandbox','Test','hash','2026-01-01');
 `);
 for(const ref of ["first","second"])await db.query("INSERT INTO transactions(id,household_id,space_id,date,account_id,amount_minor,currency,type,payee,bank_status,review_status,provider_transaction_id,created_at,updated_at) VALUES($1,'h','s',$2,'a',-1000,'USD','expense','Fixture','posted','reviewed',$3,$2,$2)",[ref,today,"csv:a:plaid:"+ref]);
 let inserted=0;
 const sync=mountPlaidSync(new Hono(),db,async()=>{throw new Error("No HTTP actor needed");},{
   accounts:async()=>[{id:"source",type:"depository"}],connection:async()=>link,
   page:async() =>({source:{currency:"USD",type:"depository"},total:4,rows:[...["first","second","new"].map(ref=>({...row,id:"plaid:"+ref,date:today})),{...row,id:"plaid:transfer",date:today,bankCategory:"TRANSFER_OUT_ACCOUNT_TRANSFER"}]}),
   prepare:async()=>async()=>{inserted++;},
 });
 const first=await sync.poll();expect(first).toMatchObject({synced:1,imported:1,failed:0});expect(inserted).toBe(1);
 const next=await sync.poll();expect(next.due).toBe(0);expect(inserted).toBe(1);
 const [target]=await db.query("SELECT account_id,last_success_at FROM plaid_sync_targets");expect(target.account_id).toBe("a");expect(target.last_success_at).toBeTruthy();
 const [held]=await db.query("SELECT row_json,first_seen_at FROM plaid_sync_held");expect(JSON.parse(String(held.row_json))).toMatchObject({id:"plaid:transfer"});
 const [mapping]=await db.query("SELECT id,held_count FROM plaid_sync_targets");expect(Number(mapping.held_count)).toBe(1);
 // A later cycle with no held item in its returned window retains the old review record.
 await db.query("UPDATE plaid_sync_targets SET next_attempt_at=$1 WHERE id=$2",["2000-01-01",mapping.id]);
 const follow=mountPlaidSync(new Hono(),db,async()=>{throw new Error("No HTTP actor needed");},{accounts:async()=>[],connection:async()=>link,page:async()=>({source:{currency:"USD",type:"depository"},total:0,rows:[]}),prepare:async()=>async()=>{throw new Error("Unexpected insert");}});
 await follow.poll();
 const [retained]=await db.query("SELECT held_count FROM plaid_sync_targets");expect(Number(retained.held_count)).toBe(1);
 }finally{await db.close();}
},20000);
