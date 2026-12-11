import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api.js";
import { adjacentMonth, dueDate, orderedLines, fullPaycheckWeeks } from "../weekly-budget.js";
import { minorToInput, parseAmount, todayISO } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Loading, Money, Notice, Page, useLoad } from "../ui.js";

type Line={id:string;name:string;amountMinor:number;period:"first"|"second";dueDay:number|null;kind:"fixed"|"variable";aliases:string;paymentMethod:string;notes:string;balanceMinor:number|null;paidReference:string};
type Plan={accountId:string;firstPeriodEndDay:number;incomeFirst:number;incomeSecond:number;weeklyPayMinor:number|null;lines:Line[];decisions:Record<string,string>};
type Transaction={id:string;date:string;payee:string;description:string;amountMinor:number;type:string};
type State={version:number;plan:Plan;carriedFrom:string|null;spaceId:string;accounts:{id:string;name:string}[];rows:(Line&{actualMinor:number})[];transactions:Transaction[];incomeTransactions?:{id:string;date:string;amountMinor:number}[];matches:{transactionId:string;lineId:string|null;reason:string}[]};
type Import={lines:(Omit<Line,"amountMinor">&{amountMinor:number|null})[];incomeFirst:number;incomeSecond:number;warnings:string[]};
const newLine=(period:Line["period"]):Line=>({id:crypto.randomUUID(),name:"",amountMinor:0,period,dueDay:null,kind:"fixed",aliases:"",paymentMethod:"",notes:"",balanceMinor:null,paidReference:""});
const sum=(values:number[])=>values.reduce((a,b)=>a+b,0);

export function MonthlyBudget(){
  const session=useSession();
  const [month,setMonth]=useState(todayISO().slice(0,7));
  const [dirty,setDirty]=useState(false);
  const url=scoped(session.householdId,"/monthly-budget?month="+month,session.spaceId);
  const state=useLoad(async()=>{const result=await api<State>(url,{cache:"no-store"});const neighbors=await Promise.all([-1,1].map(async offset=>{const adjacent=adjacentMonth(month,offset);try{return {month:adjacent,data:await api<State>(scoped(session.householdId,"/monthly-budget?month="+adjacent,session.spaceId),{cache:"no-store"})};}catch{return {month:adjacent,data:null};}}));return {url,result,neighbors};},[url,session.tick,session.incomingRevision]);
  const current=state.data?.url===url?state.data.result:undefined;
  function selectMonth(value:string){if(value&&(!dirty||window.confirm("Discard unsaved budget edits?"))){setDirty(false);setMonth(value);}}
  return <Page title="Monthly budget tracker" lede="Plan Friday–Thursday paycheck weeks, track bills by due date, reconcile posted bank activity and review purchases outside the plan. No ledger entries are created.">
    <div className="row"><Field label="Month"><input type="month" value={month} onChange={e=>selectMonth(e.target.value)}/></Field><Link to="/plan">Category budget</Link><Link to="/bills">Bill schedules</Link></div>
    {session.user?.privacyMode?<Notice>Turn off privacy mode to view or edit detailed budget amounts.</Notice>:!current?state.error?<ErrorNote message={state.error} onRetry={session.bump}/>:<Loading label="Loading monthly budget"/>:<Editor key={url+":"+current.version+":"+current.carriedFrom} data={current} month={month} neighbors={state.data?.neighbors??[]} onMonth={selectMonth} onDirty={setDirty}/>}
  </Page>;
}

function Editor({data,month,neighbors,onMonth,onDirty}:{data:State;month:string;neighbors:{month:string;data:State|null}[];onMonth:(value:string)=>void;onDirty:(value:boolean)=>void}){
  const session=useSession(),access=useAccess();
  const [plan,setPlan]=useState<Plan>(data.plan),[dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState(""),[preview,setPreview]=useState<Import|null>(null),[showAll,setShowAll]=useState(false);
  const locked=busy||session.offline||!access.canBudget;
  useEffect(()=>{onDirty(dirty);},[dirty,onDirty]);
  useEffect(()=>{if(dirty)return session.holdDraft();},[dirty,session.holdDraft]);
  function change(next:Plan){setPlan(next);setDirty(true);setError("");}
  function edit(id:string,patch:Partial<Line>){change({...plan,lines:plan.lines.map(r=>r.id===id?{...r,...patch}:r)});}
  function remove(id:string){change({...plan,lines:plan.lines.filter(r=>r.id!==id),decisions:Object.fromEntries(Object.entries(plan.decisions).filter(([,v])=>v!==id))});}
  async function save(){
    if(locked)return;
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
  const weeklyPay=plan.weeklyPayMinor??(legacyIncome>0?Math.round(legacyIncome/4):null);
  const payFor=(p:Plan)=>p.weeklyPayMinor??(p.incomeFirst+p.incomeSecond>0?Math.round((p.incomeFirst+p.incomeSecond)/4):null);
  const sources=new Map([[month,data],...neighbors.flatMap(n=>n.data?[[n.month,n.data] as [string,State]]:[])]);
  const calendar=fullPaycheckWeeks({month,lines:plan.lines,firstPeriodEndDay:plan.firstPeriodEndDay,payMinor:weeklyPay,outflows:transactions,income:savedAccount?data.incomeTransactions??[]:[],matches:new Map(data.matches.map(m=>[m.transactionId,m.lineId])),available:true},
    neighbors.flatMap(n=>{
      if(!n.data)return [];
      const saved=n.data;
      const available=saved.version>0||saved.carriedFrom!==null;
      // Adjacent months use saved or carried-forward plans, never unsaved edits.
      return [{month:n.month,lines:saved.plan.lines,firstPeriodEndDay:saved.plan.firstPeriodEndDay,payMinor:payFor(saved.plan),outflows:saved.transactions,income:saved.incomeTransactions??[],matches:new Map(saved.matches.map(m=>[m.transactionId,m.lineId])),available}];
    }));
  const sourceMatch=(t:Transaction)=>sources.get(t.date.slice(0,7))?.matches.find(m=>m.transactionId===t.id);
  const income=calendar.monthlyPay,planned=sum(plan.lines.map(r=>r.amountMinor)),spent=sum(transactions.map(t=>t.amountMinor));
  const periodRows=(period:Line["period"])=>orderedLines(plan.lines.filter(r=>r.period===period),month);
  function classify(t:Transaction,value:string){const decisions={...plan.decisions};if(value)decisions[t.id]=value;else delete decisions[t.id];change({...plan,decisions});}
  function addTransaction(t:Transaction){
    const period=Number(t.date.slice(8,10))<=plan.firstPeriodEndDay?"first":"second";
    const row={...newLine(period),name:t.payee||"New expense",amountMinor:t.amountMinor,dueDay:Number(t.date.slice(8,10)),aliases:t.payee};
    change({...plan,lines:[...plan.lines,row],decisions:{...plan.decisions,[t.id]:row.id}});
  }
  function applyImport(replace:boolean){
    if(!preview)return;
    if(replace&&plan.lines.length&&!window.confirm("Replace the items in this month's budget? Existing ledger transactions will not change."))return;
    if(preview.lines.some(r=>r.amountMinor===null)){setError("Fill in unreadable amounts in the import preview before applying.");return;}
    const rows=preview.lines.map(r=>({...r,amountMinor:r.amountMinor??0}));
    const existing=replace?[]:plan.lines;
    const signature=(r:Line)=>JSON.stringify([r.name.trim().toLowerCase(),r.amountMinor,r.period,r.dueDay,r.kind]);
    const seen=new Set(existing.map(signature));
    const additions=rows.filter(r=>{const key=signature(r);if(seen.has(key))return false;seen.add(key);return true;});
    change({...plan,lines:[...existing,...additions],incomeFirst:preview.incomeFirst||plan.incomeFirst,incomeSecond:preview.incomeSecond||plan.incomeSecond,decisions:replace?{}:plan.decisions});
    setNotice("Imported into the draft. Review items and save the monthly budget.");setPreview(null);
  }
  return <>
    {data.carriedFrom&&<Notice>Carried forward from {data.carriedFrom}. Save to create this month's independent budget. Transaction decisions start fresh.</Notice>}
    {error&&<ErrorNote message={error}/>}
    {notice&&<Notice>{notice}</Notice>}
    {dirty&&<Notice>Unsaved changes. Save to refresh transaction matches and keep the budget on all devices.</Notice>}
    <section className="card">
      <Field label="Payment account"><select disabled={locked} value={plan.accountId} onChange={e=>change({...plan,accountId:e.target.value,decisions:{}})}><option value="">Choose the account to track</option>{data.accounts.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
      <Field label="Expected net paycheck every Friday"><Amount value={weeklyPay} disabled={locked} onValue={n=>change({...plan,weeklyPayMinor:n})}/></Field>
      <p className="muted">{plan.weeklyPayMinor==null&&legacyIncome>0?"Estimated from the two imported income periods divided into four paychecks; enter your actual weekly pay to override. ":""}Income totals count actual Fridays in the selected month, including five-paycheck months.</p>
      <details><summary>Original spreadsheet period settings (used for undated allowances)</summary><Field label="First period ends on day"><input type="number" min={1} max={30} value={plan.firstPeriodEndDay} disabled={locked} onChange={e=>{const n=Number(e.target.value);if(Number.isInteger(n)&&n>=1&&n<=30)change({...plan,firstPeriodEndDay:n});}}/></Field><div className="grid two"><Field label="First period planned income"><Amount value={plan.incomeFirst} disabled={locked} onValue={n=>change({...plan,incomeFirst:n??0})}/></Field><Field label="Second period planned income"><Amount value={plan.incomeSecond} disabled={locked} onValue={n=>change({...plan,incomeSecond:n??0})}/></Field></div></details>
      <div className="grid two"><div><p>Planned income</p><strong><Money minor={income}/></strong></div><div><p>Planned spending</p><strong><Money minor={planned}/></strong></div><div><p>Projected remaining</p><strong><Money minor={income-planned}/></strong></div><div><p>Posted outflows on selected account</p><strong><Money minor={spent}/></strong></div></div>
      <p className="muted">Posted outflows include recorded card and loan payments, but not internal transfers, pending activity or opening/reconciliation entries. Planned income is not a bank balance.</p>
      <button className="btn" disabled={locked||!dirty} onClick={()=>void save()}>Save monthly budget</button>
    </section>
    <section className="card"><h2>Import spreadsheet or image</h2><form onSubmit={async e=>{e.preventDefault();if(locked)return;const form=new FormData(e.currentTarget);form.set("month",month);form.set("spaceId",data.spaceId);setBusy(true);setError("");try{setPreview(await api<Import>(scoped(session.householdId,"/monthly-budget/import"),{method:"POST",body:form},{queue:false}));}catch(err){setError(err instanceof Error?err.message:"Import failed.");}finally{setBusy(false);}}}>
      <Field label="Budget file"><input name="file" type="file" accept=".png,.jpg,.jpeg,.webp,.pdf,.csv,.xls,.xlsx" required disabled={locked}/></Field><button className="btn-secondary" disabled={locked}>Preview import</button></form>
      {preview&&<><Notice>Review extracted amounts, due dates and periods. Nothing is saved yet. Paid flags are references, not actual payments.</Notice><details><summary>{preview.warnings.length} import notes</summary><ul>{preview.warnings.map((w,i)=><li key={i}>{w}</li>)}</ul></details>
      <div className="table-scroll"><table><thead><tr><th>Item</th><th>Amount</th><th>Period</th><th>Due day</th><th>Type</th><th>Remove</th></tr></thead><tbody>{preview.lines.map(r=><tr key={r.id}><td><input aria-label="Imported item name" value={r.name} onChange={e=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,name:e.target.value}:l)})}/></td><td><Amount value={r.amountMinor} disabled={locked} onValue={n=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,amountMinor:n}:l)})}/></td><td><select aria-label="Imported period" value={r.period} onChange={e=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,period:e.target.value as Line["period"]}:l)})}><option value="first">First</option><option value="second">Second</option></select></td><td><input aria-label="Imported due day" type="number" min={1} max={31} value={r.dueDay??""} onChange={e=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,dueDay:e.target.value?Number(e.target.value):null}:l)})}/></td><td><select aria-label="Imported item type" value={r.kind} onChange={e=>setPreview({...preview,lines:preview.lines.map(l=>l.id===r.id?{...l,kind:e.target.value as Line["kind"]}:l)})}><option value="fixed">Fixed</option><option value="variable">Variable</option></select></td><td><button className="btn-quiet" onClick={()=>setPreview({...preview,lines:preview.lines.filter(l=>l.id!==r.id)})}>Remove</button></td></tr>)}</tbody></table></div>
      <div className="row"><button className="btn-secondary" disabled={locked} onClick={()=>applyImport(false)}>Append to draft</button><button className="btn-secondary" disabled={locked} onClick={()=>applyImport(true)}>Replace draft</button><button className="btn-quiet" onClick={()=>setPreview(null)}>Cancel</button></div></>}
    </section>
    <section className="card"><h2>Friday–Thursday weekly budget</h2>
      <p className="muted">Bills are ordered by calendar due date. Undated variable allowances are allocated proportionally across calendar days in their original period; no due date is invented. Every week includes all seven days, including adjacent months. Each bill belongs to its due-date month and each posted transaction to its posting-date month. A shared week may appear on either month’s screen; monthly totals count only the selected month. Adjacent months show saved or carried-forward budgets. Posted outflows are counted in the week they actually occurred. Posted income includes all income deposits, not just wages.</p>
      {weeklyPay==null&&<Notice>Enter your expected Friday paycheck to calculate weekly remaining funds.</Notice>}
      {calendar.weeks.map(w=><section className="card" key={w.start}><h3>Friday {w.start} – Thursday {w.end}</h3>{w.partial&&<p className="muted">Cross-month paycheck week. Selected-month dates: {w.from} – {w.to}.</p>}
        {w.missingMonths.length>0&&<Notice>Budget data unavailable for {w.missingMonths.join(", ")}. This week is incomplete; totals below reflect available data only.</Notice>}
        {w.pieces.map(p=><p key={p.month} className="muted">{p.month} portion: planned <Money minor={p.planned}/> · posted <Money minor={p.spent}/> · expected pay <Money minor={p.pay}/>{p.month!==month&&<button type="button" className="btn-quiet" onClick={()=>onMonth(p.month)}>Open {p.month} budget</button>}</p>)}
        <div className="grid two"><p>Expected paycheck {w.payKnown?<Money minor={w.pay}/>:"—"}</p><p>Posted income <Money minor={w.received}/></p><p>Planned expenses <Money minor={w.planned}/></p><p>Posted outflows <Money minor={w.spent}/></p><p>Planned remaining {!w.payKnown||w.missingMonths.length?"—":<Money minor={w.pay-w.planned}/>}</p><p>Actual net cash flow <Money minor={w.received-w.spent}/></p><p>Budget vs. actual <Money minor={w.planned-w.spent}/></p><p>Unmatched outflows (includes one-time) <Money minor={w.unplanned}/></p></div>
        <div className="table-scroll"><table><thead><tr><th>Due / allocation date</th><th>Budget item</th><th>Budgeted</th><th>Matched payment</th><th>Status</th></tr></thead><tbody>{w.items.map(i=>{const source=sources.get(i.month);const actual=i.allocated?sum(w.actual.filter(t=>t.date.startsWith(i.month+"-")&&sourceMatch(t)?.lineId===i.line.id).map(t=>t.amountMinor)):i.month===month?savedAccount?reconciled.get(i.line.id)??0:0:source?.rows.find(r=>r.id===i.line.id)?.actualMinor??0;return <tr key={i.month+":"+i.line.id}><td>{i.date}{i.allocated?" (allowance)":""}<small>{i.month} budget</small></td><td>{i.line.name}<small>{i.line.paymentMethod}{i.line.notes?" · "+i.line.notes:""}</small></td><td><Money minor={i.amountMinor}/></td><td><Money minor={actual}/></td><td>{i.amountMinor===0?"No amount planned":actual>=i.amountMinor?"Covered":actual>0?"Partial":i.allocated?"Not spent":"Unmatched"}{!i.allocated&&actual>0&&<small>Month-to-date matched total</small>}</td></tr>;})}</tbody></table></div>
        {!w.items.length&&<p>No dated bills or allocated allowances in this week.</p>}
        <details><summary>Posted transactions ({w.actual.length})</summary><div className="table-scroll"><table><thead><tr><th>Date</th><th>Merchant</th><th>Amount</th><th>Budget match</th></tr></thead><tbody>{w.actual.map(t=><tr key={t.id}><td>{t.date}</td><td>{t.payee}</td><td><Money minor={t.amountMinor}/></td><td>{sources.get(t.date.slice(0,7))?.plan.lines.find(r=>r.id===sourceMatch(t)?.lineId)?.name??sourceMatch(t)?.reason??"Unreviewed"}{t.date.slice(0,7)!==month&&<small>{t.date.slice(0,7)} budget</small>}</td></tr>)}</tbody></table></div></details>
      </section>)}
      {calendar.undated.length>0&&<section><h3>Undated fixed items — assign a due date</h3><p>Not allocated to a week; included in monthly totals. <Money minor={sum(calendar.undated.map(r=>r.amountMinor))}/></p><ul>{calendar.undated.map(r=><li key={r.id}>{r.name}: <Money minor={r.amountMinor}/></li>)}</ul></section>}
    </section>
    {(["first","second"] as const).map(period=>{const rows=periodRows(period),plannedPeriod=sum(rows.map(r=>r.amountMinor)),periodIncome=period==="first"?plan.incomeFirst:plan.incomeSecond;return <section className="card" key={period}><h2>{period==="first"?"First":"Second"} original period — edit budget items</h2><p>Planned income <Money minor={periodIncome}/> · Expenses <Money minor={plannedPeriod}/> · Remaining <Money minor={periodIncome-plannedPeriod}/></p>
      <div className="table-scroll"><table><thead><tr><th>Item</th><th>Due day</th><th>Budgeted</th><th>Matched</th><th>Remaining</th><th>Details</th></tr></thead><tbody>{rows.map(r=>{const actual=savedAccount?reconciled.get(r.id)??0:0;return <tr key={r.id}><td><input aria-label="Budget item name" value={r.name} disabled={locked} onChange={e=>edit(r.id,{name:e.target.value})}/></td><td><input aria-label="Due day" type="number" min={1} max={31} value={r.dueDay??""} disabled={locked} onChange={e=>edit(r.id,{dueDay:e.target.value?Number(e.target.value):null})}/><small>{dueDate(month,r.dueDay)??"Undated"}</small></td><td><Amount value={r.amountMinor} disabled={locked} onValue={n=>edit(r.id,{amountMinor:n??0})}/></td><td><Money minor={actual}/></td><td><Money minor={r.amountMinor-actual}/></td><td><details><summary>Edit details</summary>
        <Field label="Period"><select disabled={locked} value={r.period} onChange={e=>edit(r.id,{period:e.target.value as Line["period"]})}><option value="first">First</option><option value="second">Second</option></select></Field>
        <Field label="Type"><select disabled={locked} value={r.kind} onChange={e=>edit(r.id,{kind:e.target.value as Line["kind"]})}><option value="fixed">Fixed payment</option><option value="variable">Variable spending</option></select></Field>
        <Field label="Merchant aliases (comma separated)"><input value={r.aliases} disabled={locked} onChange={e=>edit(r.id,{aliases:e.target.value})}/></Field><Field label="Payment method"><input value={r.paymentMethod} disabled={locked} onChange={e=>edit(r.id,{paymentMethod:e.target.value})}/></Field><Field label="Reference paid flag"><input value={r.paidReference} disabled={locked} onChange={e=>edit(r.id,{paidReference:e.target.value})}/></Field><Field label="Balance owed (optional)"><Amount value={r.balanceMinor} disabled={locked} onValue={n=>edit(r.id,{balanceMinor:n})}/></Field><Field label="Notes"><textarea value={r.notes} disabled={locked} onChange={e=>edit(r.id,{notes:e.target.value})}/></Field>
        <button className="btn-quiet" disabled={locked} onClick={()=>remove(r.id)}>Remove item</button></details></td></tr>;})}</tbody></table></div>
      <button className="btn-secondary" disabled={locked} onClick={()=>change({...plan,lines:[...plan.lines,newLine(period)]})}>Add item</button></section>;})}
    <section className="card"><h2>Unplanned transaction review</h2><p>{unresolved.length} transactions need review · <Money minor={unmatchedAmount}/></p><label><input type="checkbox" checked={showAll} onChange={e=>setShowAll(e.target.checked)}/> Show all posted outflows including matched and one-time items</label>
      {!savedAccount&&<Notice>Save the selected account before reviewing its transactions.</Notice>}
      <div className="table-scroll"><table><thead><tr><th>Date</th><th>Merchant</th><th>Amount</th><th>Match / decision</th><th>Action</th></tr></thead><tbody>{(showAll?transactions:unresolved).map(t=>{const match=matchById.get(t.id),choice=plan.decisions[t.id]??"";return <tr key={t.id}><td>{t.date}</td><td>{t.payee}<small>{t.description}</small></td><td><Money minor={t.amountMinor}/></td><td><select aria-label={"Review "+t.payee} value={choice} disabled={locked} onChange={e=>classify(t,e.target.value)}><option value="">Automatic / {match?.reason??"Unreviewed"}</option><option value="one-time">One-time expense</option>{plan.lines.map(r=><option value={r.id} key={r.id}>{r.name} ({r.period}, {minorToInput(r.amountMinor,session.currency)})</option>)}</select>{match?.lineId&&<small>Matched to {data.plan.lines.find(r=>r.id===match.lineId)?.name}</small>}</td><td><button className="btn-secondary" disabled={locked||!!choice} onClick={()=>addTransaction(t)}>Add to monthly budget</button></td></tr>;})}</tbody></table></div>
      {!unresolved.length&&savedAccount&&<p>No unresolved posted outflows in the saved budget for this month.</p>}
      <button className="btn" disabled={locked||!dirty} onClick={()=>void save()}>Save budget and review decisions</button>
    </section>
  </>;
}
function Amount({value,disabled,onValue}:{value:number|null;disabled:boolean;onValue:(n:number|null)=>void}){
  const session=useSession();
  const [text,setText]=useState(value==null?"":minorToInput(value,session.currency));
  useEffect(()=>{setText(value==null?"":minorToInput(value,session.currency));},[value,session.currency]);
  return <input aria-label="Amount" inputMode="decimal" value={text} disabled={disabled} onChange={e=>setText(e.target.value)} onBlur={()=>{if(!text.trim()){onValue(null);return;}try{const n=parseAmount(text,session.currency);if(n<0||!Number.isSafeInteger(n))throw new Error("Invalid");onValue(n);}catch{setText(value==null?"":minorToInput(value,session.currency));}}}/>;
}
