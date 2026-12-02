import { useState } from "react";
import { api } from "../api.js";
import { parseAmount } from "../format.js";
import { scoped,useSession } from "../session.js";
import { ErrorNote,Field,Money,Notice,Page,useFormError,useLoad } from "../ui.js";
import { CreditMonitoring } from "./CreditMonitoring.js";

const fields = [["openAccounts","Open accounts"],["hardInquiries","Hard inquiries"],["derogatoryItems","Derogatory items"],["collections","Collections"],
  ["reportedBalanceMinor","Reported balances in USD"]] as const;
type Metrics=Record<typeof fields[number][0],number>;
type Review={id:string;bureau:string;date:string;metrics:Metrics;previousDate:string|null;changes:Metrics|null};
type Schedule={bureau:string;firstDue:string;intervalDays:number;dueOn:string;email:boolean};

export function CreditReviews() {
  const s=useSession();
  return <Page title="Credit report review" lede="Review bureau summaries, monitor changes and manage your reminders.">
    {s.offline||s.user?.privacyMode ? <Notice>Go online and show amounts to open this private workspace.</Notice> :
      <Reviews key={s.householdId+":"+s.spaceId}/>}
  </Page>;
}

function Reviews() {
  const s=useSession(), form=useFormError(), [tick,reload]=useState(0), [busy,working]=useState(false);
  const path=scoped(s.householdId,"/credit-reviews",s.spaceId);
  const state=useLoad(()=>api<{configured:boolean;mailAvailable:boolean;today:string;reports:Review[];schedules:Schedule[]}>(path,{cache:"no-store"}),[path,tick]);
  const data=state.data;
  return <>
    <CreditMonitoring refreshReviews={()=>reload((n)=>n+1)}/>
    <p>Request a copy at <a href="https://www.annualcreditreport.com/" target="_blank" rel="noreferrer">AnnualCreditReport.com</a>.
      This workspace uses summaries you enter and highlights changes between reports from the same bureau.</p>
    {(state.error||form.error)&&<ErrorNote message={state.error||form.error||""}/>}
    {data?.configured===false&&<Notice>Server encryption needs to be configured before saving a report.</Notice>}
    {data&&<section className="card">
      <h2>Credit review reminders</h2>
      <p>Choose how often to review each bureau. Due dates appear here and advance when you save a newer report.</p>
      {data.schedules.map((schedule)=><div className="row" key={schedule.bureau}>
        <span>{schedule.bureau} · {schedule.dueOn<data.today?"Overdue since":schedule.dueOn===data.today?"Due today":"Next review"} {schedule.dueOn} · Every {schedule.intervalDays} days{schedule.email?" · Email enabled":""}</span>
        <button type="button" className="btn-quiet" disabled={busy} onClick={async()=>{
          working(true);form.setError("");
          try {
            await api(scoped(s.householdId,`/credit-reviews/schedule/${schedule.bureau}`,s.spaceId),{method:"DELETE"},{queue:false});
            reload((n)=>n+1);
          } catch(caught) {form.setError(caught instanceof Error?caught.message:"Could not remove the reminder.");}
          finally {working(false);}
        }}>Remove reminder</button>
      </div>)}
      <form onSubmit={(event)=>form.run(event,async()=>{
        const fields=new FormData(event.currentTarget);
        working(true);
        try {
          await api(scoped(s.householdId,"/credit-reviews/schedule",s.spaceId),{method:"PUT",body:JSON.stringify({bureau:fields.get("bureau"),
            firstDue:fields.get("firstDue"),intervalDays:Number(fields.get("interval")),email:fields.get("email")==="on"})},{queue:false});
          reload((n)=>n+1);
        } finally {working(false);}
      })}>
        <Field label="Bureau to review"><select name="bureau"><option>Equifax</option><option>Experian</option><option>TransUnion</option></select></Field>
        <Field label="Review on or after"><input type="date" name="firstDue" required min={data.today} defaultValue={data.today}/></Field>
        <Field label="Days between reviews"><input type="number" name="interval" required min={7} max={366} defaultValue={30}/></Field>
        {data.mailAvailable&&<p><label><input type="checkbox" name="email"/> Send a reminder to my verified account email when this review is due.</label></p>}
        <button className="btn-secondary" disabled={busy}>Save or update reminder</button>
      </form>
    </section>}
    {data?.configured&&<form className="card" onSubmit={(event)=>form.run(event,async()=>{
      const el=event.currentTarget, v=new FormData(el);
      const metrics=Object.fromEntries(fields.map(([key])=>[key,key==="reportedBalanceMinor"?parseAmount(String(v.get(key)),"USD"):Number(v.get(key))]));
      working(true);
      try {
        await api(path,{method:"POST",body:JSON.stringify({bureau:v.get("bureau"),date:v.get("date"),metrics,confirmed:v.get("consent")==="on"})},{queue:false});
        el.reset();reload((n)=>n+1);
      } finally {working(false);}
    })}>
      <Field label="Credit bureau"><select name="bureau"><option>Equifax</option><option>Experian</option><option>TransUnion</option></select></Field>
      <Field label="Report date"><input type="date" name="date" required max={data.today} defaultValue={data.today}/></Field>
      {fields.map(([key,label])=><Field key={key} label={label}><input type="number" name={key} min={0} max={key==="reportedBalanceMinor"?1e9:1000}
        step={key==="reportedBalanceMinor"?"0.01":"1"} required/></Field>)}
      <label><input type="checkbox" name="consent" required/> I reviewed these amounts against the official report.</label>
      <p><button className="btn-secondary" disabled={busy}>Save report review</button></p>
    </form>}
    {data?.reports.map((row)=><section className="card" key={row.id}>
      <h2>{row.bureau} · {row.date}</h2>
      {row.previousDate&&<p>Compared with {row.previousDate}</p>}
      {row.changes&&[row.changes.hardInquiries,row.changes.derogatoryItems,row.changes.collections].some((change)=>change>0)&&
        <p>Review the new entries against the official report. <a href="https://www.consumerfinance.gov/consumer-tools/credit-reports-and-scores/consumer-reporting-companies/" target="_blank" rel="noreferrer">CFPB report and dispute resources</a></p>}
      <ul>{fields.map(([key,label])=><li key={key}>{label}{" "}
        {key==="reportedBalanceMinor"?<Money currency="USD" minor={row.metrics[key]}/>:row.metrics[key]}
        {!!row.changes?.[key]&&<> · change {key==="reportedBalanceMinor"?<Money currency="USD" minor={row.changes[key]}/>:row.changes[key]}</>}
      </li>)}</ul>
      <button type="button" className="btn-quiet" disabled={busy} onClick={async()=>{
        if(!window.confirm("Delete this credit report summary?")) return;
        working(true);form.setError("");
        try {await api(scoped(s.householdId,"/credit-reviews/"+row.id,s.spaceId),{method:"DELETE"},{queue:false});reload((n)=>n+1);}
        catch(error){form.setError(error instanceof Error?error.message:"Could not delete the report review.");}
        finally {working(false);}
      }}>Delete report summary</button>
    </section>)}
  </>;
}
