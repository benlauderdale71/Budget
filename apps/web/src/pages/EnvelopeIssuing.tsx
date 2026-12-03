import { useState } from "react";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, useFormError, useLoad } from "../ui.js";
import { LithicCardProgram } from "./LithicCardProgram.js";

type CardActivity = {
  id:string;status:string;amountMinor:number;settlementMinor:number;heldMinor:number;date:string;linked:boolean;
  matches:{id:string;date:string;payee:string}[];
};
type IssuedCard = { handle:string;label:string;maxMinor:number;canManage:boolean };
type CardState = "OPEN"|"PAUSED"|"CLOSED"|"PENDING_ACTIVATION"|"PENDING_FULFILLMENT";
const cardStates:Record<CardState,string>={
  OPEN:"Active",PAUSED:"Paused",CLOSED:"Closed",PENDING_ACTIVATION:"Awaiting activation",PENDING_FULFILLMENT:"Awaiting fulfillment",
};

function CardControls({path,canWrite}:{path:string;canWrite:boolean}) {
  const [state,setState]=useState<CardState>(),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const next=state==="OPEN"?"PAUSED":state==="PAUSED"?"OPEN":undefined;
  async function load(nextState?:"OPEN"|"PAUSED") {
    setBusy(true);
    setError("");
    try {
      const result=nextState
        ?await api<{state:CardState}>(path,{method:"PUT",body:JSON.stringify({state:nextState,confirmed:true})},{queue:false})
        :await api<{state:CardState}>(path,{cache:"no-store"});
      setState(result.state);
    } catch(error) {
      setState(undefined);
      setError(error instanceof Error?error.message:"The issuer could not confirm the card status.");
    } finally {
      setBusy(false);
    }
  }
  return <div>
    {state&&<p>Issuer status <strong>{cardStates[state]}</strong></p>}
    {error&&<ErrorNote message={error}/>}
    <button type="button" className="btn-quiet" disabled={busy} onClick={()=>void load()}>{state?"Refresh issuer status":"Check issuer status"}</button>
    {canWrite&&next&&<form key={state} onSubmit={(event)=>{
      event.preventDefault();
      if(new FormData(event.currentTarget).get("confirmed")==="on") void load(next);
    }}>
      <p><label><input type="checkbox" name="confirmed" required disabled={busy}/> {next==="PAUSED"?"Pause new card authorizations":"Allow new card authorizations"}</label></p>
      <button className="btn-secondary" disabled={busy}>{next==="PAUSED"?"Pause card":"Resume card"}</button>
      {next==="PAUSED"&&<p>Existing purchases can still settle after a pause.</p>}
    </form>}
  </div>;
}

export function EnvelopeIssuing() {
  const s=useSession(),access=useAccess(),form=useFormError();
  const [refresh,setRefresh]=useState(0),[busy,setBusy]=useState(false);
  const path=scoped(s.householdId,"/envelope-issuing",s.spaceId);
  const state=useLoad(()=>api<{mode:"sandbox"|"production"|null;program:boolean;cards:IssuedCard[];items:CardActivity[]}>(path,{cache:"no-store"}),[path,refresh]);
  if(state.error) return <ErrorNote message={state.error}/>;
  if(!state.data) return null;
  const {mode,cards,items,program}=state.data;
  return <section className="card">
    <h2>Envelope debit cards</h2>
    {!mode&&<Notice>No card program connection is configured.</Notice>}
    {mode==="sandbox"&&<Notice>Lithic sandbox card activity.</Notice>}
    {mode==="production"&&!cards.length&&<Notice>No issued card is assigned to this budget space.</Notice>}
    {program&&<LithicCardProgram key={path} onCardIssued={()=>setRefresh((n)=>n+1)}/>}
    {cards.map(({handle,label,maxMinor,canManage})=><div key={handle} className="card">
      <p>{label} · purchase limit <Money currency="USD" minor={maxMinor}/></p>
      {canManage&&<CardControls path={scoped(s.householdId,`/envelope-issuing/cards/${handle}/state`,s.spaceId)} canWrite={access.canWrite}/>}
    </div>)}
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
