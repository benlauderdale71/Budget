import { test } from "node:test";
import assert from "node:assert/strict";
import { dueDate, orderedLines, weeklyBudget } from "../src/weekly-budget.ts";
const bill=(id:string,dueDay:number|null,amountMinor:number,kind:"fixed"|"variable"="fixed",period:"first"|"second"="first")=>({id,name:id,period,dueDay,amountMinor,kind});
test("Friday to Thursday spans include month-boundary days without counting outside-month income",()=>{
 const x=weeklyBudget("2026-12",[bill("rent",1,10000),bill("phone",11,2000),bill("last",31,3000)],13,196300,[],[],new Map());
 assert.deepEqual(x.weeks.map(w=>[w.start,w.end]),[["2026-11-27","2026-12-03"],["2026-12-04","2026-12-10"],["2026-12-11","2026-12-17"],["2026-12-18","2026-12-24"],["2026-12-25","2026-12-31"]]);
 assert.equal(x.weeks.reduce((s,w)=>s+w.pay,0),785200);
 assert.deepEqual(x.weeks.map(w=>w.planned),[10000,0,2000,0,3000]);
});
test("five-Friday months count five paychecks; leap month clamps due dates",()=>{
 assert.equal(weeklyBudget("2027-01",[],13,1000,[],[],new Map()).weeks.reduce((s,w)=>s+w.pay,0),5000);
 assert.equal(dueDate("2028-02",31),"2028-02-29");
 assert.equal(dueDate("2027-02",31),"2027-02-28");
});
test("variable allocations preserve cents, no invented due date for undated fixed costs",()=>{
 const x=weeklyBudget("2026-12",[bill("groceries",null,70001,"variable"),bill("gas",null,15001,"variable","second"),bill("unknown",null,2000)],13,0,[],[],new Map());
 assert.equal(x.weeks.reduce((s,w)=>s+w.planned,0),85002);
 assert.deepEqual(x.undated.map(r=>r.id),["unknown"]);
});
test("posted activity uses posting date and remains chronological, not bill due date",()=>{
 const x=weeklyBudget("2026-12",[bill("rent",1,10000)],13,1000,[{id:"b",date:"2026-12-11",amountMinor:10000},{id:"a",date:"2026-12-10",amountMinor:500}], [{id:"p",date:"2026-12-11",amountMinor:1000}],new Map([["b","rent"]]));
 assert.equal(x.weeks[1].spent,500); assert.equal(x.weeks[1].unplanned,500);
 assert.equal(x.weeks[2].spent,10000);assert.equal(x.weeks[2].received,1000);assert.equal(x.weeks[2].unplanned,0);
 assert.deepEqual(orderedLines([bill("later",9,0),bill("undated",null,0),bill("earlier",1,0)],"2026-12").map(r=>r.id),["earlier","later","undated"]);
});

test("short months retain both undated variable allowances even with a late period cutoff",()=>{
 const x=weeklyBudget("2027-02",[bill("a",null,101,"variable"),bill("b",null,99,"variable","second")],30,0,[],[],new Map());
 assert.equal(x.weeks.reduce((s,w)=>s+w.planned,0),200);
});
