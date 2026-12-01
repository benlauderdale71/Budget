import { useState } from "react";
import { api } from "../api.js";
import { parseAmount } from "../format.js";
import { scoped,useSession } from "../session.js";
import { ErrorNote,Field,Money,Notice,Page,useFormError,useLoad } from "../ui.js";

const fields = [["openAccounts","Open accounts"],["hardInquiries","Hard inquiries"],["derogatoryItems","Derogatory items"],["collections","Collections"],
  ["reportedBalanceMinor","Reported balances in USD"]] as const;
type Metrics=Record<typeof fields[number][0],number>;
type Review={id:string;bureau:string;date:string;metrics:Metrics;previousDate:string|null;changes:Metrics|null};

export function CreditReviews() {
  const s=useSession();
  return <Page title="Credit report review" lede="Compare the summaries you enter from official credit reports.">
    {s.offline||s.user?.privacyMode ? <Notice>Go online and show amounts to open this private workspace.</Notice> :
      <Reviews key={s.householdId+":"+s.spaceId}/>}
  </Page>;
}

function Reviews() {
  const s=useSession(), form=useFormError(), [tick,reload]=useState(0), [busy,working]=useState(false);
  const path=scoped(s.householdId,"/credit-reviews",s.spaceId);
  const state=useLoad(()=>api<{configured:boolean;today:string;reports:Review[]}>(path,{cache:"no-store"}),[path,tick]);
  const data=state.data;
  return <>
    <p>Request a copy at <a href="https://www.annualcreditreport.com/" target="_blank" rel="noreferrer">AnnualCreditReport.com</a>.
      This workspace uses summaries you enter and highlights changes between reports from the same bureau.</p>
    {(state.error||form.error)&&<ErrorNote message={state.error||form.error||""}/>}
    {data?.configured===false&&<Notice>Server encryption needs to be configured before saving a report.</Notice>}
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
