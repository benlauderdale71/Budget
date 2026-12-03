import { useState } from "react";
import { api } from "../api.js";
import { todayISO } from "../format.js";
import { ErrorNote, Field, Money, Notice, useFormError, useLoad } from "../ui.js";

type Score={value:number;model:string;minimum:number;maximum:number};
type Report={
  id:string;bureau:string;date:string;source:"partner"|"manual";score:Score|null;refreshDays:number|null;
  factors:{code:string;description:string}[];
  accounts:{lender:string;type:string;status:string;openedOn:string|null;balanceMinor:number|null;limitMinor:number|null}[];
  inquiries:{lender:string;date:string;type:"hard"|"soft"}[];
};
type Summary=Omit<Report,"factors"|"accounts"|"inquiries">&{factors:number;accounts:number;inquiries:number};
const sourceName={partner:"Partner report",manual:"Manually entered score"};

export function CreditReportHistory({path,refresh}:{path:(suffix:string)=>string;refresh:number}) {
  const form=useFormError();
  const [selected,select]=useState(""),[tick,reload]=useState(0),[busy,setBusy]=useState(false);
  const reportsPath=path("/reports");
  const state=useLoad(()=>api<{reports:Summary[];portal:string|null;configured:boolean}>(reportsPath,{cache:"no-store"}),
    [reportsPath,refresh,tick]);
  const listing=state.data;
  const active=listing?.reports.find((row)=>row.id===selected)??listing?.reports[0];
  const detail=useLoad(()=>active?api<Report>(path(`/reports/${active.id}`),{cache:"no-store"}):Promise.resolve(undefined),
    [reportsPath,active?.id,refresh,tick]);
  const report=detail.data?.id===active?.id?detail.data:undefined;
  const score=report?.score;
  const previous=report&&score?listing?.reports.find((row)=>row.date<report.date&&row.bureau===report.bureau&&
    row.source===report.source&&row.score?.model===score.model&&row.score.minimum===score.minimum&&row.score.maximum===score.maximum):undefined;
  return <section className="card">
    <h3>Credit report and score history</h3>
    <p>Review scores by bureau and scoring model. Partner reports appear after the provider delivers them.</p>
    {listing?.portal&&<p><a href={listing.portal} target="_blank" rel="noreferrer">Sign in to the provider to view your full report</a></p>}
    {(state.error||detail.error||form.error)&&<ErrorNote message={state.error||detail.error||form.error||""}/>}
    {listing?.configured===false&&<Notice>Configure encrypted storage before saving credit scores.</Notice>}
    {!!listing?.reports.length&&<Field label="Saved report or score"><select value={active?.id??""} onChange={(event)=>select(event.target.value)}>
      {listing.reports.map((item)=><option value={item.id} key={item.id}>{item.date} · {item.bureau} · {sourceName[item.source]}{item.score?` · ${item.score.model}`:""}</option>)}
    </select></Field>}
    {report&&<>
      <h4>{report.bureau} · {report.date}</h4>
      <p>{sourceName[report.source]}{report.refreshDays!==null?` · Provider refresh interval ${report.refreshDays} days`:""}</p>
      {score&&<p><strong>{score.value}</strong> · {score.model} · Range {score.minimum}–{score.maximum}
        {previous?.score&&` · ${score.value-previous.score.value>=0?"+":""}${score.value-previous.score.value} since ${previous.date}`}</p>}
      {!!report.factors.length&&<details><summary>Reported score factors</summary>
        <ul>{report.factors.map((item,index)=><li key={index}>{item.description}</li>)}</ul></details>}
      {!!report.accounts.length&&<details><summary>Reported accounts ({report.accounts.length})</summary>
        <table><thead><tr><th>Lender</th><th>Account</th><th>Status</th><th>Opened</th><th>Balance</th><th>Limit</th></tr></thead>
          <tbody>{report.accounts.map((item,index)=><tr key={index}><td>{item.lender}</td><td>{item.type}</td><td>{item.status}</td><td>{item.openedOn??"—"}</td>
            <td>{item.balanceMinor===null?"—":<Money minor={item.balanceMinor} currency="USD"/>}</td>
            <td>{item.limitMinor===null?"—":<Money minor={item.limitMinor} currency="USD"/>}</td></tr>)}</tbody></table>
      </details>}
      {!!report.inquiries.length&&<details><summary>Reported inquiries ({report.inquiries.length})</summary>
        <ul>{report.inquiries.map((item,index)=><li key={index}>{item.lender} · {item.date} · {item.type==="hard"?"Hard inquiry":"Soft inquiry"}</li>)}</ul></details>}
      <button type="button" className="btn-quiet" disabled={busy} onClick={async()=>{
        if(!window.confirm("Delete these saved credit details from Budget HQ Pro?")) return;
        setBusy(true);form.setError("");
        try {await api(path(`/reports/${report.id}`),{method:"DELETE"},{queue:false});select("");reload((n)=>n+1);}
        catch(error){form.setError(error instanceof Error?error.message:"Could not delete the details.");}
        finally{setBusy(false);}
      }}>Delete saved {report.source==="manual"?"score":"report details"}</button>
    </>}
    {listing?.configured&&<details><summary>Add a manual credit score</summary>
      <form onSubmit={(event)=>form.run(event,async()=>{
        const element=event.currentTarget as HTMLFormElement,fields=new FormData(element);
        setBusy(true);
        try {
          const result=await api<{id:string}>(path("/reports/manual"),{method:"POST",body:JSON.stringify({
            bureau:fields.get("bureau"),date:fields.get("date"),confirmed:fields.get("confirmed")==="on",
            score:{model:fields.get("model"),value:Number(fields.get("score")),minimum:Number(fields.get("minimum")),maximum:Number(fields.get("maximum"))},
          })},{queue:false});
          select(result.id);element.reset();reload((n)=>n+1);
        } finally {setBusy(false);}
      })}>
        <Field label="Bureau"><select name="bureau"><option>Equifax</option><option>Experian</option><option>TransUnion</option></select></Field>
        <Field label="Score date"><input name="date" type="date" required max={todayISO()} defaultValue={todayISO()}/></Field>
        <Field label="Scoring model shown on your source"><input name="model" maxLength={120} required/></Field>
        <Field label="Score"><input name="score" type="number" min={0} max={1000} required/></Field>
        <Field label="Minimum on the reported scale"><input name="minimum" type="number" min={0} max={999} required/></Field>
        <Field label="Maximum on the reported scale"><input name="maximum" type="number" min={1} max={1000} required/></Field>
        <p><label><input name="confirmed" type="checkbox" required/> I checked these values against the original source.</label></p>
        <button className="btn-secondary" disabled={busy}>Save manual score</button>
      </form>
    </details>}
  </section>;
}
