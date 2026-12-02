import { useState } from "react";
import { parseAmount, todayISO } from "../format.js";
import { Field, ErrorNote, Notice } from "../ui.js";

type Request = { provider: string; currency: string; intent: "cancel" | "negotiate" | "switch";
  reference: string; request: string; answered: boolean; acceptance: boolean;staffReview:boolean;staffCanQuote:boolean;
  address:{street:string;city:string;region:string;zip:string}|null };

async function post(token: string, response?: object) {
  const result = await fetch("/api/public/service-reply", { method: "POST", credentials: "omit", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, response }) });
  const data = await result.json();
  if (!result.ok) throw new Error(data.error || "The request is unavailable.");
  return data;
}

export function ServiceReply() {
  const [token] = useState(() => window.location.hash.slice(1));
  const [request, setRequest] = useState<Request>();
  const [decision, setDecision] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const valid = /^[a-zA-Z0-9_-]{43}$/.test(token);
  async function send(response?: object) {
    setBusy(true); setError("");
    try {
      const result = await post(token, response);
      if (response) setRequest((old) => old && { ...old, answered: true, address:null });
      else setRequest(result as Request);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not open the request."); }
    finally { setBusy(false); }
  }
  return <main className="content legal">
    <h1>Respond to a service request</h1>
    {!valid && <ErrorNote message="Open the complete private link from the request email." />}
    {error && <ErrorNote message={error} />}
    {valid && !request && <button type="button" className="btn-secondary" disabled={busy} onClick={() => void send()}>Open request</button>}
    {request?.answered && <Notice>A response has been recorded.</Notice>}
    {request && !request.answered && <>
      <h2>{request.provider}</h2>
      <p className="prewrap">{request.request}</p>
      {request.reference && <p>Customer-provided reference {request.reference}</p>}
      {request.address&&<p>Service address {request.address.street}, {request.address.city}, {request.address.region} {request.address.zip}</p>}
      <form onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const evidence = String(data.get("evidence") ?? "");
        try {
          if (decision === "canceled" || decision === "applied") void send({ outcome: decision, evidence, effectiveDate: data.get("effective") });
          if (decision === "offer" || decision === "staff-quote") {
            const amount = (name: string) => parseAmount(String(data.get(name) || "0"), request.currency);
            void send({ outcome: decision, evidence, addressVerified:request.address?(data.get("addressVerified")==="on"):undefined,
              quote: { provider: data.get("plan"), link: data.get("link") || "", available: data.get("available") === "on",
              monthlyMinor: amount("monthly"), introductoryMinor: amount("intro"), introductoryMonths: Number(data.get("months")),
              upfrontMinor: amount("upfront"), exitMinor: amount("exit"), expires: data.get("expiry") } });
          }
          if (decision === "cannot-help" || decision === "staff-plan") void send({ outcome: decision, evidence });
        } catch (caught) { setError(caught instanceof Error ? caught.message : "Review the offer amounts."); }
      }}>
        <Field label="Response"><select value={decision} onChange={(event) => setDecision(event.target.value)} required>
          <option value="">Choose a response</option>
          {request.staffReview?<><option value="staff-plan">Provide a negotiation plan</option>
            {request.staffCanQuote&&<option value="staff-quote">Record a quote obtained from the provider</option>}</>:request.acceptance ? <option value="applied">Offer applied as quoted</option> : request.intent === "cancel"
            ? <option value="canceled">Cancellation confirmed</option> : <option value="offer">Make an available offer</option>}
          <option value="cannot-help">Unable to fulfill the request</option>
        </select></Field>
        {(decision === "canceled" || decision === "applied") && <Field label="Effective date"><input name="effective" type="date" required /></Field>}
        {(decision === "offer" || decision === "staff-quote") && <div className="workspace-grid">
          <Field label="Provider and plan"><input name="plan" maxLength={150} required /></Field>
          <Field label={"Regular monthly price (" + request.currency + ")"}><input name="monthly" inputMode="decimal" required /></Field>
          <Field label="Promotional monthly price"><input name="intro" inputMode="decimal" defaultValue="0" /></Field>
          <Field label="Promotional months"><input name="months" type="number" min={0} max={60} defaultValue={0} /></Field>
          <Field label="Activation and upfront fees"><input name="upfront" inputMode="decimal" defaultValue="0" /></Field>
          <Field label="Known exit fees"><input name="exit" inputMode="decimal" defaultValue="0" /></Field>
          <Field label="Offer expiry"><input name="expiry" type="date" min={todayISO()} required /></Field>
          <Field label="Official plan URL"><input name="link" type="url" maxLength={1500} /></Field>
          <label><input name="available" type="checkbox" required /> This offer is available to the customer under the stated terms.</label>
          {request.address&&<label><input name="addressVerified" type="checkbox" required /> I checked availability at the supplied address.</label>}
        </div>}
        {decision && <Field label={decision==="staff-quote"?"Provider quote reference and terms":"Confirmation reference or terms"}><textarea name="evidence" maxLength={400} required /></Field>}
        <button type="submit" className="btn" disabled={!decision || busy}>Send response to customer</button>
      </form>
    </>}
  </main>;
}
