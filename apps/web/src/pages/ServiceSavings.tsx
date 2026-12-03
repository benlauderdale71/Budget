import { useRef, useState } from "react";
import { serviceContactUrl, serviceOfferCost, type ServiceOffer, type ServiceSavings } from "@budgetcents/domain/service-savings";
import { todayISO } from "../format.js";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, useFormError, useLoad } from "../ui.js";
import { AmountField, WorkspaceLibrary, type SavedWorkspace } from "./PlanningWorkspace.js";
import { NegotiationDesk } from "./NegotiationDesk.js";

const intents = { cancel: "Cancel a subscription", negotiate: "Request a lower rate", switch: "Compare providers and switch" } as const;
const stages = { requested: "Requested", "followed-up": "Followed up", confirmed: "Provider confirmed", declined: "Provider declined" } as const;
type Listing = {key:string;provider:string;zip:string};

export function ServiceSavingsCases() {
  const [open, setOpen] = useState(false);
  const session = useSession();
  const empty: ServiceSavings = { kind: "service-savings", intent: "cancel", provider: "", currency: session.currency, currentMonthlyMinor: 0,
    horizonMonths: 12, supportLink: "", supportEmail: "", offers: [], selectedOffer: "", activity: [], effectiveDate: "", confirmedMonthlyMinor: null };
  return <details className="card" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Cancel, negotiate or switch a service</summary>
    {open && !session.offline && <NegotiationDesk/>}
    {open && <WorkspaceLibrary kind="service-savings" empty={empty} createTitle="Provider request" render={({ value, change, record, dirty }) =>
      <ServiceCase key={record?.id ?? "new"} value={value} change={change} record={record} dirty={dirty} />} />}
  </details>;
}

function ServiceCase({ value, change, record, dirty }: { value: ServiceSavings; change: (next: ServiceSavings) => void; record?: SavedWorkspace; dirty: boolean }) {
  const today = todayISO();
  const session = useSession();
  const [listing,setListing]=useState<Listing>();
  const last = value.activity.at(-1);
  const confirmed = last?.status === "confirmed";
  const finished = confirmed || last?.status === "declined";
  const amount = { currency: value.currency };
  const base = value.currentMonthlyMinor * value.horizonMonths;
  const ranked = [...value.offers].sort((a, b) => serviceOfferCost(a, value.horizonMonths) - serviceOfferCost(b, value.horizonMonths));
  const changeOffer = (key: string, patch: Partial<ServiceOffer>) => change({ ...value, offers: value.offers.map((offer) => offer.key === key ? { ...offer, ...patch } : offer) });
  const message = value.intent === "cancel" ? `Please cancel my ${value.provider} subscription and confirm the effective date and any final charge in writing.`
    : value.intent === "negotiate" ? `Please review my ${value.provider} rate. Send any available lower rate, promotional expiry, fees, or contract changes in writing before applying a change.`
      : `Please confirm availability, full pricing after any promotion, setup and cancellation fees, and activation for the service I am considering.`;
  const mail = value.supportEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.supportEmail)
    ? `mailto:${encodeURIComponent(value.supportEmail)}?subject=${encodeURIComponent(intents[value.intent])}&body=${encodeURIComponent(message)}` : "";
  return <>
    <section className="card">
      <div className="workspace-grid">
        <Field label="What do you want to do?"><select value={value.intent} disabled={Boolean(last)} onChange={(event) => change({ ...value, intent: event.target.value as ServiceSavings["intent"] })}>
          {Object.entries(intents).map(([code, label]) => <option key={code} value={code}>{label}</option>)}</select></Field>
        <Field label="Current provider"><input maxLength={150} value={value.provider} onChange={(event) => change({ ...value, provider: event.target.value })} /></Field>
        <AmountField label="Current monthly cost" {...amount} value={value.currentMonthlyMinor} onValue={(minor) => change({ ...value, currentMonthlyMinor: minor ?? 0 })} />
        <Field label="Official provider support URL"><input type="url" maxLength={1500} value={value.supportLink} onChange={(event) => change({ ...value, supportLink: event.target.value })} /></Field>
        <Field label="Provider support email"><input type="email" maxLength={250} value={value.supportEmail} onChange={(event) => change({ ...value, supportEmail: event.target.value })} /></Field>
      </div>
      {value.provider && <><p>{message}</p><div className="row">
        {value.supportLink && serviceContactUrl(value.supportLink) && <a className="btn-secondary" href={value.supportLink} target="_blank" rel="noreferrer">Open provider support</a>}
        {mail && <a className="btn-secondary" href={mail}>Open email draft</a>}
      </div></>}
    </section>
    {value.intent === "switch" && value.currency === "USD" && !finished && !session.offline && !session.user?.privacyMode &&
      <CatalogSearch value={value} change={change} requestQuote={record?setListing:undefined}/>}
    {record && !session.offline && !session.user?.privacyMode && <ContactRequests key={record.id} record={record} value={value} change={change}
      dirty={dirty} finished={Boolean(finished)} listing={value.intent==="switch"?listing:undefined} clearListing={()=>setListing(undefined)}/>}
    {value.intent !== "cancel" && <section className="card"><h2>Compare service offers</h2>
      <Field label="Months to compare"><input type="number" min="1" max="60" value={value.horizonMonths} onChange={(event) => change({ ...value, horizonMonths: Math.min(60, Math.max(1, Number(event.target.value))) })} /></Field>
      <p>Current cost over this period <Money minor={base} {...amount} />.</p>
      {value.offers.map((offer, i) => <fieldset key={offer.key}><legend>Offer {i + 1}</legend>
        <div className="workspace-grid">
          <Field label="Provider or plan"><input maxLength={150} value={offer.provider} onChange={(event) => changeOffer(offer.key, { provider: event.target.value })} /></Field>
          <AmountField label="Introductory monthly cost" {...amount} value={offer.introductoryMinor} onValue={(minor) => changeOffer(offer.key, { introductoryMinor: minor ?? 0 })} />
          <Field label="Introductory months"><input type="number" min="0" max="60" value={offer.introductoryMonths} onChange={(event) => changeOffer(offer.key, { introductoryMonths: Number(event.target.value) })} /></Field>
          <AmountField label="Regular monthly cost" {...amount} value={offer.monthlyMinor} onValue={(minor) => changeOffer(offer.key, { monthlyMinor: minor ?? 0 })} />
          <AmountField label="Activation and upfront fees" {...amount} value={offer.upfrontMinor} onValue={(minor) => changeOffer(offer.key, { upfrontMinor: minor ?? 0 })} />
          <AmountField label="Current provider exit cost" {...amount} value={offer.exitMinor} onValue={(minor) => changeOffer(offer.key, { exitMinor: minor ?? 0 })} />
          <Field label="Offer expiration"><input type="date" value={offer.expires} onChange={(event) => changeOffer(offer.key, { expires: event.target.value })} /></Field>
          <Field label="Offer URL"><input type="url" maxLength={1500} value={offer.link} onChange={(event) => changeOffer(offer.key, { link: event.target.value })} /></Field>
        </div>
        <button type="button" className="btn-quiet" disabled={finished} onClick={() => change({ ...value, offers: value.offers.filter((candidate) => candidate.key !== offer.key), selectedOffer: value.selectedOffer === offer.key ? "" : value.selectedOffer })}>Remove offer</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={value.offers.length >= 20 || finished} onClick={() => change({ ...value, offers: [...value.offers, {
        key: crypto.randomUUID(), provider: "", link: "", monthlyMinor: 0, introductoryMinor: 0, introductoryMonths: 0, upfrontMinor: 0, exitMinor: 0, expires: "",
      }] })}>Add offer</button>
      {ranked.length > 0 && <ul className="workspace-list">{ranked.map((offer) => {
        const cost = serviceOfferCost(offer, value.horizonMonths);
        const expired = offer.expires && offer.expires < today;
        return <li key={offer.key}>
          <label><input type="radio" name="selected-plan" disabled={Boolean(expired) || finished} checked={value.selectedOffer === offer.key} onChange={() => change({ ...value, selectedOffer: offer.key })} /> {offer.provider || "Unnamed offer"}</label>
          <span>Cost <Money minor={cost} {...amount} /> · Difference from current cost <Money minor={cost - base} {...amount} />{expired ? " · Expired" : ""}</span>
          {offer.link && serviceContactUrl(offer.link) && <a href={offer.link} target="_blank" rel="noreferrer">Open offer with provider</a>}
        </li>;
      })}</ul>}
    </section>}
    <section className="card"><h2>Request and provider response</h2>
      <p>Record the contact date and a confirmation number or brief note. Once the provider confirms a change, review the existing bill schedule against its effective date and price.</p>
      <ol className="workspace-list">{value.activity.map((entry, i) => <li key={entry.key}>
        <Field label="Contact date"><input type="date" max={today} value={entry.date} onChange={(event) => change({ ...value, activity: value.activity.map((row) => row.key === entry.key ? { ...row, date: event.target.value } : row) })} /></Field>
        <Field label="Response"><select value={entry.status} onChange={(event) => {
          const status = event.target.value as typeof entry.status;
          change({ ...value, activity: value.activity.map((row) => row.key === entry.key ? { ...row, status } : row),
            effectiveDate: status === "confirmed" ? value.effectiveDate || entry.date : "", confirmedMonthlyMinor: status === "confirmed" && value.intent === "cancel" ? 0 : null });
        }}>{(i ? ["followed-up", "confirmed", "declined"] as const : ["requested"] as const).map((code) => <option key={code} value={code}>{stages[code]}</option>)}</select></Field>
        <Field label="Confirmation or notes"><input value={session.user?.privacyMode ? "" : entry.evidence} disabled={!!session.user?.privacyMode} maxLength={500} onChange={(event) =>
          change({ ...value, activity: value.activity.map((row) => row.key === entry.key ? { ...row, evidence: event.target.value } : row) })} /></Field>
        {entry === last && <button type="button" className="btn-quiet" onClick={() => change({ ...value, activity: value.activity.slice(0, -1), effectiveDate: "", confirmedMonthlyMinor: null })}>Remove last update</button>}
      </li>)}</ol>
      <button type="button" className="btn-secondary" disabled={finished || value.activity.length >= 50} onClick={() => change({ ...value, activity: [...value.activity,
        { key: crypto.randomUUID(), date: today, status: last ? "followed-up" : "requested", evidence: "" }],
      })}>{last ? "Add provider update" : "Record request"}</button>
      {confirmed && <div className="workspace-grid">
        <Field label="Confirmed effective date"><input type="date" min={last.date} value={value.effectiveDate} onChange={(event) => change({ ...value, effectiveDate: event.target.value })} /></Field>
        {value.intent !== "cancel" && <AmountField label="Confirmed new monthly cost" {...amount} value={value.confirmedMonthlyMinor} onValue={(minor) => change({ ...value, confirmedMonthlyMinor: minor })} />}
        {value.confirmedMonthlyMinor != null && <p>Confirmed monthly change <Money minor={value.confirmedMonthlyMinor - value.currentMonthlyMinor} {...amount} />.</p>}
      </div>}
    </section>
  </>;
}

function CatalogSearch({value,change,requestQuote}: {value:ServiceSavings;change:(next:ServiceSavings)=>void;requestQuote?:(listing:Listing)=>void}) {
  const session=useSession(), access=useAccess(), form=useFormError();
  const path=scoped(session.householdId,"/service-catalog",session.spaceId);
  const [busy,setBusy]=useState(false);
  const [response,setResponse]=useState<{zip:string;configured:boolean;catalogSource:"partner"|"configured"|null;
    offers:(ServiceOffer & {checkedOn:string;terms:string;addressQuote:boolean})[]}>();
  const ranked=[...(response?.offers??[])].sort((a,b)=>serviceOfferCost(a,value.horizonMonths)-serviceOfferCost(b,value.horizonMonths));
  return <section className="card"><h2>Find plans by ZIP code</h2>
    <p>Search participating providers’ listed service areas. Confirm availability for your address and any plan requirements with the provider.</p>
    {form.error&&<ErrorNote message={form.error}/>}
    <form onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      setBusy(true);setResponse(undefined);
      const zip=String(fields.get("zip"));
      try {
        const result=await api<Omit<NonNullable<typeof response>,"zip">>(path,{method:"POST",cache:"no-store",body:JSON.stringify({zip,service:fields.get("service")})},{queue:false});
        setResponse({...result,zip});
      }
      finally {setBusy(false);}
    })}>
      <div className="workspace-grid">
        <Field label="ZIP code"><input name="zip" required inputMode="numeric" autoComplete="postal-code" maxLength={5} pattern="[0-9]{5}" onChange={()=>setResponse(undefined)} disabled={busy} /></Field>
        <Field label="Service"><select name="service" onChange={()=>setResponse(undefined)} disabled={busy}>
          <option value="internet">Internet</option><option value="mobile">Mobile</option><option value="tv">TV</option><option value="home-security">Home security</option>
        </select></Field>
      </div>
      <button className="btn-secondary" disabled={busy}>Search plans</button>
    </form>
    {response&&!response.offers.length&&<Notice>{response.configured?"No current plans were listed for that ZIP code and service.":"The provider catalog is unavailable."}</Notice>}
    {Boolean(response?.offers.length)&&<p>{response?.catalogSource==="partner"?"Pricing from the latest signed partner catalog.":"Pricing from the configured catalog."}</p>}
    <ul className="workspace-list">{ranked.map(({checkedOn,terms,addressQuote,...offer})=><li key={offer.key}>
      <strong>{offer.provider}</strong>
      <span>{value.horizonMonths} month cost <Money minor={serviceOfferCost(offer,value.horizonMonths)} currency="USD" /> before any current provider exit fee</span>
      <p>{terms} Last checked {checkedOn}. Offer expires {offer.expires}.</p>
      <a href={offer.link} target="_blank" rel="noreferrer">Review with the provider</a>
      {access.canWrite&&<button type="button" className="btn-secondary" disabled={value.offers.length>=20||value.offers.some((item)=>item.key===offer.key)}
        onClick={()=>change({...value,offers:[...value.offers,offer]})}>Add to comparison</button>}
      {access.canWrite&&addressQuote&&requestQuote&&response&&<button type="button" className="btn-secondary" onClick={()=>{
        requestQuote({key:offer.key,provider:offer.provider,zip:response.zip});
      }}>Request an address quote</button>}
    </li>)}</ul>
  </section>;
}

type ServiceResponse = { outcome: "canceled" | "applied"; effectiveDate: string; evidence: string }
  | { outcome: "offer"; quote: Omit<ServiceOffer, "key">; evidence: string;addressVerified?:true }
  | { outcome: "staff-quote"; quote: Omit<ServiceOffer, "key">; evidence: string }
  | { outcome: "cannot-help" | "staff-plan"; evidence: string };
type Delivery = { id: string; provider: string; recipient: string; sent_at: string; expires_at: string; canceled_at: string | null;
  answered_at: string | null; response: ServiceResponse | null; transport_status: string; offer_request_id: string | null; address_check:boolean;staff_review:boolean };

function ContactRequests({ record, value, change, dirty, finished, listing, clearListing }: { record: SavedWorkspace; value: ServiceSavings;
  change: (next: ServiceSavings) => void; dirty: boolean; finished: boolean;listing?:Listing;clearListing:()=>void }) {
  const session = useSession(), access = useAccess(), form = useFormError();
  const [busy, setBusy] = useState(false), [note, setNote] = useState("");
  const [reviewing,setReviewing]=useState("");
  const [checkAddress,setCheckAddress]=useState(false);
  const operation = useRef<{ fingerprint: string; id: string }>(undefined);
  const path = scoped(session.householdId, `/service-contacts/${record.id}`, session.spaceId);
  const state = useLoad(() => api<{ configured: boolean; addressChecks:boolean;negotiationDesk:string|null;history: Delivery[] }>(path, { cache: "no-store" }), [path, session.tick]);
  const desk=state.data?.negotiationDesk;
  async function mutate(input: object, after: () => void) {
    setBusy(true); setNote(""); form.setError("");
    try { await api(path, { method: "POST", body: JSON.stringify(input) }, { queue: false }); after(); session.bump(); }
    catch (caught) { form.setError(caught instanceof Error ? caught.message : "Could not update the provider request."); }
    finally { setBusy(false); }
  }
  async function send(input:object,after:()=>void) {
    const fingerprint=JSON.stringify(input);
    if(operation.current?.fingerprint!==fingerprint) operation.current={fingerprint,id:crypto.randomUUID()};
    await mutate({...input,opId:operation.current.id},()=>{operation.current=undefined;after();});
  }
  return <section className="card"><h2>Contact providers and review replies</h2>
    {(state.error || form.error) && <ErrorNote message={state.error || form.error} />}
    {note && <Notice>{note}</Notice>}
    {state.data && !state.data.configured && <Notice>Email delivery and a public app address must be configured to send requests.</Notice>}
    {state.data?.configured && !finished && access.canWrite && <form key={listing?.key??"manual"} onSubmit={(event) => form.run(event, async () => {
      const element = event.currentTarget;
      const fields = new FormData(element);
      const consent=fields.get("consent")==="on";
      const eligibility=(listing||checkAddress)&&value.intent==="switch"&&value.currency==="USD"&&state.data?.addressChecks?{
        address:{street:fields.get("street"),city:fields.get("city"),region:String(fields.get("region")??"").trim().toUpperCase(),zip:fields.get("zip")},
        shareAddress:fields.get("shareAddress")==="on",
      }:undefined;
      const input = listing?{action:"catalog-quote",listing:listing.key,version:record.version,note:fields.get("note"),eligibility,consent}:
        { action: "send", version: record.version, recipient: value.intent === "switch" ? fields.get("recipient") : value.supportEmail,
        provider: value.intent === "switch" ? fields.get("provider") : value.provider, accountReference: fields.get("reference"),
        note:fields.get("note"),consent,eligibility };
      await send(input, () => {
        element.reset();setCheckAddress(false);clearListing();setNote("Request queued for delivery.");
      });
    })}>
      {listing?<p>Request address eligibility and pricing from {listing.provider}.{" "}
        <button type="button" className="btn-quiet" disabled={busy} onClick={clearListing}>Clear listing</button></p>:value.intent === "switch" ? <>
        <Field label="Provider to quote"><input name="provider" required maxLength={150} /></Field>
        <Field label="Official sales email"><input name="recipient" type="email" maxLength={250} required /></Field>
      </> : <p>To {value.supportEmail || "the official email saved in this case"}</p>}
      {value.intent==="switch"&&value.currency==="USD"&&state.data?.addressChecks&&<fieldset>
        <legend>Address eligibility</legend>
        {!listing&&<label><input type="checkbox" checked={checkAddress} onChange={(event)=>setCheckAddress(event.target.checked)} /> Ask the provider to check my service address</label>}
        {(listing||checkAddress)&&<>
          <Field label="Street and unit"><input name="street" maxLength={120} autoComplete="address-line1" required /></Field>
          <Field label="City"><input name="city" maxLength={80} autoComplete="address-level2" required /></Field>
          <Field label="State code"><input name="region" pattern="[A-Za-z]{2}" maxLength={2} autoComplete="address-level1" required /></Field>
          <Field label="ZIP code"><input name="zip" pattern="[0-9]{5}(-[0-9]{4})?" maxLength={10} inputMode="numeric" autoComplete="postal-code" defaultValue={listing?.zip} required /></Field>
          <label><input type="checkbox" name="shareAddress" required /> Share this address with the selected provider through the private reply link.</label>
        </>}
      </fieldset>}
      {!listing&&<Field label="Optional account or service reference"><input name="reference" maxLength={80} /></Field>}
      <Field label="Details the provider needs"><textarea name="note" maxLength={700} /></Field>
      <p>Share only what is needed to locate the account or check eligibility. Leave passwords, payment details and identity numbers out of the message.</p>
      <label><input name="consent" type="checkbox" required /> Send this request and a private reply link to the selected provider.</label>
      {dirty && <p>Save the case before sending.</p>}
      {listing&&!state.data?.addressChecks&&<Notice>Server encryption must be configured before sending an address quote request.</Notice>}
      <p><button className="btn-secondary" disabled={busy || dirty || (value.intent !== "switch" && !value.supportEmail) || Boolean(listing&&!state.data?.addressChecks)}>Send request</button></p>
    </form>}
    {desk&&state.data?.configured&&value.intent==="negotiate"&&!finished&&access.canWrite&&<details>
      <summary>Request staffed negotiation help</summary>
      <p>The desk at {desk} can request a quote for your review. If you accept the terms, your approval goes to the official provider email saved in this case.</p>
      <form onSubmit={(event)=>form.run(event,async()=>{
        const form=event.currentTarget,fields=new FormData(form);
        await send({action:"staff-review",version:record.version,recipient:desk,note:fields.get("note"),accountReference:fields.get("reference"),consent:fields.get("consent")==="on"},
          ()=>{form.reset();setNote("Request queued for the negotiation desk.");});
      })}>
        <Field label="What help do you need?"><textarea name="note" maxLength={500}/></Field>
        <Field label="Optional service reference to share"><input name="reference" maxLength={80}/></Field>
        <label><input type="checkbox" name="consent" required /> Share the provider, current price and entered details with the desk and authorize it to request a quote.</label>
        <p><button className="btn-secondary" disabled={busy||dirty||!value.provider}>Send staff review request</button></p>
      </form>
    </details>}
    {Boolean(state.data?.history.length) && <button type="button" className="btn-quiet" disabled={busy} onClick={session.bump}>Refresh delivery and replies</button>}
    <ul className="workspace-list">{state.data?.history.map((row) => {
      const response = row.response;
      const expired = row.expires_at < new Date().toISOString();
      const inserted = value.offers.some((offer) => offer.key === row.id) || value.activity.some((entry) => entry.key === row.id);
      const alreadyAccepted=state.data?.history.some((item)=>item.offer_request_id===row.id && !item.canceled_at);
      const original=state.data?.history.find((item)=>item.id===row.offer_request_id)?.response;
      const offer=response?.outcome==="offer"||response?.outcome==="staff-quote"?response.quote:null;
      const acceptanceAllowed=offer && state.data?.configured && access.canWrite && !finished &&
        !alreadyAccepted && value.selectedOffer===row.id && offer.expires>=todayISO();
      return <li key={row.id}>
        <strong>{row.provider} · {row.recipient}</strong>
        {row.offer_request_id&&<span>Authorized offer acceptance</span>}
        {row.staff_review&&<span>{response?.outcome==="staff-quote"?"Quote received from the negotiation desk":response?.outcome==="staff-plan"?"Staff plan received":"Negotiation desk request"}</span>}
        <span>{row.sent_at.slice(0, 10)} · {row.canceled_at ? "Withdrawn" : response ? "Response received" :
          expired ? "Reply link expired" : row.transport_status === "accepted" ? "Accepted by mail provider" : row.transport_status}</span>
        {response && <p>{response.evidence}</p>}
        {row.address_check&&<span>{row.offer_request_id?"Verified address included for activation":response?.outcome==="offer"&&response.addressVerified?"Provider confirmed address eligibility":"Address eligibility requested"}</span>}
        {offer && <p>{offer.provider} · regular monthly price <Money minor={offer.monthlyMinor} currency={value.currency} /> · expires {offer.expires}</p>}
        {response?.outcome === "canceled" && <p>Provider reported cancellation effective {response.effectiveDate}.</p>}
        {response?.outcome === "applied" && <p>Provider reported the quoted offer was applied effective {response.effectiveDate}.</p>}
        {!response && !row.canceled_at && !expired && access.canWrite && <button type="button" className="btn-quiet" disabled={busy}
          onClick={() => void mutate({ action: "withdraw", requestId: row.id }, () => setNote("Reply link withdrawn."))}>Withdraw private reply link</button>}
        {offer && !inserted && !finished && access.canWrite && <button type="button" className="btn-secondary"
          disabled={value.offers.length >= 20 || offer.expires < todayISO()} onClick={() =>
            change({ ...value, offers: [...value.offers, { ...offer, key: row.id }] })}>Add offer to comparison</button>}
        {acceptanceAllowed&&(reviewing===row.id?<form onSubmit={(event)=>form.run(event,async()=>{
          const input={action:"accept-offer",version:record.version,requestId:row.id,consent:new FormData(event.currentTarget).get("consent")==="on"};
          await send(input,()=>{setReviewing("");setNote("Acceptance queued. The provider must confirm the effective date.");});
        })}>
          <p>Regular monthly price <Money minor={offer.monthlyMinor} currency={value.currency} />. Upfront fees <Money minor={offer.upfrontMinor} currency={value.currency} />. Quoted exit costs <Money minor={offer.exitMinor} currency={value.currency} />.</p>
          {offer.introductoryMonths>0&&<p>Introductory price <Money minor={offer.introductoryMinor} currency={value.currency} /> per month for {offer.introductoryMonths} months.</p>}
          <label><input name="consent" type="checkbox" required /> I authorize {row.provider} to apply this offer under the quoted terms{row.address_check?" at the address already shared with the provider":""}.</label>
          <p><button className="btn-secondary" disabled={busy||dirty}>Send authorized acceptance</button>{" "}
          <button type="button" className="btn-quiet" onClick={()=>setReviewing("")} disabled={busy}>Cancel</button></p>
        </form>:<button type="button" className="btn-secondary" disabled={busy||dirty} onClick={()=>setReviewing(row.id)}>Review and accept offer</button>)}
        {((response?.outcome === "canceled" && value.intent === "cancel") ||
          (response?.outcome === "applied" && original && "quote" in original && value.selectedOffer===row.offer_request_id)) &&
          !inserted && !finished && access.canWrite && <button
          type="button" className="btn-secondary" disabled={value.activity.length >= 49} onClick={() => {
            const requestDate = row.sent_at.slice(0, 10);
            const responseDate = row.answered_at?.slice(0, 10) ?? requestDate;
            const last = value.activity.at(-1)?.date ?? requestDate;
            const date = [last, responseDate, todayISO()].sort()[1];
            if (response.effectiveDate < date) {
              form.setError("The reported effective date predates the case updates. Review the confirmation and enter the details in the case.");
              return;
            }
            const activity: ServiceSavings["activity"] = value.activity.length ? value.activity : [
              { key: crypto.randomUUID(), date: requestDate, status: "requested", evidence: `Request emailed to ${row.recipient}.` },
            ];
            change({ ...value, effectiveDate: response.effectiveDate, confirmedMonthlyMinor: response.outcome==="canceled" ? 0 : original && "quote" in original ? original.quote.monthlyMinor : null, activity: [...activity,
              { key: row.id, date, status: "confirmed", evidence: response.evidence },
            ] });
          }}>{response.outcome==="canceled"?"Record cancellation in this case":"Record applied offer in this case"}</button>}
      </li>;
    })}</ul>
  </section>;
}
