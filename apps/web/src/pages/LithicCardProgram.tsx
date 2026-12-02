import { useEffect, useState } from "react";
import { api } from "../api.js";
import { isDeviceSuite } from "../device-suite.js";
import { parseAmount } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, useFormError, useLoad } from "../ui.js";

type Funding = { id:string; amountMinor:number; status:string; createdAt:string; canCancel:boolean };
type Program = {
  termsUrl:string; termsRevision:string; bankLast4:string; maxLoad:number; maxPurchase:number; canWrite:boolean;
  card:{bucket:string;issued:boolean}|null; buckets:{id:string;name:string}[]; funding:Funding[];
};
type Details = { session:string; expiresAt:number; origin:string };
const detailTypes=[["PAN","Card number"],["EXP_MONTH","Expiration month"],["EXP_YEAR","Expiration year"],["CVV","Security code"]] as const;

export function LithicCardProgram({ onCardIssued }:{onCardIssued:()=>void}) {
  const s=useSession(),form=useFormError();
  const [refresh,setRefresh]=useState(0),[busy,setBusy]=useState(false),[details,setDetails]=useState<Details>();
  const [balance,setBalance]=useState<{availableMinor:number;pendingMinor:number}>();
  const [amount,setAmount]=useState("");
  const path=(suffix="")=>scoped(s.householdId,`/envelope-issuing/program${suffix}`,s.spaceId);
  const state=useLoad(()=>api<Program>(path(),{cache:"no-store"}),[s.householdId,s.spaceId,refresh]);
  const data=state.data;
  const waiting=data?.funding.some(({status})=>status==="UNCONFIRMED"||status==="PENDING");
  const send=(suffix:string,body?:object)=>api(path(suffix),{method:"POST",
    ...(body?{body:JSON.stringify(body)}:{})},{queue:false});
  async function run(work:()=>Promise<void>) {
    setBusy(true);form.setError("");
    try {await work();}
    catch(error) {form.setError(error instanceof Error?error.message:"The issuer request could not be completed.");}
    finally {setBusy(false);}
  }

  useEffect(()=>{
    if(!details) return;
    const timer=window.setTimeout(()=>setDetails(undefined),Math.max(0,details.expiresAt*1000-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[details]);

  if(!data) return state.error?<ErrorNote message={state.error}/>:null;
  return <section className="card">
    <h3>Virtual envelope debit card</h3>
    {(form.error||state.error)&&<ErrorNote message={form.error||state.error||""}/>}
    {!data.card?.issued&&<form key={data.card?.bucket??"new"} onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      await run(async()=>{
        await send("/issue",{bucket:data.card?.bucket??fields.get("bucket"),termsRevision:data.termsRevision,accepted:fields.get("terms")==="on"});
        setRefresh((n)=>n+1);onCardIssued();
      });
    })}>
      <p>Assign your card to one spending envelope. The card starts paused so you can review it before activating purchases.</p>
      <p>Purchase limit <Money minor={data.maxPurchase} currency="USD"/>.</p>
      {data.card?<Notice>A card request is already saved for {data.buckets.find(({id})=>id===data.card?.bucket)?.name??"your selected envelope"}.</Notice>:
        <Field label="Spending envelope"><select name="bucket" required defaultValue="">
          <option value="">Choose an envelope</option>
          {data.buckets.map(({id,name})=><option key={id} value={id}>{name}</option>)}
        </select></Field>}
      <p><label><input type="checkbox" name="terms" required/> I accept the <a href={data.termsUrl} target="_blank" rel="noreferrer">issuer’s cardholder agreement</a>.</label></p>
      <button className="btn-secondary" disabled={busy||!data.canWrite||!data.buckets.length}>{data.card?"Retry saved card request":"Issue virtual card"}</button>
    </form>}
    {data.card?.issued&&<>
      <button type="button" className="btn-quiet" disabled={busy} onClick={()=>void run(async()=>{
        setBalance(await api(path("/balance"),{cache:"no-store"}));
      })}>Check available card balance</button>
      {balance&&<p>Available <Money minor={balance.availableMinor} currency="USD"/> · Pending <Money minor={balance.pendingMinor} currency="USD"/></p>}
      {isDeviceSuite()?<p>Open Card authorization review on budgethqpro.com in your browser to view the issuer-hosted card details.</p>:<div>
        <button type="button" className="btn-quiet" disabled={busy} onClick={()=>void run(async()=>{
          if(details) {setDetails(undefined);return;}
          const received=await api<Details>(path("/details"),{method:"POST"},{queue:false});
          if(["https://api.lithic.com","https://sandbox.lithic.com"].includes(received.origin)) setDetails(received);
        })}>{details?"Hide card details":"Show card details"}</button>
        {details&&<div className="workspace-grid">{detailTypes.map(([type,label])=>{
          const src=new URL("/v1/embed",details.origin);
          src.searchParams.set("session",details.session);src.searchParams.set("type",type);
          return <div key={type}><p>{label}</p><iframe src={src.href} title={label} width={250} height={48}
            sandbox="allow-same-origin allow-scripts" referrerPolicy="origin"/></div>;
        })}</div>}
      </div>}
      {data.canWrite&&!waiting&&<form onSubmit={(event)=>form.run(event,async()=>{
        const fields=new FormData(event.currentTarget),amountMinor=parseAmount(amount,"USD");
        await run(async()=>{
          await send("/funding",{token:crypto.randomUUID(),amountMinor,bankLast4:data.bankLast4,confirmed:fields.get("confirmed")==="on"});
          setAmount("");setRefresh((n)=>n+1);
        });
      })}>
        <h4>Fund your card</h4>
        <p>Funding source ends in {data.bankLast4}. Limit per request <Money minor={data.maxLoad} currency="USD"/>.</p>
        <Field label="Funding amount in USD"><input value={amount} inputMode="decimal" required onChange={(event)=>setAmount(event.target.value)}/></Field>
        <p><label><input type="checkbox" name="confirmed" required key={amount}/> I authorize a one-time ACH debit for the amount above from the specified bank account.</label></p>
        <button className="btn-secondary" disabled={busy}>Save funding request</button>
      </form>}
      {!!data.funding.length&&<ul className="workspace-list">{data.funding.map((row)=><li key={row.id}>
        <strong><Money minor={row.amountMinor} currency="USD"/> · {row.status==="UNCONFIRMED"?"Awaiting confirmation":row.status.toLowerCase()}</strong>
        <span>{row.createdAt.slice(0,10)}</span>
        <div className="row">
          {row.status==="UNCONFIRMED"&&data.canWrite&&<button className="btn-secondary" type="button" disabled={busy}
            onClick={()=>void run(async()=>{await send(`/funding/${row.id}/submit`);setRefresh((n)=>n+1);})}>Submit or retry saved funding</button>}
          {row.canCancel&&data.canWrite&&<button className="btn-quiet" type="button" disabled={busy}
            onClick={()=>void run(async()=>{await send(`/funding/${row.id}/cancel`);setRefresh((n)=>n+1);})}>Cancel saved request</button>}
          <button className="btn-quiet" type="button" disabled={busy} onClick={()=>void run(async()=>{
            await api(path(`/funding/${row.id}`),{cache:"no-store"});setRefresh((n)=>n+1);
          })}>Check funding status</button>
        </div>
      </li>)}</ul>}
    </>}
  </section>;
}
