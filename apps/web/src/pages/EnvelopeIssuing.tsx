import { useState } from "react";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, useFormError, useLoad } from "../ui.js";

type CardActivity = {
  id:string;status:string;amountMinor:number;settlementMinor:number;heldMinor:number;date:string;linked:boolean;
  matches:{id:string;date:string;payee:string}[];
};

export function EnvelopeIssuing() {
  const s=useSession(),access=useAccess(),form=useFormError();
  const [refresh,setRefresh]=useState(0),[busy,setBusy]=useState(false);
  const path=scoped(s.householdId,"/envelope-issuing",s.spaceId);
  const state=useLoad(()=>api<{mode:"sandbox"|"production"|null;cards:{label:string;maxMinor:number}[];items:CardActivity[]}>(path,{cache:"no-store"}),[path,refresh]);
  if(state.error) return <ErrorNote message={state.error}/>;
  if(!state.data) return null;
  const {mode,cards,items}=state.data;
  return <section className="card">
    <h2>Envelope debit cards</h2>
    {!mode&&<Notice>No card program connection is configured.</Notice>}
    {mode==="sandbox"&&<Notice>Lithic sandbox card activity.</Notice>}
    {mode==="production"&&!cards.length&&<Notice>No issued card is assigned to this budget space.</Notice>}
    {cards.map(({label,maxMinor},index)=><p key={index}>{label} · purchase limit <Money currency="USD" minor={maxMinor}/></p>)}
    {(cards.length>0||items.length>0)&&<button type="button" className="btn-quiet" disabled={busy||state.loading} onClick={()=>setRefresh((n)=>n+1)}>Refresh card activity</button>}
    {form.error&&<ErrorNote message={form.error}/>}
    <ul className="workspace-list">{items.map((item)=><li key={item.id}>
      <strong>{item.date} · {item.status.toLowerCase()} {item.amountMinor>0&&<Money currency="USD" minor={item.amountMinor}/>}</strong>
      {item.heldMinor>0&&<span>Reserved <Money currency="USD" minor={item.heldMinor}/></span>}
      {item.settlementMinor!==0&&<span>{item.settlementMinor<0?"Settled purchase":"Issuer credit"} <Money currency="USD" minor={Math.abs(item.settlementMinor)}/></span>}
      {item.linked&&<span>Matched to posted expense</span>}
      {mode==="production"&&item.status==="SETTLED"&&item.settlementMinor<0&&!item.linked&&
        <p>{item.matches.length?"Match the posted envelope expense to release the separate card reserve.":"Import or record the expense in its card envelope to match this settlement."}</p>}
      {!item.linked&&access.canWrite&&item.matches.length>0&&<form onSubmit={(event)=>form.run(event,async()=>{
        const fields=new FormData(event.currentTarget);
        setBusy(true);
        try {
          await api(scoped(s.householdId,`/envelope-issuing/${item.id}/match`,s.spaceId),{method:"POST",body:JSON.stringify({
            transaction:fields.get("transaction"),confirmed:fields.get("confirm")==="on",
          })},{queue:false});
          setRefresh((n)=>n+1);
        } finally {setBusy(false);}
      })}>
        <Field label="Match posted envelope expense"><select name="transaction" required defaultValue="">
          <option value="">Choose an expense</option>
          {item.matches.map((entry)=><option key={entry.id} value={entry.id}>{entry.date} · {entry.payee||"Expense"}</option>)}
        </select></Field>
        <label><input type="checkbox" name="confirm" required/> I checked that this is the same purchase.</label>{" "}
        <button className="btn-secondary" disabled={busy}>Match settlement</button>
      </form>}
    </li>)}</ul>
  </section>;
}
