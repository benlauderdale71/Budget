import { createContext, useCallback, useContext, useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api.js";
import { adjacentMonth, dueDate, orderedLines, fullPaycheckWeeks } from "../weekly-budget.js";
import { minorToInput, parseAmount, todayISO, monthLabel } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Loading, Modal, Money, Notice, Page, useLoad } from "../ui.js";

import { FinanceMetric, StatusPill, shortDate } from "../finance-presentation.js";

type Line={id:string;name:string;amountMinor:number;period:"first"|"second";dueDay:number|null;kind:"fixed"|"variable";aliases:string;paymentMethod:string;notes:string;balanceMinor:number|null;paidReference:string};
type Plan={accountId:string;firstPeriodEndDay:number;incomeFirst:number;incomeSecond:number;weeklyPayMinor:number|null;lines:Line[];decisions:Record<string,string>};
type Transaction={id:string;date:string;payee:string;description:string;amountMinor:number;type:string};
type State={version:number;plan:Plan;carriedFrom:string|null;spaceId:string;accounts:{id:string;name:string}[];rows:(Line&{actualMinor:number})[];transactions:Transaction[];incomeTransactions?:{id:string;date:string;amountMinor:number}[];matches:{transactionId:string;lineId:string|null;reason:string}[]};
type Import={lines:(Omit<Line,"amountMinor">&{amountMinor:number|null})[];incomeFirst:number|null;incomeSecond:number|null;warnings:string[]};
const newLine=(period:Line["period"]):Line=>({id:crypto.randomUUID(),name:"",amountMinor:0,period,dueDay:null,kind:"fixed",aliases:"",paymentMethod:"",notes:"",balanceMinor:null,paidReference:""});
const sum=(values:number[])=>values.reduce((a,b)=>a+b,0);
const AmountValidity=createContext<(id:string,invalid:boolean)=>void>(()=>undefined);

export function MonthlyBudget(){
  const session=useSession();
  const [month,setMonth]=useState(todayISO().slice(0,7));
  const [dirty,setDirty]=useState(false);
  const url=scoped(session.householdId,"/monthly-budget?month="+month,session.spaceId);
  const state=useLoad(async()=>{const result=await api<State>(url,{cache:"no-store"});const neighbors=await Promise.all([-1,1].map(async offset=>{const adjacent=adjacentMonth(month,offset);try{return {month:adjacent,data:await api<State>(scoped(session.householdId,"/monthly-budget?month="+adjacent,session.spaceId),{cache:"no-store"})};}catch{return {month:adjacent,data:null};}}));return {url,result,neighbors};},[url,session.tick,session.incomingRevision]);
  const current=state.data?.url===url?state.data.result:undefined;
  function selectMonth(value:string){if(value&&(!dirty||window.confirm("Discard unsaved budget edits?"))){setDirty(false);setMonth(value);}}
  return <Page title="Monthly budget tracker" lede="Plan Friday–Thursday paycheck weeks, track bills by due date, reconcile posted bank activity and review purchases outside the plan. No ledger entries are created.">
    <div className="finance-toolbar"><div className="finance-month-nav"><button className="btn-secondary" aria-label="Previous month" onClick={()=>selectMonth(adjacentMonth(month,-1))}>‹</button><label><span className="sr">Budget month</span><input type="month" value={month} onChange={e=>selectMonth(e.target.value)}/></label><button className="btn-secondary" aria-label="Next month" onClick={()=>selectMonth(adjacentMonth(month,1))}>›</button><button className="btn-quiet" onClick={()=>selectMonth(todayISO().slice(0,7))}>Today</button></div><div className="row"><Link to="/bills" className="btn-secondary">Bill schedules</Link><Link to="/plan" className="btn-quiet">Category budget</Link></div></div>
    {session.user?.privacyMode?<Notice>Turn off privacy mode to view or edit detailed budget amounts.</Notice>:!current?state.error?<ErrorNote message={state.error} onRetry={session.bump}/>:<Loading label="Loading monthly budget"/>:<Editor key={url+":"+current.version+":"+current.carriedFrom} data={current} month={month} neighbors={state.data?.neighbors??[]} onMonth={selectMonth} onDirty={setDirty}/>}
  </Page>;
}

function Editor({data,month,neighbors,onMonth,onDirty}:{data:State;month:string;neighbors:{month:string;data:State|null}[];onMonth:(value:string)=>void;onDirty:(value:boolean)=>void}){
  const session=useSession(),access=useAccess();
  const [plan,setPlan]=useState<Plan>(data.plan),[dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState(""),[preview,setPreview]=useState<Import|null>(null),[showAll,setShowAll]=useState(false);
  const [view,setView]=useState<"weeks"|"items"|"review"|"setup">("weeks"),[selectedWeek,setSelectedWeek]=useState(""),[query,setQuery]=useState(""),[draft,setDraft]=useState<Line|null>(null);
  const locked=busy||session.offline||!access.canBudget;
  const [invalidAmounts,setInvalidAmounts]=useState<Set<string>>(new Set());
  const validity=useCallback((id:string,invalid:boolean)=>setInvalidAmounts(previous=>{if(previous.has(id)===invalid)return previous;const next=new Set(previous);if(invalid)next.add(id);else next.delete(id);return next;}),[]);
  useEffect(()=>{onDirty(dirty);},[dirty,onDirty]);
  useEffect(()=>{if(dirty)return session.holdDraft();},[dirty,session.holdDraft]);
  function change(next:Plan){setPlan(next);setDirty(true);setError("");}
  function remove(id:string){change({...plan,lines:plan.lines.filter(r=>r.id!==id),decisions:Object.fromEntries(Object.entries(plan.decisions).filter(([,v])=>v!==id))});}
  async function save(){
    if(locked)return;
    if(invalidAmounts.size){setError("Correct the highlighted amount fields before saving.");return;}
    if(!plan.accountId||plan.lines.some(r=>!r.name.trim())){setError("Choose a payment account and enter a name for every budget item.");return;}
    setBusy(true);setError("");setNotice("");
    try{await api(scoped(session.householdId,"/monthly-budget"),{method:"PUT",body:JSON.stringify({month,spaceId:data.spaceId,version:data.version,plan})},{queue:false});setDirty(false);onDirty(false);session.bump();}
    catch(e){setError(e instanceof Error?e.message:"Budget could not be saved.");}finally{setBusy(false);}
  }
  const savedAccount=plan.accountId===data.plan.accountId;
  const reconciled=new Map(data.rows.map(r=>[r.id,r.actualMinor]));
  const matchById=new Map(data.matches.map(m=>[m.transactionId,m]));
  const transactions=savedAccount?data.transactions:[];
  const unresolved=transactions.filter(t=>!matchById.get(t.id)?.lineId&&matchById.get(t.id)?.reason!=="One-time");
  const unmatchedAmount=sum(unresolved.map(t=>t.amountMinor));
  const legacyIncome=plan.incomeFirst+plan.incomeSecond;
  const weeklyPay=plan.weeklyPayMinor??null;
  const payFor=(p:Plan)=>p.weeklyPayMinor??null;
  const sources=new Map([[month,data],...neighbors.flatMap(n=>n.data&&n.data.plan.accountId===plan.accountId?[[n.month,n.data] as [string,State]]:[])]);
  const calendar=fullPaycheckWeeks({month,lines:plan.lines,firstPeriodEndDay:plan.firstPeriodEndDay,payMinor:weeklyPay,outflows:transactions,income:savedAccount?data.incomeTransactions??[]:[],matches:new Map(data.matches.map(m=>[m.transactionId,m.lineId])),available:true},
    neighbors.flatMap(n=>{
      if(!n.data)return [];
      const saved=n.data;
      const available=Boolean(plan.accountId&&saved.plan.accountId===plan.accountId&&(saved.version>0||saved.carriedFrom!==null));
      // Adjacent months use saved or carried-forward plans, never unsaved edits.
      return [{month:n.month,lines:saved.plan.lines,firstPeriodEndDay:saved.plan.firstPeriodEndDay,payMinor:payFor(saved.plan),outflows:saved.transactions,income:saved.incomeTransactions??[],matches:new Map(saved.matches.map(m=>[m.transactionId,m.lineId])),available}];
    }));
  const sourceMatch=(t:Transaction)=>sources.get(t.date.slice(0,7))?.matches.find(m=>m.transactionId===t.id);
  const income=weeklyPay===null?legacyIncome:calendar.monthlyPay,planned=sum(plan.lines.map(r=>r.amountMinor)),spent=sum(transactions.map(t=>t.amountMinor));
  const activeWeek=calendar.weeks.find(w=>w.start===selectedWeek)??calendar.weeks.find(w=>todayISO()>=w.start&&todayISO()<=w.end)??calendar.weeks[0];
  const visibleWeeks=selectedWeek==="all"?calendar.weeks:activeWeek?[activeWeek]:[];
  const itemRows=orderedLines(plan.lines,month).filter(r=>`${r.name} ${r.notes} ${r.aliases}`.toLowerCase().includes(query.toLowerCase()));
  function addItem(){setDraft(newLine("first"));}
  function applyItem(form:HTMLFormElement){if(invalidAmounts.size){setError("Correct the highlighted amount fields first.");return;}if(!draft||!draft.name.trim()||draft.dueDay!==null&&(!Number.isInteger(draft.dueDay)||draft.dueDay<1||draft.dueDay>31))return;const fields=new FormData(form);
    function readAmount(name:string){
      const value=fields.get(name);
      if(typeof value!=="string")throw new Error("Amount field unavailable.");
      if(!value.trim())return null;
      const cents=parseAmount(value,session.currency);
      if(cents<0)throw new Error("Use a nonnegative amount.");
      return cents;
    }
    const row={...draft,name:draft.name.trim()};
    try {
      row.amountMinor=readAmount("budgeted")??0;
      row.balanceMinor=readAmount("balance");
    } catch(err){
      setError(err instanceof Error?err.message:"Check the amounts.");
      return;
    }
    change({...plan,lines:plan.lines.some(r=>r.id===row.id)?plan.lines.map(r=>r.id===row.id?row:r):[...plan.lines,row]});setDraft(null);}

  function classify(t:Transaction,value:string){const decisions={...plan.decisions};if(value)decisions[t.id]=value;else delete decisions[t.id];change({...plan,decisions});}
  function addTransaction(t:Transaction){
    const period=Number(t.date.slice(8,10))<=plan.firstPeriodEndDay?"first":"second";
    const row={...newLine(period),name:t.payee||"New expense",amountMinor:t.amountMinor,dueDay:Number(t.date.slice(8,10)),aliases:t.payee};
    change({...plan,lines:[...plan.lines,row],decisions:{...plan.decisions,[t.id]:row.id}});
  }
  function applyImport(replace:boolean){
    if(!preview)return;
    if(invalidAmounts.size){setError("Correct the highlighted import amounts before applying.");return;}
    if(replace&&plan.lines.length&&!window.confirm("Replace the items in this month's budget? Existing ledger transactions will not change."))return;
    if(preview.lines.some(r=>r.amountMinor===null)){setError("Fill in unreadable amounts in the import preview before applying.");return;}
    const rows=preview.lines.map(r=>({...r,amountMinor:r.amountMinor??0}));
    const existing=replace?[]:plan.lines;
    const signature=(r:Line)=>JSON.stringify([r.name.trim().toLowerCase(),r.amountMinor,r.period,r.dueDay,r.kind]);
    const seen=new Set(existing.map(signature));
    const additions=rows.filter(r=>{const key=signature(r);if(seen.has(key))return false;seen.add(key);return true;});
    change({...plan,lines:[...existing,...additions],incomeFirst:preview.incomeFirst??plan.incomeFirst,incomeSecond:preview.incomeSecond??plan.incomeSecond,decisions:replace?{}:plan.decisions});
    setNotice("Imported into the draft. Review items and save the monthly budget.");setPreview(null);setView("items");
  }
  return <AmountValidity.Provider value={validity}><div className="finance-workspace">
    {data.carriedFrom&&<Notice>Carried forward from {monthLabel(data.carriedFrom)}. Save to create this month's independent budget.</Notice>}
    {error&&<ErrorNote message={error}/>}
    {notice&&<Notice>{notice}</Notice>}
    <div className="finance-summary"><FinanceMetric label="Planned income" minor={income} hint={weeklyPay===null?"Original monthly plan; weekly pay not set":"Actual Friday count"} neutral/><FinanceMetric label="Monthly budget" minor={planned} neutral/><FinanceMetric label="Actual spending" minor={savedAccount&&plan.accountId?spent:null} neutral/><FinanceMetric label="Projected surplus" minor={income-planned} emphasis hint="Income less planned expenses"/></div>
    <div className="finance-toolbar finance-nav"><div className="finance-tabs" role="group" aria-label="Budget view">{([["weeks","Paycheck weeks"],["items","All budget items"],["review","Review transactions"],["setup","Setup & import"]] as const).map(([id,label])=><button key={id} type="button" aria-pressed={view===id} onClick={()=>setView(id)}>{label}{id==="items"&&<span>{plan.lines.length}</span>}{id==="review"&&unresolved.length>0&&<span>{unresolved.length}</span>}</button>)}</div><div className="row"><button className="btn-secondary" disabled={locked} onClick={addItem}>+ Add item</button><button className="btn" disabled={locked||!dirty} onClick={()=>void save()}>{busy?"Saving…":"Save budget"}</button></div></div>
    {dirty&&<div className="finance-save-note" role="status">Unsaved changes · save to update matching and sync across devices.</div>}
    {!plan.lines.length&&view==="weeks"&&<div className="finance-empty"><h2>Start your monthly budget</h2><p>Import your existing spreadsheet or add items manually, then select your payment account and Friday pay.</p><button className="btn" onClick={()=>setView("setup")}>Set up & import</button></div>}
    {view==="weeks"&&<>
      <div className="finance-section-head"><div><h2>Paycheck weeks</h2><p>Friday through Thursday · {monthLabel(month)}</p></div><button className="btn-secondary" onClick={()=>setSelectedWeek(selectedWeek==="all"?"":"all")}>{selectedWeek==="all"?"Single week":"Show all weeks"}</button></div>
      <div className="finance-week-picker" role="group" aria-label="Paycheck week">{calendar.weeks.map(w=><button key={w.start} aria-pressed={selectedWeek!=="all"&&w.start===activeWeek?.start} onClick={()=>setSelectedWeek(w.start)}><span>{shortDate(w.start)} – {shortDate(w.end)}</span><strong><Money minor={w.planned} tone={false}/></strong><small>{todayISO()>=w.start&&todayISO()<=w.end?"Current week":w.items.length+" items"}{w.partial?" · Cross-month":""}</small></button>)}</div>
      {visibleWeeks.map(w=><section className="finance-panel" key={w.start}><header className="finance-section-head"><div><span className="finance-eyebrow">PAYCHECK WEEK</span><h2>{shortDate(w.start)} – {shortDate(w.end)}, {w.end.slice(0,4)}</h2><p>Friday {w.start} – Thursday {w.end}</p></div>{w.partial&&<StatusPill>Cross-month</StatusPill>}</header>
        {w.missingMonths.length>0&&<Notice>Budget unavailable for {w.missingMonths.join(", ")}. Totals are incomplete.</Notice>}
        <div className="finance-summary week-summary"><FinanceMetric label="Friday paycheck" minor={w.payKnown?w.pay:null} hint="Expected" neutral/><FinanceMetric label="Bills & allowances" minor={w.planned} neutral/><FinanceMetric label="Posted outflows" minor={w.spent} neutral/><FinanceMetric label="Planned remaining" minor={!w.payKnown||w.missingMonths.length?null:w.pay-w.planned} emphasis/></div>
        <div className="finance-week-extra"><span>Posted income <Money minor={w.received}/></span><span>Actual net cash flow <Money minor={w.received-w.spent}/></span><span>Unmatched outflows <Money minor={w.unplanned} tone={false}/></span></div>
        {w.partial&&<details className="finance-details"><summary>Monthly allocation</summary>{w.pieces.map(p=><p key={p.month}>{monthLabel(p.month)}: planned <Money minor={p.planned} tone={false}/> · posted <Money minor={p.spent} tone={false}/>{p.month!==month&&<button className="btn-quiet" onClick={()=>onMonth(p.month)}>Open budget</button>}</p>)}</details>}
        <div className="finance-list-head"><span>Due date / item</span><span>Budgeted / matched</span></div>
        <div className="finance-list">{w.items.map(i=>{const source=sources.get(i.month);const actual=i.allocated?sum(w.actual.filter(t=>t.date.startsWith(i.month+"-")&&sourceMatch(t)?.lineId===i.line.id).map(t=>t.amountMinor)):i.month===month?savedAccount?reconciled.get(i.line.id)??0:0:source?.rows.find(r=>r.id===i.line.id)?.actualMinor??0;const status=i.amountMinor===0?"No amount":actual>=i.amountMinor?"Covered":actual>0?"Partial":i.allocated?"Not spent":i.date<todayISO()?"Past due · unmatched":"Upcoming";return <article className="finance-list-row" key={i.month+":"+i.line.id}><div className="finance-date"><strong>{i.date.slice(8,10)}</strong><small>{shortDate(i.date).split(" ")[0]}</small></div><div className="finance-item-name"><strong>{i.line.name}</strong><small>{i.allocated?"Allowance":i.line.paymentMethod||"Bill"}{i.month!==month?" · "+monthLabel(i.month):""}</small>{i.line.notes&&<small>{i.line.notes}</small>}<StatusPill tone={i.amountMinor>0&&actual>=i.amountMinor?"good":actual>0?"warn":!i.allocated&&i.date<todayISO()&&i.amountMinor>0?"bad":"neutral"}>{status}</StatusPill></div><div className="finance-amount"><strong><Money minor={i.amountMinor} tone={false}/></strong><small>Matched <Money minor={actual} tone={false}/></small><button className="btn-quiet" disabled={i.month===month&&locked} onClick={()=>i.month===month?setDraft({...i.line}):onMonth(i.month)}>{i.month===month?"Edit":"Open month"}</button></div></article>;})}</div>
        {!w.items.length&&<p className="finance-empty">No dated bills or allowances in this week.</p>}
        <details className="finance-details"><summary>Posted transactions ({w.actual.length})</summary><div className="finance-list">{w.actual.map(t=><div className="finance-list-row" key={t.id}><div className="finance-date"><strong>{t.date.slice(8,10)}</strong><small>{shortDate(t.date).split(" ")[0]}</small></div><div className="finance-item-name"><strong>{t.payee}</strong><small>{sources.get(t.date.slice(0,7))?.plan.lines.find(r=>r.id===sourceMatch(t)?.lineId)?.name??sourceMatch(t)?.reason??"Unreviewed"}</small></div><div className="finance-amount"><Money minor={t.amountMinor} tone={false}/></div></div>)}</div><button className="btn-secondary" onClick={()=>setView("review")}>Review selected month's transactions</button></details>
      </section>)}
      {calendar.undated.length>0&&<div className="finance-panel"><h3>Needs a due date ({calendar.undated.length})</h3><p>Undated fixed expenses are included in the month, not allocated to a week.</p>{calendar.undated.map(r=><div className="finance-list-row" key={r.id}><strong>{r.name}</strong><Money minor={r.amountMinor} tone={false}/><button className="btn-secondary" disabled={locked} onClick={()=>setDraft({...r})}>Set date</button></div>)}</div>}
    </>}
    {view==="items"&&<section className="finance-panel"><div className="finance-section-head"><div><h2>All budget items</h2><p>{itemRows.length} of {plan.lines.length} · Ordered by due date</p></div><button className="btn-secondary" disabled={locked} onClick={addItem}>+ Add item</button></div><Field label="Search budget items"><input type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search bills, merchants or notes"/></Field><div className="finance-list">{itemRows.map(r=>{const actual=savedAccount?reconciled.get(r.id)??0:0;const date=dueDate(month,r.dueDay);return <article className="finance-list-row" key={r.id}><div className="finance-date"><strong>{date?date.slice(8,10):"—"}</strong><small>{date?shortDate(date).split(" ")[0]:"Undated"}</small></div><div className="finance-item-name"><strong>{r.name}</strong><small>{r.kind==="variable"?"Variable allowance":"Fixed payment"}{r.paymentMethod?" · "+r.paymentMethod:""}</small>{r.balanceMinor!==null&&<small>Balance owed <Money minor={r.balanceMinor} tone={false}/></small>}</div><div className="finance-amount"><strong><Money minor={r.amountMinor} tone={false}/></strong><small>Matched <Money minor={actual} tone={false}/></small><button className="btn-secondary" disabled={locked} onClick={()=>setDraft({...r})}>Edit</button></div></article>;})}</div>{!itemRows.length&&<p className="finance-empty">No items found.</p>}</section>}
    {view==="review"&&<>    <section className="card finance-review"><h2>Review transactions</h2><p>{unresolved.length} transactions need review · <Money minor={unmatchedAmount}/></p><label className="finance-check"><input type="checkbox" checked={showAll} onChange={e=>setShowAll(e.target.checked)}/> Show all posted outflows including matched and one-time items</label>
      {!savedAccount&&<Notice>Save the selected account before reviewing its transactions.</Notice>}
      <div className="finance-table"><table className="finance-review-table"><thead><tr><th>Date</th><th>Merchant</th><th>Amount</th><th>Match / decision</th><th>Action</th></tr></thead><tbody>{(showAll?transactions:unresolved).map(t=>{const match=matchById.get(t.id),choice=plan.decisions[t.id]??"";return <tr key={t.id}><td data-label="Date">{t.date}</td><td data-label="Merchant">{t.payee}<small>{t.description}</small></td><td data-label="Amount"><Money minor={t.amountMinor} tone={false}/></td><td data-label="Decision"><select aria-label={"Review "+t.payee} value={choice} disabled={locked} onChange={e=>classify(t,e.target.value)}><option value="">Automatic / {match?.reason??"Unreviewed"}</option><option value="one-time">One-time expense</option>{plan.lines.map(r=><option value={r.id} key={r.id}>{r.name} ({r.period}, {minorToInput(r.amountMinor,session.currency)})</option>)}</select>{match?.lineId&&<small>Matched to {data.plan.lines.find(r=>r.id===match.lineId)?.name}</small>}</td><td data-label="Action"><button className="btn-secondary" disabled={locked||!!choice} onClick={()=>addTransaction(t)}>Add to monthly budget</button></td></tr>;})}</tbody></table></div>
      {!unresolved.length&&savedAccount&&<p>No unresolved posted outflows in the saved budget for this month.</p>}
      <button className="btn" disabled={locked||!dirty} onClick={()=>void save()}>Save budget and review decisions</button>
    </section>
</>}
    {view==="setup"&&<>    <section className="card"><h2>Account and paycheck settings</h2><div className="finance-fields">
      <Field label="Payment account"><select disabled={locked} value={plan.accountId} onChange={e=>change({...plan,accountId:e.target.value,decisions:{}})}><option value="">Choose the account to track</option>{data.accounts.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
      <Field label="Expected net paycheck every Friday"><Amount value={weeklyPay} disabled={locked} onValue={n=>change({...plan,weeklyPayMinor:n})}/></Field>
      </div><p className="muted">{plan.weeklyPayMinor==null&&legacyIncome>0?"Your original monthly income is preserved. Enter your actual weekly pay to calculate each Friday paycheck. ":""}Income totals count actual Fridays in the selected month, including five-paycheck months.</p>
      <details><summary>Original spreadsheet period settings (used for undated allowances)</summary><Field label="First period ends on day"><input type="number" min={1} max={30} value={plan.firstPeriodEndDay} disabled={locked} onChange={e=>{const n=Number(e.target.value);if(Number.isInteger(n)&&n>=1&&n<=30)change({...plan,firstPeriodEndDay:n});}}/></Field><div className="grid two"><Field label="First period planned income"><Amount value={plan.incomeFirst} disabled={locked} onValue={n=>change({...plan,incomeFirst:n??0})}/></Field><Field label="Second period planned income"><Amount value={plan.incomeSecond} disabled={locked} onValue={n=>change({...plan,incomeSecond:n??0})}/></Field></div></details>
      <p className="muted">Posted outflows include recorded card and loan payments, but not internal transfers, pending activity or opening/reconciliation entries. Planned income is not a bank balance.</p>
      <button className="btn" disabled={locked||!dirty} onClick={()=>void save()}>Save monthly budget</button>
    </section>
    <section className="card"><h2>Import your budget</h2><p className="muted">Upload a spreadsheet, PDF or screenshot, then review extracted rows before saving.</p><form onSubmit={async e=>{e.preventDefault();if(locked)return;const form=new FormData(e.currentTarget);form.set("month",month);form.set("spaceId",data.spaceId);setBusy(true);setError("");try{setPreview(await api<Import>(scoped(session.householdId,"/monthly-budget/import"),{method:"POST",body:form},{queue:false}));}catch(err){setError(err instanceof Error?err.message:"Import failed.");}finally{setBusy(false);}}}>
      <Field label="Budget file"><input name="file" type="file" accept=".png,.jpg,.jpeg,.webp,.pdf,.csv,.xls,.xlsx" required disabled={locked}/></Field><button className="btn-secondary" disabled={locked}>Preview import</button></form>
      {preview&&<><Notice>Review extracted amounts, due dates and periods. Nothing is saved yet. Paid flags are references, not actual payments.</Notice><details><summary>{preview.warnings.length} import notes</summary><ul>{preview.warnings.map((w,i)=><li key={i}>{w}</li>)}</ul></details>
      <div className="table-scroll"><table><thead><tr><th>Item</th><th>Amount</th><th>Period</th><th>Due day</th><th>Type</th><th>Remove</th></tr></thead><tbody>{preview.lines.map(r=><tr key={r.id}><td><input aria-label="Imported item name" value={r.name} onChange={e=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,name:e.target.value}:l)})}/></td><td><Amount value={r.amountMinor} disabled={locked} onValue={n=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,amountMinor:n}:l)})}/></td><td><select aria-label="Imported period" value={r.period} onChange={e=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,period:e.target.value as Line["period"]}:l)})}><option value="first">First</option><option value="second">Second</option></select></td><td><input aria-label="Imported due day" type="number" min={1} max={31} value={r.dueDay??""} onChange={e=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,dueDay:e.target.value?Number(e.target.value):null}:l)})}/></td><td><select aria-label="Imported item type" value={r.kind} onChange={e=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,kind:e.target.value as Line["kind"]}:l)})}><option value="fixed">Fixed</option><option value="variable">Variable</option></select></td><td><button className="btn-quiet" onClick={()=>setPreview({...preview,lines:preview.lines.filter(l=>l.id!==r.id)})}>Remove</button></td></tr>)}</tbody></table></div>
      <div className="row"><button className="btn-secondary" disabled={locked} onClick={()=>applyImport(false)}>Append to draft</button><button className="btn-secondary" disabled={locked} onClick={()=>applyImport(true)}>Replace draft</button><button className="btn-quiet" onClick={()=>setPreview(null)}>Cancel</button></div></>}
    </section>
</>}
    {draft&&<Modal title={plan.lines.some(r=>r.id===draft.id)?"Edit budget item":"Add budget item"} onClose={()=>setDraft(null)}><form className="finance-editor" onSubmit={e=>{e.preventDefault();applyItem(e.currentTarget);}}>
      <Field label="Bill or expense name"><input required value={draft.name} onChange={e=>setDraft({...draft,name:e.target.value})}/></Field>
      <div className="finance-fields"><Field label="Budgeted amount"><Amount name="budgeted" value={draft.amountMinor} disabled={locked} onValue={n=>setDraft(d=>d?{...d,amountMinor:n??0}:d)}/></Field><Field label="Due day of month"><input type="number" min={1} max={31} value={draft.dueDay??""} onChange={e=>setDraft({...draft,dueDay:e.target.value?Number(e.target.value):null})}/></Field><Field label="Expense type"><select value={draft.kind} onChange={e=>setDraft({...draft,kind:e.target.value as Line["kind"]})}><option value="fixed">Fixed bill</option><option value="variable">Variable allowance</option></select></Field><Field label="Original allocation period"><select value={draft.period} onChange={e=>setDraft({...draft,period:e.target.value as Line["period"]})}><option value="first">First</option><option value="second">Second</option></select></Field></div>
      <details className="finance-details"><summary>Payment and matching details</summary><Field label="Merchant aliases (comma separated)"><input value={draft.aliases} onChange={e=>setDraft({...draft,aliases:e.target.value})}/></Field><Field label="Payment method"><input value={draft.paymentMethod} onChange={e=>setDraft({...draft,paymentMethod:e.target.value})}/></Field><Field label="Balance owed"><Amount name="balance" value={draft.balanceMinor} disabled={locked} onValue={n=>setDraft(d=>d?{...d,balanceMinor:n}:d)}/></Field><Field label="Imported paid reference"><input value={draft.paidReference} onChange={e=>setDraft({...draft,paidReference:e.target.value})}/></Field><Field label="Notes"><textarea value={draft.notes} onChange={e=>setDraft({...draft,notes:e.target.value})}/></Field></details>
      <div className="finance-toolbar"><button className="btn" type="submit" disabled={locked||!draft.name.trim()}>Apply changes</button>{plan.lines.some(r=>r.id===draft.id)&&<button className="btn-danger" type="button" disabled={locked} onClick={()=>{if(window.confirm("Remove this budget item? Ledger transactions will not change.")){remove(draft.id);setDraft(null);}}}>Remove item</button>}</div><p className="muted">Apply to draft, then save the monthly budget.</p>
    </form></Modal>}
  </div></AmountValidity.Provider>;

}
function Amount({name,value,disabled,onValue}:{name?:string;value:number|null;disabled:boolean;onValue:(n:number|null)=>void}){
  const session=useSession();
  const [text,setText]=useState(value==null?"":minorToInput(value,session.currency));
  const [invalid,setInvalid]=useState("");
  const id=useId(),report=useContext(AmountValidity);
  useEffect(()=>{report(id,Boolean(invalid));return()=>report(id,false);},[id,invalid,report]);
  useEffect(()=>{setText(value==null?"":minorToInput(value,session.currency));setInvalid("");},[value,session.currency]);
  return <div><input name={name} aria-label="Amount" aria-invalid={Boolean(invalid)} inputMode="decimal" value={text} disabled={disabled} onChange={e=>{const next=e.target.value;setText(next);try{if(next.trim()&&parseAmount(next,session.currency)<0)throw new Error("Use a nonnegative amount.");setInvalid("");}catch(err){setInvalid(err instanceof Error?err.message:"Invalid amount.");}}} onBlur={()=>{if(!text.trim()){setInvalid("");onValue(null);return;}try{const n=parseAmount(text,session.currency);if(n<0)throw new Error("Use a nonnegative amount.");setInvalid("");onValue(n);}catch(e){setInvalid((e instanceof Error?e.message:"Invalid amount.")+" Previous saved value is unchanged.");}}}/>{invalid&&<><small role="alert" className="muted">{invalid}</small><button type="button" className="btn-quiet" onClick={()=>{setText(value==null?"":minorToInput(value,session.currency));setInvalid("");}}>Restore previous amount</button></>}</div>;
}
