import { useState } from "react";
import { api } from "../api.js";
import { ErrorNote, Notice, useLoad } from "../ui.js";
import { ServiceResponseForm } from "./ServiceResponseForm.js";

type Case = {
  id: string; provider: string; currency: string; message: string; account_reference: string;
  sent_at: string; expires_at: string; can_quote: boolean;
};
const path = "/api/service-negotiation-desk";

export function NegotiationDesk() {
  const [refresh,setRefresh]=useState(0);
  const [selected,setSelected]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const result=useLoad(()=>api<{authorized:boolean;requests:Case[]}>(path,{cache:"no-store"}),[refresh]);
  if(!result.data?.authorized) return null;
  const active=result.data.requests.find(({id})=>id===selected);
  return <section className="card">
    <h3>Negotiation desk</h3>
    <button type="button" className="btn-quiet" disabled={busy || result.loading} onClick={()=>setRefresh((current)=>current+1)}>Refresh assigned requests</button>
    {error&&<ErrorNote message={error}/>}
    {notice&&<Notice>{notice}</Notice>}
    {!result.data.requests.length&&<p>No open negotiation requests are assigned to this desk.</p>}
    <ul className="workspace-list">{result.data.requests.map((item)=><li key={item.id}>
      <strong>{item.provider}</strong>
      <span>Received {item.sent_at.slice(0,10)} · Reply by {item.expires_at.slice(0,10)}</span>
      <button type="button" className="btn-quiet" disabled={busy} onClick={()=>{setSelected(item.id);setError("");setNotice("");}}>Review request</button>
    </li>)}</ul>
    {active&&<>
      <p className="prewrap">{active.message}</p>
      {active.account_reference&&<p>Customer reference {active.account_reference}</p>}
      <ServiceResponseForm key={active.id} busy={busy} setError={setError}
        request={{provider:active.provider,currency:active.currency,intent:"negotiate",
          acceptance:false,staffReview:true,staffCanQuote:active.can_quote,address:null}}
        submit={async(response)=>{
          setBusy(true);setError("");
          try {
            await api(`${path}/${active.id}`,{method:"POST",body:JSON.stringify(response)},{queue:false});
            setSelected("");setRefresh((current)=>current+1);setNotice("Response saved to the customer’s request.");
          } catch(caught) {setError(caught instanceof Error?caught.message:"Could not save this response.");}
          finally {setBusy(false);}
        }}/>
    </>}
  </section>;
}
