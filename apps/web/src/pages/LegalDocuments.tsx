import { useState } from "react";
import { Link } from "react-router-dom";
import { api, downloadFile } from "../api.js";
import { todayISO } from "../format.js";
import { useHouseholdPeople } from "../ownership.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Notice, Page, useFormError, useLoad } from "../ui.js";
import { AlabamaDirectivePreparation, AlabamaWagePreparation, FederalPreparation, type Preparation } from "./LegalPreparation.js";
import { TennesseeDirectivePreparation } from "./TennesseeDirectivePreparation.js";
import { AlabamaPowerPreparation } from "./AlabamaPowerPreparation.js";
import type { TennesseeDirective } from "../tennessee-directive-document.js";
import type { AlabamaPower } from "../alabama-power-document.js";

type Kind = "tax" | "estate";
type Case = { id: string; title: string; kind: Kind; jurisdiction: string; taxYear: number | null; status: string; documentType: string; version: number; revision:number };
type Revision = { revision: number; purpose: string; filename: string };
type WitnessRequest = { id:string;revision:number;signed_on:string;expires_at:string;decision:"confirmed"|"declined"|null;
  answered_at:string|null;fingerprint:string };
type Detail = { case: Case; documents: Revision[]; history: { version: number; status: string; document_revision: number | null; date: string; detail: string }[];
  checklist:{dueOn:string|null;completed:string[];revision:number}|null;witnesses:(WitnessRequest & {witness_name:string;withdrawn_at:string|null})[];
  preparation:Preparation|TennesseeDirective|AlabamaPower|null };
const states = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" ");
const terms: Record<string, string> = { draft: "Draft", prepared: "Ready to file", submitted: "Submission recorded", accepted: "Acceptance recorded",
  rejected: "Rejection recorded", executed: "Signed copy recorded", superseded: "Superseded", revoked: "Revocation recorded",
  signed: "Signed copy", "submitted-return": "Submitted return", acknowledgment: "Filing acknowledgment" };
const next: Record<string, string[]> = { draft: ["prepared"], prepared: ["submitted"], submitted: ["accepted", "rejected"], rejected: ["submitted"] };
const checklist = {
  tax: [["income","Collected and checked income statements"],["deductions","Reviewed deduction and credit records"],
    ["payments","Checked withholding and estimated payments"],["review","Reviewed the final return with the filing provider"],
    ["acknowledgment","Checked the authority’s acknowledgment or rejection instructions"]],
  estate: [["form","Reviewed the form and instructions for the governing state"],["final-review","Reviewed the final revision and designated contacts"],
    ["signing","Checked the signed copy for required witnesses or notarization"],["storage","Recorded where to find the signed original"]],
} as const;

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("The file could not be read."));
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.readAsDataURL(file);
  });
}

export function LegalDocuments({ kind }: { kind: Kind }) {
  const session = useSession();
  return <Page title={kind === "tax" ? "Tax filing workspace" : "Estate documents"}>
    {session.offline || session.user?.privacyMode ? <Notice>Open an online session and show private records to view this workspace.</Notice> :
      <DocumentCases key={`${kind}:${session.householdId}:${session.spaceId}`} kind={kind} />}
  </Page>;
}

function DocumentCases({ kind }: { kind: Kind }) {
  const session = useSession(), access = useAccess(), form = useFormError();
  const [selected, select] = useState(""), [busy, setBusy] = useState(false), [tick, refresh] = useState(0);
  const path = (suffix = "") => scoped(session.householdId, `/legal-documents${suffix}`, session.spaceId);
  const index = useLoad(() => api<{ cases: Case[]; configured: boolean }>(path(`?kind=${kind}`), { cache: "no-store" }), [kind, tick, session.tick]);
  async function create(event: React.FormEvent<HTMLFormElement>) {
    await form.run(event, async () => {
      const formElement = event.currentTarget;
      const data = new FormData(formElement);
      setBusy(true);
      try {
        const result = await api<Case>(path(), { method: "POST", body: JSON.stringify({ kind, title: data.get("title"), jurisdiction: data.get("jurisdiction"),
          taxYear: Number(data.get("year")), documentType: data.get("type"),
        }) }, { queue: false });
        select(result.id); refresh((n) => n + 1); formElement.reset();
      } finally { setBusy(false); }
    });
  }
  return <>
    <p>{kind === "tax" ? "Prepare your records, open the official filing service, and track each authority's acceptance or rejection." :
      "Keep the official form, draft revisions, signed copy and any revocation together in a private case."}</p>
    {kind === "tax" && <p><Link to="/tax-worksheet">Open transaction tax worksheet</Link></p>}
    {kind === "estate" && <WitnessInbox />}
    {(form.error || index.error) && <ErrorNote message={form.error || index.error || ""} />}
    {index.data?.configured === false && <Notice>Server encryption must be configured before uploading private PDFs.</Notice>}
    {access.canWrite && <details className="card"><summary>{kind === "tax" ? "Create a return case" : "Create an estate document case"}</summary>
      <form onSubmit={(event) => void create(event)}>
        <Field label="Case title"><input required name="title" maxLength={120} /></Field>
        <Field label={kind === "tax" ? "Filing authority" : "Governing state"}><select name="jurisdiction" defaultValue={kind === "tax" ? "US" : "AL"}>
          {kind === "tax" && <option value="US">Federal</option>}
          {states.map((state) => <option key={state}>{state}</option>)}
        </select></Field>
        {kind === "tax" ? <Field label="Tax year"><input type="number" name="year" min={2000} max={Number(todayISO().slice(0, 4))}
          required defaultValue={Number(todayISO().slice(0, 4)) - 1} /></Field> :
          <Field label="Document"><select name="type">
            <option value="advance-directive">Advance directive</option><option value="will">Will</option>
            <option value="power-of-attorney">Power of attorney</option><option value="other">Other estate document</option>
          </select></Field>}
        <button className="btn-secondary" disabled={busy}>Create private case</button>
      </form>
    </details>}
    <Field label="Saved case"><select value={selected} onChange={(event) => select(event.target.value)}>
      <option value="">Choose a case</option>
      {index.data?.cases.map((row) => <option key={row.id} value={row.id}>{row.title} · {row.jurisdiction}{row.taxYear ? " " + row.taxYear : ""}</option>)}
    </select></Field>
    {selected && <DocumentCase key={selected} path={path} id={selected} encryption={Boolean(index.data?.configured)}
      updated={() => refresh((n) => n + 1)} deleted={() => { select(""); refresh((n) => n + 1); }} />}
  </>;
}

function WitnessInbox() {
  const form=useFormError();
  const [tick,reload]=useState(0),[busy,setBusy]=useState(false);
  const [code,setCode]=useState<{code:string;expiresAt:string}>();
  const path="/api/estate-witnesses";
  const state=useLoad(()=>api<{requests:(WitnessRequest & {requested_by:string;document_type:string;jurisdiction:string})[]}>(path,
    {cache:"no-store"}),[path,tick]);
  return <details className="card"><summary>Witness requests{state.data?.requests.length?` (${state.data.requests.filter((row)=>!row.decision).length} open)`:""}</summary>
    {(state.error||form.error)&&<ErrorNote message={state.error||form.error}/>}
    <p>Confirm only a signing you personally witnessed and signed in person. The confirmation records what happened at the signing and does not sign the document.</p>
    <p><button type="button" className="btn-quiet" disabled={busy} onClick={async()=>{
      setBusy(true);form.setError("");
      try {setCode(await api("/api/estate-witness-code",{method:"POST"},{queue:false}));}
      catch(caught) {form.setError(caught instanceof Error?caught.message:"Could not create a witness code.");}
      finally {setBusy(false);}
    }}>{code?"Replace witness code":"Create a witness code"}</button></p>
    {code&&<Field label={`Share this one-use witness code with the signer. Expires ${code.expiresAt.slice(0,10)}.`}>
      <input readOnly value={code.code} onFocus={(event)=>event.currentTarget.select()}/>
    </Field>}
    {!state.data?.requests.length&&<p>No witness requests.</p>}
    {state.data?.requests.map((row)=><div key={row.id} className="card">
      <strong>{row.requested_by} · {row.jurisdiction} {row.document_type.replaceAll("-"," ")}</strong>
      <p>Signed {row.signed_on} · Revision {row.revision} · File fingerprint ends in <code>{row.fingerprint}</code></p>
      {row.decision?<p>{row.decision==="confirmed"?"Confirmed":"Declined"} {row.answered_at?.slice(0,10)}</p>:<form onSubmit={(event)=>form.run(event,async()=>{
        const choice=(event.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
        const confirmed=new FormData(event.currentTarget).get("witnessed")==="on";
        if(choice!=="declined"&&!confirmed) throw new Error("Confirm that you witnessed and signed the original document in person.");
        setBusy(true);
        try {
          await api(`${path}/${row.id}`,{method:"POST",body:JSON.stringify({decision:choice==="declined"?"declined":"confirmed",witnessedInPerson:confirmed})},{queue:false});
          reload((n)=>n+1);
        } finally {setBusy(false);}
      })}>
        <label><input name="witnessed" type="checkbox" /> I was eligible under the document instructions, witnessed this signing, and signed the original in person.</label>
        <p><button className="btn-secondary" value="confirmed" disabled={busy}>Confirm witnessing</button>{" "}
        <button className="btn-quiet" value="declined" disabled={busy}>Decline</button></p>
      </form>}
    </div>)}
    <button type="button" className="btn-quiet" disabled={busy} onClick={()=>reload((n)=>n+1)}>Refresh witness requests</button>
  </details>;
}

function RequestWitness({item,submit,busy}:{item:Case;submit:(body:object)=>Promise<void>;busy:boolean}) {
  const session=useSession(),people=useHouseholdPeople(),form=useFormError();
  const others=people.data?.people.filter((person)=>person.id!==session.user?.id)??[];
  const [useCode,setUseCode]=useState(item.jurisdiction==="AL"&&item.documentType==="advance-directive");
  return <details><summary>Request an in-person witness confirmation</summary>
    <p>Choose someone who witnessed and signed the current revision in person. They can respond in their Estate documents workspace. The request shares only the signing date, revision, document type and fingerprint suffix.</p>
    {(people.error||form.error)&&<ErrorNote message={people.error||form.error}/>}
    <form onSubmit={(event)=>form.run(event,async()=>{
      const form=event.currentTarget, fields=new FormData(form);
      const witness=useCode?{contactCode:String(fields.get("contactCode")??"").trim()}:{witness:fields.get("witness")};
      await submit({action:"request",version:item.version,signedOn:fields.get("signedOn"),...witness,consent:fields.get("consent")==="on"});
      form.reset();
    })}>
      <Field label="Find witness by"><select value={useCode?"code":"household"} onChange={(event)=>setUseCode(event.target.value==="code")}>
        <option value="code">Witness code</option><option value="household">Household membership</option>
      </select></Field>
      {useCode?<Field label="Code from your witness"><input name="contactCode" minLength={43} maxLength={43} required autoComplete="off"/></Field>:
      <Field label="Witness"><select name="witness" required defaultValue=""><option value="">Choose a member</option>
        {others.map((person)=><option key={person.id} value={person.id}>{person.displayName}</option>)}
      </select></Field>}
      <Field label="In-person signing date"><input name="signedOn" type="date" max={todayISO()} defaultValue={todayISO()} required /></Field>
      <label><input name="consent" type="checkbox" required /> Share the signing date, revision and fingerprint suffix with this witness.</label>
      <p><button className="btn-secondary" disabled={busy||(!useCode&&!others.length)}>Request confirmation</button></p>
    </form>
  </details>;
}

const officialDirectives:Record<string,string>={
  TN:"https://www.tn.gov/content/dam/tn/health/documents/Advance_Directive_for_Health_Care.pdf",
  GA:"https://aging.georgia.gov/get-advance-directives",
  FL:"https://quality.healthfinder.fl.gov/report-guides/advance-directives",
  KY:"https://www.ag.ky.gov/Resources/Consumer-Resources/seniors/Pages/Living-Wills-in-Kentucky.aspx",
};

function Guidance({ item }: { item: Case }) {
  if (item.kind === "tax") return <div className="card">
    <h2>File with the authority</h2>
    <p>Review the completed return with your filing provider before signing and transmitting it. Save the filing acknowledgment here. Keep tax IDs, filing PINs and login details in the official provider's portal.</p>
    {item.jurisdiction === "US" ? <p><a href="https://www.irs.gov/filing/irs-free-file-do-your-taxes-for-free" target="_blank" rel="noreferrer">IRS filing options</a>{" · "}
      <a href="https://www.irs.gov/faqs/electronic-filing-e-file" target="_blank" rel="noreferrer">IRS e-file acceptance and rejection guidance</a>{" · "}
      <a href="https://www.irs.gov/refunds" target="_blank" rel="noreferrer">IRS refund status</a></p> : item.jurisdiction === "AL" ?
      <p><a href="https://www.revenue.alabama.gov/individual-corporate/individual-income-tax-electronic-filing-options/" target="_blank" rel="noreferrer">Alabama filing options</a></p> :
      <p><a href="https://www.irs.gov/filing/state-government-websites" target="_blank" rel="noreferrer">Find your state's official tax agency</a></p>}
  </div>;
  return <div className="card"><h2>Prepare and sign your document</h2>
    {item.jurisdiction === "AL" && item.documentType === "advance-directive" ?
      <><p><a href="https://www.alabamapublichealth.gov/providerstandards/advance-directives.html" target="_blank" rel="noreferrer">Open Alabama's official advance directive instructions and forms</a></p>
        <p>Check the witness qualifications in the form and complete both witness signature lines before recording the signed revision.</p></> :
      item.documentType==="advance-directive"&&officialDirectives[item.jurisdiction]?
        <p><a href={officialDirectives[item.jurisdiction]} target="_blank" rel="noreferrer">Open the official state advance directive forms</a></p>:
      item.jurisdiction === "AL" && item.documentType === "will" ?
        <p><a href="https://alison.legislature.state.al.us/code-of-alabama?section=43-8-131" target="_blank" rel="noreferrer">Read Alabama's will execution statute</a></p> :
        <p>Use an official form or upload a form reviewed for the governing state and your circumstances.</p>}
    <ol><li>Keep the draft for review.</li><li>Sign the final document and complete any required witnessing or notarization using the applicable instructions.</li>
      <li>Upload the signed PDF, then record execution against that revision and note where the original is kept.</li></ol>
  </div>;
}

function FilingPartner({url,item,canWrite,hasWorksheet,refresh}:{
  url:string;item:Case;canWrite:boolean;hasWorksheet:boolean;refresh:()=>void;
}) {
  const [tick,reload]=useState(0),[busy,setBusy]=useState(false);
  const [link,setLink]=useState<{url:string;expiresAt:string}>();
  const form=useFormError();
  const state=useLoad(()=>api<{configured:boolean;attempt:{status:string;provider_ref:string|null;expires_at:string}|null}>(url,
    {cache:"no-store"}),[url,tick,item.version]);
  const data=state.data;
  if(!data?.configured&&!data?.attempt&&!state.error) return null;
  const attempt=data?.attempt;
  return <section className="card">
    <h3>File through the connected provider</h3>
    <p>Complete your return, identity checks and signatures in the provider's secure portal. The provider sends filing status and the acknowledgment back to this case.</p>
    {(form.error||state.error)&&<ErrorNote message={form.error||state.error||""}/>}
    {attempt&&<p role="status">{attempt.status==="pending"?"Waiting for the provider to open the handoff":
      attempt.status==="claimed"?"The provider is preparing this filing":"Submitted. Waiting for the authority's acknowledgment."}</p>}
    {attempt?.provider_ref&&<p>Provider reference {attempt.provider_ref}</p>}
    {link&&attempt?.status==="pending"&&<p><a href={link.url} target="_blank" rel="noreferrer">Open the filing provider portal</a>
      {" "}Expires {new Date(link.expiresAt).toLocaleString()}.</p>}
    {attempt?.status==="pending"&&canWrite&&<button type="button" className="btn-quiet" disabled={busy} onClick={async()=>{
      form.setError("");setBusy(true);
      try {
        await api(url,{method:"POST",body:JSON.stringify({action:"cancel"})},{queue:false});
        setLink(undefined);reload(n=>n+1);
      } catch(error) {form.setError(error instanceof Error?error.message:"Could not cancel the filing handoff.");}
      finally {setBusy(false);}
    }}>Cancel the unclaimed handoff</button>}
    {!attempt&&data?.configured&&canWrite&&["prepared","rejected"].includes(item.status)&&
      <form onSubmit={event=>form.run(event,async()=>{
        const fields=new FormData(event.currentTarget as HTMLFormElement);
        setBusy(true);
        try {
          const opened=await api<{url:string;expiresAt:string}>(url,{method:"POST",
            body:JSON.stringify({action:"start",version:item.version,consent:true,
              shareWorksheet:fields.get("shareWorksheet")==="on"})},{queue:false});
          setLink(opened);reload(n=>n+1);
        } finally {setBusy(false);}
      })}>
        <label><input type="checkbox" required disabled={busy}/> I want to open this filing case with the connected provider.</label>
        {hasWorksheet&&<p><label><input type="checkbox" name="shareWorksheet" disabled={busy}/> Share a copy of my saved worksheet with this provider.</label></p>}
        <p><button className="btn-secondary" disabled={busy}>Create filing handoff</button></p>
      </form>}
    <button type="button" className="btn-quiet" disabled={busy||state.loading} onClick={()=>{reload(n=>n+1);refresh();}}>Refresh filing status</button>
  </section>;
}

function DocumentCase({ path, id, encryption, updated, deleted }: { path: (suffix: string) => string; id: string; encryption: boolean; updated: () => void; deleted: () => void }) {
  const access = useAccess(), form = useFormError();
  const [tick, refresh] = useState(0), [busy, setBusy] = useState(false);
  const [status, selectStatus] = useState("");
  const [uploadNote, setUploadNote] = useState("");
  const endpoint = (suffix = "") => path(`/${id}${suffix}`);
  const state = useLoad(() => api<Detail>(endpoint(), { cache: "no-store" }), [id, tick]);
  const data = state.data;
  const item = data?.case;
  async function submit(method: "POST" | "PUT" | "DELETE", suffix: string, body: object, after?: () => void) {
    setBusy(true);
    try {
      await api(endpoint(suffix), { method, body: JSON.stringify(body) }, { queue: false });
      if (after) after();
      else { updated(); refresh((n) => n + 1); }
    } finally { setBusy(false); }
  }
  if (!data || !item) return state.error ? <ErrorNote message={state.error} /> : <p>Opening document case.</p>;
  const allowed = item.kind === "tax" ? next[item.status] ?? [] :
    item.status === "draft" ? ["executed"] : item.status === "executed" ? ["superseded", "revoked"] : [];
  const purpose = status === "executed" ? "signed" : ["accepted", "rejected"].includes(status) ? "acknowledgment" : status === "submitted" ? "submitted-return" : "";
  const packet=item.kind==="tax"
    ? {label:"Download tax preparer packet",suffix:"/filing-packet",name:`tax-${item.jurisdiction}-${item.taxYear}.zip`}
    : data.history.some((event)=>event.status==="executed")
      ? {label:"Download signed document and execution record",suffix:"/execution-packet",name:"estate-execution-record.zip"} : null;
  return <section className="card">
    <h2>{item.title}</h2><p role="status">{terms[item.status]}</p>
    {(form.error || state.error) && <ErrorNote message={form.error || state.error || ""} />}
    {uploadNote && <Notice>{uploadNote}</Notice>}
    <Guidance item={item} />
    {item.kind==="tax"&&<FilingPartner key={item.id} url={endpoint("/filing-partner")} item={item}
      canWrite={access.canWrite&&encryption} hasWorksheet={!!data.preparation} refresh={()=>{updated();refresh(n=>n+1);}}/>}
    {packet&&<p><button type="button" className="btn-secondary" disabled={busy} onClick={()=>{
      form.setError("");
      setBusy(true);
      void downloadFile(endpoint(packet.suffix),packet.name)
        .catch((caught)=>form.setError(caught instanceof Error?caught.message:"Could not download the packet."))
        .finally(()=>setBusy(false));
    }}>{packet.label}</button></p>}
    {item.kind==="tax"&&item.jurisdiction==="US"&&item.taxYear===2025&&<FederalPreparation key={`federal-${item.version}`}
      value={data.preparation?.form==="us-1040-w2-2025"?data.preparation:undefined}
      disabled={busy||!access.canWrite||!encryption||!["draft","prepared"].includes(item.status)}
      save={(draft)=>submit("PUT","/preparation",{version:item.version,draft})}/>}
    {item.kind==="tax"&&item.jurisdiction==="AL"&&item.taxYear===2025&&<AlabamaWagePreparation key={`alabama-${item.version}`}
      value={data.preparation?.form==="al-40-w2-2025"?data.preparation:undefined}
      disabled={busy||!access.canWrite||!encryption||!["draft","prepared"].includes(item.status)}
      save={(draft)=>submit("PUT","/preparation",{version:item.version,draft})}/>}
    {item.kind==="estate"&&item.jurisdiction==="AL"&&item.documentType==="advance-directive"&&<AlabamaDirectivePreparation key={`estate-${item.version}`}
      value={data.preparation?.form==="al-advance-directive"?data.preparation:undefined} disabled={busy||!access.canWrite||!encryption||item.status!=="draft"}
      save={(draft)=>submit("PUT","/preparation",{version:item.version,draft})}/>}
    {item.kind==="estate"&&item.jurisdiction==="TN"&&item.documentType==="advance-directive"&&<TennesseeDirectivePreparation key={`estate-${item.version}`}
      value={data.preparation?.form==="tn-advance-directive"?data.preparation:undefined} disabled={busy||!access.canWrite||!encryption||item.status!=="draft"}
      save={(draft)=>submit("PUT","/preparation",{version:item.version,draft})}/>}
    {item.kind==="estate"&&item.jurisdiction==="AL"&&item.documentType==="power-of-attorney"&&<AlabamaPowerPreparation key={`estate-${item.version}`}
      value={data.preparation?.form==="al-financial-poa"?data.preparation:undefined} disabled={busy||!access.canWrite||!encryption||item.status!=="draft"}
      save={(draft)=>submit("PUT","/preparation",{version:item.version,draft})}/>}
    <form key={item.version} className="card" onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      await submit("PUT","/checklist",{version:item.version,revision:item.revision,dueOn:fields.get("dueOn")||null,completed:fields.getAll("completed")});
    })}>
      <h3>{item.kind==="tax"?"Filing readiness and follow-up":"Signing and storage checklist"}</h3>
      {item.kind==="estate"&&<p>Check the items for the current revision. Replacing the document starts a fresh checklist.</p>}
      {data.checklist?.dueOn && <p>{data.checklist.dueOn<todayISO()?"Follow-up date passed":"Follow-up date"} {data.checklist.dueOn}</p>}
      <fieldset disabled={!access.canWrite||!encryption||busy}>
        <Field label="Your follow-up date"><input name="dueOn" type="date" defaultValue={data.checklist?.dueOn??""}/></Field>
        {checklist[item.kind].map(([key,label])=><p key={key}><label><input type="checkbox" name="completed" value={key}
          defaultChecked={data.checklist?.completed.includes(key)} /> {label}</label></p>)}
        <button className="btn-secondary">Save checklist</button>
      </fieldset>
    </form>
    {access.canWrite && encryption && !["superseded", "revoked"].includes(item.status) && <form onSubmit={(event) => form.run(event, async () => {
      const element = event.currentTarget, values = new FormData(element), file = values.get("pdf");
      if (!(file instanceof File) || file.size < 1 || file.size > 4_000_000) throw new Error("Choose a PDF under 4 MB.");
      setUploadNote("");
      await submit("POST", "/revisions", { version: item.version, purpose: values.get("purpose"), filename: file.name, data: await readFile(file) });
      element.reset(); setUploadNote("PDF revision saved.");
    })}>
      <Field label="Document purpose"><select name="purpose">
        <option value="draft">Draft</option>
        {item.kind === "tax" ? <><option value="submitted-return">Submitted return</option><option value="acknowledgment">Filing acknowledgment</option></> :
          <option value="signed">Signed copy</option>}
      </select></Field>
      <Field label="PDF file"><input type="file" name="pdf" accept=".pdf,application/pdf" required /></Field>
      <button className="btn-secondary" disabled={busy}>Save document revision</button>
    </form>}
    {data.documents.length > 0 && <ul className="workspace-list">{data.documents.map((doc) => <li key={doc.revision}>
      <span>Revision {doc.revision} · {terms[doc.purpose]} · {doc.filename}</span>{" "}
      <button type="button" className="btn-quiet" onClick={() => void downloadFile(endpoint(`/revisions/${doc.revision}`), doc.filename).catch((caught) =>
        form.setError(caught instanceof Error ? caught.message : "Could not download the document."))}>Download PDF</button>
    </li>)}</ul>}
    {item.kind==="estate"&&["draft","executed"].includes(item.status)&&access.canWrite&&
      data.documents.some((doc)=>doc.revision===item.revision&&doc.purpose==="signed")&&
      <RequestWitness item={item} busy={busy} submit={(body)=>submit("POST","/witnesses",body)}/>}
    {Boolean(data.witnesses?.length)&&<ul className="workspace-list">{data.witnesses.map((row)=>{
      const closed=row.withdrawn_at||row.revision!==item.revision||["revoked","superseded"].includes(item.status)||row.expires_at<=new Date().toISOString();
      return <li key={row.id}>
        <strong>{row.witness_name} · Revision {row.revision}</strong>
        <span>Signing date {row.signed_on} · {row.decision??(closed?"Closed":"Awaiting confirmation")}</span>
        {!closed&&!row.decision&&access.canWrite&&<button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
          void submit("POST","/witnesses",{action:"withdraw",requestId:row.id}).catch((caught)=>form.setError(caught instanceof Error?caught.message:"Could not withdraw the request."));
        }}>Withdraw request</button>}
      </li>;
    })}</ul>}
    {access.canWrite && allowed.length > 0 && <form onSubmit={(event) => form.run(event, async () => {
      const element = event.currentTarget, values = new FormData(element);
      await submit("POST", "/status", { status, version: item.version, date: values.get("date"), detail: values.get("detail"), reviewed: values.get("reviewed") === "on",
        witnessed: values.get("witnessed") === "on" ? true : undefined, documentRevision: values.get("revision") ? Number(values.get("revision")) : undefined });
      element.reset(); selectStatus("");
    })}>
      <Field label="Next status"><select value={status} required onChange={(event) => selectStatus(event.target.value)}>
        <option value="">Choose an update</option>{allowed.map((code) => <option key={code} value={code}>{terms[code]}</option>)}
      </select></Field>
      <Field label="Event date"><input type="date" name="date" defaultValue={todayISO()} max={todayISO()} required /></Field>
      {purpose && <Field label="Supporting revision"><select key={purpose} name="revision" required={status !== "submitted"} defaultValue="">
        <option value="">Choose a document revision</option>{data.documents.filter((doc) => doc.purpose === purpose).map((doc) =>
          <option key={doc.revision} value={doc.revision}>Revision {doc.revision} · {doc.filename}</option>)}
      </select></Field>}
      <Field label={item.kind === "tax" ? "Filing reference or explanation" : "Original location or explanation"}><textarea name="detail" required maxLength={600} /></Field>
      {status === "executed" && <label><input name="witnessed" type="checkbox" required /> I confirmed that the applicable signature, witness and notarization requirements were completed.</label>}
      <p><label><input name="reviewed" type="checkbox" required /> I reviewed the evidence for this update.</label></p>
      <button className="btn-secondary" disabled={busy || !status}>Record status</button>
    </form>}
    {data.history.length > 0 && <ul className="workspace-list">{data.history.map((event) => <li key={event.version}>
      <strong>{event.date} · {terms[event.status]}</strong>
      <span>{event.detail}{event.document_revision ? ` · PDF revision ${event.document_revision}` : ""}</span>
    </li>)}</ul>}
    {access.canWrite && <button type="button" className="btn-quiet" disabled={busy} onClick={() => {
      if (window.prompt("Delete this case and all its private PDF revisions? Type DELETE to confirm.") !== "DELETE") return;
      void submit("DELETE", "", { version: item.version, confirmation: "DELETE" }, deleted).catch((caught) =>
        form.setError(caught instanceof Error ? caught.message : "Could not delete the case."));
    }}>Delete case</button>}
  </section>;
}
