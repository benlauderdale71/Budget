import { describe, expect, it } from "vitest";
import { occurrences } from "../src/dates.js";
import { minorFactor } from "../src/money.js";
import { projectCash } from "../src/forecast.js";
import { cashFlowSankey, incomeRows } from "../src/reports.js";
import type { EngineInput, Transaction } from "../src/types.js";

const txn=(id:string, patch:Partial<Transaction>={}):Transaction=>({id,date:"2026-12-05",accountId:"checking",amountMinor:-1000,currency:"USD",type:"expense",payee:id,bankStatus:"posted",reviewStatus:"reviewed",splits:[],...patch});
const engine=(transactions:Transaction[]):EngineInput=>({currency:"USD",asOf:"2026-12-25",accounts:[{id:"checking",name:"Checking",kind:"checking",currency:"USD",onBudget:true}],buckets:[{id:"food",name:"Food",group:"Food",kind:"expense",flexRole:"flexible",envelopeStyle:"regular",rollover:"both"},{id:"home",name:"Home",group:"Home",kind:"expense",flexRole:"flexible",envelopeStyle:"regular",rollover:"both"}],assignments:[],transactions} as EngineInput);
describe("quality audit regressions",()=>{
 it("preserves monthly and annual anchors across February and leap years",()=>{
   expect(occurrences("2026-01-31","monthly","2026-05-31")).toEqual(["2026-01-31","2026-02-28","2026-03-31","2026-04-30","2026-05-31"]);
   expect(occurrences("2028-02-29","annual","2032-02-29")).toEqual(["2028-02-29","2029-02-28","2030-02-28","2031-02-28","2032-02-29"]);
 });
 it("uses exact currency minor units",()=>{expect([minorFactor("IQD"),minorFactor("OMR"),minorFactor("VND")]).toEqual([1000,1000,1]);});
 it("rejects running forecast overflow",()=>{expect(()=>projectCash({startingMinor:Number.MAX_SAFE_INTEGER,startDate:"2026-12-25",days:1,includeExpectedIncome:true,events:[{id:"x",date:"2026-12-25",amountMinor:2,label:"Credit",kind:"income"}]})).toThrow();});
 it("balances positive spending and net refunds including refund-only periods",()=>{
   for(const data of [
    engine([txn("purchase",{splits:[{bucketId:"food",amountMinor:1000,role:"expense"}]}),txn("refund",{type:"refund",amountMinor:700,splits:[{bucketId:"home",amountMinor:700,role:"refund"}]})]),
    engine([txn("refund",{type:"refund",amountMinor:700,splits:[{bucketId:"home",amountMinor:700,role:"refund"}]})])
   ]){const {links}=cashFlowSankey(data,"2026-12-01","2026-12-31");expect(links.filter(x=>x.target==="Spending").reduce((s,x)=>s+x.amountMinor,0)).toBe(links.filter(x=>x.source==="Spending").reduce((s,x)=>s+x.amountMinor,0));expect(links.every(x=>x.amountMinor>0)).toBe(true);}
 });
 it("excludes income whose account is not available in the report scope",()=>{expect(incomeRows(engine([txn("hidden",{accountId:"unknown",type:"income",amountMinor:1000})]),"2026-12-01","2026-12-31")).toEqual([]);});
});
