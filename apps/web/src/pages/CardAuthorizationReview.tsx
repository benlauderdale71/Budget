import { useState } from "react";
import { api } from "../api.js";
import { scoped,useSession } from "../session.js";
import { ErrorNote,Money,Notice,Page,useLoad } from "../ui.js";
import { EnvelopeIssuing } from "./EnvelopeIssuing.js";

export function CardAuthorizationReview() {
  const s=useSession(),[tick,refresh]=useState(0);
  const hidden=Boolean(s.offline||s.user?.privacyMode);
  const path=scoped(s.householdId,"/issuing-sandbox",s.spaceId);
  const state=useLoad(()=>hidden?Promise.resolve(undefined):api<{cards:{label:string;maxMinor:number}[];
    decisions:{authorization_id:string;amount_minor:number;approved:boolean;reason:string;created_at:string;
      network_status:string|null;provider_approved:boolean|null;captured_minor:number;refunded_minor:number}[];
    unmatched:{transaction_id:string;authorization_id:string|null;kind:"capture"|"refund";amount_minor:number;settled_at:string}[]}>(path,{cache:"no-store"}),[path,tick,hidden]);
  return <Page title="Envelope cards" lede="Review card authorizations and settlements against assigned budget envelopes.">
    {hidden&&<Notice>Go online and show amounts to review card activity.</Notice>}
    {!hidden&&<EnvelopeIssuing key={s.householdId+":"+s.spaceId}/>}
    {state.error&&<ErrorNote message={state.error}/>}
    {!hidden&&state.data&&<section className="card">
      <h2>Stripe sandbox</h2>
      <p>Stripe Issuing sandbox. See authorization decisions, issuer updates, captures and refunds for enrolled USD test cards.</p>
      {state.data.cards.map((card,index)=><p key={index}>{card.label} · per-authorization cap <Money currency="USD" minor={card.maxMinor}/></p>)}
      {!state.data.cards.length&&<Notice>An enrolled Stripe Issuing test card is required.</Notice>}
      <button type="button" className="btn-secondary" onClick={()=>refresh((n)=>n+1)}>Refresh test authorizations</button>
      <ul className="workspace-list">{state.data.decisions.map((row)=><li key={row.authorization_id}>
        <strong>{row.approved?"Approved":"Declined"} · <Money currency="USD" minor={row.amount_minor}/></strong>
        <span>{new Date(row.created_at).toLocaleString()} · {row.reason}</span>
        {row.network_status&&<span>Issuer status {row.network_status}{row.provider_approved===false?" (declined)":""}</span>}
        {Number(row.captured_minor)>0&&<span>Captured <Money currency="USD" minor={Number(row.captured_minor)}/></span>}
        {Number(row.refunded_minor)>0&&<span>Refunded <Money currency="USD" minor={Number(row.refunded_minor)}/></span>}
      </li>)}</ul>
      {Boolean(state.data.unmatched?.length)&&<section><h2>Unmatched test settlements</h2>
        <p>Unmatched captures reduce the test envelope balance. Refunds restore test spending capacity after they match a recorded authorization.</p>
        <ul className="workspace-list">{state.data.unmatched.map((row)=><li key={row.transaction_id}>
          <strong>{row.kind==="capture"?"Capture":"Refund"} <Money minor={Number(row.amount_minor)} currency="USD"/></strong>
          <span>{new Date(row.settled_at).toLocaleString()} · {row.authorization_id?"Waiting for matching authorization":"Issuer supplied no authorization"}</span>
        </li>)}</ul>
      </section>}
    </section>}
  </Page>;
}
