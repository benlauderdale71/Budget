import { useEffect, useState } from "react";
import { api } from "../api.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Notice, useFormError, useLoad } from "../ui.js";
import { CreditReportHistory } from "./CreditReportHistory.js";

const descriptions={ "new-account":"New account", "hard-inquiry":"Hard inquiry", collection:"Collection", "derogatory-change":"Derogatory item", "report-change":"Report change" };
type Monitoring={
  available:boolean;mailAvailable:boolean;status:"closed"|"pending"|"active";enrolledAt:string|null;emailAlerts:boolean;
  pending:{id:string;expiresAt:string}|null;
  detailsConsent:boolean;
  alerts:{event_id:string;enrollment_id:string;bureau:string;event_date:string;alert:keyof typeof descriptions}[];
};
type EnrollmentLink={id:string;url:string;expiresAt:string};

export function CreditMonitoring({refreshReviews}:{refreshReviews:()=>void}) {
  const s=useSession(),form=useFormError();
  const [busy,setBusy]=useState(false),[refresh,setRefresh]=useState(0),[link,setLink]=useState<EnrollmentLink>();
  const endpoint=(suffix="")=>scoped(s.householdId,`/credit-reviews/monitoring${suffix}`,s.spaceId);
  const path=endpoint();
  const state=useLoad(()=>api<Monitoring>(path,{cache:"no-store"}),[path,refresh]);
  const data=state.data;
  const update=()=>{setRefresh((n)=>n+1);refreshReviews();};
  const expiresAt=data?.pending?.expiresAt;
  useEffect(()=>{
    if(!expiresAt) return;
    const delay=Date.parse(expiresAt)-Date.now();
    if(delay<=0) return;
    const timer=window.setTimeout(()=>setRefresh((n)=>n+1),delay+1000);
    return ()=>window.clearTimeout(timer);
  },[expiresAt]);
  const pendingLink=link?.id===data?.pending?.id&&link&&Date.parse(link.expiresAt)>Date.now()?link:null;
  return <section className="card">
    <h2>Credit monitoring</h2>
    {state.error&&<ErrorNote message={state.error}/>}
    {form.error&&<ErrorNote message={form.error}/>}
    {data&&<>
      {data.status==="active"&&<Notice>Monitoring is active since {data.enrolledAt?.slice(0,10)}.</Notice>}
      {data.status==="active"&&<form key={String(data.detailsConsent)} onSubmit={(event)=>form.run(event,async()=>{
        const allowed=new FormData(event.currentTarget).get("reportDetails")==="on";
        setBusy(true);
        try {await api(endpoint("/report-consent"),{method:"PUT",body:JSON.stringify({allowed})},{queue:false});update();}
        finally {setBusy(false);}
      })}>
        <p><label><input name="reportDetails" type="checkbox" defaultChecked={data.detailsConsent} disabled={busy}/> Save future partner credit scores, score factors, and reported accounts and inquiries to this workspace.</label></p>
        <button type="submit" className="btn-quiet" disabled={busy}>Save credit report preference</button>
      </form>}
      {data.status==="active"&&<form key={String(data.emailAlerts)} onSubmit={(event)=>form.run(event,async()=>{
        const emailAlerts=new FormData(event.currentTarget).get("email")==="on";
        setBusy(true);
        try {
          await api(scoped(s.householdId,"/credit-reviews/monitoring/preferences",s.spaceId),{
            method:"PUT",body:JSON.stringify({emailAlerts}),
          },{queue:false});
          update();
        } finally {setBusy(false);}
      })}>
        <p><label><input type="checkbox" name="email" defaultChecked={data.emailAlerts} disabled={busy||!data.mailAvailable&&!data.emailAlerts}/> Email me when a private credit alert is ready.</label></p>
        <button type="submit" className="btn-quiet" disabled={busy||!data.mailAvailable&&!data.emailAlerts}>Save alert preference</button>
      </form>}
      {data.status==="pending"&&<Notice>{pendingLink?
        "Complete identity verification with the monitoring provider, then refresh enrollment.":
        "You can create a new link if you need to restart identity verification."}</Notice>}
      {data.available&&data.status!=="active"&&<form onSubmit={(event)=>form.run(event,async()=>{
        const fields=new FormData(event.currentTarget);
        setBusy(true);
        try {
          const enrollment=await api<EnrollmentLink>(path,{method:"POST",body:JSON.stringify({
            consent:fields.get("consent")==="on",emailAlerts:fields.get("email")==="on",reportDetails:fields.get("reportDetails")==="on",
          })},{queue:false});
          setLink(enrollment);update();
        } finally {setBusy(false);}
      })}>
        <p><label><input type="checkbox" name="consent" required/> I authorize the monitoring provider to send report summaries and credit alerts to this Budget HQ Pro account.</label></p>
        <p><label><input type="checkbox" name="reportDetails"/> Save credit scores, score factors, and reported accounts and inquiries when the provider sends them.</label></p>
        {data.mailAvailable&&<p><label><input type="checkbox" name="email"/> Email me a private reminder when an alert arrives.</label></p>}
        <button className="btn-secondary" disabled={busy}>{data.status==="pending"?"Create a new enrollment link":"Start enrollment"}</button>
      </form>}
      {pendingLink&&data.available&&<p><a href={pendingLink.url} target="_blank" rel="noreferrer">Continue to the monitoring provider</a></p>}
      {!data.available&&<p>Partner enrollment is unavailable. You can review credit report summaries below.</p>}
      {(data.status!=="closed"||data.alerts.length>0)&&<button type="button" className="btn-quiet" disabled={busy} onClick={update}>Refresh enrollment and alerts</button>}
      {data.status!=="closed"&&<button type="button" className="btn-quiet" disabled={busy} onClick={async()=>{
        if(!window.confirm("Disconnect Budget HQ Pro monitoring? Manage any separate monitoring subscription with the provider.")) return;
        setBusy(true);form.setError("");
        try {await api(path,{method:"DELETE"},{queue:false});setLink(undefined);update();}
        catch(caught){form.setError(caught instanceof Error?caught.message:"Could not disconnect monitoring.");}
        finally{setBusy(false);}
      }}>Disconnect monitoring</button>}
      <ul className="workspace-list">{data.alerts.map((item)=><li key={`${item.enrollment_id}:${item.event_id}`}>
        <strong>{descriptions[item.alert]}</strong><span>{item.bureau} · {item.event_date}</span>
      </li>)}</ul>
    </>}
    <CreditReportHistory key={path} path={endpoint} refresh={refresh}/>
  </section>;
}
