import { describe, expect, it } from "vitest";
import { reconcileMonthly } from "../src/monthly-budget.js";
import type { Transaction } from "@budgetcents/domain";
type Plan=Parameters<typeof reconcileMonthly>[0];
const line=(id:string,patch:Partial<Plan["lines"][number]>={}):Plan["lines"][number]=>({id,name:"Installment",amountMinor:5000,period:"first",dueDay:3,kind:"fixed",aliases:"Installment provider",paymentMethod:"",notes:"",balanceMinor:null,paidReference:"",...patch});
const plan=(lines:Plan["lines"],decisions:Plan["decisions"]={}):Plan=>({accountId:"checking",firstPeriodEndDay:13,incomeFirst:100000,incomeSecond:100000,weeklyPayMinor:null,lines,decisions});
const txn=(id:string,patch:Partial<Transaction>={}):Transaction=>({id,date:"2026-12-03",accountId:"checking",amountMinor:-5000,currency:"USD",type:"expense",payee:"Installment provider",splits:[],bankStatus:"posted",reviewStatus:"reviewed",...patch});
describe("monthly budget reconciliation",()=>{
 it("distinguishes repeated installment merchants by amount and counts each transaction once",()=>{
   const result=reconcileMonthly(plan([line("a"),line("b",{amountMinor:8000})]),[txn("one"),txn("two",{amountMinor:-8000})],"2026-12",new Map());
   expect(result.rows.map(r=>r.actualMinor)).toEqual([5000,8000]);
   expect(result.matches.map(m=>m.lineId)).toEqual(["a","b"]);
 });
 it("does not guess between identical same-period bills",()=>{
   const result=reconcileMonthly(plan([line("a"),line("b")]),[txn("one")],"2026-12",new Map());
   expect(result.matches[0].lineId).toBeNull();
 });
 it("respects manual classifications and isolates months and accounts",()=>{
   const result=reconcileMonthly(plan([line("a")],{one:"one-time",two:"a"}),[txn("one"),txn("two",{payee:"Unrecognized",amountMinor:-2500}),txn("other",{accountId:"other"}),txn("pending",{bankStatus:"pending"}),txn("old",{date:"2026-11-03"}),txn("transfer",{type:"transfer"})],"2026-12",new Map());
   expect(result.transactions.map(t=>t.id)).toEqual(["one","two"]);
   expect(result.rows[0].actualMinor).toBe(2500);
   expect(result.matches[0].reason).toBe("One-time");
 });
 it("aggregates variable purchases into the correct configurable period",()=>{
   const rows=[line("a",{name:"Groceries",aliases:"Market",kind:"variable"}),line("b",{name:"Groceries",aliases:"Market",kind:"variable",period:"second"})];
   const result=reconcileMonthly(plan(rows),[txn("a",{payee:"Market",amountMinor:-1234,date:"2026-12-13"}),txn("b",{payee:"Market",amountMinor:-2345,date:"2026-12-14"}),txn("c",{payee:"Market",amountMinor:-3456,date:"2026-12-20"})],"2026-12",new Map());
   expect(result.rows.map(r=>r.actualMinor)).toEqual([1234,5801]);
 });
 it("matches a unique near-due merchant when the payment changes without hiding the variance",()=>{
   const result=reconcileMonthly(plan([line("a")]),[txn("one",{amountMinor:-6000})],"2026-12",new Map());
   expect(result.rows[0].actualMinor).toBe(6000);
   expect(result.matches[0].reason).toContain("amount differs");
 });
});
