import { useState } from "react";
import { ServiceResponseForm, type ServiceResponseRequest } from "./ServiceResponseForm.js";
import { ErrorNote, Notice } from "../ui.js";

type Request = ServiceResponseRequest & {reference:string;request:string;answered:boolean};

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
      <ServiceResponseForm request={request} busy={busy} submit={send} setError={setError}/>
    </>}
  </main>;
}
